// A tiny private web server for the meme coin dashboard and the paper-trading engine.
// By default it only listens on 127.0.0.1, so only this laptop can open it.
// Address, port and password come from private.env or environment variables (see auth.js).
// Data comes from free public services (no keys, no payment). No wallet, no real money.

const http = require('http');
const fs = require('fs');
const path = require('path');
const checks = require('./checks');
const feed = require('./feed');
const paper = require('./paper');
const recorder = require('./recorder');
const lab = require('./lab');
const backup = require('./backup');
const system = require('./system');
const net = require('./net');
const auth = require('./auth');

const { PORT, HOST } = auth;

// Safety: never put the bot on the internet without a password.
if (!auth.IS_LOCAL_ONLY && !auth.PASSWORD) {
  console.log('');
  console.log(`  NOT STARTING: HOST is set to ${HOST} (open to other computers) but no password is set.`);
  console.log('  Put a line like  BOT_PASSWORD=your-password  in the file private.env, then start again.');
  console.log('');
  process.exit(1);
}

function sendJson(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(obj));
}

function sendPage(res, file) {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  fs.createReadStream(path.join(__dirname, 'public', file)).pipe(res);
}

function readBody(req) {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 10_000) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(body || '{}')); } catch { resolve({}); } });
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');

  // Login: every page and data address needs the password, except the login page itself.
  if (await auth.handleLoginRoutes(req, res, url.pathname)) return;
  if (!auth.isLoggedIn(req)) {
    if (url.pathname.startsWith('/api/')) { sendJson(res, 401, { error: 'Please log in' }); return; }
    res.writeHead(302, { location: '/login' });
    res.end();
    return;
  }

  if (url.pathname === '/api/pools') {
    try {
      const data = await feed.getPools(url.searchParams.get('view'));
      checks.track(data.rows);
      const hidden = [];
      const rows = [];
      for (const r of data.rows) {
        const why = checks.nonMemeReason(r);
        if (why) hidden.push({ symbol: r.symbol, why });
        else rows.push({ ...r, safety: checks.judge(r) });
      }
      sendJson(res, 200, { ...data, rows, hidden, settings: checks.getSettings() });
    } catch (err) {
      sendJson(res, 502, { error: err.message, at: net.stamp() });
    }
    return;
  }

  // Data health: is each data source working right now?
  if (url.pathname === '/api/health') {
    sendJson(res, 200, { now: net.stamp(), sources: net.report(), connection: net.connection() });
    return;
  }

  if (url.pathname === '/api/paper') {
    sendJson(res, 200, { ...paper.summary(), recorder: recorder.summary(), lab: lab.summary(), backup: backup.summary(), system: system.summary() });
    return;
  }

  // Lab: one weekly report (plain text), and the owner's 'Run the Lab now' button.
  if (url.pathname === '/api/lab/report') {
    const text = lab.reportText(url.searchParams.get('name'));
    if (text == null) { sendJson(res, 404, { error: 'No such report' }); return; }
    sendJson(res, 200, { name: url.searchParams.get('name'), text });
    return;
  }
  if (req.method === 'POST' && url.pathname === '/api/lab/run') {
    if (req.headers['x-owner'] !== 'yes') { sendJson(res, 403, { error: 'Not allowed' }); return; }
    sendJson(res, 200, lab.runNow());
    return;
  }

  // Backup: the owner's 'Back up now' button.
  if (req.method === 'POST' && url.pathname === '/api/backup/run') {
    if (req.headers['x-owner'] !== 'yes') { sendJson(res, 403, { error: 'Not allowed' }); return; }
    sendJson(res, 200, backup.runNow());
    return;
  }

  // Recorder: export all its data to one file (runs as a separate low-priority program).
  if (req.method === 'POST' && url.pathname === '/api/recorder/export') {
    if (req.headers['x-owner'] !== 'yes') { sendJson(res, 403, { error: 'Not allowed' }); return; }
    sendJson(res, 200, recorder.startExport());
    return;
  }

  // Owner buttons. They must come from our own page: other websites can't send the
  // "x-owner" header to this laptop without the browser blocking them.
  if (req.method === 'POST' && url.pathname.startsWith('/api/paper/')) {
    if (req.headers['x-owner'] !== 'yes') { sendJson(res, 403, { error: 'Not allowed' }); return; }
    const body = await readBody(req);
    if (url.pathname === '/api/paper/emergency') {
      paper.setEmergencyStop(!!body.on);
      sendJson(res, 200, { ok: true });
    } else if (url.pathname === '/api/paper/restart') {
      sendJson(res, 200, { ok: paper.restartVersion(String(body.version || '')) });
    } else {
      sendJson(res, 404, { error: 'Not found' });
    }
    return;
  }

  if (url.pathname === '/' || url.pathname === '/index.html') return sendPage(res, 'index.html');
  if (url.pathname === '/paper' || url.pathname === '/paper.html') return sendPage(res, 'paper.html');
  res.writeHead(404);
  res.end('Not found');
});

// Only one copy of the bot may run (two would trade the same pretend wallets). The web address
// works like a lock: if it is already taken, another copy is running, so this one stops BEFORE
// starting any trading. Exit code 3 tells keeper.js "already running, try again later".
server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.log('');
    console.log(`  The bot is ALREADY RUNNING (maybe started automatically when Windows started).`);
    console.log(`  Nothing to do: just open http://localhost:${PORT} in your browser.`);
    console.log('');
    process.exit(3);
  }
  throw err;
});

// Started by keeper.js (automatic start / restart after a crash): stop when the keeper stops.
if (process.send) process.on('disconnect', () => { stopNicely('the keeper stopped'); });

// Never let one unexpected error stop the bot for good: note it, save, and restart cleanly.
process.on('uncaughtException', (err) => {
  try { system.event('crash', `Unexpected error: ${err && err.stack ? err.stack.split('\n').slice(0, 3).join(' | ') : err}`); } catch { /* keep going */ }
  console.error('Unexpected error:', err);
  stopNicely('an unexpected error (restarting cleanly)', 4);
});
process.on('unhandledRejection', (err) => {
  try { system.event('other', `An unexpected error was caught and ignored: ${String(err && err.message || err).slice(0, 200)}`); } catch { /* keep going */ }
});

let stopping = false;
function stopNicely(why, code = 0) {
  if (stopping) return;
  stopping = true;
  net.log(`Stopping (${why}). Saving everything first.`);
  if (code !== 4) try { system.recordExit(`stopped on purpose: ${why}`, true); } catch { /* best effort */ }
  else try { system.recordExit(why, true); } catch { /* best effort */ }
  try { net.flush(); } catch { /* best effort */ }
  try { paper.saveNow(); } catch { /* best effort */ }
  try { recorder.stop(); } catch { /* best effort */ }
  process.exit(code); // 4 = "restart me" (the keeper / systemd starts it again within seconds)
}
process.on('SIGINT', () => stopNicely('Ctrl + C'));
process.on('SIGTERM', () => stopNicely('asked to stop'));

server.listen(PORT, HOST, () => {
  // Remember our process number, so stop-bot.bat can stop exactly this bot.
  const dataDir = process.env.BOT_DATA_DIR || path.join(__dirname, 'data');
  try { fs.mkdirSync(dataDir, { recursive: true }); fs.writeFileSync(path.join(dataDir, 'bot.pid'), String(process.pid)); } catch { /* not important */ }
  net.init();
  checks.start();
  paper.start();
  recorder.start(); // data collection for the learning bot (never trades)
  lab.start();      // weekly learning run (separate low-priority program; pretend money only)
  backup.start();   // weekly backup to the private GitHub repository meme-bot-backups
  // Self-repair: watchdog, disk guard, daily restart, restart diary (system.js).
  system.start({ paper, recorder, lab, backup, checks }, { exit: (code, reason) => stopNicely(reason || 'planned restart', code) });
  console.log('');
  console.log('  Meme coin dashboard is running (paper trading: pretend money only).');
  console.log(`  Token list:      http://localhost:${PORT}`);
  console.log(`  Paper trading:   http://localhost:${PORT}/paper`);
  console.log(auth.IS_LOCAL_ONLY
    ? '  Only this computer can open it.'
    : `  Open to other computers on port ${PORT} (listening on ${HOST}).`);
  console.log(auth.PASSWORD
    ? '  Password login is ON (password comes from private.env or BOT_PASSWORD).'
    : '  Password login is OFF (no password set). Fine on this laptop only.');
  if (process.send) {
    console.log('  Running in the background (automatic start). To stop it: double-click stop-bot.bat.');
  } else {
    console.log('  Keep this window open; the pretend trading runs while it is open.');
    console.log('  To stop it, click this window and press Ctrl + C.');
  }
  console.log('');
});
