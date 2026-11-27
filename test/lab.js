// TEST (about 1 minute): the Lab, with MADE-UP Recorder data in a temporary folder.
// The real data/ folder (trades, Recorder, reports) is never touched.
//   Run:  node test/lab.js   (or: npm run test-lab)
const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'memebot-lab-'));
process.env.BOT_DATA_DIR = TMP;

const results = [];
const check = (ok, text) => { results.push(!!ok); console.log(ok ? 'PASS' : 'FAIL', text); };
const near = (a, b, tol = 0.01) => Math.abs(a - b) <= tol;

const sim = require('../lab-sim');
const rules = require('../rules');
const learnLib = require('../lab-learn');
const { runLab, normLab } = require('../lab-run');
const labVersions = require('../lab-versions');
const { RecorderDb } = require('../recorder-db');
const realSettings = require('../settings');

// ---------- Part 1: the trade simulator ----------
function part1() {
  const cm = sim.costModel({ networkFeeUsd: 0.01, extraSlippagePercent: 1 }, 1, 1);
  const path5 = (prices, step = 300) => ({ ts: prices.map((_, i) => (i + 1) * step), ps: prices });
  const run = (prices, plan, step) => { const p = path5(prices, step); return sim.simulate(p.ts, p.ps, 0, p.ts.length, 0, 1, { stopLossPercent: 20, ...plan }, cm); };
  const flat = run(Array(288).fill(1), { takeProfitPercent: 40 });
  check(flat.ret < -4 && flat.ret > -6 && sim.WHY[flat.why] === 'still open after 24 h', `flat price: costs alone lose about 5% (fees + slippage both ways): ${flat.ret.toFixed(2)}%`);
  const tp = run([1.1, 1.2, 1.9], { takeProfitPercent: 40 });
  check(near(tp.ret, 40) && sim.WHY[tp.why] === 'target', `a jump past the target is sold AT the target (+40%), not at +90%: ${tp.ret.toFixed(2)}%`);
  const sl = run([0.95, 0.6], { takeProfitPercent: 40 });
  check(sl.ret < -20 && sim.WHY[sl.why] === 'stop-loss', `stop-loss sells at the (worse) price seen: ${sl.ret.toFixed(1)}%`);
  const hole = sim.simulate([300, 300 + 40 * 60], [1.0, 1.6], 0, 2, 0, 1, { stopLossPercent: 20, takeProfitPercent: 40 }, cm);
  check(near(hole.ret, -20) && sim.WHY[hole.why] === 'stop-loss assumed (data gap)', `after a 40-minute data gap, "target or stop-loss first?" is unknown: stop-loss assumed (${hole.ret.toFixed(2)}%)`);
  const dead = run([1.1, NaN, NaN], { takeProfitPercent: 40 });
  check(dead.ret < -99 && sim.WHY[dead.why] === 'no price any more', `no price any more = worth $0: ${dead.ret.toFixed(1)}%`);
  const trail = run([1.1, 1.3, 1.25, 1.08], { trailingStartPercent: 10, trailingDropPercent: 15 });
  check(sim.WHY[trail.why] === 'trailing sell' && trail.ret > 0, `trailing sell after a 15% drop from the top: ${trail.ret.toFixed(1)}%`);
  const staged = run([1.4, 1.7, 2.2, 1.5], { targets: [{ atPercent: 30, sellPercentOfOriginal: 25 }, { atPercent: 60, sellPercentOfOriginal: 25 }], trailingAfterTargets: true, trailingDropPercent: 25 });
  check(sim.WHY[staged.why] === 'trailing sell' && staged.ret > 30 && staged.ret < 60, `staged targets then trailing (like D): ${staged.ret.toFixed(1)}%`);
  const half = run([1.25, 1.6], { firstTargetPercent: 20, firstSellFraction: 0.5, secondTargetPercent: 50 });
  check(half.ret > 33 && half.ret < 36, `half at +20%, rest at +50% (like B): ${half.ret.toFixed(1)}%`);
}

// ---------- Part 2: the shared buy check is the same as the old paper.js check for A-D ----------
function oldCheck(row, e) { // copied from paper.js before the Lab was added
  const ratio = row.buys1h / Math.max(1, row.sells1h);
  const ok = row.change5m > e.minChange5mPercent && row.change1h != null
    && (e.minChange1hPercent == null || row.change1h >= e.minChange1hPercent)
    && (e.maxChange1hPercent == null || row.change1h <= e.maxChange1hPercent)
    && ratio >= e.minBuySellRatio && row.volume1h >= e.minVolume1hUsd
    && (e.minLiquidityUsd == null || row.liquidityUsd >= e.minLiquidityUsd);
  if (!ok) return false;
  const mcap = row.marketCapUsd != null ? row.marketCapUsd : row.fdvUsd;
  if (e.minMarketCapUsd != null && !(mcap >= e.minMarketCapUsd)) return false;
  if (e.maxMarketCapUsd != null && !(mcap <= e.maxMarketCapUsd)) return false;
  return true;
}
function part2() {
  const P = realSettings.paper;
  const entries = [P.entry, { ...P.versions.D.entry, requireGraduatedFromPumpFun: false }];
  let same = 0, total = 0, bought = 0;
  let seed = 7;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const maybe = (v) => (rnd() < 0.05 ? null : v);
  for (let i = 0; i < 20000; i++) {
    const row = { change5m: maybe(rnd() * 20 - 5), change1h: maybe(rnd() * 150 - 20), buys1h: Math.floor(rnd() * 500), sells1h: Math.floor(rnd() * 400),
      volume1h: maybe(rnd() * 200000), volume5m: rnd() * 20000, liquidityUsd: maybe(rnd() * 150000), marketCapUsd: rnd() < 0.3 ? null : rnd() * 3e6, fdvUsd: rnd() * 3e6,
      createdAt: new Date(Date.now() - rnd() * 1e8).toISOString() };
    for (const e of entries) {
      const a = oldCheck(row, e);
      const b = rules.entryCheck(rules.featuresOfRow(row, null), e);
      total++; if (a === b) same++; if (a) bought++;
    }
  }
  check(same === total && bought > 50, `A-D buy decisions are identical to before on ${total.toLocaleString()} random coins (${bought} buys)`);
}

// ---------- made-up Recorder data ----------
// Hidden pattern: 30% of coins are "good": they jump more than 10% in 5 minutes and then rise ~60%.
// The others are flat or falling. 15% of coins fail the scam checks (they must never be used).
function makeDb(dir, days, nowSec) {
  const db = new RecorderDb(path.join(dir, 'recorder.db'));
  const cfg = { normal: { maxRequestsPerCycle: 20 } };
  const step = 300;
  const end = Math.floor(nowSec / step) * step;
  const start = end - days * 86400;
  const coins = [];
  for (let t = start, i = 0; t < end; t += 600, i++) {
    const h = crypto.createHash('sha1').update('c' + i).digest();
    coins.push({ mint: 'MINT' + i, i, listed: t, good: h[0] % 10 < 3, fail: h[1] % 100 < 15, grad: h[2] % 2 === 0,
      mcap: 50000 + h[3] * 8000, liq: 20000 + h[4] * 700, ratioBase: 0.8 + h[5] / 255 });
  }
  const priceAt = (c, t) => {
    const dt = (t - c.listed) / 60;
    const noise = 1 + (((c.i * 7919 + t / 300) % 13) - 6) / 600;
    if (c.good) return (dt < 0 ? 1 : 1 + 0.6 * Math.min(1, dt / 90) - 0.2 * Math.max(0, Math.min(1, (dt - 180) / 1200))) * noise * 0.001;
    return (dt < 0 ? 1 : 1 - 0.35 * Math.min(1, dt / 240)) * noise * 0.001;
  };
  let ci = 0;
  const live = [];
  for (let t = start; t < end; t += step) {
    while (ci < coins.length && coins[ci].listed <= t) live.push(coins[ci++]);
    while (live.length && t - live[0].listed >= 2 * 3600) live.shift();
    const rows = live.map((c) => {
      const dt = (t - c.listed) / 60;
      const chg5m = c.good ? 10 + ((c.i * 13 + t / 300) % 20) : -10 + ((c.i * 13 + t / 300) % 18);
      return { mint: c.mint, symbol: 'S' + c.i, pool: 'POOL' + c.i, dex: 'pumpswap', lists: 1, price: priceAt(c, t),
        mcap: c.mcap, fdv: c.mcap, liq: c.liq, vol5m: 2000 + dt * 10, vol1h: 30000 + c.i % 50 * 1000, buys5m: 10, sells5m: 8,
        buys1h: Math.round(100 * c.ratioBase), sells1h: 100, chg5m, chg1h: chg5m * 2, createdAt: new Date((c.listed - 600) * 1000).toISOString(),
        graduated: c.grad, overall: c.fail ? 'FAIL' : 'PASS',
        checks: { sellable: { status: 'PASS', reason: 'ok' }, creator: { status: 'PASS', reason: 'ok' }, holders: { status: c.fail ? 'FAIL' : 'PASS', reason: c.fail ? 'Top wallet owns 60%' : 'ok' }, depth: { status: 'PASS', reason: 'ok' } } };
    });
    db.saveSnapshot(t, rows, cfg, false);
  }
  db.db.exec('UPDATE coins SET sampled = 1');
  // Prices: every 5 min for 2 h on the list, then every 15 min until 24 h after last seen.
  const items = [];
  for (const c of coins) {
    const last = c.listed + 2 * 3600 - step;
    for (let t = c.listed + 20; t <= Math.min(end, last + 86400); t += t < last + 3600 ? 300 : 900) items.push({ mint: c.mint, t, price: priceAt(c, t), liq: c.liq });
    if (items.length > 20000) db.savePrices(items.splice(0));
  }
  db.savePrices(items);
  db.close();
  return { coins: coins.length };
}

const settingsFor = () => JSON.parse(JSON.stringify(realSettings));

async function main() {
  part1();
  part2();

  // ---------- Part 3: less than 7 days of data -> short report only ----------
  const now = Number(process.env.LAB_TEST_NOW) || Math.floor(Date.now() / 1000);
  const small = path.join(TMP, 'small');
  fs.mkdirSync(small);
  makeDb(small, 3, now);
  const r0 = runLab({ dataDir: small, now, settings: settingsFor(), trigger: 'button' });
  const t0 = fs.readFileSync(path.join(small, 'reports', r0.name), 'utf8');
  check(r0.short && /Not enough data yet/.test(t0) && /3\.0 days/.test(t0), `3 days of data: short report only ("${t0.split('\n')[3].slice(0, 70)}…")`);
  check(!fs.existsSync(path.join(small, 'lab-versions.json')), 'short report: no versions were started');

  // ---------- Part 4: 16 days of made-up data -> learn, luck check, start Explore versions ----------
  const big = path.join(TMP, 'big');
  fs.mkdirSync(big);
  const t1 = Date.now();
  const made = makeDb(big, 16, now);
  console.log(`  (made-up data: ${made.coins} coins over 16 days in ${((Date.now() - t1) / 1000).toFixed(0)} s)`);
  process.env.BOT_DATA_DIR = big; // lab-versions.js reads the folder when first loaded, so point it here...
  delete require.cache[require.resolve('../lab-versions')];
  const lv = require('../lab-versions');
  // ...and make lab-run.js use that same fresh copy.
  delete require.cache[require.resolve('../lab-run')];
  const runLab2 = require('../lab-run').runLab;
  const mem0 = process.memoryUsage().rss;
  const t2 = Date.now();
  const r1 = runLab2({ dataDir: big, now, settings: settingsFor() });
  const secs = (Date.now() - t2) / 1000;
  const rep = JSON.parse(fs.readFileSync(path.join(big, 'reports', r1.name.replace('.txt', '.json')), 'utf8'));
  const L = rep.learning;
  console.log(`  (Lab run: ${secs.toFixed(1)} s, ${L.possibleBuys} possible buys, ${L.rulesTried} rules tried, memory +${Math.round((process.memoryUsage().rss - mem0) / 1048576)} MB)`);
  check(L.enough && L.trainCount > 0 && L.testCount > 0 && L.testStart > L.learnFrom, 'learns from older weeks, keeps the newest week for the luck check');
  check(secs < 120, `light enough for a small server (${secs.toFixed(1)} s)`);
  const passed = L.tested.filter((t) => t.passed);
  check(passed.length > 0 && passed.some((t) => /price change in 5 minutes more than/.test(t.text)), `found the hidden pattern ("5-minute change more than ~10%"): ${passed.length} rules passed, best: "${passed[0] && passed[0].text}"`);
  check(L.tested.every((t) => rules.conditionCount(t.entry) <= 4), 'every rule has at most 4 conditions');
  check(L.tested.every((t) => t.exitPlan.stopLossPercent >= 10 && t.exitPlan.stopLossPercent <= 30), 'every selling plan has a stop-loss between 10% and 30%');
  check(passed.every((t) => t.train.n >= 50 && t.test.n >= 20 && t.test.total > 0 && t.test.mean > t.baselineTest.mean), 'passing rules: 50+ learning trades, 20+ newest-week trades, profit after costs, beat the baseline');
  check(L.tested.filter((t) => !t.passed).every((t) => t.why.length > 0), 'failed rules say why they failed');

  // The learned rule means exactly the same thing to the paper trader (rules.entryCheck) as in the Lab.
  const exits = learnLib.exitPlans();
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(big, 'recorder.db'), { readOnly: true });
  const S = learnLib.loadSamples(db, L.learnFrom, L.usableEnd, exits, sim.costModel(realSettings.paper.costs, 1, 1), 1e9);
  const failIds = new Set(db.prepare('SELECT DISTINCT coin_id AS c FROM snapshots WHERE overall = 0').all().map((r) => r.c));
  db.close();
  let agree = 0;
  const top = L.tested[0];
  const conds = top.key.split('&').map((k) => (k === 'graduated' ? { feat: 'graduated' } : { feat: k.split(':')[0], dir: k.split(':')[1], thr: Number(k.split(':')[2]) }));
  for (let i = 0; i < S.n; i++) {
    const f = Object.fromEntries(learnLib.FEATS.map((k) => [k, Number.isNaN(S.F[k][i]) ? null : S.F[k][i]]));
    f.graduated = S.grad[i] === 1 ? true : S.grad[i] === 0 ? false : null;
    if (rules.entryCheck(f, top.entry) === conds.every((c) => learnLib.condMatches(S, c, i))) agree++;
  }
  check(agree === S.n, `the Lab's rule and the paper trader's check agree on all ${S.n.toLocaleString()} possible buys`);
  check(failIds.size > 100 && !S.coin.some((c) => failIds.has(c)), `coins that failed the scam checks are never used (${failIds.size} such coins in the data, 0 used)`);
  check(L.sample.samplePct < 100 && L.possibleBuys <= 40000 * 1.05, `above 40,000 possible buys a fair sample is used (${L.sample.samplePct}% of coins) to stay light`);

  const reg = lv.list();
  const started = reg.versions.filter((v) => v.tier === 'explore' && v.status === 'active');
  check(started.length >= 1 && started.length <= 4 && rep.started.length === started.length, `started ${started.length} new Explore version(s) (at most 4 per week): ${started.map((v) => v.key).join(', ')}`);
  check(!reg.versions.some((v) => ['A', 'B', 'C', 'D'].includes(v.key)), 'versions A-D are never in the Lab list');
  check(started.every((v) => !lv.cleanPlan(v.plan).error), 'every new version passes the safety checks of lab-versions.js');
  const text1 = fs.readFileSync(path.join(big, 'reports', r1.name), 'utf8');
  check(/WHAT IT LEARNED/.test(text1) && /BEST RULES/.test(text1) && /WORST RULES/.test(text1) && /STARTED Explore version E/.test(text1) && /Pretend money only/.test(text1), 'the weekly report has: what it learned, best and worst rules, versions started and why');

  // ---------- Part 5: switch off a losing version, promote a winning one ----------
  if (process.env.SHOW_REPORT) console.log(text1);
  const condsOf = (v) => new Set(Object.entries(v.plan.entry).filter(([k]) => k !== 'rebuyCooldownMinutes').map(([k, x]) => `${k}=${x}`));
  const inside = (a, b) => [...a].every((k) => b.has(k));
  const pairsSame = started.some((a, i) => started.some((b, j) => i < j && (inside(condsOf(a), condsOf(b)) || inside(condsOf(b), condsOf(a)))));
  const skipped = rep.learning.tested.filter((t) => t.passed && (t.duplicate || t.alreadyRunning)).length;
  check(!pairsSame && skipped >= 5 && started.length < passed.length, `same-idea rules count as ONE idea: ${started.length} started, ${skipped} passing rules skipped as the same idea`);
  const first = started[0];
  // A second, different version (as if started in an earlier week), to test promotion.
  const added = lv.addExplore({ name: 'Older idea', entry: { minLiquidityUsd: 150000 }, stopLossPercent: 20, takeProfitPercent: 40 }, { reason: 'test' });
  const second = lv.list().versions.find((v) => v.key === added.key);
  const fake = (n, pct) => Array.from({ length: n }, (_, i) => ({ profitPct: pct + (i % 3) - 1, profitUsd: pct / 100 }));
  const paperState = { versions: {
    A: { closed: fake(100, -20) }, // A-D are never touched, even when losing
    [first.key]: { closed: fake(35, -8) },
    ...(second ? { [second.key]: { closed: fake(55, 6) } } : {}),
  } };
  fs.writeFileSync(path.join(big, 'paper-state.json'), JSON.stringify(paperState));
  const r2 = runLab2({ dataDir: big, now: now + 60, settings: settingsFor() });
  const reg2 = lv.list();
  const v1 = reg2.versions.find((v) => v.key === first.key);
  check(v1.status === 'retired' && /Clearly losing after 35/.test(v1.retiredReason), `${first.key} (35 losing trades) was switched off: "${v1.retiredReason.slice(0, 60)}…"`);
  if (second) {
    const cand = reg2.versions.find((v) => v.promotedFrom === second.key);
    check(cand && cand.tier === 'candidate' && reg2.versions.find((v) => v.key === second.key).status === 'active', `${second.key} (55 winning trades) got a Candidate copy ${cand && cand.key}; the Explore one keeps running`);
  }
  const startedAgain = reg2.versions.filter((v) => v.status === 'active' && v.tier === 'explore' && JSON.stringify(v.plan.entry) === JSON.stringify(first.plan.entry));
  check(startedAgain.length === 0, 'a rule that was switched off for losing is not started again');
  check(r2.stopped === 1 && /SWITCHED OFF/.test(fs.readFileSync(path.join(big, 'reports', r2.name), 'utf8')), 'the report says what was switched off and why');

  // Explore period over: no new Explore versions.
  const late = settingsFor(); late.paper.explore.endDate = '2020-01-01';
  const before = lv.list().versions.length;
  const r3 = runLab2({ dataDir: big, now: now + 120, settings: late });
  check(r3.started === 0 && lv.list().versions.length === before, 'after the Explore end date no new Explore versions are started');

  // Settings can only make the Lab stricter.
  const n = normLab({ minLearnTrades: 5, minTestTrades: 1, switchOffAfterTrades: 3, promoteAfterTrades: 2, minDaysOfData: 1 });
  check(n.minLearnTrades === 50 && n.minTestTrades === 20 && n.switchOffAfterTrades === 30 && n.promoteAfterTrades === 50 && n.minDaysOfData === 7, 'settings cannot go below 50 / 20 / 30 / 50 trades or 7 days');

  // ---------- Part 6: the weekly timer and the button (real separate program) ----------
  const empty = path.join(TMP, 'empty');
  fs.mkdirSync(empty);
  process.env.BOT_DATA_DIR = empty; // lab.js uses the folder set when it is loaded
  const lab = require('../lab');
  const c = { runDay: 'Sunday', runTime: '02:00' };
  const at = (y, mo, d, h, mi) => new Date(y, mo - 1, d, h, mi).getTime();
  check(lab.lastSlot(at(2026, 11, 25, 12, 0), c) === at(2026, 11, 22, 2, 0) && lab.lastSlot(at(2026, 11, 29, 1, 59), c) === at(2026, 11, 22, 2, 0)
    && lab.lastSlot(at(2026, 11, 29, 2, 0), c) === at(2026, 11, 29, 2, 0) && lab.nextSlot(at(2026, 11, 25, 12, 0), c) === at(2026, 11, 29, 2, 0), 'weekly timer: Sunday 02:00');
  // The button runs lab-run.js as its own program on the data folder lab.js was loaded with (empty -> short report).
  const res = lab.runNow();
  check(res.ok && !lab.runNow().ok, 'button starts a run; a second press while running is refused');
  for (let i = 0; i < 300 && lab.summary().running; i++) await new Promise((r) => setTimeout(r, 200));
  const sum = lab.summary();
  check(sum.lastRun && sum.lastRun.ok && sum.reports.length === 1 && /Not enough data/.test(lab.reportText(sum.reports[0])), `the separate program finished and wrote a report (${sum.reports[0]})`);
  check(lab.reportText('../paper-state.json') === null, 'the report viewer only opens report files');

  const ok = results.filter(Boolean).length;
  console.log(`\n${ok} of ${results.length} checks passed.`);
  if (process.env.KEEP_TMP) console.log("TMP", TMP); else try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* Windows may still hold the file */ }
  process.exit(ok === results.length ? 0 : 1);
}
main().catch((e) => { console.error('TEST CRASHED:', e); process.exit(1); });
