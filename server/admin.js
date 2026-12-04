// Admin tools: roles, player management, bans, gifts, settings, audit log.
// Admins come from the ADMIN_USERS environment variable (comma separated usernames)
// plus data/admins.json (managed with the console command "admin add <name>").
import { pinnacleState } from '../shared/pinnacle.js';
import { xpBoostMult } from './playerLogic.js';
import { assetReport, missingMarkdown } from './asset-report.js';
import crypto from 'node:crypto';
import { ARCHETYPES } from './bots.js';
import { MATERIALS } from '../shared/data/town.js';
import { generateItem, ITEM_BASES } from '../shared/data/items.js';
import { generateUnique, generateSetItem, UNIQUES, SETS } from '../shared/data/legendaries.js';
import { CONFIG } from '../shared/config.js';
import { createRng, randomSeed } from '../shared/rng.js';
import { SETTING_DEFS } from './settings.js';
import { GameError, hero, sendMail, adminGrantXp, checkAchievements } from './playerLogic.js';
import { setPassword } from './auth.js';
import { ContentError } from './content-admin.js';

const fail = m => { throw new GameError(m); };

export class AdminManager {
  constructor(store, envList = '') {
    this.store = store;
    this.env = new Set(String(envList || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean));
    this.extra = new Set(store.getDoc('admins', []).map(s => String(s).toLowerCase()));
    this.log = store.getDoc('admin-log', []);
  }
  has(name) { const n = String(name || '').toLowerCase(); return this.env.has(n) || this.extra.has(n); }
  list() { return [...new Set([...this.env, ...this.extra])]; }
  add(name) { this.extra.add(name.toLowerCase()); this.persist(); }
  remove(name) { this.extra.delete(name.toLowerCase()); this.persist(); return !this.env.has(name.toLowerCase()); }
  persist() { this.store.putDoc('admins', [...this.extra]); this.store.flush(); }
  audit(admin, action, target, details = '') {
    this.log.push({ at: Date.now(), admin, action, target, details: String(details).slice(0, 300) });
    if (this.log.length > 500) this.log.splice(0, this.log.length - 500);
    this.store.putDoc('admin-log', this.log); // saved together with the action's other changes
  }
}

export function isBanned(acc) {
  if (!acc?.banned) return false;
  if (acc.banned.until && acc.banned.until < Date.now()) return false;
  return true;
}

// ---------------------------------------------------------------- actions (bound to Game)
export function adminActions(game) {
  const store = game.store;
  const admins = game.admins;
  const loadById = id => {
    const acc = store.findAccountById(String(id));
    if (!acc) fail('Player not found');
    const p = game.sessions.get(acc.id)?.player || store.loadPlayer(acc.id);
    return { acc, p };
  };
  const summary = acc => {
    const p = game.sessions.get(acc.id)?.player || store.loadPlayer(acc.id);
    const h = p ? hero(p) : null;
    return {
      id: acc.id, username: acc.username, createdAt: acc.createdAt, online: game.sessions.has(acc.id),
      lastActive: game.sessions.has(acc.id) ? Date.now() : p?.lastActive || null,
      hero: h ? { name: h.name, classId: h.classId, level: h.level } : null, gold: p?.gold || 0, premium: p?.premium || 0,
      banned: isBanned(acc) ? acc.banned : null, admin: admins.has(acc.username),
      kills: p?.stats?.kills || 0, characters: p ? Object.keys(p.characters).length : 0,
    };
  };
  const kick = (id, reason) => {
    const s = game.sessions.get(id);
    if (!s) return;
    for (const ws of s.sockets) { game.send(ws, { t: 'toast', text: reason, kind: 'error' }); ws.close(4001, reason.slice(0, 100)); }
  };

  // ---- content editor (server/content-admin.js); errors carry the validator's messages
  const content = () => game.content || fail('The content editor is not available');
  const contentCall = fn => {
    try { return fn(); } catch (e) {
      if (e instanceof ContentError) { const g = new GameError(e.message); g.details = e.errors; throw g; }
      throw e;
    }
  };
  const str = (v, what) => { const x = String(v ?? '').trim(); if (!x) fail(`Missing ${what}`); return x; };

  return {
    admin_content_index() { return contentCall(() => content().index()); },
    admin_content_list(s, d) { return contentCall(() => content().list(str(d.type, 'type'))); },
    admin_content_get(s, d) { return contentCall(() => content().get(str(d.type, 'type'), str(d.id, 'id'))); },
    admin_content_save(s, d) {
      const r = contentCall(() => content().save(str(d.type, 'type'), str(d.id, 'id'), d.data));
      admins.audit(s.player.name, 'content_save', `${d.type}/${d.id}`, r.files.join(', '));
      return r;
    },
    admin_content_create(s, d) {
      const r = contentCall(() => content().create(str(d.type, 'type'), str(d.id, 'id'), { from: d.from || null }));
      admins.audit(s.player.name, 'content_create', `${d.type}/${d.id}`, d.from ? `copy of ${d.from}` : '');
      return r;
    },
    admin_content_delete(s, d) {
      const r = contentCall(() => content().delete(str(d.type, 'type'), str(d.id, 'id'), { force: !!d.force }));
      if (!r.needsConfirm) admins.audit(s.player.name, 'content_delete', `${d.type}/${d.id}`, '');
      return r;
    },
    admin_content_reset(s, d) {
      const r = contentCall(() => content().reset(str(d.type, 'type'), str(d.id, 'id')));
      admins.audit(s.player.name, 'content_reset', `${d.type}/${d.id}`, '');
      return r;
    },
    // ---- artwork checklist: which images exist on this server (server/asset-report.js)
    admin_assets() {
      const index = game.assets.get();
      const r = assetReport(index);
      for (const sec of r.sections) for (const e of sec.entries) if (e.ok) e.url = index[e.key.toLowerCase()];
      return { ...r, missingMarkdown: missingMarkdown(r) };
    },
    // ---- live balance statistics (server/balance.js)
    admin_balance(s, d) {
      const hours = [24, 72, 168, 720, 2160].includes(Number(d.hours)) ? Number(d.hours) : 168;
      const who = ['human', 'bot', 'all'].includes(d.who) ? d.who : 'human';
      const activity = ['all', 'idle', 'boss', 'rift', 'coop', 'offline'].includes(d.activity) ? d.activity : 'all';
      return game.balance.query({ hours, who, activity });
    },
    // ---- XP curve test runs (server/levelSim.js)
    admin_levelsim_status() { return game.levelSim?.status() || { running: false, current: null, history: [] }; },
    admin_levelsim_start(s, d) {
      const sim = game.levelSim || fail('Not available');
      const hours = [3, 6, 12, 24, 48, 72, 168].includes(Number(d.hours)) ? Number(d.hours) : 24;
      let curve = null;
      if (Array.isArray(d.curve)) {
        curve = d.curve.slice(0, 100).map(p => [Math.round(Number(p?.[0])), Math.max(1, Math.round(Number(p?.[1])))]).filter(p => Number.isFinite(p[0]) && Number.isFinite(p[1]) && p[0] >= 1).sort((a, b) => a[0] - b[0]);
        if (curve.length < 2) fail('The curve needs at least 2 points');
      }
      try {
        const bots = d.bots === 'all' || ARCHETYPES[d.bots] ? d.bots : 'social';
        const r = sim.start({ curve, hours, schedule: d.schedule === 'natural' ? 'natural' : 'online', bots, label: String(d.label || '').slice(0, 40) }, s.player.name);
        admins.audit(s.player.name, 'levelsim_start', `${hours}h`, curve ? 'custom curve' : 'saved curve');
        return r;
      } catch (e) { fail(e.message); }
    },
    admin_levelsim_cancel() { return game.levelSim?.cancel(); },
    // ---- bot players
    admin_bots() {
      const b = game.bots || fail('Bots are not available');
      return { enabled: b.enabled, bots: b.list(), archetypes: Object.fromEntries(Object.entries(ARCHETYPES).map(([k, a]) => [k, a.label])) };
    },
    admin_bots_add(s, d) {
      const n = Math.max(1, Math.min(20, Math.floor(Number(d.count) || 1)));
      const made = game.bots.add(n, d.archetype && ARCHETYPES[d.archetype] ? d.archetype : null);
      admins.audit(s.player.name, 'add_bots', '-', made.map(x => `${x.name} (${x.archetype})`).join(', '));
      return { added: made };
    },
    admin_bots_remove(s, d) {
      const name = String(d.name || '');
      if (!name) fail('Choose a bot');
      const n = game.bots.remove(name);
      if (!n) fail('Bot not found');
      admins.audit(s.player.name, 'remove_bots', name, `${n} removed`);
      return { removed: n };
    },
    admin_bots_enable(s, d) {
      game.bots.setEnabled(!!d.on);
      admins.audit(s.player.name, d.on ? 'bots_on' : 'bots_off', '-', '');
    },
    admin_overview() {
      const accounts = store.allPlayerNames();
      const mem = process.memoryUsage();
      return {
        online: [...game.sessions.values()].filter(x => !x.sandbox).length, accounts: accounts.length, uptime: Math.round((Date.now() - game.startedAt) / 1000),
        memoryMb: Math.round(mem.rss / 1048576), buildId: game.buildId, node: process.version,
        groups: game.groups.size, coopBattles: [...game.groups.values()].filter(g => g.battle).length,
        auction: game.auction.stats(), settings: game.settings.values, settingDefs: SETTING_DEFS, tls: game.tls?.status() || null,
        admins: admins.list(), log: admins.log.slice(-60).reverse(), announcements: game.announcements.active(),
        onlineNames: [...game.sessions.values()].map(x => (x.sandbox ? `🧪 ${x.player.name} (sandbox)` : x.player.name)),
      };
    },
    admin_players(s, d) {
      const q = String(d.query || '').toLowerCase().trim();
      let list = store.allPlayerNames().map(a => store.findAccountById(a.id)).filter(Boolean).map(summary);
      if (q) list = list.filter(x => x.username.toLowerCase().includes(q) || x.hero?.name.toLowerCase().includes(q));
      const sorts = { online: (a, b) => b.online - a.online || (b.lastActive || 0) - (a.lastActive || 0), level: (a, b) => (b.hero?.level || 0) - (a.hero?.level || 0), gold: (a, b) => b.gold - a.gold, newest: (a, b) => b.createdAt - a.createdAt, name: (a, b) => a.username.localeCompare(b.username) };
      list.sort(sorts[d.sort] || sorts.online);
      return { total: list.length, rows: list.slice(0, 300) };
    },
    admin_player(s, d) {
      const { acc, p } = loadById(d.id);
      return {
        ...summary(acc),
        player: p ? {
          gold: p.gold, premium: p.premium || 0, materials: p.town?.materials || {}, inventory: p.inventory, mailbox: (p.mailbox || []).length,
          characters: Object.values(p.characters).map(c => ({ id: c.id, name: c.name, classId: c.classId, level: c.level, isMain: c.isMain, profession: c.profession || null })),
          stats: p.stats, zone: p.zone, unlockedZones: p.unlockedZones, town: Object.fromEntries(Object.entries(p.town?.buildings || {}).map(([k, b]) => [k, b.level])),
          xpBoost: xpBoostMult(p) > 1 ? p.xpBoost : null,
          expeditions: (p.expeditions || []).length, auctions: game.auction.data.listings.filter(l => l.sellerId === acc.id).length,
        } : null,
      };
    },
    // the player's full game data as JSON (for debugging balance with real characters); no login data in it
    admin_player_export(s, d) {
      const { acc, p } = loadById(d.id);
      if (!p) fail('No game data yet');
      admins.audit(s.player.name, 'export_player', acc.username, '');
      return { username: acc.username, exportedAt: Date.now(), buildId: game.buildId, player: p };
    },
    admin_kick(s, d) {
      const { acc } = loadById(d.id);
      kick(acc.id, 'You were disconnected by an admin.');
      admins.audit(s.player.name, 'kick', acc.username);
    },
    admin_ban(s, d) {
      const { acc } = loadById(d.id);
      if (admins.has(acc.username)) fail('Remove admin rights before banning an admin');
      const hours = Math.max(0, Number(d.hours) || 0);
      acc.banned = { reason: String(d.reason || 'No reason given').slice(0, 200), at: Date.now(), until: hours ? Date.now() + hours * 3600000 : null, by: s.player.name };
      acc.tokens = [];
      store.setAccount(acc);
      kick(acc.id, `You have been banned: ${acc.banned.reason}`);
      admins.audit(s.player.name, 'ban', acc.username, `${hours ? hours + 'h' : 'permanent'} — ${acc.banned.reason}`);
    },
    admin_unban(s, d) {
      const { acc } = loadById(d.id);
      delete acc.banned;
      store.setAccount(acc);
      admins.audit(s.player.name, 'unban', acc.username);
    },
    admin_give(s, d) {
      const { acc, p } = loadById(d.id);
      if (!p) fail('This account has no game data yet');
      const gold = Math.max(0, Math.min(1e9, Math.floor(Number(d.gold) || 0)));
      const premium = Math.max(0, Math.min(1e6, Math.floor(Number(d.premium) || 0)));
      const sigils = Math.max(0, Math.min(1000, Math.floor(Number(d.sigils) || 0))); // Pinnacle Sigils (given right away)
      const materials = {};
      for (const [k, v] of Object.entries(d.materials || {})) { const n = Math.floor(Number(v) || 0); if (MATERIALS[k] && n > 0) materials[k] = Math.min(1e6, n); }
      let item = null;
      if (d.item?.type) {
        const rng = createRng(randomSeed());
        const lvl = Math.max(1, Math.min(CONFIG.levelCap, Number(d.item.level) || hero(p)?.level || 1));
        if (d.item.type === 'unique') item = generateUnique(rng, lvl, UNIQUES[d.item.uniqueId] ? d.item.uniqueId : null);
        else if (d.item.type === 'set') item = generateSetItem(rng, lvl, SETS[d.item.setId] ? d.item.setId : null, d.item.baseId || null);
        else item = generateItem(rng, lvl, { baseId: ITEM_BASES[d.item.baseId] ? d.item.baseId : null, rarity: CONFIG.rarities.some(r => r.id === d.item.rarity) ? d.item.rarity : null });
      }
      if (!gold && !premium && !sigils && !Object.keys(materials).length && !item) fail('Nothing to give');
      if (sigils) pinnacleState(p).sigils += sigils;
      const note = String(d.note || 'A gift from the server admins.').slice(0, 200);
      if (item) sendMail(p, { item, from: 'Server', note });
      if (gold || premium || Object.keys(materials).length) sendMail(p, { gold, premium, materials: Object.keys(materials).length ? materials : null, from: 'Server', note });
      store.savePlayerSoon(p);
      const ses = game.sessions.get(acc.id);
      if (ses) { ses.stateDirty = true; game.toast(acc.id, `🎁 You received a gift: ${note} Check your mailbox in the Auction House.`, 'success'); }
      admins.audit(s.player.name, 'give', acc.username, [gold && `${gold} gold`, premium && `${premium} crystals`, sigils && `${sigils} pinnacle sigils`, ...Object.entries(materials).map(([k, v]) => `${v} ${k}`), item && item.name].filter(Boolean).join(', '));
      return { item };
    },
    admin_give_xp(s, d) {
      const { acc, p } = loadById(d.id);
      if (!p) fail('This account has no game data yet');
      const res = adminGrantXp(p, { target: String(d.target || 'hero'), mode: String(d.mode || 'xp'), amount: d.amount });
      const ses = game.sessions.get(acc.id);
      const changed = res.filter(r => r.from !== r.to);
      for (const a of checkAchievements(p)) if (ses) game.toast(acc.id, `Achievement unlocked: ${a.name} (+${a.reward.gold} gold)`, 'achievement');
      store.savePlayerSoon(p);
      if (ses) {
        ses.stateDirty = true;
        const what = d.mode === 'xp' ? `${Number(d.amount).toLocaleString('en')} XP` : changed.length ? changed.map(r => `${r.name} is now level ${r.to}`).join(', ') : 'experience';
        game.toast(acc.id, `✨ The server admins gave you ${d.mode === 'xp' ? what : `levels: ${what}`}.`, 'success');
      }
      const detail = res.map(r => `${r.name} ${r.from}→${r.to}`).join(', ');
      admins.audit(s.player.name, 'give_xp', acc.username, `${d.mode} ${d.amount} (${d.target}): ${detail}`);
      return { results: res };
    },
    // open a player's account in a new tab: "sandbox" = a throwaway copy (nothing is saved, other players are out of
    // reach), "real" = their actual account (every action is logged)
    admin_impersonate(s, d) {
      const { acc, p } = loadById(d.id);
      if (!p) fail('This account has no game data yet');
      const mode = d.mode === 'real' ? 'real' : 'sandbox';
      return { token: game.createImpersonation(s.player, acc, mode), mode };
    },
    // XP multiplier for one player (e.g. to try out classes): mult 1 removes it; hours 0 = until removed
    admin_xp_boost(s, d) {
      const { acc, p } = loadById(d.id);
      if (!p) fail('This account has no game data yet');
      const mult = Math.max(1, Math.min(100, Number(d.mult) || 1));
      const hours = Math.max(0, Math.min(24 * 90, Number(d.hours) || 0));
      if (mult <= 1) delete p.xpBoost;
      else p.xpBoost = { mult, until: hours ? Date.now() + hours * 3600e3 : null, by: s.player.name };
      store.savePlayerSoon(p);
      const ses = game.sessions.get(acc.id);
      if (ses) {
        ses.stateDirty = true;
        game.toast(acc.id, mult > 1 ? `⚡ The admins boosted your experience gain: ×${mult}${hours ? ` for ${hours} h` : ''}.` : 'Your experience boost has ended.', 'success');
      }
      admins.audit(s.player.name, 'xp_boost', acc.username, mult > 1 ? `×${mult}${hours ? ` for ${hours} h` : ' until removed'}` : 'removed');
      return { xpBoost: p.xpBoost || null };
    },
    // an ember flame on a player's screen (d.id) or on everyone's who is online (d.all); amount: embers it gives (empty = random)
    admin_spawn_flame(s, d) {
      const amount = d.amount === '' || d.amount == null ? null : Math.max(1, Math.min(100000, Math.floor(Number(d.amount) || 0))) || null;
      let n = 0, who;
      if (d.all) { for (const id of game.sessions.keys()) if (!game.bots?.isBot(id) && game.spawnFlameFor(id, { amount, by: s.player.name })) n++; who = 'everyone online'; }
      else {
        const { acc } = loadById(d.id);
        if (!game.spawnFlameFor(acc.id, { amount, by: s.player.name })) fail(`${acc.username} is not online`);
        n = 1; who = acc.username;
      }
      admins.audit(s.player.name, 'spawn_flame', who, `${n} flame${n === 1 ? '' : 's'}${amount ? `, ${amount} embers each` : ''}`);
      return { spawned: n };
    },
    admin_reset_password(s, d) {
      const { acc } = loadById(d.id);
      const pw = crypto.randomBytes(6).toString('base64url');
      setPassword(store, acc, pw);
      kick(acc.id, 'Your password was reset by an admin.');
      admins.audit(s.player.name, 'reset_password', acc.username);
      return { password: pw };
    },
    admin_delete(s, d) {
      const { acc } = loadById(d.id);
      if (String(d.confirm || '') !== acc.username) fail('Type the exact username to confirm');
      if (admins.has(acc.username)) fail('Remove admin rights first');
      kick(acc.id, 'Your account was deleted.');
      if (game.groupOf(acc.id)) { try { game.leaveGroup(acc.id); } catch { /* ignore */ } }
      game.sessions.delete(acc.id);
      game.auction.removeSeller(acc.id);
      store.deleteAccount(acc);
      admins.audit(s.player.name, 'delete', acc.username);
    },
    admin_settings(s, d) {
      game.settings.set(d.changes || {});
      admins.audit(s.player.name, 'settings', '-', JSON.stringify(d.changes || {}));
      return game.settings.values;
    },
    admin_broadcast(s, d) {
      const text = String(d.text || '').trim().slice(0, 500);
      if (!text) fail('Message is empty');
      const hours = Math.max(0, Math.min(24 * 365, Number(d.hours ?? 168)));
      const a = game.announce(text, s.player.name, hours);
      admins.audit(s.player.name, 'announce', '-', `${hours ? hours + 'h' : 'until deleted'}: ${text}`);
      return a;
    },
    admin_suggestions() { return { list: game.suggestions.all(), counts: game.suggestions.counts() }; },
    admin_suggestion_update(s, d) {
      const sg = game.suggestions.update(String(d.id), { status: d.status, reply: d.reply });
      if (!sg) fail('Suggestion not found');
      admins.audit(s.player.name, 'suggestion', sg.name, `${sg.status}${d.reply !== undefined ? ' + reply' : ''}`);
      return { suggestion: sg };
    },
    admin_suggestion_delete(s, d) {
      if (!game.suggestions.remove(String(d.id))) fail('Suggestion not found');
      admins.audit(s.player.name, 'delete_suggestion', '-', String(d.id));
    },
    admin_announcement_delete(s, d) {
      if (!game.announcements.remove(String(d.id))) fail('Announcement not found');
      game.broadcast({ t: 'announcement_removed', id: String(d.id) });
      admins.audit(s.player.name, 'delete_announcement', '-', String(d.id));
    },
  };
}
