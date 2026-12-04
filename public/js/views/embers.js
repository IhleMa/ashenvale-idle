// Ember rerolling window (rules: shared/embers.js). Opened from an item's detail (inventory) or an equipped slot.
// Pick an affix → reroll it for embers → keep the old one or take the new one. The auto-reroller rerolls until one of
// the chosen affixes (optionally at a minimum tier) comes up or the embers run out.
import { state, bus } from '../state.js';
import { act } from '../net.js';
import { esc, fmt, modal, run, toast, statValue, confirmBox, tipAttr, duration } from '../ui.js';
import { itemIcon } from '../assets.js';
import { AFFIXES, PCT_STATS, tierRange, affixValue } from '/shared/data/items.js';
import { MATERIALS } from '/shared/data/town.js';
import { dayKey, nextDailyReset } from '/shared/quests.js';
import { CONFIG } from '/shared/config.js';
import { SLOTS } from '/shared/data/items.js';
import * as E from '/shared/embers.js';

const ui = { tab: 'reroll', index: 0, auto: [], maxTier: '', buyMat: null, buyCount: null };

function findItem(uid, charId) {
  const p = state.player;
  if (charId) return Object.values(p.characters[charId]?.equipment || {}).find(i => i?.uid === uid) || null;
  return p.inventory.find(i => i.uid === uid) || null;
}
const have = m => Math.floor(state.player.town?.materials?.[m] || 0);
const typeName = stat => (AFFIXES[stat]?.type === 'prefix' ? 'Prefix' : 'Suffix');
const fmtRange = (a, level) => {
  const [lo, hi] = tierRange(a.stat, a.tier, level);
  const f = v => (PCT_STATS.has(a.stat) ? (v * 100).toFixed(1) + '%' : fmt(v));
  return `${f(lo)}–${f(hi)}`;
};
const affixText = (a, level) => `${typeName(a.stat)} · T${a.tier} ${AFFIXES[a.stat]?.label || a.stat} ${statValue(a.stat, affixValue(a, level))}`;
// a card with one affix: tier, name, big value and the tier's range at this item level
const affixCard = (title, a, level, cls = '') => `<div class="ember-card ${cls}">
    <div class="ember-card-title">${esc(title)}</div>
    <div class="ember-card-name"><span class="tier-tag t${a.tier}">T${a.tier}</span>${esc(AFFIXES[a.stat]?.label || a.stat)}</div>
    <div class="ember-card-value">${statValue(a.stat, affixValue(a, level))}</div>
    <div class="ember-card-range">range ${fmtRange(a, level)}</div>
  </div>`;
const caret = '<svg class="ember-caret" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>';
const select = (attrs, options) => `<div class="ember-select"><select ${attrs}>${options}</select>${caret}</div>`;
const flame = '<svg class="ember-flame-svg" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2c1 4 6 6 6 12a6 6 0 0 1-12 0c0-3 2-5 3-7 0 2 1 3 2 3 0-3-1-5 1-8z"/></svg>';
const field = (label, id, control) => `<div class="ember-field"><label for="${id}">${esc(label)}</label>${control}</div>`;
function affixSelect(item, id, disabled = false) {
  return select(`id="${id}" data-ember-index ${disabled ? 'disabled' : ''}`, item.affixes.map((a, i) => `<option value="${i}" ${i === ui.index ? 'selected' : ''}>${esc(affixText(a, item.level))}</option>`).join(''));
}

function rerollTab(item, cost, n) {
  const pending = item.emberRoll, mat = MATERIALS[cost.material];
  if (pending) {
    return `<div class="ember-section"><div class="ember-label">New roll for ${typeName(pending.affix.stat)} ${pending.index + 1}</div>
        <div class="muted small">The affix only changes if you take the new one.</div></div>
      <div class="ember-compare">${affixCard('Current', item.affixes[pending.index], item.level)}<svg class="ember-arrow-svg" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6"/></svg>${affixCard('New roll', pending.affix, item.level, 'new')}</div>
      <div class="ember-foot"><span class="grow muted">Spent <b>${cost.count} ${esc(mat.name)}s</b></span>
        <button class="btn" data-ember-keep>Keep current</button><button class="btn primary ember-go" data-ember-take>Take new roll</button></div>`;
  }
  const a = item.affixes[ui.index];
  const pool = E.rerollPool(item, ui.index), tiers = E.rerollTiers(item).map(t => t.tier).sort((x, y) => x - y);
  return `${field('Affix to reroll', 'ember-affix', affixSelect(item, 'ember-affix'))}
    <div class="ember-pair">${affixCard('Current', a, item.level)}
      <div class="ember-card dashed"><div class="ember-card-title">Can become</div><div class="ember-card-name">Any of ${pool.length} ${AFFIXES[a.stat].type === 'prefix' ? 'prefixes' : 'suffixes'}</div>
        <div class="muted small">Tiers T${tiers[0]}–T${tiers[tiers.length - 1]} at item level ${item.level} · never an affix already on the item</div></div></div>
    <div class="ember-foot"><span class="grow muted">Cost <b>${cost.count} ${esc(mat.name)}s</b> per reroll</span>
      <button class="btn primary ember-go" data-ember-roll ${n < cost.count ? 'disabled' : ''}>${flame} Reroll</button></div>`;
}

function autoTab(item, cost, n) {
  if (item.emberRoll) return '<p class="muted">Keep the current affix or take the new roll first (Reroll tab).</p>';
  const pool = E.rerollPool(item, ui.index);
  ui.auto = ui.auto.filter(s => pool.includes(s));
  const tiers = E.rerollTiers(item).map(t => t.tier).sort((x, y) => x - y);
  if (ui.maxTier !== '' && !tiers.includes(Number(ui.maxTier))) ui.maxTier = '';
  const target = { stats: ui.auto, maxTier: ui.maxTier === '' ? null : Number(ui.maxTier) };
  const p = ui.auto.length ? E.targetChance(item, ui.index, target) : 0;
  const rolls = Math.floor(n / cost.count);
  const hitChance = p > 0 ? 1 - Math.pow(1 - p, rolls) : 0;
  const stat = (label, value, sub = '') => `<div class="ember-stat"><div class="muted small">${label}</div><b>${value}</b>${sub ? `<div class="faint small">${sub}</div>` : ''}</div>`;
  const addable = pool.filter(k => !ui.auto.includes(k));
  return `<div class="ember-two">
      ${field('Affix to reroll', 'ember-aaffix', affixSelect(item, 'ember-aaffix'))}
      ${field('Minimum tier', 'ember-tier', select('id="ember-tier" data-ember-tier', `<option value="">Any tier</option>${tiers.map(t => `<option value="${t}" ${String(t) === String(ui.maxTier) ? 'selected' : ''}>${t === tiers[0] ? `T${t} only` : `T${t} or better`}</option>`).join('')}`))}
    </div>
    <div class="ember-field"><label for="ember-add">Stop when one of these rolls</label>
      <div class="ember-chips ${ui.auto.length ? '' : 'empty'}">
        ${ui.auto.map(k => `<span class="ember-chip">${esc(AFFIXES[k].label)}<button type="button" data-ember-remove="${k}" aria-label="Remove ${esc(AFFIXES[k].label)}">×</button></span>`).join('')}
        ${addable.length ? `<div class="ember-select ember-add">${'<select id="ember-add" data-ember-add><option value="">+ Add affix…</option>' + addable.map(k => `<option value="${k}">${esc(AFFIXES[k].label)}</option>`).join('') + '</select>'}${caret}</div>` : ''}
      </div></div>
    <div class="ember-stats">
      ${stat('Chance per reroll', p > 0 ? `1 in ${fmt(Math.max(1, Math.round(1 / p)))}` : '—')}
      ${stat('Average cost', p > 0 ? `≈ ${fmt(Math.round(cost.count / p))} embers` : '—')}
      ${stat('Your embers last', `${fmt(rolls)} reroll${rolls === 1 ? '' : 's'}`, p > 0 ? `≈ ${Math.round(hitChance * 100)}% chance to hit` : '')}
    </div>
    <div class="ember-foot"><span class="grow muted small">Takes the first match automatically. If your embers run out first, the current affix stays.</span>
      <button class="btn primary ember-go" data-ember-auto ${!ui.auto.length || rolls < 1 ? 'disabled' : ''}>${flame} Start auto-reroll</button></div>`;
}

function buyTab(item, cost) {
  const p = state.player, now = Date.now() + (state.timeOffset || 0);
  const cap = E.EMBER().shopDailyCap || 0;
  const bought = p.emberShop?.day === dayKey(now) ? p.emberShop.bought : 0;
  const left = Math.max(0, cap - bought);
  const tiers = E.EMBER().tiers;
  if (!ui.buyMat || !E.emberTierOfMaterial(ui.buyMat)) ui.buyMat = cost.material;
  const t = E.emberTierOfMaterial(ui.buyMat);
  const amounts = [...new Set([cost.count, cost.count * 3, cost.count * 5, cost.count * 10, left])].filter(x => x > 0 && x <= left).sort((a, b) => a - b);
  if (!amounts.includes(ui.buyCount)) ui.buyCount = amounts.includes(cost.count * 5) ? cost.count * 5 : amounts[amounts.length - 1] || 0;
  const gold = ui.buyCount * t.shopGold;
  const lv = i => `${i ? tiers[i - 1].maxLevel + 1 : 1}–${tiers[i].maxLevel}`;
  return `<div class="ember-two">
      ${field('Ember', 'ember-bkind', select('id="ember-bkind" data-ember-bmat', tiers.map((x, i) => `<option value="${x.material}" ${x.material === ui.buyMat ? 'selected' : ''}>${esc(MATERIALS[x.material].name)} · item level ${lv(i)} · ${fmt(x.shopGold)} gold</option>`).join('')))}
      ${field('Amount', 'ember-bamt', amounts.length ? select('id="ember-bamt" data-ember-bcount', amounts.map(x => `<option value="${x}" ${x === ui.buyCount ? 'selected' : ''}>${fmt(x)}${x === left ? ' (all left today)' : ` (${x / cost.count} reroll${x === cost.count ? '' : 's'})`}</option>`).join('')) : '<div class="ember-select"><select id="ember-bamt" disabled><option>None left today</option></select></div>')}
    </div>
    <div class="ember-quota">
      <div class="row"><span class="grow muted">Bought today</span><span><b>${fmt(bought)}</b> <span class="muted">/ ${fmt(cap)}</span></span></div>
      <div class="ember-bar"><span style="width:${cap ? Math.min(100, bought / cap * 100) : 0}%"></span></div>
      <div class="faint small">All ember kinds together · resets with the daily quests (in ${duration((nextDailyReset(now) - now) / 1000)})</div>
    </div>
    <p class="muted small">Embers also drop from enemies of their level. Elites and bosses drop more, and ember flames appear on your screen now and then.</p>
    <div class="ember-foot"><span class="grow muted">Total <b>${fmt(gold)} gold</b> <span class="faint">· you have ${fmt(Math.floor(p.gold))}</span></span>
      <button class="btn primary ember-go" data-ember-buy ${!ui.buyCount || p.gold < gold ? 'disabled' : ''}>Buy ${fmt(ui.buyCount)} embers</button></div>`;
}

function bodyHtml(item) {
  const why = E.rerollBlocker(item);
  if (why) return `<h2>Reroll affix</h2><p class="muted">${esc(why)}.</p>`;
  if (ui.index >= item.affixes.length) ui.index = 0;
  if (item.emberRoll) ui.index = item.emberRoll.index;
  const cost = E.emberCost(item), mat = MATERIALS[cost.material], n = have(cost.material);
  const tabs = [['reroll', 'Reroll'], ['auto', 'Auto-reroll'], ['buy', 'Buy embers']];
  return `<div class="ember-head">${itemIcon(item, 'md')}
      <div class="grow"><div class="rarity-text rarity-${item.rarity}"><b>${esc(item.name)}</b></div><div class="muted small">${esc(CONFIG.rarities.find(r => r.id === item.rarity)?.label || '')} ${esc(SLOTS[item.slot]?.label || '')} · Item level ${item.level}</div></div>
      <div class="ember-balance" ${tipAttr(`<b>${esc(mat.name)}</b><br>${esc(mat.description)}`)}>${flame}<b>${fmt(n)}</b><span class="muted small">${esc(mat.name)}s</span></div></div>
    <div class="ember-tabs" role="tablist">${tabs.map(([id, label]) => `<button role="tab" aria-selected="${ui.tab === id}" class="${ui.tab === id ? 'active' : ''}" data-ember-tab="${id}">${label}</button>`).join('')}</div>
    <div class="ember-pane">${ui.tab === 'auto' ? autoTab(item, cost, n) : ui.tab === 'buy' ? buyTab(item, cost) : rerollTab(item, cost, n)}</div>`;
}

// wait for the state update that follows an action, so the window shows the new item
const nextState = () => new Promise(res => { const off = bus.on('msg:state', () => { off(); res(); }); setTimeout(() => { off(); res(); }, 1500); });

export function openEmbers(uid, charId = null) {
  const item0 = findItem(uid, charId);
  if (!item0) return;
  Object.assign(ui, { tab: 'reroll', index: item0.emberRoll?.index || 0, auto: [], maxTier: '', buyMat: null, buyCount: null });
  const m = modal('<div class="ember-window" data-ember-body></div>');
  const body = m.el.querySelector('[data-ember-body]');
  const render = () => { const it = findItem(uid, charId); if (!it) return m.close(); body.innerHTML = bodyHtml(it); };
  render();
  const ref = { itemUid: uid, charId };
  const after = async promise => { const r = await run(promise); if (r !== undefined) await nextState(); render(); return r; };
  m.el.addEventListener('change', e => {
    const t = e.target, d = t.dataset;
    if ('emberIndex' in d) { ui.index = Number(t.value); ui.auto = []; }
    else if ('emberTier' in d) ui.maxTier = t.value;
    else if ('emberAdd' in d) { if (t.value && !ui.auto.includes(t.value)) ui.auto.push(t.value); }
    else if ('emberBmat' in d) { ui.buyMat = t.value; }
    else if ('emberBcount' in d) ui.buyCount = Number(t.value);
    else return;
    render();
  });
  m.el.addEventListener('click', async e => {
    const b = e.target.closest('button');
    if (!b) return;
    const d = b.dataset;
    if (d.emberTab) { ui.tab = d.emberTab; render(); return; }
    if (d.emberRemove) { ui.auto = ui.auto.filter(s => s !== d.emberRemove); render(); return; }
    if ('emberRoll' in d) await after(act('ember_reroll', { ...ref, index: ui.index }));
    else if ('emberKeep' in d) await after(act('ember_choose', { ...ref, take: false }));
    else if ('emberTake' in d) await after(act('ember_choose', { ...ref, take: true }));
    else if ('emberBuy' in d) {
      const r = await after(act('ember_buy', { material: ui.buyMat, count: ui.buyCount }));
      if (r) toast(`Bought ${fmt(r.bought)} ${MATERIALS[ui.buyMat].name}s for ${fmt(r.gold)} gold.`, 'success');
    } else if ('emberAuto' in d) {
      const item = findItem(uid, charId), cost = E.emberCost(item);
      const max = Math.floor(have(cost.material) / cost.count);
      if (!await confirmBox(`Reroll up to ${fmt(max)} times (${fmt(max * cost.count)} ${MATERIALS[cost.material].name}s) until a wanted affix comes up?`, 'Start')) return;
      const r = await after(act('ember_auto', { ...ref, index: ui.index, stats: ui.auto, maxTier: ui.maxTier === '' ? null : Number(ui.maxTier) }));
      if (r) {
        if (r.hit) { ui.auto = []; render(); toast(`🔥 Hit after ${fmt(r.tries)} rerolls (${fmt(r.spent)} embers): T${r.hit.tier} ${AFFIXES[r.hit.stat].label}!`, 'success', 6000); }
        else toast(`Out of embers after ${fmt(r.tries)} rerolls (${fmt(r.spent)} embers) — the current affix stays.`, 'info', 6000);
      }
    }
  });
}
