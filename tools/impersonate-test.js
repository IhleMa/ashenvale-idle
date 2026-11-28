// Admins opening a player's account: a sandbox copy (never saved, cut off from other players) or the real account
// (shared session, every action logged).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { Store } from '../server/store.js';
import { Settings } from '../server/settings.js';
import { AdminManager } from '../server/admin.js';
import { Game } from '../server/game.js';
import * as L from '../server/playerLogic.js';

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'ashen-imp-'));
const store = new Store(DATA, { log: () => {} });
const admins = new AdminManager(store, 'boss');
const game = new Game({ store, assets: { get: () => ({}) }, log: () => {}, settings: new Settings(store), admins, buildId: 'test' });
let n = 0;
const ok = m => { n++; console.log(`  ✔ ${m}`); };
const sock = () => { const msgs = []; return { msgs, ws: { readyState: 1, send: d => msgs.push(JSON.parse(d)) } }; };
const join = (id, name) => {
  store.setAccount({ id, username: name, tokens: [] });
  const c = sock();
  const s = game.connect(c.ws, store.getAccount(name));
  game.handleMessage(s, c.ws, JSON.stringify({ t: 'action', id: 1, type: 'create_hero', payload: { name: name + 'h', classId: 'warrior' } }));
  return { ...c, s, p: s.player };
};
let aid = 10;
const act = (u, type, payload = {}) => { u.msgs.length = 0; game.handleMessage(u.s, u.ws, JSON.stringify({ t: 'action', id: ++aid, type, payload })); return u.msgs.find(m => m.t === 'result' && m.id === aid); };
const admin = join('aa', 'boss'), pl = join('pp', 'player');
const heroName = L.hero(pl.p).name;

// only admins get a link
assert.equal(act(pl, 'admin_impersonate', { id: admin.p.id, mode: 'sandbox' }).ok, false);
const r = act(admin, 'admin_impersonate', { id: pl.p.id, mode: 'sandbox' });
assert.ok(r.ok && r.result.token);
assert.equal(game.impersonation('nope'), null);
ok('only admins can open a player\'s account');

// sandbox
{
  const found = game.impersonation(r.result.token);
  assert.equal(found.account.id, pl.p.id);
  const c = sock();
  const s = game.connect(c.ws, found.account, found.imp);
  const u = { ...c, s };
  assert.notEqual(s, pl.s); assert.notEqual(s.player, pl.p);
  assert.equal(c.msgs.find(m => m.t === 'welcome').impersonation.mode, 'sandbox');
  assert.equal(c.msgs.find(m => m.t === 'welcome').isAdmin, false);
  const gold = pl.p.gold;
  const hero = L.hero(s.player);
  assert.equal(act(u, 'rename_character', { charId: hero.id, name: 'Sandboxed' }).ok, true);
  s.player.gold += 12345;
  game.markDirty(s); game.save();
  assert.equal(L.hero(pl.p).name, heroName, 'the real hero keeps its name');
  assert.equal(pl.p.gold, gold);
  assert.equal(store.loadPlayer(s.player.id), null, 'the copy is never saved');
  ok('a sandbox copy can be played freely: nothing reaches the real account or the database');
  for (const type of ['ah_list', 'group_create', 'arena_attack', 'collect_mail', 'admin_give']) assert.equal(act(u, type, {}).ok, false, type);
  ok('a sandbox copy can\'t use the Auction House, groups, arena attacks, mail or admin actions');
  game.broadcastOnline();
  const online = pl.msgs.filter(m => m.t === 'online').pop();
  assert.ok(!online.players.some(x => x.id === s.player.id), 'sandbox not in the online list');
  ok('nobody sees the sandbox copy online');
  // the same tab reconnecting finds its sandbox again
  const c2 = sock();
  const s2 = game.connect(c2.ws, found.account, found.imp);
  assert.equal(s2, s);
  ok('reloading the tab keeps the sandbox copy');
}

// real account
{
  const rr = act(admin, 'admin_impersonate', { id: pl.p.id, mode: 'real' });
  const found = game.impersonation(rr.result.token);
  const c = sock();
  const s = game.connect(c.ws, found.account, found.imp);
  assert.equal(s, pl.s, 'joins the player\'s own session');
  const u = { ...c, s };
  assert.equal(act(u, 'rename_character', { charId: L.hero(pl.p).id, name: 'Fixed' }).ok, true);
  assert.equal(L.hero(pl.p).name, 'Fixed');
  assert.ok(admins.log.some(e => e.action === 'as_player' && e.admin === 'boss' && /rename_character/.test(e.details)));
  assert.ok(admins.log.some(e => e.action === 'view_real'));
  assert.equal(act(u, 'admin_give', { id: pl.p.id, gold: 5 }).ok, false);
  ok('the real account: changes are real, every action is in the admin log, no admin actions from there');
}
console.log(`Impersonation: all ${n} checks passed.`);
process.exit(0);
