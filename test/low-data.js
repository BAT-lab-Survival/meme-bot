// QUICK TEST (about 10 seconds): low data mode asks for the token list less often and skips
// scam checks on tokens that are nowhere near a buy rule. Switches low data mode on INSIDE this
// test only; settings.js is not changed.
//   Run:  node test/low-data.js
const os = require('os');
const fs = require('fs');
const path = require('path');
process.env.BOT_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'memebot-lowdata-'));

let shift = 0;
const realNow = Date.now;
Date.now = () => realNow() + shift;
const asked = [];
global.fetch = async (url) => {
  asked.push(String(url));
  return new Response(JSON.stringify({ data: [], included: [] }), { status: 200 });
};

const checks = require('../checks');
const feed = require('../feed');
require('../paper'); // gives the scam checks its "could this become a buy?" filter
const results = [];
const check = (ok, text) => { results.push(ok); console.log(ok ? 'PASS' : 'FAIL', text); };
const pages = (n) => asked.filter((u) => u.includes(`page=${n}`)).length;

(async () => {
  checks.getSettings().network.lowDataMode = true; // this test only
  await feed.getPools('new');
  check(pages(1) === 1 && pages(2) === 1 && pages(3) === 1, 'first load: pages 1, 2 and 3 asked once');
  shift += 30_000; await feed.getPools('new');
  check(pages(1) === 1, 'after 30 s: page 1 NOT asked again (normal mode would after 20 s)');
  shift += 35_000; await feed.getPools('new');
  check(pages(1) === 2 && pages(2) === 1, 'after 65 s: page 1 asked again, pages 2-3 not yet');
  shift += 9 * 60_000; await feed.getPools('new');
  check(pages(2) === 2 && pages(3) === 2, 'after 10+ minutes: pages 2-3 asked again');

  // Scam checks: a sleepy token (tiny volume) is skipped, a lively one is checked.
  const row = (token, volume1h) => ({ token, pool: 'pool-' + token, symbol: token, dex: 'raydium', liquidityUsd: 80000, volume1h, volume5m: volume1h / 12,
    change5m: 4, change1h: 20, buys1h: 200, sells1h: 100, marketCapUsd: 500000, fdvUsd: 500000 });
  const sleepy = row('SLEEPY', 500);
  const lively = row('LIVELY', 90000);
  checks.track([sleepy, lively]);
  const s = checks.judge(sleepy);
  check(/Skipped to save data/.test(s.checks.holders.reason), `sleepy token: scam checks skipped ("${s.checks.holders.reason.slice(0, 60)}…")`);
  check(s.overall !== 'PASS', 'a skipped token can never pass (so it can never be bought)');
  const l = checks.judge(lively);
  check(!/Skipped/.test(l.checks.holders.reason), 'lively token near the buy rule: scam checks run as normal');

  checks.getSettings().network.lowDataMode = false;
  const n = checks.judge(sleepy);
  check(!/Skipped/.test(n.checks.holders.reason), 'low data mode off: nothing is skipped');

  console.log(results.every(Boolean) ? `RESULT: all ${results.length} checks passed` : 'RESULT: some checks FAILED');
  process.exit(results.every(Boolean) ? 0 : 1);
})();
