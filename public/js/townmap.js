// Isometric town scene for the Town view: an island with winding paths and the buildings drawn as small SVG models
// (content/town/buildings/<id>.json "map": position + look). Pure string building: returns the SVG and the label
// anchors; the view renders the labels as buttons over it. An uploaded asset buildings/<id>_map replaces a drawing.
import { BUILDINGS, BUILDING_IDS } from '/shared/data/town.js';
import { assetUrl } from './assets.js';

export const SCENE_W = 860, SCENE_H = 640;
const TW = 140, TH = 70;
const HALL = { x: 430, y: 330 };
export const ART = { w: 200, h: 240, x: 100, y: 200 }; // frame of a building picture and its ground point

// deterministic random numbers, so the island looks the same on every render
function rng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }
const P = pts => pts.map(([x, y]) => `${x.toFixed(0)},${y.toFixed(0)}`).join(' ');

// every building's spot: from its content, else on a ring around the Town Hall
export function mapOf(id) {
  const m = BUILDINGS[id]?.map;
  if (m && Number.isFinite(m.x) && Number.isFinite(m.y)) return m;
  const ids = BUILDING_IDS.filter(b => !(BUILDINGS[b].map && Number.isFinite(BUILDINGS[b].map.x)));
  const i = ids.indexOf(id), a = (i / Math.max(1, ids.length)) * Math.PI * 2 + 0.4;
  return { x: HALL.x + Math.cos(a) * 300, y: HALL.y + 30 + Math.sin(a) * 160, style: 'house' };
}

function Draw() {
  const out = [];
  const poly = (pts, fill, extra = '') => out.push(`<polygon points="${P(pts)}" fill="${fill}" stroke="rgba(0,0,0,.35)" stroke-width="1" ${extra}/>`);
  // a box standing on its diamond footprint; returns the 4 corners of its top
  const box = (cx, cy, s, H, wl, wr, top = null) => {
    const hw = s * TW / 2, hh = s * TH / 2;
    const N = [cx, cy - hh], E = [cx + hw, cy], S = [cx, cy + hh], W = [cx - hw, cy];
    const up = p => [p[0], p[1] - H];
    poly([W, S, up(S), up(W)], wl);
    poly([S, E, up(E), up(S)], wr);
    if (top) poly([up(N), up(E), up(S), up(W)], top);
    return [up(N), up(E), up(S), up(W)];
  };
  const roof = ([N, E, S, W], rh, cl, cr) => {
    const apex = [(N[0] + S[0]) / 2, (N[1] + S[1]) / 2 - rh];
    poly([W, S, apex], cl); poly([S, E, apex], cr);
    return apex;
  };
  const door = (cx, cy, s, w = 0.22, h = 22, col = '#3a2414') => {
    const hw = s * TW / 2, hh = s * TH / 2, mx = cx - hw / 2, my = cy + hh / 2, dx = w * hw, dy = w * hh;
    poly([[mx - dx, my - dy], [mx + dx, my + dy], [mx + dx, my + dy - h], [mx - dx, my - dy - h]], col);
  };
  const windows = (cx, cy, s, H, n = 2, col = '#ffd27a') => {
    const hw = s * TW / 2, hh = s * TH / 2;
    for (let i = 0; i < n; i++) {
      const t = (i + 1) / (n + 1), x = cx + hw * t, y = cy + hh - hh * t - H * 0.55;
      poly([[x - 6, y + 3], [x + 6, y - 3], [x + 6, y - 15], [x - 6, y - 9]], col, 'class="tm-window"');
    }
  };
  const shadow = (cx, cy, s) => out.push(`<ellipse cx="${cx + 6}" cy="${cy + 6}" rx="${(s * TW * 0.55).toFixed(0)}" ry="${(s * TH * 0.5).toFixed(0)}" fill="rgba(0,0,0,.28)"/>`);
  const smoke = (x, y, col) => out.push(`<g class="tm-smoke"><circle cx="${x}" cy="${y}" r="7" fill="${col}" opacity=".35"/><circle cx="${x + 5}" cy="${y - 14}" r="5" fill="#9a8f88" opacity=".35"/><circle cx="${x + 9}" cy="${y - 26}" r="4" fill="#9a8f88" opacity=".25"/></g>`);
  const flag = (x, y, col, h = 26) => out.push(`<line x1="${x}" y1="${y}" x2="${x}" y2="${y - h}" stroke="#2a1a10" stroke-width="2"/><polygon class="tm-flag" points="${x},${y - h} ${x + 18},${y - h + 5} ${x},${y - h + 10}" fill="${col}"/>`);

  return {
    out,
    house(m, cx, cy) {
      const s = m.size || 0.6, H = m.height || 34, [wl, wr] = m.walls || ['#a07a52', '#85623e'], [rl, rr] = m.roof || ['#7a2c20', '#5e2218'];
      shadow(cx, cy, s);
      const top = box(cx, cy, s, H, wl, wr);
      door(cx, cy, s); windows(cx, cy, s, H, m.windows || 2);
      if (m.chimney) { box(cx + 14, cy - H - 4, 0.14, 30, '#5a4a40', '#463a32', '#2a2420'); smoke(cx + 14, cy - H - 44, m.chimney); }
      const apex = roof(top, m.roofHeight || 30, rl, rr);
      return apex[1] - 12;
    },
    hall(m, cx, cy) {
      shadow(cx, cy, 0.9);
      const top = box(cx, cy, 0.86, 54, '#8a6a48', '#6e5238');
      door(cx, cy, 0.86, 0.16, 28); windows(cx, cy, 0.86, 54, 3);
      roof(top, 30, '#9b3b2b', '#7a2c20');
      const t = box(cx, cy - 58, 0.34, 50, '#9a7a56', '#7c5f42');
      windows(cx, cy - 58, 0.34, 50, 1);
      const apex = roof(t, 40, '#b3452f', '#8c3424');
      flag(apex[0], apex[1], '#ff8c2a');
      return apex[1] - 34;
    },
    tower(m, cx, cy) {
      shadow(cx, cy, 0.5);
      const top = box(cx, cy, 0.46, 92, '#4a3a6a', '#3a2d55');
      windows(cx, cy, 0.46, 150, 1, '#c9a7ff'); door(cx, cy, 0.46, 0.3, 20, '#22183a');
      const apex = roof(top, 58, '#6d4fb0', '#553c8c');
      out.push(`<circle class="tm-orb" cx="${apex[0]}" cy="${apex[1] - 6}" r="14" fill="#b48cff" opacity=".25"/><circle cx="${apex[0]}" cy="${apex[1] - 6}" r="6" fill="#d8c2ff"/>`);
      return apex[1] - 26;
    },
    tent(m, cx, cy) {
      shadow(cx, cy, 0.6);
      const hw = 0.55 * TW / 2, hh = 0.55 * TH / 2, apex = [cx, cy - 54];
      poly([[cx - hw, cy], [cx, cy + hh], apex], '#b08a52'); poly([[cx, cy + hh], [cx + hw, cy], apex], '#8e6c3c');
      poly([[cx - 10, cy + 10], [cx + 2, cy + 16], apex], '#3a2a16');
      flag(apex[0], apex[1], '#4f8fd6', 20);
      return apex[1] - 28;
    },
    scrap(m, cx, cy) {
      shadow(cx, cy, 0.7);
      box(cx - 22, cy + 4, 0.36, 14, '#5a5048', '#463e38', '#6e645a');
      box(cx + 18, cy - 4, 0.3, 22, '#6a4a32', '#55392a', '#7a5a3c');
      poly([[cx - 30, cy - 18], [cx + 4, cy - 6], [cx - 4, cy - 40]], '#7d7a76');
      out.push(`<circle cx="${cx + 10}" cy="${cy - 34}" r="10" fill="none" stroke="#9a948c" stroke-width="4"/>`);
      return cy - 60;
    },
    // uploaded art: a 200×240 picture whose ground point is at (100, 200) — the same frame buildingSvg exports
    image(url, cx, cy) {
      out.push(`<image href="${url}" x="${cx - ART.x}" y="${cy - ART.y}" width="${ART.w}" height="${ART.h}"/>`);
      return cy - ART.y + 10;
    },
    ghost(cx, cy) {
      const hw = 0.7 * TW / 2, hh = 0.7 * TH / 2;
      out.push(`<polygon points="${P([[cx, cy - hh], [cx + hw, cy], [cx, cy + hh], [cx - hw, cy]])}" fill="rgba(255,255,255,.04)" stroke="rgba(255,220,180,.45)" stroke-width="2" stroke-dasharray="6 5"/>`);
      return cy - 34;
    },
    scaffold(cx, cy, H) {
      const hw = 0.62 * TW / 2;
      for (const dx of [-hw * 0.9, 0, hw * 0.9]) out.push(`<line x1="${cx + dx}" y1="${cy + 10 - Math.abs(dx) * 0.3}" x2="${cx + dx}" y2="${cy - H - 10}" stroke="#c9a06a" stroke-width="3"/>`);
      for (const k of [0.35, 0.75]) out.push(`<line x1="${cx - hw}" y1="${cy - H * k}" x2="${cx + hw}" y2="${cy - H * k}" stroke="#c9a06a" stroke-width="3"/>`);
    },
    tree(x, y, k) {
      out.push(`<ellipse cx="${x}" cy="${y + 4}" rx="${12 * k}" ry="${6 * k}" fill="rgba(0,0,0,.3)"/><rect x="${x - 2}" y="${y - 14 * k}" width="4" height="${14 * k}" fill="#4a3220"/>`);
      poly([[x - 13 * k, y - 10 * k], [x + 13 * k, y - 10 * k], [x, y - 42 * k]], '#2e5a2a');
      poly([[x - 10 * k, y - 24 * k], [x + 10 * k, y - 24 * k], [x, y - 52 * k]], '#3b7034');
    },
  };
}

const TREES = [[95, 345, 1], [100, 440, 0.85], [250, 295, 0.9], [380, 455, 0.8], [545, 410, 0.85], [650, 290, 0.9], [820, 445, 0.85], [520, 255, 0.8], [745, 470, 0.95], [330, 175, 0.9], [160, 270, 1.05], [405, 600, 0.8], [130, 470, 0.85]];

// one building on its own (transparent), in the ART frame — for exporting and redrawing as an uploaded asset
export function buildingSvg(id) {
  const d = Draw(), m = mapOf(id);
  (d[m.style] || d.house)(m, ART.x, ART.y);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${ART.w} ${ART.h}" width="${ART.w}" height="${ART.h}">${d.out.join('')}</svg>`;
}

// buildings: [{ id, state: 'built'|'building'|'ghost', selected }] → { svg, labels: { id: [x, y] } }
// groundOnly: the island, paths and trees without the buildings (the background picture)
export function townScene(buildings, selectedId, { groundOnly = false } = {}) {
  const d = Draw(), out = d.out, r = rng(7);
  const bgArt = assetUrl('town/background');
  if (bgArt) out.push(`<image href="${bgArt}" x="0" y="0" width="${SCENE_W}" height="${SCENE_H}"/>`);
  else drawGround();
  function drawGround() {
  // the island
  const GCX = 430, GCY = 362, GRX = 398, GRY = 234, pts = [];
  for (let i = 0; i < 48; i++) {
    const a = (i / 48) * Math.PI * 2, k = 1 + 0.045 * Math.sin(a * 3 + 1) + 0.03 * Math.sin(a * 7) + (r() - 0.5) * 0.03;
    pts.push([GCX + Math.cos(a) * GRX * k, GCY + Math.sin(a) * GRY * k]);
  }
  out.push(`<polygon points="${P(pts.map(([x, y]) => [x, y + 20]))}" fill="#2b1f15" stroke="#1c140c"/>`);
  out.push(`<polygon points="${P(pts)}" fill="#3f5030" stroke="#1c2414"/>`);
  for (let i = 0; i < 26; i++) {
    const a = r() * Math.PI * 2, dd = 0.15 + r() * 0.7;
    out.push(`<ellipse cx="${(GCX + Math.cos(a) * GRX * dd).toFixed(0)}" cy="${(GCY + Math.sin(a) * GRY * dd).toFixed(0)}" rx="${(30 + r() * 40).toFixed(0)}" ry="${(12 + r() * 14).toFixed(0)}" fill="${['#46592f', '#384828', '#4a5e33'][Math.floor(r() * 3)]}" opacity=".7"/>`);
  }
  // winding paths from the square in front of the Town Hall
  const hx = HALL.x, hy = HALL.y + 42;
  buildings.forEach((b, i) => {
    if (b.id === 'town_hall') return;
    const m = mapOf(b.id), x = m.x, y = m.y + 22;
    const dx = x - hx, dy = y - hy, bend = (0.18 + ((i * 37) % 10) / 80) * (i % 2 ? 1 : -1);
    const path = `M${hx},${hy} Q${((hx + x) / 2 - dy * bend).toFixed(0)},${((hy + y) / 2 + dx * bend * 0.5).toFixed(0)} ${x},${y}`;
    out.push(`<path d="${path}" fill="none" stroke="#5a4029" stroke-width="18" stroke-linecap="round"/><path d="${path}" fill="none" stroke="#7a5a3a" stroke-width="10" stroke-linecap="round" opacity=".8"/>`);
  });
  out.push(`<ellipse cx="${hx}" cy="${hy}" rx="70" ry="30" fill="#6b4f33"/>`);
  }
  // everything that stands is drawn back to front (trees belong to the drawn background)
  const items = [];
  if (!bgArt) for (const [x, y, k] of TREES) if (!buildings.some(b => { const m = mapOf(b.id); return Math.hypot(m.x - x, (m.y - y) * 1.6) < 75; })) items.push({ y, draw: () => d.tree(x, y, k) });
  const labels = {};
  for (const b of groundOnly ? [] : buildings) {
    const m = mapOf(b.id);
    items.push({ y: m.y, draw: () => {
      out.push(`<g class="tm-building ${b.id === selectedId ? 'selected' : ''}" data-building="${b.id}">`);
      if (b.id === selectedId) out.push(`<ellipse class="tm-ring" cx="${m.x}" cy="${m.y + 4}" rx="${m.style === 'hall' ? 82 : 66}" ry="${m.style === 'hall' ? 40 : 32}" fill="rgba(255,140,42,.18)" stroke="#ff9a44" stroke-width="3"/>`);
      const art = b.state !== 'ghost' && assetUrl(`buildings/${b.id}_map`);
      let top;
      if (b.state === 'ghost') top = d.ghost(m.x, m.y);
      else if (art) top = d.image(art, m.x, m.y);
      else top = (d[m.style] || d.house)(m, m.x, m.y);
      if (b.state === 'building' && !art) d.scaffold(m.x, m.y, m.height || (m.style === 'hall' ? 100 : m.style === 'tower' ? 92 : 34));
      out.push('</g>');
      labels[b.id] = [m.x, top];
    } });
  }
  items.sort((a, b) => a.y - b.y).forEach(it => it.draw());
  return { svg: `<svg class="tm-svg" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${SCENE_W} ${SCENE_H}" role="img" aria-label="Your town">${out.join('')}</svg>`, labels };
}
