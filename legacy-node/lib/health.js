'use strict';
const net = require('net');
const http = require('http');
const https = require('https');

// Each probe resolves to { ok, ms, error? } and never rejects.

function tcp(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let settled = false;
    const sock = net.connect({ host, port });
    const done = (ok, error) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve({ ok, ms: Date.now() - t0, error });
    };
    sock.setTimeout(timeoutMs, () => done(false, 'timeout'));
    sock.once('connect', () => done(true));
    sock.once('error', (e) => done(false, e.code || e.message));
  });
}

function httpGet(url, timeoutMs, okBelow) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let settled = false;
    const done = (ok, error, status) => {
      if (settled) return;
      settled = true;
      resolve({ ok, ms: Date.now() - t0, error, status });
    };
    let req;
    try {
      const lib = url.startsWith('https:') ? https : http;
      req = lib.get(url, { timeout: timeoutMs }, (res) => {
        res.resume();
        const ok = res.statusCode < okBelow;
        done(ok, ok ? undefined : `HTTP ${res.statusCode}`, res.statusCode);
      });
    } catch (e) {
      return done(false, e.message);
    }
    req.on('timeout', () => { req.destroy(); done(false, 'timeout'); });
    req.on('error', (e) => done(false, e.code || e.message));
  });
}

async function probe(h) {
  const timeoutMs = h.timeoutMs || 3000;
  if (h.type === 'tcp') return tcp(h.host || '127.0.0.1', h.port, timeoutMs);
  if (h.type === 'http') return httpGet(h.url, timeoutMs, h.okBelow || 500);
  return { ok: true, ms: 0 };
}

module.exports = { probe, tcp };
