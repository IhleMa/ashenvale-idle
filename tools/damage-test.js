// Damage modifiers like Path of Exile: "increased" adds up in one pool, every "more" multiplies on its own.
import assert from 'node:assert/strict';
import { createCharacter } from '../shared/character.js';
import { buildPartyUnits } from '../shared/party.js';
import { createBattle, stepBattle, drainEvents, __test } from '../shared/combat.js';
import { equipmentEffects } from '../shared/data/legendaries.js';
import { modsText } from '../shared/abilityText.js';
import { STATUSES } from '../shared/data/statuses.js';

let n = 0;
const ok = m => { n++; console.log(`  ✔ ${m}`); };
const setup = () => {
  const ch = createCharacter({ id: 'c', name: 'w', classId: 'warrior', level: 30 });
  const b = createBattle({ seed: 1, allies: buildPartyUnits([ch], { ownerId: 'p', ownerName: 'p' }), waves: [[{ enemyId: 'goblin', level: 30 }]], scale: { hp: 1000, damage: 0 } });
  const me = b.units.find(u => u.side === 'A'), foe = b.units.find(u => u.side === 'B');
  me.bonuses.damagePct = 0; me.gearMods = {}; me.passives = {}; me.vsEnemy = {}; me.statuses = [];
  return { b, me, foe };
};
const st = (id, stacks = 1) => ({ id, remaining: 10, duration: 10, value: 0, stacks, src: 'x', tickTimer: 1 });

// increased: one pool
{
  const { me, foe } = setup();
  me.bonuses.damagePct = 0.4;
  me.statuses.push(st('battle_cry')); // increased (a buff)
  const bc = STATUSES.battle_cry.mods.damagePct;
  me.gearMods.physDamagePct = 0.2;
  assert.ok(Math.abs(__test.increasedDamage(me, foe, 'physical') - (0.4 + bc + 0.2)) < 1e-9);
  assert.ok(Math.abs(__test.increasedDamage(me, foe, 'magical') - (0.4 + bc)) < 1e-9, 'physical % only for physical hits');
  me.bonuses.dotDamagePct = 0.3;
  assert.ok(Math.abs(__test.increasedDamage(me, foe, 'physical', { dot: true }) - (0.4 + bc + 0.2 + 0.3)) < 1e-9, 'DoT % only for damage over time');
  assert.equal(__test.moreDamage(me, foe), 1);
  ok('increased damage from gear, buffs, school and damage over time is one added-up pool');
}
// more: each multiplies
{
  const { me, foe } = setup();
  foe.boss = true;
  me.statuses.push(st('enrage'));
  me.passives = equipmentEffects({ equipment: { a: { unique: 'kingslayer' }, b: { unique: 'hollow_reaver' } } }).passives;
  assert.ok(Math.abs(me.passives.damageVsBossMore - (1.15 * 1.1 - 1)) < 1e-9, 'two "more vs bosses" multiply');
  const expected = (1 + STATUSES.enrage.mods.damageMore) * 1.15 * 1.1;
  assert.ok(Math.abs(__test.moreDamage(me, foe) - expected) < 1e-9);
  foe.boss = false;
  assert.ok(Math.abs(__test.moreDamage(me, foe) - (1 + STATUSES.enrage.mods.damageMore)) < 1e-9);
  ok('every "more" source multiplies on its own (enrage × Kingslayer × Hollow Reaver vs bosses)');
}
// a DoT gets increased damage over time once (on every tick), not twice
{
  const { b, me, foe } = setup();
  me.bonuses.dotDamagePct = 1; // +100% increased damage over time
  me.loadout = []; me.actionTimer = 1e9; foe.loadout = []; foe.actionTimer = 1e9;
  __test.applyEffect(b, me, foe, { kind: 'status', status: 'burn', duration: 5, stat: 'magPower', power: 0.2 }, null);
  const burn = foe.statuses.find(s => s.id === 'burn');
  const base = burn.value;
  assert.ok(Math.abs(base - me.stats.magPower * 0.2) < 1e-6, 'stored without the DoT bonus');
  drainEvents(b);
  let ticks = [];
  while (b.time < 3) { stepBattle(b); ticks.push(...drainEvents(b).filter(e => e.type === 'damage' && e.dot === 'burn' && !e.crit)); }
  const avg = ticks.reduce((s, e) => s + e.amount + e.absorbed, 0) / ticks.length;
  assert.ok(avg > base * 1.5 && avg < base * 2.3, `tick ${avg.toFixed(1)} ≈ 2× ${base.toFixed(1)} (minus armor)`);
  ok('damage over time: increased damage over time joins the pool on each tick (counted once)');
}
// labels
{
  assert.deepEqual(modsText({ damagePct: 0.15 }), ['15% increased damage']);
  assert.deepEqual(modsText({ damagePct: -0.2 }), ['20% reduced damage']);
  assert.deepEqual(modsText({ damageMore: 0.5 }), ['50% more damage']);
  assert.deepEqual(modsText({ damageMore: -0.1 }), ['10% less damage']);
  ok('labels say increased / reduced / more / less');
}
console.log(`Damage modifiers: all ${n} checks passed.`);
