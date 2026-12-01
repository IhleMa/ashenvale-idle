// Unique items and item sets — defined in content/legendaries.json.
// Uniques: fixed name, base and bonus stats plus a special effect (proc or passive).
// Sets: epic pieces that grant bonuses when several pieces of the same set are equipped.
//
// Proc format: { trigger, chance, icd?, once?, filter?, target, effect, name }
//   trigger: 'hit' (you deal direct damage) | 'crit' | 'struck' (you take damage) | 'heal' (you heal with an ability)
//            'kill' | 'cast' (you use an ability) | 'lowHp' (your health drops below 30%)
//   filter: { ability } one ability, { taunt: true } any ability that taunts, { area: true }, { school }
//   target:  'self' | 'target' | 'source' | 'randomEnemy' | 'lowestAlly' | 'allAllies'
//   effect:  any ability effect (damage/heal/status/shield/resource) plus
//            { kind:'reflect', pct } · { kind:'healPct', pct } · { kind:'shieldPct', pct, duration } · { kind:'cooldowns', seconds }
// Passive format: { damageVsBossMore, damageVsHighHpMore ("more" damage: several multiply), costPct, doubleStrike }
// Images: assets/items/unique_<id>.png and assets/items/set_<setId>_<baseId>.png (fall back to the base item image)
import { generateItem, ITEM_BASES, itemStats, itemName, rollAffixes } from './items.js';
import { rarityById } from '../config.js';

import { CONTENT, withIds, onContentReload } from '../content.js';

const LG = CONTENT.legendaries;
export const UNIQUES = withIds(LG.uniques);
export const SETS = withIds(LG.sets);
export const DROP_CHANCE = LG.dropChance;
onContentReload(() => { withIds(UNIQUES); withIds(SETS); });

// ---------------------------------------------------------------- generation
// Zone-exclusive items ("zones": [...]) only drop in those zones; items without "zones" drop everywhere.
// zoneId null (e.g. co-op encounters) = any item.
export const dropsIn = (def, zoneId) => !zoneId || !def.zones?.length || def.zones.includes(zoneId);

export function generateUnique(rng, level, uniqueId = null, zoneId = null) {
  const pool = Object.values(UNIQUES).filter(u => !u.pinnacle && u.minLevel <= Math.max(level, 1) && dropsIn(u, zoneId)); // pinnacle uniques only drop from their boss
  const u = UNIQUES[uniqueId] || (pool.length ? pool[Math.floor(rng() * pool.length)] : null);
  if (!u) return null;
  const lvl = Math.max(u.minLevel, Math.round(level));
  const item = generateItem(rng, lvl, { baseId: u.baseId, rarity: 'legendary' });
  item.uniqueStats = JSON.parse(JSON.stringify(u.stats)); // fixed unique stats, on top of the random affixes
  item.stats = itemStats(item);
  item.name = u.name;
  item.unique = u.id;
  return item;
}

// Brings an existing unique up to its current definition (base, slot, who can use it, fixed stats, name), so changes
// in the content editor reach items that dropped before. Random affixes, level, sockets, gems, enchantment and
// soulbinding stay. Returns null if nothing changed, else { slotChanged, oldSlot }.
export function syncUniqueItem(item) {
  const u = item?.unique ? UNIQUES[item.unique] : null;
  const base = u && ITEM_BASES[u.baseId];
  if (!base) return null;
  const oldSlot = item.slot;
  let changed = false;
  const set = (k, v) => { if (JSON.stringify(item[k] ?? null) !== JSON.stringify(v ?? null)) { item[k] = v === undefined ? undefined : JSON.parse(JSON.stringify(v)); changed = true; } };
  set('baseId', base.id);
  set('slot', base.slot);
  set('classes', base.classes);
  set('uniqueStats', u.stats || {});
  set('name', u.name);
  if (!changed) return null;
  if (item.classes === undefined) delete item.classes;
  item.stats = itemStats(item);
  if (item.statRef) item.statRef.stats = itemStats({ ...item, level: item.statRef.level });
  return { slotChanged: item.slot !== oldSlot, oldSlot };
}

// Items from before tiered affixes: re-roll their affixes in the new system, keeping base, level, rarity, sockets,
// gems, enchantment, unique/set identity and soulbinding. Gear scaled down by ascension rolls at its original level.
export function migrateLegacyItem(item, rng = Math.random) {
  // crit became "% increased" (Path of Exile style, ×13): enchantments made before keep their old flat value otherwise
  for (const e of [item?.enchant, item?.statRef?.enchant]) if (e?.stat === 'critChance' && !e.critInc) { e.value = Math.round(e.value * 13 * 1000) / 1000; e.critInc = true; }
  if (!item || item.affixes || !ITEM_BASES[item.baseId]) return false;
  const level = item.level;
  item.level = item.statRef?.level || level;
  rollAffixes(rng, item, rarityById(item.rarity)?.affixes || 0);
  item.level = level;
  if (item.unique && UNIQUES[item.unique]) item.uniqueStats = JSON.parse(JSON.stringify(UNIQUES[item.unique].stats));
  item.stats = itemStats(item);
  if (item.statRef) item.statRef.stats = itemStats({ ...item, level: item.statRef.level });
  if (!item.unique && !item.set) item.name = itemName({ ...item, level: item.statRef?.level || level });
  return true;
}

export function generateSetItem(rng, level, setId = null, baseId = null, zoneId = null) {
  const pool = Object.values(SETS).filter(s => s.minLevel <= Math.max(level, 1) && dropsIn(s, zoneId));
  const set = SETS[setId] || (pool.length ? pool[Math.floor(rng() * pool.length)] : null);
  if (!set) return null;
  const bases = Object.keys(set.pieces);
  const base = baseId && set.pieces[baseId] ? baseId : bases[Math.floor(rng() * bases.length)];
  const lvl = Math.max(set.minLevel, Math.round(level));
  const item = generateItem(rng, lvl, { baseId: base, rarity: 'epic' });
  item.name = set.pieces[base];
  item.set = set.id;
  return item;
}

// ---------------------------------------------------------------- equipped effects
export function equippedSetCounts(ch) {
  const counts = {};
  const seen = new Set();
  for (const it of Object.values(ch.equipment || {})) {
    if (!it?.set) continue;
    const k = `${it.set}:${it.baseId}`;
    if (seen.has(k)) continue;
    seen.add(k);
    counts[it.set] = (counts[it.set] || 0) + 1;
  }
  return counts;
}

export function activeSetBonuses(ch) {
  const out = [];
  for (const [setId, n] of Object.entries(equippedSetCounts(ch))) {
    for (const [need, bonus] of Object.entries(SETS[setId]?.bonuses || {})) if (n >= Number(need)) out.push({ setId, need: Number(need), ...bonus });
  }
  return out;
}

// Stat bonuses from sets (merged into computeStats)
export function setStatBonuses(ch) {
  const out = {};
  for (const b of activeSetBonuses(ch)) for (const [k, v] of Object.entries(b.stats || {})) out[k] = (out[k] || 0) + v;
  return out;
}

// Procs and passives from uniques and set bonuses (used by the combat engine)
export function equipmentEffects(ch) {
  const procs = [];
  const passives = {};
  // "…More" passives multiply with each other ((1 + a) × (1 + b) − 1), everything else adds up
  const addPassive = p => { for (const [k, v] of Object.entries(p || {})) passives[k] = k.endsWith('More') ? (1 + (passives[k] || 0)) * (1 + v) - 1 : (passives[k] || 0) + v; };
  for (const it of Object.values(ch.equipment || {})) {
    const u = it?.unique ? UNIQUES[it.unique] : null;
    if (!u) continue;
    for (const p of u.procs || []) procs.push({ ...p });
    addPassive(u.passive);
  }
  for (const b of activeSetBonuses(ch)) {
    for (const p of b.procs || []) procs.push({ ...p });
    addPassive(b.passive);
  }
  return { procs, passives };
}

export function specialItemImageKeys(item) {
  if (item.unique) return [`items/unique_${item.unique}`];
  if (item.set) return [`items/set_${item.set}_${item.baseId}`, `items/set_${item.set}`];
  return [];
}

export { ITEM_BASES };
