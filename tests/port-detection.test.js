// Checks ui/app.js detectPort against the same cases the Rust test uses (tests/port-cases.json).
// Run: node tests/port-detection.test.js
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, '../ui/app.js'), 'utf8');
const detectPort = new Function(`${src.match(/function detectPort[\s\S]*?\n}\n/)[0]}; return detectPort;`)();
const cases = JSON.parse(fs.readFileSync(path.join(__dirname, 'port-cases.json'), 'utf8'));
let failed = 0;
for (const [cmd, want] of cases) {
  const got = detectPort(cmd);
  if (got !== want) { failed++; console.error(`FAIL ${cmd}\n  want ${want}, got ${got}`); }
}
console.log(failed ? `${failed} of ${cases.length} failed` : `all ${cases.length} port cases pass`);
process.exit(failed ? 1 : 0);
