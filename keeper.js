// The KEEPER: keeps the bot running in the background (laptop: Windows Task Scheduler; cloud
// server: systemd). It is tiny on purpose, so it practically never fails itself.
//  - Starts server.js, and starts it again if it stops (waits 5s at first, longer if it keeps
//    crashing, but never more than 50 seconds).
//  - A planned restart (exit code 4: daily restart, memory build-up, watchdog repair) is restarted
//    after 2 seconds (but slower if it happens again and again within minutes).
//  - FROZEN BOT: the bot says "I'm alive" every 20 seconds. If it is silent for 3 minutes, the keeper
//    notes why, stops it hard and starts it again. (Saving is crash-proof, so nothing is damaged.)
//  - Logs: everything the bot prints goes to data/logs/bot-YYYY-MM-DD.log. Kept 7 days, a new
//    part file after 10 MB in one day, and at most 100 MB of logs in total (oldest deleted first).
//  - If the bot is already running (for example you double-clicked start.bat), it waits and
//    tries again every minute, so there is never more than one copy.
// To stop it: double-click stop-bot.bat (laptop) or `sudo systemctl stop meme-bot` (server).

const { fork } = require('child_process');
const fs = require('fs');
const path = require('path');

const DATA_DIR = process.env.BOT_DATA_DIR || path.join(__dirname, 'data'); // tests use their own folder
const LOG_DIR = path.join(DATA_DIR, 'logs');
const KEEP_LOG_DAYS = 7;
const MAX_LOG_FILE_BYTES = 10 * 1024 * 1024;
const MAX_LOG_TOTAL_BYTES = 100 * 1024 * 1024;
const FROZEN_AFTER_MS = Number(process.env.KEEPER_FROZEN_MS) || 3 * 60_000; // tests use a shorter time
fs.mkdirSync(LOG_DIR, { recursive: true });

const day = () => new Date().toLocaleDateString('en-CA');
const stamp = () => new Date().toLocaleString('sv-SE'); // 2026-11-22 14:05:09
let logFile = null;
let logBytes = 0;
function currentLog() {
  const base = `bot-${day()}`;
  if (logFile && path.basename(logFile).startsWith(base) && logBytes < MAX_LOG_FILE_BYTES) return logFile;
  for (let n = 1; ; n++) {
    const f = path.join(LOG_DIR, n === 1 ? `${base}.log` : `${base}-${n}.log`);
    let size = 0;
    try { size = fs.statSync(f).size; } catch { /* new file */ }
    if (size < MAX_LOG_FILE_BYTES) { logFile = f; logBytes = size; return f; }
  }
}
function write(text) {
  try { fs.appendFileSync(currentLog(), text); logBytes += Buffer.byteLength(text); } catch { /* disk full or locked: nothing we can do */ }
}
const note = (msg) => write(`  [${stamp()}] KEEPER: ${msg}\n`);

function cleanOldLogs() {
  try {
    const cutoff = Date.now() - KEEP_LOG_DAYS * 24 * 3600_000;
    const files = fs.readdirSync(LOG_DIR).filter((f) => f.startsWith('bot-')).map((f) => {
      const full = path.join(LOG_DIR, f);
      const st = fs.statSync(full);
      return { full, mtime: st.mtimeMs, size: st.size };
    }).sort((a, b) => a.mtime - b.mtime);
    let total = files.reduce((s, f) => s + f.size, 0);
    for (const f of files) {
      if (f.full === logFile) continue;
      if (f.mtime < cutoff || total > MAX_LOG_TOTAL_BYTES) { try { fs.unlinkSync(f.full); total -= f.size; } catch { /* in use */ } }
    }
  } catch { /* not important */ }
}

fs.writeFileSync(path.join(DATA_DIR, 'keeper.pid'), String(process.pid));
// Whatever happens, the bot is started again within 1 minute (owner's rule for running alone).
const MAX_WAIT_MS = 50_000;
let wait = 5000;
let child = null;
let stopping = false;
let lastBeat = 0;
let quickRestarts = [];

// Tell the bot's next start why it was stopped (shown in the System section).
function noteExitReason(pid, reason) {
  try {
    const f = path.join(DATA_DIR, 'last-exit.json');
    const tmp = f + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ pid, at: Date.now(), reason, planned: false, by: 'keeper' }));
    fs.renameSync(tmp, f);
  } catch { /* not important */ }
}

function startBot() {
  cleanOldLogs();
  const startedAt = Date.now();
  lastBeat = Date.now();
  note('starting the bot');
  child = fork(process.env.KEEPER_CHILD || path.join(__dirname, 'server.js'), [], { cwd: __dirname, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], env: process.env }); // KEEPER_CHILD: tests only
  const me = child;
  child.stdout.on('data', (d) => write(d.toString()));
  child.stderr.on('data', (d) => write(d.toString()));
  child.on('error', (e) => {
    note(`problem with the bot process: ${e && e.message}`);
    if (!me.pid && child === me) { child = null; if (!stopping) scheduleStart(30_000); } // it never started
  });
  child.on('message', (m) => { if (m && m.alive) lastBeat = Date.now(); });
  child.on('exit', (code, signal) => {
    if (child === me) child = null;
    if (stopping) return;
    let next;
    if (code === 3) {
      next = 30_000;
      note('another copy of the bot is already running; checking again in 30 seconds');
    } else if (code === 4) {
      // Planned restart. If it keeps happening within minutes, slow down (something is wrong).
      quickRestarts = quickRestarts.filter((t) => Date.now() - t < 30 * 60_000);
      quickRestarts.push(Date.now());
      next = quickRestarts.length > 3 ? Math.min(MAX_WAIT_MS, 10_000 * quickRestarts.length) : 2000;
      note(`planned restart; starting again in ${Math.round(next / 1000)} seconds`);
    } else {
      // Ran fine for 10+ minutes = a one-off crash: restart quickly. Crashing again and again: wait longer each time.
      if (Date.now() - startedAt > 10 * 60_000) wait = 5000;
      next = wait;
      wait = Math.min(wait * 2, MAX_WAIT_MS);
      note(`the bot stopped (${signal ? 'signal ' + signal : 'exit code ' + code}); restarting in ${Math.round(next / 1000)} seconds`);
    }
    scheduleStart(next);
  });
}

// Start again after `ms`. If starting itself fails, try again in 30 seconds.
let startTimer = null;
function scheduleStart(ms) {
  if (startTimer) return;
  startTimer = setTimeout(() => {
    startTimer = null;
    if (child || stopping) return;
    try { startBot(); } catch (e) { child = null; note(`could not start the bot (${e && e.message}); trying again in 30 seconds`); scheduleStart(30_000); }
  }, ms);
}
// Safety net: no bot and no restart planned (should never happen) = start one.
setInterval(() => { if (!child && !startTimer && !stopping) { note('no bot running and no restart planned: starting it'); scheduleStart(0); } }, 30_000);

// Frozen? (No "I'm alive" for 3 minutes.) Stop it hard; the exit handler starts it again.
setInterval(() => {
  if (!child || stopping || !child.connected) return;
  if (Date.now() - lastBeat > FROZEN_AFTER_MS) {
    const why = `frozen: no sign of life for ${Math.round((Date.now() - lastBeat) / 1000)} seconds, so the keeper restarted it`;
    note(why);
    noteExitReason(child.pid, why);
    try { child.kill('SIGKILL'); } catch { /* gone */ }
    lastBeat = Date.now();
  }
}, 10_000);
setInterval(cleanOldLogs, 60 * 60_000);

function stop(why) {
  if (stopping) return;
  stopping = true;
  note(`stopping (${why})`);
  if (child) { try { child.disconnect(); } catch { /* already gone */ } }
  setTimeout(() => process.exit(0), 5000);
}
// The keeper itself must never die from a surprise error: note it and carry on.
process.on('uncaughtException', (e) => { note(`keeper error (ignored): ${e && e.stack || e}`); });
process.on('SIGINT', () => stop('Ctrl + C'));
process.on('SIGTERM', () => stop('asked to stop'));

scheduleStart(0);
