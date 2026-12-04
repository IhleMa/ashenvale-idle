// Boss cooldown: every zone boss fight (won or lost) locks that boss (zone + difficulty) for everyone in it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { Store } from '../server/store.js';
import { Settings } from '../server/settings.js';
import { AdminManager } from '../server/admin.js';
import { Game } from '../server/game.js';
import { bossCooldownLeft, bossCooldownMs } from '../shared/difficulty.js';

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'ashen-bosscd-'));
const store = new Store(DATA, { log: () => {} });
const game = new Game({ store, assets: { get: () => ({}) }, log: () => {}, settings: new Settings(store), admins: new AdminManager(store, 'boss'), buildId: 'test' });
let aid = 0;
function join(id, name) {
  store.setAccount({ id, username: name, tokens: [] });
  const msgs = [];
  const ws = { readyState: 1, send: d => msgs.push(JSON.parse(d)) };
  const s = game.connect(ws, store.getAccount(name));
  const act = (type, payload = {}) => { msgs.length = 0; game.handleMessage(s, ws, JSON.stringify({ t: 'action', id: ++aid, type, payload })); return msgs.find(m => m.t === 'result' && m.id === aid); };
  act('create_hero', { name, classId: 'warrior' });
  return { s, act, msgs };
}
assert.equal(bossCooldownMs(), 10 * 60000);
const a = join('p1', 'Alpha');
const zone = a.s.player.zone;
assert.equal(a.act('challenge_boss', { zoneId: zone }).ok, true);
game.startSoloBattle(a.s);
assert.equal(a.s.solo.fight.kind, 'boss');
const left = bossCooldownLeft(a.s.player, zone, 'normal');
assert.ok(left > 9.9 * 60000 && left <= 10 * 60000, 'cooldown starts with the fight');
const r = a.act('challenge_boss', { zoneId: zone });
assert.equal(r.ok, false);
assert.match(r.error, /can be challenged again in (9|10):\d\d/);
assert.equal(bossCooldownLeft(a.s.player, zone, 'ashen'), 0, 'Ashen has its own cooldown');
console.log('  ✔ a boss fight starts a 10-minute cooldown on that boss (per difficulty)');
// a queued boss that is on cooldown when it would start falls back to normal fights
a.s.solo = { next: { kind: 'boss', zoneId: zone, difficulty: 'normal' }, restUntil: 0 };
game.startSoloBattle(a.s);
assert.notEqual(a.s.solo.fight?.kind, 'boss');
console.log('  ✔ the fight itself refuses a boss on cooldown');
// expired → allowed again
a.s.player.bossCooldowns[`${zone}:normal`] = Date.now() - 1;
assert.equal(a.act('challenge_boss', { zoneId: zone }).ok, true);
console.log('  ✔ after the cooldown the boss can be challenged again');
// group: anyone on cooldown blocks; a start puts everyone on cooldown
const b = join('p2', 'Bravo');
b.s.player.bossCooldowns = { [`${zone}:normal`]: Date.now() + 120000 };
assert.throws(() => game.checkBossCooldown([a.s.player, b.s.player].map(p => p), zone, 'normal'), /in 2:00 for Bravo|in 1:59 for Bravo/);
b.s.player.bossCooldowns = {};
a.s.player.bossCooldowns = {};
const fight = game.buildFight({ kind: 'boss', zoneId: zone, difficulty: 'normal' }, [a.s.player, b.s.player], { p1: Object.values(a.s.player.characters).slice(0, 1), p2: Object.values(b.s.player.characters).slice(0, 1) }, { group: true });
assert.equal(fight.kind, 'boss');
assert.ok(bossCooldownLeft(b.s.player, zone, 'normal') > 0 && bossCooldownLeft(a.s.player, zone, 'normal') > 0);
console.log('  ✔ in a group, any member on cooldown blocks the boss and a fight puts all of them on cooldown');
console.log('bosscd-test OK');
process.exit(0);
