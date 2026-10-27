// An HTTP API that silently stops responding: process alive, service dead.
const http = require('http');
const hangAfter = 25000;
const t0 = Date.now();
http.createServer((req, res) => {
  if (Date.now() - t0 > hangAfter) return; // never answer
  res.end('ok');
}).listen(7790, '127.0.0.1', () => console.log('hanging API listening on :7790'));
setTimeout(() => console.error('WARN: event loop wedged (simulated) — requests will now hang'), hangAfter);
setInterval(() => console.log('still alive (pid ' + process.pid + ')'), 5000);
