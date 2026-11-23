// THE RECORDER — first part of the learning bot. It only COLLECTS data: it never buys or
// sells and does not change how versions A-D trade.
//
// Every 5 minutes (one "round"):
//  1. SNAPSHOT: every meme coin on the Newest + Trending lists, taken from the token list the
//     bot already has (no extra internet use): price, market cap, liquidity, volume, buys/sells,
//     age, pump.fun graduation and the latest scam-check results with reasons.
//  2. FOLLOW: coins seen on a list are followed for 24 hours after they were last seen, using
//     Jupiter's free price service (50 coins per request). Every 5 minutes for the first 2 hours
//     (and for 1 hour after each time on a list), then every 15 minutes. If there are too many
//     coins for the free limits, a fair sample is followed (the same coins for their whole
//     24 hours), and each coin's record says whether it is in the sample.
//  3. From these prices, recorder-db.js works out what happened 15 min, 1 h, 4 h and 24 h after
//     every snapshot, and how far the price fell or rose in between.
//
// Trading always goes first: Recorder requests are the lowest priority on the connection, one at a
// time, spaced out, and only on a good connection. Slow internet = half as many; shaky = paused;
// offline = nothing at all. Every pause is recorded as a gap. The database lives in its own worker
// thread (recorder-worker.js), so saving never slows the trading engine down.

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { fork } = require('child_process');
const { Worker } = require('worker_threads');
const net = require('./net');
const feed = require('./feed');
const checks = require('./checks');
const { normCfg, HARD_MAX_BYTES } = require('./recorder-db');
const sources = require('./sources');
// Backup for the Recorder's prices: DexScreener while Jupiter's price service is down (each price records its source).
const B_REC = sources.breaker('recorder', 'Jupiter (Recorder prices)', 'DexScreener (Recorder prices)');
const DEX_PER_REQUEST = 30;

const DATA_DIR = process.env.BOT_DATA_DIR || path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'recorder.db');
const JUP_PRICE_URL = 'https://lite-api.jup.ag/price/v3';
const PER_REQUEST = 50;               // Jupiter's price service takes up to 50 coins per request
const LIST_MAX_AGE_MS = 3 * 60_000;   // a token list older than this is not snapshotted
const BACK_OFF_MS = 10 * 60_000;      // after "too busy" (429): no Recorder requests for 10 minutes
const GB = 1024 ** 3;
const nowSec = () => Math.floor(Date.now() / 1000);

let worker = null;
const pending = new Map();
let seq = 0;
let timer = null;
let stopped = false;
const state = { status: 'starting', lastError: null, lastErrorAt: null, backOffUntil: 0, running: false, lastRoundAt: null, stats: null, freeDisk: null };
const exportJob = { running: false, startedAt: null, finishedAt: null, file: null, bytes: null, error: null };

function settings() {
  try { return checks.getSettings().recorder || {}; } catch { return {}; }
}

// ---------------- the worker thread (owns the database) ----------------
function call(op, args = {}, timeoutMs = 120_000) {
  if (!worker) return Promise.reject(new Error('the recorder database is not open'));
  const id = ++seq;
  return new Promise((resolve, reject) => {
    const to = setTimeout(() => { pending.delete(id); reject(new Error(`the recorder database did not answer (${op})`)); }, timeoutMs);
    pending.set(id, { resolve, reject, to });
    worker.postMessage({ id, op, args });
  });
}

function startWorker() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const w = new Worker(path.join(__dirname, 'recorder-worker.js'), { workerData: { file: DB_FILE, cfg: settings() } });
  worker = w;
  w.on('message', (m) => {
    if (m.log) { net.log(m.log); return; }
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    clearTimeout(p.to);
    if (m.error) p.reject(new Error(m.error)); else p.resolve(m.result);
  });
  const fail = (why) => {
    if (worker !== w) return;
    worker = null;
    for (const p of pending.values()) { clearTimeout(p.to); p.reject(new Error(why)); }
    pending.clear();
    problem(`the recorder database stopped (${why}); restarting it in 1 minute. Trading is not affected.`);
    if (!stopped) setTimeout(() => { if (!stopped && !worker) boot(); }, 60_000).unref();
  };
  w.on('error', (e) => fail(e.message));
  w.on('exit', (code) => fail(`exit code ${code}`));
  w.unref(); // never keeps the bot running by itself
}

function problem(msg) {
  if (state.lastError !== msg) net.log('Recorder problem:', msg);
  state.lastError = msg;
  state.lastErrorAt = net.stamp();
}

function freeDiskBytes() {
  try { const s = fs.statfsSync(DATA_DIR); return Number(s.bavail) * Number(s.bsize); } catch { return null; }
}

// ---------------- 1. snapshot of the token lists ----------------
function buildRows() {
  const out = new Map();
  let fresh = 0;
  for (const [view, bit] of [['new', 1], ['trending', 2]]) {
    const d = feed.peekPools(view);
    if (!d || !d.page1At || Date.now() - d.page1At > LIST_MAX_AGE_MS) continue;
    fresh++;
    for (const r of d.rows) {
      if (!r.token || !r.pool || checks.nonMemeReason(r)) continue;
      const have = out.get(r.pool);
      if (have) { have.lists |= bit; continue; }
      const j = checks.judge(r);
      const g = checks.pumpFunGraduation(r);
      out.set(r.pool, {
        mint: r.token, symbol: r.symbol, name: r.name, pool: r.pool, dex: r.dex, lists: bit,
        price: r.priceUsd, mcap: r.marketCapUsd, fdv: r.fdvUsd, liq: r.liquidityUsd,
        vol5m: r.volume5m, vol1h: r.volume1h, vol24h: r.volume24h,
        buys5m: r.buys5m, sells5m: r.sells5m, buys1h: r.buys1h, sells1h: r.sells1h,
        chg5m: r.change5m, chg1h: r.change1h, createdAt: r.createdAt,
        graduated: g.graduated ? true : /no launch info/.test(g.why || '') ? null : false,
        overall: j.overall,
        checks: Object.fromEntries(Object.entries(j.checks || {}).map(([k, v]) => [k, { status: v.status, reason: v.reason }])),
      });
    }
  }
  return { fresh, rows: [...out.values()] };
}

// Data used by one request, estimated: the answer arrives compressed (gzip), plus headers.
function estimateBytes(text, url) {
  let body = 0;
  try { body = zlib.gzipSync(text || '').length; } catch { body = (text || '').length; }
  return body + url.length + 900;
}

// ---------------- 2. follow coins with Jupiter prices ----------------
async function follow(roundT, low, info, cond) {
  const c = normCfg(settings(), low);
  if (c.maxRequestsPerCycle <= 0) return;
  const q = net.quality();
  if (q === 'SHAKY' || q === 'OFFLINE') { cond['follow-paused'] = 'Shaky internet: following coins paused so trading gets the whole connection.'; return; }
  if (Date.now() < state.backOffUntil) { cond['follow-paused'] = 'Jupiter asked us to slow down: following paused for 10 minutes.'; return; }
  let maxReq = c.maxRequestsPerCycle;
  let gapMs = c.secondsBetweenRequests * 1000;
  if (q === 'SLOW') { maxReq = Math.max(1, Math.floor(maxReq / 2)); gapMs *= 2; info.note.push('Slow internet: following slowed down (half the requests).'); }
  const due = await call('due', { t: nowSec(), lowData: low, roundT });
  info.due = due.total;
  const mints = due.mints.slice(0, maxReq * PER_REQUEST);
  info.source = 'jupiter';
  const deadline = roundT * 1000 + c.snapshotMinutes * 60_000 - 20_000; // finish before the next round
  for (let i = 0; i < mints.length; i += PER_REQUEST) {
    if (i > 0) await net.sleep(gapMs);
    if (stopped) return;
    if (Date.now() > deadline) { info.note.push('Ran out of time in this round.'); break; }
    const qq = net.quality();
    if (qq === 'SHAKY' || qq === 'OFFLINE') { cond['follow-paused'] = 'Shaky internet: following coins paused so trading gets the whole connection.'; break; }
    const chunk = mints.slice(i, i + PER_REQUEST);
    if (!sources.tryPrimary(B_REC)) { await followBackup(chunk, info); continue; } // Jupiter's price service is down
    const url = `${JUP_PRICE_URL}?ids=${chunk.join(',')}`;
    info.requests++;
    try {
      const r = await net.request('recorder', url, { headers: { accept: 'application/json' } }, { waits: [], priority: 3 });
      info.bytes += estimateBytes(r.text, url);
      if (r.status !== 200 || !r.body || typeof r.body !== 'object') {
        info.note.push(`Jupiter answered ${r.status}.`);
        if (r.status >= 500) sources.primaryFailed(B_REC, `Jupiter answered ${r.status}`);
        continue;
      }
      sources.primaryOk(B_REC);
      const t = nowSec();
      const items = chunk.map((m) => { const p = r.body[m]; return { mint: m, t, price: p ? p.usdPrice : null, liq: p ? p.liquidity : null }; });
      info.priced += await call('prices', { items });
    } catch (e) {
      if (!/429/.test(e.message) && !net.isOffline()) {
        sources.primaryFailed(B_REC, e.message);
        if (B_REC.mode === 'backup') { await followBackup(chunk, info); continue; }
      }
      if (/429/.test(e.message)) {
        state.backOffUntil = Date.now() + BACK_OFF_MS;
        cond['follow-paused'] = 'Jupiter asked us to slow down: following paused for 10 minutes.';
        break;
      }
      if (net.isOffline()) break;
      info.note.push(`A price request failed (${e.message}).`);
    }
  }
  if (info.due > info.priced && !cond['follow-paused']) info.note.push(`${info.due - info.priced} followed coins wait for the next round (free request limit).`);
}

// Backup: DexScreener pool prices (30 coins per request). A coin DexScreener doesn't know gets
// no price this round (not "no price" = dead): it is simply asked again next time.
async function followBackup(chunk, info) {
  info.source = 'dexscreener';
  for (let j = 0; j < chunk.length; j += DEX_PER_REQUEST) {
    const part = chunk.slice(j, j + DEX_PER_REQUEST);
    info.requests++;
    try {
      const got = await sources.dexPrices(part, 3);
      sources.usedBackup(B_REC);
      const t = nowSec();
      const items = part.filter((m) => got[m]).map((m) => ({ mint: m, t, price: got[m].priceUsd, liq: got[m].liqUsd, src: 'dexscreener' }));
      if (items.length) info.priced += await call('prices', { items });
    } catch (e) {
      info.note.push(`The backup price source (DexScreener) failed too (${e.message}).`);
      return;
    }
  }
}

// ---------------- one round ----------------
async function round(roundT) {
  const s = settings();
  const low = net.lowDataMode();
  await call('settings', { value: s });
  // Each condition: a note (= a gap is happening) or null (= fine). Gaps open and close by themselves.
  const cond = { off: null, disk: null, offline: null, 'list-old': null, 'follow-paused': null };
  const info = { lowData: low, listRows: 0, listCoins: 0, due: 0, priced: 0, requests: 0, bytes: 0, samplePct: null, note: [] };
  if (s.on === false) {
    cond.off = 'The recorder was switched off in settings.js.';
  } else {
    const free = freeDiskBytes();
    state.freeDisk = free;
    const minFree = Math.max(0.2, Number(s.minFreeDiskGb) || 1) * GB;
    if (free != null && free < minFree) cond.disk = `Less than ${(minFree / GB).toFixed(1)} GB free on the disk: recording paused to protect the laptop.`;
    if (net.isOffline()) cond.offline = 'Internet down: nothing could be recorded.';
    if (!cond.disk && !cond.offline) {
      const { fresh, rows } = buildRows();
      if (!fresh) {
        cond['list-old'] = 'The token list had not been refreshed for 3+ minutes, so no snapshots were saved.';
      } else {
        const r = await call('snapshot', { t: roundT, rows, lowData: low });
        info.listRows = r.saved; info.listCoins = r.coins; info.samplePct = r.samplePct;
      }
      await follow(roundT, low, info, cond);
    }
  }
  await call('conditions', { t: nowSec(), conditions: cond });
  if (info.source === 'dexscreener') info.note.push('Jupiter was down: prices came from DexScreener (backup).');
  info.note = info.note.join(' ') || null;
  await call('cycle', { t: roundT, info });
  state.lastRoundAt = net.stamp(roundT * 1000);
  state.lastRoundDoneAt = Date.now();
  state.status = cond.off ? 'off' : Object.values(cond).some(Boolean) ? 'paused' : 'recording';
}

function scheduleNext() {
  if (stopped) return;
  const every = normCfg(settings()).snapshotMinutes * 60_000;
  const next = Math.ceil((Date.now() + 5000) / every) * every; // on the clock: :00, :05, :10 ...
  timer = setTimeout(runRound, next - Date.now());
  timer.unref();
}

let roundGen = 0;
async function runRound() {
  if (stopped) return;
  if (!worker || state.running) { scheduleNext(); return; }
  const gen = roundGen;
  state.running = true;
  state.roundStartedAt = Date.now();
  try {
    await round(nowSec());
    if (gen === roundGen) state.lastError = null;
  } catch (e) {
    if (gen === roundGen) problem(e.message);
  } finally {
    if (gen === roundGen) { state.running = false; scheduleNext(); } // replaced by restart(): the new one schedules itself
  }
}

// ---------------- self-repair (called by the watchdog in system.js) ----------------
function health() {
  return { running: state.running, roundStartedAt: state.roundStartedAt || null, lastRoundDoneAt: state.lastRoundDoneAt || null,
    worker: !!worker, status: state.status, everyMs: normCfg(settings(), net.lowDataMode()).snapshotMinutes * 60_000, startedAt: state.startedAt || null };
}
// Restart the Recorder: a fresh database thread and a fresh round timer. Recorded data is kept.
function restart(why) {
  net.log(`Recorder: restarting it (${why}).`);
  roundGen++;
  state.running = false;
  clearTimeout(timer);
  const w = worker;
  if (w) { worker = null; try { w.terminate(); } catch { /* gone */ } }
  for (const p of pending.values()) { clearTimeout(p.to); p.reject(new Error('the Recorder was restarted')); }
  pending.clear();
  state.startedAt = Date.now();
  boot();
  timer = setTimeout(runRound, 30_000);
  timer.unref();
}
// Disk almost full: delete the oldest day of Recorder data.
const trimOldestDay = () => call('trimOldestDay', { t: nowSec() }, 10 * 60_000);

async function refreshStats() {
  if (!worker) return;
  try { state.stats = await call('stats', { t: nowSec() }); } catch { /* shown as "loading" */ }
}

async function boot() {
  try {
    startWorker();
    await call('startup', { t: nowSec() });
    refreshStats();
  } catch (e) {
    problem(`could not open ${path.basename(DB_FILE)}: ${e.message}`);
  }
}

// Called by server.js once this copy knows it is the only one running.
function start() {
  stopped = false;
  state.startedAt = Date.now();
  boot();
  // "Still alive" every minute (so a stopped bot shows up as a gap), page numbers every 30 seconds.
  setInterval(() => { if (worker) call('alive', { t: nowSec() }).catch(() => {}); }, 60_000).unref();
  setInterval(refreshStats, 30_000).unref();
  // First round after 45 seconds (the token list is loaded by then), then every 5 minutes on the clock.
  timer = setTimeout(runRound, 45_000);
  timer.unref();
}

function stop() {
  stopped = true;
  clearTimeout(timer);
  if (worker) { try { worker.postMessage({ id: 0, op: 'close' }); } catch { /* closing anyway */ } }
}

// ---------------- export to one file (for moving to the cloud server) ----------------
// Runs as a separate, low-priority program, so trading is not slowed down.
function startExport() {
  if (exportJob.running) return { ok: false, error: 'An export is already running.' };
  Object.assign(exportJob, { running: true, startedAt: net.stamp(), finishedAt: null, file: null, bytes: null, error: null });
  const child = fork(path.join(__dirname, 'export-recorder.js'), ['--json'], { silent: true, env: process.env });
  try { os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* not important */ }
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  child.on('exit', () => {
    exportJob.running = false;
    exportJob.finishedAt = net.stamp();
    const line = out.split('\n').reverse().find((l) => l.startsWith('{"result"'));
    try {
      const r = JSON.parse(line).result;
      if (r.ok) { exportJob.file = r.file; exportJob.bytes = r.bytes; net.log(`Recorder export saved: ${r.file}`); }
      else exportJob.error = r.error;
    } catch {
      exportJob.error = 'The export stopped unexpectedly. ' + out.trim().slice(-300);
    }
  });
  return { ok: true };
}

// ---------------- for the Paper Trading page ----------------
function summary() {
  const s = settings();
  const low = net.lowDataMode();
  const c = normCfg(s, low);
  return {
    on: s.on !== false,
    status: worker ? state.status : 'not running',
    lastRoundAt: state.lastRoundAt,
    lastError: state.lastError, lastErrorAt: state.lastErrorAt,
    backOffUntil: Date.now() < state.backOffUntil ? net.stamp(state.backOffUntil) : null,
    file: DB_FILE,
    freeDiskBytes: state.freeDisk ?? freeDiskBytes(),
    limitBytes: Math.min(HARD_MAX_BYTES, c.maxBytes),
    keepWeeks: c.keepWeeks,
    lowData: low,
    plan: { fastEveryMinutes: c.fastEveryMinutes, slowEveryMinutes: c.slowEveryMinutes, fastForHours: c.fastForHours, followHours: c.followHours, maxCoinsPerRound: c.maxRequestsPerCycle * PER_REQUEST, snapshotMinutes: c.snapshotMinutes },
    stats: state.stats,
    exportJob: { ...exportJob },
  };
}

module.exports = { start, stop, summary, startExport, DB_FILE, health, restart, trimOldestDay, exportRunning: () => exportJob.running, _test: { round, buildRows, call, boot, state } };
