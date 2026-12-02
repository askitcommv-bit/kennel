'use strict';

// ---- support Kennel ---------------------------------------------------------------
// The support window: the support link plus the supporters' shout-outs. It opens by
// itself once, on first launch (as in the AskIT Android apps), and from the heart button
// any time after. Uses app.js's helpers. Everything here fails quietly: Kennel works the
// same offline or if askit.fun can't be reached.

const SUPPORT = { url: 'https://askit.fun/kennel/support/', wall: null, live: false };

const HEART = '<svg viewBox="0 0 24 24"><path d="M12 20.4 4.6 13.2a4.7 4.7 0 0 1 6.6-6.7l.8.8.8-.8a4.7 4.7 0 0 1 6.6 6.7z"/></svg>';

function openSupportPage() { call('open_url', { url: SUPPORT.url }).catch(() => {}); }
function supportHost() { return SUPPORT.url.replace(/^https?:\/\//, '').replace(/\/$/, ''); }

async function initSupport() {
  const info = await invoke('support_info').catch(() => null);
  if (!info) return;
  SUPPORT.url = info.url;
  SUPPORT.wall = info.wall;
  // However the first-launch window is closed, it doesn't open by itself again.
  if (info.showPrompt) whenNoDialog(() => openSupportPanel({ welcome: true }));
}

// ---- the heart button's panel ------------------------------------------------------

function money(amount, currency) {
  if (amount == null || !currency) return '';
  try { return new Intl.NumberFormat(undefined, { style: 'currency', currency, maximumFractionDigits: amount % 1 ? 2 : 0 }).format(amount); }
  catch { return ''; }
}

function shoutoutRow(s) {
  const paid = money(s.amount, s.currency);
  const badge = s.frequencyLabel || (s.frequency === 'recurring' ? 'Monthly Backer' : 'Supporter');
  return `<li class="shoutout">
    <div class="so-head">
      <b>${esc(s.name)}</b>
      <span class="so-badge ${s.frequency === 'recurring' ? 'monthly' : ''}">${esc(badge)}</span>
      <span class="so-meta">${esc([paid, s.date].filter(Boolean).join(' · '))}</span>
    </div>
    ${s.message ? `<p>“${esc(s.message)}”</p>` : ''}
  </li>`;
}

function renderWall(el, loading) {
  const w = SUPPORT.wall;
  const list = w?.shoutouts || [];
  const count = $('#soCount');
  if (count) count.textContent = list.length ? String(w.total || list.length) : '';
  if (!list.length) {
    el.innerHTML = loading
      ? '<p class="so-empty">Loading shout-outs…</p>'
      : '<p class="so-empty">No shout-outs yet. Be among the first to support Kennel.</p>';
    return;
  }
  const stale = !SUPPORT.live && w.fetchedAt ? `<p class="so-stale">Saved ${esc(ago(w.fetchedAt))}; askit.fun can’t be reached right now.</p>` : '';
  el.innerHTML = `<ul class="so-list">${list.map(shoutoutRow).join('')}</ul>${loading ? '' : stale}`;
}

/** `welcome`: the one-time window after install, worded as a hello rather than an ask. */
function openSupportPanel({ welcome = false } = {}) {
  closeCtx();
  hideTip();
  if ($('.support-dlg')) return;
  if (welcome) invoke('dismiss_support_prompt').catch(() => {});
  const prevFocus = document.activeElement;
  const wrap = document.createElement('div');
  wrap.className = 'backdrop';
  wrap.innerHTML = `<div class="dialog support-dlg" role="dialog" aria-modal="true" aria-labelledby="supTitle">
    <h2 id="supTitle"><span class="heart" aria-hidden="true">${HEART}</span>${welcome ? 'Welcome to Kennel' : 'Support Kennel'}</h2>
    <p>Kennel is free, with no ads and no tracking. Support from the people who use it keeps it that way and pays for the time that goes into it.</p>
    ${welcome ? '<p class="quiet">Kennel only asks this once. The heart next to its name brings this back any time.</p>' : ''}
    <div class="sup-cta">
      <button class="btn primary" data-sup="support">Support Kennel</button>
      <button class="link" data-sup="support">${esc(supportHost())}</button>
    </div>
    <section class="set-sec">
      <h3>Supporters’ shout-outs <span id="soCount" class="so-count"></span></h3>
      <div id="soWall" class="so-wall" aria-live="polite"></div>
    </section>
    <div class="row-btns">
      <span class="sup-build">${esc(buildLabel())} — by <button class="link" data-sup="askit">askit.fun</button></span>
      <button class="btn" data-sup="close">${welcome ? 'Not now' : 'Close'}</button>
    </div>
  </div>`;
  document.body.appendChild(wrap);
  const wall = $('#soWall', wrap);
  renderWall(wall, true);
  invoke('refresh_supporters')
    .then((w) => { SUPPORT.wall = w; SUPPORT.live = true; })
    .catch(() => { SUPPORT.live = false; })
    .finally(() => { if (wall.isConnected) renderWall(wall, false); });

  const close = () => {
    wrap.remove();
    document.removeEventListener('keydown', onKey, true);
    prevFocus?.focus?.({ preventScroll: true });
  };
  const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } };
  document.addEventListener('keydown', onKey, true);
  wrap.addEventListener('mousedown', (e) => { if (e.target === wrap) close(); });
  wrap.addEventListener('click', (e) => {
    const b = e.target.closest('[data-sup]');
    if (!b) return;
    e.stopPropagation();
    if (b.dataset.sup === 'support') openSupportPage();
    else if (b.dataset.sup === 'askit') openAskit();
    else close();
  });
  $('[data-sup="support"]', wrap).focus();
}

$('#supportBtn').innerHTML = HEART;
$('#supportBtn').addEventListener('click', () => openSupportPanel());
initSupport();
