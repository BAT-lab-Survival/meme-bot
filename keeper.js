// The KEEPER: keeps the bot running in the background.
//  - Starts server.js, and starts it again if it crashes (waits 5s at first, longer if it keeps crashing).
//  - Everything the bot prints goes to data/logs/bot-YYYY-MM-DD.log (kept 14 days),
//    because there is no window to show it in.
//  - If the bot is already running (for example you double-clicked start.bat), it waits and
//    tries again every minute, so there is never more than one copy.
// Windows starts this automatically when the computer starts (see autostart-on.bat).
// To stop it: double-click stop-bot.bat. To stop the automatic start: autostart-off.bat.

const { fork } = require('child_process');
const fs = require('fs');
const path = require('path');

const DATA_DIR = process.env.BOT_DATA_DIR || path.join(__dirname, 'data'); // tests use their own folder
const LOG_DIR = path.join(DATA_DIR, 'logs');
const KEEP_LOG_DAYS = 14;
fs.mkdirSync(LOG_DIR, { recursive: true });

const day = () => new Date().toLocaleDateString('en-CA');
const stamp = () => new Date().toLocaleString('sv-SE'); // 2026-11-22 14:05:09
function write(text) {
  try { fs.appendFileSync(path.join(LOG_DIR, `bot-${day()}.log`), text); } catch { /* disk full or locked: nothing we can do */ }
}
const note = (msg) => write(`  [${stamp()}] KEEPER: ${msg}\n`);

function cleanOldLogs() {
  try {
    const cutoff = Date.now() - KEEP_LOG_DAYS * 24 * 3600_000;
    for (const f of fs.readdirSync(LOG_DIR)) {
      const full = path.join(LOG_DIR, f);
      if (f.startsWith('bot-') && fs.statSync(full).mtimeMs < cutoff) fs.unlinkSync(full);
    }
  } catch { /* not important */ }
}

fs.writeFileSync(path.join(DATA_DIR, 'keeper.pid'), String(process.pid));
let wait = 5000;
let child = null;
let stopping = false;

function startBot() {
  cleanOldLogs();
  const startedAt = Date.now();
  note('starting the bot');
  child = fork(path.join(__dirname, 'server.js'), [], { cwd: __dirname, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  child.stdout.on('data', (d) => write(d.toString()));
  child.stderr.on('data', (d) => write(d.toString()));
  child.on('exit', (code, signal) => {
    child = null;
    if (stopping) return;
    let next;
    if (code === 3) {
      next = 60_000;
      note('another copy of the bot is already running; checking again in 1 minute');
    } else {
      // Ran fine for 10+ minutes = a one-off crash: restart quickly. Crashing again and again: wait longer each time.
      if (Date.now() - startedAt > 10 * 60_000) wait = 5000;
      next = wait;
      wait = Math.min(wait * 2, 5 * 60_000);
      note(`the bot stopped (${signal ? 'signal ' + signal : 'exit code ' + code}); restarting in ${Math.round(next / 1000)} seconds`);
    }
    setTimeout(startBot, next);
  });
}

function stop(why) {
  if (stopping) return;
  stopping = true;
  note(`stopping (${why})`);
  if (child) { try { child.disconnect(); } catch { /* already gone */ } }
  setTimeout(() => process.exit(0), 3000);
}
process.on('SIGINT', () => stop('Ctrl + C'));
process.on('SIGTERM', () => stop('asked to stop'));

startBot();
