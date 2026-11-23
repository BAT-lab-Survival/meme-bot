// The weekly BACKUP timer, inside the bot. After each weekly Lab run (and as a safety net, if no
// backup has worked for settings.backup.everyDays days) it starts backup-run.js as a separate
// low-priority program. The owner can press "Back up now" on the Paper Trading page.
// If a backup fails it is tried again later (after 30 min, 1 h, 2 h, then every 6 h) until it works.
// Remembered in data/backup-state.json, so a restart doesn't forget a pending backup.

const fs = require('fs');
const path = require('path');
const { fork } = require('child_process');
const net = require('./net');
const checks = require('./checks');
const { normBackup, findRepo } = require('./backup-run');

const DATA_DIR = process.env.BOT_DATA_DIR || path.join(__dirname, 'data');
const STATE_FILE = path.join(DATA_DIR, 'backup-state.json');

let state = { lastSuccess: null, lastAttempt: null, pendingSince: null, nextTryAt: null, failures: 0 };
let job = null;

function cfg() { try { return normBackup(checks.getSettings().backup); } catch { return normBackup({}); } }

function saveState() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    require('./safe-file').writeJsonAtomic(STATE_FILE, state); // crash-proof, with yesterday's spare copy
  } catch (e) { net.log('Backup: could not save data/backup-state.json:', e.message); }
}

function run(trigger) {
  if (job) return { ok: false, error: `A backup is already running (started ${net.stamp(job.startedAt)}).` };
  const c = cfg();
  const startedAt = Date.now();
  let child;
  try {
    child = fork(path.join(__dirname, 'backup-run.js'), [trigger], {
      execArgv: ['--max-old-space-size=512'],
      env: { ...process.env, BOT_DATA_DIR: DATA_DIR },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
  } catch (e) { return { ok: false, error: `Could not start the backup: ${e.message}` }; }
  job = { child, startedAt, trigger, result: null, stderr: '' };
  net.log(`Backup: started (${trigger}).`);
  child.stderr.on('data', (d) => { if (job && job.child === child) job.stderr = (job.stderr + d).slice(-1000); });
  child.on('message', (m) => {
    if (!job || job.child !== child) return;
    if (m.log) net.log('Backup: ' + m.log); else job.result = m;
  });
  job.timer = setTimeout(() => { net.log(`Backup: stopped because it took longer than ${c.maxRunMinutes} minutes.`); try { child.kill(); } catch { /* gone */ } }, c.maxRunMinutes * 60_000);
  child.on('exit', (code) => {
    if (!job || job.child !== child) return;
    clearTimeout(job.timer);
    const m = job.result;
    const now = new Date().toISOString();
    if (m && m.ok) {
      state.lastSuccess = { ...m.result, trigger };
      state.lastAttempt = { at: now, ok: true, trigger };
      state.pendingSince = null; state.nextTryAt = null; state.failures = 0;
      net.log(`Backup: done (${m.result.files} files, Recorder: ${m.result.recorder.mode}).`);
    } else {
      const error = (m && m.error) || `it stopped unexpectedly (exit code ${code})`;
      state.failures = (state.failures || 0) + 1;
      const waits = c.retryMinutes;
      const waitMin = waits[Math.min(state.failures - 1, waits.length - 1)];
      state.lastAttempt = { at: now, ok: false, trigger, error };
      state.pendingSince = state.pendingSince || now; // keep trying until one works
      state.nextTryAt = new Date(Date.now() + waitMin * 60_000).toISOString();
      net.log(`Backup: did not work: ${error} Trying again at ${net.stamp(Date.parse(state.nextTryAt))}.`);
    }
    job = null;
    saveState();
  });
  return { ok: true };
}

// Called by lab.js after every weekly Lab run (also when the Lab had a problem: the trades are still worth saving).
function afterLab() {
  if (!cfg().afterLab) return;
  if (!state.pendingSince) state.pendingSince = new Date().toISOString();
  state.nextTryAt = null;
  saveState();
  setTimeout(tick, 5000).unref();
}

let lastTickAt = null;
let interval = null;
function tick() {
  lastTickAt = Date.now();
  const c = cfg();
  if (!c.enabled || job) return;
  const now = Date.now();
  const lastOk = state.lastSuccess ? Date.parse(state.lastSuccess.at) : null;
  const overdue = lastOk != null && now - lastOk > c.everyDays * 86400_000;
  if (!state.pendingSince && !overdue) return;
  if (state.nextTryAt && now < Date.parse(state.nextTryAt)) return;
  if (overdue && !state.pendingSince) { state.pendingSince = new Date().toISOString(); saveState(); }
  run(state.failures ? 'retry' : 'weekly');
}

function start() {
  const saved = require('./safe-file').readJsonSafe(STATE_FILE).data; // damaged: yesterday's spare copy
  if (saved) state = { ...state, ...saved };
  setTimeout(() => { tick(); interval = setInterval(tick, 60_000); interval.unref(); }, 4 * 60_000).unref();
  process.on('exit', () => { if (job) try { job.child.kill(); } catch { /* gone */ } });
}

let whereCache = { at: 0, priv: {}, where: {} };
function summary() {
  const c = cfg();
  if (Date.now() - whereCache.at > 60_000) { // the page asks every 5 s: look up the repository once a minute
    let priv = {};
    try { priv = require('./auth').loadPrivateSettings(); } catch { /* none */ }
    whereCache = { at: Date.now(), priv, where: findRepo(priv, __dirname) };
  }
  const { priv, where } = whereCache;
  const ls = state.lastSuccess;
  return {
    enabled: c.enabled, running: !!job, runningSince: job ? net.stamp(job.startedAt) : null,
    repo: where.repo || null, repoUrl: where.repo ? `https://github.com/${where.repo}` : null, repoProblem: where.error || null,
    signIn: priv.BACKUP_GITHUB_TOKEN ? 'token from private.env' : 'this computer\'s GitHub sign-in',
    lastSuccessAt: ls ? net.stamp(Date.parse(ls.at)) : null, lastSuccess: ls,
    lastAttempt: state.lastAttempt ? { ...state.lastAttempt, at: net.stamp(Date.parse(state.lastAttempt.at)) } : null,
    pending: !!state.pendingSince, nextTryAt: state.nextTryAt ? net.stamp(Date.parse(state.nextTryAt)) : null,
    failures: state.failures || 0,
  };
}

const runNow = () => run('button');

// ---------------- self-repair (called by the watchdog in system.js) ----------------
function health() {
  return { running: !!job, runningSince: job ? job.startedAt : null, maxRunMs: cfg().maxRunMinutes * 60_000, lastTickAt, timerStarted: !!interval };
}
// A run that is stuck past its time limit is stopped (it is tried again later); a stopped timer is restarted.
function repair(what) {
  if (what === 'job' && job) {
    const j = job;
    try { j.child.kill('SIGKILL'); } catch { /* gone */ }
    // If the program doesn't even report that it stopped, forget it so a new run can start.
    setTimeout(() => { if (job === j) { clearTimeout(j.timer); job = null; net.log('Backup: forgot a run that would not stop.'); } }, 30_000).unref();
  }
  if (what === 'timer') {
    if (interval) clearInterval(interval);
    interval = setInterval(tick, 60_000);
    interval.unref();
    tick();
  }
}

module.exports = { start, summary, runNow, health, repair, afterLab };
