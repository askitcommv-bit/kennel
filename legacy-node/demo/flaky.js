// Pretends to be a server that crashes at a random moment.
const life = 5000 + Math.random() * 10000;
console.log(`flaky server up, will crash in ${(life / 1000).toFixed(1)}s`);
let i = 0;
setInterval(() => console.log(`handled request #${++i}`), 1200);
setTimeout(() => {
  console.error('FATAL: segmentation fault (simulated)');
  process.exit(1);
}, life);
