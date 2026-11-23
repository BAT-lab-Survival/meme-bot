// The Lab's TIMER, inside the bot. Once a week (settings.js -> lab: Sunday 02:00, server time)
// it starts lab-run.js as a SEPARATE low-priority program, so the heavy work never slows down
// trading. The owner can also press "Run the Lab now" on the Paper Trading page.
// If the bot was not running at the planned time (power cut, restart), the run happens a few
// minutes after the bot starts again. Only one run at a time; a run that takes too long is stopped.
// Remembered in data/lab-state.json; reports are in data/reports.

const fs = require('fs');
const path = require('path');
const { fork } = require('child_process');
const net = require('./net');
const checks = require('./checks');
const { normLab } = require('./lab-run');

const DATA_DIR = process.env.BOT_DATA_DIR || path.join(__dirname, 'data');
const STATE_FILE = path.join(DATA_DIR, 'lab-state.json');
const REPORT_DIR = path.join(DATA_DIR, 'reports');
const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const FIRST_CHECK_DELAY_MS = 3 * 60_000; // after the bot starts, let trading settle first

let state = { lastSlot: null, lastRun: null };
let job = null; // { child, startedAt, trigger, timer }

function cfg() { try { return normLab(checks.getSettings().lab); } catch { return normLab({}); } }

// The most recent planned time (e.g. last Sunday 02:00, local server time) at or before `now`.
function lastSlot(now, c) {
  const day = Math.max(0, DAYS.indexOf(String(c.runDay).toLowerCase()));
  const [h, m] = c.runTime.split(':').map(Number);
  const d = new Date(now);
  d.setHours(h, m, 0, 0);
  while (d.getDay() !== day || d.getTime() > now) d.setDate(d.getDate() - 1);
  return d.getTime();
}
const nextSlot = (now, c) => { const d = new Date(lastSlot(now, c)); d.setDate(d.getDate() + 7); return d.getTime(); };

function saveState() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    require('./safe-file').writeJsonAtomic(STATE_FILE, state); // crash-proof, with yesterday's spare copy
  } catch (e) { net.log('Lab: could not save data/lab-state.json:', e.message); }
}

function run(trigger) {
  if (job) return { ok: false, error: `The Lab is already running (started ${net.stamp(job.startedAt)}).` };
  const c = cfg();
  const startedAt = Date.now();
  let child;
  try {
    child = fork(path.join(__dirname, 'lab-run.js'), [trigger], {
      execArgv: ['--max-old-space-size=512'], // a small server has little memory
      env: { ...process.env, BOT_DATA_DIR: DATA_DIR },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
  } catch (e) {
    return { ok: false, error: `Could not start the Lab: ${e.message}` };
  }
  job = { child, startedAt, trigger, result: null, stderr: '' };
  net.log(`Lab: started (${trigger === 'button' ? 'button' : 'weekly run'}).`);
  child.stderr.on('data', (d) => { if (job && job.child === child) job.stderr = (job.stderr + d).slice(-2000); });
  child.on('message', (m) => { if (job && job.child === child) job.result = m; });
  job.timer = setTimeout(() => {
    net.log(`Lab: stopped because it took longer than ${c.maxRunMinutes} minutes.`);
    try { child.kill(); } catch { /* already gone */ }
  }, c.maxRunMinutes * 60_000);
  child.on('exit', (code) => {
    if (!job || job.child !== child) return;
    clearTimeout(job.timer);
    const m = job.result;
    const ok = !!(m && m.ok);
    state.lastRun = {
      trigger, startedAt: new Date(startedAt).toISOString(), finishedAt: new Date().toISOString(), ok,
      report: ok ? m.result.name : null, result: ok ? m.result : null,
      error: ok ? null : (m && m.error) || `it stopped unexpectedly (exit code ${code})${job.stderr ? ': ' + job.stderr.split('\n').filter(Boolean).slice(-1)[0] : ''}`,
    };
    job = null;
    saveState();
    net.log(ok ? `Lab: finished, report ${state.lastRun.report}.` : `Lab: problem: ${state.lastRun.error}. It will try again at the next weekly run.`);
    // Weekly backup right after the weekly Lab run (also if the Lab had a problem: trades are still worth saving).
    if (trigger === 'schedule') { try { require('./backup').afterLab(); } catch (e) { net.log('Backup: could not plan the weekly backup:', e.message); } }
  });
  return { ok: true };
}

let lastTickAt = null;
let interval = null;
function tick() {
  lastTickAt = Date.now();
  const c = cfg();
  if (!c.enabled || job) return;
  const slot = lastSlot(Date.now(), c);
  if (state.lastSlot == null || slot > state.lastSlot) {
    state.lastSlot = slot;
    saveState();
    run('schedule');
  }
}

function start() {
  const saved = require('./safe-file').readJsonSafe(STATE_FILE).data; // damaged: yesterday's spare copy
  try { if (!saved) throw new Error('none'); state = { ...state, ...saved }; } catch {
    // First time: don't run right away; the first run is at the next planned time.
    state.lastSlot = lastSlot(Date.now(), cfg());
    saveState();
  }
  setTimeout(() => { tick(); interval = setInterval(tick, 60_000); interval.unref(); }, FIRST_CHECK_DELAY_MS).unref();
  process.on('exit', () => { if (job) try { job.child.kill(); } catch { /* gone */ } });
}

function reportList() {
  try {
    return fs.readdirSync(REPORT_DIR).filter((f) => /^lab-report-[\d-]+\.txt$/.test(f)).sort().reverse();
  } catch { return []; }
}
function reportText(name) {
  if (!/^lab-report-[\d-]+\.txt$/.test(String(name))) return null;
  try { return fs.readFileSync(path.join(REPORT_DIR, name), 'utf8'); } catch { return null; }
}

function summary() {
  const c = cfg();
  const list = reportList();
  return {
    enabled: c.enabled, running: !!job, runningSince: job ? net.stamp(job.startedAt) : null,
    schedule: `every ${c.runDay} at ${c.runTime} (server time)`, nextRun: c.enabled ? net.stamp(nextSlot(Date.now(), c)) : null,
    lastRun: state.lastRun, reports: list.slice(0, 60), reportCount: list.length,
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
    setTimeout(() => { if (job === j) { clearTimeout(j.timer); job = null; net.log('Lab: forgot a run that would not stop.'); } }, 30_000).unref();
  }
  if (what === 'timer') {
    if (interval) clearInterval(interval);
    interval = setInterval(tick, 60_000);
    interval.unref();
    tick();
  }
}

module.exports = { start, summary, runNow, health, repair, reportText, lastSlot, nextSlot };
