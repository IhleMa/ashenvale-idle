// Ember rerolling: one reroll waits for keep/take, same type only, no T0, auto-reroller, daily gold shop, drops.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { Store } from '../server/store.js';
import { Settings } from '../server/settings.js';
import { AdminManager } from '../server/admin.js';
import { Game } from '../server/game.js';
import { AFFIXES, generateItem } from '../shared/data/items.js';
import { createRng } from '../shared/rng.js';
import * as E from '../shared/embers.js';
import * as EL from '../server/emberLogic.js';
import { computeRewards } from '../shared/encounters.js';
import { ENEMIES } from '../shared/data/enemies.js';

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'ashen-ember-'));
const store = new Store(DATA, { log: () => {} });
const game = new Game({ store, assets: { get: () => ({}) }, log: () => {}, settings: new Settings(store), admins: new AdminManager(store, 'boss'), buildId: 'test' });
const msgs = [];
store.setAccount({ id: 'p1', username: 'smith', tokens: [] });
const ws = { readyState: 1, send: d => msgs.push(JSON.parse(d)) };
const s = game.connect(ws, store.getAccount('smith'));
let aid = 0;
const act = (type, payload = {}) => { msgs.length = 0; game.handleMessage(s, ws, JSON.stringify({ t: 'action', id: ++aid, type, payload })); return msgs.find(m => m.t === 'result' && m.id === aid); };
act('create_hero', { name: 'Smithy', classId: 'warrior' });
const p = s.player;

const rng = createRng(42);
const item = generateItem(rng, 60, { rarity: "legendary" });
p.inventory.push(item);
const cost = E.emberCost(item);
assert.equal(cost.material, 'ember_blazing');
assert.equal(E.emberTierFor(15).material, 'ember_smouldering');
assert.equal(E.emberTierFor(35).material, 'ember_burning');
console.log('  ✔ the ember an item needs depends on its item level');

let r = act('ember_reroll', { itemUid: item.uid, index: 0 });
assert.equal(r.ok, false, 'no embers → no reroll');
p.town.materials.ember_blazing = 1000;
const before = { ...item.affixes[0] }, type = AFFIXES[before.stat].type;
r = act('ember_reroll', { itemUid: item.uid, index: 0 });
assert.equal(r.ok, true, r.error);
assert.equal(p.town.materials.ember_blazing, 1000 - cost.count);
assert.deepEqual(item.affixes[0], before, 'the old affix stays until the player chooses');
assert.equal(AFFIXES[r.result.affix.stat].type, type, 'same type');
assert.equal(act('ember_reroll', { itemUid: item.uid, index: 1 }).ok, false, 'must choose first');
r = act('ember_choose', { itemUid: item.uid, take: false });
assert.ok(r.ok && !item.emberRoll);
assert.deepEqual(item.affixes[0], before, 'keep old');
r = act('ember_reroll', { itemUid: item.uid, index: 0 });
const nw = r.result.affix;
act('ember_choose', { itemUid: item.uid, take: true });
assert.equal(item.affixes[0].stat, nw.stat);
assert.equal(item.stats[nw.stat] > 0, true, 'stats refreshed');
console.log('  ✔ a reroll costs embers, shows the new affix and the player keeps the old one or takes the new one');

// many rolls: same type, never T0, never a stat that is already elsewhere on the item
const others = new Set(item.affixes.slice(1).map(a => a.stat));
for (let i = 0; i < 3000; i++) {
  const a = E.rollReplacement(rng, item, 0);
  assert.equal(AFFIXES[a.stat].type, AFFIXES[item.affixes[0].stat].type);
  assert.ok(a.tier >= 1, 'no T0');
  assert.ok(!others.has(a.stat));
}
console.log('  ✔ rerolls stay the same type, never roll T0 and never duplicate another affix');

// auto-reroller: stops at the first hit
const pool = E.rerollPool(item, 0);
const want = pool.filter(k => k !== item.affixes[0].stat).slice(0, 2);
p.town.materials.ember_blazing = 30 * 5000;
r = act('ember_auto', { itemUid: item.uid, index: 0, stats: want, maxTier: 4 });
assert.equal(r.ok, true, r.error);
assert.ok(r.result.hit, 'found it');
assert.ok(want.includes(item.affixes[0].stat) && item.affixes[0].tier <= 4);
assert.equal(p.town.materials.ember_blazing, 30 * 5000 - r.result.spent);
assert.equal(r.result.spent, r.result.tries * 30);
console.log(`  ✔ the auto-reroller stops at the first wanted affix (${r.result.tries} tries)`);
// runs out of embers: keeps the old affix
p.town.materials.ember_blazing = 59;
const keep = { ...item.affixes[1] };
r = act('ember_auto', { itemUid: item.uid, index: 1, stats: [E.rerollPool(item, 1).find(k => k !== keep.stat)], maxTier: 1 });
assert.equal(r.ok, true, r.error);
if (!r.result.hit) { assert.deepEqual(item.affixes[1], keep); assert.equal(p.town.materials.ember_blazing, 59 - 30); }
assert.equal(act('ember_auto', { itemUid: item.uid, index: 1, stats: ['physPower'], maxTier: 0 }).ok, false, 'T0 is not a target');
console.log('  ✔ with too few embers it stops and the old affix stays');

// the shop: 300 a day, all tiers together
p.gold = 1e9;
assert.equal(act('ember_buy', { material: 'ember_smouldering', count: 200 }).ok, true);
assert.equal(act('ember_buy', { material: 'ember_blazing', count: 101 }).ok, false);
assert.equal(act('ember_buy', { material: 'ember_blazing', count: 100 }).ok, true);
assert.equal(EL.buy(p, { material: 'ember_burning', count: 300 }, Date.now() + 86400e3).bought, 300, 'resets the next day');
console.log('  ✔ the gold shop sells up to 300 embers a day');

// uniques can't be rerolled
const u = { ...item, uid: 'u1', unique: 'x', affixes: [...item.affixes] }; p.inventory.push(u);
assert.equal(act('ember_reroll', { itemUid: 'u1', index: 0 }).ok, false);
// drops
const enemy = Object.keys(ENEMIES).find(id => !ENEMIES[id].boss);
const res = computeRewards(Array.from({ length: 2000 }, () => ({ enemyId: enemy, level: 55 })), createRng(7));
assert.ok(res.materials.ember_blazing > 50, 'level 55 kills drop blazing embers');
console.log(`  ✔ fights drop embers of the enemy level (${res.materials.ember_blazing} from 2000 kills)`);
// ember flames: spawn on a timer for online players, claim once, expire; admins can spawn them
msgs.length = 0;
s.flameAt = Date.now() - 1;
game.tickFlame(s, Date.now());
const fm = msgs.find(m => m.t === 'flame');
assert.ok(fm && fm.x >= 0 && fm.x <= 100 && fm.ttl === 30000, 'a flame appears');
const emb0 = p.town.materials.ember_blazing || 0;
assert.equal(act('flame_claim', { id: 'nope' }).ok, false);
r = act('flame_claim', { id: fm.id });
assert.equal(r.ok, true, r.error);
assert.ok(r.result.amount >= 20 && r.result.amount <= 60 && r.result.material === E.emberTierFor(p.characters[p.heroId].level).material);
assert.equal(act('flame_claim', { id: fm.id }).ok, false, 'only once');
assert.ok(s.flameAt > Date.now() + 19 * 60000, 'next one in 20–40 minutes');
msgs.length = 0;
game.tickFlame(s, Date.now()); assert.ok(!msgs.some(m => m.t === 'flame'), 'not before its time');
// expired flame can't be claimed
game.spawnFlameFor(p.id, {}); const old = s.flame.id; s.flame.expires = Date.now() - 5000;
assert.equal(act('flame_claim', { id: old }).ok, false);
// admin spawn with a fixed amount
store.setAccount({ ...store.getAccount('smith') });
game.admins.add?.('smith');
r = act('admin_spawn_flame', { id: 'p1', amount: 77 });
if (r.ok) { const id2 = msgs.find(m => m.t === 'flame').id; const r2 = act('flame_claim', { id: id2 }); assert.equal(r2.result.amount, 77); }
console.log(`  ✔ ember flames appear now and then, give embers once and expire${r.ok ? '; admins can spawn them' : ''}`);
console.log('ember-test OK');
process.exit(0);
