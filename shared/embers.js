// Ember rerolling (settings: content/items/_settings.json "embers").
// Pick one affix on an item and pay embers: it turns into a random affix of the same type (prefix stays prefix) at a
// random tier the item level allows — never the Ashen-only T0. The player then keeps the old affix or takes the new
// one. The auto-reroller repeats this until one of the wanted affixes (optionally at a minimum tier) comes up.
import { CONTENT } from './content.js';
import { AFFIXES, AFFIX_TIERS, affixAllowed, tiersAt, itemStats, itemName } from './data/items.js';

export const EMBER = () => CONTENT.items.embers || { tiers: [], cost: 30, drops: {}, shopDailyCap: 0, autoMaxTries: 20000 };
export const EMBER_MATERIALS = () => EMBER().tiers.map(t => t.material);
export const emberTierOfMaterial = m => EMBER().tiers.find(t => t.material === m) || null;

// the ember tier for an item level (or an enemy level, for drops)
export function emberTierFor(level) {
  const tiers = EMBER().tiers;
  return tiers.find(t => level <= t.maxLevel) || tiers[tiers.length - 1] || null;
}
export const emberCost = item => ({ material: emberTierFor(item.level)?.material, count: EMBER().cost });

// why this item can't be rerolled (null = it can)
export function rerollBlocker(item) {
  if (!item) return 'Item not found';
  if (item.unique) return 'Unique items can\'t be rerolled';
  if (item.set) return 'Set items can\'t be rerolled';
  if (item.statRef) return 'Reforge this item back to its original level first';
  if (!item.affixes?.length) return 'This item has no affixes';
  return null;
}

// affixes a given affix slot can turn into: same type, allowed on the slot, not already elsewhere on the item
export function rerollPool(item, index) {
  const cur = item.affixes[index];
  const type = AFFIXES[cur?.stat]?.type;
  if (!type) return [];
  const others = new Set(item.affixes.filter((_, i) => i !== index).map(a => a.stat));
  return Object.keys(AFFIXES).filter(k => AFFIXES[k].type === type && affixAllowed(k, item.slot) && !others.has(k));
}
// tiers a reroll can give at this item level (the exclusive T0 never)
export const rerollTiers = item => tiersAt(item.level).filter(t => !t.exclusive);

const pick = (rng, list, weight) => {
  const total = list.reduce((s, x) => s + weight(x), 0);
  let r = rng() * total;
  for (const x of list) if ((r -= weight(x)) <= 0) return x;
  return list[list.length - 1];
};
export function rollReplacement(rng, item, index) {
  const pool = rerollPool(item, index), tiers = rerollTiers(item);
  if (!pool.length || !tiers.length) return null;
  const stat = pick(rng, pool, k => AFFIXES[k].weight || 1);
  return { stat, tier: pick(rng, tiers, t => t.weight).tier, roll: Math.round(rng() * 1000) / 1000 };
}

// put a new affix into the item and refresh its stats and name
export function applyAffix(item, index, affix) {
  item.affixes[index] = { stat: affix.stat, tier: affix.tier, roll: affix.roll };
  item.stats = itemStats(item);
  item.name = itemName(item);
}

// does a rolled affix meet the auto-reroller's targets? (maxTier: worst tier still accepted, e.g. 3 = T3 or better)
export const matchesTarget = (affix, { stats, maxTier = null }) => stats.includes(affix.stat) && (maxTier == null || affix.tier <= maxTier);

// the chance that one reroll hits the targets (for the UI: expected tries and embers)
export function targetChance(item, index, { stats, maxTier = null }) {
  const pool = rerollPool(item, index), tiers = rerollTiers(item);
  const wTotal = pool.reduce((s, k) => s + (AFFIXES[k].weight || 1), 0);
  const tTotal = tiers.reduce((s, t) => s + t.weight, 0);
  if (!wTotal || !tTotal) return 0;
  const pStat = pool.filter(k => stats.includes(k)).reduce((s, k) => s + (AFFIXES[k].weight || 1), 0) / wTotal;
  const pTier = tiers.filter(t => maxTier == null || t.tier <= maxTier).reduce((s, t) => s + t.weight, 0) / tTotal;
  return pStat * pTier;
}

export const bestRerollTier = item => Math.min(...rerollTiers(item).map(t => t.tier));
export { AFFIX_TIERS };
