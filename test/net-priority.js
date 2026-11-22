// QUICK TEST (a few seconds): on a slow/shaky connection, open-trade prices go first,
// then the token list, then scam checks; and waits grow when answers are slow.
//   Run:  node test/net-priority.js
const os = require('os');
const fs = require('fs');
const path = require('path');
process.env.BOT_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'memebot-prio-'));

const started = [];
global.fetch = async (url) => {
  started.push(String(url));
  await new Promise((r) => setTimeout(r, 300));
  return new Response('{}', { status: 200 });
};

const net = require('../net');
const results = [];
const check = (ok, text) => { results.push(ok); console.log(ok ? 'PASS' : 'FAIL', text); };

(async () => {
  // A shaky connection: 2 of the last 5 tries failed.
  for (const ok of [true, false, true, false, true]) net._test.noteTry(ok, ok ? 500 : null);
  check(net.quality() === 'SHAKY', `connection is seen as shaky (${net.quality()})`);

  const jobs = [
    ['check-1', 2], ['check-2', 2], ['check-3', 2],
    ['list-1', 1], ['list-2', 1], ['list-3', 1],
    ['trade-price', 0],
  ].map(([name, priority]) => net.request('jupiter', `https://example.test/${name}`, {}, { priority }));
  await Promise.all(jobs);
  const order = started.map((u) => u.split('/').pop());
  console.log('   order the requests were sent in:', order.join(' → '));
  const idx = (n) => order.indexOf(n);
  check(idx('trade-price') < idx('check-2') && idx('trade-price') < idx('list-3'), 'the open-trade price went ahead of waiting token-list and scam-check requests');
  check(idx('list-3') < idx('check-2'), 'the token list went ahead of waiting scam checks');
  check(order.slice(0, 3).filter((n) => n.startsWith('check')).length <= 1, 'scam checks never took more than 1 of the 3 slots on a shaky connection');

  // Slow answers: waits get longer by themselves.
  const before = net.connection().waitLimitSeconds;
  for (let i = 0; i < 15; i++) net._test.noteTry(true, 9000);
  const c = net.connection();
  check(c.waitLimitSeconds > before, `wait before giving up grew from ${before}s to ${c.waitLimitSeconds}s after slow (9s) answers`);
  check(c.waitLimitSeconds <= 90, 'and stays within the 90s maximum from settings.js');

  console.log(results.every(Boolean) ? `RESULT: all ${results.length} checks passed` : 'RESULT: some checks FAILED');
  process.exit(results.every(Boolean) ? 0 : 1);
})();
