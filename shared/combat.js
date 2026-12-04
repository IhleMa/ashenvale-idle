// Deterministic combat simulation. No DOM, no timers: call stepBattle() once per tick.
// The server runs this authoritatively; the same code is used for offline progression.
import { CONFIG } from './config.js';
import { CLASSES } from './data/classes.js';
import { ABILITIES } from './data/abilities.js';
import { STATUSES } from './data/statuses.js';
import { ENEMIES, enemyStatsAt } from './data/enemies.js';
import { MINIONS } from './data/minions.js';
import { computeStats } from './stats.js';
import { combatGems } from './gems.js';
import { equipmentEffects } from './data/legendaries.js';
import { createRng } from './rng.js';
import { mutatedAbilities } from './skilltree.js';
import { resolveRule, hpPct, hasStatus, enemiesOf, alliesOf, ownMinions, aggroTargetOf, isImmune } from './rules.js';

const C = CONFIG.combat;
const DT = C.tickMs / 1000;

// ---------------------------------------------------------------- unit factories
export function makeCharacterUnit(ch, { ownerId, ownerName, position, bonuses = {}, vsEnemy = null }) {
  const cls = CLASSES[ch.classId];
  const s = computeStats(ch);
  const role = CONFIG.roles[ch.role] || {};
  const fx = equipmentEffects(ch); // uniques & set bonuses
  return {
    procs: fx.procs.map(p => ({ ...p, lastAt: -1e9, used: false })), passives: fx.passives,
    uid: 0, side: 'A', kind: 'character', name: ch.name, defId: ch.classId, classId: ch.classId, subclass: ch.subclass || null,
    charId: ch.id, ownerId, ownerName, isMain: !!ch.isMain, portrait: ch.portrait || null,
    level: ch.level, ...(ch.syncedFrom ? { syncedFrom: ch.syncedFrom } : {}), role: ch.role, tags: ['hero'], position,
    stats: s, maxHp: s.maxHp, hp: s.maxHp,
    resource: cls.resource.start, resourceMax: cls.resource.max, resourceDef: cls.resource,
    cooldowns: {}, statuses: [], alive: true, notes: [], hpHist: [], usedOnce: {},
    loadout: [...ch.loadout], ranks: { ...ch.abilities }, abilityDefs: mutatedAbilities(ch) /* subclass mutators */, rules: JSON.parse(JSON.stringify(ch.rules)),
    basicAttack: cls.basicAttack,
    traits: cls.traits || null, // class traits (Druid: livingSeed)
    threatMult: (cls.threatMult || 1) * (role.threatMult || 1),
    bonuses: {
      damagePct: (role.damagePct || 0) + (bonuses.damagePct || 0) + s.damagePct,
      healingPct: (role.healingPct || 0) + (bonuses.healingPct || 0) + s.healingPct,
      damageTakenPct: (role.damageTakenPct || 0) + (bonuses.damageTakenPct || 0) + s.damageTakenPct,
      buffDurationPct: (role.buffDurationPct || 0) + (s.buffDurationPct || 0),
      allStatsPct: bonuses.allStatsPct || 0,
      dotDamagePct: s.dotDamagePct || 0,
      dotDurationPct: s.dotDurationPct || 0,
      poisonSpeedPct: s.poisonSpeedPct || 0, // Venom Rush (rogue keystone): your poison ticks faster…
      poisonSpeedAt: s.poisonSpeedAt || 0, // …once the target has this many poison stacks
    },
    actionTimer: 0.3 + position * 0.25,
    danger: 0,
    vsEnemy, // bestiary mastery: { enemyId: damage bonus }
    stat: newStat(), // per-fight totals for the balance dashboard
    // item affixes that act in combat; read through mod() like status modifiers
    gearMods: { dodge: Math.min(C.dodgeCap ?? 0.4, s.dodge), thornsPct: s.thornsPct, cooldownRatePct: s.cooldownPct, resourceRegenPct: s.resourceRegenPct, threatPct: s.threatPct,
      lifeSteal: s.lifeSteal, blockChance: s.blockChance, hpRegen: s.hpRegen, healingTakenPct: s.healingReceivedPct, shieldPct: s.shieldPct,
      physDamagePct: s.physDamagePct, magDamagePct: s.magDamagePct, executeDamagePct: s.executeDamagePct, damageVsBossPct: s.damageVsBossPct },
    gemDyn: gemDynamics(ch, s),
    minionBonus: { damagePct: s.minionDamagePct || 0, hpPct: s.minionHpPct || 0, durationPct: s.minionDurationPct || 0, extraMax: s.minionMax || 0 },
  };
}

// ---------------------------------------------------------------- combat gems (Tide, Last Stand, Momentum)
// The stat change of every gem state is worked out once (full stats with the state on, minus without) and added or
// removed while the fight runs.
function gemDynamics(ch, s) {
  const gems = Object.values(ch.equipment || {}).filter(Boolean).flatMap(combatGems);
  if (!gems.length) return null;
  const def = e => gems.find(g => g.effect === e)?.def;
  const diff = dyn => {
    const s2 = computeStats(ch, dyn), d = {};
    for (const [k, v] of Object.entries(s2)) if (typeof v === 'number' && typeof s[k] === 'number' && Math.abs(v - s[k]) > 1e-9) d[k] = v - s[k];
    return d;
  };
  return {
    tide: def('tide') ? { prefix: diff({ tide: 'prefix' }), suffix: diff({ tide: 'suffix' }), period: def('tide').period ?? 8 } : null,
    lastStand: def('last_stand') ? { delta: diff({ lastStand: true }), threshold: def('last_stand').threshold ?? 0.5 } : null,
    momentum: def('momentum') ? { delta: diff({ momentum: 1 }), duration: def('momentum').duration ?? 10, maxStacks: def('momentum').maxStacks ?? 5 } : null,
    state: { tide: null, lastStand: false, momentum: 0, momentumUntil: 0 },
  };
}
const GEM_GEAR_KEYS = { dodge: 'dodge', thornsPct: 'thornsPct', cooldownPct: 'cooldownRatePct', resourceRegenPct: 'resourceRegenPct', threatPct: 'threatPct', lifeSteal: 'lifeSteal',
  blockChance: 'blockChance', hpRegen: 'hpRegen', healingReceivedPct: 'healingTakenPct', shieldPct: 'shieldPct', physDamagePct: 'physDamagePct', magDamagePct: 'magDamagePct',
  executeDamagePct: 'executeDamagePct', damageVsBossPct: 'damageVsBossPct' };
const GEM_BONUS_KEYS = new Set(['damagePct', 'healingPct', 'damageTakenPct', 'dotDamagePct', 'dotDurationPct', 'buffDurationPct']);
function applyGemDelta(u, d, k) {
  if (!d || !k) return;
  for (const [key, v] of Object.entries(d)) {
    const x = v * k;
    if (key === 'maxHp') { u.maxHp = Math.max(1, u.maxHp + x); if (x > 0 && u.alive) u.hp += x; u.hp = Math.min(u.hp, u.maxHp); continue; }
    if (GEM_GEAR_KEYS[key]) u.gearMods[GEM_GEAR_KEYS[key]] = (u.gearMods[GEM_GEAR_KEYS[key]] || 0) + x;
    if (GEM_BONUS_KEYS.has(key)) u.bonuses[key] = (u.bonuses[key] || 0) + x;
    if (typeof u.stats[key] === 'number') u.stats[key] += x;
  }
}
function updateGems(b, u) {
  const g = u.gemDyn, st = g.state;
  if (g.tide) {
    const want = Math.floor(b.time / g.tide.period) % 2 ? 'suffix' : 'prefix';
    if (st.tide !== want) { if (st.tide) applyGemDelta(u, g.tide[st.tide], -1); applyGemDelta(u, g.tide[want], 1); st.tide = want; }
  }
  if (g.lastStand) {
    const want = u.hp / u.maxHp < g.lastStand.threshold;
    if (want !== st.lastStand) { applyGemDelta(u, g.lastStand.delta, want ? 1 : -1); st.lastStand = want; if (want) emit(b, { type: 'proc', src: u.uid, tgt: u.uid, name: 'Last Stand' }); }
  }
  if (g.momentum && st.momentum && b.time >= st.momentumUntil) { applyGemDelta(u, g.momentum.delta, -st.momentum); st.momentum = 0; }
}
function gemKill(b, u) {
  const m = u.gemDyn?.momentum, st = u.gemDyn?.state;
  if (!m || !u.alive) return;
  if (st.momentum < m.maxStacks) { applyGemDelta(u, m.delta, 1); st.momentum++; }
  st.momentumUntil = b.time + m.duration;
}

const newStat = () => ({ dmg: 0, heal: 0, taken: 0, deaths: 0, casts: {} });

// A player's summoned minion: stats come from its summoner (content/minions/)
// strength: the summon ability's rank multiplier (+20% health and power per rank above 1)
export function makeMinionUnit(minionId, owner, battleTime, strength = 1) {
  const def = MINIONS[minionId];
  if (!def) throw new Error('Unknown minion ' + minionId);
  const mb = owner.minionBonus || {};
  const power = Math.max(owner.stats.magPower || 0, owner.stats.physPower || 0) * strength;
  const maxHp = Math.max(1, Math.round(owner.maxHp * def.hp * (1 + (mb.hpPct || 0)) * strength));
  const stats = {
    maxHp, physPower: Math.round(power * def.power), magPower: Math.round(power * def.power), healPower: Math.round(power * def.power),
    defense: Math.round((owner.stats.defense || 0) * (def.defense ?? 0.5)),
    critChance: (owner.stats.critChance || 0.05) * 0.5, critDamage: 1.5, attackSpeed: def.attackSpeed || 1, dodge: 0,
  };
  const rules = {}, ranks = {};
  for (const a of def.abilities || []) { rules[a] = JSON.parse(JSON.stringify(ABILITIES[a].defaultRule)); ranks[a] = 1; }
  const duration = (def.duration || 0) * (1 + (mb.durationPct || 0));
  return {
    uid: 0, side: owner.side, kind: 'minion', name: def.name, defId: minionId, level: owner.level, tags: ['minion', ...(def.tags || [])],
    ownerUid: owner.uid, ownerId: owner.ownerId, ownerName: owner.ownerName, charId: owner.charId, summonerName: owner.name,
    role: def.role || 'damage', position: 10 + (def.role === 'tank' ? -20 : 0),
    stats, maxHp, hp: maxHp, resource: 0, resourceMax: 0, resourceDef: null,
    cooldowns: Object.fromEntries((def.abilities || []).map(a => [a, ABILITIES[a].cooldown * 0.3])),
    statuses: [], alive: true,
    loadout: [...(def.abilities || [])], ranks, rules,
    basicAttack: { name: def.attack?.name || 'Attack', stat: def.attack?.school === 'magical' ? 'magPower' : 'physPower', power: def.attack?.power ?? 1, school: def.attack?.school || 'physical' },
    threatMult: def.role === 'tank' ? 2 : 1,
    bonuses: { damagePct: (mb.damagePct || 0) + (owner.bonuses?.damagePct || 0) * 0.5, healingPct: owner.bonuses?.healingPct || 0, damageTakenPct: 0, buffDurationPct: 0, allStatsPct: 0 },
    actionTimer: 0.4,
    danger: 0,
    expiresAt: duration > 0 ? battleTime + duration : null,
    duration,
    stat: owner.stat, // a minion's damage and healing count for its summoner
  };
}

export function makeEnemyUnit(enemyId, level, { position = 0, scale = { hp: 1, damage: 1 }, summoned = false } = {}) {
  const def = ENEMIES[enemyId];
  if (!def) throw new Error('Unknown enemy ' + enemyId);
  const s = enemyStatsAt(def, level, scale);
  const rules = {}, ranks = {};
  for (const a of def.abilities) { rules[a] = JSON.parse(JSON.stringify(ABILITIES[a].defaultRule)); ranks[a] = 1; }
  return {
    uid: 0, side: 'B', kind: 'enemy', name: def.name, defId: enemyId, level, tags: def.tags, position,
    boss: !!def.boss, summoned,
    stats: s, maxHp: s.maxHp, hp: s.maxHp, resource: 0, resourceMax: 0, resourceDef: null,
    cooldowns: Object.fromEntries(def.abilities.map(a => [a, ABILITIES[a].cooldown * 0.5])),
    statuses: [], alive: true,
    loadout: [...def.abilities], ranks, rules,
    basicAttack: { name: 'Attack', stat: def.basicSchool === 'magical' ? 'magPower' : 'physPower', power: 1, school: def.basicSchool },
    threatMult: 1, threatTable: {},
    bonuses: { damagePct: 0, healingPct: 0, damageTakenPct: 0, buffDurationPct: 0, allStatsPct: 0 },
    actionTimer: 0.8 + position * 0.3,
    danger: (s.physPower + s.magPower) * (def.boss ? 4 : def.tags.includes('elite') ? 2 : def.tags.includes('caster') ? 1.3 : 1),
    phasesDone: [], enrageAfter: def.enrageAfter || 0, enrageStatus: def.enrageStatus || 'enrage', phases: def.phases || [],
    // pinnacle mechanics (content/enemies: immune, link, immuneWhileAdds, reflectDotPct, channel)
    ...(def.immune?.length ? { immune: [...def.immune] } : {}),
    ...(def.link ? { link: { ...def.link } } : {}),
    ...(def.immuneWhileAdds ? { immuneWhileAdds: def.immuneWhileAdds } : {}),
    ...(def.reflectDotPct ? { reflectDotPct: def.reflectDotPct } : {}),
    ...(def.channel ? { channel: { ...def.channel }, nextChannel: def.channel.first ?? def.channel.every } : {}),
  };
}

// ---------------------------------------------------------------- battle
// waves: array of arrays of { enemyId, level } ; scale: { hp, damage } multiplier for enemies
// hooks (optional, e.g. rift affixes): { spawn(b, unit, api), kill(b, src, tgt, api), damaged(b, src, tgt, info, api),
//   tick(b, api), damageMult(src, tgt, school) -> number }
// pvp (Arena): { damageMult, healingMult, controlMult, timeLimit } — waves then hold { unit } entries: player characters
// on the enemy side (built with makeCharacterUnit), and the fight is decided by remaining health at the time limit.
export function createBattle({ seed, allies, waves, scale = { hp: 1, damage: 1 }, meta = {}, hooks = null, pvp = null }) {
  const b = {
    seed, rng: createRng(seed), time: 0, ticks: 0, nextUid: 1, pvp,
    units: [], waves, waveIndex: -1, scale, meta, hooks,
    state: 'running', events: [], kills: [], phaseTime: 0,
  };
  for (const u of allies) addUnit(b, u);
  // initial threat by position: enemies prefer front-liners before any damage happens
  nextWave(b);
  return b;
}

function addUnit(b, u) {
  u.uid = b.nextUid++;
  b.units.push(u);
  return u;
}

function nextWave(b) {
  b.waveIndex++;
  b.units = b.units.filter(u => u.side === 'A' || u.alive); // drop dead enemies
  const wave = b.waves[b.waveIndex];
  wave.forEach((spec, i) => {
    if (spec.unit) { spec.unit.side = 'B'; addUnit(b, spec.unit); return; } // Arena: a player's character on the enemy side
    const u = addUnit(b, makeEnemyUnit(spec.enemyId, spec.level, { position: i, scale: b.scale }));
    seedThreat(b, u);
    b.hooks?.spawn?.(b, u, HOOK_API);
  });
  b.phaseTime = 0;
  emit(b, { type: 'wave', wave: b.waveIndex + 1, total: b.waves.length, units: b.units.filter(u => u.side === 'B').map(u => publicUnit(u)) });
}

function seedThreat(b, enemy) {
  for (const a of b.units.filter(x => x.side === 'A')) {
    enemy.threatTable[a.uid] = (C.positionThreat[a.position] ?? 0) * (a.role === 'tank' ? 2 : 1);
  }
}

function emit(b, ev) { ev.t = Math.round(b.time * 10) / 10; b.events.push(ev); }

export function drainEvents(b) { const e = b.events; b.events = []; return e; }

// ---------------------------------------------------------------- stats with statuses
// ---------------------------------------------------------------- damage: increased vs more (like Path of Exile)
// "increased"/"reduced" (…Pct): every source is added into one pool, applied once: × (1 + sum)
// "more"/"less" (…More): every source multiplies on its own: × (1 + a) × (1 + b) …
function increasedDamage(src, tgt, school, { dot = false } = {}) {
  return src.bonuses.damagePct + mod(src, 'damagePct') + mod(src, school === 'magical' ? 'magDamagePct' : 'physDamagePct')
    + (dot ? (src.bonuses.dotDamagePct || 0) + mod(src, 'dotDamagePct') : 0)
    + (tgt?.boss ? mod(src, 'damageVsBossPct') : 0)
    + (tgt && hpPct(tgt) < 35 ? mod(src, 'executeDamagePct') : 0);
}
function moreDamage(src, tgt) {
  let m = 1 + (src.bonuses.damageMore || 0);
  for (const s of src.statuses) { const v = STATUSES[s.id]?.mods?.damageMore; if (v) m *= Math.max(0, 1 + v * (STATUSES[s.id].maxStacks ? s.stacks : 1)); }
  const p = src.passives;
  if (p && tgt) {
    if (p.damageVsBossMore && tgt.boss) m *= 1 + p.damageVsBossMore;
    if (p.damageVsHighHpMore && hpPct(tgt) > 80) m *= 1 + p.damageVsHighHpMore;
  }
  if (src.vsEnemy && tgt && tgt.defId in src.vsEnemy) m *= 1 + src.vsEnemy[tgt.defId]; // bestiary mastery
  return m;
}

function mod(u, key) {
  let v = u.gearMods?.[key] || 0;
  for (const s of u.statuses) {
    const m = STATUSES[s.id]?.mods?.[key];
    if (m) v += m * (STATUSES[s.id].maxStacks ? s.stacks : 1);
  }
  return v;
}
const srcMod = (b, uid, key) => { const u = b.units.find(x => x.uid === uid); return u ? mod(u, key) : 0; };
// Venom Rush: once the target carries enough poison stacks (any caster's), the source's poison ticks faster —
// until no poison is left on it (tgt.venomRush, cleared in tickStatuses)
const venomRush = (b, uid, tgt) => {
  const bon = b.units.find(x => x.uid === uid)?.bonuses;
  if (!bon?.poisonSpeedPct) return 0;
  if (!tgt.venomRush && tgt.statuses.filter(s => s.id === 'poison').length >= (bon.poisonSpeedAt || 0)) tgt.venomRush = true;
  return tgt.venomRush ? bon.poisonSpeedPct : 0;
};
// how many different debuffs this caster has on a unit (Drain Life, the warlock's AI conditions)
export function ownDebuffKinds(src, tgt) {
  return new Set(tgt.statuses.filter(s => s.src === src.uid && STATUSES[s.id]?.type === 'debuff').map(s => s.id)).size;
}
const effAttackSpeed = u => Math.max(0.2, u.stats.attackSpeed * (1 + mod(u, 'attackSpeedPct')));
const effDefense = u => Math.max(0, u.stats.defense * (1 + mod(u, 'defensePct') + u.bonuses.allStatsPct));
const effPower = (u, stat) => (u.stats[stat] || 0) * (1 + u.bonuses.allStatsPct);
const rankMult = (u, abilityId) => 1 + CONFIG.abilityRankBonus * ((u.ranks?.[abilityId] || 1) - 1);

// ---------------------------------------------------------------- main step
export function stepBattle(b) {
  if (b.state !== 'running') return;
  b.time += DT; b.ticks++; b.phaseTime += DT;
  // minions: fade when their time is up or their summoner falls; dead ones leave the field
  if (b.units.some(u => u.kind === 'minion')) {
    for (const u of b.units) {
      if (u.kind !== 'minion' || !u.alive) continue;
      const owner = b.units.find(x => x.uid === u.ownerUid);
      if ((u.expiresAt != null && b.time >= u.expiresAt) || !owner?.alive) expireMinion(b, u);
    }
    b.units = b.units.filter(u => u.alive || u.kind !== 'minion');
  }
  const living = b.units.filter(u => u.alive);

  for (const u of living) {
    // resource regen
    if (u.resourceDef) u.resource = Math.min(u.resourceMax, u.resource + u.resourceDef.regen * DT * Math.max(0, 1 + mod(u, 'resourceRegenPct')));
    const cdRate = DT * Math.max(0, 1 + mod(u, 'cooldownRatePct')); // Time Warp: cooldowns run faster
    for (const k in u.cooldowns) if (u.cooldowns[k] > 0) u.cooldowns[k] = Math.max(0, u.cooldowns[k] - cdRate);
    // health history (Rewind, Collapse): one sample every half second, the last 8 seconds
    if (b.ticks % 5 === 0) { (u.hpHist ||= []).push(u.hp); if (u.hpHist.length > 17) u.hpHist.shift(); }
    tickStatuses(b, u);
    if (u.gemDyn && u.alive) updateGems(b, u); // combat gems
    // Health Regeneration (item affix)
    if (u.alive && u.gearMods?.hpRegen && u.hp < u.maxHp) u.hp = Math.min(u.maxHp, u.hp + u.gearMods.hpRegen * DT * (b.pvp?.healingMult ?? 1));
    if (u.channel && u.alive) tickChannel(b, u);
    if (u.boss && u.enrageAfter && b.phaseTime >= u.enrageAfter && !u.enraged) {
      u.enraged = true;
      applyStatus(b, u, u, u.enrageStatus || 'enrage', 999, 0, 1);
      emit(b, { type: 'phase', src: u.uid, message: `${u.name} becomes enraged!` });
    }
  }
  // linked bosses (Twin Wardens): a fallen one rises again when its partner outlives the window
  for (const u of b.units) if (!u.alive && u.reviveAt != null && b.time >= u.reviveAt) reviveLinked(b, u);
  if (b.hooks?.tick) { b.hooks.tick(b, HOOK_API); if (checkEnd(b)) return; }
  // Arena: at the time limit the side with more health left (share of maximum, characters only) wins
  if (b.pvp?.timeLimit && b.time >= b.pvp.timeLimit) { finish(b, healthShare(b, 'A') >= healthShare(b, 'B') ? 'victory' : 'defeat'); return; }
  for (const u of b.units) {
    if (!u.alive) continue;
    u.actionTimer -= DT;
    if (u.actionTimer > 0) continue;
    if (u.statuses.some(s => STATUSES[s.id]?.control === 'stun')) { u.actionTimer = 0.1; continue; }
    if (u.casting) { u.actionTimer = 0.1; continue; } // channelling
    act(b, u);
    if (checkEnd(b)) return;
  }
  checkEnd(b);
}

export function healthShare(b, side) {
  const cs = b.units.filter(u => u.side === side && u.kind === 'character');
  const max = cs.reduce((n, u) => n + u.maxHp, 0);
  return max ? cs.reduce((n, u) => n + (u.alive ? u.hp : 0), 0) / max : 0;
}

function checkEnd(b) {
  if (b.state !== 'running') return true;
  const alliesAlive = b.units.some(u => u.side === 'A' && u.alive && u.kind !== 'minion'); // minions alone can't win
  const enemiesAlive = b.units.some(u => u.side === 'B' && u.alive);
  if (!alliesAlive) { finish(b, 'defeat'); return true; }
  if (!enemiesAlive) {
    if (b.waveIndex + 1 < b.waves.length) nextWave(b);
    else { finish(b, 'victory'); return true; }
  }
  if (b.time > C.maxBattleSeconds * b.waves.length * (b.protected ? 4 : 1)) { finish(b, 'defeat'); return true; } // protected (first tutorial fights): much more time
  return false;
}

function finish(b, state) {
  b.state = state;
  emit(b, { type: 'end', result: state });
}

// ---------------------------------------------------------------- actions
function act(b, u) {
  const gcd = C.globalCooldown / effAttackSpeed(u);
  // Resource pooling: if a higher-priority ability is ready and its conditions are met but it can't be
  // afforded yet, lower-priority abilities may only spend resource they can spare without delaying it.
  let reserved = 0;
  for (const abilityId of u.loadout) {
    const ab = u.abilityDefs?.[abilityId] || ABILITIES[abilityId];
    if (!ab || (u.cooldowns[abilityId] || 0) > 0) continue;
    if (ab.requiresStatus && !hasStatus(u, ab.requiresStatus)) continue; // form abilities (Druid)
    if (ab.oncePerFight && u.usedOnce?.[abilityId]) continue;
    const rule = u.rules[abilityId];
    const free = u.statuses.find(s => STATUSES[s.id]?.freeCast);
    const cost = free ? 0 : Math.ceil(ab.cost * Math.max(0, 1 + (u.passives?.costPct || 0)));
    if (u.resourceDef) {
      if (u.resource < cost) {
        if (rule?.reserve !== false && cost > reserved && resolveRule(rule, ab, b, u)) reserved = cost;
        continue;
      }
      if (reserved && u.resource - cost < reserved) continue;
    }
    const targets = resolveRule(rule, ab, b, u);
    if (!targets) continue;
    if (u.resourceDef) u.resource -= cost;
    if (free) u.statuses = u.statuses.filter(s => s !== free);
    // spendAll: the ability also eats whatever resource is left; effects with perSpent scale with the total
    u.spent = cost;
    if (ab.spendAll && u.resourceDef) { u.spent += u.resource; u.resource = 0; }
    u.castMult = bladeCharge(b, u, ab);
    if (ab.oncePerFight) u.usedOnce[abilityId] = true;
    u.cooldowns[abilityId] = ab.cooldown;
    // Haste rank 3: the next ability after Haste has no cooldown (checked before this cast's effects, so Haste on yourself doesn't use it up)
    const freeCd = u.statuses.find(s => s.freeCooldown);
    if (freeCd) { u.cooldowns[abilityId] = 0; freeCd.freeCooldown = false; emit(b, { type: 'proc', src: u.uid, tgt: u.uid, name: 'Haste' }); }
    u.refunded = false;
    emit(b, { type: 'ability', src: u.uid, ability: abilityId, tgts: targets.map(t => t.uid) });
    if (u.stat && u.kind === 'character') u.stat.casts[abilityId] = (u.stat.casts[abilityId] || 0) + 1;
    targets.forEach((t, i) => { for (const eff of ab.effects) if (!(eff.once && i > 0)) applyEffect(b, u, t, eff, abilityId); });
    u.castMult = 1; u.spent = 0;
    if (ab.note) playNote(b, u, ab.note, targets[0]); // Bard: notes and the automatic Finale
    fireProcs(b, u, 'cast', { ability: abilityId, area: !!ab.area, target: targets[0], taunt: ab.effects.some(e => e.kind === 'taunt') });
    u.actionTimer = gcd;
    return;
  }
  // basic attack
  const target = basicTarget(b, u);
  u.actionTimer = C.baseAttackInterval / effAttackSpeed(u);
  if (!target) return;
  const ba = u.basicAttack;
  dealDamage(b, u, target, effPower(u, ba.stat) * ba.power, { school: ba.school, ability: null });
  if (u.resourceDef?.onHit) u.resource = Math.min(u.resourceMax, u.resource + u.resourceDef.onHit);
  // basicResource (Rapid Fire rank 3): basic attacks restore resource while the buff lasts
  if (u.resourceDef) for (const s of u.statuses) if (s.basicResource) u.resource = Math.min(u.resourceMax, u.resource + s.basicResource);
  // doubleStrike (unique passive, e.g. Twinfang): a chance that the basic attack hits a second time — a full basic
  // attack of its own (can crit, counts as a hit)
  const ds = u.passives?.doubleStrike || 0;
  if (ds > 0 && target.alive && b.rng() < ds) {
    emit(b, { type: 'proc', src: u.uid, tgt: target.uid, name: 'Double Strike' });
    dealDamage(b, u, target, effPower(u, ba.stat) * ba.power, { school: ba.school, ability: null });
    if (u.resourceDef?.onHit) u.resource = Math.min(u.resourceMax, u.resource + u.resourceDef.onHit);
  }
}

function basicTarget(b, u) {
  let foes = enemiesOf(b, u);
  if (!foes.length) return null;
  // characters skip enemies their basic attack can't hurt (pinnacle immunities)
  if (!u.threatTable && foes.some(f => f.immune || f.immuneWhileAdds)) { foes = foes.filter(f => !isImmune(b, f, u.basicAttack.school)); if (!foes.length) return null; }
  const taunter = foes.find(f => hasStatus(f, 'taunting'));
  if (taunter && (u.threatTable || b.pvp)) return taunter; // in the Arena taunts pull the other players' basic attacks too
  if (u.threatTable) {
    let best = null, bestT = -1;
    for (const f of foes) { const t = u.threatTable[f.uid] || 0; if (t > bestT) { bestT = t; best = f; } }
    return best;
  }
  return foes.reduce((a, f) => (f.position < a.position ? f : a), foes[0]);
}

// Spellblade: a weapon ability leaves an Edge charge that empowers the next spell, a spell leaves Arcana that
// empowers the next weapon ability. Returns the damage multiplier for this cast.
function bladeCharge(b, u, ab) {
  if (!ab.blade) return 1;
  const want = ab.blade === 'weapon' ? 'arcana' : 'edge';
  let mult = 1;
  const charge = u.statuses.find(s => STATUSES[s.id]?.charge === want);
  if (charge) {
    mult += STATUSES[charge.id]?.value ?? 0.3;
    u.statuses = u.statuses.filter(s => s !== charge);
    if (u.resourceDef?.onAlternate) u.resource = Math.min(u.resourceMax, u.resource + u.resourceDef.onAlternate);
  }
  mult += mod(u, ab.blade === 'weapon' ? 'arcanaPct' : 'edgePct');
  const give = Object.entries(STATUSES).find(([, d]) => d.charge === (ab.blade === 'weapon' ? 'edge' : 'arcana'));
  if (give) applyStatus(b, u, u, give[0], 8, 0, 1);
  return mult;
}

function applyEffect(b, src, tgt, eff, abilityId) {
  const rm = rankMult(src, abilityId) * (src.castMult || 1) * (eff.perSpent ? src.spent || 0 : 1);
  switch (eff.kind) {
    case 'damage': {
      if (!tgt.alive) return;
      const hits = eff.hits || 1;
      // consumeStacks { status, perStack }: removes that status from every enemy (whoever applied it) and hits harder
      // per stack consumed (Meteor Blade: Burn)
      const stackMult = eff.consumeStacks ? consumeStacksMult(b, src, eff.consumeStacks) : 1;
      const mark = eff.proc ? null : poppableMark(src, tgt, abilityId);
      for (let i = 0; i < hits && tgt.alive; i++) {
        let amount = effPower(src, eff.stat) * eff.power * rm * stackMult * (mark ? 1 + mark.popMore : 1);
        // execute: below a health threshold (by rank, plus mutators) the hit is stronger — a fixed multiplier, or
        // per stack of a status on the target (Rogue Execute: per Bleed stack)
        const exBelow = (eff.executeBelowByRank ? eff.executeBelowByRank[Math.min(eff.executeBelowByRank.length, src.ranks?.[abilityId] || 1) - 1] : eff.executeBelow || 0) + (eff.executeBelowAdd || 0);
        if (exBelow && hpPct(tgt) < exBelow * 100) amount *= eff.executeStacks ? 1 + eff.executeStacks.perStack * tgt.statuses.filter(s => s.id === eff.executeStacks.status).reduce((n, s) => n + (s.stacks || 1), 0) : eff.executeMult || 2;
        const ownDebuffs = eff.lifestealPerDebuff ? ownDebuffKinds(src, tgt) : 0; // count before the hit can kill
        const marked = eff.onHitIfStatus && tgt.statuses.some(s => s.id === eff.onHitIfStatus.status); // e.g. Shadow Flurry on a poisoned target
        src.lastHitCrit = false;
        const sure = eff.critIfStatus && tgt.statuses.some(s => s.id === eff.critIfStatus) ? 1 : 0; // Aimed Shot rank 3 on a marked target
        const dealt = dealDamage(b, src, tgt, amount, { school: eff.school, ability: abilityId, bonusCrit: eff.bonusCrit, proc: eff.proc, forceCrit: !!sure });
        // Spellstrike (Arcane Infusion): blade abilities also hit with the other half — weapon → magic, spell → physical
        if (tgt.alive && !eff.proc && ABILITIES[abilityId]?.blade) {
          const ss = src.statuses.find(s => STATUSES[s.id]?.spellstrike);
          if (ss) dealDamage(b, src, tgt, amount * STATUSES[ss.id].spellstrike, { school: ABILITIES[abilityId].blade === 'weapon' ? 'magical' : 'physical', ability: abilityId, noCrit: true, proc: 'Spellstrike' });
        }
        // followUp: a second hit against a wounded target (Heroic Strike rank 3)
        if (eff.followUp && tgt.alive && hpPct(tgt) < eff.followUp.below * 100) dealDamage(b, src, tgt, amount * eff.followUp.mult, { school: eff.school, ability: abilityId, proc: eff.followUp.name || null });
        // killCooldownRefund: a kill gives back part of the cooldown, once per cast (Meteor rank 3)
        if (eff.killCooldownRefund && !tgt.alive && !src.refunded && src.cooldowns[abilityId] > 0) { src.cooldowns[abilityId] *= 1 - eff.killCooldownRefund; src.refunded = true; emit(b, { type: 'proc', src: src.uid, tgt: src.uid, name: 'Cooldown refunded' }); }
        // critResource: a crit refunds resource (Backstab rank 3)
        if (eff.critResource && src.lastHitCrit && src.resourceDef) src.resource = Math.min(src.resourceMax, src.resource + eff.critResource);
        if (marked && tgt.alive) for (const e of eff.onHitIfStatus.effects || []) applyEffect(b, src, tgt, e, abilityId);
        if (eff.onHit && tgt.alive) for (const e of eff.onHit) applyEffect(b, src, tgt, e, abilityId); // every hit (Toxic Flurry)
        // life drain: heal the caster for part of the damage (more for each of its own different debuffs on the target)
        if (dealt > 0 && (eff.lifesteal || eff.lifestealPerDebuff) && src.alive) healUnit(b, src, src, dealt * ((eff.lifesteal || 0) + (eff.lifestealPerDebuff || 0) * ownDebuffs), abilityId);
      }
      if (mark) popMark(b, src, tgt, mark);
      // splash: a share of the power also hits every other enemy (Flame Lash)
      if (eff.splash) for (const e of enemiesOf(b, src)) if (e !== tgt) dealDamage(b, src, e, effPower(src, eff.stat) * eff.power * eff.splash * rm, { school: eff.school, ability: abilityId, noCrit: true });
      break;
    }
    case 'heal': {
      if (eff.allies) { for (const a of alliesOf(b, src)) healUnit(b, src, a, effPower(src, eff.stat) * eff.power * rm, abilityId, null, eff.proc); break; } // Holy Nova
      if (eff.self) tgt = src; // e.g. a strike that also heals the caster
      if (!tgt.alive) return;
      healUnit(b, src, tgt, effPower(src, eff.stat) * eff.power * rm, abilityId, null, eff.proc);
      break;
    }
    case 'status': {
      const target = eff.self ? src : tgt;
      if (!target.alive) return;
      if (eff.chance && b.rng() > eff.chance) return;
      const value = eff.stat ? effPower(src, eff.stat) * (eff.power || 0) * rm : 0;
      let dur = eff.duration;
      let v = value;
      if (STATUSES[eff.status]?.type === 'buff') dur *= 1 + (src.bonuses.buffDurationPct || 0);
      if (STATUSES[eff.status]?.tick === 'damage') dur *= 1 + (src.bonuses.dotDurationPct || 0); // increased DoT damage joins the pool on every tick
      if (STATUSES[eff.status]?.control && target.boss) dur *= STATUSES[eff.status].bossDurationMult ?? 1;
      if (STATUSES[eff.status]?.control && b.pvp) dur *= b.pvp.controlMult ?? 1; // Arena: shorter stuns
      // Volatile Mixture: the next element flask lands on every enemy
      const volatile = STATUSES[eff.status]?.element && src.statuses.find(s => STATUSES[s.id]?.volatile);
      if (volatile) src.statuses = src.statuses.filter(s => s !== volatile);
      for (const t of volatile || eff.allEnemies ? enemiesOf(b, src) : [target])
        for (let i = 0; i < (STATUSES[eff.status]?.stacking === 'independent' ? eff.stacks || 1 : 1); i++) applyStatus(b, src, t, eff.status, dur, v, eff.stacks || 1, eff.extra);
      break;
    }
    // Swiftmend: an instant heal that also consumes one of the caster's heals over time on the target and lands all of
    // its remaining healing at once (+bonus)
    case 'consume_hot': {
      if (!tgt.alive) return;
      let raw = eff.stat ? effPower(src, eff.stat) * (eff.power || 0) * rm : 0;
      const left = s => s.value * Math.ceil(Math.max(0, s.remaining) / C.statusTickInterval - 1e-9);
      const hot = tgt.statuses.filter(s => s.src === src.uid && STATUSES[s.id]?.tick === 'heal').sort((a, c) => left(c) - left(a))[0];
      if (hot) { raw += left(hot) * (1 + (eff.bonus || 0)); tgt.statuses = tgt.statuses.filter(s => s !== hot); }
      healUnit(b, src, tgt, raw, abilityId, null, eff.proc);
      break;
    }
    case 'shield': {
      if (eff.self) tgt = src;
      if (!tgt.alive) return;
      const value = effPower(src, eff.stat) * eff.power * rm * (1 + src.bonuses.healingPct + mod(src, 'shieldPct'));
      applyStatus(b, src, tgt, 'barrier', eff.duration, value, 1);
      break;
    }
    case 'taunt': {
      applyStatus(b, src, src, 'taunting', eff.duration, 0, 1);
      for (const e of enemiesOf(b, src)) {
        if (!e.threatTable) continue;
        // a taunt makes the enemy let go of everyone else: its "resetOnTaunt" debuffs (Sunder) fall off the others
        for (const a of b.units) if (a !== src && a.side === src.side) {
          const n = a.statuses.length;
          a.statuses = a.statuses.filter(st => !(st.src === e.uid && STATUSES[st.id]?.resetOnTaunt));
          if (a.statuses.length !== n) emit(b, { type: 'cleanse', src: src.uid, tgt: a.uid, status: 'sunder' });
        }
        const top = Math.max(0, ...Object.values(e.threatTable));
        e.threatTable[src.uid] = top * 1.1 + 50;
      }
      break;
    }
    case 'cleanse': {
      // the most dangerous debuffs go first ("cleansePriority", e.g. the Mother of Plagues' plague)
      const order = tgt.statuses.filter(s => STATUSES[s.id]?.type === 'debuff').sort((x, y) => (STATUSES[y.id].cleansePriority || 0) - (STATUSES[x.id].cleansePriority || 0));
      const gone = new Set(order.slice(0, eff.count || 1));
      for (const s of gone) emit(b, { type: 'cleanse', src: src.uid, tgt: tgt.uid, status: s.id });
      tgt.statuses = tgt.statuses.filter(s => !gone.has(s));
      break;
    }
    // Toxic Cloud: every stack of a status on the target (whoever applied it) is copied onto every other enemy
    case 'spread_status': {
      const stacks = tgt.statuses.filter(s => s.id === eff.status);
      if (!stacks.length) return;
      const others = b.units.filter(x => x.alive && x !== tgt && x.side === tgt.side);
      for (const o of others) for (const s of stacks) o.statuses.push({ ...s, tickTimer: C.statusTickInterval });
      emit(b, { type: 'proc', src: src.uid, tgt: tgt.uid, name: `${stacks.length} ${STATUSES[eff.status]?.name || eff.status} stack${stacks.length > 1 ? 's' : ''} spread to ${others.length} ${others.length === 1 ? 'enemy' : 'enemies'}` });
      for (const o of others) emit(b, { type: 'status', src: src.uid, tgt: o.uid, status: eff.status });
      break;
    }
    case 'interrupt': {
      if (tgt.alive) interruptCast(b, src, tgt);
      break;
    }
    case 'resource': {
      if (eff.self) tgt = src;
      if (tgt.resourceDef) tgt.resource = Math.min(tgt.resourceMax, tgt.resource + eff.amount);
      break;
    }
    case 'sacrifice': sacrificeMinions(b, src, eff, abilityId); break;
    case 'revive': {
      // bring a fallen party member back (the "Fallen ally" target)
      if (tgt.alive || tgt.kind !== 'character') return;
      tgt.alive = true; tgt.hp = Math.max(1, Math.round(tgt.maxHp * (eff.pct || 0.3))); tgt.statuses = []; tgt.actionTimer = 1;
      for (const e of enemiesOf(b, src)) if (e.threatTable) e.threatTable[tgt.uid] = 0;
      emit(b, { type: 'revive', src: src.uid, tgt: tgt.uid });
      break;
    }
    case 'rewind': {
      // set health back to what it was `seconds` ago (only if that was more)
      if (!tgt.alive) return;
      const past = hpAgo(tgt, eff.seconds || 4);
      if (past > tgt.hp) healUnit(b, src, tgt, (past - tgt.hp) / ((1 + src.bonuses.healingPct) * Math.max(0.01, 1 + mod(tgt, 'healingTakenPct')) * (1 + mod(src, 'healingDonePct'))), abilityId, 'rewind');
      break;
    }
    case 'echo': {
      // Collapse: deal again part of the health the target lost in the last `seconds`
      if (!tgt.alive) return;
      const lost = Math.max(0, hpAgo(tgt, eff.seconds || 4) - tgt.hp);
      if (lost > 0) dealDamage(b, src, tgt, lost * (eff.power || 0.3) * rm, { school: eff.school || 'magical', ability: abilityId, ignoreArmor: true });
      break;
    }
    case 'reduce_cooldowns': {
      if (eff.self) tgt = src;
      for (const k in tgt.cooldowns) tgt.cooldowns[k] = Math.max(0, tgt.cooldowns[k] - (eff.seconds || 0));
      break;
    }
    case 'prolong': {
      // buffs on the party and the party's damage over time on enemies last longer
      for (const a of alliesOf(b, src)) for (const s of a.statuses) if (STATUSES[s.id]?.type === 'buff' && !STATUSES[s.id].group && s.remaining < 900) { s.remaining += eff.seconds; s.duration = Math.max(s.duration, s.remaining); }
      const party = new Set(b.units.filter(u => u.side === src.side).map(u => u.uid));
      for (const e of enemiesOf(b, src)) for (const s of e.statuses) if (STATUSES[s.id]?.type === 'debuff' && party.has(s.src)) { s.remaining += eff.seconds; s.duration = Math.max(s.duration, s.remaining); }
      break;
    }
    case 'finale': playFinale(b, src, tgt, eff, abilityId); break;
    case 'consume_dots': consumeDots(b, src, tgt, eff, abilityId, rm); break;
    case 'spread_dots': {
      // copy the caster's own damage-over-time effects from the target onto every other enemy
      if (!tgt.alive) return;
      const mine = tgt.statuses.filter(s => s.src === src.uid && STATUSES[s.id]?.tick === 'damage');
      for (const e of enemiesOf(b, src)) {
        if (e === tgt) continue;
        for (const s of mine) applyStatus(b, src, e, s.id, s.remaining, s.value, s.stacks || 1);
      }
      break;
    }
    case 'self_damage': {
      // pay with health (never lethal)
      const cost = Math.min(src.hp - 1, src.hp * (eff.pct || 0.1));
      if (cost > 0) { src.hp -= cost; emit(b, { type: 'damage', src: src.uid, tgt: src.uid, amount: Math.round(cost), absorbed: 0, crit: false, ability: abilityId, school: 'magical' }); }
      // refundOver: the health comes back as healing over N seconds (Dark Pact rank 3)
      if (cost > 0 && eff.refundOver) applyStatus(b, src, src, 'pact_mending', eff.refundOver, cost / eff.refundOver, 1);
      break;
    }
    case 'counter': {
      // every Nth use on the same target triggers extra effects (Frost Bolt rank 2: the third bolt freezes)
      if (!tgt.alive) return;
      tgt.counters ||= {};
      const key = `${src.uid}:${eff.key || abilityId}`;
      tgt.counters[key] = (tgt.counters[key] || 0) + 1;
      if (tgt.counters[key] >= (eff.every || 3)) { tgt.counters[key] = 0; for (const e of eff.effects || []) applyEffect(b, src, tgt, e, abilityId); }
      break;
    }
    case 'extend': {
      if (tgt.alive && tgt.expiresAt != null) tgt.expiresAt = Math.min(tgt.expiresAt + (eff.seconds || 0), b.time + tgt.duration * 2);
      break;
    }
    case 'summon': {
      if (eff.minion) { summonMinions(b, src, eff, abilityId); break; }
      const current = b.units.filter(u => u.side === src.side && u.alive).length;
      const n = Math.min(eff.count || 1, Math.max(0, (eff.max || 4) - current + 1));
      for (let i = 0; i < n; i++) {
        const pos = b.units.filter(u => u.side === src.side).length;
        const nu = addUnit(b, makeEnemyUnit(eff.enemyId, src.level, { position: pos, scale: b.scale, summoned: true }));
        nu.side = src.side;
        seedThreat(b, nu);
        b.hooks?.spawn?.(b, nu, HOOK_API);
        emit(b, { type: 'spawn', src: src.uid, unit: publicUnit(nu) });
      }
      break;
    }
  }
}

// health `seconds` ago from the half-second history (current health if there's no history yet)
function hpAgo(u, seconds) {
  const h = u.hpHist || [];
  const i = h.length - 1 - Math.round(seconds * 2);
  return h.length ? h[Math.max(0, i)] : u.hp;
}

// ---------------------------------------------------------------- Bard: Finale plays back the last three notes
// Finale is passive: after the third note it plays by itself. While it recharges, notes don't count, so the next
// three notes after the cooldown always form the next Finale (the order the rules play them in decides which one).
const FINALE = 'finale';
function playNote(b, u, note, target) {
  u.hadNotes = true;
  u.lastNote = note;
  const knows = !!u.ranks?.[FINALE];
  if (knows && (u.cooldowns[FINALE] || 0) > 0) return;
  u.notes.push(note);
  if (u.notes.length > 3) u.notes.shift();
  if (!knows || u.notes.length < 3) return;
  const ab = u.abilityDefs?.[FINALE] || ABILITIES[FINALE];
  if (!ab) return;
  u.cooldowns[FINALE] = ab.cooldown;
  emit(b, { type: 'ability', src: u.uid, ability: FINALE, tgts: [u.uid] });
  if (u.stat) u.stat.casts[FINALE] = (u.stat.casts[FINALE] || 0) + 1;
  const tgt = target && target.side !== u.side ? target : enemiesOf(b, u)[0] || u;
  for (const eff of ab.effects) applyEffect(b, u, tgt, eff, FINALE);
}
// eff.finales: { "low,mid,high": { name, target: "party"|"enemies"|"target", effects: [...] }, ..., "dissonance": {...} }
function playFinale(b, src, tgt, eff, abilityId) {
  const notes = src.notes || [];
  if (notes.length < 3) return;
  const key = new Set(notes).size === 3 ? notes.join(',') : 'dissonance';
  const f = eff.finales?.[key] || eff.finales?.dissonance;
  src.notes = [];
  if (!f) return;
  emit(b, { type: 'phase', src: src.uid, message: `${src.name} plays ${f.name}!` });
  const targets = f.target === 'party' ? alliesOf(b, src) : f.target === 'enemies' ? enemiesOf(b, src) : f.target === 'self' ? [src] : [tgt.alive ? tgt : enemiesOf(b, src)[0]].filter(Boolean);
  for (const t of targets) for (const e of f.effects) applyEffect(b, src, t, e, abilityId);
}

// ---------------------------------------------------------------- Alchemist: element reactions
// A status with "element" is a mark. When a different element lands on a target that carries a mark, both
// marks are used up and the reaction runs (defined on either status: "reactions": { "<other element>": {...} }).
function tryReaction(b, src, tgt, id) {
  const def = STATUSES[id];
  const other = tgt.statuses.find(s => STATUSES[s.id]?.element && STATUSES[s.id].element !== def.element);
  if (!other) return false;
  const odef = STATUSES[other.id];
  const r = def.reactions?.[odef.element] || odef.reactions?.[def.element];
  if (!r) return false;
  tgt.statuses = tgt.statuses.filter(s => s !== other);
  const catalyst = tgt.statuses.find(s => STATUSES[s.id]?.mods?.reactionPct);
  const boost = 1 + mod(tgt, 'reactionPct') + mod(src, 'reactionPct');
  if (catalyst) tgt.statuses = tgt.statuses.filter(s => s !== catalyst);
  emit(b, { type: 'phase', src: src.uid, message: `${r.name}!` });
  const targets = r.area ? enemiesOf(b, src) : [tgt];
  const prev = src.castMult; src.castMult = (prev || 1) * boost;
  for (const t of targets) for (const e of r.effects) applyEffect(b, src, t, e, r.ability || null);
  src.castMult = prev;
  // Chain Reaction (Pyrochemist): the reaction happens once more on another enemy
  if (mod(src, 'chainReaction') > 0 && !b.chaining) {
    const next = enemiesOf(b, src).find(e => e !== tgt);
    if (next) { b.chaining = true; src.castMult = (prev || 1) * boost * 0.5; for (const e of r.effects) applyEffect(b, src, next, e, r.ability || null); src.castMult = prev; b.chaining = false; }
  }
  return true;
}

// Hunter's Mark: stays on the target until one of its ranger's own class abilities hits it — that ability deals
// popMore more damage, gives back popResource and the mark falls off (unless keepChance rolls)
function poppableMark(src, tgt, abilityId) {
  if (!abilityId || ABILITIES[abilityId]?.classId !== src.classId) return null;
  return tgt.statuses.find(s => s.id === 'marked' && s.popMore && s.src === src.uid) || null;
}
function popMark(b, src, tgt, mark) {
  if (mark.popResource && src.resourceDef) src.resource = Math.min(src.resourceMax, src.resource + mark.popResource);
  const keep = mark.keepChance && b.rng() < mark.keepChance;
  if (!keep) tgt.statuses = tgt.statuses.filter(s => s !== mark);
  emit(b, { type: 'proc', src: src.uid, tgt: tgt.uid, name: keep ? 'Hunter\'s Mark (stays!)' : 'Hunter\'s Mark' });
}

function consumeStacksMult(b, src, cs) {
  let stacks = 0;
  for (const e of enemiesOf(b, src)) {
    const mine = e.statuses.filter(s => s.id === cs.status);
    if (!mine.length) continue;
    stacks += mine.reduce((n, s) => n + (s.stacks || 1), 0);
    e.statuses = e.statuses.filter(s => !mine.includes(s));
    emit(b, { type: 'cleanse', src: src.uid, tgt: e.uid, status: cs.status });
  }
  if (stacks) emit(b, { type: 'proc', src: src.uid, tgt: src.uid, name: `${stacks} ${STATUSES[cs.status]?.name || cs.status} stack${stacks > 1 ? 's' : ''} consumed (+${Math.round(stacks * cs.perStack * 100)}%)` });
  return 1 + stacks * (cs.perStack || 0);
}

// ---------------------------------------------------------------- consuming damage over time (Reap)
// Removes damage-over-time effects from the target and deals damage per second of duration they had left.
//   own: only the caster's (default: every source) · refundPerStack: resource back per instance
//   mark: a status that boosts the hit (markMult) and kills non-bosses below markExecute · splash: share to other enemies
function consumeDots(b, src, tgt, eff, abilityId, rm) {
  if (!tgt.alive) return;
  const dots = tgt.statuses.filter(s => STATUSES[s.id]?.tick === 'damage' && (!eff.own || s.src === src.uid));
  const seconds = dots.reduce((sum, s) => sum + Math.max(0, s.remaining) * (STATUSES[s.id].maxStacks ? s.stacks : 1), 0);
  if (!dots.length) return;
  tgt.statuses = tgt.statuses.filter(s => !dots.includes(s));
  emit(b, { type: 'cleanse', src: src.uid, tgt: tgt.uid, status: dots[0].id });
  let amount = effPower(src, eff.stat || 'magPower') * (eff.power || 0.15) * seconds * rm;
  const mark = eff.mark && tgt.statuses.find(s => s.id === eff.mark);
  if (mark) {
    amount *= eff.markMult || 2;
    tgt.statuses = tgt.statuses.filter(s => s !== mark);
    if (eff.markExecute && !tgt.boss && hpPct(tgt) < eff.markExecute * 100) amount = Math.max(amount, tgt.hp * 10);
  }
  const dealt = dealDamage(b, src, tgt, amount, { school: eff.school || 'magical', ability: abilityId, bonusCrit: eff.bonusCrit, asDot: true });
  if (eff.splash) for (const e of enemiesOf(b, src)) if (e !== tgt) dealDamage(b, src, e, dealt * eff.splash, { school: eff.school || 'magical', ability: abilityId, noCrit: true });
  if (eff.refundPerStack && src.resourceDef) src.resource = Math.min(src.resourceMax, src.resource + eff.refundPerStack * dots.length);
}

// ---------------------------------------------------------------- minions
function summonMinions(b, src, eff, abilityId) {
  if (!MINIONS[eff.minion]) return;
  const max = (eff.max || 1) + (src.minionBonus?.extraMax || 0);
  for (let i = 0; i < (eff.count || 1); i++) {
    const mine = ownMinions(b, src, eff.minion);
    if (mine.length >= max) {
      // at the limit: renew the one closest to fading instead
      const oldest = mine.filter(m => m.expiresAt != null).sort((a, c) => a.expiresAt - c.expiresAt)[0];
      if (oldest) { oldest.expiresAt = b.time + oldest.duration; oldest.hp = oldest.maxHp; emit(b, { type: 'renew', src: src.uid, tgt: oldest.uid }); }
      continue;
    }
    const nu = addUnit(b, makeMinionUnit(eff.minion, src, b.time, rankMult(src, abilityId)));
    if (eff.onDeath) nu.onDeath = eff.onDeath; // rank effects: bone shield for the summoner, explosion
    // enemies notice the newcomer (tanky minions loudly)
    for (const e of enemiesOf(b, nu)) if (e.threatTable) e.threatTable[nu.uid] = MINIONS[eff.minion].threat ?? 10;
    emit(b, { type: 'spawn', src: src.uid, unit: publicUnit(nu) });
  }
}

function expireMinion(b, u, reason = 'expire') {
  u.alive = false;
  u.hp = 0;
  u.statuses = [];
  emit(b, { type: 'expire', src: u.ownerUid, tgt: u.uid, reason });
}

function sacrificeMinions(b, src, eff, abilityId) {
  // the minions closest to fading go first (all: every minion detonates)
  const victims = ownMinions(b, src).sort((a, c) => (a.expiresAt ?? 1e9) - (c.expiresAt ?? 1e9)).slice(0, eff.all ? undefined : eff.count || 1);
  for (const m of victims) {
    const amount = m.maxHp * (eff.power || 1) * rankMult(src, abilityId);
    expireMinion(b, m, 'sacrifice');
    for (const e of enemiesOf(b, src)) dealDamage(b, src, e, amount, { school: eff.school || 'magical', ability: abilityId });
  }
}

// extra: fields stored on the status instance (rank effects: e.g. Agony's spawn chance, Shield Wall's absorb shield)
function applyStatus(b, src, tgt, id, duration, value, stacks, extra = null) {
  const def = STATUSES[id];
  if (!def) return;
  if (def.element && tryReaction(b, src, tgt, id)) return; // the new mark reacted instead of landing
  // one status per group from the same caster (Druid forms, Bard songs)
  if (def.group) tgt.statuses = tgt.statuses.filter(s => s.id === id || STATUSES[s.id]?.group !== def.group || s.src !== src.uid);
  // "independent" stacks: every application is its own instance with its own timer (no cap)
  const existing = def.stacking === 'independent' ? null : tgt.statuses.find(s => s.id === id);
  if (existing) {
    existing.remaining = Math.max(existing.remaining, duration);
    existing.duration = Math.max(existing.duration, duration);
    if (def.maxStacks) existing.stacks = Math.min(def.maxStacks, existing.stacks + stacks);
    if (def.absorb) existing.value = Math.max(existing.value, value); else existing.value = Math.max(existing.value, value);
    existing.src = src.uid;
    if (extra) Object.assign(existing, extra);
  } else {
    tgt.statuses.push({ id, remaining: duration, duration, value, stacks: def.maxStacks ? Math.min(def.maxStacks, stacks) : 1, src: src.uid, tickTimer: def.tickOnApply ? 0.001 : C.statusTickInterval, ...(extra || {}) }); // tickOnApply: first tick right away
  }
  emit(b, { type: 'status', src: src.uid, tgt: tgt.uid, status: id });
  if (def.control === 'stun' && tgt.casting) interruptCast(b, src, tgt); // a stun breaks a channel
  // lethalAt: the hit that brings the stacks this high is fatal (the Iron Tyrant's Sunder)
  if (def.lethalAt) {
    const st = tgt.statuses.find(s => s.id === id);
    if (st && st.stacks >= def.lethalAt) {
      tgt.statuses = tgt.statuses.filter(s => s !== st);
      emit(b, { type: 'phase', src: src.uid, message: `${tgt.name} is ${def.lethalMessage || 'crushed'}!` });
      dealDamage(b, src, tgt, tgt.maxHp * (def.lethalPct ?? 3), { school: 'physical', ability: null, exact: true, proc: def.lethalName || def.name });
    }
  }
}

function tickStatuses(b, u) {
  const spawned = [];
  for (const s of u.statuses) {
    s.remaining -= DT;
    const def = STATUSES[s.id];
    if (def.tick) {
      // the source's own "dotSpeedPct" buff (Dark Pact) makes its damage over time tick faster; Venom Rush its poison
      const speed = def.tick === 'damage' ? 1 + Math.max(0, srcMod(b, s.src, 'dotSpeedPct')) + (s.id === 'poison' ? venomRush(b, s.src, u) : 0) : 1;
      s.tickTimer -= DT * speed;
      if (s.tickTimer <= 0) {
        s.tickTimer += C.statusTickInterval;
        const src = b.units.find(x => x.uid === s.src) || u;
        const amount = s.value * (def.maxStacks ? s.stacks : 1);
        if (def.tick === 'damage') dealDamage(b, src, u, amount, { school: def.school, ability: null, dot: s.id, ignoreArmor: def.ignoreArmor, noCrit: !def.canCrit });
        // spawnChance (Agony rank 3): a tick can add another stack (the new stack doesn't spawn more)
        if (s.spawnChance && u.alive && b.rng() < s.spawnChance) spawned.push({ ...s, remaining: s.duration, spawnChance: 0, tickTimer: C.statusTickInterval });
        else if (def.tick === 'heal') healUnit(b, src, u, amount, null, s.id);
        if (!u.alive) return;
      }
    }
  }
  if (spawned.length) u.statuses.push(...spawned);
  const before = u.statuses.length;
  const exploding = u.statuses.filter(s => s.remaining <= 0 && STATUSES[s.id].recordDamage && s.recorded > 0);
  // Shield Wall rank 3: when the wall ends, a shield worth part of the damage it prevented
  for (const s of u.statuses) if (s.remaining <= 0 && s.absorbShieldPct && s.prevented > 0 && u.alive) { applyStatus(b, u, u, 'barrier', 8, s.prevented * s.absorbShieldPct, 1); s.prevented = 0; }
  u.statuses = u.statuses.filter(s => s.remaining > 0 && !(STATUSES[s.id].absorb && s.value <= 0));
  if (u.venomRush && !u.statuses.some(s => s.id === 'poison')) u.venomRush = false; // Venom Rush ends with the last poison
  if (u.statuses.length !== before) emit(b, { type: 'status_end', tgt: u.uid });
  // Assassin's Mark: when the mark runs out, the damage it recorded is dealt again
  for (const s of exploding) {
    if (!u.alive) break;
    const src = b.units.find(x => x.uid === s.src) || u;
    dealDamage(b, src, u, s.recorded * (STATUSES[s.id].explodePct ?? 1), { school: 'physical', ability: null, exact: true, proc: STATUSES[s.id].name });
  }
}

// Crit chance of one hit (Path of Exile style): (base + added) × (1 + % increased), capped.
//   base: a character's weapon base crit (every hit: basic attacks, weapon abilities and spells alike); enemies and
//   minions use their crit chance as the base. added: the ability's bonusCrit. increased: the character's critInc
//   plus buffs (statuses with a critChance mod).
function critChanceOf(src, { bonusCrit = 0 } = {}) {
  const st = src.stats;
  const base = st.critInc != null ? (st.weaponCrit ?? C.unarmedCritBase ?? 0.05) : (st.critChance || 0);
  return Math.min(C.critCap, (base + (bonusCrit || 0)) * Math.max(0, 1 + (st.critInc || 0) + mod(src, 'critChance')));
}

function dealDamage(b, src, tgt, raw, { school, ability, bonusCrit = 0, dot = null, asDot = false, ignoreArmor = false, noCrit = false, proc = null, exact = false, forceCrit = false }) {
  if (!tgt.alive) return 0;
  if (mod(tgt, 'invulnerable') > 0) return 0; // Stasis
  // pinnacle bosses: immune to a school (Twin Wardens) or while their adds live (Hollow King)
  if (src.side !== tgt.side && isImmune(b, tgt, school)) { if (!dot) emit(b, { type: 'miss', src: src.uid, tgt: tgt.uid, ability, immune: true }); return 0; }
  if (!dot && !exact && school === 'physical' && mod(tgt, 'dodge') > 0 && b.rng() < mod(tgt, 'dodge')) {
    emit(b, { type: 'miss', src: src.uid, tgt: tgt.uid, ability });
    // dodgeResource (Evasion rank 2): every dodged hit restores resource
    if (tgt.resourceDef) for (const s of tgt.statuses) if (s.dodgeResource) tgt.resource = Math.min(tgt.resourceMax, tgt.resource + s.dodgeResource);
    return 0;
  }
  // exact: an already-final amount (Assassin's Mark replaying recorded damage) — only shields and the arena factor apply
  // asDot: a hit made of damage over time (Reap consuming DoTs) also counts "increased damage over time"
  let amount = exact ? raw : raw * Math.max(0, 1 + increasedDamage(src, tgt, school, { dot: !!dot || asDot })) * moreDamage(src, tgt);
  let crit = false, blocked = false;
  if (!exact) {
  if (b.hooks?.damageMult) amount *= b.hooks.damageMult(src, tgt, school);
  if (b.pvp && src.side !== tgt.side) amount *= b.pvp.damageMult ?? 1; // Arena: players hit each other softer
  if (!noCrit && (forceCrit || b.rng() < critChanceOf(src, { bonusCrit }))) { crit = true; amount *= src.stats.critDamage; src.lastHitCrit = true; }
  if (!ignoreArmor) {
    const def = effDefense(tgt) * (school === 'magical' ? C.magicArmorFactor : 1);
    const red = Math.min(C.armorCap, def / (def + C.armorK + 12 * src.level));
    amount *= 1 - red;
  }
  amount *= Math.max(0.1, 1 + mod(tgt, 'damageTakenPct') + tgt.bonuses.damageTakenPct + (dot ? mod(tgt, 'dotTakenPct') : 0));
  amount *= 0.92 + b.rng() * 0.16;
  // Block (item affix): a direct hit is partly blocked
  if (!dot && !proc && src.side !== tgt.side && mod(tgt, 'blockChance') > 0 && b.rng() < Math.min(C.blockCap ?? 0.5, mod(tgt, 'blockChance'))) { amount *= 1 - (C.blockReduction ?? 0.5); blocked = true; }
  } else if (b.pvp && src.side !== tgt.side) amount *= b.pvp.damageMult ?? 1;
  amount = Math.max(1, Math.round(amount));

  // barrier absorbs
  let absorbed = 0;
  const barrier = tgt.statuses.find(s => STATUSES[s.id].absorb && s.value > 0);
  if (barrier) {
    absorbed = Math.min(barrier.value, amount);
    barrier.value -= absorbed;
    amount -= absorbed;
  }
  // a mark records the damage its caster deals to the target (its own explosion excluded)
  if (!exact) for (const s of tgt.statuses) if (STATUSES[s.id].recordDamage && s.src === src.uid) s.recorded = (s.recorded || 0) + amount + absorbed;
  for (const s of tgt.statuses) {
    // Shield Wall rank 3: count the damage the wall prevented (its damage-taken reduction)
    if (s.absorbShieldPct) { const red = -(STATUSES[s.id].mods?.damageTakenPct || 0); if (red > 0 && red < 1) s.prevented = (s.prevented || 0) + (amount + absorbed) * red / (1 - red); }
    // Soul Link rank 3: the caster heals for part of the damage linked allies take
    if (s.linkHealPct && amount > 0) { const c = b.units.find(x => x.uid === s.src); if (c?.alive) healUnit(b, c, c, amount * s.linkHealPct, null, null, 'Soul Link'); }
  }
  // Rapid Fire rank 3: every direct hit lowers another ability's cooldown
  if (!dot && !proc && src.side !== tgt.side) for (const s of src.statuses) if (s.hitCooldown && src.cooldowns[s.hitCooldown.ability] > 0) src.cooldowns[s.hitCooldown.ability] = Math.max(0, src.cooldowns[s.hitCooldown.ability] - s.hitCooldown.seconds);
  tgt.hp = Math.max(0, tgt.hp - amount);
  if (tgt.hp <= 0 && (tgt.undying || mod(tgt, 'undying') > 0)) tgt.hp = 1; // Borrowed Time, Fortress, the first tutorial fights
  if (src.stat && src.side !== tgt.side) src.stat.dmg += amount;
  if (tgt.stat && tgt.kind === 'character') tgt.stat.taken += amount + absorbed;
  emit(b, { type: 'damage', src: src.uid, tgt: tgt.uid, amount, absorbed, crit, ability, dot, school, ...(proc ? { proc } : {}), ...(blocked ? { blocked } : {}) });
  // resource for hitting a marked enemy (Opportunist: Expose Weakness rank 3)
  if (!dot && !proc && !exact && src.resourceDef && src.side !== tgt.side) for (const s of src.statuses) {
    const d = STATUSES[s.id];
    if (d?.resourceVsStatus && tgt.statuses.some(x => x.id === d.resourceVsStatus)) src.resource = Math.min(src.resourceMax, src.resource + (d.resourceAmount || 0));
  }
  // Life steal (item affix): part of direct damage heals the attacker
  if (!dot && !proc && !exact && src !== tgt && src.alive && src.side !== tgt.side) {
    const ls = mod(src, 'lifeSteal');
    if (ls > 0 && src.hp < src.maxHp) { const h = Math.min(src.maxHp - src.hp, Math.round((amount + absorbed) * ls)); if (h > 0) { src.hp += h; if (src.stat) src.stat.heal += h; } }
  }

  if (tgt.threatTable && src.side !== tgt.side) tgt.threatTable[src.uid] = (tgt.threatTable[src.uid] || 0) + (amount + absorbed) * src.threatMult * Math.max(0.1, 1 + mod(src, 'threatPct'));
  if (tgt.resourceDef?.onDamaged) tgt.resource = Math.min(tgt.resourceMax, tgt.resource + tgt.resourceDef.onDamaged);
  // Retribution (Sentinel): perHitTaken points for every direct enemy hit (blocked and shielded ones too) — the same however
  // tanky the Sentinel is. fromDamage (points per 1% of max health lost) is the older damage-based option.
  if (tgt.resourceDef?.perHitTaken && src.side !== tgt.side && !dot) tgt.resource = Math.min(tgt.resourceMax, tgt.resource + tgt.resourceDef.perHitTaken * (1 + mod(tgt, 'retributionPct')));
  if (tgt.resourceDef?.fromDamage && src.side !== tgt.side) tgt.resource = Math.min(tgt.resourceMax, tgt.resource + ((amount + absorbed) / tgt.maxHp) * 100 * tgt.resourceDef.fromDamage * (1 + mod(tgt, 'retributionPct')));
  // Hollow adds: damage over time on them hits its caster too
  if (dot && tgt.reflectDotPct && src.side !== tgt.side && src.alive && amount > 0) dealDamage(b, tgt, src, amount * tgt.reflectDotPct, { school, ability: null, exact: true, proc: 'Hollow Echo' });
  // Thorns: part of a direct hit goes back to the attacker
  const thorns = !dot && !proc && src !== tgt && src.alive ? mod(tgt, 'thornsPct') : 0;
  if (thorns > 0) dealDamage(b, tgt, src, (amount + absorbed) * thorns, { school: 'physical', ability: null, ignoreArmor: true, noCrit: true, proc: 'Thorns' });

  // Living Seed blooms on the first damage the ally takes
  if (tgt.hp > 0 && src.side !== tgt.side && (amount > 0 || absorbed > 0)) {
    const seed = tgt.statuses.find(x => x.id === 'living_seed');
    if (seed) {
      tgt.statuses = tgt.statuses.filter(x => x !== seed);
      const planter = b.units.find(x => x.uid === seed.src);
      healUnit(b, planter?.alive ? planter : tgt, tgt, seed.value, null, 'living_seed');
    }
  }
  if (tgt.hp <= 0) kill(b, src, tgt);
  else {
    if (tgt.phases?.length) checkPhases(b, tgt);
    b.hooks?.damaged?.(b, src, tgt, { amount, school, ability, dot }, HOOK_API);
  }
  if (!dot && !proc) {
    fireProcs(b, src, 'hit', { target: tgt, amount, school, ability });
    if (crit) fireProcs(b, src, 'crit', { target: tgt, amount, school, ability });
    if (tgt.alive) fireProcs(b, tgt, 'struck', { source: src, amount: amount + absorbed, school });
  }
  if (tgt.alive && tgt.procs?.length && hpPct(tgt) < 30) fireProcs(b, tgt, 'lowHp', {});
  return amount;
}

// ---------------------------------------------------------------- procs (uniques & set bonuses)
function procTargets(b, u, p, ctx) {
  switch (p.target) {
    case 'self': return [u];
    case 'target': return ctx.target?.alive ? [ctx.target] : [];
    case 'source': return ctx.source?.alive ? [ctx.source] : [];
    case 'randomEnemy': { const f = enemiesOf(b, u); return f.length ? [f[Math.floor(b.rng() * f.length)]] : []; }
    case 'lowestAlly': { const a = alliesOf(b, u); return a.length ? [a.reduce((m, x) => (hpPct(x) < hpPct(m) ? x : m), a[0])] : []; }
    case 'allAllies': return alliesOf(b, u);
    default: return [];
  }
}

function fireProcs(b, u, trigger, ctx) {
  if (!u.procs?.length || !u.alive || b.procDepth > 0) return;
  b.procDepth = (b.procDepth || 0) + 1;
  try {
    for (const p of u.procs) {
      if (p.trigger !== trigger) continue;
      if (p.once && p.used) continue;
      if (p.icd && b.time - p.lastAt < p.icd) continue;
      const f = p.filter;
      if (f?.ability && ctx.ability !== f.ability) continue;
      if (f?.taunt && !ctx.taunt) continue; // any ability that taunts (Taunt, Challenging Shout, Bear Form, …)
      if (f?.area && !ctx.area) continue;
      if (f?.school && ctx.school !== f.school) continue;
      if (p.chance < 1 && b.rng() >= p.chance) continue;
      const targets = procTargets(b, u, p, ctx);
      if (!targets.length) continue;
      p.lastAt = b.time;
      p.used = true;
      emit(b, { type: 'proc', src: u.uid, name: p.name, tgt: targets[0].uid });
      for (const t of targets) applyProcEffect(b, u, t, p, ctx);
    }
  } finally {
    b.procDepth--;
  }
}

function applyProcEffect(b, u, t, p, ctx) {
  const e = p.effect;
  switch (e.kind) {
    case 'reflect': if (t.alive && ctx.amount) dealDamage(b, u, t, ctx.amount * e.pct, { school: 'physical', ignoreArmor: true, noCrit: true, proc: p.name }); break;
    case 'healPct': healUnit(b, u, t, t.maxHp * e.pct, null, null, p.name); break;
    case 'shieldPct': applyStatus(b, u, t, 'barrier', e.duration, t.maxHp * e.pct, 1); break;
    case 'cooldowns': for (const k in t.cooldowns) t.cooldowns[k] = Math.max(0, t.cooldowns[k] - e.seconds); break;
    default: applyEffect(b, u, t, { ...e, proc: p.name }, null);
  }
}

function healUnit(b, src, tgt, raw, ability, hot = null, proc = null) {
  if (!tgt.alive) return 0;
  let amount = raw * (1 + src.bonuses.healingPct) * Math.max(0, 1 + mod(tgt, 'healingTakenPct')) * Math.max(0, 1 + mod(src, 'healingDonePct')) * (b.pvp?.healingMult ?? 1);
  let crit = false;
  if (!hot && b.rng() < critChanceOf(src) * 0.5) { crit = true; amount *= 1.5; }
  amount = Math.round(amount);
  const effective = Math.min(amount, tgt.maxHp - tgt.hp);
  tgt.hp += effective;
  if (src.stat) src.stat.heal += effective;
  emit(b, { type: 'heal', src: src.uid, tgt: tgt.uid, amount: effective, overheal: amount - effective, crit, ability, hot, ...(proc ? { proc } : {}) });
  // Living Seed (Druid trait): a critical heal plants a seed that heals again when the ally next takes damage
  if (crit && !hot && !proc && src.traits?.livingSeed && STATUSES.living_seed) applyStatus(b, src, tgt, 'living_seed', 15, raw * 1.5 * src.traits.livingSeed, 1);
  // healing over time that overflows a full-health ally becomes a shield (status "overhealShield": cap in max health)
  const ohCap = hot && STATUSES[hot]?.overhealShield;
  if (ohCap && amount > effective && STATUSES.verdant_ward) {
    const cap = tgt.maxHp * ohCap, ward = tgt.statuses.find(x => x.id === 'verdant_ward');
    if (ward) { ward.value = Math.min(cap, ward.value + amount - effective); ward.remaining = Math.max(ward.remaining, 8); }
    else applyStatus(b, src, tgt, 'verdant_ward', 8, Math.min(cap, amount - effective), 1);
  }
  if (ability && !hot && !proc) fireProcs(b, src, 'heal', { target: tgt, ability });
  // healing generates a little threat on all enemies
  if (effective > 0 && src.side === 'A') {
    for (const e of enemiesOf(b, src)) if (e.threatTable) e.threatTable[src.uid] = (e.threatTable[src.uid] || 0) + effective * 0.4;
  }
  return effective;
}

function kill(b, src, tgt) {
  tgt.alive = false;
  tgt.hp = 0;
  if (src?.gemDyn && src.side !== tgt.side) gemKill(b, src); // Momentum
  // statuses that jump to another enemy when their carrier dies (Plague Swarm)
  const jumpers = tgt.statuses.filter(s => STATUSES[s.id]?.jumpOnDeath && s.remaining > 0);
  if (jumpers.length) {
    const others = b.units.filter(x => x.side === tgt.side && x.alive && x !== tgt);
    if (others.length) {
      const to = others[Math.floor(b.rng() * others.length)];
      const from = b.units.find(x => x.uid === jumpers[0].src) || src;
      for (const s of jumpers) applyStatus(b, b.units.find(x => x.uid === s.src) || from, to, s.id, s.remaining, s.value, s.stacks || 1);
    }
  }
  // spreadOnDeath (Blight rank 2): a fresh copy goes to another enemy that doesn't have it yet
  for (const sp of tgt.statuses.filter(x => x.spreadOnDeath && x.remaining > 0)) {
    const to = b.units.find(x => x.side === tgt.side && x.alive && x !== tgt && !x.statuses.some(y => y.id === sp.id));
    const from = b.units.find(x => x.uid === sp.src);
    if (to && from) { applyStatus(b, from, to, sp.id, sp.duration, sp.value, sp.stacks || 1); emit(b, { type: 'proc', src: from.uid, tgt: to.uid, name: STATUSES[sp.id].name + ' spreads' }); }
  }
  // a minion's death effects (Bone Golem rank 3: bone shield for its owner; Summon Imps rank 2: explosion)
  if (tgt.onDeath) {
    const owner = b.units.find(x => x.uid === tgt.ownerUid);
    if (tgt.onDeath.ownerShieldPct && owner?.alive) applyStatus(b, owner, owner, 'barrier', tgt.onDeath.shieldDuration || 10, tgt.maxHp * tgt.onDeath.ownerShieldPct, 1);
    if (tgt.onDeath.explode && owner) for (const e of b.units.filter(x => x.side !== tgt.side && x.alive)) dealDamage(b, owner, e, effPower(owner, tgt.onDeath.explode.stat || 'magPower') * tgt.onDeath.explode.power, { school: 'magical', ability: null, noCrit: true, proc: tgt.onDeath.explode.name || 'Explosion' });
  }
  tgt.statuses = [];
  tgt.casting = null;
  emit(b, { type: 'death', src: src.uid, tgt: tgt.uid });
  // linked enemies (Twin Wardens): while a partner lives, the fallen one rises again after the window; when the last
  // one falls in time, they all stay down
  if (tgt.link) {
    const partners = b.units.filter(x => x !== tgt && x.side === tgt.side && x.link?.group === tgt.link.group);
    if (partners.some(x => x.alive)) {
      tgt.reviveAt = b.time + (tgt.link.window || 10);
      emit(b, { type: 'phase', src: tgt.uid, message: `${tgt.name} falls — it rises again in ${tgt.link.window || 10} s unless its twin dies too!` });
    } else for (const x of partners) x.reviveAt = null;
  }
  if (tgt.stat && tgt.kind === 'character') tgt.stat.deaths++;
  if (tgt.side === 'B') b.kills.push({ enemyId: tgt.defId, level: tgt.level, boss: !!tgt.boss, elite: !!tgt.tags?.includes('elite'), summoned: !!tgt.summoned });
  if (src !== tgt) fireProcs(b, src, 'kill', { target: tgt });
  b.hooks?.kill?.(b, src, tgt, HOOK_API);
}

// ---------------------------------------------------------------- pinnacle mechanics
// channel: { name, every, first, castTime, damagePct, message, effects } — every `every` seconds the enemy starts a
// cast; if nobody interrupts it (an "interrupt" effect or any stun) within castTime, every foe takes damagePct of
// its maximum health and the effects land on the caster.
function tickChannel(b, u) {
  const c = u.channel;
  if (u.casting) {
    if (b.time < u.casting.until) return;
    u.casting = null;
    u.channelTimer = c.every;
    emit(b, { type: 'phase', src: u.uid, message: `${u.name} completes ${c.name}!` });
    for (const f of enemiesOf(b, u)) {
      if (c.damagePct) dealDamage(b, u, f, f.maxHp * c.damagePct, { school: c.school || 'magical', ability: null, exact: true, proc: c.name });
    }
    for (const eff of c.effects || []) applyEffect(b, u, u, eff, null);
    return;
  }
  u.channelTimer = (u.channelTimer ?? c.first ?? c.every) - DT;
  if (u.channelTimer > 0 || u.statuses.some(s => STATUSES[s.id]?.control === 'stun')) return;
  u.casting = { name: c.name, until: b.time + (c.castTime || 4), total: c.castTime || 4 };
  emit(b, { type: 'phase', src: u.uid, message: `${u.name} ${c.message || `begins to cast ${c.name}`} — interrupt it!` });
  emit(b, { type: 'cast', src: u.uid, name: c.name, duration: c.castTime || 4 });
}

function interruptCast(b, src, tgt) {
  if (!tgt.casting) return;
  emit(b, { type: 'phase', src: src.uid, message: `${src.name} interrupts ${tgt.name}'s ${tgt.casting.name}!` });
  emit(b, { type: 'interrupt', src: src.uid, tgt: tgt.uid });
  tgt.casting = null;
  tgt.channelTimer = tgt.channel?.every ?? 20;
}

function reviveLinked(b, u) {
  u.reviveAt = null;
  u.alive = true;
  u.hp = Math.max(1, Math.round(u.maxHp * (u.link?.reviveHpPct ?? 0.5)));
  u.statuses = [];
  u.actionTimer = 1;
  const i = b.kills.map(k => k.enemyId).lastIndexOf(u.defId); // it didn't stay dead: no reward for that kill
  if (i >= 0) b.kills.splice(i, 1);
  emit(b, { type: 'revive', src: u.uid, tgt: u.uid });
  emit(b, { type: 'phase', src: u.uid, message: `${u.name} is raised by its twin!` });
}

function checkPhases(b, u) {
  const pct = hpPct(u);
  u.phases.forEach((p, i) => {
    if (u.phasesDone.includes(i) || pct >= p.hpBelow) return;
    u.phasesDone.push(i);
    emit(b, { type: 'phase', src: u.uid, message: `${u.name} ${p.message}` });
    for (const eff of p.effects) applyEffect(b, u, u, eff, null);
  });
}

// What battle hooks may do (kept small on purpose)
const HOOK_API = {
  applyStatus: (b, src, tgt, id, duration, value = 0, stacks = 1) => applyStatus(b, src, tgt, id, duration, value, stacks),
  heal: (b, src, tgt, amount) => healUnit(b, src, tgt, amount, null, null, 'affix'),
  damage: (b, src, tgt, amount, school = 'magical') => dealDamage(b, src, tgt, amount, { school, ability: null, ignoreArmor: true, noCrit: true, proc: 'affix' }),
  message: (b, src, message) => emit(b, { type: 'phase', src: src?.uid ?? 0, message }),
};

// ---------------------------------------------------------------- serialization for clients
export function publicUnit(u, b = null) {
  return {
    uid: u.uid, side: u.side, kind: u.kind, name: u.name, defId: u.defId, classId: u.classId || null, subclass: u.subclass || null,
    ...(u.abilityDefs && Object.keys(u.abilityDefs).length ? { cdMax: Object.fromEntries(Object.entries(u.abilityDefs).map(([k, a]) => [k, a.cooldown])) } : {}),
    level: u.level, syncedFrom: u.syncedFrom || null, isMain: !!u.isMain, ownerName: u.ownerName || null, ownerId: u.ownerId || null, portrait: u.portrait || null,
    role: u.role || null, tags: u.tags, boss: !!u.boss, position: u.position,
    ...(u.kind === 'minion' ? { ownerUid: u.ownerUid, charId: u.charId, summonerName: u.summonerName, duration: u.duration } : {}),
    maxHp: u.maxHp, resourceMax: u.resourceMax, resourceColor: u.resourceDef?.color || null, resourceName: u.resourceDef?.name || null,
    loadout: u.loadout,
    ...dynamicUnit(u, b),
  };
}

// statuses as the client shows them: independent stacks (one entry per application) are merged into one
// icon with a stack count and the longest time left
function statusView(u) {
  const out = [], seen = new Map();
  for (const s of u.statuses) {
    if (STATUSES[s.id]?.stacking !== 'independent') { out.push([s.id, Math.round(s.remaining * 10) / 10, s.stacks]); continue; }
    const row = seen.get(s.id);
    if (row) { row[1] = Math.max(row[1], Math.round(s.remaining * 10) / 10); row[2]++; }
    else { const r = [s.id, Math.round(s.remaining * 10) / 10, 1]; seen.set(s.id, r); out.push(r); }
  }
  return out;
}

// b given: threat info — allies: thr = highest share of the top threat on any enemy (100 = has aggro there), ag = enemies
// attacking them; enemies: tg = uid of the unit they attack
function threatInfo(b, u) {
  if (u.threatTable) { const t = u.alive ? aggroTargetOf(b, u) : null; return { tg: t ? t.uid : null }; }
  if (u.side !== 'A') return {};
  if (!u.alive) return { thr: 0, ag: 0 };
  let thr = 0, ag = 0;
  for (const e of enemiesOf(b, u)) {
    if (!e.threatTable) continue;
    const alive = alliesOf(b, u).filter(a => a.alive);
    const top = Math.max(0, ...alive.map(a => e.threatTable[a.uid] || 0));
    if (top > 0) thr = Math.max(thr, (e.threatTable[u.uid] || 0) / top);
    if (aggroTargetOf(b, e) === u) ag++;
  }
  return { thr: Math.round(thr * 100), ag };
}
export function dynamicUnit(u, b = null) {
  const cds = {};
  for (const k of u.loadout) cds[k] = Math.round((u.cooldowns[k] || 0) * 10) / 10;
  return {
    uid: u.uid, hp: Math.round(u.hp), maxHp: u.maxHp, alive: u.alive,
    resource: Math.round(u.resource || 0),
    sh: Math.round(u.statuses.reduce((n, s) => n + (STATUSES[s.id]?.absorb ? Math.max(0, s.value) : 0), 0)), // shields left
    cd: cds,
    st: statusView(u),
    ...(u.hadNotes ? { notes: [...u.notes] } : {}), // Bard: the notes waiting for the Finale
    ...(u.expiresAt != null ? { exp: Math.round(u.expiresAt * 10) / 10 } : {}), // battle time when a minion fades
    ...(u.casting ? { cast: { name: u.casting.name, until: Math.round(u.casting.until * 10) / 10, total: u.casting.total } } : {}),
    ...(u.reviveAt != null && !u.alive ? { rev: Math.round(u.reviveAt * 10) / 10 } : {}),
    ...(b && !b.pvp ? threatInfo(b, u) : {}),
  };
}

export function battleSnapshot(b) {
  return {
    time: Math.round(b.time * 10) / 10, state: b.state, wave: b.waveIndex + 1, waves: b.waves.length,
    units: b.units.map(u => publicUnit(u, b)), meta: b.meta,
  };
}

// Run a battle to completion (used for offline progression & tests)
export function runToEnd(b, maxTicks = 100000) {
  let n = 0;
  while (b.state === 'running' && n++ < maxTicks) { stepBattle(b); b.events.length = 0; }
  return b;
}

export { DT as TICK_SECONDS };
// internals for tests
// ---------------------------------------------------------------- ability preview (abilities page, skill tree)
// What an ability does for this unit right now, with the same math as a fight: power, rank, skill-tree mutators, gear
// and tree damage/healing bonuses, crit and cooldown/cost modifiers. Numbers are before the target's defense, damage
// taken modifiers and shields, and before the ±8% spread of every hit. rank: show it at another rank (rank nodes).
export function previewAbility(u, abilityId, { rank = null } = {}) {
  const ab = u.abilityDefs?.[abilityId] || ABILITIES[abilityId];
  if (!ab) return null;
  const r = rank ?? (u.ranks?.[abilityId] || 1);
  const rm = 1 + CONFIG.abilityRankBonus * (r - 1);
  const out = (school, dot = false) => Math.max(0, 1 + increasedDamage(u, null, school, { dot })) * moreDamage(u, null);
  const healMult = 1 + u.bonuses.healingPct + mod(u, 'healingDonePct');
  const lines = [];
  for (const eff of ab.effects || []) {
    const st = STATUSES[eff.status];
    switch (eff.kind) {
      case 'damage': case 'consume_dots': {
        if (eff.kind === 'consume_dots') { lines.push({ kind: 'consume', perSecondLeft: Math.round(effPower(u, eff.stat || 'magPower') * (eff.power || 0.15) * rm * out(eff.school || 'magical', true)), school: eff.school || 'magical' }); break; }
        const school = eff.school || 'physical';
        const hit = effPower(u, eff.stat) * eff.power * rm * out(school);
        const chance = critChanceOf(u, { bonusCrit: eff.bonusCrit }); // the normal chance (a guaranteed crit under a condition is in the rank text)
        lines.push({ kind: 'damage', school, hit: Math.round(hit), hits: eff.hits || 1, perSpent: !!eff.perSpent, crit: chance, critHit: Math.round(hit * u.stats.critDamage), bonusCrit: eff.bonusCrit || 0, aoe: !!(eff.allEnemies || ab.area) });
        break;
      }
      case 'heal': case 'consume_hot': {
        const h = effPower(u, eff.stat) * eff.power * rm * healMult;
        lines.push({ kind: 'heal', amount: Math.round(h), crit: critChanceOf(u) * 0.5, critAmount: Math.round(h * 1.5), allies: !!eff.allies });
        break;
      }
      case 'shield': {
        lines.push({ kind: 'shield', amount: Math.round(effPower(u, eff.stat) * eff.power * rm * (1 + u.bonuses.healingPct + mod(u, 'shieldPct'))), duration: eff.duration });
        break;
      }
      case 'status': {
        if (!st) break;
        let dur = eff.duration;
        let v = eff.stat ? effPower(u, eff.stat) * (eff.power || 0) * rm : 0;
        if (st.type === 'buff') dur *= 1 + (u.bonuses.buffDurationPct || 0);
        if (st.tick === 'damage') {
          dur *= 1 + (u.bonuses.dotDurationPct || 0);
          v *= out(st.school || 'physical', true) * (1 + Math.max(0, mod(u, 'dotSpeedPct')));
          lines.push({ kind: 'dot', status: eff.status, perSecond: Math.round(v), duration: dur, total: Math.round(v * dur), stacks: eff.stacks || 1, canCrit: !!st.canCrit, crit: st.canCrit ? critChanceOf(u) : 0 });
        } else if (st.tick === 'heal') {
          v *= healMult;
          lines.push({ kind: 'hot', status: eff.status, perSecond: Math.round(v), duration: dur, total: Math.round(v * dur) });
        } else lines.push({ kind: 'status', status: eff.status, duration: dur, self: !!eff.self, chance: eff.chance || 1 });
        break;
      }
      default: break;
    }
  }
  const cdRate = Math.max(0.01, 1 + mod(u, 'cooldownRatePct'));
  return {
    rank: r, lines,
    cooldown: ab.cooldown ? ab.cooldown / cdRate : 0, baseCooldown: ab.cooldown || 0,
    cost: ab.cost ? Math.ceil(ab.cost * Math.max(0, 1 + (u.passives?.costPct || 0))) : 0,
    resource: u.resourceDef?.name || '',
  };
}

export const __test = { applyEffect, increasedDamage, moreDamage, dealDamage };
export { alliesOf, enemiesOf };
