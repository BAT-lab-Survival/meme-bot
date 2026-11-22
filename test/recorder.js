// QUICK TEST (about 30 seconds): the Recorder. Uses a fake internet and its own temporary
// data folder, so the real data/recorder.db and settings.js are not touched.
//   Run:  node test/recorder.js   (or: npm run test-recorder)
const os = require('os');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { execFileSync } = require('child_process');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'memebot-recorder-'));
process.env.BOT_DATA_DIR = TMP;

const results = [];
const check = (ok, text) => { results.push(!!ok); console.log(ok ? 'PASS' : 'FAIL', text); };
const near = (a, b) => a != null && Math.abs(a - b) < 1e-6;

const { RecorderDb } = require('../recorder-db');

// ---------- Part 1: the database on its own, with made-up times ----------
function part1() {
  const db = new RecorderDb(path.join(TMP, 'part1.db'));
  const cfg = { normal: { maxRequestsPerCycle: 20 } };
  const T = 1_800_000_000; // a fixed time (seconds)
  const row = (mint, pool, extra = {}) => ({ mint, symbol: mint, pool, dex: 'pumpswap', lists: 1, price: 0.001, mcap: 100000, liq: 20000,
    vol5m: 1000, vol1h: 9000, buys5m: 10, sells5m: 5, buys1h: 100, sells1h: 50, chg5m: 3, chg1h: 10,
    createdAt: new Date((T - 3600) * 1000).toISOString(), graduated: true, overall: 'FAIL',
    checks: { sellable: { status: 'PASS', reason: 'Sold fine' }, creator: { status: 'PASS', reason: 'No powers' },
      holders: { status: 'FAIL', reason: 'Top wallet owns 40%' }, depth: { status: 'CHECKING', reason: 'Testing' } }, ...extra });

  const r = db.saveSnapshot(T, [row('AAA', 'pA1'), row('AAA', 'pA2', { lists: 3 }), row('BBB', 'pB1')], cfg, false);
  check(r.saved === 3 && r.coins === 2 && r.newCoins === 2 && r.samplePct === 100, `snapshot: 3 rows, 2 coins, everyone followed when few coins (${JSON.stringify(r)})`);
  const v = db.db.prepare("SELECT * FROM snapshot_view WHERE pool = 'pA2'").get();
  check(v && v.lists === 'new+trending' && v.holders === 'FAIL' && v.holders_why === 'Top wallet owns 40%' && v.age_min === 60 && v.graduated === 1 && v.buys5m === 10,
    'snapshot keeps lists, scam-check results with reasons, age, graduation, 5-min buys');
  check(db.db.prepare('SELECT COUNT(*) AS n FROM texts').get().n === 4, 'each scam-check reason sentence is stored only once');

  let due = db.due(T, cfg, false, T);
  check(due.total === 2, `right after the snapshot both coins need a price (${due.total})`);
  db.savePrices(due.mints.map((m) => ({ mint: m, t: T + 10, price: 1, liq: 5000 })));
  check(db.due(T + 4 * 60, cfg, false).total === 0, 'nothing due 4 minutes later');
  check(db.due(T + 5 * 60, cfg, false).total === 2, 'due again after 5 minutes (first 2 hours = every 5 min)');
  // After 2 h (and > 1 h since last on a list): every 15 minutes.
  db.savePrices(['AAA', 'BBB'].map((m) => ({ mint: m, t: T + 3 * 3600, price: 1, liq: 5000 })));
  check(db.due(T + 3 * 3600 + 6 * 60, cfg, false).total === 0 && db.due(T + 3 * 3600 + 15 * 60, cfg, false).total === 2, 'older coins: every 15 minutes');
  check(db.due(T + 3 * 3600 + 15 * 60, cfg, true).total === 0, 'low data mode: older coins only every 60 minutes');
  check(db.due(T + 25 * 3600, cfg, false).total === 0, 'not followed any more 24 hours after last seen');

  // Too many coins: only a fair sample of NEW coins is followed.
  const many = Array.from({ length: 3000 }, (_, i) => row('M' + i, 'pm' + i));
  db.saveSnapshot(T + 60, many, cfg, false);
  const r2 = db.saveSnapshot(T + 120, Array.from({ length: 2000 }, (_, i) => row('N' + i, 'pn' + i)), cfg, false);
  const share = db.db.prepare("SELECT AVG(sampled) AS a FROM coins WHERE mint LIKE 'N%'").get().a * 100;
  check(r2.samplePct < 100 && Math.abs(share - r2.samplePct) < 5, `too many coins: ${r2.samplePct}% sample chosen, ${share.toFixed(1)}% of new coins really followed`);
  check(db.db.prepare("SELECT COUNT(DISTINCT sample_pct) AS n FROM coins WHERE mint LIKE 'N%'").get().n === 1, 'each coin records the sample size it was chosen with');
  const dueMany = db.due(T + 180, cfg, false, T + 120);
  check(dueMany.mints.length <= 1000 && dueMany.total > dueMany.mints.length, `due list is capped at the request budget (${dueMany.mints.length} of ${dueMany.total})`);

  // Outcomes: a made-up price path for coin CCC.
  const t0 = T + 1000;
  db.saveSnapshot(t0, [row('CCC', 'pC')], cfg, false);
  db.db.prepare("UPDATE coins SET sampled = 1 WHERE mint = 'CCC'").run(); // make sure this test coin is in the sample
  const path_ = [[0, 1], [300, 1.2], [600, 0.8], [900, 1.1], [1800, 1.5], [3600, 2], [7200, 0.4], [4 * 3600, 0.5], [12 * 3600, 5], [24 * 3600, 3], [24 * 3600 + 300, null]];
  db.savePrices(path_.map(([dt, p]) => ({ mint: 'CCC', t: t0 + 20 + dt, price: p, liq: 1 })));
  db.computeOutcomes(t0 + 26 * 3600, 5000);
  const o = db.db.prepare("SELECT o.* FROM outcomes o JOIN snapshots s ON s.id = o.snapshot_id JOIN coins c ON c.id = s.coin_id WHERE c.mint = 'CCC'").get();
  check(o && near(o.base, 1) && near(o.p15, 10) && near(o.lo15, -20) && near(o.hi15, 20), `after 15 min: +10%, lowest -20%, highest +20% (${o && [o.p15, o.lo15, o.hi15].map((x) => x && x.toFixed(1))})`);
  check(o && near(o.p60, 100) && near(o.p240, -50) && near(o.lo240, -60) && near(o.p1440, 200) && near(o.hi1440, 400), 'after 1 h +100%, 4 h -50% (low -60%), 24 h +200% (high +400%)');
  check(o && o.noprice_after_min === 1445, 'records when Jupiter stopped having a price');

  // Gaps.
  db.setConditions(T, { offline: 'Internet down' });
  db.setConditions(T + 600, { offline: 'Internet down' });
  db.setConditions(T + 900, { offline: null });
  const g = db.db.prepare("SELECT * FROM gaps WHERE kind = 'offline'").all();
  check(g.length === 1 && g[0].start === T && g[0].end === T + 900, 'an offline gap is opened once and closed when the internet is back');
  db.alive(T + 1000);
  db.startup(T + 1000 + 3600, cfg);
  check(db.db.prepare("SELECT * FROM gaps WHERE kind = 'bot-off'").get().end === T + 4600, 'a stopped bot is recorded as a gap when it starts again');

  // Clean-up: data older than 10 weeks is deleted, newer data stays.
  const old = T - 11 * 7 * 86400;
  db.saveSnapshot(old, [row('OLD', 'pOld')], cfg, false);
  db.savePrices([{ mint: 'OLD', t: old + 10, price: 1, liq: 1 }]);
  db.db.prepare('UPDATE coins SET follow_until = ?, last_seen = ? WHERE mint = ?').run(old + 86400, old, 'OLD');
  const before = db.db.prepare('SELECT COUNT(*) AS n FROM snapshots').get().n;
  db.cleanup(T + 2 * 86400, cfg);
  const after = db.db.prepare('SELECT COUNT(*) AS n FROM snapshots').get().n;
  check(after === before - 1 && !db.db.prepare("SELECT 1 FROM coins WHERE mint = 'OLD'").get(), `old data deleted after 10 weeks (${before} -> ${after} snapshots, old coin gone)`);

  // Storage limit: pretend the file is too big -> the oldest day is deleted, never the last day.
  db.saveSnapshot(T + 5 * 86400, [row('NEWEST', 'pNew')], cfg, false);
  db.usedBytes = () => 3 * 1024 ** 3;
  const c = db.cleanup(T + 5 * 86400, cfg);
  check(c.reason === 'storage limit reached' && c.deleted > 0 && db.db.prepare("SELECT COUNT(*) AS n FROM snapshots WHERE t >= ?").get(T + 4 * 86400).n === 1,
    'storage limit: oldest days deleted first, the newest data kept');
  delete db.usedBytes;
  const s = db.stats(T + 5 * 86400);
  check(s.snapshots > 0 && Array.isArray(s.gaps) && s.bytesUsed > 0 && s.outcomes === 0, 'page numbers are available (the old outcome went with its deleted snapshot)');
  db.close();
}

// ---------- Part 2: the real recorder rounds, with a fake internet ----------
async function part2() {
  const asked = [];
  let trading = 0;
  global.fetch = async (url) => {
    url = String(url);
    asked.push(url);
    if (url.includes('/price/v3')) {
      const ids = new URL(url).searchParams.get('ids').split(',');
      const body = Object.fromEntries(ids.filter((m) => !m.endsWith('9')).map((m) => [m, { usdPrice: 0.5, liquidity: 1000 }])); // coins ending in 9: no price
      return new Response(JSON.stringify(body), { status: 200 });
    }
    if (url.includes('trade-price')) { trading++; await new Promise((r) => setTimeout(r, 400)); }
    return new Response('{}', { status: 200 });
  };
  const net = require('../net');
  const feed = require('../feed');
  const checks = require('../checks');
  const recorder = require('../recorder');
  const s = checks.getSettings();
  s.recorder.normal.secondsBetweenRequests = 2; // this test only (faster)
  let page1At = Date.now();
  const rows = (view) => Array.from({ length: 60 }, (_, i) => ({ token: `${view}-mint-${i}`, pool: `${view}-pool-${i}`, symbol: 'S' + i, dex: 'pumpswap',
    priceUsd: 0.5, liquidityUsd: 9000, volume5m: 10, volume1h: 100, buys5m: 1, sells5m: 1, buys1h: 5, sells1h: 4, createdAt: new Date().toISOString() }));
  feed.peekPools = (view) => ({ page1At, rows: rows(view) });

  await recorder._test.boot();
  const t1 = Math.floor(Date.now() / 1000);
  await recorder._test.round(t1);
  const priceAsks = asked.filter((u) => u.includes('/price/v3'));
  const sizes = priceAsks.map((u) => new URL(u).searchParams.get('ids').split(',').length);
  check(priceAsks.length === 3 && Math.max(...sizes) <= 50, `120 coins priced with ${priceAsks.length} requests of up to 50 coins (${sizes.join(', ')})`);
  check(!asked.some((u) => u.includes('geckoterminal')), 'the snapshot used no extra GeckoTerminal requests');
  let st = await recorder._test.call('stats', { t: Math.floor(Date.now() / 1000) + 400 });
  check(st.snapshots === 120 && st.prices === 120 && st.lastCycle.priced === 120 && st.lastCycle.bytes > 0, `round saved 120 snapshots + 120 prices, data use measured (${st.lastCycle.bytes} bytes)`);

  // Trading goes first: while 4 trade-price requests run, the recorder's request waits.
  const order = [];
  const trades = [1, 2, 3, 4].map((i) => net.request('jupiter', `https://example.test/trade-price-${i}`, {}, { priority: 0 }).then(() => order.push('trade')));
  const rec = net.request('recorder', 'https://lite-api.jup.ag/price/v3?ids=x', {}, { priority: 3, waits: [] }).then(() => order.push('recorder'));
  await Promise.all([...trades, rec]);
  check(order[0] === 'trade' && order.indexOf('recorder') >= 1, `recorder request waited until trading made room (${order.join(', ')})`);

  // Token list too old -> no snapshots, a gap is recorded.
  page1At = Date.now() - 10 * 60_000;
  await recorder._test.round(t1 + 300);
  st = await recorder._test.call('stats', { t: t1 + 1000 });
  check(st.gaps.some((g) => g.kind === 'list-old' && !g.end), 'old token list: no snapshot, gap recorded');
  page1At = Date.now();

  // Offline: nothing is asked, a gap is recorded; it closes when the internet is back.
  net._test.goOffline(Date.now() - 60_000);
  const n0 = asked.length;
  await recorder._test.round(t1 + 600);
  check(asked.length === n0, 'offline: no internet requests at all');
  net._test.goOnline('test');
  await recorder._test.round(t1 + 900);
  st = await recorder._test.call('stats', { t: t1 + 2000 });
  const off = st.gaps.find((g) => g.kind === 'offline');
  check(off && off.end && st.gaps.find((g) => g.kind === 'list-old').end, 'gaps close again when things are back to normal');

  // Low data mode: fewer requests per round.
  s.network.lowDataMode = true;
  const due = await recorder._test.call('due', { t: t1 + 900 + 16 * 60, lowData: true, roundT: null });
  check(due.max === 200, `low data mode: at most 200 coins per round (${due.max})`);
  s.network.lowDataMode = false;

  // Export to one file.
  const out = execFileSync(process.execPath, [path.join(__dirname, '..', 'export-recorder.js'), '--json'], { env: process.env }).toString();
  const res = JSON.parse(out.trim().split('\n').pop()).result;
  check(res.ok && fs.existsSync(res.file) && res.file.endsWith('.db.gz'), `export made one file: ${res.ok ? path.basename(res.file) : res.error}`);
  if (res.ok) {
    const copy = path.join(TMP, 'unzipped.db');
    fs.writeFileSync(copy, zlib.gunzipSync(fs.readFileSync(res.file)));
    const { DatabaseSync } = require('node:sqlite');
    const d = new DatabaseSync(copy);
    const n = d.prepare('SELECT COUNT(*) AS n FROM snapshot_view').get().n;
    d.close();
    check(n === 240, `the exported file opens and holds all snapshots (${n})`);
  }
  recorder.stop();
}

(async () => {
  try {
    part1();
    await part2();
  } catch (e) {
    console.log('FAIL test crashed:', e.stack);
    results.push(false);
  }
  const failed = results.filter((x) => !x).length;
  console.log(failed ? `\n${failed} of ${results.length} checks FAILED` : `\nAll ${results.length} checks passed.`);
  process.exit(failed ? 1 : 0);
})();
