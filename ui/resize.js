'use strict';

// ---- resizable sidebar --------------------------------------------------------------
// Drag the sidebar's right edge (or focus it and use the arrow keys) to make room for
// long service names. Double-click the edge to go back to the default width.
// The width lives in the --side-w CSS variable; index.html applies the saved one before
// the first paint, and the CSS clamps it so the main area always keeps room.

const SIDE = { min: 200, max: 600, def: 248, key: 'kennel.sideWidth' };

function sideWidth() { return $('.side').getBoundingClientRect().width; }

// Matches the CSS clamp: at most 45% of the window, so the main area keeps the rest.
function sideMax() { return Math.max(SIDE.min, Math.min(SIDE.max, Math.floor(window.innerWidth * 0.45))); }

function setSideWidth(px, save) {
  const w = Math.round(Math.min(sideMax(), Math.max(SIDE.min, px)));
  document.documentElement.style.setProperty('--side-w', `${w}px`);
  if (save) {
    try {
      if (w === SIDE.def) localStorage.removeItem(SIDE.key);
      else localStorage.setItem(SIDE.key, String(w));
    } catch { /* storage off */ }
  }
  $('#sideResize').setAttribute('aria-valuenow', String(w));
}

(function initSideResize() {
  const handle = $('#sideResize');
  handle.setAttribute('aria-valuemin', String(SIDE.min));
  handle.setAttribute('aria-valuemax', String(sideMax()));
  handle.setAttribute('aria-valuenow', String(Math.round(sideWidth())));

  let startX = 0, startW = 0, frame = 0, pending = 0;
  const move = (e) => {
    pending = startW + e.clientX - startX;
    // One layout per frame, however fast the pointer events come.
    if (!frame) frame = requestAnimationFrame(() => { frame = 0; setSideWidth(pending, false); });
  };
  const end = (e) => {
    handle.releasePointerCapture?.(e.pointerId);
    handle.removeEventListener('pointermove', move);
    document.body.classList.remove('resizing');
    cancelAnimationFrame(frame);
    frame = 0;
    setSideWidth(pending || startW, true);
    pending = 0;
  };
  handle.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    hideTip();
    startX = e.clientX;
    startW = sideWidth();
    handle.setPointerCapture(e.pointerId);
    document.body.classList.add('resizing');
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', end, { once: true });
    handle.addEventListener('pointercancel', end, { once: true });
  });
  handle.addEventListener('dblclick', () => setSideWidth(SIDE.def, true));
  handle.addEventListener('keydown', (e) => {
    const step = e.shiftKey ? 64 : 16;
    const to = { ArrowLeft: sideWidth() - step, ArrowRight: sideWidth() + step, Home: SIDE.min, End: sideMax() }[e.key];
    if (to == null) return;
    e.preventDefault();
    setSideWidth(to, true);
  });
})();
