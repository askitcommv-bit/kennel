'use strict';
const { spawn, execFile, execFileSync } = require('child_process');
const EventEmitter = require('events');
const fs = require('fs');
const path = require('path');
const { probe, tcp } = require('./health');

const DEFAULT_WATCHDOG = {
  mode: 'always',         // always | on-failure | loop | never
  restartDelaySec: 3,     // first restart delay...
  backoffMultiplier: 2,   // ...multiplied on each consecutive crash...
  maxDelaySec: 60,        // ...capped here
  stableAfterSec: 60,     // a run this long resets the backoff
  maxRestarts: 5,         // crash-loop guard: give up after this many crashes
  windowSec: 300,         // ...within this window (0 restarts = never give up)
  loopDelaySec: 2,        // mode=loop: pause between runs
  depsTimeoutSec: 180,    // how long to wait for dependsOn services to be up
};

const DEFAULT_HEALTH = {
  type: 'none',           // none | tcp | http
  intervalSec: 10,
  timeoutMs: 3000,
  startupGraceSec: 15,    // failures during this window don't count
  failuresBeforeRestart: 3,
  restartOnUnhealthy: true,
};

const LOG_LINES = 3000;
const LOG_FILE_MAX = 5 * 1024 * 1024;
const IS_WIN = process.platform === 'win32';

// Strip everything except SGR colour codes; the UI renders those.
const ANSI_NON_SGR = /\x1b\[[0-9;?]*[A-La-ln-zA-Z]|\x1b\][^\x07]*\x07|\x1b[()][A-Z0-9]/g;

let seq = 0;

class Service {
  constructor(sup, cfg) {
    this.sup = sup;
    this.setConfig(cfg);
    this.state = 'stopped';
    this.note = null;
    this.child = null;
    this.pid = null;
    this.startedAt = null;
    this.readyAt = null;
    this.lastExit = null;
    this.crashTimes = [];
    this.backoffLevel = 0;
    this.restarts = 0;
    this.runs = 0;
    this.healthResult = null;
    this.healthFails = 0;
    this.nextStartAt = null;
    this.want = false;
    this.afterExit = null;
    this.logs = [];
    this.partial = { out: '', err: '' };
    this.lastWasProgress = false;
    this.timer = null;
    this.healthTimer = null;
    this.stopWaiters = [];
    this.logFile = null;
  }

  get id() { return this.cfg.id; }

  setConfig(cfg) {
    this.raw = cfg;
    this.cfg = {
      ...cfg,
      watchdog: { ...DEFAULT_WATCHDOG, ...cfg.watchdog },
      health: { ...DEFAULT_HEALTH, ...cfg.health },
    };
    try {
      this.readyRe = cfg.readyPattern ? new RegExp(cfg.readyPattern, 'i') : null;
    } catch {
      this.readyRe = null;
    }
  }

  snapshot() {
    const w = this.cfg.watchdog;
    const windowStart = Date.now() - w.windowSec * 1000;
    return {
      cfg: this.cfg,
      rt: {
        state: this.state,
        note: this.note,
        pid: this.pid,
        startedAt: this.startedAt,
        readyAt: this.readyAt,
        lastExit: this.lastExit,
        restarts: this.restarts,
        runs: this.runs,
        recentCrashes: this.crashTimes.filter((t) => t >= windowStart).length,
        health: this.healthResult,
        healthFails: this.healthFails,
        nextStartAt: this.nextStartAt,
      },
    };
  }

  setState(state, note = null) {
    this.state = state;
    this.note = note;
    this.sup.emitUpdate(this);
  }

  isUp() {
    return ['running', 'idle', 'external'].includes(this.state);
  }

  // ---- logging -----------------------------------------------------------

  openLogFile() {
    const file = path.join(this.sup.logDir, `${this.id}.log`);
    try {
      if (fs.existsSync(file) && fs.statSync(file).size > LOG_FILE_MAX) {
        fs.renameSync(file, file + '.1');
      }
    } catch { /* rotation is best effort */ }
    this.logFile = fs.createWriteStream(file, { flags: 'a' });
  }

  pushLine(stream, text, progress = false) {
    const line = { n: ++seq, t: Date.now(), id: this.id, s: stream, x: text };
    const last = this.logs[this.logs.length - 1];
    if (this.lastWasProgress && last && last.s === stream) {
      // Carriage-return progress bars (tqdm etc.) overwrite the previous line.
      line.rep = last.n;
      this.logs[this.logs.length - 1] = line;
    } else {
      this.logs.push(line);
      if (this.logs.length > LOG_LINES) this.logs.splice(0, this.logs.length - LOG_LINES);
      if (this.logFile) {
        const ts = new Date(line.t).toISOString().replace('T', ' ').slice(0, 19);
        this.logFile.write(`${ts} [${stream}] ${text.replace(/\x1b\[[0-9;]*m/g, '')}\n`);
      }
    }
    this.lastWasProgress = progress;
    this.sup.emit('log', line);
    if (stream !== 'sys' && this.readyRe && this.state === 'starting' && this.readyRe.test(text)) {
      this.markReady('ready pattern matched');
    }
  }

  onData(stream, chunk) {
    let text = this.partial[stream] + chunk.toString('utf8').replace(ANSI_NON_SGR, '');
    // A trailing \r may be the first half of \r\n split across chunks.
    let carry = '';
    if (text.endsWith('\r')) { carry = '\r'; text = text.slice(0, -1); }
    const re = /([^\r\n]*)(\r\n|\n|\r)/g;
    let m;
    let consumed = 0;
    while ((m = re.exec(text))) {
      consumed = re.lastIndex;
      if (m[1].trim()) this.pushLine(stream, m[1], m[2] === '\r');
    }
    this.partial[stream] = text.slice(consumed) + carry;
  }

  sys(msg, level = 'info') {
    this.pushLine('sys', msg);
    this.sup.event(this.id, level, msg);
  }

  // ---- lifecycle ---------------------------------------------------------

  async start(reason = 'start') {
    if (this.child) return;
    clearTimeout(this.timer);
    this.timer = null;
    this.nextStartAt = null;
    this.want = true;

    const port = this.cfg.port;
    if (port) {
      let inUse = (await tcp('127.0.0.1', port, 800)).ok;
      // After we killed our own instance the port can linger for a moment; give it time to free up.
      for (let i = 0; inUse && this.startedAt && i < 20 && this.want; i++) {
        await sleep(500);
        inUse = (await tcp('127.0.0.1', port, 800)).ok;
      }
      if (!this.want || this.child) return;
      if (inUse) {
        this.want = false;
        this.setState('external', `port ${port} is in use by a process this app didn't start`);
        this.sys(`Not starting: port ${port} is already in use (old batch window still open?)`, 'warn');
        return;
      }
    }
    this.spawnChild(reason);
  }

  spawnChild(reason) {
    const { command, cwd, env } = this.cfg;
    if (this.cfg.watchdog.mode !== 'loop' || this.runs === 0) this.sys(`▶ ${reason}: ${command}`);
    if (!this.logFile) this.openLogFile();

    let child;
    try {
      child = spawn(command, {
        cwd: cwd || path.resolve(path.dirname(this.sup.configPath), '..'),
        shell: true,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, PYTHONUNBUFFERED: '1', ...env },
      });
    } catch (e) {
      this.sys(`spawn failed: ${e.message}`, 'error');
      return this.onExit(-1);
    }

    this.child = child;
    this.pid = child.pid;
    this.startedAt = Date.now();
    this.readyAt = null;
    this.healthFails = 0;
    this.healthResult = null;
    this.partial = { out: '', err: '' };

    const needsSignal = this.readyRe || this.cfg.health.type !== 'none';
    if (needsSignal) this.setState('starting', this.readyRe ? 'waiting for ready pattern' : 'waiting for health check');
    else this.markReady();

    child.stdout.on('data', (c) => this.onData('out', c));
    child.stderr.on('data', (c) => this.onData('err', c));
    child.once('error', (e) => {
      this.sys(`process error: ${e.message}`, 'error');
    });
    child.once('exit', (code) => this.onExit(code ?? -1));
    this.startHealth();
  }

  markReady(why) {
    this.readyAt = Date.now();
    const loop = this.cfg.watchdog.mode === 'loop';
    this.setState('running', loop ? `run #${this.runs + 1}` : null);
    if (why) this.sys(`✓ ready (${why})`);
  }

  onExit(code) {
    const ranMs = this.startedAt ? Date.now() - this.startedAt : 0;
    this.child = null;
    this.pid = null;
    this.stopHealth();
    for (const s of ['out', 'err']) {
      if (this.partial[s].trim()) this.pushLine(s, this.partial[s]);
      this.partial[s] = '';
    }
    this.lastExit = { code, at: Date.now(), ranMs };
    const w = this.cfg.watchdog;

    if (this.afterExit === 'restart') {
      this.afterExit = null;
      this.restarts++;
      this.start('restart');
      return;
    }

    if (!this.want) {
      if (this.state === 'failed') this.sup.emitUpdate(this);
      else this.setState('stopped');
      this.sys(`■ stopped (exit ${code})`);
      this.stopWaiters.splice(0).forEach((r) => r());
      return;
    }

    const failed = code !== 0;

    if (w.mode === 'loop') {
      this.runs++;
      if (failed) {
        this.sys(`run #${this.runs} exited with code ${code}`, 'warn');
        if (this.registerCrash()) return;
      }
      this.schedule(w.loopDelaySec, 'idle', `run #${this.runs} done, next in ${w.loopDelaySec}s`, 'loop run', false);
      return;
    }

    if (w.mode === 'never' || (w.mode === 'on-failure' && !failed)) {
      this.want = false;
      this.setState(failed ? 'crashed' : 'exited', `exit code ${code}`);
      this.sys(`process exited with code ${code} — watchdog off for this service`, failed ? 'warn' : 'info');
      return;
    }

    if (ranMs >= w.stableAfterSec * 1000) this.backoffLevel = 0;
    this.sys(`✖ exited with code ${code} after ${fmtDuration(ranMs)}`, 'warn');
    if (this.registerCrash()) return;
    const delay = Math.min(w.restartDelaySec * Math.pow(w.backoffMultiplier, this.backoffLevel), w.maxDelaySec);
    this.backoffLevel++;
    this.sys(`watchdog: restarting in ${round(delay)}s (attempt ${this.backoffLevel})`);
    this.schedule(delay, 'backoff', `restarting in ${round(delay)}s`, 'watchdog restart', true);
  }

  // Returns true when the crash-loop guard trips and the watchdog gives up.
  registerCrash() {
    const w = this.cfg.watchdog;
    const now = Date.now();
    this.crashTimes = this.crashTimes.filter((t) => t >= now - w.windowSec * 1000);
    this.crashTimes.push(now);
    if (w.maxRestarts > 0 && this.crashTimes.length > w.maxRestarts) {
      this.want = false;
      this.setState('failed', `${this.crashTimes.length} crashes in ${fmtDuration(w.windowSec * 1000)} — watchdog gave up`);
      this.sys(`watchdog gave up: ${this.crashTimes.length} crashes within ${fmtDuration(w.windowSec * 1000)}. Fix the cause, then Reset.`, 'error');
      return true;
    }
    return false;
  }

  schedule(delaySec, state, note, reason, countRestart) {
    this.nextStartAt = Date.now() + delaySec * 1000;
    this.setState(state, note);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.nextStartAt = null;
      if (!this.want) return;
      if (countRestart) this.restarts++;
      this.start(reason);
    }, delaySec * 1000);
  }

  stop() {
    this.want = false;
    this.afterExit = null;
    clearTimeout(this.timer);
    this.timer = null;
    this.nextStartAt = null;
    if (!this.child) {
      if (this.state !== 'stopped') this.setState('stopped');
      return Promise.resolve();
    }
    this.setState('stopping');
    this.kill();
    return new Promise((r) => this.stopWaiters.push(r));
  }

  restart(reason = 'manual restart') {
    if (!this.child) { this.restarts++; return this.start(reason); }
    this.sys(`↻ ${reason}`);
    this.afterExit = 'restart';
    this.setState('stopping', 'restarting');
    this.kill();
  }

  reset() {
    this.crashTimes = [];
    this.backoffLevel = 0;
    if (['failed', 'crashed', 'exited', 'external'].includes(this.state)) this.setState('stopped', null);
    this.sys('crash counters reset');
  }

  kill(sync = false) {
    if (!this.pid) return;
    if (!IS_WIN) return this.child && this.child.kill('SIGTERM');
    // cmd.exe wrappers spawn real work as grandchildren, so kill the whole tree.
    const args = ['/PID', String(this.pid), '/T', '/F'];
    if (sync) { try { execFileSync('taskkill', args, { windowsHide: true, stdio: 'ignore' }); } catch { /* already gone */ } }
    else execFile('taskkill', args, { windowsHide: true }, () => {});
  }

  // ---- health ------------------------------------------------------------

  startHealth() {
    const h = this.cfg.health;
    if (h.type === 'none') return;
    const target = { ...h, port: h.port || this.cfg.port };
    const tick = async () => {
      this.healthTimer = null;
      if (!this.child) return;
      const r = await probe(target);
      if (!this.child) return;
      this.healthResult = { ...r, at: Date.now() };
      const inGrace = Date.now() - this.startedAt < h.startupGraceSec * 1000;
      if (r.ok) {
        if (this.healthFails >= h.failuresBeforeRestart) this.sys('health check recovered');
        this.healthFails = 0;
        if (this.state === 'starting' && !this.readyRe) this.markReady('health check passed');
        else if (this.state === 'unhealthy') this.setState('running');
        else this.sup.emitUpdate(this);
      } else if (!inGrace || this.state === 'running') {
        this.healthFails++;
        if (this.healthFails >= h.failuresBeforeRestart) {
          if (this.state !== 'unhealthy') {
            this.setState('unhealthy', `${this.healthFails} failed checks: ${r.error}`);
            this.sys(`health check failing (${r.error})`, 'warn');
          }
          if (h.restartOnUnhealthy) {
            if (this.registerCrash()) { this.want = false; this.kill(); return; }
            this.restart(`watchdog: health check failed ${this.healthFails}×`);
            return;
          }
        } else this.sup.emitUpdate(this);
      } else this.sup.emitUpdate(this);
      this.healthTimer = setTimeout(tick, (this.state === 'starting' ? 2 : h.intervalSec) * 1000);
    };
    this.healthTimer = setTimeout(tick, 1500);
  }

  stopHealth() {
    clearTimeout(this.healthTimer);
    this.healthTimer = null;
  }
}

class Supervisor extends EventEmitter {
  constructor(configPath, logDir) {
    super();
    this.configPath = configPath;
    this.logDir = logDir;
    this.services = new Map();
    this.events = [];
    fs.mkdirSync(logDir, { recursive: true });
    this.load();
    // Notice when a service that was running "outside" goes away.
    setInterval(() => this.recheckExternal(), 10000).unref();
  }

  load() {
    const data = JSON.parse(fs.readFileSync(this.configPath, 'utf8'));
    this.appName = data.appName || 'Kennel';
    this.groups = data.groups || [];
    this.profiles = data.profiles || [];
    for (const cfg of data.services) this.services.set(cfg.id, new Service(this, cfg));
  }

  save() {
    const data = {
      appName: this.appName,
      groups: this.groups,
      profiles: this.profiles,
      services: [...this.services.values()].map((s) => s.raw),
    };
    fs.writeFileSync(this.configPath, JSON.stringify(data, null, 2));
  }

  get(id) { return this.services.get(id); }

  emitUpdate(svc) { this.emit('service', svc.snapshot()); }

  event(id, level, msg) {
    const e = { t: Date.now(), id, level, msg };
    this.events.push(e);
    if (this.events.length > 500) this.events.shift();
    this.emit('event', e);
  }

  async startWithDeps(id, seen = new Set()) {
    const svc = this.get(id);
    if (!svc || seen.has(id)) return;
    seen.add(id);
    const deps = (svc.cfg.dependsOn || []).map((d) => this.get(d)).filter(Boolean);
    for (const d of deps) if (!d.isUp() && !d.child) await this.startWithDeps(d.id, seen);
    if (svc.child || svc.isUp()) return;
    if (deps.some((d) => !d.isUp())) {
      svc.want = true;
      svc.setState('waiting', `waiting for ${deps.filter((d) => !d.isUp()).map((d) => d.cfg.name).join(', ')}`);
      const deadline = Date.now() + svc.cfg.watchdog.depsTimeoutSec * 1000;
      while (svc.want && Date.now() < deadline && deps.some((d) => !d.isUp())) await sleep(500);
      if (!svc.want) return;
      if (deps.some((d) => !d.isUp())) svc.sys('dependencies still not up after timeout — starting anyway', 'warn');
    }
    await svc.start('start');
  }

  async startProfile(pid) {
    const p = this.profiles.find((x) => x.id === pid);
    if (!p) return;
    this.event(null, 'info', `profile "${p.name}" starting`);
    await Promise.all(p.services.map((id) => this.startWithDeps(id)));
  }

  async stopProfile(pid) {
    const p = this.profiles.find((x) => x.id === pid);
    if (!p) return;
    this.event(null, 'info', `profile "${p.name}" stopping`);
    await Promise.all(p.services.map((id) => this.get(id)?.stop()));
  }

  stopAll() {
    return Promise.all([...this.services.values()].map((s) => s.stop()));
  }

  killAllSync() {
    for (const s of this.services.values()) { s.want = false; s.kill(true); }
  }

  async recheckExternal() {
    for (const s of this.services.values()) {
      if (s.state !== 'external' || !s.cfg.port) continue;
      if (!(await tcp('127.0.0.1', s.cfg.port, 800)).ok && s.state === 'external') {
        s.setState('stopped', 'external process went away');
      }
    }
  }

  upsert(cfg) {
    if (!cfg.id || !/^[a-z0-9][a-z0-9-_]*$/i.test(cfg.id)) throw new Error('id must be alphanumeric/dashes');
    if (!cfg.command) throw new Error('command is required');
    const existing = this.get(cfg.id);
    if (existing) existing.setConfig(cfg);
    else this.services.set(cfg.id, new Service(this, cfg));
    this.save();
    this.emitUpdate(this.get(cfg.id));
  }

  async remove(id) {
    const s = this.get(id);
    if (!s) return;
    await s.stop();
    this.services.delete(id);
    for (const p of this.profiles) p.services = p.services.filter((x) => x !== id);
    this.save();
  }

  autostart() {
    for (const s of this.services.values()) if (s.cfg.autostart) this.startWithDeps(s.id);
  }
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function round(n) { return Math.round(n * 10) / 10; }
function fmtDuration(ms) {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

module.exports = { Supervisor };
