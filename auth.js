// Private settings (password, address, port) and the password login for both pages.
//
// The password is NEVER written in the code. It comes from, in this order:
//   1. the environment variable BOT_PASSWORD, or
//   2. the file "private.env" next to this file (git ignores it, so it is never committed).
// private.env looks like this (one setting per line):
//   BOT_PASSWORD=your-password-here
//   HOST=127.0.0.1
//   PORT=3000

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PRIVATE_FILE = path.join(__dirname, 'private.env');

// Read private.env (if it exists). Environment variables win over the file.
function loadPrivateSettings() {
  const out = {};
  try {
    for (const line of fs.readFileSync(PRIVATE_FILE, 'utf8').split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith('#')) continue;
      const i = t.indexOf('=');
      if (i < 1) continue;
      out[t.slice(0, i).trim()] = t.slice(i + 1).trim().replace(/^(['"])(.*)\1$/, '$2');
    }
  } catch { /* no file: that's fine */ }
  for (const k of ['BOT_PASSWORD', 'HOST', 'PORT', 'BACKUP_GITHUB_TOKEN', 'GITHUB_BACKUP_TOKEN', 'BACKUP_REPO']) if (process.env[k]) out[k] = process.env[k];
  // Both spellings of the backup token name work (the owner's file uses GITHUB_BACKUP_TOKEN).
  if (!out.BACKUP_GITHUB_TOKEN && out.GITHUB_BACKUP_TOKEN) out.BACKUP_GITHUB_TOKEN = out.GITHUB_BACKUP_TOKEN;
  return out;
}

const cfg = loadPrivateSettings();
const PASSWORD = cfg.BOT_PASSWORD || '';
const HOST = cfg.HOST || '127.0.0.1';
const PORT = Number(cfg.PORT) || 3000;
const IS_LOCAL_ONLY = HOST === '127.0.0.1' || HOST === 'localhost' || HOST === '::1';

const COOKIE = 'bot_login';
const LOGIN_DAYS = 30;

// The login cookie is "expiry.signature". The signature is made from the password, so
// nobody can fake it, it survives bot restarts, and changing the password logs everyone out.
function sign(exp) {
  return crypto.createHmac('sha256', PASSWORD).update('login:' + exp).digest('hex');
}
function sameText(a, b) {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}

function readCookie(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return '';
}

function isLoggedIn(req) {
  if (!PASSWORD) return true; // no password set (only allowed on this laptop, see server.js)
  const [exp, sig] = readCookie(req, COOKIE).split('.');
  if (!exp || !sig || !(Number(exp) > Date.now())) return false;
  return sameText(sig, sign(exp));
}

// Slow down password guessing: 5 wrong tries from one internet address = 15 minute wait.
const fails = new Map();
const MAX_FAILS = 5, LOCK_MS = 15 * 60 * 1000;
function clientIp(req) { return req.socket.remoteAddress || '?'; }
function isLockedOut(ip) {
  const f = fails.get(ip);
  if (!f) return false;
  if (Date.now() - f.first > LOCK_MS) { fails.delete(ip); return false; }
  return f.count >= MAX_FAILS;
}
function noteFail(ip) {
  const f = fails.get(ip);
  if (!f || Date.now() - f.first > LOCK_MS) fails.set(ip, { count: 1, first: Date.now() });
  else f.count++;
}

function loginPage(message) {
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Log in</title>
<style>
  body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center;
         background:#0f1117; color:#e5e7eb; font:16px system-ui, sans-serif; }
  form { background:#171a23; border:1px solid #2a2f3d; border-radius:10px; padding:28px; width:min(320px, calc(100vw - 32px)); box-sizing:border-box; }
  h1 { font-size:20px; margin:0 0 6px; } p { color:#9ca3af; font-size:14px; margin:0 0 16px; }
  input, button { width:100%; box-sizing:border-box; padding:10px; font-size:16px; border-radius:6px; }
  input { border:1px solid #2a2f3d; background:#0f1117; color:#e5e7eb; margin-bottom:12px; }
  button { border:0; background:#3b82f6; color:white; cursor:pointer; font-weight:600; }
  .err { color:#f87171; font-weight:600; }
</style></head><body>
<form method="POST" action="/login">
  <h1>Meme bot — private</h1>
  <p class="${message ? 'err' : ''}">${message ? esc(message) : 'Type your password to see the bot.'}</p>
  <input type="password" name="password" placeholder="Password" autofocus autocomplete="current-password">
  <button type="submit">Log in</button>
</form>
</body></html>`;
}

function sendLogin(res, code, message) {
  res.writeHead(code, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(loginPage(message));
}

function readForm(req) {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 10_000) req.destroy(); });
    req.on('end', () => resolve(new URLSearchParams(body)));
  });
}

// Handles /login and /logout. Returns true if it answered the request.
async function handleLoginRoutes(req, res, pathname) {
  if (pathname === '/logout') {
    res.writeHead(302, { 'set-cookie': `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict`, location: '/login' });
    res.end();
    return true;
  }
  if (pathname !== '/login') return false;
  if (!PASSWORD) { res.writeHead(302, { location: '/' }); res.end(); return true; }
  if (req.method !== 'POST') { sendLogin(res, 200, ''); return true; }

  const ip = clientIp(req);
  if (isLockedOut(ip)) { sendLogin(res, 429, 'Too many wrong tries. Wait 15 minutes, then try again.'); return true; }
  const form = await readForm(req);
  if (!sameText(form.get('password') || '', PASSWORD)) {
    noteFail(ip);
    await new Promise((r) => setTimeout(r, 1000)); // makes guessing slow
    sendLogin(res, 401, 'Wrong password. Try again.');
    return true;
  }
  fails.delete(ip);
  const exp = Date.now() + LOGIN_DAYS * 24 * 3600 * 1000;
  res.writeHead(302, {
    'set-cookie': `${COOKIE}=${exp}.${sign(exp)}; Path=/; Max-Age=${LOGIN_DAYS * 24 * 3600}; HttpOnly; SameSite=Strict`,
    location: '/',
  });
  res.end();
  return true;
}

module.exports = { HOST, PORT, PASSWORD, IS_LOCAL_ONLY, PRIVATE_FILE, isLoggedIn, handleLoginRoutes, loadPrivateSettings };
