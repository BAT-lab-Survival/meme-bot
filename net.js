// Shared internet helper used by every data source.
//  - Retries with waiting between attempts, so a short internet drop doesn't flood errors.
//  - Keeps a "data health" record per source (shown on both website pages).
//  - Puts the date and time on every message it prints. A problem is printed only once it has
//    lasted a minute (short hiccups show on the website's Data health line instead), then at
//    most every 5 minutes while it lasts, plus one "working again" line when it ends.

const SOURCES = {
  gecko: 'GeckoTerminal (token list)',
  solana: 'Solana network (creator powers)',
  rugcheck: 'RugCheck (holders & locks)',
  jupiter: 'Jupiter (prices & sell tests)',
  jupiterTokens: 'Jupiter (token labels)',
};
const RETRY_WAITS_MS = [2000, 5000, 10000]; // wait 2s, then 5s, then 10s before giving up
const TIMEOUT_MS = 20_000;
const DOWN_AFTER_MS = 3 * 60_000; // failing with no success for 3 minutes = DOWN
const REPEAT_LOG_MS = 5 * 60_000;
const QUIET_MS = 60_000; // don't print problems shorter than this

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

// Turn Node's vague "fetch failed" into plain words.
function plainError(e) {
  if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) return `no answer within ${TIMEOUT_MS / 1000} seconds`;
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
  if (now - h.failSince < QUIET_MS) return;
  if (!h.loggedAt || now - h.loggedAt > REPEAT_LOG_MS) {
    log(`${SOURCES[source] || source} problem since ${stamp(h.failSince)}: ${error}. (Each try is repeated with waits in between; it keeps retrying automatically.)`);
    h.loggedAt = now;
  }
}

// Ask a data source, retrying when the connection fails, the server is busy (429)
// or has an internal error (5xx). `urls` may be a list: attempts take turns
// between them (used for a backup Solana network service).
// Returns { status, body, text } for any real answer; throws after the last attempt fails.
async function request(source, urls, options = {}, { limiter, waits = RETRY_WAITS_MS } = {}) {
  urls = [].concat(urls);
  let lastErr = 'unknown error';
  for (let attempt = 0; attempt <= waits.length; attempt++) {
    if (attempt > 0) await sleep(waits[attempt - 1]);
    if (limiter) await limiter();
    try {
      const res = await fetch(urls[attempt % urls.length], { ...options, signal: AbortSignal.timeout(TIMEOUT_MS) });
      const text = await res.text();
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
      lastErr = plainError(e);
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
    if (h.okAt && (!h.failAt || h.okAt >= h.failAt)) state = 'OK';
    else if (h.failAt) state = h.okAt && now - h.okAt < DOWN_AFTER_MS ? 'TROUBLE' : 'DOWN';
    return {
      key, name, state,
      lastOk: h.okAt ? stamp(h.okAt) : null,
      lastFail: h.failAt ? stamp(h.failAt) : null,
      error: h.error || null,
    };
  });
}

module.exports = { request, report, log, stamp, plainError, sleep };
