'use strict';
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, spawn } = require('child_process');
const { Supervisor } = require('./lib/supervisor');

const PORT = Number(process.env.KENNEL_PORT || 7777);
const HOST = '127.0.0.1';
const ROOT = __dirname;
const OPEN = process.argv.includes('--open');
const URL_SELF = `http://${HOST}:${PORT}`;

const sup = new Supervisor(path.join(ROOT, 'config', 'services.json'), path.join(ROOT, 'logs'));

// ---- system stats ----------------------------------------------------------

let system = { cpu: null, memUsed: 0, memTotal: os.totalmem(), gpus: [] };
let lastCpu = cpuTimes();
function cpuTimes() {
  let idle = 0, total = 0;
  for (const c of os.cpus()) {
    for (const v of Object.values(c.times)) total += v;
    idle += c.times.idle;
  }
  return { idle, total };
}
let hasNvidia = true;
function pollSystem() {
  const now = cpuTimes();
  const dt = now.total - lastCpu.total;
  system.cpu = dt > 0 ? Math.round(100 * (1 - (now.idle - lastCpu.idle) / dt)) : null;
  lastCpu = now;
  system.memUsed = os.totalmem() - os.freemem();
  if (!hasNvidia) return broadcast('system', system);
  execFile('nvidia-smi',
    ['--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu', '--format=csv,noheader,nounits'],
    { windowsHide: true, timeout: 4000 },
    (err, out) => {
      if (err) { if (err.code === 'ENOENT') hasNvidia = false; }
      else {
        system.gpus = out.trim().split(/\r?\n/).map((l) => {
          const [name, util, memUsed, memTotal, temp] = l.split(',').map((x) => x.trim());
          return { name, util: +util, memUsed: +memUsed, memTotal: +memTotal, temp: +temp };
        });
      }
      broadcast('system', system);
    });
}
setInterval(pollSystem, 3000);
pollSystem();

// ---- SSE -------------------------------------------------------------------

const clients = new Set();
let pendingLogs = [];

function send(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}
function broadcast(event, data) {
  for (const c of clients) send(c, event, data);
}

sup.on('service', (snap) => broadcast('service', snap));
sup.on('event', (e) => broadcast('event', e));
sup.on('log', (line) => pendingLogs.push(line));
// Batch log lines so chatty processes (ComfyUI) don't flood the browser.
setInterval(() => {
  if (!pendingLogs.length) return;
  const batch = pendingLogs;
  pendingLogs = [];
  broadcast('logs', batch);
}, 120);
setInterval(() => { for (const c of clients) c.write(': ping\n\n'); }, 20000);

function initPayload() {
  return {
    appName: sup.appName,
    groups: sup.groups,
    profiles: sup.profiles,
    services: [...sup.services.values()].map((s) => s.snapshot()),
    events: sup.events.slice(-200),
    system,
  };
}

// ---- HTTP ------------------------------------------------------------------

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };

function json(res, code, data) {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch (e) { reject(e); } });
  });
}

function mergedLogs(n) {
  const all = [];
  for (const s of sup.services.values()) all.push(...s.logs.slice(-n));
  return all.sort((a, b) => a.n - b.n).slice(-n);
}

async function api(req, res, parts) {
  const m = req.method;
  // Custom header forces a CORS preflight, so random web pages can't drive the API.
  if (m !== 'GET' && req.headers['x-kennel'] !== '1') return json(res, 403, { error: 'missing X-Kennel header' });

  if (parts[0] === 'state' && m === 'GET') return json(res, 200, initPayload());

  if (parts[0] === 'events' && m === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    send(res, 'init', initPayload());
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }

  if (parts[0] === 'logs' && m === 'GET') {
    const n = Math.min(Number(new URL(req.url, URL_SELF).searchParams.get('n')) || 1000, 5000);
    return json(res, 200, mergedLogs(n));
  }

  if (parts[0] === 'stop-all' && m === 'POST') { await sup.stopAll(); return json(res, 200, { ok: true }); }

  if (parts[0] === 'quit' && m === 'POST') {
    json(res, 200, { ok: true });
    await sup.stopAll();
    setTimeout(() => process.exit(0), 300);
    return;
  }

  if (parts[0] === 'profiles' && parts[1] && m === 'POST') {
    if (parts[2] === 'start') sup.startProfile(parts[1]);
    else if (parts[2] === 'stop') sup.stopProfile(parts[1]);
    else return json(res, 404, { error: 'unknown action' });
    return json(res, 200, { ok: true });
  }

  if (parts[0] === 'services') {
    if (!parts[1] && m === 'POST') {
      const body = await readBody(req);
      if (sup.get(body.id)) return json(res, 409, { error: 'id already exists' });
      sup.upsert(body);
      return json(res, 201, { ok: true });
    }
    const svc = sup.get(parts[1]);
    if (!svc) return json(res, 404, { error: 'no such service' });
    const action = parts[2];
    if (!action && m === 'PUT') {
      const body = await readBody(req);
      sup.upsert({ ...body, id: svc.id });
      return json(res, 200, { ok: true });
    }
    if (!action && m === 'DELETE') { await sup.remove(svc.id); broadcast('init', initPayload()); return json(res, 200, { ok: true }); }
    if (action === 'logs' && m === 'GET') return json(res, 200, svc.logs);
    if (action === 'logs' && m === 'DELETE') { svc.logs = []; return json(res, 200, { ok: true }); }
    if (m === 'POST') {
      if (action === 'start') sup.startWithDeps(svc.id);
      else if (action === 'stop') svc.stop();
      else if (action === 'restart') svc.restart();
      else if (action === 'reset') svc.reset();
      else return json(res, 404, { error: 'unknown action' });
      return json(res, 200, { ok: true });
    }
  }
  json(res, 404, { error: 'not found' });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, URL_SELF);
  const parts = url.pathname.split('/').filter(Boolean);
  try {
    if (parts[0] === 'api') return await api(req, res, parts.slice(1));
    const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const file = path.join(ROOT, 'public', path.normalize(rel));
    if (!file.startsWith(path.join(ROOT, 'public'))) return json(res, 403, { error: 'forbidden' });
    fs.readFile(file, (err, data) => {
      if (err) return json(res, 404, { error: 'not found' });
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
      res.end(data);
    });
  } catch (e) {
    json(res, 400, { error: e.message });
  }
});

function openBrowser() {
  spawn('cmd.exe', ['/c', 'start', '', URL_SELF], { windowsHide: true, detached: true, stdio: 'ignore' }).unref();
}

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.log(`Already running at ${URL_SELF}`);
    if (OPEN) openBrowser();
    process.exit(0);
  }
  throw e;
});

server.listen(PORT, HOST, () => {
  console.log(`${sup.appName} running at ${URL_SELF}`);
  sup.autostart();
  if (OPEN) openBrowser();
});

// Children are not tied to our lifetime on Windows; take them down with us.
let exiting = false;
function shutdown() {
  if (exiting) return;
  exiting = true;
  sup.killAllSync();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGHUP', shutdown);
process.on('exit', () => { if (!exiting) sup.killAllSync(); });
