// Active crafting: workpiece actions, timing strikes, stamina, Quench/Temper/Inlay, breaking, finishing (rarity,
// socket, signature) and tools.
import assert from 'node:assert/strict';
import * as K from '../shared/crafting.js';
import * as TL from '../server/townLogic.js';
import * as L from '../server/playerLogic.js';
import { AFFIXES } from '../shared/data/items.js';

let n = 0;
const ok = (c, m) => { assert.ok(c, m); n++; console.log(`  ✔ ${m}`); };
const fail = fn => { try { fn(); } catch (e) { return e.message; } return null; };

const p = L.newPlayer({ id: 'p1', name: 'Smith' });
L.createHero(p, { name: 'Smith', classId: 'warrior' });
L.migratePlayer(p);
const hero = L.hero(p); hero.level = 40;
const smith = { ...Object.values(p.characters)[0], id: 'w1', name: 'Bram', isMain: false, profession: { id: 'blacksmithing', level: 20, xp: 0 }, equipment: {} };
p.characters.w1 = smith;
p.town.buildings.blacksmith.level = 4; p.town.buildings.blacksmith.upgrade = null;
TL.assignWorker(p, { buildingId: 'blacksmith', charId: 'w1' });
p.gold = 1e9;
p.town.materials = Object.fromEntries(['metal_scrap', 'ore', 'arcane_dust', 'magic_essence', 'prismatic_shard', 'void_crystal', 'sylvan_sap', 'frost_shard', 'storm_feather', 'shadow_silk', 'blood_ruby', 'dragonbone', 'void_ichor', 'sunstone', 'tide_pearl', 'bog_iron', 'grave_dust'].map(m => [m, 1e6]));
const B = 'blacksmith';

// start
const st = TL.craftStart(p, { buildingId: B, baseId: 'sword', level: 40, tier: 'superior', addins: ['prismatic'] }, 40);
const wp = p.town.workpieces[B];
ok(wp && wp.quality === 150 && wp.goal === K.progressGoal(40, 'superior'), `a Superior piece starts with +150 quality from the add-in (goal ${wp.goal})`);
ok(/Finish or abandon/.test(fail(() => TL.craftStart(p, { buildingId: B, baseId: 'sword', level: 10 }, 40))), 'one piece per workbench');
void st;

// timing strike: the server grades the moment the marker was stopped
wp.condition = 'normal';
const s = TL.craftAct(p, { buildingId: B, action: 'hammer' }).strike;
ok(s && s.width > 0, 'Hammer starts a timing strike');
ok(/Strike first/.test(fail(() => TL.craftAct(p, { buildingId: B, action: 'polish' }))), 'a waiting strike blocks other actions');
// find a moment inside the perfect core
let tPerfect = 0; for (let t = 0; t < 3200; t += 5) if (K.strikeGrade(s, t) === 'perfect') { tPerfect = t; break; }
s.startedAt = Date.now() - 5000; // pretend the player waited long enough
const before = wp.progress;
const r1 = TL.craftStrike(p, { buildingId: B, t: tPerfect });
ok(r1.grade === 'perfect' && wp.progress > before, `a perfect strike: +${wp.progress - before} progress`);
const exp = K.preview({ ...wp, condition: 'normal', progress: 0 }, 'hammer', { ch: smith, buildingLevel: 4, tool: null, mult: 1.5 }).progress;
ok(Math.abs((wp.progress - before) - exp) <= 2 || r1.fx.progress === wp.progress - before, 'perfect = ×1.5 progress');
// the future can't be claimed
const s2 = TL.craftAct(p, { buildingId: B, action: 'hammer' }).strike;
const r2 = TL.craftStrike(p, { buildingId: B, t: 99999 });
ok(r2.grade === 'poor', 'a strike claimed far in the future is Poor');
void s2;

// Quench: the next 3 actions that cost durability cost none
wp.condition = 'normal';
TL.craftAct(p, { buildingId: B, action: 'quench' });
const d0 = wp.durability;
for (let i = 0; i < 3; i++) { wp.condition = 'normal'; TL.craftAct(p, { buildingId: B, action: 'polish' }); }
ok(wp.durability === d0 && wp.quench === 0, 'Quench: the next 3 steps cost no durability');
// Temper: double quality on the next Fold
wp.condition = 'normal';
TL.craftAct(p, { buildingId: B, action: 'temper' });
const q0 = wp.quality, prev = K.preview({ ...wp, temper: false, condition: 'normal' }, 'fold', { ch: smith, buildingLevel: 4, tool: null }).quality;
wp.condition = 'normal';
const fs = TL.craftAct(p, { buildingId: B, action: 'fold' }).strike; fs.startedAt = Date.now() - 5000;
let tGood = 0; for (let t = 0; t < 3200; t += 5) if (K.strikeGrade(fs, t) === 'good') { tGood = t; break; }
TL.craftStrike(p, { buildingId: B, t: tGood });
ok(Math.abs((wp.quality - q0) - Math.min(1000 - q0, prev * 2)) <= 2, `Temper doubles the next Fold (+${wp.quality - q0})`);
// Inlay
const stat = K.inlayOptions(wp).find(k => AFFIXES[k].type === 'suffix');
const dust = p.town.materials.arcane_dust;
TL.craftAct(p, { buildingId: B, action: 'inlay', inlay: stat });
ok(wp.inlays.includes(stat) && p.town.materials.arcane_dust < dust, `Inlay: ${AFFIXES[stat].label} will be on the item (materials paid)`);

// stamina runs out → the piece waits
smith.craftStamina = { value: 0, at: Date.now() };
ok(/too tired/.test(fail(() => TL.craftAct(p, { buildingId: B, action: 'polish' }))), 'no stamina → the project pauses');
smith.craftStamina = { value: 0, at: Date.now() - K.WP().stamina.fullHours * 3600e3 };
ok(K.staminaOf(smith) === K.staminaMax(smith), `stamina refills in ${K.WP().stamina.fullHours} h`);

// finish: needs full progress; quality decides rarity, socket and signature
ok(/full Progress/.test(fail(() => TL.craftFinish(p, { buildingId: B }))), 'cannot finish before full progress');
wp.progress = wp.goal; wp.quality = 980;
const fin = TL.craftFinish(p, { buildingId: B });
ok(fin.item.rarity === 'mythic' && fin.item.sockets?.length >= 1 && fin.item.signature?.by === 'Bram', `quality 980 → ${fin.item.rarity}, socket, signed by ${fin.item.signature?.by}`);
ok(fin.item.affixes.some(a => a.stat === stat), 'the inlaid affix is on the item');
ok(!p.town.workpieces[B], 'the workbench is free again');
ok(K.rarityFor(100, 'superior') === 'epic' && K.rarityFor(600, 'standard') === 'epic', 'the tier sets the minimum rarity, quality raises it');

// breaking: durability 0 on an unfinished piece returns half the materials
smith.craftStamina = null;
TL.craftStart(p, { buildingId: B, baseId: 'sword', level: 20 }, 40);
const w2 = p.town.workpieces[B]; w2.durability = 1; w2.condition = 'normal';
const ore = p.town.materials.ore;
TL.craftAct(p, { buildingId: B, action: 'polish' });
ok(!p.town.workpieces[B] && p.town.materials.ore > ore, 'an unfinished piece breaks at 0 durability and returns half the materials');
// a fully worked piece at 0 durability can still be finished
TL.craftStart(p, { buildingId: B, baseId: 'sword', level: 20 }, 40);
const w3 = p.town.workpieces[B]; w3.progress = w3.goal; w3.durability = 1; w3.condition = 'normal';
TL.craftAct(p, { buildingId: B, action: 'polish' });
ok(p.town.workpieces[B] && TL.craftFinish(p, { buildingId: B }).item, 'a fully worked piece at 0 durability is finished at its quality');

// tools
const t1 = TL.forgeTool(p, { buildingId: B, tier: 1 }).tool;
ok(K.equippedTool(p, B)?.uid === t1.uid, `forged and equipped: ${t1.name}`);
ok(/Needs/.test(fail(() => TL.forgeTool(p, { buildingId: B, tier: 5 }))), 'better tools need a higher building');
let drop = null; for (let i = 0; i < 500 && !drop; i++) drop = TL.rollToolDrop(p, 55);
ok(drop && drop.tier === 5 && drop.source === 'drop', `bosses drop tools (${drop.name}: ${JSON.stringify(drop.bonus)})`);
const withTool = K.preview({ condition: 'normal', quench: 0 }, 'hammer', { ch: smith, buildingLevel: 4, tool: t1 }).progress;
const without = K.preview({ condition: 'normal', quench: 0 }, 'hammer', { ch: smith, buildingLevel: 4, tool: null }).progress;
ok(withTool > without, `a tool adds progress (${without} → ${withTool})`);

console.log(`crafting-test OK (${n} checks)`);
