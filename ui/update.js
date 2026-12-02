'use strict';

// ---- updates ------------------------------------------------------------------------
// Kennel looks for a new release on GitHub (shortly after it starts, then daily; Settings can
// switch that off) and asks before installing anything. "Update now" downloads it, swaps
// Kennel's files in place and restarts Kennel; services keep running. "Later" doesn't ask
// again about that version until Kennel restarts; the status bar's "Update vX.Y.Z" stays.
// The status bar's "Updates" opens the same window any time, to check by hand.

const UPD = { release: null, dismissed: '', current: '', checkedAt: 0, releasesUrl: 'https://github.com/askitcommv-bit/kennel/releases' };

/** Release notes are Markdown; this shows headings, lists, bold and code, and drops links to their text. */
function notesHtml(md) {
  const inline = (t) => esc(t)
    .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  const out = [];
  let list = false;
  for (const raw of String(md || '').split(/\r?\n/)) {
    const line = raw.trim();
    const item = /^[-*]\s+(.*)/.exec(line);
    if (list && !item) { out.push('</ul>'); list = false; }
    if (!line) continue;
    if (item) {
      if (!list) { out.push('<ul>'); list = true; }
      out.push(`<li>${inline(item[1])}</li>`);
    } else if (/^#{1,6}\s/.test(line)) out.push(`<h4>${inline(line.replace(/^#+\s*/, ''))}</h4>`);
    else out.push(`<p>${inline(line)}</p>`);
  }
  if (list) out.push('</ul>');
  return out.join('') || '<p>No release notes.</p>';
}

function mb(bytes) { return `${(bytes / 1048576).toFixed(1)} MB`; }

/** The status bar link: "Updates", or "Update vX.Y.Z" when there's one to install. */
function showUpdateLink() {
  const link = $('#sbUpdates');
  const rel = UPD.release;
  link.textContent = rel ? `Update v${rel.version}` : 'Updates';
  link.classList.toggle('has-update', !!rel);
  link.dataset.tip = rel
    ? `Kennel ${rel.version} is available|You have ${UPD.current}. Click to see what’s new and update.`
    : 'Updates|Check Kennel’s GitHub releases for a new version.';
}

/** A release was found: remember it, update the status bar, and ask (once per version per run). */
function offerUpdate(release, ask = true) {
  if (!release) return;
  UPD.release = release;
  showUpdateLink();
  if (ask && UPD.dismissed !== release.version) whenNoDialog(() => openUpdater());
}

/** The line that says where things stand when there's nothing to install. */
function updateLine() {
  if (UPD.checkedAt) return `You have the latest version, Kennel ${UPD.current}. Checked ${ago(UPD.checkedAt)}.`;
  return `You have Kennel ${UPD.current}.`;
}

/** The updater window: what's new and "Update now" when there's a release; otherwise
 *  where things stand and "Check now" (`checkNow` starts one straight away). */
function openUpdater({ checkNow = false } = {}) {
  closeCtx();
  hideTip();
  if ($('.update-dlg')) return;
  const prevFocus = document.activeElement;
  const wrap = document.createElement('div');
  wrap.className = 'backdrop';
  document.body.appendChild(wrap);
  let busy = false;

  const render = () => {
    const rel = UPD.release;
    wrap.innerHTML = rel
      ? `<div class="dialog update-dlg" role="dialog" aria-modal="true" aria-labelledby="updTitle">
        <h2 id="updTitle">Kennel ${esc(rel.version)} is available</h2>
        <p>You have ${esc(UPD.current)}. Updating downloads ${rel.size ? esc(mb(rel.size)) : 'it'} from GitHub, replaces Kennel’s files and restarts Kennel. Your services keep running.</p>
        <section class="set-sec">
          <h3>What’s new</h3>
          <div class="upd-notes">${notesHtml(rel.notes)}</div>
        </section>
        <div class="upd-progress" hidden>
          <div class="upd-bar" role="progressbar" aria-label="Update progress" aria-valuemin="0" aria-valuemax="100"><i></i></div>
          <span class="upd-phase" aria-live="polite"></span>
        </div>
        <p class="err" hidden></p>
        <div class="row-btns">
          <button class="btn quiet upd-gh" data-upd="github">View on GitHub</button>
          <button class="btn" data-upd="close">Later</button>
          <button class="btn primary" data-upd="install">Update now</button>
        </div>
      </div>`
      : `<div class="dialog update-dlg" role="dialog" aria-modal="true" aria-labelledby="updTitle">
        <h2 id="updTitle">Updates</h2>
        <p class="upd-line" aria-live="polite">${esc(updateLine())}</p>
        <p class="quiet">Kennel looks for new versions on GitHub once a day and asks before installing anything. Settings can switch that off.</p>
        <div class="row-btns">
          <button class="btn quiet upd-gh" data-upd="github">View on GitHub</button>
          <button class="btn" data-upd="close">Close</button>
          <button class="btn primary" data-upd="check">Check now</button>
        </div>
      </div>`;
    $(rel ? '[data-upd="install"]' : '[data-upd="check"]', wrap).focus();
  };

  const check = async () => {
    const btn = $('[data-upd="check"]', wrap);
    const line = $('.upd-line', wrap);
    btn.disabled = true;
    line.textContent = 'Checking GitHub…';
    try {
      const release = await invoke('check_update');
      UPD.checkedAt = Date.now();
      if (release) { offerUpdate(release, false); render(); return; }
      line.textContent = updateLine();
    } catch (e) {
      line.textContent = `Couldn’t check: ${e}`;
    }
    btn.disabled = false;
  };

  const onProgress = (p) => {
    const [prog, bar, phase] = ['.upd-progress', '.upd-bar', '.upd-phase'].map((s) => $(s, wrap));
    prog.hidden = false;
    if (p.phase === 'download') {
      const pct = p.total ? Math.min(100, Math.round((100 * p.done) / p.total)) : 0;
      bar.classList.toggle('indeterminate', !p.total);
      bar.firstElementChild.style.width = `${pct}%`;
      bar.setAttribute('aria-valuenow', String(pct));
      phase.textContent = p.total ? `Downloading… ${mb(p.done)} of ${mb(p.total)}` : `Downloading… ${mb(p.done)}`;
    } else {
      bar.classList.add('indeterminate');
      phase.textContent = p.phase === 'install' ? 'Checking the download and installing…' : 'Restarting Kennel…';
    }
  };

  const install = async () => {
    const err = $('.err', wrap);
    busy = true;
    err.hidden = true;
    $$('.row-btns .btn', wrap).forEach((b) => { b.disabled = b.dataset.upd !== 'github'; });
    onProgress({ phase: 'download', done: 0, total: UPD.release.size });
    const unlisten = await listen('update-progress', onProgress);
    try {
      // On success Kennel quits and the new version starts, so this only returns on failure.
      await invoke('install_update');
    } catch (e) {
      busy = false;
      $('.upd-progress', wrap).hidden = true;
      err.textContent = String(e);
      err.hidden = false;
      $('[data-upd="install"]', wrap).textContent = 'Try again';
      $$('.row-btns .btn', wrap).forEach((b) => { b.disabled = false; });
    } finally {
      unlisten();
    }
  };

  const close = () => {
    if (busy) return;
    if (UPD.release) UPD.dismissed = UPD.release.version;
    wrap.remove();
    document.removeEventListener('keydown', onKey, true);
    prevFocus?.focus?.({ preventScroll: true });
  };
  const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } };
  document.addEventListener('keydown', onKey, true);
  wrap.addEventListener('mousedown', (e) => { if (e.target === wrap) close(); });
  wrap.addEventListener('click', (e) => {
    const b = e.target.closest('[data-upd]');
    if (!b) return;
    e.stopPropagation();
    const what = b.dataset.upd;
    if (what === 'github') call('open_url', { url: UPD.release?.url || UPD.releasesUrl }).catch(() => {});
    else if (what === 'install') install();
    else if (what === 'check') check();
    else close();
  });
  render();
  if (checkNow && !UPD.release) check();
  // The daily check may have run since this page last heard; say when.
  else invoke('update_status').then((s) => {
    UPD.checkedAt = s.checkedAt;
    const line = $('.upd-line', wrap);
    if (line && !$('[data-upd="check"]', wrap)?.disabled) line.textContent = updateLine();
  }).catch(() => {});
}

(async function initUpdates() {
  $('#sbUpdates').addEventListener('click', () => openUpdater());
  listen('update-available', (release) => offerUpdate(release));
  const status = await invoke('update_status').catch(() => null);
  if (!status) return;
  UPD.current = status.current;
  UPD.checkedAt = status.checkedAt;
  UPD.releasesUrl = status.releasesUrl;
  showUpdateLink();
  offerUpdate(status.available);
})();
