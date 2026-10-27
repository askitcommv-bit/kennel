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
  view: loadView(),
  logView: null,          // { source: id | '*', el }
  stick: true,
  nodes: new Map(),
  opts: { time: pref('time', true), wrap: pref('wrap', false), problems: false, filter: '' },
  dirty: false,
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
function loadView() { try { return JSON.parse(localStorage.getItem('kennel.view')) || { page: 'overview' }; } catch { return { page: 'overview' }; } }
function saveView() { try { localStorage.setItem('kennel.view', JSON.stringify(S.view)); } catch { /* storage off */ } }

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
    case 'backoff': return [`retry ${dur(rt.nextStartAt - Date.now())}`, 'warn'];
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
      let t = `Running for ${dur(now - rt.startedAt)}`;
      if (h && cfg.health.type !== 'none') t += h.ok ? `, healthy (${h.ms} ms)` : `, but the last health check failed (${h.error})`;
      return [t + '.', h && !h.ok ? 'warn' : ''];
    }
    case 'idle': return [`Between runs. Next run in ${dur(rt.nextStartAt - now)}; ${plural(rt.runs, 'run')} completed.`, ''];
    case 'starting': return [`Starting for ${dur(now - rt.startedAt)}. ${rt.note || ''}`, ''];
    case 'waiting': return [`${rt.note || 'Waiting for dependencies'}.`, ''];
    case 'stopping': return [rt.note === 'Restarting' ? 'Restarting…' : 'Stopping…', ''];
    case 'backoff': return [`Crashed. The watchdog restarts it in ${dur(rt.nextStartAt - now)}.`, 'warn'];
    case 'unhealthy': return [`${rt.note || 'Health checks are failing'}.`, 'warn'];
    case 'failed': return [`${rt.note} Fix the cause, then reset.`, 'bad'];
    case 'crashed': return [`Exited with code ${rt.lastExit?.code} ${ago(rt.lastExit?.at)}. The watchdog doesn't restart this service.`, 'bad'];
    case 'exited': return [`Finished with code ${rt.lastExit?.code} ${ago(rt.lastExit?.at)}.`, ''];
    case 'external': return [`Port ${cfg.port} is in use by a process Kennel didn't start, probably an old batch window. Close it, then start the service here.`, ''];
    default: return [rt.lastExit ? `Stopped ${ago(rt.lastExit.at)}.` : 'Not running.', ''];
  }
}

function watchdogLabel(w) {
  return { always: 'Always restart', 'on-failure': 'Restart on failure', loop: `Loop every ${secs(w.loopDelaySec)}`, never: 'Off' }[w.mode];
}

function explainWatchdog(w) {
  const giveUp = w.maxRestarts > 0
    ? `It gives up after <b>${plural(w.maxRestarts, 'crash', 'crashes')}</b> within <b>${dur(w.windowSec * 1000)}</b> and asks you to look.`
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

function groupsInUse() {
  const list = [...S.groups];
  const known = new Set(list.map((g) => g.id));
  for (const s of S.services.values()) {
    if (!known.has(s.cfg.group)) { list.push({ id: s.cfg.group, name: s.cfg.group || 'Other' }); known.add(s.cfg.group); }
  }
  return list.filter((g) => [...S.services.values()].some((s) => s.cfg.group === g.id));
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

  $('#groups').innerHTML = groupsInUse().map((g) => `
    <section class="side-section" data-group="${esc(g.id)}">
      <h3 class="side-h" data-group="${esc(g.id)}" data-tip="${esc(g.name)}|Right-click to rename. Drag services here to move them.">${esc(g.name)}</h3>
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
  updateSide();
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
  $$('.nav-item').forEach((b) => b.classList.toggle('sel', b.dataset.page === S.view.page));
  const unseen = $('#navUnseen');
  unseen.hidden = !S.unseen;
  unseen.textContent = S.unseen;
}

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
  if (S.dirty && !(await ask({ title: 'Discard unsaved changes?', body: 'Your edits to this service haven’t been saved.', ok: 'Discard', danger: true }))) return;
  S.dirty = false;
  const tabs = { service: ['output', 'activity', 'settings'], activity: ['events', 'output'] }[page];
  if (tabs && !tabs.includes(tab)) tab = page === 'service' ? S.lastSvcTab || 'output' : S.lastActTab || 'events';
  if (page === 'service') S.lastSvcTab = tab;
  if (page === 'activity') { S.lastActTab = tab; S.unseen = 0; }
  S.view = { page, id, tab };
  if (page === 'service' && !svc(id)) S.view = { page: 'overview' };
  saveView();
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
        <div class="trow thead"><span>Service</span><span>Status</span><span>Uptime</span><span>Restarts</span><span></span></div>
        ${items.map(overviewRow).join('')}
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

function statusShort(s) {
  const { rt, cfg } = s;
  const h = rt.health;
  switch (rt.state) {
    case 'running':
      if (cfg.watchdog.mode === 'loop') return [`Run ${rt.runs + 1}`, ''];
      if (h && cfg.health.type !== 'none') return h.ok ? [`Healthy · ${h.ms} ms`, ''] : [`Check failed · ${h.error}`, 'warn'];
      return [cfg.port ? `Running on :${cfg.port}` : 'Running', ''];
    case 'idle': return [`Next run in ${dur(rt.nextStartAt - Date.now())}`, ''];
    case 'starting': return ['Starting…', ''];
    case 'waiting': return [rt.note || 'Waiting', ''];
    case 'stopping': return [rt.note === 'Restarting' ? 'Restarting…' : 'Stopping…', ''];
    case 'backoff': return [`Restarting in ${dur(rt.nextStartAt - Date.now())}`, 'warn'];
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
      <div class="cmdline" data-tip="${esc(`Command|${s.cfg.command}${s.cfg.cwd ? `\nRuns in ${s.cfg.cwd}` : ''}`)}">${s.cfg.cwd ? esc(s.cfg.cwd) + '&gt; ' : '&gt; '}${esc(s.cfg.command)}</div>
    </div>
    <nav class="tabs" role="tablist">
      ${['output', 'activity', 'settings'].map((t) => `<button role="tab" data-tab="${t}" class="${t === tab ? 'sel' : ''}">${t[0].toUpperCase() + t.slice(1)}</button>`).join('')}
    </nav>
    <div class="fill-body ${tab === 'output' ? '' : 'scroll'}" id="tabBody"></div>
  </div>`;
  renderTitle();
  renderLive();
  const body = $('#tabBody');
  if (tab === 'output') mountLog(body, s.cfg.id);
  else if (tab === 'activity') renderEventsInto(body, s.cfg.id);
  else renderForm(body, s);
  loadBacklog(s.cfg.id);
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
    <div class="actions">
      ${cfg.url ? `<button class="btn quiet" data-url="${esc(cfg.url)}" data-tip="Open ${esc(cfg.url)} in your browser">${ICON.ext} Open</button>` : ''}
      ${resettable ? `<button class="btn quiet" data-act="reset" data-id="${esc(cfg.id)}" data-tip="Reset|Clears the crash history so the watchdog starts counting from zero">Reset</button>` : ''}
      <button class="btn" data-act="restart" data-id="${esc(cfg.id)}" data-tip="Restart|Stops the process tree and starts it again">Restart</button>
      ${active
        ? `<button class="btn" data-act="stop" data-id="${esc(cfg.id)}" data-tip="Stop|Ends the process and everything it started. The watchdog won't bring it back.">Stop</button>`
        : `<button class="btn primary" data-act="start" data-id="${esc(cfg.id)}" data-tip="Start|Starts its dependencies first, then this service">Start</button>`}
    </div>`;
  el.dataset.key = `${rt.state}|${resettable}`;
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
    const what = cfg.health.type === 'http' ? `GET ${cfg.health.url}` : `port ${cfg.health.port || cfg.port}`;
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
    <h1>New service</h1>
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
        <label class="field"><span>Group</span><select name="group">${S.groups.map((g) => `<option value="${esc(g.id)}" ${g.id === c.group ? 'selected' : ''}>${esc(g.name)}</option>`).join('')}</select></label>
        ${input('Command', 'command', c.command, { span: true, mono: true, ph: 'php -S 0.0.0.0:8000' })}
        ${input('Working directory', 'cwd', c.cwd, { span: true, mono: true, ph: 'Defaults to the Kennel folder' })}
        ${input('Port', 'port', c.port, { type: 'number', step: 1, hint: 'Checked before starting so it never runs twice' })}
        ${input('Link', 'url', c.url, { ph: 'http://localhost:8000', hint: 'Shown as an Open button' })}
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
        ${input('URL', 'health.url', h.url, { span: true, mono: true, ph: 'http://127.0.0.1:8188/system_stats', show: 'http' })}
        ${input('Port', 'health.port', h.port, { type: 'number', step: 1, ph: c.port ? `${c.port} (service port)` : '', show: 'tcp' })}
        ${input('Check every', 'health.intervalSec', h.intervalSec, { type: 'number', unit: 's', show: 'tcp http' })}
        ${input('Time out after', 'health.timeoutMs', h.timeoutMs, { type: 'number', step: 1, unit: 'ms', show: 'tcp http' })}
        ${input('Startup grace', 'health.startupGraceSec', h.startupGraceSec, { type: 'number', unit: 's', show: 'tcp http', hint: 'For model loading and similar' })}
        ${input('Act after', 'health.failuresBeforeRestart', h.failuresBeforeRestart, { type: 'number', step: 1, unit: 'fails', show: 'tcp http' })}
        <label class="check span" data-show="tcp http"><input type="checkbox" name="health.restartOnUnhealthy" ${h.restartOnUnhealthy ? 'checked' : ''}> Restart the service when it's unhealthy</label>
      </div>
    </section>

    <details class="adv">
      <summary>Advanced <small>Startup order, readiness, autostart</small></summary>
      <div class="grid">
        <div class="field span"><span>Start these first and wait until they're up</span>
          <div class="deps">${others.length ? others.map((o) => `<label class="check"><input type="checkbox" name="dep" value="${esc(o.cfg.id)}" ${(c.dependsOn || []).includes(o.cfg.id) ? 'checked' : ''}> ${esc(o.cfg.name)}</label>`).join('') : '<small>No other services yet.</small>'}</div>
        </div>
        ${input('Ready when output matches', 'readyPattern', c.readyPattern, { mono: true, ph: 'remote forward success', hint: 'Regular expression; until then it shows as starting' })}
        ${input('Wait for dependencies up to', 'watchdog.depsTimeoutSec', w.depsTimeoutSec, { type: 'number', unit: 's' })}
        ${input('Counts as stable after', 'watchdog.stableAfterSec', w.stableAfterSec, { type: 'number', unit: 's', hint: 'Resets the retry wait' })}
        <label class="check span"><input type="checkbox" name="autostart" ${c.autostart ? 'checked' : ''}> Start automatically when Kennel opens</label>
      </div>
    </details>

    <div class="savebar" id="savebar" ${isNew ? '' : 'hidden'}>
      <span class="msg" id="saveMsg">${isNew ? 'Not saved yet.' : 'Unsaved changes.'}</span>
      ${isNew ? '' : '<button type="button" class="btn quiet" id="discard">Discard</button>'}
      <button type="submit" class="btn primary">${isNew ? 'Create service' : 'Save changes'}</button>
    </div>
    ${isNew ? '' : `<div class="danger-zone"><span>Saved to ${esc(S.configPath || 'services.json')}</span><span class="spacer" style="flex:1"></span><button type="button" class="btn quiet danger" id="delete">Delete service</button></div>`}
  </form>`;
  const form = $('#form', el);
  form.dataset.isNew = isNew ? '1' : '';
  syncForm(form);
}

function syncForm(form) {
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
  if (isNew && !out.id && out.name) out.id = out.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return out;
}

// ---- dialog ----------------------------------------------------------------------
// ask({ title, body, ok, danger, input, validate }) → true | entered text | null (cancelled)

function ask({ title, body = '', ok = 'OK', danger = false, input = null, validate = null }) {
  return new Promise((resolve) => {
    hideTip();
    closeCtx();
    const prevFocus = document.activeElement;
    const wrap = document.createElement('div');
    wrap.className = 'backdrop';
    wrap.innerHTML = `<div class="dialog" role="dialog" aria-modal="true" aria-labelledby="dlgTitle">
      <h2 id="dlgTitle">${esc(title)}</h2>
      ${body ? `<p>${body}</p>` : ''}
      ${input ? `<label class="field"><span>${esc(input.label || '')}</span><input id="dlgInput" value="${esc(input.value || '')}" spellcheck="false"></label><div class="err" id="dlgErr" hidden></div>` : ''}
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
    const submit = () => {
      if (!field) return done(true);
      const v = field.value.trim();
      const err = validate ? validate(v) : (v ? null : 'This can’t be empty');
      if (err) { const e = $('#dlgErr', wrap); e.textContent = err; e.hidden = false; field.focus(); return; }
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
    if (field) { field.focus(); field.select(); } else $('[data-dlg="ok"]', wrap).focus();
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
  const portNote = s.cfg.port
    ? ` It uses port ${s.cfg.port} like the original, so change that in Settings before running both.`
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
    ]);
    return;
  }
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
    if (c === 'reveal-config') call('reveal', { what: 'config' }).catch(() => {});
    if (c === 'reveal-logs') call('reveal', { what: 'logs' }).catch(() => {});
    if (c === 'autostart') {
      const on = cmd.getAttribute('aria-checked') !== 'true';
      call('set_autostart', { on }).then(setAutostart).catch(() => {});
    }
    if (c === 'notify') {
      const on = cmd.getAttribute('aria-checked') !== 'true';
      call('set_notify', { on }).then((v) => cmd.setAttribute('aria-checked', String(!!v))).catch(() => {});
    }
    if (c === 'quit') {
      ask({ title: 'Quit Kennel?', body: 'All services are stopped first. To keep them running, close the window instead; Kennel stays in the tray.', ok: 'Quit', danger: true })
        .then((yes) => yes && call('quit').catch(() => {}));
    }
    return;
  }
  if (t.id === 'discard') { S.dirty = false; renderService(); return; }
  if (t.id === 'delete') {
    const id = S.view.id;
    ask({ title: `Delete ${name(id)}?`, body: 'It will be stopped and removed from the config. Its log file stays on disk.', ok: 'Delete', danger: true })
      .then((yes) => yes && call('delete_service', { id }).then(() => { S.dirty = false; go('overview'); }).catch(() => {}));
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.target.matches('.row[data-id], .trow[data-open]')) e.target.click();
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
    if (!form.dataset.isNew) { S.dirty = true; $('#savebar').hidden = false; }
  }
});
document.addEventListener('change', (e) => {
  const form = e.target.closest('#form');
  if (form) {
    syncForm(form);
    if (!form.dataset.isNew) { S.dirty = true; $('#savebar').hidden = false; }
  }
});
document.addEventListener('submit', async (e) => {
  if (e.target.id !== 'form') return;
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
      $('#savebar').hidden = true;
    }
  } catch (err) {
    msg.textContent = String(err);
    msg.classList.add('err');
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
  if (!prev || prev.rt.state !== snap.rt.state || prev.cfg.group !== snap.cfg.group) refreshOverviewSoon();
  if (prev && prev.cfg.group !== snap.cfg.group && S.view.page === 'service' && S.view.id === id) {
    const crumb = $('.crumb');
    if (crumb) crumb.textContent = groupName(snap.cfg.group);
  }
  if (S.view.page === 'service' && S.view.id === id) {
    const key = `${snap.rt.state}|${['failed', 'crashed', 'external'].includes(snap.rt.state) || snap.rt.recentCrashes > 0}`;
    if ($('#titleRow')?.dataset.key !== key) renderTitle();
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
  const ov = await invoke('overview');
  document.title = ov.appName;
  $('#appName').textContent = ov.appName;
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
listen('autostart', setAutostart);
listen('groups', (groups) => {
  S.groups = groups;
  buildSide();
  if (S.view.page === 'overview') renderOverview();
  else if (S.view.page === 'service') { const c = $('.crumb'); if (c) c.textContent = groupName(svc(S.view.id)?.cfg.group); }
});
boot();
invoke('get_autostart').then(setAutostart).catch(() => {});
invoke('get_notify').then((on) => $('[data-cmd="notify"]')?.setAttribute('aria-checked', String(!!on))).catch(() => {});

function setAutostart(on) {
  $('[data-cmd="autostart"]')?.setAttribute('aria-checked', String(!!on));
}
