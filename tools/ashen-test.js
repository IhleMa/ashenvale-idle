// The Ashen difficulty: opened by the last Normal boss, zone by zone; level-60 scaled enemies; exclusive T0 affixes.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { generateItem, tierDef, AFFIX_TIERS } from '../shared/data/items.js';
import { createRng } from '../shared/rng.js';
import { ASHEN, zoneOrder, lastZone, ashenScale } from '../shared/difficulty.js';
import { Store } from '../server/store.js';
import { Settings } from '../server/settings.js';
import { AdminManager } from '../server/admin.js';
import { Game } from '../server/game.js';
import * as L from '../server/playerLogic.js';

let n = 0;
const ok = m => { n++; console.log(`  ✔ ${m}`); };

// T0
{
  const rng = createRng(5);
  let normal = 0, ashen = 0, total = 0;
  for (let i = 0; i < 3000; i++) {
    normal += generateItem(rng, 60, { minRarity: 'rare' }).affixes.filter(a => a.tier === 0).length;
    const it = generateItem(rng, 60, { minRarity: 'rare', source: 'ashen' });
    ashen += it.affixes.filter(a => a.tier === 0).length; total += it.affixes.length;
  }
  assert.equal(normal, 0);
  assert.ok(ashen > 0 && ashen / total < 0.05, `${ashen} of ${total}`);
  assert.ok(tierDef(0).min >= tierDef(1).max);
  const low = generateItem(createRng(1), 40, { minRarity: 'legendary', source: 'ashen' });
  assert.ok(!low.affixes.some(a => a.tier === 0), 'T0 needs item level 60');
  ok(`T0 only rolls on Ashen drops of item level 60 (${ashen} of ${total} affixes, ${(ashen / total * 100).toFixed(1)}%)`);
}

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'ashen-'));
const store = new Store(DATA, { log: () => {} });
const game = new Game({ store, assets: { get: () => ({}) }, log: () => {}, settings: new Settings(store), admins: new AdminManager(store, ''), buildId: 'test' });
store.setAccount({ id: 'pa', username: 'alpha', tokens: [] });
const msgs = [];
const ws = { readyState: 1, send: d => msgs.push(JSON.parse(d)) };
const s = game.connect(ws, store.getAccount('alpha'));
let aid = 0;
const act = (type, payload = {}) => { msgs.length = 0; game.handleMessage(s, ws, JSON.stringify({ t: 'action', id: ++aid, type, payload })); return msgs.find(m => m.t === 'result' && m.id === aid); };
act('create_hero', { name: 'Ash', classId: 'warrior' });
const p = s.player;
L.hero(p).level = 60;

assert.equal(act('set_zone', { zoneId: zoneOrder()[0].id, difficulty: 'ashen' }).ok, false);
const first = zoneOrder()[0], second = zoneOrder()[1];
let un = L.onBossDefeated(p, lastZone().id);
assert.deepEqual(p.ashenZones, [first.id]);
assert.ok(un.some(z => z.difficulty === 'ashen'));
ok('the last Normal boss opens Ashen in the first zone');
assert.equal(act('set_zone', { zoneId: second.id, difficulty: 'ashen' }).ok, false);
assert.equal(act('set_zone', { zoneId: first.id, difficulty: 'ashen' }).ok, true);
assert.equal(p.difficulty, 'ashen');
un = L.onBossDefeated(p, first.id, 'ashen');
assert.deepEqual(p.ashenZones, [first.id, second.id]);
assert.equal(p.ashenBossKills[first.id], 1);
ok('every Ashen boss opens the next Ashen zone');

// an Ashen fight: level-60 enemies with the zone's Ashen scaling
s.solo = { restUntil: 0 };
game.tick();
const b = s.solo.battle;
assert.equal(b.meta.difficulty, 'ashen');
const foes = b.units.filter(u => u.side === 'B');
assert.ok(foes.every(u => u.level === ASHEN.level));
assert.deepEqual(b.scale, ashenScale(first.id));
assert.match(b.meta.title, new RegExp(ASHEN.name));
ok(`Ashen fights: every enemy level ${ASHEN.level}, health and damage scaled for the zone`);
// back on Normal
assert.equal(act('set_zone', { zoneId: first.id, difficulty: 'normal' }).ok, true);
s.solo = { restUntil: 0 };
game.tick();
assert.equal(s.solo.battle.meta.difficulty, 'normal');
assert.ok(s.solo.battle.units.filter(u => u.side === 'B').every(u => u.level <= first.levelRange[1]));
ok('switching back to Normal fights the normal zone');
console.log(`Ashen: all ${n} checks passed.`);
process.exit(0);
