// The timing strike of active crafting (shared/crafting.js): a marker sweeps back and forth over a bar; stop it inside
// the glowing zone (its bright core is Perfect). The server grades the moment (ms after the strike opened).
import { modal } from './ui.js';
import { strikePos } from '/shared/crafting.js';

const GRADE = { perfect: ['Perfect!', '×1.5'], good: ['Good', '×1'], poor: ['Poor', '×0.5'] };

// send(ms) → the server's result ({ grade, line, … }); resolves with it once the result has been shown
export function openStrike(strike, send) {
  return new Promise(resolve => {
    const label = { hammer: 'Hammer', fold: 'Fold' }[strike.action] || 'Strike';
    const m = modal(`<div class="strike">
        <h3>${label}</h3>
        <p class="muted small">Stop the marker inside the glowing zone — the bright core is <b>Perfect</b>. Click, tap or press Space.</p>
        <div class="strike-bar" data-strike-bar>
          <span class="strike-zone" style="left:${(strike.center - strike.width / 2) * 100}%;width:${strike.width * 100}%"></span>
          <span class="strike-core" style="left:${(strike.center - strike.perfect / 2) * 100}%;width:${strike.perfect * 100}%"></span>
          <span class="strike-marker" data-strike-marker></span>
        </div>
        <div class="strike-result" data-strike-result aria-live="polite"></div>
        <button class="btn primary strike-btn" data-strike-go>Strike!</button>
      </div>`, { onClose: () => { if (!done) stop(); } });
    const marker = m.el.querySelector('[data-strike-marker]');
    const out = m.el.querySelector('[data-strike-result]');
    const t0 = performance.now();
    let done = false, raf = 0;
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const frame = () => { marker.style.left = `${strikePos(strike, performance.now() - t0) * 100}%`; if (!done) raf = requestAnimationFrame(frame); };
    if (!reduce) frame(); else { const tick = () => { if (!done) { marker.style.left = `${strikePos(strike, performance.now() - t0) * 100}%`; setTimeout(tick, 60); } }; tick(); }
    async function stop() {
      if (done) return;
      done = true;
      cancelAnimationFrame(raf);
      document.removeEventListener('keydown', onKey, true);
      const ms = performance.now() - t0;
      marker.style.left = `${strikePos(strike, ms) * 100}%`;
      let r = null;
      try { r = await send(ms); } catch (e) { out.textContent = e.message || 'Something went wrong'; }
      if (r) {
        const [word, mult] = GRADE[r.grade] || ['', ''];
        out.className = `strike-result g-${r.grade}`;
        out.innerHTML = `<b>${word}</b> ${mult}<div class="small muted">${r.line || ''}</div>`;
        m.el.querySelector('[data-strike-bar]').classList.add(`hit-${r.grade}`);
      }
      m.el.querySelector('[data-strike-go]').disabled = true;
      setTimeout(() => { m.close(); resolve(r); }, r ? 1100 : 1800);
    }
    const onKey = e => { if (e.code === 'Space' || e.key === 'Enter') { e.preventDefault(); stop(); } };
    document.addEventListener('keydown', onKey, true);
    m.el.querySelector('[data-strike-go]').addEventListener('click', stop);
    m.el.querySelector('[data-strike-bar]').addEventListener('pointerdown', stop);
  });
}
