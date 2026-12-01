// Ashen calibration: node tools/ashen-calibrate.js <players.json.gz | .json> [fights]
// Runs every real player's active party (from "⬇ Export all players") and a near-perfect party through the last
// Normal zone and every Ashen zone, and prints win rate and average fight time — the data for tuning
// content/zones/_settings.json "ashen".zones. FIT=1 also suggests scales: the base for every zone (as hard as the
// last Normal zone for the strongest real party) times a ramp from RAMP_START (Ashen 1) to RAMP_END (last zone).
import fs from 'node:fs';
import zlib from 'node:zlib';
import { createBattle, runToEnd } from '../shared/combat.js';
import { buildPartyUnits } from '../shared/party.js';
import { idleWaves, bossWaves } from '../shared/encounters.js';
import { createRng } from '../shared/rng.js';
import { ASHEN, zoneOrder, lastZone, ashenScale } from '../shared/difficulty.js';
import { computeStats, powerRating } from '../shared/stats.js';
import { generateItem, itemStats, AFFIX_TIERS, itemName } from '../shared/data/items.js';
import { createCharacter, syncTree, autoLoadout } from '../shared/character.js';
import { SUBCLASSES } from '../shared/data/subclasses.js';
import * as L from '../server/playerLogic.js';

const file = process.argv[2];
const FIGHTS = Number(process.argv[3] || 8);
if (!file) { console.log('usage: node tools/ashen-calibrate.js <players.json.gz> [fights]'); process.exit(1); }
const raw = fs.readFileSync(file);
const data = JSON.parse((file.endsWith('.gz') ? zlib.gunzipSync(raw) : raw).toString());
const list = data.players || (data.player ? [{ username: data.username, player: data.player }] : []);

// ---- parties
const parties = [];
for (const { username, player } of list) {
  try { L.migratePlayer(player); } catch { /* old data */ }
  const chars = L.activePartyChars(player).filter(Boolean);
  if (!chars.length) continue;
  const power = chars.reduce((s, c) => s + powerRating(computeStats(c)), 0);
  parties.push({ name: username, chars, power, level: Math.max(...chars.map(c => c.level)) });
}
parties.sort((a, b) => b.power - a.power);

// near-perfect gear: per slot the best of many legendary items with every affix at the top tier, max roll
const rng = createRng(7);
const best = AFFIX_TIERS.filter(t => !t.exclusive).sort((a, b) => a.tier - b.tier)[0].tier;
function perfectChar(classId, i) {
  const ch = createCharacter({ id: 'pf' + i, name: classId, classId, isMain: i === 0, level: 60 });
  ch.subclass = Object.values(SUBCLASSES).find(s => s.classId === classId)?.id || null;
  syncTree(ch); ch.loadout = autoLoadout(ch);
  for (const slot of Object.keys(ch.equipment)) {
    let top = null, topPow = -1;
    for (let t = 0; t < 4000 && topPow < Infinity; t++) {
      const it = generateItem(rng, 60, { minRarity: 'legendary' });
      if (it.slot !== slot || (it.classes && !it.classes.includes(classId))) continue;
      for (const a of it.affixes) { a.tier = best; a.roll = 1; }
      it.stats = itemStats(it); it.name = itemName(it);
      ch.equipment[slot] = it;
      const pw = powerRating(computeStats(ch));
      if (pw > topPow) { topPow = pw; top = it; }
      if (t > 600 && top) break;
    }
    ch.equipment[slot] = top;
  }
  return ch;
}
const perfect = ['warrior', 'cleric', 'mage', 'rogue'].map(perfectChar);
parties.unshift({ name: '★ near-perfect', chars: perfect, power: perfect.reduce((s, c) => s + powerRating(computeStats(c)), 0), level: 60, perfect: true });

// ---- fights
function run(party, zoneId, { ashen, boss, scale }) {
  let wins = 0, t = 0;
  for (let i = 0; i < FIGHTS; i++) {
    const r = createRng(1000 + i);
    const waves = boss ? bossWaves(zoneId, 60, { fixedLevel: ashen ? ASHEN.level : null }) : idleWaves(zoneId, 60, r, party.chars.length, { fixedLevel: ashen ? ASHEN.level : null });
    const b = createBattle({ seed: 50 + i, allies: buildPartyUnits(party.chars, { ownerId: 'p', ownerName: party.name }), waves, scale });
    runToEnd(b);
    if (b.state === 'victory') { wins++; t += b.time; }
  }
  return { win: wins / FIGHTS, time: wins ? t / wins : null };
}
const fmtR = r => `${String(Math.round(r.win * 100)).padStart(3)}% ${r.time ? (r.time.toFixed(0) + 's').padStart(5) : '    -'}`;

const show = parties.slice(0, Number(process.env.TOP || 6));
console.log(`${list.length} players, ${parties.length - 1} with a party. Fights per cell: ${FIGHTS}. Columns: win % and average time of won fights.\n`);
console.log('party'.padEnd(24) + 'power'.padStart(8) + '  ' + ['Normal last', ...zoneOrder().map((z, i) => `A${i + 1}`)].map(h => h.padStart(10)).join(''));
const last = lastZone();
for (const pt of show) {
  const cells = [run(pt, last.id, { ashen: false, scale: last.scale || { hp: 1, damage: 1 } })];
  for (const z of zoneOrder()) cells.push(run(pt, z.id, { ashen: true, scale: ashenScale(z.id) }));
  console.log(pt.name.slice(0, 23).padEnd(24) + String(Math.round(pt.power)).padStart(8) + '  ' + cells.map(c => fmtR(c).padStart(10)).join(''));
}

if (process.env.FIT) {
  // base: the Ashen multiplier per zone that makes it as hard (fight time) as the last Normal zone for the strongest real party
  const ref = parties.find(p => !p.perfect);
  const target = run(ref, last.id, { ashen: false, scale: last.scale || { hp: 1, damage: 1 } });
  const RS = Number(process.env.RAMP_START || 1.4), RE = Number(process.env.RAMP_END || 6);
  const zs = zoneOrder(), out = {};
  console.log(`\nreference: ${ref.name} — last Normal zone ${fmtR(target)}`);
  zs.forEach((z, i) => {
    let lo = 0.02, hi = 50;
    for (let k = 0; k < 14; k++) {
      const m = Math.sqrt(lo * hi);
      const r = run(ref, z.id, { ashen: true, scale: { hp: m, damage: m } });
      const harder = r.win < target.win - 0.05 || (r.time ?? 1e9) > (target.time ?? 0);
      if (harder) hi = m; else lo = m;
    }
    const base = Math.sqrt(lo * hi);
    const ramp = RS * (RE / RS) ** (i / Math.max(1, zs.length - 1));
    const m = Math.round(base * ramp * 100) / 100;
    out[z.id] = { hp: m, damage: m, bossHp: Math.round(m * 1.1 * 100) / 100, bossDamage: m };
    console.log(`${z.name.padEnd(22)} base ×${base.toFixed(2)}  ramp ×${ramp.toFixed(2)}  → ×${m}`);
  });
  fs.writeFileSync('/tmp/ashen-fit.json', JSON.stringify(out, null, 2));
  console.log('\nsuggested scales written to /tmp/ashen-fit.json');
}
