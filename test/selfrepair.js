// TEST (about 1-2 minutes): SELF-REPAIR, with a fake internet and a temporary data folder.
// Simulates: a DEAD data source (Jupiter, RugCheck), FROZEN parts (trading, Recorder, Lab/backup,
// the whole bot), and a FULL DISK. The real data/ folder and the running bot are never touched.
//   Run:  node test/selfrepair.js   (or: npm run test-selfrepair)
const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'memebot-selfrepair-'));
process.env.BOT_DATA_DIR = path.join(TMP, 'data');
process.env.BOT_FAST_RETRY = '1';
fs.mkdirSync(process.env.BOT_DATA_DIR, { recursive: true });
const DATA = process.env.BOT_DATA_DIR;

const results = [];
const check = (ok, text) => { results.push(!!ok); console.log(ok ? 'PASS' : 'FAIL', text); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hash = (f) => { try { return crypto.createHash('sha1').update(fs.readFileSync(f)).digest('hex'); } catch { return 'missing'; } };

// ---------------- fake internet ----------------
const SOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const TOKEN = 'TokenAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const dead = { jupiter: false, rugcheck: false, dexscreener: false };
const seen = { jupiter: 0, dexscreener: 0 };
const answer = (status, obj) => ({ status, text: async () => (typeof obj === 'string' ? obj : JSON.stringify(obj)), arrayBuffer: async () => new ArrayBuffer(0) });
const refuse = () => { const e = new TypeError('fetch failed'); e.cause = { code: 'ECONNREFUSED' }; throw e; };
globalThis.fetch = async (url, opts = {}) => {
  const u = new URL(url);
  if (u.hostname === 'lite-api.jup.ag') {
    seen.jupiter++;
    if (dead.jupiter) refuse();
    const q = u.searchParams;
    if (q.get('inputMint') === SOL && q.get('outputMint') === USDC) return answer(200, { outAmount: String(150 * 1e6) }); // SOL = $150
    if (q.get('outputMint') === SOL) return answer(200, { outAmount: String(Math.floor(Number(q.get('amount')) / 1e9 * 0.001 / 150 * 1e9 * 1000)) });
    return answer(200, { outAmount: '1000' });
  }
  if (u.hostname === 'api.dexscreener.com') {
    seen.dexscreener++;
    if (dead.dexscreener) refuse();
    const mints = u.pathname.split('/').pop().split(',');
    const pairs = [];
    if (mints.includes(SOL)) pairs.push({ baseToken: { address: SOL }, quoteToken: { address: USDC }, priceUsd: '149', liquidity: { usd: 5e7 }, pairAddress: 'P1', dexId: 'orca' });
    if (mints.includes(TOKEN)) pairs.push({ baseToken: { address: TOKEN }, quoteToken: { address: SOL }, priceUsd: '0.0007', liquidity: { usd: 50000 }, pairAddress: 'P2', dexId: 'pumpswap' });
    return answer(200, pairs);
  }
  if (/solana/.test(u.hostname)) {
    return answer(200, { result: { value: [{ owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', data: { parsed: { type: 'mint', info: { decimals: 6, mintAuthority: null, freezeAuthority: null } } } }] } });
  }
  if (u.hostname === 'api.rugcheck.xyz' && dead.rugcheck) refuse();
  return answer(503, 'busy');
};

const net = require('../net');
const checks = require('../checks');
const sources = require('../sources');
const paper = require('../paper');
const events = require('../system-events');
const T = paper._test;

async function deadSource() {
  console.log('--- a dead data source ---');
  const s0 = await checks.getSolPrice();
  check(s0.usd === 150 && checks.solPriceSource() === 'jupiter', 'Jupiter working: SOL price $150 from Jupiter');
  dead.jupiter = true;
  checks._test.setSol(150, Date.now() - 61_000);
  await checks.getSolPrice();
  check(!sources.onBackup('sol') && checks.solPriceAt() < Date.now() - 60_000, 'Jupiter fails once: not switched yet, and the old SOL price is not refreshed (marked old)');
  const s2 = await checks.getSolPrice();
  check(sources.onBackup('sol') && s2.usd === 149 && checks.solPriceSource() === 'dexscreener' && Date.now() - s2.at < 5000, 'Jupiter fails twice: switched to DexScreener, fresh SOL price $149');

  const raw = '1000000000'; // 1,000 tokens (6 decimals)
  const q1 = await checks.sellQuote(TOKEN, raw);
  check(q1.err && !sources.onBackup('prices'), 'trade prices: first Jupiter failure, no guessing');
  const q2 = await checks.sellQuote(TOKEN, raw);
  const expectUsd = 1000 * 0.0007 * (1 - (2 * 0.7) / 50000 - 0.01);
  check(sources.onBackup('prices') && q2.source === 'dexscreener' && Math.abs(Number(q2.outAmount) / 1e9 * 149 - expectUsd) < 0.001,
    `second failure: switched to DexScreener; value estimated with price movement + fee ($${(Number(q2.outAmount) / 1e9 * 149).toFixed(4)})`);

  // The paper trader uses it: a stop-loss happens on a FRESH backup price, never on an old one.
  T.load();
  const s = T.paperSettings();
  const st = T.state();
  const v = st.versions.A;
  const pos = { id: 'p1', token: TOKEN, symbol: 'TST', boughtAt: new Date().toISOString(), spentUsd: 1, sizePercent: 1, rawBought: raw, rawAmount: raw, costUsd: 0, receivedUsd: 0, peakValuePerRaw: null, sells: [], rulesId: 'x', buyReason: 'test' };
  v.positions.push(pos);
  v.cash -= 1;
  T.prices[TOKEN] = { usdPerRaw: 0.0007 / 1e6, at: Date.now() - 61_000, src: 'dexscreener' }; // -30%, but 61 s old
  await T.checkExits(v, 'A', s, 149);
  check(v.positions.length === 1, 'a price older than 60 seconds is never traded on (the stop-loss waits for a fresh one)');
  T.prices[TOKEN].at = Date.now();
  await T.checkExits(v, 'A', s, 149);
  const sell = v.events.filter((e) => e.type === 'SELL').pop();
  check(v.positions.length === 0 && sell && /Stop-loss/.test(sell.reason) && /DexScreener/.test(sell.reason), 'with a fresh backup price the stop-loss sells, and the reason says the price came from DexScreener');
  const log = fs.readFileSync(path.join(DATA, 'trade-log.jsonl'), 'utf8');
  check(/DexScreener/.test(log), 'the trade log records which source was used');
  check(/Jupiter is not working/.test(T.buyBlockReason(st.versions.B, 'B', s) || ''), 'no NEW buys while Jupiter is down (buys need a real Jupiter quote)');

  // Jupiter comes back: the next test of it switches everything back.
  dead.jupiter = false;
  for (const b of Object.values(sources.breakers)) b.nextProbeAt = 0;
  const q3 = await checks.sellQuote(TOKEN, raw);
  checks._test.setSol(149, Date.now() - 61_000);
  await checks.getSolPrice();
  check(q3.source === 'jupiter' && !sources.onBackup('prices') && !sources.onBackup('sol') && checks.solPriceSource() === 'jupiter', 'Jupiter works again: switched back to Jupiter for trade prices and the SOL price');
  const ev = events.recent(1).map((e) => e.text).join('\n');
  check(/switched to DexScreener/.test(ev) && /works again: switched back/.test(ev), 'both switches are recorded in the problem diary (System section)');
  const st2 = sources.status().find((x) => x.key === 'prices');
  check(st2.used.backup >= 1 && st2.used.primary >= 1 && st2.switches7d === 2, `the System section can show which source was used (${st2.used.primary} times Jupiter, ${st2.used.backup} times DexScreener)`);

  // Both Jupiter and DexScreener down: nothing is guessed.
  dead.jupiter = true; dead.dexscreener = true;
  sources._test.dexCache.clear(); // a DexScreener price from the last 10 seconds would still be a real price
  await checks.sellQuote(TOKEN, raw); const q4 = await checks.sellQuote(TOKEN, raw);
  check(q4.err && !q4.outAmount, 'Jupiter AND DexScreener down: no price at all (nothing is sold at a guessed price)');
  dead.jupiter = false; dead.dexscreener = false;
  for (const b of Object.values(sources.breakers)) b.nextProbeAt = 0;
  await checks.sellQuote(TOKEN, raw);

  // RugCheck down: recent results (up to 6 h) are used, older ones count as missing (= no buy).
  const row = { token: 'RUG1', pool: 'pool1', dex: 'pumpswap', liquidityUsd: 100000, sells1h: 5 };
  checks.track([row]);
  const f = checks._test.facts.get('RUG1');
  const data = { hasList: true, wallets: [{ pct: 2 }], top1Pct: 2, top10Pct: 10, poolPct: 5, burnedPct: 0, markets: [] };
  f.holders = { data, at: Date.now(), dataAt: Date.now() - 3600_000, err: 'RugCheck: down' };
  check(checks.judge(row).checks.holders.status === 'PASS', 'RugCheck down: a 1-hour-old RugCheck result is still used');
  f.holders.dataAt = Date.now() - 7 * 3600_000;
  const h = checks.judge(row).checks.holders;
  check(h.status === 'FAIL' && /more than 6 hours old/.test(h.reason), `RugCheck down: a 7-hour-old result is not trusted (FAIL, no buy): "${h.reason.slice(0, 60)}…"`);
}

async function frozenParts() {
  console.log('--- frozen parts ---');
  const system = require('../system');
  const realGet = checks.getSettings;
  checks.getSettings = () => { const x = realGet(); return { ...x, system: { ...x.system, priceLoopMaxMinutes: 0.05, scanLoopMaxMinutes: 0.1 } }; };
  // A fake Recorder whose rounds stopped, and Lab/backup with a stuck run / a dead timer.
  const calls = { recorder: 0, lab: [], backup: [], exit: null };
  const fakeRecorder = { health: () => ({ lastRoundDoneAt: Date.now() - 60 * 60_000, everyMs: 5 * 60_000, startedAt: Date.now() - 2 * 3600_000 }), restart: () => { calls.recorder++; }, exportRunning: () => false, trimOldestDay: async () => ({ deleted: 0 }) };
  const fakeJob = (name, h) => ({ health: () => h, repair: (what) => calls[name].push(what), summary: () => ({ lastSuccessAt: null, lastRun: null }) });
  const lab = fakeJob('lab', { running: true, runningSince: Date.now() - 3 * 3600_000, maxRunMs: 90 * 60_000, lastTickAt: Date.now(), timerStarted: true });
  const backup = fakeJob('backup', { running: false, runningSince: null, maxRunMs: 3600_000, lastTickAt: Date.now() - 20 * 60_000, timerStarted: true });
  system.start({ paper, recorder: fakeRecorder, lab, backup, checks }, { exit: (code, reason) => { calls.exit = { code, reason }; } });

  // Freeze trading: the SOL price never answers, so the price loop gets stuck inside a step.
  const realSol = checks.getSolPrice;
  checks.getSolPrice = () => new Promise(() => {});
  paper.restartLoops('test start');
  const epoch0 = T.epoch();
  await sleep(4000);
  system.watchdogTick();
  check(T.epoch() === epoch0 + 1 && paper.loopHealth().restarts >= 2, 'frozen trading loop: the watchdog started new trading loops');
  check(calls.recorder === 1, 'frozen Recorder (no round for 1 hour): restarted');
  check(calls.lab.includes('job') && calls.backup.includes('timer'), 'stuck Lab run: stopped; stopped backup timer: restarted');
  const ev = events.recent(1).map((e) => e.text).join('\n');
  check(/Trading was frozen/.test(ev) && /Recorder made no progress/.test(ev) && /Lab run was stuck/.test(ev) && /backup timer had stopped/.test(ev), 'every repair is written in the problem diary');

  // A replaced (old) loop that wakes up later can NEVER trade.
  const s = T.paperSettings();
  const v = T.state().versions.C;
  const pos = { id: 'p2', token: TOKEN, symbol: 'TST', boughtAt: new Date().toISOString(), spentUsd: 1, sizePercent: 1, rawBought: '1000000000', rawAmount: '1000000000', costUsd: 0, receivedUsd: 0, peakValuePerRaw: null, sells: [], rulesId: 'x', buyReason: 'test' };
  v.positions.push(pos);
  T.prices[TOKEN] = { usdPerRaw: 0.0005 / 1e6, at: Date.now(), src: 'jupiter' };
  await T.loopCtx.run({ epoch: epoch0 }, () => T.checkExits(v, 'C', s, 150));
  check(v.positions.length === 1, 'the old, replaced loop wakes up: it is not allowed to sell');
  await T.loopCtx.run({ epoch: T.epoch() }, () => T.checkExits(v, 'C', s, 150));
  check(v.positions.length === 0, 'the new loop sells normally');

  // Still frozen 5+ minutes after the repair: the whole bot is restarted (everything saved first).
  system._test.repairs.trading = Date.now() - 6 * 60_000;
  await sleep(3500); // frozen longer than the (test) limit again
  system.watchdogTick();
  await sleep(300);
  check(calls.exit && calls.exit.code === 4 && /still frozen/.test(calls.exit.reason), `still frozen after the repair: whole-bot restart ("${calls.exit && calls.exit.reason.slice(0, 50)}…")`);
  const exitFile = JSON.parse(fs.readFileSync(path.join(DATA, 'last-exit.json'), 'utf8'));
  check(exitFile.planned && /still frozen/.test(exitFile.reason) && exitFile.pid === process.pid, 'the reason is saved, so the next start can show "last restart and why"');
  checks.getSolPrice = realSol;
  checks.getSettings = realGet;
  system._test.clearRestarting();

  // Daily restart at the quiet time; not twice; not right after starting.
  const c = { ...system._test.cfg(), dailyRestartTime: '04:30' };
  const at = (h, m) => { const d = new Date(); d.setHours(h, m, 0, 0); return d.getTime(); };
  system._test.setStartedAt(at(4, 30) - 5 * 3600_000);
  const due1 = system._test.dailyRestartDue(at(4, 31), c);
  const due0 = system._test.dailyRestartDue(at(4, 29), c);
  system._test.setStartedAt(at(4, 31));
  const due2 = system._test.dailyRestartDue(at(5, 0), c);
  check(due1 && !due0 && !due2, 'daily restart: due at 04:30, not before, and not again after it restarted');

  // The keeper restarts a COMPLETELY frozen bot (and a planned restart quickly).
  const kdir = path.join(TMP, 'keeper');
  fs.mkdirSync(kdir, { recursive: true });
  const fake = path.join(TMP, 'fake-bot.js');
  fs.writeFileSync(fake, `
    const fs = require('fs'); const path = require('path');
    const f = path.join(process.env.BOT_DATA_DIR, 'starts.txt');
    fs.appendFileSync(f, 'x'); const n = fs.readFileSync(f, 'utf8').length;
    fs.writeFileSync(path.join(process.env.BOT_DATA_DIR, 'run.json'), JSON.stringify({ pid: process.pid }));
    process.on('disconnect', () => process.exit(0));
    const beat = setInterval(() => process.send && process.send({ alive: Date.now() }), 300);
    if (n === 1) setTimeout(() => { clearInterval(beat); const end = Date.now() + 30000; while (Date.now() < end) {} process.exit(0); }, 1000); // freezes
    else if (n === 2) setTimeout(() => process.exit(4), 1000); // planned restart
  `);
  const keeper = spawn(process.execPath, [path.join(__dirname, '..', 'keeper.js')], { env: { ...process.env, BOT_DATA_DIR: kdir, KEEPER_CHILD: fake, KEEPER_FROZEN_MS: '3000' }, stdio: 'ignore' });
  let starts = 0;
  for (let i = 0; i < 60 && starts < 3; i++) { await sleep(500); try { starts = fs.readFileSync(path.join(kdir, 'starts.txt'), 'utf8').length; } catch { /* not yet */ } }
  const klog = fs.readdirSync(path.join(kdir, 'logs')).map((f) => fs.readFileSync(path.join(kdir, 'logs', f), 'utf8')).join('');
  const kexit = JSON.parse(fs.readFileSync(path.join(kdir, 'last-exit.json'), 'utf8'));
  check(starts >= 2 && /frozen: no sign of life/.test(klog) && /frozen/.test(kexit.reason), 'the whole bot froze: the keeper noticed the missing "I\'m alive" signal, stopped it hard and started it again');
  check(starts >= 3 && /planned restart; starting again in 2 seconds/.test(klog), 'a planned restart (code 4) is started again within seconds');
  try { keeper.kill(); } catch { /* gone */ }
}

async function fullDisk() {
  console.log('--- a full disk ---');
  const system = require('../system');
  const { RecorderDb } = require('../recorder-db');
  const recorder = require('../recorder');
  // 5 days of made-up Recorder data, plus trade history and reports that must never be deleted.
  const db = new RecorderDb(path.join(DATA, 'recorder.db'));
  const end = Math.floor(Date.now() / 1000 / 300) * 300;
  for (let t = end - 5 * 86400; t < end; t += 1800) {
    const rows = [0, 1].map((k) => ({ mint: `M${Math.floor(t / 7200)}-${k}`, pool: `P${Math.floor(t / 7200)}-${k}`, lists: 1, price: 0.001, liq: 2e4, chg1h: 1, overall: 'PASS', checks: {} }));
    db.saveSnapshot(t, rows, {}, false);
    db.savePrices(rows.map((r) => ({ mint: r.mint, t: t + 10, price: 0.001, liq: 2e4 })));
  }
  db.close();
  fs.mkdirSync(path.join(DATA, 'reports'), { recursive: true });
  fs.writeFileSync(path.join(DATA, 'reports', 'lab-report-2026-11-29-0200.txt'), 'report');
  fs.mkdirSync(path.join(DATA, 'exports'), { recursive: true });
  fs.writeFileSync(path.join(DATA, 'exports', 'recorder-export-old.db.gz'), Buffer.alloc(1024 * 1024));
  fs.mkdirSync(path.join(DATA, 'logs'), { recursive: true });
  const oldLog = path.join(DATA, 'logs', 'bot-2026-01-01.log');
  fs.writeFileSync(oldLog, 'old log');
  fs.utimesSync(oldLog, new Date(Date.now() - 5 * 86400_000), new Date(Date.now() - 5 * 86400_000));
  const keepFiles = ['trade-log.jsonl', 'paper-state.json', 'reports/lab-report-2026-11-29-0200.txt'].map((f) => path.join(DATA, f));
  const before = keepFiles.map(hash);
  recorder.start();
  await sleep(1500);
  const span = () => { const { DatabaseSync } = require('node:sqlite'); const d = new DatabaseSync(path.join(DATA, 'recorder.db'), { readOnly: true }); const r = d.prepare('SELECT MIN(t) AS a, MAX(t) AS b FROM snapshots').get(); d.close(); return r; };
  const r0 = span();
  // The disk says: only 1 GB free (limit 2 GB).
  system._test.setFreeDisk(() => ({ free: 1 * 1024 ** 3, total: 50 * 1024 ** 3 }));
  const sys = require('../system');
  sys.start({ paper, recorder, lab: { health: () => ({}), repair() {}, summary: () => ({}) }, backup: { health: () => ({}), repair() {}, summary: () => ({}) }, checks }, { exit: () => {} });
  const d = await sys.diskGuard();
  const r1 = span();
  check(!fs.existsSync(path.join(DATA, 'exports')) && !fs.existsSync(oldLog), 'disk low: temporary export files and old logs were deleted first');
  check(r1.a >= r0.a + 3 * 86400 - 3600 && r1.b === r0.b, `disk low: the OLDEST Recorder days were deleted (data now starts ${((r1.a - r0.a) / 86400).toFixed(1)} days later), the newest day is kept`);
  check(keepFiles.map(hash).every((h, i) => h === before[i]), 'trade history, paper state and reports were NOT touched');
  check(/Disk space low/.test(events.recent(1).map((e) => e.text).join('\n')) && /oldest day/.test(d.lastAction), 'the clean-up is written in the problem diary');
  recorder.stop();

  // Saving when the disk is completely full: the last good file stays as it was.
  const stateFile = path.join(DATA, 'paper-state.json');
  const good = hash(stateFile);
  const realWrite = fs.writeSync;
  fs.writeSync = (fd, ...a) => { const e = new Error('ENOSPC: no space left on device, write'); e.code = 'ENOSPC'; throw e; };
  T.state().versions.A.cash = 12345;
  let crashed = false;
  try { paper.saveNow(); } catch { crashed = true; }
  fs.writeSync = realWrite;
  check(!crashed && hash(stateFile) === good && !fs.existsSync(stateFile + '.tmp'), 'disk full while saving: no crash, the last complete file is untouched, no half-written file left');
  check(/Could not save the paper trades/.test(events.recent(1).map((e) => e.text).join('\n')), 'the failed save is written in the problem diary');
  paper.saveNow();
  check(JSON.parse(fs.readFileSync(stateFile, 'utf8')).versions.A.cash === 12345, 'when there is space again, saving works again');

  // A power cut that damaged the file: yesterday's spare copy is used.
  const spare = path.join(DATA, 'spares', 'paper-state.json');
  check(fs.existsSync(spare), "a spare copy (yesterday's) is kept in data/spares");
  fs.writeFileSync(stateFile, '{"versions": {"A": {"cash": 1'); // half a file
  T.load();
  check(T.state() && T.state().versions && T.state().versions.A && fs.readdirSync(DATA).some((f) => f.startsWith('paper-state.broken-')), 'a damaged paper-state.json: the spare copy is loaded and the damaged one is kept aside');
  check(/used the spare copy/.test(events.recent(1).map((e) => e.text).join('\n')), 'using the spare copy is written in the problem diary');
}

(async () => {
  try {
    await deadSource();
    await frozenParts();
    await fullDisk();
  } catch (e) { console.error('TEST CRASHED:', e); results.push(false); }
  const ok = results.filter(Boolean).length;
  console.log(`\n${ok} of ${results.length} checks passed.`);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* Windows may still hold a file */ }
  process.exit(ok === results.length ? 0 : 1);
})();
