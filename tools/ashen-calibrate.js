// Ashen calibration: node tools/ashen-calibrate.js <players.json.gz | .json> [fights]
// Runs every real player's active party (admin dashboard: "⬇ Export all players") through the last Normal zone and
// every Ashen zone and prints win rate and average fight time. "★" rows are the two strongest parties with
// perfected gear (every non-unique affix at T1 with a max roll) — what "almost perfect gear" can do.
//   BOSS=1   fight the zone bosses instead of normal packs
//   ONLY=A12 only that column (e.g. with many fights)
//   FIT=1    suggest new scales: for every zone the "wall" (the multiplier where the strongest real party wins half
//            its fights), times a ramp from RAMP_START (Ashen 1) to RAMP_END (last zone; above 1 = beyond today's
//            strongest party) → /tmp/ashen-fit.json, ready for content/zones/_settings.json "ashen".zones
import fs from 'node:fs';
import zlib from 'node:zlib';
import { createBattle, runToEnd } from '../shared/combat.js';
import { buildPartyUnits } from '../shared/party.js';
import { idleWaves, bossWaves } from '../shared/encounters.js';
import { createRng } from '../shared/rng.js';
import { ASHEN, zoneOrder, lastZone, ashenScale } from '../shared/difficulty.js';
import { computeStats, powerRating } from '../shared/stats.js';
import { itemStats } from '../shared/data/items.js';
import * as L from '../server/playerLogic.js';

const file = process.argv[2];
const FIGHTS = Number(process.argv[3] || 8);
const BOSS = !!process.env.BOSS;
if (!file) { console.log('usage: node tools/ashen-calibrate.js <players.json.gz> [fights]'); process.exit(1); }
const raw = fs.readFileSync(file);
const data = JSON.parse((file.endsWith('.gz') ? zlib.gunzipSync(raw) : raw).toString());
const list = data.players || (data.player ? [{ username: data.username, player: data.player }] : []);

const parties = [];
for (const { username, player } of list) {
  try { L.migratePlayer(player); } catch { /* old data */ }
  const chars = L.activePartyChars(player).filter(Boolean);
  if (!chars.length) continue;
  parties.push({ name: username, chars, power: chars.reduce((s, c) => s + powerRating(computeStats(c)), 0) });
}
parties.sort((a, b) => b.power - a.power);
const perfected = chars => chars.map(c => {
  const k = structuredClone(c);
  for (const it of Object.values(k.equipment)) if (it?.affixes?.length && !it.unique) { for (const a of it.affixes) { a.tier = Math.min(a.tier, 1); a.roll = 1; } it.stats = itemStats(it); }
  return k;
});

function run(chars, zoneId, { ashen, scale }) {
  let wins = 0, t = 0;
  for (let i = 0; i < FIGHTS; i++) {
    const fixedLevel = ashen ? ASHEN.level : null;
    const waves = BOSS ? bossWaves(zoneId, 60, { fixedLevel }) : idleWaves(zoneId, 60, createRng(1000 + i), chars.length, { fixedLevel, enemiesPerFight: ashen ? ASHEN.enemiesPerFight : null, mixed: ashen });
    const b = createBattle({ seed: 50 + i, allies: buildPartyUnits(chars, { ownerId: 'p', ownerName: 'p' }), waves, scale });
    runToEnd(b);
    if (b.state === 'victory') { wins++; t += b.time; }
  }
  return { win: wins / FIGHTS, time: wins ? t / wins : null };
}
const wall = (chars, zoneId) => {
  let lo = 0.5, hi = 400;
  for (let k = 0; k < 12; k++) { const m = Math.sqrt(lo * hi); if (run(chars, zoneId, { ashen: true, scale: { hp: m, damage: m } }).win >= 0.5) lo = m; else hi = m; }
  return Math.sqrt(lo * hi);
};
const cell = r => `${String(Math.round(r.win * 100)).padStart(3)}% ${r.time ? (r.time.toFixed(0) + 's').padStart(4) : '   -'}`;

if (process.env.FIT) {
  const top = parties.slice(0, Number(process.env.REF || 2));
  const RS = Number(process.env.RAMP_START || 0.06), RE = Number(process.env.RAMP_END || 1.25);
  const zs = zoneOrder(), out = {};
  console.log(`walls of ${top.map(p => p.name).join(', ')} (best counts), ramp ×${RS} → ×${RE}`);
  zs.forEach((z, i) => {
    const w = Math.max(...top.map(p => wall(p.chars, z.id)));
    const m = Math.round(w * RS * (RE / RS) ** (i / Math.max(1, zs.length - 1)) * 10) / 10;
    out[z.id] = { hp: m, damage: m, bossHp: m, bossDamage: m };
    console.log(`${z.name.padEnd(22)} wall ×${w.toFixed(1).padStart(5)} → ×${m}`);
  });
  fs.writeFileSync('/tmp/ashen-fit.json', JSON.stringify(out, null, 2));
  console.log('suggested scales: /tmp/ashen-fit.json');
  process.exit(0);
}

const rows = [...parties.slice(0, 2).map(p => ({ name: `★ ${p.name} (perfect gear)`, chars: perfected(p.chars) })), ...parties.slice(0, Number(process.env.TOP || 9))];
const cols = zoneOrder().map((z, i) => ({ z, h: `A${i + 1}` })).filter(c => !process.env.ONLY || process.env.ONLY.split(',').includes(c.h));
console.log(`${parties.length} parties · ${FIGHTS} ${BOSS ? 'boss fights' : 'fights'} per cell · win % and average time of won fights\n`);
console.log('party'.padEnd(30) + [...(process.env.ONLY ? [] : ['Normal end']), ...cols.map(c => c.h)].map(h => h.padStart(10)).join(''));
const last = lastZone();
for (const pt of rows) {
  const cells = process.env.ONLY ? [] : [run(pt.chars, last.id, { ashen: false, scale: (BOSS ? last.bossScale : last.scale) || { hp: 1, damage: 1 } })];
  for (const { z } of cols) cells.push(run(pt.chars, z.id, { ashen: true, scale: ashenScale(z.id, BOSS) }));
  console.log(pt.name.slice(0, 29).padEnd(30) + cells.map(c => cell(c).padStart(10)).join(''));
}
