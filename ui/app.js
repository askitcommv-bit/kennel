'use strict';

const T = window.__TAURI__;
const invoke = (cmd, args) => T.core.invoke(cmd, args);
const listen = (ev, fn) => T.event.listen(ev, (e) => fn(e.payload));
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];

const MAX_LINES = 4000;
const MAX_DOM = 2500;
const UP = ['running', 'idle', 'external'];
const ACTIVE = ['running', 'idle', 'starting', 'waiting', 'backoff', 'unhealthy', 'stopping'];
const ATTENTION = ['failed', 'crashed', 'unhealthy', 'backoff'];
const PROBLEM = /\b(error|exception|traceback|fatal|failed|panic)\b/i;

const S = {
  groups: [],
  profiles: [],
  services: new Map(),
  logs: new Map(),
  all: [],
  backlog: new Set(),
  events: [],
  unseen: 0,
  configPath: '',
  view: { page: 'overview' },   // Kennel always opens on the Overview
  folded: new Set((() => { try { return JSON.parse(localStorage.getItem('kennel.folded')) || []; } catch { return []; } })()),
  sort: (() => { try { return JSON.parse(localStorage.getItem('kennel.sort')) || {}; } catch { return {}; } })(),
  logView: null,          // { source: id | '*', el }
  stick: true,
  nodes: new Map(),
  opts: { time: pref('time', true), wrap: pref('wrap', false), problems: false, filter: '' },
  dirty: false,
  version: '',            // from Cargo.toml, via the build_info command
  build: null,            // { version, build, commit, title }
};

const ICON = {
  play: '<svg viewBox="0 0 24 24"><path d="M8 5.5v13l10.5-6.5z" fill="currentColor"/></svg>',
  stop: '<svg viewBox="0 0 24 24"><rect x="7" y="7" width="10" height="10" rx="1.5" fill="currentColor"/></svg>',
  restart: '<svg class="ico-line" viewBox="0 0 24 24"><path d="M20 12a8 8 0 1 1-2.6-5.9"/><path d="M20 4v5h-5"/></svg>',
  search: '<svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.2-4.2"/></svg>',
  ext: '<svg viewBox="0 0 24 24"><path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/></svg>',
};

// ---- small helpers ---------------------------------------------------------

function pref(k, d) { try { const v = localStorage.getItem('kennel.' + k); return v == null ? d : v === '1'; } catch { return d; } }
function setPref(k, v) { try { localStorage.setItem('kennel.' + k, v ? '1' : '0'); } catch { /* storage off */ } }

function esc(s) { return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function dur(ms) {
  if (ms == null || ms < 0) return '–';
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`;
  return `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h`;
}
function ago(t) { return t ? `${dur(Date.now() - t)} ago` : ''; }
function clock(t) { return new Date(t).toLocaleTimeString([], { hour12: false }); }
function svc(id) { return S.services.get(id); }
function name(id) { return svc(id)?.cfg.name || 'Kennel'; }
function plural(n, one, many = one + 's') { return `${n} ${n === 1 ? one : many}`; }
function secs(v) {
  v = +v;
  if (v < 60) return `${+v.toFixed(1)}s`;
  if (v % 3600 === 0) return plural(v / 3600, 'hour');
  if (v % 60 === 0) return `${v / 60} min`;
  return dur(v * 1000);
}
function until(t) { const ms = t - Date.now(); return ms > 500 ? dur(ms) : 'a moment'; }

async function call(cmd, args) {
  try { return await invoke(cmd, args); }
  catch (e) { toast('Something went wrong', String(e)); throw e; }
}
const act = (id, action) => call('service_action', { id, action }).catch(() => {});

function ansi(text) {
  let out = '', open = 0, last = 0, m;
  const re = /\x1b\[([0-9;]*)m/g;
  while ((m = re.exec(text))) {
    out += esc(text.slice(last, m.index));
    last = re.lastIndex;
    const codes = m[1].split(';').filter(Boolean).map(Number);
    if (!codes.length || codes.includes(0) || codes.includes(39)) { out += '</span>'.repeat(open); open = 0; }
    const cls = codes.filter((c) => c === 1 || c === 2 || (c >= 30 && c <= 37) || (c >= 90 && c <= 97)).map((c) => 'a' + c);
    if (cls.length) { out += `<span class="${cls.join(' ')}">`; open++; }
  }
  return out + esc(text.slice(last)) + '</span>'.repeat(open);
}

// ---- wording -------------------------------------------------------------
// One place that turns runtime state into calm, plain language.

function aside(s) {
  const { rt, cfg } = s;
  switch (rt.state) {
    case 'running': return cfg.watchdog.mode === 'loop' ? ['loop', ''] : [dur(Date.now() - rt.startedAt), ''];
    case 'idle': return ['loop', ''];
    case 'starting': return ['starting', ''];
    case 'waiting': return ['waiting', ''];
    case 'stopping': return ['stopping', ''];
    case 'backoff': return [rt.nextStartAt - Date.now() > 500 ? `retry ${dur(rt.nextStartAt - Date.now())}` : 'retrying', 'warn'];
    case 'unhealthy': return ['unhealthy', 'warn'];
    case 'failed': return ['failed', 'bad'];
    case 'crashed': return ['crashed', 'bad'];
    case 'external': return ['outside', ''];
    case 'exited': return ['exited', ''];
    default: return ['', ''];
  }
}

function sentence(s) {
  const { rt, cfg } = s;
  const now = Date.now();
  const h = rt.health;
  switch (rt.state) {
    case 'running': {
      if (cfg.watchdog.mode === 'loop') return [`Run ${rt.runs + 1} in progress. ${plural(rt.runs, 'run')} completed so far.`, ''];
      // Loop runs pick up saved changes on their next run by themselves; servers need a restart.
      if (rt.stale) return ['Still running the previous command or folder. Restart to apply your saved changes.', 'warn'];
      let t = `Running for ${dur(now - rt.startedAt)}`;
      if (h && cfg.health.type !== 'none') t += h.ok ? `, healthy (${h.ms} ms)` : `, but the last health check failed (${h.error})`;
      return [t + '.', h && !h.ok ? 'warn' : ''];
    }
    case 'idle': return [`Between runs. Next run in ${until(rt.nextStartAt)}; ${plural(rt.runs, 'run')} completed.`, ''];
    case 'starting': return [`Starting for ${dur(now - rt.startedAt)}. ${rt.note || ''}`, ''];
    case 'waiting': return [`${rt.note || 'Waiting for dependencies'}.`, ''];
    case 'stopping': return [rt.note === 'Restarting' ? 'Restarting…' : 'Stopping…', ''];
    case 'backoff': return [`Crashed. The watchdog restarts it in ${until(rt.nextStartAt)}.`, 'warn'];
    case 'unhealthy': return [`${rt.note || 'Health checks are failing'}.`, 'warn'];
    case 'failed': return [`${rt.note} Fix the cause, then reset.`, 'bad'];
    case 'crashed': return [`Exited with code ${rt.lastExit?.code} ${ago(rt.lastExit?.at)}. The watchdog doesn't restart this service.`, 'bad'];
    case 'exited': return [`Finished with code ${rt.lastExit?.code} ${ago(rt.lastExit?.at)}.`, ''];
    case 'external': return [`Port ${portOf(cfg)} is in use by a process Kennel didn't start, probably an old batch window. Close it, then start the service here.`, ''];
    default: return [rt.note ? `Stopped. ${rt.note}.` : rt.lastExit ? `Stopped ${ago(rt.lastExit.at)}.` : 'Not running.', ''];
  }
}

function watchdogLabel(w) {
  return { always: 'Always restart', 'on-failure': 'Restart on failure', loop: `Loop every ${secs(w.loopDelaySec)}`, never: 'Off' }[w.mode];
}

function explainWatchdog(w) {
  const giveUp = w.maxRestarts > 0
    ? `It gives up after <b>${plural(w.maxRestarts, 'crash', 'crashes')}</b> within <b>${secs(w.windowSec)}</b> and asks you to look.`
    : 'It <b>never gives up</b>, which suits tunnels and anything that must stay up.';
  const backoff = w.backoffMultiplier > 1
    ? `waits <b>${secs(w.restartDelaySec)}</b>, multiplying the wait by ${w.backoffMultiplier} after each crash up to <b>${secs(w.maxDelaySec)}</b>`
    : `waits <b>${secs(w.restartDelaySec)}</b>`;
  switch (w.mode) {
    case 'always': return `Whenever the process stops, Kennel ${backoff}, then starts it again. ${giveUp}`;
    case 'on-failure': return `If the process crashes (non-zero exit code), Kennel ${backoff}, then starts it again. A clean exit is left alone. ${giveUp}`;
    case 'loop': return `The command does one unit of work and exits. Kennel starts it again <b>${secs(w.loopDelaySec)}</b> after each run, like the old <code>for /l</code> loop. Failed runs count as crashes. ${giveUp}`;
    default: return 'Kennel runs the command once and reports how it ended. Nothing is restarted.';
  }
}

// ---- sidebar ---------------------------------------------------------------

/** Declared groups plus any group a service names; `includeEmpty` also keeps declared groups with no services. */
function groupsInUse(includeEmpty = false) {
  const list = [...S.groups];
  const known = new Set(list.map((g) => g.id));
  for (const s of S.services.values()) {
    if (!known.has(s.cfg.group)) { list.push({ id: s.cfg.group, name: s.cfg.group || 'Other' }); known.add(s.cfg.group); }
  }
  return includeEmpty ? list : list.filter((g) => [...S.services.values()].some((s) => s.cfg.group === g.id));
}

function buildSide() {
  $('#stacks').innerHTML = S.profiles.map((p) => `
    <div class="row" data-pid="${esc(p.id)}" data-tip="@stack">
      <span class="name">${esc(p.name)}</span>
      <span class="tools">
        <button class="icon-btn" data-pact="start" aria-label="Start ${esc(p.name)}" data-tip="Start ${esc(p.name)}|Starts every service in this stack, dependencies first">${ICON.play}</button>
        <button class="icon-btn" data-pact="stop" aria-label="Stop ${esc(p.name)}" data-tip="Stop ${esc(p.name)}|Stops every service in this stack">${ICON.stop}</button>
      </span>
      <span class="aside"></span>
      <span class="stack-bar"><i></i></span>
    </div>`).join('');

  $('#groups').innerHTML = groupsInUse(true).map((g) => `
    <section class="side-section" data-group="${esc(g.id)}" data-fold="g:${esc(g.id)}">
      <h3 class="side-h sub" data-group="${esc(g.id)}" tabindex="0" data-tip="${esc(g.name)}|Click to fold. Right-click to rename, add or delete groups. Drag services here to move them."><span class="side-title">${esc(g.name)}</span><span class="side-count"></span></h3>
      ${groupIsEmpty(g.id) ? '<div class="group-empty">Empty. Drag a service here.</div>' : ''}
      ${[...S.services.values()].filter((s) => s.cfg.group === g.id).map((s) => `
        <div class="row" data-id="${esc(s.cfg.id)}" role="button" tabindex="0" data-tip="@svc" draggable="true">
          <span class="dot"></span>
          <span class="name">${esc(s.cfg.name)}</span>
          <span class="tools">
            <button class="icon-btn" data-act="toggle"></button>
            <button class="icon-btn" data-act="restart" aria-label="Restart" data-tip="Restart|Stops the process tree and starts it again">${ICON.restart}</button>
          </span>
          <span class="aside"></span>
        </div>`).join('')}
    </section>`).join('');
  for (const sec of $$('[data-fold]')) applyFold(sec);
  updateSide();
}

/** Folded sidebar sections show only their heading, with how many of their services are up. */
function applyFold(sec) {
  const folded = S.folded.has(sec.dataset.fold);
  sec.classList.toggle('folded', folded);
  sec.querySelector('.side-h').setAttribute('aria-expanded', String(!folded));
}

function toggleFold(sec) {
  const k = sec.dataset.fold;
  if (!S.folded.delete(k)) S.folded.add(k);
  try { localStorage.setItem('kennel.folded', JSON.stringify([...S.folded])); } catch { /* storage off */ }
  applyFold(sec);
}

function updateSide() {
  for (const row of $$('#groups .row')) {
    const s = svc(row.dataset.id);
    if (!s) continue;
    row.querySelector('.dot').dataset.s = s.rt.state;
    const [text, cls] = aside(s);
    const a = row.querySelector('.aside');
    a.textContent = text;
    a.className = 'aside ' + cls;
    const t = row.querySelector('[data-act="toggle"]');
    const on = String(ACTIVE.includes(s.rt.state));
    if (t.dataset.on !== on) {
      t.dataset.on = on;
      t.innerHTML = on === 'true' ? ICON.stop : ICON.play;
      t.setAttribute('aria-label', on === 'true' ? 'Stop' : 'Start');
      t.dataset.tip = on === 'true'
        ? 'Stop|Ends the process and everything it started'
        : 'Start|Starts its dependencies first, then this service';
    }
    row.classList.toggle('sel', S.view.page === 'service' && S.view.id === s.cfg.id);
  }
  for (const row of $$('#stacks .row')) {
    const p = S.profiles.find((x) => x.id === row.dataset.pid);
    if (!p) continue;
    const up = p.services.filter((id) => UP.includes(svc(id)?.rt.state)).length;
    row.querySelector('.aside').textContent = `${up}/${p.services.length}`;
    row.querySelector('.stack-bar i').style.width = `${(100 * up) / Math.max(1, p.services.length)}%`;
  }
  const list = [...S.services.values()];
  const up = list.filter((s) => UP.includes(s.rt.state)).length;
  $('#navSummary').textContent = `${up}/${list.length}`;
  // Counts for folded headings: services up per group, stacks fully up.
  const count = (sec, n, of) => { sec.querySelector(':scope > .side-h .side-count').textContent = of ? `${n}/${of}` : ''; };
  count($('[data-fold="services"]'), up, list.length);
  count($('[data-fold="stacks"]'), S.profiles.filter((p) => p.services.every((id) => UP.includes(svc(id)?.rt.state))).length, S.profiles.length);
  for (const sec of $$('#groups [data-fold]')) {
    const inGroup = list.filter((s) => s.cfg.group === sec.dataset.group);
    count(sec, inGroup.filter((s) => UP.includes(s.rt.state)).length, inGroup.length);
  }
  $$('.nav-item').forEach((b) => b.classList.toggle('sel', b.dataset.page === S.view.page));
  const unseen = $('#navUnseen');
  unseen.hidden = !S.unseen;
  unseen.textContent = S.unseen;
  updateStatusBar(list, up);
}

// ---- status bar ----------------------------------------------------------------
// Left: how many services are up and how many need you. Then the watchdog's latest event,
// which opens Activity. Right: shortcuts, Updates (update.js) and "by askit.fun".

let statusHtml = ['', ''];
function updateStatusBar(list, up) {
  const attention = list.filter((s) => ATTENTION.includes(s.rt.state)).length;
  const summary = `<b>${up}</b> of ${plural(list.length, 'service')} up${attention ? ` · <span class="warn">${attention} need${attention === 1 ? 's' : ''} attention</span>` : ''}`;
  const ev = S.events[S.events.length - 1];
  const event = ev
    ? `<span class="ts">${clock(ev.t)}</span> <span class="${ev.level}">${esc(ev.id ? `${name(ev.id)}: ` : '')}${esc(ev.msg)}</span>`
    : 'No watchdog activity yet.';
  // Called every second: only touch the DOM when something changed.
  if (summary !== statusHtml[0]) $('#sbSummary').innerHTML = statusHtml[0] = summary;
  if (event !== statusHtml[1]) $('#sbEvent').innerHTML = statusHtml[1] = event;
}
$('#sbEvent').addEventListener('click', () => go('activity'));

function renderSys(sys) {
  if (!sys) return;
  const meter = (label, value, pct, hot, tip) =>
    `<div class="meter${hot ? ' hot' : ''}" data-tip="${esc(tip)}"><div class="lbl">${label}<b>${value}</b></div><div class="bar"><i style="width:${Math.max(0, Math.min(100, pct))}%"></i></div></div>`;
  const gb = (b) => (b / 2 ** 30).toFixed(1);
  const m = [];
  m.push(meter('CPU', sys.cpu == null ? '–' : sys.cpu + '%', sys.cpu || 0, sys.cpu > 90,
    `Processor|${sys.cpu ?? '–'}% busy across all cores`));
  m.push(meter('RAM', `${(sys.memUsed / 2 ** 30).toFixed(0)}/${(sys.memTotal / 2 ** 30).toFixed(0)} GB`, (100 * sys.memUsed) / (sys.memTotal || 1), sys.memUsed / sys.memTotal > 0.9,
    `Memory|${gb(sys.memUsed)} GB of ${gb(sys.memTotal)} GB in use`));
  const g = sys.gpus?.[0];
  if (g) {
    m.push(meter('GPU', `${g.util}% · ${g.temp}°`, g.util, g.temp > 82,
      `${g.name}|${g.util}% load, ${g.temp}°C. Turns amber above 82°C.`));
    m.push(meter('VRAM', `${(g.memUsed / 1024).toFixed(1)}/${Math.round(g.memTotal / 1024)} GB`, (100 * g.memUsed) / g.memTotal, g.memUsed / g.memTotal > 0.94,
      `Video memory|${(g.memUsed / 1024).toFixed(2)} GB of ${(g.memTotal / 1024).toFixed(1)} GB used by ComfyUI, llama.cpp and anything else on the GPU`));
  }
  $('#sys').innerHTML = m.join('');
  refreshTip();
}

// ---- navigation ------------------------------------------------------------

async function go(page, id, tab) {
  const leaving = S.view.page === 'new'
    ? { title: 'Discard this new service?', body: 'It hasn’t been created yet. Use Create service (or Ctrl+S) to keep it.', ok: 'Discard', danger: true }
    : { title: 'Discard unsaved changes?', body: 'Your edits to this service haven’t been saved.', ok: 'Discard', danger: true };
  if (S.dirty && !(await ask(leaving))) return;
  S.dirty = false;
  const tabs = { service: ['output', 'activity', 'settings'], activity: ['events', 'output'] }[page];
  if (tabs && !tabs.includes(tab)) tab = page === 'service' ? S.lastSvcTab || 'output' : S.lastActTab || 'events';
  if (page === 'service') S.lastSvcTab = tab;
  if (page === 'activity') { S.lastActTab = tab; S.unseen = 0; }
  S.view = { page, id, tab };
  if (page === 'service' && !svc(id)) S.view = { page: 'overview' };
  renderMain();
  updateSide();
  $('#main').focus({ preventScroll: true });
}


function renderMain() {
  S.logView = null;
  S.nodes.clear();
  const v = S.view;
  if (v.page === 'service') return renderService();
  if (v.page === 'activity') return renderActivity();
  if (v.page === 'new') return renderNew();
  return renderOverview();
}

// ---- overview -------------------------------------------------------------

function renderOverview() {
  const list = [...S.services.values()];
  const up = list.filter((s) => UP.includes(s.rt.state));
  const attention = list.filter((s) => ATTENTION.includes(s.rt.state));
  const outside = list.filter((s) => s.rt.state === 'external');
  const activeStacks = S.profiles.filter((p) => p.services.every((id) => UP.includes(svc(id)?.rt.state)));

  const hero = attention.length
    ? `${plural(attention.length, 'service needs', 'services need')} attention.`
    : up.length ? 'All quiet.' : 'Nothing is running.';
  const sub = [`${up.length} of ${list.length} services up`];
  if (activeStacks.length) sub.push(`${activeStacks.map((p) => p.name).join(', ')} fully running`);
  if (!up.length && S.profiles.length) sub.push('start a stack from the sidebar');

  const notices = attention.map((s) => {
    const [text] = sentence(s);
    const bad = ['failed', 'crashed'].includes(s.rt.state);
    const button = bad
      ? `<button class="btn" data-act="reset" data-id="${esc(s.cfg.id)}" data-tip="Reset|Clears the crash history so the watchdog will try again. Start it once you've fixed the cause.">Reset</button>`
      : `<button class="btn" data-act="restart" data-id="${esc(s.cfg.id)}" data-tip="Restart now|Skips the remaining wait">Restart now</button>`;
    return `<div class="notice ${bad ? 'bad' : ''}">
      <div class="body"><b>${esc(s.cfg.name)}</b><p data-live="sentence" data-id="${esc(s.cfg.id)}">${esc(text)}</p></div>
      <button class="btn quiet" data-open="${esc(s.cfg.id)}" data-tip="Open this service's output to see what went wrong">View output</button>${button}
    </div>`;
  });
  if (outside.length) {
    const one = outside.length === 1;
    notices.push(`<div class="notice neutral"><div class="body"><b>Running outside Kennel</b>
      <p>${outside.map((s) => esc(s.cfg.name)).join(', ')} ${one ? 'is' : 'are'} running in a window Kennel didn't open, so ${one ? 'its' : 'their'} output and watchdog aren't available here. Close ${one ? 'that window' : 'those windows'} and start ${one ? 'it' : 'them'} from Kennel.</p></div></div>`);
  }

  const groups = groupsInUse().map((g) => {
    const items = list.filter((s) => s.cfg.group === g.id);
    const upN = items.filter((s) => UP.includes(s.rt.state)).length;
    return `<section class="group">
      <h2>${esc(g.name)} <span>${upN}/${items.length}</span></h2>
      <div class="table">
        <div class="trow thead">${sortHeader('name', 'Service')}${sortHeader('port', 'Port')}${sortHeader('status', 'Status')}${sortHeader('uptime', 'Uptime')}${sortHeader('restarts', 'Restarts')}<span></span></div>
        ${sortItems(items).map(overviewRow).join('')}
      </div>
    </section>`;
  }).join('');

  $('#main').innerHTML = `<div class="page"><div class="page-inner">
    <h1 class="hero">${hero}</h1>
    <p class="status-line">${esc(sub.join(' · '))}.</p>
    ${notices.length ? `<div class="attention">${notices.join('')}</div>` : ''}
    ${groups}
  </div></div>`;
}

function overviewRow(s) {
  const { rt, cfg } = s;
  const [text, cls] = statusShort(s);
  const active = ACTIVE.includes(rt.state);
  const uptime = rt.pid && rt.startedAt ? `<span data-since="${rt.startedAt}">${dur(Date.now() - rt.startedAt)}</span>` : '–';
  return `<div class="trow" data-open="${esc(cfg.id)}" tabindex="0">
    <span class="svc"><span class="dot" data-s="${rt.state}"></span><span>${esc(cfg.name)}</span></span>
    ${portCell(cfg)}
    <span class="st ${cls}" data-live="short" data-id="${esc(cfg.id)}" data-tip="@sentence">${esc(text)}</span>
    <span class="muted">${uptime}</span>
    <span class="muted" data-tip="Restarts this session|Watchdog and manual restarts since Kennel opened">${rt.restarts || '–'}</span>
    <span class="go">
      <button class="icon-btn" data-act="${active ? 'stop' : 'start'}" data-id="${esc(cfg.id)}" aria-label="${active ? 'Stop' : 'Start'}"
        data-tip="${active ? 'Stop|Ends the process and everything it started' : 'Start|Starts its dependencies first, then this service'}">${active ? ICON.stop : ICON.play}</button>
      <button class="icon-btn" data-act="restart" data-id="${esc(cfg.id)}" aria-label="Restart" data-tip="Restart|Stops the process tree and starts it again">${ICON.restart}</button>
    </span>
  </div>`;
}

// ---- overview sorting: click a header for ascending, again for descending, a third time for config order.

const STATUS_RANK = { failed: 0, crashed: 1, unhealthy: 2, backoff: 3, starting: 4, waiting: 5, stopping: 6, running: 7, idle: 8, external: 9, exited: 10, stopped: 11 };
const SORT_KEYS = {
  name: (s) => s.cfg.name.toLowerCase(),
  port: (s) => portOf(s.cfg) ?? 1e9,
  status: (s) => STATUS_RANK[s.rt.state] ?? 99,
  uptime: (s) => (s.rt.pid && s.rt.startedAt ? Date.now() - s.rt.startedAt : -1),
  restarts: (s) => s.rt.restarts || 0,
};

function sortItems(items) {
  const { key, dir } = S.sort;
  const val = SORT_KEYS[key];
  if (!val) return items;
  return [...items].sort((a, b) => {
    const x = val(a), y = val(b);
    const c = typeof x === 'string' ? x.localeCompare(y) : x - y;
    return dir === 'desc' ? -c : c;
  });
}

function sortHeader(key, label) {
  const on = S.sort.key === key;
  const arrow = on ? (S.sort.dir === 'desc' ? '↓' : '↑') : '';
  return `<button class="th ${on ? 'sorted' : ''}" data-sort="${key}" aria-sort="${on ? (S.sort.dir === 'desc' ? 'descending' : 'ascending') : 'none'}">${label}<span class="arr">${arrow}</span></button>`;
}

/** Local port the service listens on, or for an SSH tunnel the VPS ports it forwards (-R). */
function portCell(cfg) {
  const p = portOf(cfg);
  if (p) return `<span class="muted" data-tip="Listens on localhost:${p}">${p}</span>`;
  const remote = [...cfg.command.matchAll(/-R\s+(?:[\w.\-]+:)?(\d+):([\w.\-]+):(\d+)/g)];
  if (remote.length) {
    const tip = remote.map((m) => `VPS :${m[1]} → this PC :${m[3]}`).join('\n');
    return `<span class="muted" data-tip="Forwards to the VPS|${esc(tip)}">VPS ${remote.map((m) => m[1]).join(' ')}</span>`;
  }
  return '<span class="muted">–</span>';
}

function statusShort(s) {
  const { rt, cfg } = s;
  const h = rt.health;
  switch (rt.state) {
    case 'running':
      if (cfg.watchdog.mode === 'loop') return [`Run ${rt.runs + 1}`, ''];
      if (rt.stale) return ['Restart to apply changes', 'warn'];
      if (h && cfg.health.type !== 'none') return h.ok ? [`Healthy · ${h.ms} ms`, ''] : [`Check failed · ${h.error}`, 'warn'];
      return ['Running', ''];
    case 'idle': return [`Next run in ${until(rt.nextStartAt)}`, ''];
    case 'starting': return ['Starting…', ''];
    case 'waiting': return [rt.note || 'Waiting', ''];
    case 'stopping': return [rt.note === 'Restarting' ? 'Restarting…' : 'Stopping…', ''];
    case 'backoff': return [`Restarting in ${until(rt.nextStartAt)}`, 'warn'];
    case 'unhealthy': return ['Unhealthy', 'warn'];
    case 'failed': return ['Gave up after repeated crashes', 'bad'];
    case 'crashed': return [`Crashed · code ${rt.lastExit?.code}`, 'bad'];
    case 'external': return ['Running outside Kennel', ''];
    case 'exited': return [`Exited · code ${rt.lastExit?.code}`, ''];
    default: return ['Stopped', ''];
  }
}

// ---- service page ----------------------------------------------------------

function renderService() {
  const s = svc(S.view.id);
  const tab = S.view.tab || 'output';
  const group = S.groups.find((g) => g.id === s.cfg.group)?.name || s.cfg.group;
  $('#main').innerHTML = `<div class="page fill">
    <div class="page-head">
      <div class="crumb">${esc(group)}</div>
      <div class="title-row" id="titleRow"></div>
      <p class="status-line" id="statusLine"></p>
      <div class="stats" id="stats"></div>
      <div class="cmdline" id="cmdline"></div>
    </div>
    <nav class="tabs" role="tablist">
      ${['output', 'activity', 'settings'].map((t) => `<button role="tab" data-tab="${t}" class="${t === tab ? 'sel' : ''}">${t[0].toUpperCase() + t.slice(1)}</button>`).join('')}
    </nav>
    <div class="fill-body ${tab === 'output' ? '' : 'scroll'}" id="tabBody"></div>
  </div>`;
  renderTitle();
  renderCmd();
  renderLive();
  const body = $('#tabBody');
  if (tab === 'output') mountLog(body, s.cfg.id);
  else if (tab === 'activity') renderEventsInto(body, s.cfg.id);
  else renderForm(body, s);
  loadBacklog(s.cfg.id);
}

/** The "<cwd>> <command>" line and breadcrumb; redrawn whenever the config changes. */
function renderCmd() {
  const s = svc(S.view.id);
  const el = $('#cmdline');
  if (!s || !el) return;
  const { cfg } = s;
  // With unsaved edits, show the draft and say so; otherwise what's saved (and what runs).
  const form = $('#form');
  const draft = S.dirty && form && !form.dataset.isNew;
  const cwd = draft ? form.elements.cwd.value.trim() : cfg.cwd;
  const command = draft ? form.elements.command.value.trim() : cfg.command;
  el.classList.toggle('is-draft', !!draft);
  el.innerHTML = `<span class="txt">${cwd ? esc(cwd) + '&gt; ' : '&gt; '}${esc(command)}</span>`;
  el.dataset.tip = draft
    ? 'Unsaved changes|The service keeps running with its saved settings until you save (Ctrl+S).'
    : `Command|${cfg.command}${cfg.cwd ? `\nRuns in ${cfg.cwd}` : ''}`;
  const crumb = $('.crumb');
  if (crumb) crumb.textContent = groupName(cfg.group);
}

/** Where the Open button goes: the explicit link, else localhost on the service's port. */
function openUrl(cfg) {
  return cfg.url || localUrl(portOf(cfg)) || null;
}

/** Saves straight away (not part of the Settings form), so it works on any tab. */
async function toggleAutostart(btn) {
  const s = svc(btn.dataset.autostart);
  if (!s) return;
  const on = btn.getAttribute('aria-checked') !== 'true';
  btn.setAttribute('aria-checked', String(on));
  try {
    await invoke('save_service', { cfg: { ...s.cfg, autostart: on }, create: false });
  } catch (err) {
    btn.setAttribute('aria-checked', String(!on));
    toast('Not saved', String(err));
  }
}

/** Everything the title row shows; when it changes, the row is redrawn. */
function titleKey({ rt, cfg }) {
  const resettable = ['failed', 'crashed', 'external'].includes(rt.state) || rt.recentCrashes > 0;
  return `${rt.state}|${resettable}|${cfg.name}|${openUrl(cfg)}|${!!rt.stale}|${!!cfg.autostart}`;
}

function renderTitle() {
  const s = svc(S.view.id);
  const el = $('#titleRow');
  if (!s || !el) return;
  const { rt, cfg } = s;
  const active = ACTIVE.includes(rt.state);
  const resettable = ['failed', 'crashed', 'external'].includes(rt.state) || rt.recentCrashes > 0;
  el.innerHTML = `
    <span class="dot" data-s="${rt.state}"></span>
    <h1>${esc(cfg.name)}</h1>
    <button class="switch-row autostart" role="switch" aria-checked="${!!cfg.autostart}" data-autostart="${esc(cfg.id)}"
      data-tip="Auto-start|Start this service whenever Kennel opens, after the services it depends on. Saved right away.">Auto-start</button>
    <div class="actions">
      ${openUrl(cfg) ? `<button class="btn quiet" data-url="${esc(openUrl(cfg))}" data-tip="Open ${esc(openUrl(cfg))} in your browser">${ICON.ext} Open</button>` : ''}
      ${resettable ? `<button class="btn quiet" data-act="reset" data-id="${esc(cfg.id)}" data-tip="Reset|Clears the crash history so the watchdog starts counting from zero">Reset</button>` : ''}
      <button class="btn ${rt.stale && cfg.watchdog.mode !== 'loop' ? 'primary' : ''}" data-act="restart" data-id="${esc(cfg.id)}" data-tip="${rt.stale ? 'Restart|Applies your saved changes' : 'Restart|Stops the process tree and starts it again'}">Restart</button>
      ${active
        ? `<button class="btn" data-act="stop" data-id="${esc(cfg.id)}" data-tip="Stop|Ends the process and everything it started. The watchdog won't bring it back.">Stop</button>`
        : `<button class="btn primary" data-act="start" data-id="${esc(cfg.id)}" data-tip="Start|Starts its dependencies first, then this service">Start</button>`}
    </div>`;
  el.dataset.key = titleKey(s);
}

function renderLive() {
  if (S.view.page !== 'service') return;
  const s = svc(S.view.id);
  if (!s) return;
  const { rt, cfg } = s;
  const now = Date.now();
  const [text, cls] = sentence(s);
  const line = $('#statusLine');
  if (line) { line.textContent = text; line.className = 'status-line ' + cls; }

  const loop = cfg.watchdog.mode === 'loop';
  let first;
  if (rt.pid && rt.startedAt) {
    first = [loop ? 'This run' : 'Uptime', dur(now - rt.startedAt), '',
      `${loop ? 'This run' : 'Uptime'}|Started at ${clock(rt.startedAt)}${rt.pid ? ` · process ID ${rt.pid}` : ''}`];
  } else if (rt.lastExit) {
    first = ['Last run', `${dur(rt.lastExit.ranMs)} <small>· code ${rt.lastExit.code}</small>`, '',
      `Last run|Ran for ${dur(rt.lastExit.ranMs)} and ended ${ago(rt.lastExit.at)} with exit code ${rt.lastExit.code}${rt.lastExit.code === 0 ? ' (clean)' : ''}`];
  } else first = ['Uptime', '–', '', 'Uptime|Not started since Kennel opened'];
  const restarts = loop
    ? ['Runs', `${rt.runs}${rt.recentCrashes ? ` <small>· ${plural(rt.recentCrashes, 'failure')}</small>` : ''}`, '',
      `Runs|Completed runs since Kennel opened. Failures count toward the give-up limit of ${cfg.watchdog.maxRestarts || '∞'} in ${secs(cfg.watchdog.windowSec)}.`]
    : ['Restarts', `${rt.restarts}${rt.recentCrashes ? ` <small>· ${plural(rt.recentCrashes, 'recent crash', 'recent crashes')}</small>` : ''}`, '',
      `Restarts|Watchdog and manual restarts since Kennel opened. ${cfg.watchdog.maxRestarts ? `The watchdog gives up after ${plural(cfg.watchdog.maxRestarts, 'crash', 'crashes')} within ${secs(cfg.watchdog.windowSec)}.` : 'The watchdog never gives up on this one.'}`];
  let health = ['Health', '<small>Not checked</small>', '', 'Health|No health check configured. Add one in Settings to catch hangs.'];
  if (cfg.health.type !== 'none') {
    const h = rt.health;
    const what = cfg.health.type === 'http' ? `GET ${healthUrl(cfg)}` : `port ${portOf(cfg)}`;
    const tip = `Health|Checks ${what} every ${secs(cfg.health.intervalSec)}${h ? `. Last check ${ago(h.at)}.` : '.'}`;
    health = !h ? ['Health', '–', '', tip]
      : h.ok ? ['Health', `Healthy <small>· ${h.ms} ms</small>`, '', tip]
        : ['Health', `${esc(h.error)}${rt.healthFails ? ` <small>· ${rt.healthFails}×</small>` : ''}`, 'warn', tip];
  }
  const wd = ['Watchdog', esc(watchdogLabel(cfg.watchdog)), rt.state === 'failed' ? 'bad' : '',
    `Watchdog|${explainWatchdog(cfg.watchdog).replace(/<[^>]+>/g, '')}`];
  const stats = $('#stats');
  if (stats) {
    stats.innerHTML = [first, restarts, health, wd]
      .map(([k, v, c, tip]) => `<div class="stat" data-tip="${esc(tip)}"><div class="k">${k}</div><div class="v ${c || ''}">${v}</div></div>`).join('');
  }
}

// ---- activity ------------------------------------------------------------

function renderActivity() {
  const tab = S.view.tab || 'events';
  $('#main').innerHTML = `<div class="page fill">
    <div class="page-head">
      <h1>Activity</h1>
      <p class="status-line">What the watchdog did and why: starts, crashes, restarts, give-ups.</p>
    </div>
    <nav class="tabs" role="tablist">
      <button role="tab" data-tab="events" class="${tab === 'events' ? 'sel' : ''}">Watchdog events</button>
      <button role="tab" data-tab="output" class="${tab === 'output' ? 'sel' : ''}">Combined output</button>
    </nav>
    <div class="fill-body ${tab === 'output' ? '' : 'scroll'}" id="tabBody"></div>
  </div>`;
  if (tab === 'output') mountLog($('#tabBody'), '*');
  else renderEventsInto($('#tabBody'), null);
}

function renderEventsInto(el, id) {
  const problemsOnly = S.opts.eventProblems;
  const evs = S.events
    .filter((e) => !id || e.id === id)
    .filter((e) => !problemsOnly || e.level !== 'info')
    .slice(-400).reverse();
  el.innerHTML = `
    <div class="log-tools">
      <button class="chip" data-evfilter="all" aria-pressed="${!problemsOnly}">All</button>
      <button class="chip" data-evfilter="problems" aria-pressed="${!!problemsOnly}">Problems</button>
    </div>
    <div class="events">${evs.length ? evs.map((e) => `
      <div class="ev ${e.level}">
        <span class="ts">${clock(e.t)}</span>
        ${id ? '<span></span>' : `<button class="who" ${e.id ? `data-open="${esc(e.id)}" data-tip="Open ${esc(name(e.id))}"` : ''}>${esc(name(e.id))}</button>`}
        <span class="msg"><span class="lvl"></span>${esc(e.msg)}</span>
      </div>`).join('') : '<div class="empty">Nothing has happened yet. Starts, crashes and restarts appear here.</div>'}
    </div>`;
  el.dataset.events = id || '*';
}

// ---- output / logs -----------------------------------------------------------

function mountLog(container, source) {
  container.innerHTML = `
    <div class="log-tools">
      <label class="search">${ICON.search}<input type="search" id="filter" placeholder="Filter output" value="${esc(S.opts.filter)}" spellcheck="false"></label>
      <button class="chip" data-opt="problems" aria-pressed="${S.opts.problems}" data-tip="Problems only|Shows only errors, exceptions, tracebacks and watchdog warnings">Problems only</button>
      <span class="spacer"></span>
      <button class="chip" data-opt="time" aria-pressed="${S.opts.time}" data-tip="Show the time each line arrived">Timestamps</button>
      <button class="chip" data-opt="wrap" aria-pressed="${S.opts.wrap}" data-tip="Wrap long lines instead of scrolling sideways">Wrap</button>
      ${source === '*' ? '' : '<button class="chip" data-opt="clear" data-tip="Clear this view|The log file on disk is kept">Clear</button>'}
    </div>
    <div class="log-wrap">
      <div class="log ${S.opts.time ? '' : 'no-time'} ${S.opts.wrap ? 'wrap' : ''}" id="log" tabindex="0"></div>
      <button class="jump" id="jump" hidden>Jump to latest</button>
    </div>`;
  S.logView = { source, el: $('#log', container) };
  S.logView.el.addEventListener('scroll', () => {
    const l = S.logView?.el;
    if (!l) return;
    S.stick = l.scrollHeight - l.scrollTop - l.clientHeight < 40;
    if (S.stick) $('#jump').hidden = true;
  });
  renderLog();
}

function viewLines() {
  if (!S.logView) return [];
  return S.logView.source === '*' ? S.all : S.logs.get(S.logView.source) || [];
}

function passes(line) {
  if (S.opts.problems) {
    const prob = line.s === 'sys' ? /gave up|exited with|failing|could not|not started/i.test(line.x) : PROBLEM.test(line.x);
    if (!prob) return false;
  }
  const f = S.opts.filter.trim().toLowerCase();
  return !f || line.x.toLowerCase().includes(f);
}

function lineNode(line) {
  const d = document.createElement('div');
  let cls = 'ln';
  if (line.s === 'sys') {
    cls += ' sys';
    if (/gave up|could not/i.test(line.x)) cls += ' error';
    else if (/exited with|failing|not started/i.test(line.x)) cls += ' warn';
  } else if (PROBLEM.test(line.x)) cls += ' prob';
  d.className = cls;
  const src = S.logView?.source === '*' ? `<span class="src">${esc(name(line.id))}</span>` : '';
  d.innerHTML = `<span class="ts">${clock(line.t)}</span>${src}<span class="tx">${ansi(line.x)}</span>`;
  return d;
}

function renderLog() {
  if (!S.logView) return;
  const log = S.logView.el;
  S.nodes.clear();
  const lines = viewLines().filter(passes).slice(-MAX_DOM);
  const frag = document.createDocumentFragment();
  for (const l of lines) { const n = lineNode(l); S.nodes.set(l.n, n); frag.appendChild(n); }
  log.replaceChildren(frag);
  if (!lines.length) {
    const s = svc(S.logView.source);
    let msg = 'No output yet.';
    if (S.opts.filter || S.opts.problems) msg = 'No lines match the current filter.';
    else if (s?.rt.state === 'external') msg = "This service runs in a window Kennel didn't start, so its output can't be captured. Close that window and start the service here.";
    else if (S.logView.source === '*') msg = 'Output from every service appears here once something is running.';
    log.innerHTML = `<div class="empty">${esc(msg)}</div>`;
  }
  S.stick = true;
  $('#jump').hidden = true;
  scrollSoon();
}

let scrollQueued = false;
function scrollSoon() {
  if (scrollQueued) return;
  scrollQueued = true;
  requestAnimationFrame(() => {
    scrollQueued = false;
    const l = S.logView?.el;
    if (l && S.stick) l.scrollTop = l.scrollHeight;
  });
}

function addLine(line) {
  if (!S.logs.has(line.id)) S.logs.set(line.id, []);
  const arr = S.logs.get(line.id);
  if (line.rep) {
    replaceIn(arr, line);
    replaceIn(S.all, line);
    const node = S.nodes.get(line.rep);
    if (node) {
      const fresh = lineNode(line);
      node.replaceWith(fresh);
      S.nodes.delete(line.rep);
      S.nodes.set(line.n, fresh);
    }
    return;
  }
  arr.push(line);
  if (arr.length > MAX_LINES) arr.shift();
  S.all.push(line);
  if (S.all.length > MAX_LINES) S.all.shift();

  const v = S.logView;
  if (!v || !(v.source === '*' || v.source === line.id) || !passes(line)) return;
  v.el.querySelector('.empty')?.remove();
  const node = lineNode(line);
  v.el.appendChild(node);
  S.nodes.set(line.n, node);
  while (v.el.childElementCount > MAX_DOM) v.el.firstElementChild.remove();
  if (S.stick) scrollSoon();
  else $('#jump').hidden = false;
}

function replaceIn(arr, line) {
  for (let i = arr.length - 1; i >= Math.max(0, arr.length - 50); i--) {
    if (arr[i].n === line.rep) { arr[i] = line; return; }
  }
}

async function loadBacklog(id) {
  if (S.backlog.has(id)) return;
  S.backlog.add(id);
  const lines = await invoke('logs', { id }).catch(() => []);
  const maxN = lines.length ? lines[lines.length - 1].n : 0;
  const live = (S.logs.get(id) || []).filter((l) => l.n > maxN);
  S.logs.set(id, [...lines, ...live].slice(-MAX_LINES));
  if (S.logView?.source === id) renderLog();
}

// ---- settings form -----------------------------------------------------------

const DEFAULTS = {
  watchdog: { mode: 'always', restartDelaySec: 3, backoffMultiplier: 2, maxDelaySec: 60, stableAfterSec: 60, maxRestarts: 5, windowSec: 300, loopDelaySec: 2, depsTimeoutSec: 180 },
  health: { type: 'none', intervalSec: 10, timeoutMs: 3000, startupGraceSec: 15, failuresBeforeRestart: 3, restartOnUnhealthy: true },
};

function renderNew() {
  $('#main').innerHTML = `<div class="page"><div class="page-inner">
    <div class="crumb">Services</div>
    <div class="title-row"><h1>New service</h1>
      <button class="switch-row autostart" role="switch" aria-checked="false" id="newAutostart"
        data-tip="Auto-start|Start this service whenever Kennel opens">Auto-start</button></div>
    <p class="status-line">Any command that works in a batch file works here, including .bat files and %VARIABLES%.</p>
    <div id="tabBody"></div>
  </div></div>`;
  renderForm($('#tabBody'), {
    cfg: { id: '', name: '', group: S.groups[0]?.id || '', command: '', watchdog: { ...DEFAULTS.watchdog }, health: { ...DEFAULTS.health } },
  }, true);
}

function input(label, path, value, o = {}) {
  const type = o.type || 'text';
  const field = `<input name="${path}" type="${type}" value="${esc(value ?? '')}" ${type === 'number' ? `min="0" step="${o.step || 'any'}"` : ''}
    ${o.mono ? 'class="mono"' : ''} ${o.ro ? 'readonly' : ''} placeholder="${esc(o.ph || '')}" spellcheck="false">`;
  return `<label class="field ${o.span ? 'span' : ''}" ${o.show ? `data-show="${o.show}"` : ''}>
    <span>${label}</span>${o.unit ? `<span class="unit" data-unit="${o.unit}">${field}</span>` : field}
    ${o.hint ? `<small>${o.hint}</small>` : ''}
  </label>`;
}

function seg(name, value, options) {
  return `<div class="seg" role="radiogroup">${options.map(([v, l, tip]) =>
    `<label ${tip ? `data-tip="${esc(tip)}"` : ''}><input type="radio" name="${name}" value="${v}" ${value === v ? 'checked' : ''}><span>${l}</span></label>`).join('')}</div>`;
}

function renderForm(el, s, isNew = false) {
  const c = s.cfg;
  const w = { ...DEFAULTS.watchdog, ...c.watchdog };
  const h = { ...DEFAULTS.health, ...c.health };
  const others = [...S.services.values()].filter((o) => o.cfg.id !== c.id);
  el.innerHTML = `<form class="form" id="form" autocomplete="off">
    <section class="fsec">
      <h3>Process</h3>
      <p class="lead">What to run and where.</p>
      <div class="grid">
        ${input('Name', 'name', c.name, { ph: 'ComfyUI' })}
        <label class="field"><span>Group</span><select name="group" data-prev="${esc(c.group)}">${groupsInUse(true).map((g) => `<option value="${esc(g.id)}" ${g.id === c.group ? 'selected' : ''}>${esc(g.name)}</option>`).join('')}<option value="__new__">New group…</option></select></label>
        ${input('Command', 'command', c.command, { span: true, mono: true, ph: 'php -S 0.0.0.0:8000' })}
        ${input('Working directory', 'cwd', c.cwd, { span: true, mono: true, ph: 'Defaults to the Kennel folder' })}
        ${input('Port', 'port', detectPort(c.command) ? '' : c.port, { type: 'number', step: 1, hint: ' ' })}
        ${input('Open button address', 'url', c.url === localUrl(portOf(c)) ? '' : c.url, { hint: 'Leave empty to use localhost on the port' })}
        ${isNew ? input('ID', 'id', c.id, { mono: true, ph: 'comfyui', hint: 'Letters, digits and dashes. Names the log file.' }) : ''}
      </div>
    </section>

    <section class="fsec">
      <h3>When it stops</h3>
      <p class="lead">How the watchdog treats this process.</p>
      ${seg('watchdog.mode', w.mode, [
        ['always', 'Always restart', 'Always restart|For servers and tunnels: restart whenever it stops, for any reason'],
        ['on-failure', 'On failure', 'On failure|Restart only after a crash (non-zero exit code); leave clean exits alone'],
        ['loop', 'Loop', 'Loop|For workers that do one job and exit: run again after a short pause'],
        ['never', 'Off', 'Off|Run once and report how it ended'],
      ])}
      <div class="explain" id="explain"></div>
      <div class="grid three">
        ${input('Pause between runs', 'watchdog.loopDelaySec', w.loopDelaySec, { type: 'number', unit: 's', show: 'loop' })}
        ${input('First retry after', 'watchdog.restartDelaySec', w.restartDelaySec, { type: 'number', unit: 's', show: 'always on-failure' })}
        ${input('Multiply wait by', 'watchdog.backoffMultiplier', w.backoffMultiplier, { type: 'number', unit: '×', show: 'always on-failure' })}
        ${input('Longest wait', 'watchdog.maxDelaySec', w.maxDelaySec, { type: 'number', unit: 's', show: 'always on-failure' })}
        ${input('Give up after', 'watchdog.maxRestarts', w.maxRestarts, { type: 'number', step: 1, unit: 'crashes', show: 'always on-failure loop', hint: '0 means never give up' })}
        ${input('…within', 'watchdog.windowSec', w.windowSec, { type: 'number', unit: 's', show: 'always on-failure loop' })}
      </div>
    </section>

    <section class="fsec">
      <h3>Health check</h3>
      <p class="lead">Catches a process that is still running but has stopped responding.</p>
      ${seg('health.type', h.type, [
        ['none', 'None', 'No health check|Kennel only notices when the process exits'],
        ['tcp', 'Port open', 'Port open|Healthy while the port accepts connections. Good for PHP servers.'],
        ['http', 'HTTP request', 'HTTP request|Healthy while a URL answers below HTTP 500. Catches a hung ComfyUI or llama.cpp.'],
      ])}
      <div class="grid" style="margin-top:16px" data-health>
        ${input('URL or path', 'health.url', h.url, { span: true, mono: true, ph: '/health', show: 'http', hint: 'A path like /system_stats is checked on the service’s port and follows it when the port changes' })}
        ${input('Check every', 'health.intervalSec', h.intervalSec, { type: 'number', unit: 's', show: 'tcp http' })}
        ${input('Time out after', 'health.timeoutMs', h.timeoutMs, { type: 'number', step: 1, unit: 'ms', show: 'tcp http' })}
        ${input('Startup grace', 'health.startupGraceSec', h.startupGraceSec, { type: 'number', unit: 's', show: 'tcp http', hint: 'For model loading and similar' })}
        ${input('Act after', 'health.failuresBeforeRestart', h.failuresBeforeRestart, { type: 'number', step: 1, unit: 'fails', show: 'tcp http' })}
        <label class="check span" data-show="tcp http"><input type="checkbox" name="health.restartOnUnhealthy" ${h.restartOnUnhealthy ? 'checked' : ''}> Restart the service when it's unhealthy</label>
      </div>
    </section>

    <section class="fsec">
      <h3>Depends on</h3>
      <p class="lead">These start first, and this service waits until they're up.</p>
      <div class="deps">${others.length ? others.map((o) => `<label class="check"><input type="checkbox" name="dep" value="${esc(o.cfg.id)}" ${(c.dependsOn || []).includes(o.cfg.id) ? 'checked' : ''}> ${esc(o.cfg.name)}</label>`).join('') : '<small>No other services yet.</small>'}</div>
    </section>

    <div class="savebar" id="savebar" ${isNew ? '' : 'hidden'}>
      <span class="msg" id="saveMsg">${isNew ? 'Not saved yet.' : 'Unsaved changes. The service keeps its saved settings until you save.'}</span>
      ${isNew ? '' : '<button type="button" class="btn quiet" id="discard">Discard</button>'}
      <button type="submit" class="btn primary">${isNew ? 'Create service' : 'Save changes'}</button>
    </div>
    ${isNew ? '' : '<div class="danger-zone"><button type="button" class="btn quiet danger" id="delete">Remove service</button></div>'}
  </form>`;
  const form = $('#form', el);
  form.dataset.isNew = isNew ? '1' : '';
  syncForm(form);
}

/** A service's port: the one in its command, else the explicit one (same rule as effective_port in Rust). */
function portOf(cfg) { return detectPort(cfg.command) || cfg.port; }

/** Same rule as health.rs: a bare path is checked on the service's own port. */
function healthUrl(cfg) {
  const u = cfg.health.url || '';
  return u.startsWith('/') ? `http://127.0.0.1:${portOf(cfg) ?? '?'}${u}` : u;
}

function localUrl(port) { return port ? `http://localhost:${port}` : ''; }

/** The port a command listens on: `--port 4269`, `-p 80`, `0.0.0.0:8000`, `:8188`, `http.server 8800`.
 *  SSH tunnels are skipped: their `-R 8188:…` is a port on the remote host, not a local one. */
function detectPort(cmd) {
  if (!cmd || /^\s*(?:"(?:[^"]*[\\/])?ssh(?:\.exe)?"|(?:[^\s"]*[\\/])?ssh(?:\.exe)?)(?:\s|$)/i.test(cmd)) return null;
  const m = cmd.match(/(?:--port|-port|-p)[=\s]+(\d{2,5})\b/i)
    || cmd.match(/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::\]|\*)?:(\d{2,5})(?=[\s/"']|$)/)
    || cmd.match(/\bhttp\.server\s+(\d{2,5})\b/);
  const n = m ? Number(m[1]) : null;
  return n && n < 65536 ? n : null;
}

function syncForm(form) {
  // Empty fields mean "automatic": their grey text shows the value actually used, live.
  const detected = detectPort(form.elements.command.value);
  // A port in the command is the port; the field is only for commands that hide it (a .bat).
  const portField = form.elements.port;
  portField.disabled = !!detected;
  if (detected) portField.value = '';
  portField.placeholder = detected ? `${detected} (from the command)` : 'e.g. 4269';
  portField.closest('.field').querySelector('small').textContent = detected
    ? 'Comes from the command. Edit the command to change it.'
    : 'The command doesn’t show a port; enter the one it listens on.';
  const port = detected || portField.value;
  const urlField = form.elements.url;
  if (urlField) urlField.placeholder = localUrl(port) || 'http://localhost:…';
  const mode = form.querySelector('[name="watchdog.mode"]:checked')?.value;
  const ht = form.querySelector('[name="health.type"]:checked')?.value;
  for (const el of form.querySelectorAll('[data-show]')) {
    const inHealth = el.closest('[data-health]');
    el.hidden = !el.dataset.show.split(' ').includes(inHealth ? ht : mode);
  }
  const w = { ...DEFAULTS.watchdog };
  for (const k of Object.keys(w)) {
    const f = form.elements[`watchdog.${k}`];
    if (f && f.value !== '') w[k] = f.type === 'number' ? Number(f.value) : f.value;
  }
  w.mode = mode;
  $('#explain', form).innerHTML = explainWatchdog(w);
}

function collectForm(form) {
  const isNew = !!form.dataset.isNew;
  const base = isNew ? { watchdog: {}, health: {} } : structuredClone(svc(S.view.id).cfg);
  const out = { ...base, watchdog: { ...DEFAULTS.watchdog, ...base.watchdog }, health: { ...DEFAULTS.health, ...base.health } };
  for (const el of form.elements) {
    if (!el.name || el.name === 'dep') continue;
    if (el.type === 'radio' && !el.checked) continue;
    let v = el.type === 'checkbox' ? el.checked : el.value.trim();
    if (el.type === 'number') v = v === '' ? null : Number(v);
    if (v === '') v = null;
    const [a, b] = el.name.split('.');
    if (b) out[a][b] = v; else out[a] = v;
  }
  out.dependsOn = [...form.querySelectorAll('[name="dep"]:checked')].map((x) => x.value);
  const strip = (o) => { for (const k of Object.keys(o)) if (o[k] == null) delete o[k]; };
  strip(out); strip(out.watchdog); strip(out.health);
  if (!isNew) out.id = S.view.id;
  if (isNew && !out.id && out.name) out.id = uniqueId(out.name);
  if (isNew) out.autostart = $('#newAutostart')?.getAttribute('aria-checked') === 'true';
  return out;
}

// ---- dialog ----------------------------------------------------------------------
// ask({ title, body, ok, danger, input, validate }) → true | entered text | null (cancelled)

/** "Kennel v0.4.0 · build 12 · 1a2b3c4", the full build label About shows. */
function buildLabel() {
  const b = S.build;
  return b ? `Kennel v${b.version} · build ${b.build} · ${b.commit}` : 'Kennel';
}

// ---- theme ------------------------------------------------------------------------
// System (follows Windows), Light or Dark. Kennel keeps the choice (config\ui.json, which also sets
// the window's title bar); localStorage holds a copy so index.html paints the first frame right.
// The sun/moon button beside the heart shows the theme on screen and flips between day and night;
// Settings → Appearance also offers System.

const SUN = '<svg class="ico-line" viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M4.6 4.6 6 6M18 18l1.4 1.4M2.5 12h2M19.5 12h2M4.6 19.4 6 18M18 6l1.4-1.4"/></svg>';
const MOON = '<svg class="ico-line" viewBox="0 0 24 24"><path d="M19.5 14.6A7.8 7.8 0 0 1 9.4 4.5a7.8 7.8 0 1 0 10.1 10.1z"/></svg>';
const windowsDark = matchMedia('(prefers-color-scheme: dark)');

/** The theme on screen: the chosen one, or Windows' when following it. */
function shownTheme() { return document.documentElement.dataset.theme || (windowsDark.matches ? 'dark' : 'light'); }

function showThemeButton() {
  const night = shownTheme() === 'dark';
  const btn = $('#themeBtn');
  btn.innerHTML = night ? MOON : SUN;
  btn.setAttribute('aria-label', night ? 'Night theme: switch to day' : 'Day theme: switch to night');
  btn.dataset.tip = `${night ? 'Night theme|Click for the day theme.' : 'Day theme|Click for the night theme.'} Settings can follow Windows instead.`;
}

function applyTheme(theme) {
  if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme;
  else delete document.documentElement.dataset.theme;
  try { localStorage.setItem('kennel.theme', theme); } catch { /* storage off */ }
  showThemeButton();
}

function setTheme(theme) {
  applyTheme(theme); // at once; saving and the title bar follow
  call('set_theme', { theme }).catch(() => {});
}

showThemeButton();
invoke('get_theme').then(applyTheme).catch(() => {});
windowsDark.addEventListener('change', showThemeButton);
$('#themeBtn').addEventListener('click', () => {
  setTheme(shownTheme() === 'dark' ? 'light' : 'dark');
  refreshTip(); // the tooltip under the pointer now says the other theme
});

function openAskit() { call('open_url', { url: 'https://askit.fun' }).catch(() => {}); }
$('#sbAskit').addEventListener('click', openAskit);

/** Runs `fn` once no dialog is open, so windows that open by themselves (the first-launch
 *  welcome, an update) never stack on each other or on something you're in the middle of. */
function whenNoDialog(fn) {
  if (!$('.backdrop')) return fn();
  const mo = new MutationObserver(() => {
    if ($('.backdrop')) return;
    mo.disconnect();
    fn();
  });
  mo.observe(document.body, { childList: true });
}

function ask({ title, body = '', ok = 'OK', danger = false, input = null, validate = null, html = '', collect = null }) {
  return new Promise((resolve) => {
    hideTip();
    closeCtx();
    const prevFocus = document.activeElement;
    const wrap = document.createElement('div');
    wrap.className = 'backdrop';
    wrap.innerHTML = `<div class="dialog" role="dialog" aria-modal="true" aria-labelledby="dlgTitle">
      <h2 id="dlgTitle">${esc(title)}</h2>
      ${body ? `<p>${body}</p>` : ''}
      ${input ? `<label class="field"><span>${esc(input.label || '')}</span><input id="dlgInput" value="${esc(input.value || '')}" spellcheck="false"></label>` : ''}
      ${html}
      <div class="err" id="dlgErr" hidden></div>
      <div class="row-btns">
        <button class="btn quiet" data-dlg="cancel">Cancel</button>
        <button class="btn primary ${danger ? 'danger' : ''}" data-dlg="ok">${esc(ok)}</button>
      </div>
    </div>`;
    document.body.appendChild(wrap);
    const field = $('#dlgInput', wrap);
    const done = (v) => {
      wrap.remove();
      document.removeEventListener('keydown', onKey, true);
      prevFocus?.focus?.({ preventScroll: true });
      resolve(v);
    };
    const fail = (msg) => { const e = $('#dlgErr', wrap); e.textContent = msg; e.hidden = false; };
    const submit = () => {
      if (collect) { const v = collect(wrap); return v && v.error ? fail(v.error) : done(v); }
      if (!field) return done(true);
      const v = field.value.trim();
      const err = validate ? validate(v) : (v ? null : 'This can’t be empty');
      if (err) { fail(err); field.focus(); return; }
      done(v);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(null); }
      if (e.key === 'Enter' && !e.target.matches('button[data-dlg="cancel"]')) { e.preventDefault(); submit(); }
      if (e.key === 'Tab') {
        // Keep focus inside the dialog.
        const f = $$('input, button', wrap);
        const i = f.indexOf(document.activeElement);
        if (e.shiftKey && i <= 0) { e.preventDefault(); f[f.length - 1].focus(); }
        else if (!e.shiftKey && i === f.length - 1) { e.preventDefault(); f[0].focus(); }
      }
    };
    document.addEventListener('keydown', onKey, true);
    wrap.addEventListener('mousedown', (e) => { if (e.target === wrap) done(null); });
    wrap.addEventListener('click', (e) => {
      const b = e.target.closest('[data-dlg]');
      if (!b) return;
      e.stopPropagation();
      if (b.dataset.dlg === 'ok') submit(); else done(null);
    });
    const first = field || $('.dialog input', wrap);
    if (first) { first.focus(); first.select?.(); } else $('[data-dlg="ok"]', wrap).focus();
  });
}

// ---- context menu ----------------------------------------------------------------
// items: { label, run, hint, disabled } | { header } | 'sep'

let ctxEl = null;
function closeCtx() { ctxEl?.remove(); ctxEl = null; }

function openCtx(x, y, items) {
  closeCtx();
  hideTip();
  const actions = [];
  ctxEl = document.createElement('div');
  ctxEl.className = 'ctx';
  ctxEl.innerHTML = `<div class="menu" role="menu">${items.map((it) => {
    if (it === 'sep') return '<hr>';
    if (it.header) return `<div class="menu-h">${esc(it.header)}</div>`;
    actions.push(it.run);
    return `<button role="menuitem" data-ctx="${actions.length - 1}" ${it.disabled ? 'disabled' : ''}>${esc(it.label)}${it.hint ? `<span class="hint">${esc(it.hint)}</span>` : ''}</button>`;
  }).join('')}</div>`;
  document.body.appendChild(ctxEl);
  const m = ctxEl.firstElementChild;
  m.style.position = 'fixed';
  m.style.top = `${Math.min(y, innerHeight - m.offsetHeight - 8)}px`;
  m.style.left = `${Math.min(x, innerWidth - m.offsetWidth - 8)}px`;
  m.addEventListener('click', (e) => {
    const b = e.target.closest('[data-ctx]');
    if (!b || b.disabled) return;
    e.stopPropagation();
    closeCtx();
    actions[Number(b.dataset.ctx)]?.();
  });
  m.querySelector('button:not(:disabled)')?.focus({ preventScroll: true });
}

document.addEventListener('mousedown', (e) => { if (ctxEl && !ctxEl.contains(e.target)) closeCtx(); });
document.addEventListener('keydown', (e) => {
  if (!ctxEl) return;
  if (e.key === 'Escape') closeCtx();
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    const b = $$('button:not(:disabled)', ctxEl);
    const i = b.indexOf(document.activeElement);
    b[(i + (e.key === 'ArrowDown' ? 1 : -1) + b.length) % b.length]?.focus();
  }
});
window.addEventListener('blur', closeCtx);
window.addEventListener('resize', closeCtx);

// ---- groups: rename and move ------------------------------------------------------

function groupName(id) { return S.groups.find((g) => g.id === id)?.name || id || 'Other'; }

async function renameGroup(id) {
  const current = groupName(id);
  const v = await ask({
    title: 'Rename group',
    body: `Services in <b>${esc(current)}</b> stay where they are; only the label changes.`,
    input: { label: 'Group name', value: current },
    ok: 'Rename',
    validate: (val) => (!val ? 'A group needs a name'
      : S.groups.some((g) => g.id !== id && g.name.toLowerCase() === val.toLowerCase()) ? 'Another group already has that name' : null),
  });
  if (v == null || v === current) return;
  call('rename_group', { id, name: v }).catch(() => {});
}

async function moveService(id, group) {
  const s = svc(id);
  if (!s || s.cfg.group === group) return;
  const yes = await ask({
    title: 'Move service',
    body: `Move <b>${esc(s.cfg.name)}</b> from ${esc(groupName(s.cfg.group))} to <b>${esc(groupName(group))}</b>? It keeps running; only where it's listed changes.`,
    ok: 'Move',
  });
  if (yes) call('move_service', { id, group }).catch(() => {});
}

function groupIsEmpty(id) { return ![...S.services.values()].some((s) => s.cfg.group === id); }

async function newGroup() {
  const name = await ask({
    title: 'New group',
    body: 'It appears in the sidebar; drag services into it.',
    input: { label: 'Group name', value: '' },
    ok: 'Create',
    validate: (v) => (!v ? 'A group needs a name' : S.groups.some((g) => g.name.toLowerCase() === v.toLowerCase()) ? 'Another group already has that name' : null),
  });
  return name ? call('create_group', { name }).catch(() => null) : null;
}

async function deleteGroup(id) {
  const yes = await ask({ title: `Delete ${groupName(id)}?`, body: 'The group is empty, so nothing else changes.', ok: 'Delete', danger: true });
  if (yes) call('delete_group', { id }).catch(() => {});
}

function stackMenu(pid, x, y) {
  const p = S.profiles.find((x) => x.id === pid);
  if (!p) return;
  openCtx(x, y, [
    { header: p.name },
    { label: 'Start stack', run: () => call('profile_action', { id: pid, action: 'start' }).catch(() => {}) },
    { label: 'Stop stack', run: () => call('profile_action', { id: pid, action: 'stop' }).catch(() => {}) },
    'sep',
    { label: 'Edit stack…', run: () => editStack(p) },
    { label: 'New stack…', run: () => editStack(null) },
    { label: 'Delete stack…', run: () => deleteStack(p) },
  ]);
}

/** Create (p = null) or edit a stack: a name, an optional description and which services it starts. */
async function editStack(p) {
  const chosen = new Set(p?.services || []);
  const groups = groupsInUse().map((g) => {
    const items = [...S.services.values()].filter((s) => s.cfg.group === g.id);
    return `<div class="pick-group"><div class="pick-h">${esc(g.name)}</div>${items.map((s) =>
      `<label class="check"><input type="checkbox" name="svc" value="${esc(s.cfg.id)}" ${chosen.has(s.cfg.id) ? 'checked' : ''}> ${esc(s.cfg.name)}</label>`).join('')}</div>`;
  }).join('');
  const result = await ask({
    title: p ? `Edit ${p.name}` : 'New stack',
    body: 'A stack starts several services with one click. Each service still waits for the services it depends on.',
    html: `<label class="field"><span>Name</span><input name="stackName" value="${esc(p?.name || '')}" spellcheck="false"></label>
      <label class="field"><span>Description <small>(optional)</small></span><input name="stackDesc" value="${esc(p?.description || '')}" spellcheck="false"></label>
      <div class="field"><span>Services</span><div class="pick">${groups}</div></div>`,
    ok: p ? 'Save' : 'Create',
    collect: (wrap) => {
      const name = $('[name="stackName"]', wrap).value.trim();
      const services = $$('[name="svc"]:checked', wrap).map((c) => c.value);
      if (!name) return { error: 'A stack needs a name' };
      if (S.profiles.some((o) => o.id !== p?.id && o.name.toLowerCase() === name.toLowerCase())) return { error: 'Another stack already has that name' };
      if (!services.length) return { error: 'Pick at least one service' };
      return { id: p?.id || '', name, description: $('[name="stackDesc"]', wrap).value.trim() || null, services };
    },
  });
  if (result) call('save_profile', { profile: result }).catch(() => {});
}

async function deleteStack(p) {
  const yes = await ask({ title: `Delete ${p.name}?`, body: 'Only the stack is deleted. Its services stay, and running ones keep running.', ok: 'Delete', danger: true });
  if (yes) call('delete_profile', { id: p.id }).catch(() => {});
}

function serviceMenu(id, x, y) {
  const s = svc(id);
  if (!s) return;
  const active = ACTIVE.includes(s.rt.state);
  openCtx(x, y, [
    { header: s.cfg.name },
    active ? { label: 'Stop', run: () => act(id, 'stop') } : { label: 'Start', run: () => act(id, 'start') },
    { label: 'Restart', run: () => act(id, 'restart') },
    { label: 'Open output', run: () => go('service', id, 'output') },
    { label: 'Settings', run: () => go('service', id, 'settings') },
    'sep',
    { label: 'Duplicate…', run: () => duplicateService(id) },
    { label: 'Remove…', run: () => removeService(id) },
  ]);
}

function uniqueId(base) {
  const slug = base.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'service';
  let id = slug;
  for (let i = 2; S.services.has(id); i++) id = `${slug}-${i}`;
  return id;
}

async function duplicateService(id) {
  const s = svc(id);
  if (!s) return;
  const taken = (v) => [...S.services.values()].some((o) => o.cfg.name.toLowerCase() === v.toLowerCase());
  let suggestion = `${s.cfg.name} copy`;
  for (let i = 2; taken(suggestion); i++) suggestion = `${s.cfg.name} copy ${i}`;
  const portNote = portOf(s.cfg)
    ? ` It uses port ${portOf(s.cfg)} like the original, so change that in Settings before running both.`
    : '';
  const newName = await ask({
    title: `Duplicate ${s.cfg.name}`,
    body: `Creates a stopped copy with the same command and watchdog settings, in the same group.${esc(portNote)}`,
    input: { label: 'Name', value: suggestion },
    ok: 'Duplicate',
    validate: (v) => (!v ? 'A service needs a name' : taken(v) ? 'Another service already has that name' : null),
  });
  if (newName == null) return;
  const cfg = { ...structuredClone(s.cfg), id: uniqueId(newName), name: newName, autostart: false };
  try {
    await invoke('save_service', { cfg, create: true });
    // The backend's snapshot may land after this resolves; show the new row right away.
    if (!svc(cfg.id)) {
      S.services.set(cfg.id, { cfg, rt: { state: 'stopped', restarts: 0, runs: 0, recentCrashes: 0, health: null } });
      buildSide();
    }
    go('service', cfg.id, 'settings');
  } catch (e) {
    toast('Couldn’t duplicate', String(e));
  }
}

async function removeService(id) {
  const s = svc(id);
  if (!s) return;
  const running = ACTIVE.includes(s.rt.state);
  const yes = await ask({
    title: `Remove ${s.cfg.name}?`,
    body: `${running ? 'It will be stopped and ' : 'It will be '}removed from Kennel and from any stacks. Its log file stays on disk.`,
    ok: 'Remove',
    danger: true,
  });
  if (!yes) return;
  try {
    await invoke('delete_service', { id });
    if (S.view.id === id) { S.dirty = false; go('overview'); }
  } catch (e) {
    toast('Couldn’t remove', String(e));
  }
}

document.addEventListener('contextmenu', (e) => {
  // Keep the native menu (copy/paste) where text matters; elsewhere use ours or none.
  if (e.target.closest('input, textarea, .log, .cmdline')) return;
  e.preventDefault();
  const head = e.target.closest('.side-h[data-group]');
  if (head) {
    openCtx(e.clientX, e.clientY, [
      { header: groupName(head.dataset.group) },
      { label: 'Rename group…', run: () => renameGroup(head.dataset.group) },
      { label: 'New group…', run: newGroup },
      'sep',
      groupIsEmpty(head.dataset.group)
        ? { label: 'Delete group', run: () => deleteGroup(head.dataset.group) }
        : { label: 'Delete group', hint: 'move its services first', disabled: true },
    ]);
    return;
  }
  if (e.target.closest('[data-stacks-head]')) { openCtx(e.clientX, e.clientY, [{ label: 'New stack…', run: () => editStack(null) }]); return; }
  if (e.target.closest('[data-services-head]')) {
    openCtx(e.clientX, e.clientY, [{ label: 'New service…', run: () => go('new') }, { label: 'New group…', run: newGroup }]);
    return;
  }
  const stackRow = e.target.closest('#stacks .row[data-pid]');
  if (stackRow) { stackMenu(stackRow.dataset.pid, e.clientX, e.clientY); return; }
  const row = e.target.closest('#groups .row[data-id], .trow[data-open]');
  if (row) serviceMenu(row.dataset.id || row.dataset.open, e.clientX, e.clientY);
});

// Drag a service row onto another group in the sidebar.
let dragId = null;
document.addEventListener('dragstart', (e) => {
  const row = e.target.closest?.('#groups .row[data-id]');
  if (!row) return;
  dragId = row.dataset.id;
  row.classList.add('dragging');
  hideTip();
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', dragId);
});
document.addEventListener('dragend', () => {
  dragId = null;
  $$('.row.dragging').forEach((r) => r.classList.remove('dragging'));
  $$('.side-section.drop').forEach((s) => s.classList.remove('drop'));
});
document.addEventListener('dragover', (e) => {
  const sec = dragId && e.target.closest('#groups .side-section');
  $$('.side-section.drop').forEach((s) => s !== sec && s.classList.remove('drop'));
  if (!sec || sec.dataset.group === svc(dragId)?.cfg.group) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'move';
  sec.classList.add('drop');
});
document.addEventListener('drop', (e) => {
  const sec = dragId && e.target.closest('#groups .side-section');
  if (!sec) return;
  e.preventDefault();
  const id = dragId;
  sec.classList.remove('drop');
  moveService(id, sec.dataset.group);
});

// ---- tooltips ------------------------------------------------------------------
// `data-tip="Title|Body"` or `data-tip="Body"`; `@svc`, `@stack`, `@sentence` resolve live.
// Icon buttons fall back to their aria-label. Shown after a short delay, on hover or keyboard focus.

const TIP_SEL = '[data-tip], .icon-btn[aria-label]';
const tipEl = Object.assign(document.createElement('div'), { className: 'tip', role: 'tooltip' });
document.body.appendChild(tipEl);
const tip = { target: null, timer: 0, shown: false, x: 0, y: 0 };

function tipContent(el) {
  const raw = el.dataset.tip;
  const id = el.dataset.id || el.closest('[data-id]')?.dataset.id;
  if (raw === '@svc' || raw === '@sentence') {
    const s = svc(id);
    if (!s) return null;
    const body = sentence(s)[0] + (raw === '@svc' && s.cfg.description ? `\n${s.cfg.description}` : '');
    return raw === '@svc' ? [s.cfg.name, body] : [null, body];
  }
  if (raw === '@stack') {
    const p = S.profiles.find((x) => x.id === el.dataset.pid);
    if (!p) return null;
    const lines = p.services.map((sid) => `${UP.includes(svc(sid)?.rt.state) ? '●' : '○'}  ${name(sid)}`);
    return [p.name, `${p.description ? p.description + '\n' : ''}${lines.join('\n')}`];
  }
  if (raw) {
    const i = raw.indexOf('|');
    return i < 0 ? [null, raw] : [raw.slice(0, i), raw.slice(i + 1)];
  }
  const label = el.getAttribute('aria-label');
  return label ? [null, label] : null;
}

function placeTip(el) {
  const c = tipContent(el);
  if (!c) return hideTip();
  tipEl.innerHTML = c[0] ? `<b>${esc(c[0])}</b><span>${esc(c[1])}</span>` : esc(c[1]);
  const r = el.getBoundingClientRect();
  const w = tipEl.offsetWidth, h = tipEl.offsetHeight, pad = 8;
  let left = Math.min(Math.max(pad, r.left + r.width / 2 - w / 2), innerWidth - w - pad);
  let top = r.bottom + 6;
  if (top + h > innerHeight - pad) top = r.top - h - 6;
  tipEl.style.left = `${left}px`;
  tipEl.style.top = `${Math.max(pad, top)}px`;
  tipEl.classList.add('on');
  tip.shown = true;
}

function hideTip() {
  clearTimeout(tip.timer);
  tip.target = null;
  tip.shown = false;
  tipEl.classList.remove('on');
}

function armTip(el) {
  if (el === tip.target) return;
  hideTip();
  if (!el) return;
  tip.target = el;
  tip.timer = setTimeout(() => placeTip(el), 450);
}

// Re-renders replace hovered elements (meters every 3s, stats every 1s); keep the tip attached.
function refreshTip() {
  if (!tip.shown) return;
  if (!tip.target?.isConnected) {
    const el = document.elementFromPoint(tip.x, tip.y)?.closest(TIP_SEL);
    if (!el) return hideTip();
    tip.target = el;
  }
  placeTip(tip.target);
}

document.addEventListener('mousemove', (e) => { tip.x = e.clientX; tip.y = e.clientY; }, { passive: true });
document.addEventListener('mouseover', (e) => armTip(e.target.closest(TIP_SEL)));
document.addEventListener('mouseleave', hideTip);
document.addEventListener('mousedown', hideTip);
document.addEventListener('wheel', hideTip, { passive: true });
document.addEventListener('focusin', (e) => {
  const el = e.target.closest(TIP_SEL);
  if (el?.matches(':focus-visible')) armTip(el);
});
document.addEventListener('focusout', hideTip);

// ---- toasts & dialogs ----------------------------------------------------------

function toast(title, body, onClick) {
  const t = document.createElement('div');
  t.className = 'toast';
  t.innerHTML = `<b>${esc(title)}</b><span>${esc(body)}</span>`;
  t.onclick = () => { t.remove(); onClick?.(); };
  $('#toasts').appendChild(t);
  setTimeout(() => t.remove(), 9000);
  while ($('#toasts').childElementCount > 3) $('#toasts').firstElementChild.remove();
}

// ---- events (DOM) --------------------------------------------------------------

document.addEventListener('click', (e) => {
  const t = e.target;
  const menu = $('#menu');
  if (!t.closest('.menu-wrap')) { menu.hidden = true; $('#menuBtn').setAttribute('aria-expanded', 'false'); }

  const actBtn = t.closest('[data-act]');
  if (actBtn) {
    e.stopPropagation();
    const row = actBtn.closest('[data-id]');
    const id = actBtn.dataset.id || row?.dataset.id;
    let action = actBtn.dataset.act;
    if (action === 'toggle') action = ACTIVE.includes(svc(id)?.rt.state) ? 'stop' : 'start';
    act(id, action);
    return;
  }
  const pact = t.closest('[data-pact]');
  if (pact) {
    call('profile_action', { id: pact.closest('[data-pid]').dataset.pid, action: pact.dataset.pact }).catch(() => {});
    return;
  }
  const auto = t.closest('[data-autostart]');
  if (auto) { toggleAutostart(auto); return; }
  const sortBtn = t.closest('[data-sort]');
  if (sortBtn) {
    const key = sortBtn.dataset.sort;
    const { key: cur, dir } = S.sort;
    S.sort = cur !== key ? { key, dir: 'asc' } : dir === 'asc' ? { key, dir: 'desc' } : {};
    try { localStorage.setItem('kennel.sort', JSON.stringify(S.sort)); } catch { /* storage off */ }
    renderOverview();
    return;
  }
  const newAuto = t.closest('#newAutostart');
  if (newAuto) {
    newAuto.setAttribute('aria-checked', String(newAuto.getAttribute('aria-checked') !== 'true'));
    if ($('#form')) markDirty($('#form'));
    return;
  }
  const url = t.closest('[data-url]');
  if (url) { call('open_url', { url: url.dataset.url }).catch(() => {}); return; }
  const open = t.closest('[data-open]');
  if (open) { go('service', open.dataset.open, 'output'); return; }
  const row = t.closest('#groups .row');
  if (row) { go('service', row.dataset.id); return; }
  const nav = t.closest('.nav-item');
  if (nav) { go(nav.dataset.page); return; }
  const tab = t.closest('.tabs [data-tab]');
  if (tab) { go(S.view.page, S.view.id, tab.dataset.tab); return; }

  const opt = t.closest('[data-opt]');
  if (opt) {
    const k = opt.dataset.opt;
    if (k === 'clear') {
      const id = S.logView?.source;
      S.logs.set(id, []);
      S.all = S.all.filter((l) => l.id !== id);
      call('clear_logs', { id }).catch(() => {});
    } else {
      S.opts[k] = !S.opts[k];
      opt.setAttribute('aria-pressed', S.opts[k]);
      if (k !== 'problems') setPref(k, S.opts[k]);
      S.logView?.el.classList.toggle('no-time', !S.opts.time);
      S.logView?.el.classList.toggle('wrap', S.opts.wrap);
    }
    if (k === 'problems' || k === 'clear') renderLog();
    return;
  }
  const evf = t.closest('[data-evfilter]');
  if (evf) {
    S.opts.eventProblems = evf.dataset.evfilter === 'problems';
    const body = $('#tabBody');
    renderEventsInto(body, body.dataset.events === '*' ? null : body.dataset.events);
    return;
  }
  if (t.closest('#jump')) { S.stick = true; $('#jump').hidden = true; scrollSoon(); return; }
  if (t.closest('#addSvc')) { go('new'); return; }
  if (t.closest('#newStack')) { editStack(null); return; }
  const foldHead = t.closest('[data-fold] > .side-h');
  if (foldHead) { toggleFold(foldHead.parentElement); return; }
  if (t.closest('#menuBtn')) {
    menu.hidden = !menu.hidden;
    $('#menuBtn').setAttribute('aria-expanded', String(!menu.hidden));
    return;
  }
  const cmd = t.closest('[data-cmd]');
  if (cmd) {
    menu.hidden = true;
    const c = cmd.dataset.cmd;
    if (c === 'stop-all') {
      ask({ title: 'Stop all services?', body: 'Every service Kennel is running will be stopped. The watchdog won’t restart them.', ok: 'Stop all', danger: true })
        .then((yes) => yes && call('stop_all').catch(() => {}));
    }
    if (c === 'settings') openSettings();
    if (c === 'quit') {
      ask({ title: 'Quit Kennel?', body: 'Your services keep running in the background, but nothing restarts them after a crash until you open Kennel again. To stop them as well, use Stop all services first.', ok: 'Quit' })
        .then((yes) => yes && call('quit').catch(() => {}));
    }
    return;
  }
  if (t.id === 'discard') { S.dirty = false; renderService(); return; }
  if (t.id === 'delete') removeService(S.view.id);
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.target.matches('.row[data-id], .trow[data-open], [data-fold] > .side-h')) e.target.click();
  if (e.key === '/' && !/INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName) && $('#filter')) {
    e.preventDefault();
    $('#filter').focus();
  }
  if (e.key === 'Escape') $('#menu').hidden = true;
});

let filterTimer;
document.addEventListener('input', (e) => {
  if (e.target.id === 'filter') {
    clearTimeout(filterTimer);
    filterTimer = setTimeout(() => { S.opts.filter = e.target.value; renderLog(); }, 120);
    return;
  }
  const form = e.target.closest('#form');
  if (form) {
    syncForm(form);
    markDirty(form);
  }
});
document.addEventListener('change', async (e) => {
  // "New group…" in the Group dropdown: create it, then pick it; cancelling restores the old choice.
  if (e.target.matches('#form select[name="group"]')) {
    const sel = e.target;
    if (sel.value === '__new__') {
      sel.value = sel.dataset.prev;
      const g = await newGroup();
      if (!g) return;
      sel.querySelector('option[value="__new__"]').before(new Option(g.name, g.id));
      sel.value = g.id;
    }
    sel.dataset.prev = sel.value;
  }
  const form = e.target.closest('#form');
  if (form) {
    syncForm(form);
    markDirty(form);
  }
});

function markDirty(form) {
  S.dirty = true;
  if (form.dataset.isNew) return; // its bar with "Create service" is always visible
  $('#savebar').hidden = false;
  renderCmd();
}

document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
    e.preventDefault();
    const form = $('#form');
    if (form && (S.dirty || form.dataset.isNew)) form.requestSubmit();
  }
});
document.addEventListener('submit', async (e) => {
  // Not e.target.id: the new-service form has a field named "id", which hides the form's own id property.
  if (!e.target.matches('#form')) return;
  e.preventDefault();
  const form = e.target;
  const isNew = !!form.dataset.isNew;
  const cfg = collectForm(form);
  const msg = $('#saveMsg');
  try {
    await invoke('save_service', { cfg, create: isNew });
    S.dirty = false;
    if (isNew) {
      S.services.set(cfg.id, { cfg, rt: { state: 'stopped', restarts: 0, runs: 0, recentCrashes: 0 } });
      buildSide();
      go('service', cfg.id, 'output');
    } else {
      // Reflect the save immediately; the backend's snapshot confirms it a moment later.
      const s = svc(S.view.id);
      if (s) {
        // The backend's snapshot may now look unchanged, so redraw what depends on name/group here.
        const moved = s.cfg.group !== cfg.group || s.cfg.name !== cfg.name;
        s.cfg = cfg;
        if (moved) { buildSide(); renderCmd(); }
      }
      $('#savebar').hidden = true;
      msg.textContent = 'Unsaved changes.';
      msg.classList.remove('err');
      renderTitle();
      renderCmd();
    }
  } catch (err) {
    msg.textContent = String(err);
    msg.classList.add('err');
    toast('Not saved', String(err));
  }
});

// ---- live updates --------------------------------------------------------------

let overviewQueued = false;
function refreshOverviewSoon() {
  if (overviewQueued || S.view.page !== 'overview') return;
  overviewQueued = true;
  setTimeout(() => {
    overviewQueued = false;
    if (S.view.page !== 'overview') return;
    const scroll = $('.page')?.scrollTop || 0;
    renderOverview();
    const p = $('.page');
    if (p) p.scrollTop = scroll;
  }, 250);
}

function onService(snap) {
  const id = snap.cfg.id;
  const prev = svc(id);
  S.services.set(id, snap);
  if (!prev || prev.cfg.name !== snap.cfg.name || prev.cfg.group !== snap.cfg.group) buildSide();
  else updateSide();
  const cfgChanged = !prev || JSON.stringify(prev.cfg) !== JSON.stringify(snap.cfg);
  if (!prev || prev.rt.state !== snap.rt.state || cfgChanged) refreshOverviewSoon();
  if (S.view.page === 'service' && S.view.id === id) {
    // The title row is keyed on state and config, so a saved rename/URL change shows immediately.
    if ($('#titleRow')?.dataset.key !== titleKey(snap)) renderTitle();
    if (cfgChanged) renderCmd();
    const groupSelect = $('#form select[name="group"]');
    if (groupSelect && prev && prev.cfg.group !== snap.cfg.group) groupSelect.value = snap.cfg.group;
    renderLive();
  }
}

function onEvent(ev) {
  S.events.push(ev);
  if (S.events.length > 600) S.events.shift();
  if (ev.level !== 'info' && S.view.page !== 'activity') S.unseen++;
  const body = $('#tabBody');
  if (body?.dataset.events && (body.dataset.events === '*' || body.dataset.events === ev.id)) {
    renderEventsInto(body, body.dataset.events === '*' ? null : body.dataset.events);
  }
  updateSide();
}

// Once a second: refresh durations and countdowns without touching structure.
setInterval(() => {
  updateSide();
  renderLive();
  for (const el of $$('[data-since]')) el.textContent = dur(Date.now() - Number(el.dataset.since));
  for (const el of $$('[data-live]')) {
    const s = svc(el.dataset.id);
    if (!s) continue;
    if (el.dataset.live === 'short') {
      const [text, cls] = statusShort(s);
      el.textContent = text;
      el.className = 'st ' + cls;
    } else el.textContent = sentence(s)[0];
  }
  refreshTip();
}, 1000);

async function boot() {
  if (!S.build) {
    // Name and version are in the window title ("Kennel v0.5.0 — by askit.fun") and in About.
    S.build = await invoke('build_info').catch(() => null);
    S.version = S.build?.version || '';
  }
  const ov = await invoke('overview');
  document.title = S.build?.title || 'Kennel';
  S.groups = ov.groups;
  S.profiles = ov.profiles;
  S.services = new Map(ov.services.map((s) => [s.cfg.id, s]));
  S.events = ov.events;
  S.configPath = ov.configPath;
  S.all = []; S.logs.clear(); S.backlog.clear();
  for (const l of await invoke('logs', { n: 3000 })) {
    if (!S.logs.has(l.id)) S.logs.set(l.id, []);
    S.logs.get(l.id).push(l);
    S.all.push(l);
  }
  buildSide();
  renderSys(await invoke('system_stats'));
  if (S.view.page === 'service' && !svc(S.view.id)) S.view = { page: 'overview' };
  renderMain();
  updateSide();
}

listen('service', onService);
listen('logs', (batch) => { for (const l of batch) addLine(l); });
listen('event', onEvent);
listen('system', renderSys);
listen('reload', () => { S.dirty = false; boot(); });
// services.json was edited outside Kennel: take the new list, but leave a form being edited alone.
listen('config', async () => {
  const ov = await invoke('overview');
  S.groups = ov.groups;
  S.profiles = ov.profiles;
  S.services = new Map(ov.services.map((s) => [s.cfg.id, s]));
  buildSide();
  const gone = S.view.page === 'service' && !svc(S.view.id);
  if (gone) S.view = { page: 'overview' };
  if (gone || !S.dirty) renderMain();
});
listen('autostart', setAutostart);
listen('profiles', (profiles) => {
  S.profiles = profiles;
  buildSide();
  if (S.view.page === 'overview') renderOverview();
});
listen('groups', (groups) => {
  S.groups = groups;
  buildSide();
  if (S.view.page === 'overview') renderOverview();
  else if (S.view.page === 'service') { const c = $('.crumb'); if (c) c.textContent = groupName(svc(S.view.id)?.cfg.group); }
});
boot();

// Keeps the Settings dialog in step when "Start with Windows" is toggled from the tray.
function setAutostart(on) {
  $('[data-set="winstart"]')?.setAttribute('aria-checked', String(!!on));
}

// ---- general settings ------------------------------------------------------------
// App-wide switches and where Kennel keeps its files. Per-service settings live on each service.

function switchRow(key, on, label, desc = '') {
  return `<button class="switch-row" role="switch" aria-checked="${!!on}" data-set="${esc(key)}">
    <span><b>${esc(label)}</b>${desc ? `<small>${esc(desc)}</small>` : ''}</span></button>`;
}

async function openSettings() {
  closeCtx();
  hideTip();
  if ($('.settings-dlg')) return;
  const [winStart, notify, upd, theme] = await Promise.all([
    invoke('get_autostart').catch(() => false),
    invoke('get_notify').catch(() => true),
    invoke('update_status').catch(() => null),
    invoke('get_theme').catch(() => 'system'),
  ]);
  const prevFocus = document.activeElement;
  const wrap = document.createElement('div');
  wrap.className = 'backdrop';
  wrap.innerHTML = `<div class="dialog settings-dlg" role="dialog" aria-modal="true" aria-labelledby="setTitle">
    <h2 id="setTitle">Settings</h2>
    <section class="set-sec">
      <h3>Kennel</h3>
      ${switchRow('winstart', winStart, 'Start with Windows', 'Opens quietly in the tray when you sign in.')}
      ${switchRow('notify', notify, 'Crash notifications', 'A Windows notification when a service crashes or hangs, saying what Kennel does about it.')}
    </section>
    <section class="set-sec">
      <h3>Appearance</h3>
      <div class="set-file"><span><b>Theme</b><small>System follows Windows’ light or dark setting.</small></span>
        ${seg('theme', theme, [['system', 'System'], ['light', 'Light'], ['dark', 'Dark']])}</div>
    </section>
    <section class="set-sec">
      <h3>Files</h3>
      <div class="set-file"><span><b>Config</b><code>${esc(S.configPath)}</code></span><button class="btn" data-set="reveal-config">Open folder</button></div>
      <div class="set-file"><span><b>Logs</b><small>One file per service, rotated at 5 MB.</small></span><button class="btn" data-set="reveal-logs">Open folder</button></div>
    </section>
    <section class="set-sec">
      <h3>About</h3>
      <div class="set-file"><span><b>${esc(buildLabel())}</b><small>Free, with no ads and no tracking. By <button class="link" data-set="askit">askit.fun</button>.</small></span><button class="btn" data-set="support">Support Kennel</button></div>
      <div class="set-file"><span><b>Updates</b><small>${esc(upd?.available ? `Kennel ${upd.available.version} is available.` : 'Kennel asks before installing anything.')}</small></span><button class="btn" data-set="updates">Check now</button></div>
      ${switchRow('autoupdate', upd?.autoCheck ?? true, 'Look for updates', 'Checks Kennel’s GitHub releases once a day. Nothing is installed unless you say so.')}
    </section>
    <div class="row-btns"><button class="btn primary" data-set="close">Done</button></div>
  </div>`;
  document.body.appendChild(wrap);
  const close = () => {
    wrap.remove();
    document.removeEventListener('keydown', onKey, true);
    prevFocus?.focus?.({ preventScroll: true });
  };
  const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } };
  document.addEventListener('keydown', onKey, true);
  wrap.addEventListener('mousedown', (e) => { if (e.target === wrap) close(); });
  wrap.addEventListener('change', (e) => {
    if (e.target.name === 'theme') setTheme(e.target.value);
  });
  wrap.addEventListener('click', (e) => {
    const b = e.target.closest('[data-set]');
    if (!b) return;
    e.stopPropagation();
    const key = b.dataset.set;
    const on = b.getAttribute('aria-checked') !== 'true';
    if (key === 'close') return close();
    if (key === 'support') return openSupportPage();
    if (key === 'askit') return openAskit();
    // The updater window takes over from Settings rather than stacking on it.
    if (key === 'updates') { close(); return openUpdater({ checkNow: true }); }
    if (key === 'autoupdate') return call('set_update_auto_check', { on }).then((v) => b.setAttribute('aria-checked', String(!!v))).catch(() => {});
    if (key === 'reveal-config' || key === 'reveal-logs') return call('reveal', { what: key.slice(7) }).catch(() => {});
    if (key === 'winstart') return call('set_autostart', { on }).then(setAutostart).catch(() => {});
    if (key === 'notify') return call('set_notify', { on }).then((v) => b.setAttribute('aria-checked', String(!!v))).catch(() => {});
  });
  $('[data-set]', wrap).focus();
}
