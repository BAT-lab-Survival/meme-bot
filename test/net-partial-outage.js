// QUICK TEST (instant, uses a pretend clock):
//  - one service broken but others working  -> NOT offline (only that service shows trouble)
//  - everything failing for a minute         -> OFFLINE
//   Run:  node test/net-partial-outage.js
const os = require('os');
const fs = require('fs');
const path = require('path');
process.env.BOT_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'memebot-partial-'));

let fakeNow = Date.now();
Date.now = () => fakeNow;
global.fetch = async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }); };

const net = require('../net');
const { noteTry } = net._test;
const results = [];
const check = (ok, text) => { results.push(ok); console.log(ok ? 'PASS' : 'FAIL', text); };

// 2 minutes: Jupiter and RugCheck fail every try, GeckoTerminal and Solana keep answering.
for (let s = 0; s < 120; s += 2) {
  fakeNow += 2000;
  noteTry(false, null, 'lite-api.jup.ag');
  noteTry(false, null, 'lite-api.jup.ag');
  noteTry(false, null, 'api.rugcheck.xyz');
  if (s % 10 === 0) { noteTry(true, 400, 'api.geckoterminal.com'); noteTry(true, 300, 'api.mainnet-beta.solana.com'); }
}
check(!net.isOffline(), `two broken services while others answer: NOT offline (connection shown as ${net.quality()})`);

// Now everything fails for 70 seconds.
for (let s = 0; s < 70; s += 2) {
  fakeNow += 2000;
  for (const h of ['lite-api.jup.ag', 'api.rugcheck.xyz', 'api.geckoterminal.com', 'api.mainnet-beta.solana.com']) noteTry(false, null, h);
}
check(net.isOffline(), `everything failing for over a minute: OFFLINE (since ${net.connection().offlineSince})`);

console.log(results.every(Boolean) ? `RESULT: all ${results.length} checks passed` : 'RESULT: some checks FAILED');
process.exit(results.every(Boolean) ? 0 : 1);
