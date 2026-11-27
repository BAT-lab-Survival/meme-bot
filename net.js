// Shared internet helper used by every data source.
//  - Retries with waiting between attempts, so a short internet drop doesn't flood errors.
//  - Keeps a "data health" record per source (shown on both website pages).
//  - Puts the date and time on every message it prints. A problem is printed only once it has
//    lasted a minute (short hiccups show on the website's Data health line instead), then at
//    most every 5 minutes while it lasts, plus one "working again" line when it ends.
//
// Poor / on-off internet (phone hotspot):
//  - OFFLINE MODE: if most tries fail for 1 minute, the internet is treated as down. Then no
//    data source is asked anything; instead ONE tiny test request is sent every 30 seconds.
//    The moment it gets an answer, everything resumes.
//  - PRIORITY: when the connection is slow or shaky, only a couple of requests run at once and
//    they go in this order: prices of open trades first, then the token list, then scam checks.
//  - SLOW ANSWERS: the time we wait for an answer grows automatically when answers are slow.
//  - DATA USED: the real bytes sent and received are measured (per hour, per day, per source).
//  - Every offline period (and every time the bot itself was not running) is recorded in
//    data/offline-periods.json and shown on the Paper Trading page.

const fs = require('fs');
const path = require('path');
const dc = require('diagnostics_channel');

const SOURCES = {
  gecko: 'GeckoTerminal (token list)',
  solana: 'Solana network (creator powers)',
  rugcheck: 'RugCheck (holders & locks)',
  jupiter: 'Jupiter (prices & sell tests)',
  jupiterTokens: 'Jupiter (token labels)',
  recorder: 'Jupiter (Recorder prices)',
  dexscreener: 'DexScreener (backup prices)',
};
const HOST_SOURCE = {
  'api.geckoterminal.com': 'gecko',
  'api.mainnet-beta.solana.com': 'solana',
  'solana-rpc.publicnode.com': 'solana',
  'api.rugcheck.xyz': 'rugcheck',
  'lite-api.jup.ag': 'jupiter',
  'api.dexscreener.com': 'dexscreener',
};
const RETRY_WAITS_MS = process.env.BOT_FAST_RETRY ? [5, 5, 5] : [2000, 5000, 10000]; // wait 2s, then 5s, then 10s before giving up (tests: almost no wait)
const DOWN_AFTER_MS = 3 * 60_000; // failing with no success for 3 minutes = DOWN
const REPEAT_LOG_MS = 5 * 60_000;
const QUIET_MS = 60_000; // don't print problems shorter than this

// Offline mode (numbers asked for by the owner).
const WINDOW_MS = 60_000;          // look at the tries of the last minute
const OFFLINE_AFTER_MS = 60_000;   // mostly failing for this long = internet is down
const OFFLINE_FAIL_SHARE = 0.8;    // "mostly" = at least 80% of tries failed
const PROBE_EVERY_MS = 30_000;     // while down: one small test request every 30 seconds
const SHAKY_FAIL_SHARE = 0.2;      // 20%+ of tries failing = shaky connection
const SLOW_ANSWER_MS = 3000;       // answers taking 3s+ on average = slow connection

// Each new secure connection costs about this much for its "handshake" (certificates),
// which Node doesn't count in the socket numbers; TCP/IP packet headers add about 5% more.
const HANDSHAKE_BYTES = 5000;
const PACKET_OVERHEAD = 1.05;

const DATA_DIR = process.env.BOT_DATA_DIR || path.join(__dirname, 'data'); // tests use their own folder
const PERIODS_FILE = path.join(DATA_DIR, 'offline-periods.json');
const USAGE_FILE = path.join(DATA_DIR, 'data-usage.json');
const ALIVE_FILE = path.join(DATA_DIR, 'last-alive.json');
const BOT_OFF_MIN_MS = 2 * 60_000; // a gap this long between "still alive" notes = the bot was not running

const health = {}; // source -> { okAt, failAt, error, failsInRow, loggedAt }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// "2026-11-20 14:05:09" in the laptop's local time.
function stamp(t = Date.now()) {
  const d = new Date(t);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function log(...args) {
  console.log(`  [${stamp()}]`, ...args);
}

// "1 h 05 min", "3 min 20 s", "45 s"
function duration(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ${String(s % 60).padStart(2, '0')} s`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} h ${String(m % 60).padStart(2, '0')} min`;
  return `${Math.floor(h / 24)} days ${h % 24} h`;
}

// ---------------- settings (given by checks.js, which reads settings.js) ----------------
let settingsGetter = () => ({});
function setSettingsGetter(fn) { settingsGetter = fn; }
function cfg() {
  let n = {};
  try { n = (settingsGetter() || {}).network || {}; } catch { /* keep defaults */ }
  const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
  const timeoutMs = Math.min(120, Math.max(10, num(n.timeoutSeconds, 30))) * 1000;
  const maxTimeoutMs = Math.max(timeoutMs, Math.min(300, num(n.maxTimeoutSeconds, 90)) * 1000);
  // TOTAL time (all tries together) a request may take when trading waits for it
  // (priority 0 = open-trade prices and the SOL price; priority 1 = token list and buy quotes).
  // Without this, one request on a shaky hotspot could take over 5 minutes (4 tries of up to
  // 90 s) and freeze trading, as happened on 23 Nov 2026.
  const tradingBudgetMs = Math.min(60, Math.max(3, num(n.tradingRequestMaxSeconds, 40))) * 1000;
  const buyBudgetMs = Math.min(180, Math.max(5, num(n.buyRequestMaxSeconds, 60))) * 1000;
  return { lowDataMode: !!n.lowDataMode, lowData: n.lowData || {}, timeoutMs, maxTimeoutMs, tradingBudgetMs, buyBudgetMs };
}
const lowDataMode = () => cfg().lowDataMode;

// ---------------- connection quality ----------------
const tries = []; // { t, ok, ms, host } — ok = some server answered (even "busy"), i.e. the internet worked
let answerMs = null; // average answer time over all services (smoothed)
// Per service (web address): its own average answer time, and a "boost" that grows after
// "no answer in time" and shrinks after answers. So one slow service doesn't slow all the others.
const hostSpeed = {}; // host -> { answerMs, boost }
const speedOf = (host) => hostSpeed[host] || (hostSpeed[host] = { answerMs: null, boost: 1 });
let offline = null; // null, or { since, detectedAt }
let backOnlineAt = null;
let lastPeriod = null; // the last finished offline period
const listeners = []; // functions called with ('offline'|'online', info)

function onConnectionChange(fn) { listeners.push(fn); }
function emit(kind, info) {
  for (const fn of listeners) { try { fn(kind, info); } catch (e) { log('Problem handling a connection change:', e.message); } }
}

function recent(now = Date.now()) {
  while (tries.length && now - tries[0].t > WINDOW_MS) tries.shift();
  const fails = tries.filter((x) => !x.ok);
  const byHost = {};
  for (const x of tries) {
    const h = byHost[x.host] || (byHost[x.host] = { n: 0, fails: 0 });
    h.n++;
    if (!x.ok) h.fails++;
  }
  const hosts = Object.values(byHost);
  return {
    count: tries.length, fails: fails.length, share: tries.length ? fails.length / tries.length : 0, firstFail: fails.length ? fails[0].t : null,
    // A service that mostly works means the internet itself works (only some services have trouble).
    someServiceWorks: hosts.some((h) => h.fails / h.n < 0.5),
    servicesFailing: hosts.filter((h) => h.fails > 0).length,
    servicesTried: hosts.length,
  };
}

function noteTry(ok, ms, host = 'unknown') {
  tries.push({ t: Date.now(), ok, ms, host });
  const sp = speedOf(host);
  if (ok && ms != null) {
    answerMs = answerMs == null ? ms : answerMs * 0.8 + ms * 0.2;
    sp.answerMs = sp.answerMs == null ? ms : sp.answerMs * 0.8 + ms * 0.2;
    sp.boost = Math.max(1, sp.boost * 0.9);
  }
  evaluate();
}

let badSince = null;
function evaluate() {
  if (offline) return;
  const now = Date.now();
  const r = recent(now);
  // Internet down = most tries fail AND no service mostly works. (If one service is broken
  // but others answer, that is that service's problem: shown on the Data health line instead.)
  if (r.count >= 3 && r.share >= OFFLINE_FAIL_SHARE && !r.someServiceWorks) {
    if (!badSince) badSince = r.firstFail;
  } else {
    badSince = null;
  }
  if (badSince && now - badSince >= OFFLINE_AFTER_MS) goOffline(badSince);
}
setInterval(evaluate, 5000).unref();

// GOOD / SLOW / SHAKY / OFFLINE
function quality() {
  if (offline) return 'OFFLINE';
  const r = recent();
  // Shaky = many tries fail, spread over several services (or the only one in use).
  if (r.count >= 3 && r.share >= SHAKY_FAIL_SHARE && (r.servicesFailing >= 2 || r.servicesTried === 1)) return 'SHAKY';
  if (answerMs != null && answerMs >= SLOW_ANSWER_MS) return 'SLOW';
  return 'GOOD';
}
const degraded = () => quality() !== 'GOOD';
const isOffline = () => !!offline;

// How long to wait for an answer from one service: at least the setting, more if that
// service's answers are slow lately, and more on each retry. Never more than maxTimeoutSeconds.
function timeoutFor(host, attempt) {
  const c = cfg();
  const sp = speedOf(host);
  const base = Math.max(c.timeoutMs, (sp.answerMs || 0) * 6);
  return Math.round(Math.min(c.maxTimeoutMs, base * sp.boost * (1 + 0.5 * attempt)));
}
// For the page: the longest wait currently allowed for any service.
const longestWaitMs = () => Math.max(cfg().timeoutMs, ...Object.keys(hostSpeed).map((h) => timeoutFor(h, 0)));

// ---------------- offline periods (saved to disk) ----------------
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function writeJson(file, obj) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    require('./safe-file').writeAtomic(file, JSON.stringify(obj), { spare: file === PERIODS_FILE }); // crash-proof
  } catch (e) {
    log(`Could not save ${path.basename(file)}: ${e.message}`);
  }
}

let periods = readJson(PERIODS_FILE, []);
if (!Array.isArray(periods)) periods = [];
function savePeriods() {
  if (periods.length > 1000) periods = periods.slice(-1000);
  writeJson(PERIODS_FILE, periods);
}

// Startup: if the bot was not running for a while (power cut, crash, laptop off), record that,
// and close an offline period that was still open when it stopped.
let botOffInfo = null;
let previousAlive = null; // the last sign of life of the PREVIOUS run (read before it is overwritten)
function recordDowntime() {
  const alive = readJson(ALIVE_FILE, null);
  const lastAlive = alive && Number(alive.at);
  previousAlive = lastAlive || null;
  const now = Date.now();
  const open = periods.find((p) => !p.end);
  if (open) {
    open.end = lastAlive && lastAlive > open.start ? lastAlive : open.start;
    open.seconds = Math.round((open.end - open.start) / 1000);
    open.note = 'The bot stopped while the internet was down.';
  }
  if (lastAlive && now - lastAlive >= BOT_OFF_MIN_MS) {
    botOffInfo = { kind: 'bot-off', start: lastAlive, end: now, seconds: Math.round((now - lastAlive) / 1000),
      note: 'The bot was not running (power cut, crash, restart or computer off).' };
    periods.push(botOffInfo);
  }
  savePeriods();
}
function saveAlive() { writeJson(ALIVE_FILE, { at: Date.now() }); }
// (started by init(), see the end of this file)

function goOffline(since) {
  offline = { since, detectedAt: Date.now() };
  badSince = null;
  periods.push({ kind: 'internet', start: since, end: null, seconds: null });
  savePeriods();
  log(`INTERNET LOOKS DOWN since ${stamp(since)} (most tries failed for a minute). OFFLINE MODE: no buys, no data requests. Testing the connection with one small request every ${PROBE_EVERY_MS / 1000} seconds.`);
  emit('offline', { since });
  probeLoop();
}

function goOnline(how) {
  if (!offline) return;
  const now = Date.now();
  const p = [...periods].reverse().find((x) => x.kind === 'internet' && !x.end);
  const info = { start: offline.since, end: now, seconds: Math.round((now - offline.since) / 1000) };
  if (p) Object.assign(p, info);
  savePeriods();
  lastPeriod = info;
  offline = null;
  backOnlineAt = now;
  tries.length = 0; // start fresh, old failures must not switch offline mode straight back on
  for (const sp of Object.values(hostSpeed)) sp.boost = 1;
  log(`INTERNET IS BACK (${how}). It was down from ${stamp(info.start)} to ${stamp(now)} (${duration(now - info.start)}). Resuming all data sources; no buys until fresh prices are back.`);
  emit('online', info);
}

// One tiny request every 30 seconds while offline. Any answer from any server = internet works.
// It takes turns between services, so one service being down doesn't keep us "offline".
const PROBES = [
  () => fetch('https://api.mainnet-beta.solana.com', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"getHealth"}', signal: AbortSignal.timeout(15_000) }),
  () => fetch('https://lite-api.jup.ag/swap/v1/quote', { method: 'HEAD', signal: AbortSignal.timeout(15_000) }),
  () => fetch('https://solana-rpc.publicnode.com', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"getHealth"}', signal: AbortSignal.timeout(15_000) }),
  () => fetch('https://api.geckoterminal.com/api/v2/networks', { method: 'HEAD', signal: AbortSignal.timeout(15_000) }),
];
let probing = false;
let probeTurn = 0;
let lastProbe = null; // { at, ok, error }
async function probeLoop() {
  if (probing) return;
  probing = true;
  try {
    while (offline) {
      await sleep(PROBE_EVERY_MS);
      if (!offline) break;
      try {
        const res = await PROBES[probeTurn++ % PROBES.length]();
        await res.arrayBuffer().catch(() => {});
        lastProbe = { at: Date.now(), ok: true };
        goOnline('a test request got an answer');
      } catch (e) {
        lastProbe = { at: Date.now(), ok: false, error: plainError(e) };
      }
    }
  } finally {
    probing = false;
  }
}

// ---------------- priority line ----------------
// 0 = prices of open trades (they protect money), 1 = token list (and new buys), 2 = scam checks,
// 3 = the Recorder (data collection only: always last, never needed for trading).
const DEFAULT_PRIORITY = { jupiter: 2, gecko: 1, solana: 2, rugcheck: 2, jupiterTokens: 2, recorder: 3, dexscreener: 0 };
const line = { active: [0, 0, 0, 0], waiting: [], seq: 0 };
const activeTotal = () => line.active[0] + line.active[1] + line.active[2] + line.active[3];
// Good connection: up to 8 requests at once. Slow/shaky: 3 at once, and scam checks may use
// only one of them, so a price check for an open trade never waits behind a scam check.
function canStart(prio) {
  const bad = degraded();
  const max = bad ? 3 : 8;
  if (activeTotal() >= max) return false;
  if (prio === 2 && bad && line.active[2] >= 1) return false;
  // Recorder: only on a good connection, one request at a time, and only when the line is quiet.
  if (prio === 3 && (bad || line.active[3] >= 1 || activeTotal() >= 4)) return false;
  return true;
}
function pump() {
  line.waiting.sort((a, b) => a.prio - b.prio || a.seq - b.seq);
  for (let i = 0; i < line.waiting.length;) {
    const w = line.waiting[i];
    // Never let a lower-priority request jump ahead of a waiting higher-priority one.
    if (line.waiting.slice(0, i).some((x) => x.prio < w.prio)) break;
    if (!canStart(w.prio)) { i++; continue; }
    line.waiting.splice(i, 1);
    line.active[w.prio]++;
    w.resolve();
  }
}
function acquire(prio, maxWaitMs = null) {
  if (!line.waiting.length && canStart(prio)) { line.active[prio]++; return Promise.resolve(true); }
  return new Promise((resolve) => {
    const w = { prio, seq: line.seq++, resolve: () => { if (w.timer) clearTimeout(w.timer); resolve(true); } };
    if (maxWaitMs != null) {
      w.timer = setTimeout(() => {
        const i = line.waiting.indexOf(w);
        if (i >= 0) { line.waiting.splice(i, 1); resolve(false); } // gave up waiting: no slot was taken
      }, Math.max(0, maxWaitMs));
    }
    line.waiting.push(w);
    pump();
  });
}
function release(prio) {
  line.active[prio] = Math.max(0, line.active[prio] - 1);
  pump();
}
setInterval(pump, 2000).unref(); // the connection may have improved since

// Extra pause the background scam-check workers take between jobs on a bad connection.
function backgroundPauseMs() {
  const q = quality();
  return q === 'SHAKY' ? 4000 : q === 'SLOW' ? 2000 : 0;
}

// ---------------- data used (real bytes on the wire) ----------------
let usage = readJson(USAGE_FILE, null);
if (!usage || typeof usage !== 'object' || !usage.minutes || !usage.days) usage = { minutes: {}, days: {} };
const minuteKey = (t = Date.now()) => Math.floor(t / 60_000);
const dayKey = (t = Date.now()) => new Date(t).toLocaleDateString('en-CA');
function addBytes(source, bytes) {
  if (!(bytes > 0)) return;
  bytes *= PACKET_OVERHEAD;
  const m = minuteKey();
  usage.minutes[m] = (usage.minutes[m] || 0) + bytes;
  const d = usage.days[dayKey()] || (usage.days[dayKey()] = { total: 0, bySource: {} });
  d.total += bytes;
  d.bySource[source] = (d.bySource[source] || 0) + bytes;
}
const sockets = new Set(); // { socket, source, read, written }
function countSocket(s) {
  const r = s.socket.bytesRead || 0;
  const w = s.socket.bytesWritten || 0;
  addBytes(s.source, (r - s.read) + (w - s.written));
  s.read = r;
  s.written = w;
}
dc.subscribe('undici:client:connected', ({ socket, connectParams }) => {
  if (!socket) return;
  const host = (connectParams && connectParams.hostname) || '';
  const s = { socket, source: HOST_SOURCE[host] || 'other', read: 0, written: 0 };
  sockets.add(s);
  addBytes(s.source, HANDSHAKE_BYTES);
  socket.once('close', () => { countSocket(s); sockets.delete(s); });
});
function saveUsage() {
  for (const s of sockets) countSocket(s);
  const now = Date.now();
  const nowMin = minuteKey(now);
  // Mark this minute as "the bot was running" even if nothing was used, so averages are fair.
  if (usage.minutes[nowMin] == null) usage.minutes[nowMin] = 0;
  for (const k of Object.keys(usage.minutes)) if (nowMin - Number(k) > 25 * 60) delete usage.minutes[k];
  const days = Object.keys(usage.days).sort();
  while (days.length > 40) delete usage.days[days.shift()];
  writeJson(USAGE_FILE, usage);
}
// saveUsage runs every minute once init() is called.
setInterval(() => { for (const s of sockets) countSocket(s); }, 10_000).unref();

function dataUsage() {
  for (const s of sockets) countSocket(s);
  const nowMin = minuteKey();
  let lastHour = 0;
  let last24h = 0;
  let minutesRunning = 0;
  for (const [k, v] of Object.entries(usage.minutes)) {
    const age = nowMin - Number(k);
    if (age < 0 || age >= 24 * 60) continue;
    last24h += v;
    minutesRunning++;
    if (age < 60) lastHour += v;
  }
  const perHour = minutesRunning ? (last24h / minutesRunning) * 60 : 0;
  const today = usage.days[dayKey()] || { total: 0, bySource: {} };
  const days = Object.entries(usage.days).sort((a, b) => (a[0] < b[0] ? 1 : -1)).slice(0, 7)
    .map(([day, d]) => ({ day, bytes: d.total }));
  return {
    lastHourBytes: lastHour,
    todayBytes: today.total,
    todayBySource: Object.entries(today.bySource).map(([k, v]) => ({ name: SOURCES[k] || 'Other', bytes: v })).sort((a, b) => b.bytes - a.bytes),
    averagePerHourBytes: perHour,
    estimatePerDayBytes: perHour * 24,
    estimatePer30DaysBytes: perHour * 24 * 30,
    measuredHours: minutesRunning / 60,
    days,
  };
}

// ---------------- errors in plain words ----------------
// Turn Node's vague "fetch failed" into plain words.
function plainError(e, waitedMs) {
  if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) return `no answer within ${Math.round((waitedMs || cfg().timeoutMs) / 1000)} seconds`;
  const c = e && e.cause;
  const code = c && (c.code || (c.errors && c.errors[0] && c.errors[0].code));
  const words = {
    ENOTFOUND: 'could not find the server (is the internet connected?)',
    EAI_AGAIN: 'could not find the server (is the internet connected?)',
    ENETUNREACH: 'no internet connection',
    ECONNRESET: 'the connection was cut off',
    UND_ERR_SOCKET: 'the connection was cut off',
    ECONNREFUSED: 'the server refused the connection',
    ETIMEDOUT: 'could not connect in time',
    UND_ERR_CONNECT_TIMEOUT: 'could not connect in time',
  };
  if (words[code]) return `${words[code]} [${code}]`;
  return ((e && e.message) || 'unknown error') + (code ? ` [${code}]` : '');
}

function rec(source) {
  if (!health[source]) health[source] = { okAt: null, failAt: null, failSince: null, error: null, failsInRow: 0, loggedAt: 0 };
  return health[source];
}

function markOk(source) {
  const h = rec(source);
  if (h.loggedAt) log(`${SOURCES[source] || source} is working again.`);
  h.okAt = Date.now();
  h.failsInRow = 0;
  h.failSince = null;
  h.loggedAt = 0;
}

function markFail(source, error) {
  const h = rec(source);
  const now = Date.now();
  h.failAt = now;
  h.error = error;
  h.failsInRow++;
  if (!h.failSince) h.failSince = now;
  if (offline) return; // one "internet is down" message covers it
  if (now - h.failSince < QUIET_MS) return;
  if (!h.loggedAt || now - h.loggedAt > REPEAT_LOG_MS) {
    log(`${SOURCES[source] || source} problem since ${stamp(h.failSince)}: ${error}. (Each try is repeated with waits in between; it keeps retrying automatically.)`);
    h.loggedAt = now;
  }
}

const OFFLINE_ERROR = 'the internet is down (offline mode: testing the connection every 30 seconds)';

// Ask a data source, retrying when the connection fails, the server is busy (429)
// or has an internal error (5xx). `urls` may be a list: attempts take turns
// between them (used for a backup Solana network service).
// priority: 0 = open-trade prices, 1 = token list / buys, 2 = scam checks (default by source).
// Returns { status, body, text } for any real answer; throws after the last attempt fails.
// While offline it throws straight away without using the internet.
// Trading-critical requests (priority 0 and 1) also have a TOTAL time budget for all tries
// together (network.tradingRequestMaxSeconds / buyRequestMaxSeconds), so trading never waits
// minutes for one answer. `maxMs` overrides it.
function budgetFor(prio, maxMs) {
  if (maxMs != null) return maxMs;
  const c = cfg();
  return prio === 0 ? c.tradingBudgetMs : prio === 1 ? c.buyBudgetMs : null;
}
// fetch + reading the answer, with its own timer. The extra hard limit (Promise.race) frees the
// slot in the line even if fetch ever ignored its timer.
async function fetchText(url, options, timeoutMs) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(Object.assign(new Error('timeout'), { name: 'TimeoutError' })), timeoutMs);
  let hard;
  try {
    return await Promise.race([
      (async () => { const res = await fetch(url, { ...options, signal: ctl.signal }); return { res, text: await res.text() }; })(),
      new Promise((_, reject) => { hard = setTimeout(() => reject(Object.assign(new Error('timeout'), { name: 'TimeoutError' })), timeoutMs + 5000); }),
    ]);
  } finally { clearTimeout(timer); clearTimeout(hard); }
}

async function request(source, urls, options = {}, { limiter, waits = RETRY_WAITS_MS, priority, maxMs } = {}) {
  urls = [].concat(urls);
  const prio = priority ?? DEFAULT_PRIORITY[source] ?? 2;
  const budget = budgetFor(prio, maxMs);
  const deadline = budget != null ? Date.now() + budget : Infinity;
  const left = () => deadline - Date.now();
  let lastErr = 'unknown error';
  for (let attempt = 0; attempt <= waits.length; attempt++) {
    if (offline) { lastErr = OFFLINE_ERROR; break; }
    if (attempt > 0) {
      const pause = waits[attempt - 1] * (degraded() ? 2 : 1); // wait longer on a bad connection
      if (left() < pause + 1000) { lastErr += ` (gave up after ${Math.round(budget / 1000)} seconds in total, so trading doesn't wait)`; break; }
      await sleep(pause);
    }
    if (offline) { lastErr = OFFLINE_ERROR; break; }
    if (!(await acquire(prio, budget != null ? Math.max(0, left() - 1000) : null))) {
      lastErr = `too many requests waiting; gave up after ${Math.round(budget / 1000)} seconds so trading doesn't wait`;
      break;
    }
    let netOk = null;
    const started = Date.now();
    const url = urls[attempt % urls.length];
    let host = 'unknown';
    try { host = new URL(url).hostname; } catch { /* keep 'unknown' */ }
    const timeoutMs = Math.max(1000, Math.min(timeoutFor(host, attempt), left()));
    try {
      if (offline) { lastErr = OFFLINE_ERROR; break; }
      if (limiter) await limiter();
      const { res, text } = await fetchText(url, options, Math.max(1000, Math.min(timeoutMs, left())));
      netOk = true;
      noteTry(true, Date.now() - started, host);
      if (res.status === 429 || res.status >= 500) {
        if (res.status === 429 && limiter) limiter.backOff(15_000);
        lastErr = res.status === 429 ? 'too busy, asked us to slow down [429]' : `server error [${res.status}]`;
        continue;
      }
      let body = null;
      try { body = JSON.parse(text); } catch { /* not JSON */ }
      markOk(source);
      return { status: res.status, body, text };
    } catch (e) {
      if (netOk === null) {
        if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) { const sp = speedOf(host); sp.boost = Math.min(4, sp.boost * 1.5); }
        noteTry(false, null, host);
      }
      lastErr = plainError(e, timeoutMs);
    } finally {
      release(prio);
    }
  }
  markFail(source, lastErr);
  throw new Error(lastErr);
}

// For the website: one line per source.
// OK = last try worked · TROUBLE = failing now but worked in the last 3 min · DOWN = failing longer.
function report() {
  const now = Date.now();
  return Object.entries(SOURCES).map(([key, name]) => {
    const h = health[key] || {};
    let state = 'WAITING';
    if (offline) state = 'OFFLINE';
    else if (h.okAt && (!h.failAt || h.okAt >= h.failAt)) state = 'OK';
    else if (h.failAt) state = h.okAt && now - h.okAt < DOWN_AFTER_MS ? 'TROUBLE' : 'DOWN';
    return {
      key, name, state,
      lastOk: h.okAt ? stamp(h.okAt) : null,
      lastFail: h.failAt ? stamp(h.failAt) : null,
      error: h.error || null,
    };
  });
}

// For the website: the overall internet connection.
function connection() {
  const r = recent();
  return {
    quality: quality(),
    offline: !!offline,
    offlineSince: offline ? stamp(offline.since) : null,
    offlineForText: offline ? duration(Date.now() - offline.since) : null,
    lastProbe: lastProbe ? { at: stamp(lastProbe.at), ok: lastProbe.ok, error: lastProbe.error || null } : null,
    backOnlineAt: backOnlineAt ? stamp(backOnlineAt) : null,
    lastPeriod: lastPeriod ? { start: stamp(lastPeriod.start), end: stamp(lastPeriod.end), length: duration(lastPeriod.end - lastPeriod.start) } : null,
    failedLastMinute: r.fails,
    triesLastMinute: r.count,
    averageAnswerSeconds: answerMs == null ? null : Math.round(answerMs / 100) / 10,
    waitLimitSeconds: Math.round(longestWaitMs() / 1000),
    lowDataMode: lowDataMode(),
    queued: line.waiting.length,
  };
}

// For the Paper Trading page: every offline period, newest first.
function offlinePeriods() {
  const now = Date.now();
  return [...periods].reverse().slice(0, 200).map((p) => ({
    kind: p.kind,
    start: stamp(p.start),
    end: p.end ? stamp(p.end) : null,
    length: duration((p.end || now) - p.start),
    ongoing: !p.end,
    note: p.note || null,
  }));
}

// Save everything (called when the bot is being stopped).
let started = false;
function flush() { if (!started) return; saveUsage(); saveAlive(); savePeriods(); }

// Called once, only after this copy knows it is the only one running (server.js).
function init() {
  if (started) return;
  started = true;
  recordDowntime();
  saveAlive();
  setInterval(saveAlive, 30_000).unref();
  setInterval(saveUsage, 60_000).unref();
}

module.exports = {
  init, request, report, connection, offlinePeriods, dataUsage, log, stamp, duration, plainError, sleep,
  setSettingsGetter, onConnectionChange, isOffline, lowDataMode, cfg, quality, backgroundPauseMs, flush,
  getBotOffInfo: () => botOffInfo,
  previousAlive: () => previousAlive,
  // for tests only
  _test: { goOffline, goOnline, noteTry, evaluate },
};
