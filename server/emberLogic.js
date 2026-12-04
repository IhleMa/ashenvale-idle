// Ember rerolling (rules: shared/embers.js), all validated server-side.
import { AFFIXES } from '../shared/data/items.js';
import { MATERIALS } from '../shared/data/town.js';
import { dayKey } from '../shared/quests.js';
import { createRng, randomSeed } from '../shared/rng.js';
import * as E from '../shared/embers.js';
import { GameError } from './playerLogic.js';

const fail = m => { throw new GameError(m); };

// an item in the inventory (no charId) or equipped on a character
function findItem(p, uid, charId) {
  uid = String(uid || '');
  if (charId) {
    const ch = p.characters[String(charId)] || fail('Character not found');
    const item = Object.values(ch.equipment).find(it => it?.uid === uid) || fail('Item not found');
    return { item, ch };
  }
  return { item: p.inventory.find(i => i.uid === uid) || fail('Item not found'), ch: null };
}

function prepare(p, { itemUid, charId, index }) {
  const { item, ch } = findItem(p, itemUid, charId);
  const why = E.rerollBlocker(item);
  if (why) fail(why);
  const i = Math.floor(Number(index));
  if (!(i >= 0 && i < item.affixes.length) || !AFFIXES[item.affixes[i]?.stat]) fail('Pick an affix to reroll');
  const cost = E.emberCost(item);
  if (!cost.material) fail('Ember rerolling is not set up');
  return { item, ch, index: i, cost };
}

const have = (p, m) => Math.floor(p.town?.materials?.[m] || 0);
function spend(p, cost, times = 1) {
  const need = cost.count * times;
  if (have(p, cost.material) < need) fail(`You need ${need} ${MATERIALS[cost.material]?.name || cost.material}${times === 1 ? '' : 's'} (you have ${have(p, cost.material)})`);
  p.town.materials[cost.material] -= need;
}

// one reroll: the new affix waits on the item until the player keeps the old one or takes the new one
export function reroll(p, d, rng = createRng(randomSeed())) {
  const { item, index, cost } = prepare(p, d);
  if (item.emberRoll) fail('Keep the old affix or take the new one first');
  const affix = E.rollReplacement(rng, item, index) || fail('No other affix can roll there');
  spend(p, cost);
  item.emberRoll = { index, affix };
  p.stats.embersSpent = (p.stats.embersSpent || 0) + cost.count;
  p.stats.emberRerolls = (p.stats.emberRerolls || 0) + 1;
  return { index, old: item.affixes[index], affix, spent: cost.count };
}

export function choose(p, { itemUid, charId, take }) {
  const { item, ch } = findItem(p, itemUid, charId);
  const r = item.emberRoll || fail('There is no new affix waiting on this item');
  delete item.emberRoll;
  if (take) E.applyAffix(item, r.index, r.affix);
  return { took: !!take, charId: ch?.id || null };
}

// auto-reroller: reroll until a wanted affix (stats, optionally maxTier or better) comes up or the embers run out.
// A hit replaces the affix right away; with no hit the old affix stays.
export function auto(p, d, rng = createRng(randomSeed())) {
  const { item, ch, index, cost } = prepare(p, d);
  if (item.emberRoll) fail('Keep the old affix or take the new one first');
  const pool = new Set(E.rerollPool(item, index));
  const stats = [...new Set((Array.isArray(d.stats) ? d.stats : []).map(String))].filter(s => pool.has(s));
  if (!stats.length) fail('Choose at least one affix that can roll there');
  const tiers = E.rerollTiers(item).map(t => t.tier);
  const maxTier = d.maxTier == null || d.maxTier === '' ? null : Math.floor(Number(d.maxTier));
  if (maxTier != null && !(maxTier >= Math.min(...tiers))) fail(`T${maxTier} can't roll at item level ${item.level} (best: T${Math.min(...tiers)})`);
  const target = { stats, maxTier };
  const tries = Math.min(Math.floor(have(p, cost.material) / cost.count), E.EMBER().autoMaxTries || 20000);
  if (tries < 1) fail(`You need ${cost.count} ${MATERIALS[cost.material]?.name || cost.material}s per reroll (you have ${have(p, cost.material)})`);
  let n = 0, hit = null;
  while (n < tries) {
    n++;
    const a = E.rollReplacement(rng, item, index);
    if (a && E.matchesTarget(a, target)) { hit = a; break; }
  }
  spend(p, cost, n);
  p.stats.embersSpent = (p.stats.embersSpent || 0) + cost.count * n;
  p.stats.emberRerolls = (p.stats.emberRerolls || 0) + n;
  const old = item.affixes[index];
  if (hit) E.applyAffix(item, index, hit);
  return { tries: n, spent: cost.count * n, material: cost.material, hit, old, outOfEmbers: !hit, charId: ch?.id || null };
}

// ---- gold shop with a daily cap (all ember tiers together; resets with the daily quests)
export function shopState(p, now = Date.now()) {
  const day = dayKey(now);
  if (p.emberShop?.day !== day) p.emberShop = { day, bought: 0 };
  return { bought: p.emberShop.bought, cap: E.EMBER().shopDailyCap || 0 };
}
export function buy(p, { material, count }, now = Date.now()) {
  const t = E.emberTierOfMaterial(String(material)) || fail('Unknown ember');
  const n = Math.floor(Number(count));
  if (!(n >= 1)) fail('Buy at least one ember');
  const s = shopState(p, now);
  if (s.bought + n > s.cap) fail(`You can buy ${Math.max(0, s.cap - s.bought)} more embers today (${s.cap} per day)`);
  const gold = n * t.shopGold;
  if (p.gold < gold) fail(`That costs ${gold} gold`);
  p.gold -= gold;
  p.emberShop.bought += n;
  p.town.materials[t.material] = (p.town.materials[t.material] || 0) + n;
  return { bought: n, gold, left: s.cap - p.emberShop.bought };
}

// ---- ember flames: a clickable flame that pops up on an online player's screen now and then (state on the session)
const FLAMES = () => ({ intervalMinutes: [20, 40], visibleSeconds: 30, amount: [20, 60], ...(E.EMBER().flames || {}) });
const between = ([a, b]) => a + Math.random() * (b - a);
export const nextFlameAt = (now = Date.now()) => now + between(FLAMES().intervalMinutes) * 60000;

// a new flame for this session (amount: fixed by an admin, else rolled on claim); returns the message for the client
export function spawnFlame(s, { amount = null, by = null, now = Date.now() } = {}) {
  const F = FLAMES();
  s.flame = {
    id: Math.random().toString(36).slice(2, 10),
    expires: now + F.visibleSeconds * 1000,
    x: Math.round(8 + Math.random() * 84), y: Math.round(12 + Math.random() * 76), // percent of the screen, off the edges
    amount: amount == null ? null : Math.max(1, Math.min(100000, Math.floor(Number(amount) || 1))),
    by,
  };
  return { t: 'flame', id: s.flame.id, x: s.flame.x, y: s.flame.y, ttl: F.visibleSeconds * 1000, by };
}

export function claimFlame(s, { id }, now = Date.now()) {
  const f = s.flame;
  if (!f || f.id !== String(id || '')) fail('The flame is gone');
  if (now > f.expires + 2000) { s.flame = null; fail('The flame went out'); }
  s.flame = null;
  s.flameAt = nextFlameAt(now);
  const p = s.player;
  const level = p.characters?.[p.heroId]?.level || 1;
  const t = E.emberTierFor(level);
  if (!t || !p.town) fail('Embers are not available yet');
  const F = FLAMES();
  const n = f.amount ?? Math.round(between(F.amount));
  p.town.materials[t.material] = (p.town.materials[t.material] || 0) + n;
  p.stats.flamesCaught = (p.stats.flamesCaught || 0) + 1;
  return { material: t.material, name: MATERIALS[t.material]?.name || t.material, amount: n };
}
