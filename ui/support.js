'use strict';

// ---- support Kennel ---------------------------------------------------------------
// A one-time welcome card, and the heart button's panel: the support link plus the
// supporters' shout-outs. Uses app.js's helpers. Everything here fails quietly:
// Kennel works the same offline or if askit.fun can't be reached.

const SUPPORT = { url: 'https://askit.fun/kennel/support/', wall: null, live: false };

const HEART = '<svg viewBox="0 0 24 24"><path d="M12 20.4 4.6 13.2a4.7 4.7 0 0 1 6.6-6.7l.8.8.8-.8a4.7 4.7 0 0 1 6.6 6.7z"/></svg>';

function openSupportPage() { call('open_url', { url: SUPPORT.url }).catch(() => {}); }
function supportHost() { return SUPPORT.url.replace(/^https?:\/\//, '').replace(/\/$/, ''); }

async function initSupport() {
  const info = await invoke('support_info').catch(() => null);
  if (!info) return;
  SUPPORT.url = info.url;
  SUPPORT.wall = info.wall;
  if (info.showPrompt) showWelcomeCard();
}

// ---- first launch: a card at the bottom of the sidebar, shown once ------------------

function showWelcomeCard() {
  if ($('#supportCard')) return;
  const card = document.createElement('section');
  card.id = 'supportCard';
  card.className = 'support-card';
  card.setAttribute('aria-labelledby', 'supportCardTitle');
  card.innerHTML = `
    <button class="icon-btn mini-x" data-sup="close" aria-label="Close" data-tip="Close">
      <svg class="ico-line" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg>
    </button>
    <h3 id="supportCardTitle"><span class="heart" aria-hidden="true">${HEART}</span>Kennel is free</h3>
    <p>No ads, no tracking, nothing to pay. If it saves you time, you can support its development.</p>
    <p class="quiet">Kennel only asks this once. The heart at the top shows supporters’ shout-outs any time.</p>
    <div class="row-btns">
      <button class="btn primary" data-sup="support">Support Kennel</button>
      <button class="btn quiet" data-sup="close">Not now</button>
    </div>`;
  $('#sys').before(card);
  // However it's closed, it never comes back.
  const dismiss = () => {
    hideTip();
    card.remove();
    invoke('dismiss_support_prompt').catch(() => {});
  };
  card.addEventListener('click', (e) => {
    const b = e.target.closest('[data-sup]');
    if (!b) return;
    if (b.dataset.sup === 'support') openSupportPage();
    dismiss();
  });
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

function openSupportPanel() {
  closeCtx();
  hideTip();
  if ($('.support-dlg')) return;
  const prevFocus = document.activeElement;
  const wrap = document.createElement('div');
  wrap.className = 'backdrop';
  wrap.innerHTML = `<div class="dialog support-dlg" role="dialog" aria-modal="true" aria-labelledby="supTitle">
    <h2 id="supTitle"><span class="heart" aria-hidden="true">${HEART}</span>Support Kennel</h2>
    <p>Kennel is free, with no ads and no tracking. Support from the people who use it keeps it that way and pays for the time that goes into it.</p>
    <div class="sup-cta">
      <button class="btn primary" data-sup="support">Support Kennel</button>
      <button class="link" data-sup="support">${esc(supportHost())}</button>
    </div>
    <section class="set-sec">
      <h3>Supporters’ shout-outs <span id="soCount" class="so-count"></span></h3>
      <div id="soWall" class="so-wall" aria-live="polite"></div>
    </section>
    <div class="row-btns"><button class="btn" data-sup="close">Close</button></div>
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
    else close();
  });
  $('[data-sup="support"]', wrap).focus();
}

$('#supportBtn').innerHTML = HEART;
$('#supportBtn').addEventListener('click', () => {
  // Opening the panel is the same as answering the welcome card.
  if ($('#supportCard')) { $('#supportCard').remove(); invoke('dismiss_support_prompt').catch(() => {}); }
  openSupportPanel();
});
initSupport();
