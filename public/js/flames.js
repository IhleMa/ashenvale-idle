// Ember flames: the server now and then sends a flame (or an admin spawns one) that shows up at a random spot on the
// screen for a short time; clicking it claims embers (server/emberLogic.js claimFlame).
import { bus } from './state.js';
import { act } from './net.js';
import { toast, fmt, esc } from './ui.js';

let current = null;

// the flame drifts around its spot on a smooth, random path (layered sine waves), staying on screen
function wander(el) {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const r = () => Math.random() * Math.PI * 2;
  const waves = [[0.45, 70, r()], [1.1, 25, r()], [0.3, 40, r()]], wavesY = [[0.55, 50, r()], [1.3, 18, r()], [0.25, 35, r()]];
  const t0 = performance.now();
  const step = now => {
    if (!el.isConnected || el.disabled) return;
    const t = (now - t0) / 1000;
    let dx = waves.reduce((n, [f, a, ph]) => n + a * Math.sin(t * f + ph), 0);
    let dy = wavesY.reduce((n, [f, a, ph]) => n + a * Math.sin(t * f + ph), 0) - Math.min(20, t * 4); // and rises a little
    const box = el.getBoundingClientRect(), x0 = box.left - (el._dx || 0), y0 = box.top - (el._dy || 0);
    dx = Math.max(-x0 + 8, Math.min(innerWidth - x0 - box.width - 8, dx));
    dy = Math.max(-y0 + 60, Math.min(innerHeight - y0 - box.height - 8, dy));
    el._dx = dx; el._dy = dy;
    el.style.translate = `${dx.toFixed(1)}px ${dy.toFixed(1)}px`;
    requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}
function remove(el, cls) {
  if (!el?.isConnected) return;
  el.classList.add(cls);
  setTimeout(() => el.remove(), 600);
}
bus.on('msg:flame', m => {
  if (current) remove(current, 'gone');
  const el = document.createElement('button');
  el.className = 'ember-flame';
  el.type = 'button';
  el.style.left = `${m.x}%`;
  el.style.top = `${m.y}%`;
  el.title = 'Catch the ember flame!';
  el.setAttribute('aria-label', 'Ember flame — click to collect embers');
  el.innerHTML = '<span class="ember-flame-glow"></span>'
    + Array.from({ length: 6 }, (_, i) => `<span class="ember-spark" style="--sx:${Math.round(Math.random() * 40 - 20)}px;--sd:${(0.9 + Math.random() * 0.9).toFixed(2)}s;--sdelay:${(i * 0.25).toFixed(2)}s"></span>`).join('')
    + '<span class="ember-flame-icon">🔥</span>';
  el.style.setProperty('--ttl', `${m.ttl}ms`);
  document.body.appendChild(el);
  current = el;
  wander(el);
  const timer = setTimeout(() => { remove(el, 'gone'); if (current === el) current = null; }, m.ttl);
  el.addEventListener('click', async () => {
    if (el.disabled) return;
    el.disabled = true;
    clearTimeout(timer);
    try {
      const r = await act('flame_claim', { id: m.id });
      remove(el, 'caught');
      toast(`🔥 You caught the flame: +${fmt(r.amount)} ${esc(r.name)}s!`, 'success', 5000);
    } catch (e) {
      remove(el, 'gone');
      toast(e.message || 'The flame went out', 'info');
    }
    if (current === el) current = null;
  }, { once: true });
  if (m.by) toast('🔥 An ember flame appeared somewhere on your screen — catch it!', 'info', 4000);
});
