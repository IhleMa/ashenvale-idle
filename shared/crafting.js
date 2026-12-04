// Active crafting: a recipe becomes a workpiece the player works on step by step (settings: content/town/_settings.json
// "workpiece"). Shared by the server (authoritative) and the client (previews, labels, the timing strike).
//
//  Progress   must reach the goal before the piece can be finished
//  Quality    0–1000, decides the rarity at the end (the quality tier sets the minimum); high quality adds a socket and
//             the crafter's signature
//  Durability spent by most actions; at 0 a fully worked piece finishes, an unfinished one breaks
//  Stamina    the worker's energy (on the character), regenerates over time; long projects pause when it runs out
//
// Some actions play a timing strike: a marker sweeps a bar, the player stops it — Perfect / Good / Poor scale the effect.
import { CONTENT } from './content.js';
import { createRng } from './rng.js';
import { rarityIndex, CONFIG } from './config.js';
import { AFFIXES, ITEM_BASES, tiersAt, affixAllowed, generateItem, itemStats, itemName } from './data/items.js';

export const WP = () => CONTENT.town.workpiece;
export const TIER_IDS = ['standard', 'fine', 'superior', 'masterwork'];
const QUALITY_MIN_RARITY = { standard: 'uncommon', fine: 'rare', superior: 'epic', masterwork: 'legendary' };

// ---------------------------------------------------------------- worker: trait, skill, stamina
function hash(s) { let h = 2166136261; for (const c of String(s)) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); } return h >>> 0; }
// every character has one crafting trait, derived from its id (no migration needed)
export function craftTrait(ch) {
  const ids = Object.keys(WP().traits || {});
  if (!ch || !ids.length) return null;
  const id = ids[hash(`${ch.id}:craft`) % ids.length];
  return { id, ...WP().traits[id] };
}
export const skillMult = (ch, buildingLevel) => 1 + (ch?.profession?.level || 0) * WP().skill.perProfessionLevel + (buildingLevel || 0) * WP().skill.perBuildingLevel;
export function staminaMax(ch) {
  const S = WP().stamina, t = craftTrait(ch);
  return Math.round((S.max + S.perLevel * (ch?.profession?.level || 0)) * (1 + (t?.stamina || 0)));
}
export function staminaOf(ch, now = Date.now()) {
  const max = staminaMax(ch), st = ch?.craftStamina;
  if (!st) return max;
  const regen = ((now - st.at) / (WP().stamina.fullHours * 3600e3)) * max;
  return Math.min(max, Math.max(0, st.value + regen));
}
export function spendStamina(ch, n, now = Date.now()) {
  ch.craftStamina = { value: Math.max(0, staminaOf(ch, now) - n), at: now };
}
// ms until the worker has this much stamina again
export function staminaEta(ch, need, now = Date.now()) {
  const have = staminaOf(ch, now), max = staminaMax(ch);
  if (have >= need) return 0;
  return Math.ceil(((need - have) / max) * WP().stamina.fullHours * 3600e3);
}

// ---------------------------------------------------------------- tools
export const toolName = (buildingId, tier) => `${WP().tools.tiers.find(t => t.tier === tier)?.label || ''} ${WP().tools.names[buildingId] || 'Tool'}`.trim();
export function equippedTool(p, buildingId) {
  const T = p?.town?.tools;
  const uid = T?.equipped?.[buildingId];
  return (uid && T.owned.find(t => t.uid === uid)) || null;
}
const toolBonus = (tool, k) => tool?.bonus?.[k] || 0;

// ---------------------------------------------------------------- start
export function progressGoal(level, tier) {
  const G = WP().goal;
  return Math.round((G.base + G.perLevel * level) * (WP().tiers[tier]?.goalMult || 1));
}
// the zone material of an item level (same rule as crafting costs)
export function addinCost(addin, zoneMaterial) {
  return { [addin.material === 'zone' ? zoneMaterial : addin.material]: addin.amount };
}
export function newWorkpiece({ buildingId, baseId, level, tier, ch, buildingLevel, tool, addins = [], seed, now = Date.now() }) {
  const T = WP().tiers[tier];
  let q = 0, dur = T.durability + (buildingLevel || 0) * (WP().durabilityPerBuildingLevel || 0) + toolBonus(tool, 'durability');
  for (const a of addins) { q += a.quality || 0; dur += a.durability || 0; }
  const wp = {
    id: `wp${(seed >>> 0).toString(36)}`, buildingId, baseId, level, tier, worker: ch.id,
    goal: progressGoal(level, tier), progress: 0, quality: Math.min(1000, q), durability: dur, maxDurability: dur,
    step: 0, seed: seed >>> 0, quench: 0, temper: false, inlays: [], addins: addins.map(a => a.id), strike: null,
    log: [], startedAt: now, condition: 'normal',
  };
  wp.condition = rollCondition(wp, ch);
  return wp;
}

// ---------------------------------------------------------------- conditions
function rollCondition(wp, ch) {
  const C = WP().conditions, t = craftTrait(ch);
  const rng = createRng((wp.seed + wp.step * 7919) >>> 0);
  const entries = Object.entries(C).map(([id, c]) => [id, c.weight * (t?.lucky && (id === 'hot' || id === 'glowing') ? t.lucky : 1)]);
  let r = rng() * entries.reduce((s, [, w]) => s + w, 0);
  for (const [id, w] of entries) if ((r -= w) <= 0) return id;
  return 'normal';
}

// ---------------------------------------------------------------- actions
export function actionUnlocked(id, ch, buildingLevel) {
  const a = WP().actions[id];
  return !!a && (ch?.profession?.level || 0) >= (a.prof || 1) && (buildingLevel || 0) >= (a.building || 0);
}
// what an action would do right now (for buttons and for applying it); mult = timing strike result
export function preview(wp, id, { ch, buildingLevel, tool, mult = 1 }) {
  const A = WP().actions[id], C = WP().conditions[wp.condition] || {}, t = craftTrait(ch) || {};
  const skill = skillMult(ch, buildingLevel);
  let durability = A.durability || 0;
  if (id === 'fold' && t.foldDurability) durability += t.foldDurability;
  durability = Math.round(durability * (C.durabilityMult || 1) * (1 + (t.durability || 0)));
  if (wp.quench > 0 && durability > 0) durability = 0;
  const stamina = Math.round((A.stamina || 0) * (C.staminaMult || 1));
  let progress = 0, quality = 0;
  if (A.progress) progress = A.progress * skill * mult * (C[id] || 1) * (1 + (t[id] || 0) + toolBonus(tool, 'progress'));
  if (A.quality) quality = A.quality * skill * mult * (C[id] || 1) * (C.qualityMult || 1) * (1 + (t[id] || 0) + toolBonus(tool, 'quality')) * (id === 'fold' && wp.temper ? 2 : 1);
  return { progress: Math.round(progress), quality: Math.round(quality), durability, stamina, repair: A.repair || 0 };
}

// timing strike: a marker sweeps back and forth over [0, 1]; the zone (and its Perfect core) sits somewhere on it
export function newStrike(wp, id, { ch, tool, now }) {
  const S = WP().strike, t = craftTrait(ch) || {};
  const rng = createRng((wp.seed + wp.step * 104729 + 17) >>> 0);
  const width = Math.min(0.6, S.zone * (1 + (t.zone || 0) + toolBonus(tool, 'zone')));
  return { action: id, center: 0.2 + rng() * 0.6, width, perfect: width * S.perfectShare, period: S.period, phase: rng(), startedAt: now };
}
export function strikePos(strike, ms) {
  const x = (ms / 1000 / strike.period + strike.phase) % 1;
  return x < 0.5 ? x * 2 : 2 - x * 2;
}
export function strikeGrade(strike, ms) {
  const d = Math.abs(strikePos(strike, ms) - strike.center);
  return d <= strike.perfect / 2 ? 'perfect' : d <= strike.width / 2 ? 'good' : 'poor';
}

// apply an action to the workpiece (stamina already checked by the caller); returns the log line
export function applyAction(wp, id, { ch, buildingLevel, tool, grade = null, inlay = null }) {
  const A = WP().actions[id];
  const mult = grade ? WP().strike[grade] : 1;
  const fx = preview(wp, id, { ch, buildingLevel, tool, mult });
  wp.progress = Math.min(wp.goal, wp.progress + fx.progress);
  wp.quality = Math.min(1000, wp.quality + fx.quality);
  wp.durability = Math.max(0, Math.min(wp.maxDurability, wp.durability - fx.durability + fx.repair));
  if ((A.durability || 0) > 0 && wp.quench > 0) wp.quench--; // Quench covers the next actions that cost durability
  if (id === 'quench') wp.quench = A.steps;
  if (id === 'fold') wp.temper = false;
  if (id === 'temper') wp.temper = true;
  if (id === 'inlay' && inlay) wp.inlays.push(inlay);
  const parts = [fx.progress && `+${fx.progress} progress`, fx.quality && `+${fx.quality} quality`, fx.repair && `+${fx.repair} durability`, fx.durability && `−${fx.durability} durability`].filter(Boolean);
  const line = `${A.label}${grade ? ` (${grade})` : ''}: ${parts.join(', ') || (id === 'quench' ? `the next ${A.steps} steps cost no durability` : id === 'temper' ? 'the next Fold gives double quality' : id === 'inlay' ? `${AFFIXES[inlay]?.label} will be on the item` : 'done')}`;
  wp.log = [line, ...wp.log].slice(0, 8);
  wp.step++;
  wp.condition = rollCondition(wp, ch);
  wp.strike = null;
  return { line, fx };
}

export const canFinish = wp => wp.progress >= wp.goal;
export const broken = wp => wp.durability <= 0 && !canFinish(wp);

// the rarity a quality score gives for a tier
export function rarityFor(quality, tier) {
  let r = QUALITY_MIN_RARITY[tier] || 'uncommon';
  for (const [rid, at] of Object.entries(WP().rarityAt)) if (quality >= at && rarityIndex(rid) > rarityIndex(r)) r = rid;
  return r;
}
export const inlayCost = level => Object.fromEntries(Object.entries(WP().inlayCost).map(([m, [b, per]]) => [m, Math.ceil(b + per * level)]));
export function inlayOptions(wp) {
  const slot = ITEM_BASES[wp.baseId]?.slot;
  return Object.keys(AFFIXES).filter(k => affixAllowed(k, slot) && !wp.inlays.includes(k));
}

// the finished item
export function finishItem(wp, ch) {
  const rng = createRng((wp.seed ^ 0x5bd1e995) >>> 0);
  const rarity = rarityFor(wp.quality, wp.tier);
  const item = generateItem(rng, wp.level, { baseId: wp.baseId, rarity });
  // inlaid affixes replace random ones of the same type (or join, if there is room)
  const tiers = tiersAt(wp.level).filter(t => !t.exclusive);
  const pickTier = () => { let r = rng() * tiers.reduce((s, t) => s + t.weight, 0); for (const t of tiers) if ((r -= t.weight) <= 0) return t.tier; return tiers[tiers.length - 1].tier; };
  const lim = CONTENT.items.affixLimits || { prefix: 3, suffix: 3 };
  for (const stat of wp.inlays) {
    if (item.affixes.some(a => a.stat === stat)) continue;
    const type = AFFIXES[stat].type, aff = { stat, tier: pickTier(), roll: Math.round(rng() * 1000) / 1000, inlaid: true };
    const sameType = item.affixes.filter(a => AFFIXES[a.stat].type === type && !a.inlaid);
    const ofType = item.affixes.filter(a => AFFIXES[a.stat].type === type).length;
    if (ofType < (lim[type] ?? 3) && item.affixes.length < (CONFIG.rarities.find(r => r.id === rarity)?.affixes || 0) + 1) item.affixes.push(aff);
    else if (sameType.length) item.affixes[item.affixes.indexOf(sameType[sameType.length - 1])] = aff;
    else { const any = item.affixes.findIndex(a => !a.inlaid); if (any >= 0) item.affixes[any] = aff; else item.affixes.push(aff); }
  }
  item.affixes.sort((a, b) => (AFFIXES[a.stat].type === 'prefix' ? 0 : 1) - (AFFIXES[b.stat].type === 'prefix' ? 0 : 1));
  if (wp.quality >= WP().socketAt && !item.sockets?.length) item.sockets = [null];
  if (wp.quality >= WP().signatureAt) item.signature = { by: ch.name, bonus: WP().signatureBonus };
  item.crafted = ch.name;
  item.craftQuality = wp.quality;
  item.stats = itemStats(item);
  item.name = itemName(item);
  return item;
}
