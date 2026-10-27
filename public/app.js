'use strict';

const $ = (s, el = document) => el.querySelector(s);
const MAX_LINES = 4000;
const MAX_DOM = 2500;

const S = {
  groups: [],
  profiles: [],
  services: new Map(),   // id -> snapshot {cfg, rt}
  order: [],
  logs: new Map(),       // id -> lines
  all: [],               // merged lines
  backlog: new Set(),    // ids whose full history has been fetched
  events: [],
  sel: localGet('sel') || '*',
  tab: 'logs',
  unseen: 0,
  stick: true,
  nodes: new Map(),      // line n -> element in the current view
};

const STATE_COLOR = {
  running: 'var(--run)', idle: 'var(--idle)', starting: 'var(--start)', waiting: 'var(--start)', stopping: 'var(--start)',
  backoff: 'var(--warn)', unhealthy: 'var(--warn)', failed: 'var(--bad)', crashed: 'var(--bad)',
  external: 'var(--ext)', exited: 'var(--faint)', stopped: 'var(--off)',
};
const STATE_LABEL = { external: 'running outside', backoff: 'restarting', idle: 'loop · waiting' };
const ACTIVE = ['running', 'idle', 'starting', 'waiting', 'backoff', 'unhealthy', 'stopping'];
const PROBLEM = /\b(error|exception|traceback|fatal|failed|panic)\b/i;

const ICON = {
  play: '<svg viewBox="0 0 24 24"><path d="M7 4v16l13-8z"/></svg>',
  stop: '<svg viewBox="0 0 24 24"><rect x="6" y="6" width="12" height="12" rx="1.5"/></svg>',
  restart: '<svg viewBox="0 0 24 24"><path d="M3 12a9 9 0 1 0 3-6.7"/><path d="M3 4v5h5"/></svg>',
};

// ---- helpers ---------------------------------------------------------------

function localGet(k) { try { return localStorage.getItem('kennel.' + k); } catch { return null; } }
function localSet(k, v) { try { localStorage.setItem('kennel.' + k, v); } catch { /* private mode */ } }
function esc(s) { return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function dur(ms) {
  if (ms == null || ms < 0) return '–';
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`;
  return `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h`;
}
function ago(t) { return t ? dur(Date.now() - t) + ' ago' : '–'; }
function clock(t) { return new Date(t).toLocaleTimeString([], { hour12: false }); }
function hue(id) { let h = 0; for (const c of id) h = (h * 31 + c.charCodeAt(0)) % 360; return `hsl(${h} 62% 66%)`; }
function name(id) { return S.services.get(id)?.cfg.name || id || 'Kennel'; }

async function api(method, url, body) {
  const res = await fetch('/api/' + url, {
    method,
    headers: { 'X-Kennel': '1', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

function ansi(text) {
  let out = '';
  let open = 0;
  let last = 0;
  const re = /\x1b\[([0-9;]*)m/g;
  let m;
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

// ---- log store -------------------------------------------------------------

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
  if ((S.sel === '*' || S.sel === line.id) && S.tab === 'logs' && passes(line)) appendNode(line);
}

function replaceIn(arr, line) {
  for (let i = arr.length - 1; i >= Math.max(0, arr.length - 50); i--) {
    if (arr[i].n === line.rep) { arr[i] = line; return; }
  }
}

function viewLines() { return S.sel === '*' ? S.all : S.logs.get(S.sel) || []; }

function passes(line) {
  const f = $('#filter').value.trim().toLowerCase();
  if ($('#optErr').checked && !(line.s === 'sys' ? /warn|error|✖|gave up/i.test(line.x) : PROBLEM.test(line.x))) return false;
  return !f || line.x.toLowerCase().includes(f);
}

function lineNode(line) {
  const d = document.createElement('div');
  let cls = 'ln';
  if (line.s === 'sys') {
    cls += ' sys';
    if (/gave up|error|failed/i.test(line.x)) cls += ' error';
    else if (/✖|warn|not starting|failing/i.test(line.x)) cls += ' warn';
  } else if (PROBLEM.test(line.x)) cls += ' prob';
  d.className = cls;
  const src = S.sel === '*' ? `<span class="src" style="--c:${hue(line.id)}">${esc(name(line.id))}</span>` : '';
  d.innerHTML = `<span class="ts">${clock(line.t)}</span>${src}<span class="tx">${ansi(line.x)}</span>`;
  return d;
}

function appendNode(line) {
  const log = $('#log');
  log.querySelector('.log-empty')?.remove();
  const node = lineNode(line);
  log.appendChild(node);
  S.nodes.set(line.n, node);
  while (log.childElementCount > MAX_DOM) {
    const first = log.firstElementChild;
    first.remove();
  }
  if (S.stick) scheduleScroll();
  else $('#jump').hidden = false;
}

let scrollQueued = false;
function scheduleScroll() {
  if (scrollQueued) return;
  scrollQueued = true;
  requestAnimationFrame(() => { scrollQueued = false; const l = $('#log'); l.scrollTop = l.scrollHeight; });
}

function renderLog() {
  const log = $('#log');
  S.nodes.clear();
  const lines = viewLines().filter(passes).slice(-MAX_DOM);
  const frag = document.createDocumentFragment();
  for (const l of lines) { const n = lineNode(l); S.nodes.set(l.n, n); frag.appendChild(n); }
  log.replaceChildren(frag);
  if (!lines.length) {
    const svc = S.services.get(S.sel);
    const msg = S.sel === '*' ? 'No output yet. Start a service or a profile.' : svc?.rt.state === 'external'
      ? 'This service is running in a window Kennel didn\'t start, so its output isn\'t captured here. Close that window and start it from Kennel.'
      : 'No output yet.';
    log.innerHTML = `<div class="log-empty">${esc(msg)}</div>`;
  }
  S.stick = true;
  $('#jump').hidden = true;
  scheduleScroll();
}

async function loadBacklog(id) {
  if (id === '*' || S.backlog.has(id)) return;
  S.backlog.add(id);
  const lines = await api('GET', `services/${id}/logs`);
  const maxN = lines.length ? lines[lines.length - 1].n : 0;
  const live = (S.logs.get(id) || []).filter((l) => l.n > maxN);
  S.logs.set(id, [...lines, ...live].slice(-MAX_LINES));
  if (S.sel === id) renderLog();
}

// ---- sidebar ---------------------------------------------------------------

function buildSidebar() {
  const box = $('#groups');
  box.innerHTML = '';
  const groups = [...S.groups];
  const known = new Set(groups.map((g) => g.id));
  for (const s of S.services.values()) if (!known.has(s.cfg.group)) { groups.push({ id: s.cfg.group, name: s.cfg.group || 'Other' }); known.add(s.cfg.group); }
  S.order = [];
  for (const g of groups) {
    const svcs = [...S.services.values()].filter((s) => s.cfg.group === g.id);
    if (!svcs.length) continue;
    const title = document.createElement('div');
    title.className = 'group-title';
    title.innerHTML = `<span>${esc(g.name)}</span><span data-gcount="${esc(g.id)}"></span>`;
    box.appendChild(title);
    for (const s of svcs) {
      S.order.push(s.cfg.id);
      const row = document.createElement('div');
      row.className = 'svc-row';
      row.dataset.id = s.cfg.id;
      row.setAttribute('role', 'button');
      row.tabIndex = 0;
      row.innerHTML = `
        <span class="dot"></span>
        <span class="svc-main"><span class="svc-name">${esc(s.cfg.name)}</span><span class="svc-meta"></span></span>
        <span class="chip" hidden></span>
        <span class="svc-acts">
          <button class="icon-btn" data-act="toggle"></button>
          <button class="icon-btn" data-act="restart" title="Restart">${ICON.restart}</button>
        </span>`;
      box.appendChild(row);
      updateRow(s.cfg.id);
    }
  }
  markSelected();
}

function meta(s) {
  const { rt, cfg } = s;
  const now = Date.now();
  const port = cfg.port ? ` · :${cfg.port}` : '';
  switch (rt.state) {
    case 'running': {
      if (cfg.watchdog.mode === 'loop') return `loop · run #${rt.runs + 1} · ${dur(now - rt.startedAt)}`;
      const h = rt.health ? (rt.health.ok ? ` · ${rt.health.ms}ms` : ` · ⚠ ${rt.health.error}`) : '';
      return `up ${dur(now - rt.startedAt)}${port}${h}`;
    }
    case 'idle': return `loop · ${rt.runs} runs · next in ${dur(rt.nextStartAt - now)}`;
    case 'starting': return `starting… ${dur(now - rt.startedAt)}`;
    case 'waiting': return rt.note || 'waiting for dependencies';
    case 'stopping': return rt.note || 'stopping…';
    case 'backoff': return `restart in ${dur(rt.nextStartAt - now)} · ${rt.recentCrashes} recent crash${rt.recentCrashes === 1 ? '' : 'es'}`;
    case 'unhealthy': return `unhealthy · ${rt.health?.error || ''}`;
    case 'failed': return 'watchdog gave up — needs attention';
    case 'crashed': return `crashed (exit ${rt.lastExit?.code}) ${ago(rt.lastExit?.at)}`;
    case 'external': return `running outside Kennel${port}`;
    case 'exited': return `exited ${ago(rt.lastExit?.at)}`;
    default: return rt.lastExit ? `stopped ${ago(rt.lastExit.at)}` : `stopped${port}`;
  }
}

function updateRow(id) {
  const s = S.services.get(id);
  const row = document.querySelector(`.svc-row[data-id="${CSS.escape(id)}"]`);
  if (!s || !row) return;
  row.querySelector('.dot').dataset.s = s.rt.state;
  row.querySelector('.svc-meta').textContent = meta(s);
  const chip = row.querySelector('.chip');
  chip.hidden = !s.rt.restarts;
  chip.textContent = `↻${s.rt.restarts}`;
  chip.title = `${s.rt.restarts} watchdog/manual restarts this session`;
  const t = row.querySelector('[data-act="toggle"]');
  const active = ACTIVE.includes(s.rt.state);
  if (t.dataset.on !== String(active)) {
    t.dataset.on = String(active);
    t.innerHTML = active ? ICON.stop : ICON.play;
    t.title = active ? 'Stop' : 'Start';
  }
}

function updateAllMeta() {
  const list = [...S.services.values()];
  const up = list.filter((s) => ['running', 'idle', 'external'].includes(s.rt.state)).length;
  const bad = list.filter((s) => ['failed', 'crashed', 'unhealthy', 'backoff'].includes(s.rt.state)).length;
  $('#allMeta').textContent = `${up}/${list.length} up${bad ? ` · ${bad} need attention` : ''}`;
  $('#allRow .dot').dataset.s = bad ? 'backoff' : up ? 'running' : 'stopped';
  for (const g of S.groups) {
    const el = document.querySelector(`[data-gcount="${CSS.escape(g.id)}"]`);
    if (!el) continue;
    const gs = list.filter((s) => s.cfg.group === g.id);
    el.textContent = `${gs.filter((s) => ['running', 'idle', 'external'].includes(s.rt.state)).length}/${gs.length}`;
  }
}

function markSelected() {
  document.querySelectorAll('.svc-row').forEach((r) => r.classList.toggle('sel', r.dataset.id === S.sel));
}

// ---- profiles & meters -----------------------------------------------------

function renderProfiles() {
  $('#profiles').innerHTML = S.profiles.map((p) => `
    <div class="profile" data-pid="${esc(p.id)}" title="${esc(p.description || '')}">
      <button class="p-start" data-pact="start"><span>▶ ${esc(p.name)}</span><span class="p-count"></span></button>
      <button class="p-stop" data-pact="stop" title="Stop ${esc(p.name)}">■</button>
    </div>`).join('');
  updateProfiles();
}

function updateProfiles() {
  for (const p of S.profiles) {
    const el = document.querySelector(`.profile[data-pid="${CSS.escape(p.id)}"]`);
    if (!el) continue;
    const up = p.services.filter((id) => ['running', 'idle', 'external'].includes(S.services.get(id)?.rt.state)).length;
    el.querySelector('.p-count').textContent = `${up}/${p.services.length}`;
    el.classList.toggle('on', up === p.services.length);
  }
}

function renderMeters(sys) {
  const m = [];
  const meter = (label, value, pct, hot) =>
    `<div class="meter${hot ? ' hot' : ''}"><div class="m-label">${label}<b>${value}</b></div><div class="bar"><i style="width:${Math.max(0, Math.min(100, pct))}%"></i></div></div>`;
  if (sys.cpu != null) m.push(meter('CPU', sys.cpu + '%', sys.cpu, sys.cpu > 85));
  m.push(meter('RAM', (sys.memUsed / 2 ** 30).toFixed(1) + ' GB', (100 * sys.memUsed) / sys.memTotal, sys.memUsed / sys.memTotal > 0.9));
  for (const g of sys.gpus || []) {
    m.push(meter('GPU', g.util + '%', g.util, false));
    m.push(meter('VRAM', (g.memUsed / 1024).toFixed(1) + '/' + Math.round(g.memTotal / 1024) + ' GB', (100 * g.memUsed) / g.memTotal, g.memUsed / g.memTotal > 0.92));
    m.push(meter('Temp', g.temp + '°C', g.temp, g.temp > 80));
  }
  $('#meters').innerHTML = m.join('');
  if (sys.gpus?.[0]) $('#meters').title = sys.gpus[0].name;
}

// ---- detail ----------------------------------------------------------------

function renderHead() {
  const head = $('#detailHead');
  if (S.sel === '*' || S.sel === '__new__') {
    const list = [...S.services.values()];
    const title = S.sel === '*' ? 'All output' : 'New service';
    const sub = S.sel === '*'
      ? `Every service's output in one stream, colour-coded by source. ${list.filter((s) => ACTIVE.includes(s.rt.state)).length} services under watch.`
      : 'Describe the command and how the watchdog should treat it.';
    head.innerHTML = `<div class="dh-top"><span class="dh-title">${title}</span></div><div class="dh-note">${sub}</div>`;
    return;
  }
  const s = S.services.get(S.sel);
  if (!s) return;
  const { rt, cfg } = s;
  const active = ACTIVE.includes(rt.state);
  const needsReset = ['failed', 'crashed', 'external'].includes(rt.state) || rt.recentCrashes > 0;
  const noteCls = ['failed', 'crashed'].includes(rt.state) ? 'bad' : ['backoff', 'unhealthy'].includes(rt.state) ? 'warn' : rt.state === 'external' ? 'ext' : '';
  head.innerHTML = `
    <div class="dh-top">
      <span class="dot" data-s="${rt.state}"></span>
      <span class="dh-title">${esc(cfg.name)}</span>
      <span class="state-pill" style="--c:${STATE_COLOR[rt.state]}">${STATE_LABEL[rt.state] || rt.state}</span>
      <div class="dh-acts">
        ${cfg.url ? `<a class="btn ghost" href="${esc(cfg.url)}" target="_blank" rel="noopener">Open ↗</a>` : ''}
        ${needsReset ? '<button class="btn ghost" data-act="reset" title="Clear crash counters">Reset</button>' : ''}
        <button class="btn ghost" data-act="restart">Restart</button>
        ${active ? '<button class="btn" data-act="stop">Stop</button>' : '<button class="btn primary" data-act="start">Start</button>'}
      </div>
    </div>
    ${rt.note || cfg.description ? `<div class="dh-note ${noteCls}">${esc(rt.note || cfg.description)}</div>` : ''}
    <div class="facts" id="facts"></div>
    <div class="cmd" title="${esc(cfg.command)}">${cfg.cwd ? esc(cfg.cwd) + '&gt; ' : '&gt; '}${esc(cfg.command)}</div>`;
  renderFacts();
}

function renderFacts() {
  const el = $('#facts');
  const s = S.services.get(S.sel);
  if (!el || !s) return;
  const { rt, cfg } = s;
  const w = cfg.watchdog;
  const now = Date.now();
  const f = [];
  const fact = (k, v) => f.push(`<span class="fact"><span>${k}</span><b>${v}</b></span>`);
  const modeText = { always: 'always restart', 'on-failure': 'restart on failure', loop: `loop every ${w.loopDelaySec}s`, never: 'off' }[w.mode];
  fact('Watchdog', modeText + (w.mode !== 'never' && w.maxRestarts ? ` · gives up after ${w.maxRestarts} in ${dur(w.windowSec * 1000)}` : ''));
  if (rt.pid) fact('PID', rt.pid);
  if (rt.startedAt && rt.pid) fact(w.mode === 'loop' ? 'Run time' : 'Uptime', dur(now - rt.startedAt));
  if (w.mode === 'loop') fact('Runs', rt.runs);
  fact('Restarts', rt.restarts + (rt.recentCrashes ? ` <span style="color:var(--warn)">(${rt.recentCrashes} recent)</span>` : ''));
  if (rt.nextStartAt) fact('Next start', 'in ' + dur(rt.nextStartAt - now));
  if (cfg.health.type !== 'none') {
    const h = rt.health;
    fact('Health', `${cfg.health.type.toUpperCase()} ${h ? (h.ok ? `<span style="color:var(--run)">ok · ${h.ms}ms</span>` : `<span style="color:var(--warn)">${esc(h.error)}${rt.healthFails ? ` ×${rt.healthFails}` : ''}</span>`) + ' · ' + ago(h.at) : '–'}`);
  }
  if (cfg.readyPattern) fact('Ready when', `<code>${esc(cfg.readyPattern)}</code>`);
  if (rt.lastExit) fact('Last exit', `code ${rt.lastExit.code} · ran ${dur(rt.lastExit.ranMs)} · ${ago(rt.lastExit.at)}`);
  if (cfg.dependsOn?.length) fact('Needs', cfg.dependsOn.map((d) => esc(name(d))).join(', '));
  el.innerHTML = f.join('');
}

// ---- events ----------------------------------------------------------------

function renderEvents() {
  const evs = S.events.filter((e) => S.sel === '*' || e.id === S.sel || e.id == null).slice(-300).reverse();
  $('#events').innerHTML = evs.length
    ? evs.map((e) => `<div class="ev ${e.level}"><span class="ts">${clock(e.t)}</span><span class="who">${esc(name(e.id))}</span><span class="msg">${esc(e.msg)}</span></div>`).join('')
    : '<div class="log-empty">Nothing yet. Starts, crashes, restarts and give-ups land here.</div>';
}

function toast(e) {
  const t = document.createElement('div');
  t.className = 'toast ' + e.level;
  t.innerHTML = `<b>${esc(name(e.id))}</b>${esc(e.msg)}`;
  t.onclick = () => { select(e.id || '*'); setTab('events'); t.remove(); };
  $('#toasts').appendChild(t);
  setTimeout(() => t.remove(), 7000);
  while ($('#toasts').childElementCount > 4) $('#toasts').firstElementChild.remove();
}

// ---- settings --------------------------------------------------------------

const MODES = [
  ['always', 'Always', 'Restart whenever it exits. For servers and tunnels.'],
  ['on-failure', 'On failure', 'Restart only on a non-zero exit code.'],
  ['loop', 'Loop', 'Re-run after each exit. Replaces the batch for-loop for workers.'],
  ['never', 'Off', 'Run once; just report how it ended.'],
];

function field(label, path, value, opts = {}) {
  const type = opts.type || (typeof value === 'number' ? 'number' : 'text');
  const v = value ?? '';
  return `<label class="field ${opts.wide ? 'wide' : ''} ${opts.cls || ''}" ${opts.show ? `data-show="${opts.show}"` : ''}>
    <span>${label}</span>
    <input name="${path}" type="${type}" value="${esc(v)}" ${type === 'number' ? `step="${opts.step || 'any'}" min="0"` : ''} ${opts.mono ? 'class="mono"' : ''} ${opts.ro ? 'readonly' : ''} placeholder="${esc(opts.ph || '')}" spellcheck="false">
    ${opts.hint ? `<small>${opts.hint}</small>` : ''}
  </label>`;
}

function renderSettings() {
  const form = $('#settings');
  const isNew = S.sel === '__new__';
  const s = isNew
    ? { cfg: { id: '', name: '', group: S.groups[0]?.id || '', command: '', cwd: '', watchdog: { mode: 'always', restartDelaySec: 3, backoffMultiplier: 2, maxDelaySec: 60, stableAfterSec: 60, maxRestarts: 5, windowSec: 300, loopDelaySec: 2, depsTimeoutSec: 180 }, health: { type: 'none', intervalSec: 10, timeoutMs: 3000, startupGraceSec: 15, failuresBeforeRestart: 3, restartOnUnhealthy: true } } }
    : S.services.get(S.sel);
  if (!s) { form.innerHTML = ''; return; }
  const c = s.cfg;
  const w = c.watchdog;
  const h = c.health;
  const others = [...S.services.values()].filter((o) => o.cfg.id !== c.id);
  form.innerHTML = `
    <fieldset>
      <legend>Process</legend>
      ${field('Name', 'name', c.name)}
      ${field('ID', 'id', c.id, { ro: !isNew, mono: true, hint: isNew ? 'letters, digits, dashes' : 'used for logs/&lt;id&gt;.log' })}
      <label class="field"><span>Group</span><select name="group">${S.groups.map((g) => `<option value="${esc(g.id)}" ${g.id === c.group ? 'selected' : ''}>${esc(g.name)}</option>`).join('')}</select></label>
      ${field('Command', 'command', c.command, { wide: true, mono: true, hint: 'Runs through cmd.exe, so .bat files and %VARS% work as before.' })}
      ${field('Working directory', 'cwd', c.cwd, { wide: true, mono: true, ph: 'defaults to the Kennel folder' })}
      ${field('Port', 'port', c.port ?? '', { type: 'number', step: 1, hint: 'Checked before start to catch duplicates' })}
      ${field('Open URL', 'url', c.url, { ph: 'http://localhost:…' })}
      ${field('Ready pattern', 'readyPattern', c.readyPattern, { mono: true, ph: 'regex in output', hint: 'Marks it running when a line matches' })}
      <label class="field check wide"><input type="checkbox" name="autostart" ${c.autostart ? 'checked' : ''}> Start automatically when Kennel launches</label>
      <div class="field wide"><span>Depends on — started first, and this waits until they're up</span>
        <div class="deps">${others.map((o) => `<label class="check"><input type="checkbox" name="dep" value="${esc(o.cfg.id)}" ${(c.dependsOn || []).includes(o.cfg.id) ? 'checked' : ''}> ${esc(o.cfg.name)}</label>`).join('')}</div>
      </div>
    </fieldset>

    <fieldset>
      <legend>Watchdog</legend>
      <div class="mode-cards wide">${MODES.map(([v, t, d]) => `<label class="mode-card"><input type="radio" name="watchdog.mode" value="${v}" ${w.mode === v ? 'checked' : ''}><b>${t}</b><small>${d}</small></label>`).join('')}</div>
      ${field('Loop delay (s)', 'watchdog.loopDelaySec', w.loopDelaySec, { show: 'loop', hint: 'Pause between runs' })}
      ${field('First restart delay (s)', 'watchdog.restartDelaySec', w.restartDelaySec, { show: 'always on-failure' })}
      ${field('Backoff multiplier', 'watchdog.backoffMultiplier', w.backoffMultiplier, { show: 'always on-failure', hint: 'Delay × this after each crash' })}
      ${field('Max delay (s)', 'watchdog.maxDelaySec', w.maxDelaySec, { show: 'always on-failure' })}
      ${field('Stable after (s)', 'watchdog.stableAfterSec', w.stableAfterSec, { show: 'always on-failure', hint: 'Running this long resets the backoff' })}
      ${field('Give up after N crashes', 'watchdog.maxRestarts', w.maxRestarts, { show: 'always on-failure loop', step: 1, hint: '0 = never give up' })}
      ${field('…within (s)', 'watchdog.windowSec', w.windowSec, { show: 'always on-failure loop' })}
      ${field('Dependency timeout (s)', 'watchdog.depsTimeoutSec', w.depsTimeoutSec)}
    </fieldset>

    <fieldset>
      <legend>Health check</legend>
      <label class="field"><span>Type</span><select name="health.type">${['none', 'tcp', 'http'].map((t) => `<option ${h.type === t ? 'selected' : ''}>${t}</option>`).join('')}</select>
        <small>Catches hangs where the process is alive but not answering</small></label>
      ${field('URL', 'health.url', h.url, { cls: 'h-http', mono: true, ph: 'http://127.0.0.1:8188/system_stats', wide: true })}
      ${field('Port (default: service port)', 'health.port', h.port ?? '', { cls: 'h-tcp', type: 'number', step: 1 })}
      ${field('Interval (s)', 'health.intervalSec', h.intervalSec, { cls: 'h-any' })}
      ${field('Timeout (ms)', 'health.timeoutMs', h.timeoutMs, { cls: 'h-any', step: 1 })}
      ${field('Startup grace (s)', 'health.startupGraceSec', h.startupGraceSec, { cls: 'h-any', hint: 'Model loading time etc.' })}
      ${field('Failures before action', 'health.failuresBeforeRestart', h.failuresBeforeRestart, { cls: 'h-any', step: 1 })}
      <label class="field check h-any"><input type="checkbox" name="health.restartOnUnhealthy" ${h.restartOnUnhealthy ? 'checked' : ''}> Restart when unhealthy</label>
    </fieldset>

    <div class="form-acts">
      <button class="btn primary" type="submit">${isNew ? 'Create service' : 'Save'}</button>
      <span class="form-msg" id="formMsg">${isNew ? '' : 'Watchdog and health changes apply right away; command changes on next restart.'}</span>
      <span class="spacer"></span>
      ${isNew ? '' : '<button class="btn ghost danger" type="button" id="delSvc">Delete service</button>'}
    </div>`;
  syncFormVisibility();
}

function syncFormVisibility() {
  const form = $('#settings');
  const mode = form.querySelector('[name="watchdog.mode"]:checked')?.value;
  const ht = form.querySelector('[name="health.type"]')?.value;
  form.querySelectorAll('[data-show]').forEach((el) => el.classList.toggle('hidden-by-mode', !el.dataset.show.split(' ').includes(mode)));
  form.querySelectorAll('.h-any').forEach((el) => el.classList.toggle('hidden-by-mode', ht === 'none'));
  form.querySelectorAll('.h-http').forEach((el) => el.classList.toggle('hidden-by-mode', ht !== 'http'));
  form.querySelectorAll('.h-tcp').forEach((el) => el.classList.toggle('hidden-by-mode', ht !== 'tcp'));
}

function collectForm() {
  const form = $('#settings');
  const base = S.sel === '__new__' ? {} : structuredClone(S.services.get(S.sel).cfg);
  const out = { ...base, watchdog: { ...base.watchdog }, health: { ...base.health } };
  for (const el of form.elements) {
    if (!el.name || el.name === 'dep') continue;
    if (el.type === 'radio' && !el.checked) continue;
    let v = el.type === 'checkbox' ? el.checked : el.value;
    if (el.type === 'number') v = el.value === '' ? undefined : Number(el.value);
    if (typeof v === 'string') v = v.trim() || undefined;
    const [a, b] = el.name.split('.');
    if (b) out[a][b] = v; else out[a] = v;
  }
  out.dependsOn = [...form.querySelectorAll('[name="dep"]:checked')].map((x) => x.value);
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  for (const k of Object.keys(out.health)) if (out.health[k] === undefined) delete out.health[k];
  return out;
}

// ---- navigation ------------------------------------------------------------

function select(id) {
  if (id !== '*' && id !== '__new__' && !S.services.has(id)) id = '*';
  S.sel = id;
  if (id !== '__new__') localSet('sel', id);
  markSelected();
  renderHead();
  $('#settingsTab').disabled = id === '*';
  if (id === '__new__') setTab('settings');
  else if (S.tab === 'settings' && id === '*') setTab('logs');
  else setTab(S.tab);
  loadBacklog(id).catch(() => {});
}

function setTab(tab) {
  S.tab = tab;
  document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  document.querySelectorAll('.pane').forEach((p) => { p.hidden = p.dataset.pane !== tab; });
  if (tab === 'logs') renderLog();
  if (tab === 'events') { S.unseen = 0; $('#evBadge').textContent = ''; renderEvents(); }
  if (tab === 'settings') renderSettings();
}

async function act(id, action) {
  try { await api('POST', `services/${id}/${action}`); }
  catch (e) { toast({ id, level: 'error', msg: e.message }); }
}

// ---- wiring ----------------------------------------------------------------

$('#groups').addEventListener('click', (e) => {
  const row = e.target.closest('.svc-row');
  if (!row) return;
  const btn = e.target.closest('[data-act]');
  const id = row.dataset.id;
  if (btn) {
    e.stopPropagation();
    const s = S.services.get(id);
    if (btn.dataset.act === 'toggle') act(id, ACTIVE.includes(s.rt.state) ? 'stop' : 'start');
    else act(id, btn.dataset.act);
    return;
  }
  select(id);
});
$('#groups').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.target.classList.contains('svc-row')) select(e.target.dataset.id);
});
$('#allRow').addEventListener('click', () => select('*'));
$('#addSvc').addEventListener('click', () => select('__new__'));
$('#detailHead').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-act]');
  if (b) act(S.sel, b.dataset.act);
});
$('#tabs').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b && !b.disabled) setTab(b.dataset.tab); });
$('#profiles').addEventListener('click', (e) => {
  const b = e.target.closest('[data-pact]');
  if (!b) return;
  api('POST', `profiles/${b.closest('.profile').dataset.pid}/${b.dataset.pact}`).catch((err) => toast({ level: 'error', msg: err.message }));
});
$('#stopAll').addEventListener('click', () => { if (confirm('Stop every running service?')) api('POST', 'stop-all'); });
$('#quit').addEventListener('click', () => {
  if (confirm('Stop all services and quit Kennel?')) api('POST', 'quit').then(() => { document.body.innerHTML = '<div class="log-empty">Kennel stopped. You can close this tab.</div>'; });
});
$('#clearLogs').addEventListener('click', () => {
  if (S.sel === '*') { S.all = []; S.logs.clear(); }
  else { S.logs.set(S.sel, []); S.all = S.all.filter((l) => l.id !== S.sel); api('DELETE', `services/${S.sel}/logs`); }
  renderLog();
});
let filterTimer;
$('#filter').addEventListener('input', () => { clearTimeout(filterTimer); filterTimer = setTimeout(renderLog, 120); });
$('#optErr').addEventListener('change', renderLog);
$('#optTime').addEventListener('change', (e) => { $('#log').classList.toggle('no-time', !e.target.checked); localSet('time', e.target.checked ? '1' : '0'); });
$('#optWrap').addEventListener('change', (e) => { $('#log').classList.toggle('wrap', e.target.checked); localSet('wrap', e.target.checked ? '1' : '0'); });
$('#log').addEventListener('scroll', () => {
  const l = $('#log');
  S.stick = l.scrollHeight - l.scrollTop - l.clientHeight < 40;
  if (S.stick) $('#jump').hidden = true;
});
$('#jump').addEventListener('click', () => { S.stick = true; $('#jump').hidden = true; scheduleScroll(); });
document.addEventListener('keydown', (e) => {
  if (e.key === '/' && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) { e.preventDefault(); setTab('logs'); $('#filter').focus(); }
});

$('#settings').addEventListener('change', syncFormVisibility);
$('#settings').addEventListener('submit', async (e) => {
  e.preventDefault();
  const cfg = collectForm();
  const msg = $('#formMsg');
  try {
    if (S.sel === '__new__') {
      await api('POST', 'services', cfg);
      S.services.set(cfg.id, { cfg, rt: { state: 'stopped', restarts: 0, runs: 0, recentCrashes: 0 } });
      buildSidebar();
      select(cfg.id);
    } else {
      await api('PUT', `services/${S.sel}`, cfg);
      msg.textContent = 'Saved to config/services.json ✓';
    }
  } catch (err) {
    msg.textContent = '✖ ' + err.message;
    msg.style.color = 'var(--bad)';
  }
});
$('#settings').addEventListener('click', async (e) => {
  if (e.target.id !== 'delSvc') return;
  if (!confirm(`Delete "${name(S.sel)}"? It will be stopped and removed from the config.`)) return;
  await api('DELETE', `services/${S.sel}`);
});

if (localGet('time') === '0') { $('#optTime').checked = false; $('#log').classList.add('no-time'); }
if (localGet('wrap') === '1') { $('#optWrap').checked = true; $('#log').classList.add('wrap'); }

// ---- live connection -------------------------------------------------------

function applyInit(d) {
  document.title = d.appName;
  $('#appName').textContent = d.appName;
  S.groups = d.groups;
  S.profiles = d.profiles;
  S.services = new Map(d.services.map((s) => [s.cfg.id, s]));
  S.events = d.events;
  buildSidebar();
  renderProfiles();
  renderMeters(d.system);
  updateAllMeta();
}

function connect() {
  const es = new EventSource('/api/events');
  es.addEventListener('init', async (e) => {
    $('#conn').classList.add('ok');
    $('#conn').title = 'Connected';
    applyInit(JSON.parse(e.data));
    const lines = await api('GET', 'logs?n=3000');
    S.all = []; S.logs.clear(); S.backlog.clear();
    for (const l of lines) addLineQuiet(l);
    select(S.sel);
  });
  es.addEventListener('service', (e) => {
    const snap = JSON.parse(e.data);
    const isNew = !S.services.has(snap.cfg.id);
    const prev = S.services.get(snap.cfg.id);
    S.services.set(snap.cfg.id, snap);
    if (isNew || prev?.cfg.group !== snap.cfg.group || prev?.cfg.name !== snap.cfg.name) buildSidebar();
    else updateRow(snap.cfg.id);
    updateAllMeta();
    updateProfiles();
    if (S.sel === '*' && prev?.rt.state !== snap.rt.state) renderHead();
    if (S.sel === snap.cfg.id) {
      const changed = !prev || prev.rt.state !== snap.rt.state || prev.rt.note !== snap.rt.note
        || (prev.rt.recentCrashes > 0) !== (snap.rt.recentCrashes > 0) || JSON.stringify(prev.cfg) !== JSON.stringify(snap.cfg);
      if (changed) renderHead();
      else renderFacts();
    }
  });
  es.addEventListener('logs', (e) => { for (const l of JSON.parse(e.data)) addLine(l); });
  es.addEventListener('event', (e) => {
    const ev = JSON.parse(e.data);
    S.events.push(ev);
    if (S.events.length > 500) S.events.shift();
    if (ev.level !== 'info') {
      toast(ev);
      if (S.tab !== 'events') { S.unseen++; $('#evBadge').textContent = S.unseen; }
    }
    if (S.tab === 'events') renderEvents();
  });
  es.addEventListener('system', (e) => renderMeters(JSON.parse(e.data)));
  es.onerror = () => { $('#conn').classList.remove('ok'); $('#conn').title = 'Disconnected — retrying'; };
}

function addLineQuiet(line) {
  if (!S.logs.has(line.id)) S.logs.set(line.id, []);
  S.logs.get(line.id).push(line);
  S.all.push(line);
}

setInterval(() => {
  for (const id of S.order) updateRow(id);
  updateAllMeta();
  renderFacts();
}, 1000);

connect();
