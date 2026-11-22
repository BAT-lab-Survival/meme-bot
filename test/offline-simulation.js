// SIMULATION TEST: the internet goes down and comes back.
// Runs the real bot code (net.js, feed.js, checks.js, paper.js) against a FAKE internet
// (pretend GeckoTerminal / Jupiter / RugCheck / Solana answers), in its own temporary data
// folder, so your real trades are never touched. Takes about 9 minutes.
//   Run:  node test/offline-simulation.js
//
// Story:
//   0:00  internet works. One open pretend trade (XTEST, slightly down). Token YTEST is
//         watched but not yet a buy signal.
//   0:30  internet goes DOWN. While down, XTEST's price falls below its stop-loss,
//         and YTEST turns into a buy signal.
//   ~1:30 the bot should notice: OFFLINE mode, only 1 small test request every 30 s.
//   3:30  internet comes BACK. The bot should notice within 30 s, sell XTEST at the REAL
//         price with a stop-loss reason that mentions the offline time, and NOT buy YTEST
//         for 5 minutes.
//   ~8:40 YTEST may be bought (5 minutes after the internet came back).

const fs = require('fs');
const os = require('os');
const path = require('path');

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'memebot-sim-'));
process.env.BOT_DATA_DIR = DIR;

const T0 = Date.now();
const at = () => `${String(Math.floor((Date.now() - T0) / 60000)).padStart(1, '0')}:${String(Math.floor(((Date.now() - T0) / 1000) % 60)).padStart(2, '0')}`;
const say = (...a) => console.log(`[sim ${at()}]`, ...a);

// ---------------- the fake internet ----------------
const SOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const X = 'XTestMint1111111111111111111111111111111111';
const Y = 'YTestMint1111111111111111111111111111111111';
const POOL_X = 'PoolX111111111111111111111111111111111111111';
const POOL_Y = 'PoolY111111111111111111111111111111111111111';
const SOL_USD = 150;
const world = { down: false, xValueUsd: 2.0, ySignal: false };
const calls = []; // { t, url, failed }

function geckoPage(url) {
  if (!/page=1/.test(url)) return { data: [], included: [] };
  const row = (mint, pool, sym, ch5, ch1) => ({
    attributes: {
      address: pool, name: `${sym} / SOL`, base_token_price_usd: '0.001',
      price_change_percentage: { m5: String(ch5), h1: String(ch1) },
      volume_usd: { m5: '15000', h1: '100000', h24: '900000' },
      reserve_in_usd: '80000', fdv_usd: '500000', market_cap_usd: '500000',
      transactions: { h1: { buys: 200, sells: 100 } },
      pool_created_at: new Date(Date.now() - 6 * 3600_000).toISOString(),
    },
    relationships: { base_token: { data: { id: 'solana_' + mint } }, dex: { data: { id: 'raydium' } } },
  });
  return {
    data: [row(X, POOL_X, 'XTEST', 0, 5), row(Y, POOL_Y, 'YTEST', world.ySignal ? 5 : 0, 20)],
    included: [X, Y].map((m) => ({ type: 'token', id: 'solana_' + m, attributes: { address: m, symbol: m === X ? 'XTEST' : 'YTEST', name: m === X ? 'X Test' : 'Y Test' } })),
  };
}

function jupQuote(u) {
  const inM = u.searchParams.get('inputMint');
  const outM = u.searchParams.get('outputMint');
  const amount = Number(u.searchParams.get('amount'));
  let out;
  if (inM === SOL && outM === USDC) out = (amount / 1e9) * SOL_USD * 1e6;
  else if (inM === SOL && outM === Y) out = amount * 1000;
  else if (inM === Y && outM === SOL) out = (amount / 1000) * 0.97;
  else if (inM === X && outM === SOL) out = ((world.xValueUsd / SOL_USD) * 1e9) * (amount / 1e9);
  else if (inM === SOL && outM === X) out = amount;
  else return { status: 400, body: { error: 'COULD_NOT_FIND_ANY_ROUTE' } };
  return { status: 200, body: { outAmount: String(Math.floor(out)) } };
}

function rugReport() {
  return {
    topHolders: Array.from({ length: 20 }, (_, i) => ({ address: 'acct' + i, owner: 'owner' + i, pct: 1 })),
    markets: [{ pubkey: POOL_Y, lp: { baseUSD: 40000, quoteUSD: 40000, lpLockedPct: 100, lpLockedUSD: 80000 } },
      { pubkey: POOL_X, lp: { baseUSD: 40000, quoteUSD: 40000, lpLockedPct: 100, lpLockedUSD: 80000 } }],
    totalMarketLiquidity: 80000, totalHolders: 5000, knownAccounts: {}, risks: [],
  };
}

function answer(url, opts) {
  const u = new URL(url);
  if (opts && opts.method === 'HEAD') return { status: 200, body: null };
  if (u.hostname === 'api.geckoterminal.com') return { status: 200, body: geckoPage(url) };
  if (u.hostname === 'lite-api.jup.ag' && u.pathname.includes('/quote')) return jupQuote(u);
  if (u.hostname === 'lite-api.jup.ag' && u.pathname.includes('/search')) return { status: 200, body: [] };
  if (u.hostname === 'api.rugcheck.xyz') return { status: 200, body: rugReport() };
  if (u.hostname.includes('solana')) {
    const req = JSON.parse(opts.body);
    if (req.method === 'getHealth') return { status: 200, body: { jsonrpc: '2.0', id: 1, result: 'ok' } };
    const value = req.params[0].map(() => ({ owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', data: { parsed: { type: 'mint', info: { decimals: 6, mintAuthority: null, freezeAuthority: null } } } }));
    return { status: 200, body: { jsonrpc: '2.0', id: 1, result: { value } } };
  }
  return { status: 404, body: { error: 'unknown' } };
}

global.fetch = async (url, opts = {}) => {
  url = String(url);
  await new Promise((r) => setTimeout(r, 30));
  calls.push({ t: Date.now(), url, failed: world.down });
  if (world.down) {
    const e = new TypeError('fetch failed');
    e.cause = { code: 'ENOTFOUND' };
    throw e;
  }
  const a = answer(url, opts);
  return new Response(a.body == null ? null : JSON.stringify(a.body), { status: a.status, headers: { 'content-type': 'application/json' } });
};

// ---------------- one open trade to start with ----------------
fs.writeFileSync(path.join(DIR, 'paper-state.json'), JSON.stringify({
  createdAt: new Date().toISOString(), emergencyStop: false,
  versions: {
    A: {
      cash: 98, baselineUsd: 100, status: 'running', shutdownReason: null, day: new Date().toLocaleDateString('en-CA'),
      dayStartEquity: 100, dailyStopped: false, closed: [], events: [], lastSold: {},
      positions: [{ id: 'sim1', token: X, symbol: 'XTEST', name: 'X Test', pool: POOL_X, boughtAt: new Date().toISOString(),
        spentUsd: 2, sizePercent: 2, rawBought: '1000000000', rawAmount: '1000000000', costUsd: 0, receivedUsd: 0,
        peakValuePerRaw: null, firstTargetDone: false, sells: [], rulesId: 'sim', buyReason: 'simulation' }],
    },
  },
}));

// ---------------- run the real bot code ----------------
const net = require('../net');
const checks = require('../checks');
const paper = require('../paper');
net.init();
checks.start();
paper.start();

const results = [];
const check = (ok, text) => { results.push({ ok, text }); say(ok ? 'PASS' : 'FAIL', text); };
const events = () => Object.fromEntries(paper.summary().versions.map((v) => [v.key, v.events]));
const allEvents = () => paper.summary().versions.flatMap((v) => v.events.map((e) => ({ v: v.key, ...e })));
let downAt;
let offlineAt;
let backAt;
let onlineAt;

const timers = [
  [30_000, () => {
    const s = paper.summary();
    check(s.versions.find((v) => v.key === 'A').open.length === 1, 'before the outage: XTEST is still open (it was only slightly down)');
    world.down = true; downAt = Date.now();
    world.xValueUsd = 1.4; // falls well below the 20% stop-loss while we can't see it
    world.ySignal = true;  // and YTEST becomes a buy signal while we can't see it
    say('>>> INTERNET GOES DOWN (XTEST drops 30% and YTEST becomes a buy signal, but the bot cannot see it)');
  }],
  [210_000, () => {
    check(!!offlineAt, `offline mode was switched on (${offlineAt ? Math.round((offlineAt - downAt) / 1000) + ' s after the internet went down' : 'never'})`);
    const during = calls.filter((c) => offlineAt && c.t > offlineAt + 1000 && c.t <= Date.now());
    const minutes = offlineAt ? (Date.now() - offlineAt) / 60000 : 0;
    check(during.length <= Math.ceil(minutes * 2) + 1, `while offline only ${during.length} requests were sent in ${minutes.toFixed(1)} minutes (allowed: one every 30 s)`);
    const s = paper.summary();
    check(s.versions.find((v) => v.key === 'A').open.length === 1, 'while offline: XTEST was NOT sold (no price available)');
    check(allEvents().filter((e) => e.type === 'BUY').length === 0, 'while offline: nothing was bought');
    check(/OFFLINE since/.test((s.engine.warnings || [])[0] || ''), 'the page shows "OFFLINE since <time>"');
    world.down = false; backAt = Date.now();
    say('>>> INTERNET COMES BACK');
  }],
];
for (const [ms, fn] of timers) setTimeout(fn, ms);

// Watch the bot.
const poll = setInterval(() => {
  const c = net.connection();
  if (c.offline && !offlineAt) { offlineAt = Date.now(); say(`bot says: OFFLINE since ${c.offlineSince}`); }
  if (!c.offline && offlineAt && backAt && !onlineAt) { onlineAt = Date.now(); say(`bot says: internet back (${Math.round((onlineAt - backAt) / 1000)} s after it came back)`); }
}, 500);

let soldChecked = false;
const watch = setInterval(() => {
  if (!onlineAt) return;
  const evs = allEvents();
  const sell = evs.find((e) => e.type === 'SELL' && e.symbol === 'XTEST');
  if (sell && !soldChecked) {
    soldChecked = true;
    say('SELL reason:', sell.reason);
    check(/Stop-loss/.test(sell.reason), 'after reconnect: XTEST was sold by its stop-loss');
    check(/offline/.test(sell.reason), 'the sell reason mentions that the bot was offline');
    check(Math.abs(sell.usd - (1.4 * 0.99 - 0.01)) < 0.02, `it was sold at the REAL price after the reconnect ($${sell.usd.toFixed(2)}, expected about $1.38)`);
  }
  const buys = evs.filter((e) => e.type === 'BUY');
  if (buys.length) {
    const firstBuy = Math.min(...buys.map((b) => new Date(b.time).getTime()));
    check(firstBuy - onlineAt >= 5 * 60_000 - 1000, `first buy (${buys[0].symbol}) came ${((firstBuy - onlineAt) / 60000).toFixed(2)} minutes after the internet came back (must be 5+)`);
    finish();
  } else if (Date.now() - onlineAt > 7 * 60_000) {
    check(false, 'no buy happened within 7 minutes after the reconnect (expected one after 5 minutes)');
    finish();
  }
}, 1000);

function finish() {
  clearInterval(poll); clearInterval(watch);
  const periods = JSON.parse(fs.readFileSync(path.join(DIR, 'offline-periods.json'), 'utf8'));
  const p = periods.find((x) => x.kind === 'internet');
  check(!!(p && p.end && p.seconds > 0), `the offline period was recorded: ${p ? `${net.stamp(p.start)} to ${net.stamp(p.end)} (${p.seconds} s)` : 'missing'}`);
  const e = events().A.map((x) => x.reason).filter((r) => /OFFLINE|Internet is back|Buying allowed again/.test(r));
  check(e.length >= 3, `history notes: ${e.length} offline/back/buying-allowed notes in version A`);
  const failed = results.filter((r) => !r.ok);
  console.log('');
  console.log(failed.length ? `RESULT: ${failed.length} of ${results.length} checks FAILED` : `RESULT: all ${results.length} checks passed`);
  console.log(`(test data folder: ${DIR})`);
  process.exit(failed.length ? 1 : 0);
}

setTimeout(() => { check(false, 'test took too long'); finish(); }, 15 * 60_000).unref();
