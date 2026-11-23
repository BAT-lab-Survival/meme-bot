// SELF-REPAIR for running alone for months. Inside the bot (started by server.js):
//
//  WATCHDOG (every 30 s) — each part must keep making progress:
//    trading    the price loop must finish a step every 3 min (scan loop: every 15 min). If not,
//               both loops are restarted (old ones can never trade again, see paper.js). Still
//               frozen 10 min later -> the whole bot is restarted (everything is saved first).
//    Recorder   a round must finish every 3 x 5 min + 5 min. If not, the Recorder is restarted.
//    Lab/backup a run stuck past its time limit is stopped (tried again later); a stopped timer is restarted.
//    If the WHOLE bot freezes, this file can't run: then the keeper (keeper.js) notices the missing
//    "I'm alive" signal and restarts the bot after 3 minutes.
//  DAILY RESTART at a quiet time (settings.system.dailyRestartTime, default 04:30), never while the
//    Lab, a backup or an export is running. Clears memory build-up. Also earlier if memory use
//    grows past settings.system.maxMemoryMb. Nothing is lost: everything is saved first.
//  DISK GUARD (every 5 min): if free space is below settings.system.lowDiskGb, deletes in this
//    order: temporary export/backup files, logs older than 2 days, then the OLDEST day of Recorder
//    data, one day at a time. Trade history, paper state, reports and Lab files are NEVER deleted.
//  RESTART DIARY: every start records when and why the bot (re)started (planned, repair, crash).

const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('./net');
const events = require('./system-events');
const safeFile = require('./safe-file');
const sources = require('./sources');

const DATA_DIR = process.env.BOT_DATA_DIR || path.join(__dirname, 'data');
const RUN_FILE = path.join(DATA_DIR, 'run.json');
const EXIT_FILE = path.join(DATA_DIR, 'last-exit.json');
const RESTARTS_FILE = path.join(DATA_DIR, 'restarts.json');
const GB = 1024 ** 3;
const MIN = 60_000;

const parts = {}; // name -> module (paper, recorder, lab, backup, checks)
let exitFn = (code) => process.exit(code); // server.js gives its own: save everything, then stop
let startedAt = Date.now();
let lastRestart = null;
let restartingWhy = null;
const repairs = { trading: null, recorder: null }; // last repair time per part
let lagMax = 0;
let freeDiskFn = () => { try { const s = fs.statfsSync(DATA_DIR); return { free: Number(s.bavail) * Number(s.bsize), total: Number(s.blocks) * Number(s.bsize) }; } catch { return { free: null, total: null }; } };
let diskState = { free: null, total: null, lastAction: null, at: null };
const timers = [];

function cfg() {
  let c = {};
  try { c = (parts.checks && parts.checks.getSettings().system) || {}; } catch { /* defaults */ }
  const n = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
  return {
    dailyRestartTime: /^\d{1,2}:\d{2}$/.test(String(c.dailyRestartTime || '')) ? c.dailyRestartTime : '04:30',
    dailyRestart: c.dailyRestart !== false,
    maxMemoryMb: n(c.maxMemoryMb, 700),
    lowDiskGb: n(c.lowDiskGb, 2),
    priceLoopMaxMinutes: n(c.priceLoopMaxMinutes, 3),
    scanLoopMaxMinutes: n(c.scanLoopMaxMinutes, 15),
  };
}

// ---------------- restart diary ----------------
function readJson(f) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } }
function recordStart() {
  const prev = readJson(RUN_FILE);
  const exit = readJson(EXIT_FILE);
  let reason = 'first start';
  let kind = 'restart';
  if (prev) {
    if (exit && exit.pid === prev.pid) { reason = exit.reason; kind = exit.planned ? 'restart' : 'crash'; }
    else { reason = 'stopped unexpectedly (crash, power cut, or the computer/server was switched off)'; kind = 'crash'; }
  }
  let alive = null;
  try { alive = Number(JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'last-alive.json'), 'utf8')).at) || null; } catch { /* none */ }
  const downSeconds = alive ? Math.max(0, Math.round((Date.now() - alive) / 1000)) : null;
  lastRestart = { at: Date.now(), reason, downSeconds, previousStart: prev ? prev.startedAt : null };
  let list = readJson(RESTARTS_FILE);
  if (!Array.isArray(list)) list = [];
  list.push(lastRestart);
  try { safeFile.writeJsonAtomic(RESTARTS_FILE, list.slice(-200), { spare: false }); } catch { /* not important */ }
  try { safeFile.writeJsonAtomic(RUN_FILE, { pid: process.pid, startedAt: Date.now() }, { spare: false }); } catch { /* not important */ }
  try { fs.unlinkSync(EXIT_FILE); } catch { /* none */ }
  if (prev) events.event(kind, `Bot started again: ${reason}${downSeconds != null ? ` (it was off for ${net.duration(downSeconds * 1000)})` : ''}.`);
}
// Called just before the bot stops on purpose, so the next start knows why.
function recordExit(reason, planned = true) {
  try { safeFile.writeJsonAtomic(EXIT_FILE, { pid: process.pid, at: Date.now(), reason, planned }, { spare: false }); } catch { /* disk full: shows as unexpected */ }
}

// A whole-bot restart: wait for trading to finish its step, save everything, stop with code 4
// (the keeper / systemd starts it again within seconds).
async function restartBot(reason) {
  if (restartingWhy) return;
  restartingWhy = reason;
  net.log(`Restarting the whole bot: ${reason}. Saving everything first.`);
  events.event(/memory/.test(reason) ? 'memory' : /frozen|watchdog/i.test(reason) ? 'watchdog' : 'restart', `Restarting the whole bot: ${reason}.`);
  recordExit(reason, true);
  try { await Promise.race([parts.paper ? parts.paper.quiesce() : null, new Promise((r) => setTimeout(r, 20_000))]); } catch { /* save anyway */ }
  exitFn(4, reason);
}

// ---------------- watchdog ----------------
const busy = () => !!((parts.lab && parts.lab.health().running) || (parts.backup && parts.backup.health().running) || (parts.recorder && parts.recorder.exportRunning()));

function watchTrading(now, c) {
  const h = parts.paper.loopHealth();
  const priceDone = h.priceDoneAt || startedAt;
  const scanDone = h.scanDoneAt || startedAt;
  const priceLate = now - priceDone > c.priceLoopMaxMinutes * MIN;
  const scanLate = now - scanDone > c.scanLoopMaxMinutes * MIN;
  if (!priceLate && !scanLate) return { ok: true, detail: `last price check ${Math.round((now - priceDone) / 1000)} s ago` };
  const what = priceLate ? `the price loop made no progress for ${net.duration(now - priceDone)}` : `the token-list loop made no progress for ${net.duration(now - scanDone)}`;
  if (repairs.trading && now - repairs.trading < 10 * MIN) {
    if (now - repairs.trading > 5 * MIN) restartBot(`trading still frozen after restarting its loops (${what})`);
    return { ok: false, detail: `restarted ${net.duration(now - repairs.trading)} ago, waiting` };
  }
  repairs.trading = now;
  events.event('watchdog', `Trading was frozen (${what}): restarted the trading loops. Open trades and wallets are kept.`);
  parts.paper.restartLoops(what);
  return { ok: false, detail: 'restarted the loops' };
}

function watchRecorder(now) {
  const h = parts.recorder.health();
  const last = h.lastRoundDoneAt || h.startedAt || startedAt;
  const limit = 3 * h.everyMs + 5 * MIN;
  if (now - last <= limit) return { ok: true, detail: h.lastRoundDoneAt ? `last round ${net.duration(now - h.lastRoundDoneAt)} ago` : 'starting' };
  if (repairs.recorder && now - repairs.recorder < limit) return { ok: false, detail: 'restarted, waiting for a round' };
  repairs.recorder = now;
  events.event('watchdog', `The Recorder made no progress for ${net.duration(now - last)}: restarted it. Recorded data is kept; trading was not affected.`);
  parts.recorder.restart(`no round finished for ${net.duration(now - last)}`);
  return { ok: false, detail: 'restarted' };
}

function watchJob(name, now) {
  const m = parts[name];
  const h = m.health();
  if (h.running && now - h.runningSince > h.maxRunMs + 10 * MIN) {
    events.event('watchdog', `The ${name === 'lab' ? 'Lab' : 'backup'} run was stuck for ${net.duration(now - h.runningSince)}: stopped it. It is tried again later.`);
    m.repair('job');
    return { ok: false, detail: 'stuck run stopped' };
  }
  if (h.timerStarted && h.lastTickAt && now - h.lastTickAt > 5 * MIN) {
    events.event('watchdog', `The ${name === 'lab' ? 'Lab' : 'backup'} timer had stopped: restarted it.`);
    m.repair('timer');
    return { ok: false, detail: 'timer restarted' };
  }
  return { ok: true, detail: h.running ? `running since ${net.stamp(h.runningSince)}` : 'waiting for its next run' };
}

const watch = {};
function watchdogTick() {
  const now = Date.now();
  const c = cfg();
  for (const [name, fn] of [['trading', () => watchTrading(now, c)], ['recorder', () => watchRecorder(now)], ['lab', () => watchJob('lab', now)], ['backup', () => watchJob('backup', now)]]) {
    if (!parts[name === 'trading' ? 'paper' : name]) continue;
    try { watch[name] = { ...fn(), at: now }; } catch (e) { watch[name] = { ok: false, detail: `watchdog problem: ${e.message}`, at: now }; }
  }
  // Memory build-up, and the daily restart at a quiet time.
  const rssMb = process.memoryUsage().rss / 1048576;
  if (rssMb > c.maxMemoryMb && !busy() && now - startedAt > 30 * MIN) restartBot(`memory use ${Math.round(rssMb)} MB is above the ${c.maxMemoryMb} MB limit (memory build-up)`);
  else if (c.dailyRestart && dailyRestartDue(now, c) && !busy()) restartBot(`daily restart at ${c.dailyRestartTime} to clear memory build-up`);
}

// Due when today's restart time has passed (within 3 hours), and the bot has been running since before it.
function todaysSlot(now, c) {
  const [h, m] = c.dailyRestartTime.split(':').map(Number);
  const d = new Date(now); d.setHours(h, m, 0, 0);
  return d.getTime();
}
function dailyRestartDue(now, c) {
  const slot = todaysSlot(now, c);
  return now >= slot && now < slot + 3 * 3600_000 && startedAt < slot && now - startedAt > 60 * MIN;
}
function nextDailyRestart(now, c) {
  let slot = todaysSlot(now, c);
  if (now >= slot && startedAt >= slot) slot += 86400_000;
  else if (now >= slot + 3 * 3600_000) slot += 86400_000;
  return slot;
}

// ---------------- disk guard ----------------
function rmQuiet(p) { try { fs.rmSync(p, { recursive: true, force: true }); return true; } catch { return false; } }
function dirBytes(p) {
  let n = 0;
  try { for (const e of fs.readdirSync(p, { withFileTypes: true })) n += e.isDirectory() ? dirBytes(path.join(p, e.name)) : fs.statSync(path.join(p, e.name)).size; } catch { /* gone */ }
  return n;
}
let diskBusy = false;
async function diskGuard() {
  if (diskBusy) return diskState;
  diskBusy = true;
  try {
    const c = cfg();
    const low = c.lowDiskGb * GB;
    let d = freeDiskFn();
    diskState = { ...diskState, free: d.free, total: d.total, at: Date.now() };
    if (d.free == null || d.free >= low) return diskState;
    const actions = [];
    // 1) temporary copies (can always be made again)
    for (const p of [path.join(DATA_DIR, 'exports'), path.join(DATA_DIR, 'backup', 'work'), path.join(DATA_DIR, 'backup', 'recorder')]) {
      const b = dirBytes(p);
      if (b && !(parts.recorder && parts.recorder.exportRunning()) && rmQuiet(p)) actions.push(`deleted temporary files (${path.relative(DATA_DIR, p)}, ${(b / 1048576).toFixed(0)} MB)`);
    }
    // 2) old logs (keep the last 2 days)
    const logDir = path.join(DATA_DIR, 'logs');
    try {
      let n = 0;
      for (const f of fs.readdirSync(logDir)) {
        const full = path.join(logDir, f);
        if (f.startsWith('bot-') && Date.now() - fs.statSync(full).mtimeMs > 2 * 86400_000 && rmQuiet(full)) n++;
      }
      if (n) actions.push(`deleted ${n} log files older than 2 days`);
    } catch { /* no logs folder */ }
    // 3) the oldest Recorder days, one at a time
    d = freeDiskFn();
    for (let i = 0; i < 7 && d.free != null && d.free < low + 0.5 * GB && parts.recorder; i++) {
      let r;
      try { r = await parts.recorder.trimOldestDay(); } catch (e) { actions.push(`could not delete old Recorder data (${e.message})`); break; }
      if (!r || !r.deleted) { actions.push('no older Recorder data left to delete (only the newest day is kept)'); break; }
      actions.push(`deleted the oldest day of Recorder data (${new Date(r.from * 1000).toLocaleDateString('en-CA')})`);
      d = freeDiskFn();
    }
    diskState = { free: d.free, total: d.total, lastAction: actions.join('; ') || null, at: Date.now() };
    if (actions.length) {
      const msg = `Disk space low (${(diskState.free / GB).toFixed(2)} GB free, limit ${c.lowDiskGb} GB): ${actions.join('; ')}. Trade history and reports were not touched.`;
      events.event('disk', msg);
      net.log(msg);
    }
    return diskState;
  } finally {
    diskBusy = false;
  }
}

// ---------------- start & page ----------------
function start(mods, { exit } = {}) {
  Object.assign(parts, mods);
  if (exit) exitFn = exit;
  startedAt = Date.now();
  recordStart();
  timers.push(setInterval(watchdogTick, 30_000));
  timers.push(setInterval(() => { diskGuard().catch(() => {}); }, 5 * MIN));
  setTimeout(() => diskGuard().catch(() => {}), 20_000).unref();
  // Main-thread lag: a big delay means something blocked the bot for a while.
  let last = Date.now();
  timers.push(setInterval(() => { const lag = Date.now() - last - 1000; last = Date.now(); if (lag > lagMax) lagMax = lag; if (lag > 30_000) events.event('watchdog', `The bot was blocked for ${Math.round(lag / 1000)} s (it kept running).`); }, 1000));
  // "I'm alive" for the keeper (keeper.js), which restarts the bot if these stop for 3 minutes.
  if (process.send) timers.push(setInterval(() => { try { process.send({ alive: Date.now() }); } catch { /* keeper gone */ } }, 20_000));
  for (const t of timers) t.unref();
}

function summary() {
  const now = Date.now();
  const c = cfg();
  const mem = process.memoryUsage();
  let backupAt = null, labRun = null;
  try { backupAt = parts.backup.summary().lastSuccessAt; } catch { /* none */ }
  try { labRun = parts.lab.summary().lastRun; } catch { /* none */ }
  let restarts = [];
  const list = readJson(RESTARTS_FILE);
  if (Array.isArray(list)) restarts = list.filter((r) => now - r.at < 7 * 86400_000);
  return {
    startedAt: net.stamp(startedAt), uptime: net.duration(now - startedAt),
    lastRestart: lastRestart ? { at: net.stamp(lastRestart.at), reason: lastRestart.reason, offFor: lastRestart.downSeconds != null ? net.duration(lastRestart.downSeconds * 1000) : null } : null,
    restarts7d: restarts.length,
    underKeeper: !!process.send,
    nextDailyRestart: c.dailyRestart ? net.stamp(nextDailyRestart(now, c)) : null,
    sources: sources.status(), dataHealth: net.report(),
    disk: (() => { const d = freeDiskFn(); return { freeBytes: d.free ?? diskState.free, totalBytes: d.total ?? diskState.total, lowLimitGb: c.lowDiskGb, lastAction: diskState.lastAction }; })(),
    memory: { rssMb: Math.round(mem.rss / 1048576), heapMb: Math.round(mem.heapUsed / 1048576), limitMb: c.maxMemoryMb,
      systemFreeMb: Math.round(os.freemem() / 1048576), systemTotalMb: Math.round(os.totalmem() / 1048576) },
    lastBackup: backupAt, lastLab: labRun ? { at: labRun.finishedAt ? net.stamp(Date.parse(labRun.finishedAt)) : null, ok: labRun.ok, error: labRun.error } : null,
    watchdog: Object.entries(watch).map(([part, w]) => ({ part, ok: w.ok, detail: w.detail })),
    maxLagSeconds: Math.round(lagMax / 100) / 10,
    problems: events.recent(7).slice(0, 150).map((e) => ({ at: net.stamp(e.t), kind: events.KINDS[e.kind] || e.kind, text: e.text })),
  };
}

module.exports = { start, summary, recordExit, restartBot, diskGuard, watchdogTick, event: events.event,
  _test: { setFreeDisk: (fn) => { freeDiskFn = fn; }, repairs, watch, setStartedAt: (t) => { startedAt = t; }, dailyRestartDue, nextDailyRestart, cfg, clearRestarting: () => { restartingWhy = null; } } };
