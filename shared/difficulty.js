// Difficulties: Normal (the zones as they are) and Ashen (content/zones/_settings.json "ashen"): every zone again,
// all enemies at a fixed level with per-zone health/damage scaling, better rewards and the exclusive T0 affix tier.
// The last Normal zone boss opens the first Ashen zone; every Ashen boss opens the next one.
import { CONTENT, onContentReload } from './content.js';
import { ZONES } from './data/zones.js';

export const ASHEN = CONTENT.zones.ashen || { name: 'Ashen', level: 60, zones: {} };
onContentReload(() => Object.assign(ASHEN, CONTENT.zones.ashen || {}));

export const zoneOrder = () => Object.values(ZONES).sort((a, b) => a.order - b.order);
export const lastZone = () => zoneOrder().at(-1);
export const isAshen = d => d === 'ashen';
export const difficultyName = d => (isAshen(d) ? ASHEN.name || 'Ashen' : 'Normal');

// health/damage multipliers of a zone on Ashen (boss: the zone boss fight)
export function ashenScale(zoneId, boss = false) {
  const z = ASHEN.zones?.[zoneId] || {};
  return boss ? { hp: z.bossHp ?? z.hp ?? 1, damage: z.bossDamage ?? z.damage ?? 1 } : { hp: z.hp ?? 1, damage: z.damage ?? 1 };
}

// the zone an Ashen boss kill opens next (null after the last one)
export function nextAshenZone(zoneId) {
  const list = zoneOrder();
  const i = list.findIndex(z => z.id === zoneId);
  return i >= 0 ? list[i + 1] || null : null;
}

// a player's zone choice on a difficulty is allowed
export function zoneOpen(p, zoneId, difficulty) {
  return isAshen(difficulty) ? (p.ashenZones || []).includes(zoneId) : (p.unlockedZones || []).includes(zoneId);
}

// Zone bosses have a cooldown per zone and difficulty (content/zones/_settings.json "bossCooldownMinutes"),
// started by every boss fight, won or lost. p.bossCooldowns = { "<zoneId>:<difficulty>": until (ms) }.
export const bossCooldownMs = () => Math.max(0, Number(CONTENT.zones.bossCooldownMinutes ?? 10)) * 60000;
const cdKey = (zoneId, difficulty) => `${zoneId}:${isAshen(difficulty) ? 'ashen' : 'normal'}`;
export function bossCooldownLeft(p, zoneId, difficulty, now = Date.now()) {
  return Math.max(0, (p?.bossCooldowns?.[cdKey(zoneId, difficulty)] || 0) - now);
}
export function startBossCooldown(p, zoneId, difficulty, now = Date.now()) {
  const ms = bossCooldownMs();
  if (!ms) return;
  p.bossCooldowns = Object.fromEntries(Object.entries(p.bossCooldowns || {}).filter(([, t]) => t > now)); // drop expired ones
  p.bossCooldowns[cdKey(zoneId, difficulty)] = now + ms;
}
export const fmtCooldown = ms => { const s = Math.ceil(ms / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
