// One unit of work per run, like ai_worker.php; the watchdog loops it.
const job = Math.floor(Math.random() * 9000) + 1000;
const ms = 800 + Math.random() * 2000;
console.log(`picked job #${job}`);
setTimeout(() => {
  if (Math.random() < 0.1) {
    console.error(`job #${job} failed: upstream returned 502`);
    process.exit(2);
  }
  console.log(`job #${job} done in ${Math.round(ms)}ms`);
}, ms);
