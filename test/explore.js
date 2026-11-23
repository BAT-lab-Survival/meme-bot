// QUICK TEST (a few seconds): the Explore and Candidate tiers. Uses a fake exchange and its own
// temporary data folder, so the real data/ folder (trades, Recorder) is never touched.
//   Run:  node test/explore.js   (or: npm run test-explore)
const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'memebot-explore-'));
process.env.BOT_DATA_DIR = TMP;

const results = [];
const check = (ok, text) => { results.push(!!ok); console.log(ok ? 'PASS' : 'FAIL', text); };

const lab = require('../lab-versions');
const checks = require('../checks');
const paper = require('../paper');
const T = paper._test;

// ---------- fake exchange: 1 lamport buys 1000 raw tokens; selling pays back by a per-token factor ----------
const SOL_USD = 100;
const factor = {};      // token -> price multiplier (1 = same as bought)
const noBuyer = new Set();
checks.solPriceAt = () => Date.now();
checks.roundTripLossPct = () => 0;
checks.jupiterQuote = async (inMint, outMint, amount) => {
  if (inMint === checks.SOL_MINT) return { outAmount: String(BigInt(amount) * 1000n) };
  if (noBuyer.has(inMint)) return { noRoute: true };
  return { outAmount: String(Math.floor((Number(amount) / 1000) * (factor[inMint] ?? 1))) };
};
checks.sellQuote = async (mint, amount) => ({ ...(await checks.jupiterQuote(mint, checks.SOL_MINT, amount)), source: 'jupiter' });
const setPrice = (token, f) => {
  factor[token] = f;
  T.prices[token] = noBuyer.has(token) ? { usdPerRaw: null, noRoute: true, at: Date.now() } : { usdPerRaw: (f / 1000 / 1e9) * SOL_USD, at: Date.now() };
};
const signal = (token) => ({ row: { token, symbol: token.slice(0, 6), name: token, pool: 'pool-' + token, liquidityUsd: 100000 }, ratio: 1.3, pace: 0.5, reason: 'Test signal.' });
const signals = (prefix, n) => Array.from({ length: n }, (_, i) => signal(`${prefix}${i}`));

const idea = (extra = {}) => ({
  name: 'Test idea',
  entry: { minChange5mPercent: 2, minBuySellRatio: 1.1, minVolume1hUsd: 10000, rebuyCooldownMinutes: 60 },
  stopLossPercent: 20, takeProfitPercent: 40, ...extra,
});

(async () => {
  // ---------- Part 1: the version list the Lab will use ----------
  const keys = [];
  for (let i = 0; i < 8; i++) keys.push(lab.addExplore(idea({ name: 'Idea ' + i }), { reason: 'test' }).key);
  check(keys.join('') === 'EFGHIJKL', `8 Explore versions get the letters E-L (${keys.join('')})`);
  const ninth = lab.addExplore(idea(), { reason: 'test' });
  check(!ninth.ok && /8 Explore/.test(ninth.error), `a 9th Explore version is refused: "${ninth.error}"`);
  const badStop = lab.addExplore(idea({ stopLossPercent: 50 }));
  check(!badStop.ok && /stop-loss/.test(badStop.error), 'stop-loss outside 10-30% is refused');
  const noStop = lab.addExplore(idea({ stopLossPercent: undefined }));
  check(!noStop.ok, 'a version without a stop-loss is refused');
  const bigSize = lab.addExplore(idea({ sizing: { normalPercent: 1, strongPercent: 2, veryStrongPercent: 5, strongBuySellRatio: 1.5, strongVolumePace: 1, veryStrongBuySellRatio: 2, veryStrongVolumePace: 2 } }));
  check(!bigSize.ok && /1% and 3%/.test(bigSize.error), 'trade size above 3% is refused');
  check(!lab.removeVersion('A', 'x').ok, 'the Lab cannot switch off hand-made version A');
  check(lab.removeVersion('E', 'Worst results after 50 trades.').ok, 'switching off E works');
  const again = lab.addExplore(idea({ name: 'Replacement' }), { reason: 'new idea' });
  check(again.ok && again.key === 'M', `a freed place is reused, but the letter E is never reused (new one: ${again.key})`);
  const prom = lab.promote('F', 'Best results on the unseen week.');
  check(prom.ok && prom.key === 'N', `promoting F makes a new Candidate N (${prom.key})`);
  check(!lab.promote('N', 'x').ok, 'a Candidate cannot be promoted again');
  const file = lab.list();
  check(file.versions.find((v) => v.key === 'N').tier === 'candidate' && file.versions.find((v) => v.key === 'N').promotedFrom === 'F', 'N is saved as a Candidate copied from F');
  check(file.history.map((h) => h.action).join(',') === 'added,added,added,added,added,added,added,added,removed,added,promoted', 'every change is written in the history');
  check(lab.canLeadToRealMoney('explore') === false && lab.canLeadToRealMoney('candidate') === true, 'only Candidates can ever be considered for real money');

  // ---------- Part 2: the paper engine with both tiers ----------
  T.load();
  let s = T.paperSettings();
  const st = T.state();
  check(st.versions.E === undefined, 'a switched-off version that never traded gets no wallet');
  check(['A', 'B', 'C', 'D'].every((k) => !s.lab[k]) && s.lab.F.tier === 'explore' && s.lab.N.tier === 'candidate', 'A-D are Candidates, F is Explore, N is Candidate');
  // A-D rule fingerprints must be exactly as before this change (so "unseen" trade counting is not reset).
  const raw = checks.getSettings();
  const oldId = (k) => crypto.createHash('sha1').update(JSON.stringify([s.entry, s.sizing, s.stopLossPercent, s.costs, raw.paper.versions[k], raw.sellable, raw.holders, raw.depth])).digest('hex').slice(0, 8);
  check(['A', 'B', 'C', 'D'].every((k) => T.rulesId(s, k) === oldId(k)), 'A-D rule fingerprints are unchanged');
  check(st.versions.F.cash === 100 && st.versions.F.tier === 'explore' && Array.isArray(st.versions.F.restarts), 'Explore version F starts with $100');

  await T.tryBuys(st.versions.F, 'F', signals('f', 12), s, SOL_USD);
  check(st.versions.F.positions.length === 10, `Explore: up to 10 open trades (${st.versions.F.positions.length})`);
  await T.tryBuys(st.versions.A, 'A', signals('a', 12), s, SOL_USD);
  check(st.versions.A.positions.length === 3, `Candidate A: still max 3 open trades (${st.versions.A.positions.length})`);
  await T.tryBuys(st.versions.N, 'N', signals('n', 12), s, SOL_USD);
  check(st.versions.N.positions.length === 3, `Candidate N (promoted): max 3 open trades (${st.versions.N.positions.length})`);
  check(st.versions.F.positions.every((p) => p.sizePercent >= 1 && p.sizePercent <= 3), 'Explore trade size stays 1-3%');
  for (const v of Object.values(st.versions)) for (const p of v.positions) setPrice(p.token, 1);

  // Daily loss: Explore has none, Candidates do.
  st.versions.F.dayStartEquity = 200;
  st.versions.A.dayStartEquity = 200;
  await T.checkRisk(st.versions.F, 'F', s, SOL_USD);
  await T.checkRisk(st.versions.A, 'A', s, SOL_USD);
  check(!st.versions.F.dailyStopped && T.buyBlockReason(st.versions.F, 'F', s) === null, 'Explore: a big loss in one day does NOT stop buying');
  check(st.versions.A.dailyStopped && T.buyBlockReason(st.versions.A, 'A', s) === 'daily loss limit', 'Candidate A: the 10% daily loss stop still works');

  // Stop-loss still on for Explore.
  const fTok = st.versions.F.positions[0].token;
  setPrice(fTok, 0.7);
  await T.checkExits(st.versions.F, 'F', s, SOL_USD);
  check(st.versions.F.positions.length === 9 && /Stop-loss/.test(st.versions.F.events.at(-1).reason), 'Explore: stop-loss still sells a trade down 30%');

  // 25% loss: Explore restarts with a fresh $100.
  st.versions.F.cash = 60;
  await T.checkRisk(st.versions.F, 'F', s, SOL_USD);
  const F = st.versions.F;
  check(F.status === 'running' && F.positions.length === 0 && F.cash === 100 && F.baselineUsd === 100, 'Explore: after a 25% loss it sold everything and restarted with $100');
  check(F.restarts.length === 1 && F.restarts[0].lossPercent >= 25 && F.restarts[0].topUpUsd > 0, `the restart is recorded (lost ${F.restarts[0].lossPercent.toFixed(1)}%, topped up $${F.restarts[0].topUpUsd.toFixed(2)})`);
  const logLines = fs.readFileSync(path.join(TMP, 'trade-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  check(logLines.some((l) => l.version === 'F' && l.type === 'RESTART' && l.restart && l.restart.number === 1), 'the restart is in the trade log too');
  check(F.closed.length === 10, `all of F's trades are kept after the restart (${F.closed.length})`);

  // A coin with no buyer at all does not block the restart forever: written off after 10 minutes.
  await T.tryBuys(st.versions.G, 'G', signals('g', 1), s, SOL_USD);
  const gTok = st.versions.G.positions[0].token;
  noBuyer.add(gTok); setPrice(gTok, 0);
  st.versions.G.cash = 50;
  await T.checkRisk(st.versions.G, 'G', s, SOL_USD);
  check(st.versions.G.status === 'restarting' && T.buyBlockReason(st.versions.G, 'G', s) === 'restarting after a big loss', 'restart waits while a coin cannot be sold (no buying meanwhile)');
  st.versions.G.restartPending.at = new Date(Date.now() - 11 * 60_000).toISOString();
  await T.checkRisk(st.versions.G, 'G', s, SOL_USD);
  check(st.versions.G.status === 'running' && st.versions.G.cash === 100 && st.versions.G.closed[0].writtenOff, 'after 10 minutes with no buyer it is written off at $0 and the restart happens');

  // Candidate A at a 25% loss: still SHUT DOWN (not restarted).
  st.versions.A.cash = 50;
  await T.checkRisk(st.versions.A, 'A', s, SOL_USD);
  check(st.versions.A.status === 'shutdown' && st.versions.A.positions.length === 0 && !st.versions.A.restarts, 'Candidate A: 25% loss still shuts down and sells everything (no automatic restart)');

  // The Lab switches off H while it has open trades.
  await T.tryBuys(st.versions.H, 'H', signals('h', 2), s, SOL_USD);
  for (const p of st.versions.H.positions) setPrice(p.token, 1.1);
  lab.removeVersion('H', 'Too few wins.');
  s = T.paperSettings();
  await T.checkRisk(st.versions.H, 'H', s, SOL_USD);
  check(st.versions.H.status === 'retired' && st.versions.H.positions.length === 0 && st.versions.H.closed.length === 2, 'switched-off H sold its open trades and keeps its history');
  check(T.buyBlockReason(st.versions.H, 'H', s) === 'switched off', 'switched-off H cannot buy');

  // Emergency stop also stops Explore versions.
  paper.setEmergencyStop(true);
  check(T.buyBlockReason(st.versions.I, 'I', s) === 'emergency stop', 'emergency stop blocks Explore buys too');
  paper.setEmergencyStop(false);

  // After the end date: Explore versions stop buying, Candidates carry on.
  const realGet = checks.getSettings;
  checks.getSettings = () => { const x = realGet(); return { ...x, paper: { ...x.paper, explore: { ...x.paper.explore, endDate: '2020-01-01' } } }; };
  const s2 = T.paperSettings();
  check(/Explore testing period has ended/.test(T.buyBlockReason(st.versions.I, 'I', s2) || '') && T.buyBlockReason(st.versions.B, 'B', s2) === null, 'after the end date Explore versions stop buying, Candidates do not');
  checks.getSettings = realGet;

  // Settings can only make Explore stricter.
  const lim = lab.exploreLimits({ maxVersions: 20, maxOpenTrades: 50, restartAfterLossPercent: 60 });
  check(lim.maxVersions === 8 && lim.maxOpenTrades === 10 && lim.restartAfterLossPercent === 25, 'settings cannot loosen the Explore limits (8 versions, 10 trades, 25%)');

  // A damaged/unsafe entry written straight into the file is skipped, not traded.
  const f = JSON.parse(fs.readFileSync(lab.FILE, 'utf8'));
  f.versions.push({ key: 'ZZ', tier: 'explore', status: 'active', plan: idea({ stopLossPercent: 90 }) });
  fs.writeFileSync(lab.FILE, JSON.stringify(f));
  await new Promise((r) => setTimeout(r, 20));
  s = T.paperSettings();
  check(!s.versions.ZZ, 'an unsafe version put into the file by hand is skipped');

  // What the page gets.
  const sum = paper.summary();
  const sv = (k) => sum.versions.find((v) => v.key === k);
  check(sv('A').tier === 'Candidate' && sv('D').tier === 'Candidate' && sv('F').tier === 'Explore' && sv('N').tier === 'Candidate', 'the page shows the tier of every version');
  check(sv('F').restarts === 1 && Math.abs(sv('F').totalPnl - (sv('F').equity - sv('F').fundedUsd)) < 1e-9 && sv('F').fundedUsd > 100, 'Explore profit/loss counts the money added at restarts');
  check(!sv('H') && sum.retired.some((r) => r.key === 'H' && r.trades === 2), 'switched-off versions move to their own list');
  check(sv('F').canLeadToRealMoney === false && sv('A').canLeadToRealMoney === true && /Buys when a token passes all 4 scam checks/.test(sv('F').rulesText), 'page data: real-money flag and plain-words rules');
  check(sum.explore.maxOpenTrades === 10 && sum.explore.endDate === '2027-02-28', 'page data: Explore limits and end date');

  const passed = results.filter(Boolean).length;
  console.log(`\n${passed} of ${results.length} checks passed.`);
  fs.rmSync(TMP, { recursive: true, force: true });
  process.exit(passed === results.length ? 0 : 1);
})().catch((err) => { console.error('TEST CRASHED:', err); process.exit(1); });
