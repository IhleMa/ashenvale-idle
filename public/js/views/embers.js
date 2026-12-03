// Ember rerolling window (rules: shared/embers.js). Opened from an item's detail (inventory) or an equipped slot.
// Pick an affix → reroll it for embers → keep the old one or take the new one. The auto-reroller rerolls until one of
// the chosen affixes (optionally at a minimum tier) comes up or the embers run out.
import { state, bus } from '../state.js';
import { act } from '../net.js';
import { esc, fmt, modal, run, toast, statValue, confirmBox } from '../ui.js';
import { itemIcon, materialIcon } from '../assets.js';
import { AFFIXES, PCT_STATS, tierRange, affixValue } from '/shared/data/items.js';
import { MATERIALS } from '/shared/data/town.js';
import { dayKey } from '/shared/quests.js';
import * as E from '/shared/embers.js';

const ui = { index: 0, auto: new Set(), maxTier: '' };

function findItem(uid, charId) {
  const p = state.player;
  if (charId) return Object.values(p.characters[charId]?.equipment || {}).find(i => i?.uid === uid) || null;
  return p.inventory.find(i => i.uid === uid) || null;
}
const have = m => Math.floor(state.player.town?.materials?.[m] || 0);
const fmtRange = (a, level) => {
  const [lo, hi] = tierRange(a.stat, a.tier, level);
  const f = v => (PCT_STATS.has(a.stat) ? (v * 100).toFixed(1) + '%' : fmt(v));
  return `${f(lo)}–${f(hi)}`;
};
// one affix line: tier tag, label, rolled value and the tier's range at this item level
function affixHtml(a, level, cls = '') {
  const def = AFFIXES[a.stat];
  const value = affixValue(a, level);
  return `<span class="ember-affix ${cls}"><span class="tier-tag t${a.tier}">T${a.tier}</span>${esc(def?.label || a.stat)} <b>${statValue(a.stat, value)}</b> <span class="faint small">(${fmtRange(a, level)})</span></span>`;
}

function shopHtml(cost) {
  const p = state.player;
  const cap = E.EMBER().shopDailyCap || 0;
  const today = dayKey(Date.now() + (state.timeOffset || 0));
  const bought = p.emberShop?.day === today ? p.emberShop.bought : 0;
  const left = Math.max(0, cap - bought);
  const t = E.emberTierOfMaterial(cost.material);
  if (!cap || !t) return '';
  const opts = [cost.count, cost.count * 5, left].filter((n, i, a) => n > 0 && n <= left && a.indexOf(n) === i);
  return `<div class="ember-shop small"><span class="muted">Buy ${esc(MATERIALS[cost.material].name)}s · ${fmt(t.shopGold)} gold each · ${fmt(left)}/${fmt(cap)} left today</span>
    ${opts.map(n => `<button class="btn tiny" data-ember-buy="${n}" ${p.gold < n * t.shopGold ? 'disabled' : ''}>${fmt(n)} for ${fmt(n * t.shopGold)}g</button>`).join('')}</div>`;
}

function bodyHtml(item, charId) {
  const why = E.rerollBlocker(item);
  if (why) return `<h2>🔥 Reroll affix</h2><p class="muted">${esc(why)}.</p>`;
  if (ui.index >= item.affixes.length) ui.index = 0;
  const cost = E.emberCost(item), mat = MATERIALS[cost.material];
  const n = have(cost.material);
  const pending = item.emberRoll;
  const list = item.affixes.map((a, i) => `<label class="ember-row ${i === ui.index ? 'active' : ''} ${pending && pending.index !== i ? 'dim' : ''}">
      <input type="radio" name="ember-affix" value="${i}" ${i === ui.index ? 'checked' : ''} ${pending ? 'disabled' : ''}>
      <span class="faint small">${AFFIXES[a.stat]?.type === 'prefix' ? 'Prefix' : 'Suffix'}</span>${affixHtml(a, item.level)}</label>`).join('');

  let action;
  if (pending) {
    action = `<div class="ember-choice">
      <div><div class="muted small">Current</div>${affixHtml(item.affixes[pending.index], item.level)}</div>
      <div class="ember-arrow">→</div>
      <div><div class="muted small">New roll</div>${affixHtml(pending.affix, item.level, 'new')}</div>
      <div class="row gap"><button class="btn small" data-ember-keep>Keep current</button><button class="btn small primary" data-ember-take>Take new</button></div></div>`;
  } else {
    const pool = E.rerollPool(item, ui.index);
    for (const s of [...ui.auto]) if (!pool.includes(s)) ui.auto.delete(s);
    const tiers = E.rerollTiers(item).map(t => t.tier).sort((a, b) => a - b);
    if (ui.maxTier !== '' && !tiers.includes(Number(ui.maxTier))) ui.maxTier = '';
    const target = { stats: [...ui.auto], maxTier: ui.maxTier === '' ? null : Number(ui.maxTier) };
    const chance = target.stats.length ? E.targetChance(item, ui.index, target) : 0;
    const expect = chance > 0 ? `≈ 1 in ${fmt(Math.round(1 / chance))} rerolls · ≈ ${fmt(Math.round(cost.count / chance))} embers on average` : 'Choose the affixes you want';
    action = `<div class="row gap wrap ember-actions">
        <button class="btn primary" data-ember-roll ${n < cost.count ? 'disabled' : ''}>🔥 Reroll for ${cost.count} ${esc(mat.name)}s</button>
        <span class="muted small">Becomes a random ${AFFIXES[item.affixes[ui.index].stat].type} at a random tier (best here: T${tiers[0]}).</span></div>
      <details class="ember-auto" ${ui.auto.size ? 'open' : ''}><summary>Auto-reroller</summary>
        <p class="muted small">Rerolls until one of the ticked affixes comes up (at the chosen tier or better) and takes it, or until your embers run out — then the current affix stays.</p>
        <div class="ember-targets">${pool.map(k => `<label class="chip-check"><input type="checkbox" data-ember-target="${k}" ${ui.auto.has(k) ? 'checked' : ''}>${esc(AFFIXES[k].label)}</label>`).join('')}</div>
        <div class="row gap wrap"><label class="small">Tier <select data-ember-tier><option value="">any</option>${tiers.map(t => `<option value="${t}" ${String(t) === String(ui.maxTier) ? 'selected' : ''}>T${t} or better</option>`).join('')}</select></label>
          <span class="muted small" data-ember-expect>${expect}</span><span class="grow"></span>
          <button class="btn small primary" data-ember-auto ${!ui.auto.size || n < cost.count ? 'disabled' : ''}>Start (up to ${fmt(Math.floor(n / cost.count))} rerolls)</button></div>
      </details>`;
  }
  return `<h2>🔥 Reroll affix</h2>
    <div class="row gap">${itemIcon(item, 'md')}<div class="grow"><div class="rarity-text rarity-${item.rarity}"><b>${esc(item.name)}</b></div><div class="muted small">Item level ${item.level}</div></div>
      <div class="ember-have" title="${esc(mat.description)}">${materialIcon(cost.material, 'xs')} <b>${fmt(n)}</b> ${esc(mat.name)}s</div></div>
    <div class="ember-list">${list}</div>
    ${action}
    ${shopHtml(cost)}`;
}

// wait for the state update that follows an action, so the window shows the new item
const nextState = () => new Promise(res => { const off = bus.on('msg:state', () => { off(); res(); }); setTimeout(() => { off(); res(); }, 1500); });

export function openEmbers(uid, charId = null) {
  if (!findItem(uid, charId)) return;
  ui.index = 0; ui.auto.clear(); ui.maxTier = '';
  if (findItem(uid, charId).emberRoll) ui.index = findItem(uid, charId).emberRoll.index;
  const m = modal('<div data-ember-body></div>', { wide: true });
  const body = m.el.querySelector('[data-ember-body]');
  const render = () => { const it = findItem(uid, charId); if (!it) return m.close(); body.innerHTML = bodyHtml(it, charId); };
  render();
  const ref = { itemUid: uid, charId };
  const after = async promise => { const r = await run(promise); if (r !== undefined) await nextState(); render(); return r; };
  m.el.addEventListener('change', e => {
    const t = e.target;
    if (t.name === 'ember-affix') { ui.index = Number(t.value); ui.auto.clear(); render(); }
    else if (t.dataset.emberTarget) { t.checked ? ui.auto.add(t.dataset.emberTarget) : ui.auto.delete(t.dataset.emberTarget); render(); }
    else if ('emberTier' in t.dataset) { ui.maxTier = t.value; render(); }
  });
  m.el.addEventListener('click', async e => {
    const b = e.target.closest('button');
    if (!b) return;
    const d = b.dataset;
    if ('emberRoll' in d) await after(act('ember_reroll', { ...ref, index: ui.index }));
    else if ('emberKeep' in d) await after(act('ember_choose', { ...ref, take: false }));
    else if ('emberTake' in d) await after(act('ember_choose', { ...ref, take: true }));
    else if (d.emberBuy) {
      const item = findItem(uid, charId);
      await after(act('ember_buy', { material: E.emberCost(item).material, count: Number(d.emberBuy) }));
    } else if ('emberAuto' in d) {
      const item = findItem(uid, charId), cost = E.emberCost(item);
      const max = Math.floor(have(cost.material) / cost.count);
      if (!await confirmBox(`Reroll up to ${fmt(max)} times (${fmt(max * cost.count)} ${MATERIALS[cost.material].name}s) until a wanted affix comes up?`, 'Start')) return;
      const r = await after(act('ember_auto', { ...ref, index: ui.index, stats: [...ui.auto], maxTier: ui.maxTier === '' ? null : Number(ui.maxTier) }));
      if (r) {
        if (r.hit) { ui.auto.clear(); render(); toast(`🔥 Hit after ${fmt(r.tries)} rerolls (${fmt(r.spent)} embers): T${r.hit.tier} ${AFFIXES[r.hit.stat].label}!`, 'success', 6000); }
        else toast(`Out of embers after ${fmt(r.tries)} rerolls (${fmt(r.spent)} embers) — the current affix stays.`, 'info', 6000);
      }
    }
  });
}

