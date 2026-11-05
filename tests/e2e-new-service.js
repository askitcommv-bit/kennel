// End-to-end check of creating a service in the real app (the new-service form once reloaded
// the page instead of saving; unit tests could not see it). Drives Kennel's WebView over CDP.
//
// Run it against a separate copy so it never touches your own Kennel or config:
//   set CARGO_TARGET_DIR=%TEMP%\kennel-e2e & set TAURI_CONFIG={"identifier":"dev.kennel.e2e"}
//   cargo build --release
//   set KENNEL_HOME=%TEMP%\kennel-e2e-home & set WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9333
//   start "" %TEMP%\kennel-e2e\release\kennel.exe --hidden
//   node tests/e2e-new-service.js 9333 group
// Then check that %TEMP%\kennel-e2e-home\config\services.json contains "seek-encode".
const PORT = process.argv[2] || 9333;
const WITH_GROUP = process.argv[3] === 'group';

async function main() {
  let targets = [];
  for (let i = 0; i < 40 && !targets.length; i++) {
    try { targets = (await (await fetch(`http://127.0.0.1:${PORT}/json`)).json()).filter((t) => t.type === 'page'); }
    catch { await new Promise((r) => setTimeout(r, 500)); }
  }
  if (!targets.length) throw new Error('no WebView page on the debugging port');
  const ws = new WebSocket(targets[0].webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r));
  let id = 0;
  const pending = new Map();
  const events = [];
  ws.addEventListener('message', (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    else if (msg.method === 'Runtime.exceptionThrown') events.push('EXCEPTION ' + JSON.stringify(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text));
    else if (msg.method === 'Runtime.consoleAPICalled') events.push('console.' + msg.params.type + ' ' + msg.params.args.map((a) => a.value ?? a.description).join(' '));
    else if (msg.method === 'Page.frameNavigated' || msg.method === 'Page.loadEventFired') events.push('PAGE ' + msg.method);
  });
  const send = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  const run = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: `(async () => { ${expr} })()`, awaitPromise: true, returnByValue: true });
    if (!r.result) return { cdpError: r.error };
    if (r.result.exceptionDetails) return { error: r.result.exceptionDetails.exception?.description };
    return r.result.result.value;
  };
  await send('Runtime.enable');
  await send('Page.enable');
  await new Promise((r) => setTimeout(r, 1500));

  const out = {};
  out.startPage = await run(`return document.querySelector('h1')?.textContent`);
  out.fill = await run(`
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    document.getElementById('addSvc').click(); await wait(200);
    const f = document.getElementById('form');
    const type = (el, v) => { el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); };
    type(f.elements.name, 'seek&encode');
    type(f.elements.command, 'python -m http.server 8091');
    const sel = f.elements.group;
    if (!${WITH_GROUP}) return { page: document.querySelector('h1')?.textContent, group: sel.value };
    sel.value = '__new__'; sel.dispatchEvent(new Event('change', { bubbles: true })); await wait(300);
    document.getElementById('dlgInput').value = 'E2E group';
    document.querySelector('[data-dlg="ok"]').click(); await wait(800);
    return { page: document.querySelector('h1')?.textContent, group: sel.value, autostartSwitch: !!document.getElementById('newAutostart') };`);
  await new Promise((r) => setTimeout(r, 300));
  out.submit = await run(`
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    document.querySelector('#savebar [type="submit"]').click(); await wait(1500);
    return { page: document.querySelector('h1')?.textContent, saveMsg: document.getElementById('saveMsg')?.textContent,
             toasts: [...document.querySelectorAll('.toast')].map((t) => t.textContent), inSidebar: !!document.querySelector('#groups .row[data-id="seek-encode"]') };`);
  await new Promise((r) => setTimeout(r, 1500));
  out.afterwards = await run(`return { page: document.querySelector('h1')?.textContent, url: location.href }`);
  out.events = events;
  console.log(JSON.stringify(out, null, 2));
  ws.close();
}
main().catch((e) => { console.error(e); process.exit(1); });
