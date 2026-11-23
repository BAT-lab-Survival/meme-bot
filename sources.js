// BACKUP DATA SOURCES, with automatic switching ("circuit breakers").
//
// Each job that needs a price has a MAIN source and a free BACKUP (no key, no sign-up):
//   trade prices   Jupiter quotes for our exact amount  ->  DexScreener pool price (estimated, see below)
//   SOL price      Jupiter quote SOL->USDC              ->  DexScreener SOL/USDC pool price
//   Recorder       Jupiter price service                ->  DexScreener pool price
// Switching: when the main source fails 2 times in a row (each "time" already includes its retries),
// the job switches to the backup. While on the backup, the main source is tested again once a
// minute; the first answer switches the job back. Every switch is recorded (System section).
//
// RugCheck (holder spread + locked liquidity) has NO honest free backup: no free source without
// sign-up gives the top single wallet and the pool locks. So while RugCheck is down, the bot keeps
// using RugCheck results that are at most 6 hours old, and treats older ones as missing (= FAIL,
// no buy). It is tested once a minute and used again as soon as it answers.
//
// DexScreener estimates (only when Jupiter is down): value of our tokens = amount x pool price,
// minus the price movement our own sale would cause (about 2 x our dollars / pool dollars) and an
// assumed 1% exchange fee. Paper trading then adds its usual network fee and extra slippage.
// The same freshness rules apply as always: no price older than 60 seconds is ever traded on.
// NEW BUYS always need Jupiter (the buy quote and the "can it be sold" test come from it).

const net = require('./net');

const FAILS_TO_SWITCH = 2;
const PROBE_EVERY_MS = 60_000;
const DEX_URL = 'https://api.dexscreener.com/tokens/v1/solana';
const DEX_BATCH = 30;              // DexScreener takes up to 30 tokens per request
const DEX_CACHE_MS = 10_000;       // one answer is reused for 10 seconds
const ASSUMED_FEE = 0.01;          // exchange fee when estimating from a pool price
const MIN_POOL_USD = 1000;         // a pool smaller than this gives no usable backup price
const USD_MINTS = new Set(['EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB']); // USDC, USDT
const SOL_MINT = 'So11111111111111111111111111111111111111112';

let onEvent = () => {};
function setEventSink(fn) { onEvent = fn; }

// ---------------- the switches ----------------
const breakers = {};
function breaker(key, primary, backup) {
  if (!breakers[key]) breakers[key] = { key, primary, backup, mode: 'primary', since: Date.now(), failsInRow: 0, nextProbeAt: 0, lastError: null, used: { primary: 0, backup: 0 }, switches: [] };
  return breakers[key];
}
// Should this call try the main source? (Yes when on it, or when a test of it is due.)
function tryPrimary(b) {
  if (b.mode === 'primary') return true;
  if (Date.now() >= b.nextProbeAt) { b.nextProbeAt = Date.now() + PROBE_EVERY_MS; return true; }
  return false;
}
function primaryOk(b) {
  b.failsInRow = 0;
  b.used.primary++;
  if (b.mode === 'backup') {
    const mins = Math.round((Date.now() - b.since) / 60000);
    b.mode = 'primary';
    b.switches.push({ at: Date.now(), to: 'primary' });
    onEvent('source', `${b.primary} works again: switched back from ${b.backup} (the backup was used for ${mins} min).`);
    net.log(`${b.primary} works again: switched back from ${b.backup}.`);
    b.since = Date.now();
  }
}
function primaryFailed(b, err) {
  b.failsInRow++;
  b.lastError = err;
  if (b.mode === 'primary' && b.failsInRow >= FAILS_TO_SWITCH) {
    b.mode = 'backup';
    b.since = Date.now();
    b.nextProbeAt = Date.now() + PROBE_EVERY_MS;
    b.switches.push({ at: Date.now(), to: 'backup' });
    onEvent('source', `${b.primary} stopped working (${String(err).slice(0, 120)}): switched to ${b.backup}. It tests ${b.primary} every minute and switches back by itself.`);
    net.log(`${b.primary} stopped working: switched to ${b.backup}.`);
  }
}
const usedBackup = (b) => { b.used.backup++; };
const onBackup = (key) => !!(breakers[key] && breakers[key].mode === 'backup');

// ---------------- DexScreener ----------------
const dexCache = new Map(); // mint -> { priceUsd, liqUsd, at }
// Best (most money in it) pool for each mint, as { priceUsd, liqUsd, at }. Missing = no usable pool.
async function dexPrices(mints, priority = 0) {
  const out = {};
  const need = [];
  for (const m of new Set(mints)) {
    const c = dexCache.get(m);
    if (c && Date.now() - c.at < DEX_CACHE_MS) out[m] = c; else need.push(m);
  }
  for (let i = 0; i < need.length; i += DEX_BATCH) {
    const chunk = need.slice(i, i + DEX_BATCH);
    const r = await net.request('dexscreener', `${DEX_URL}/${chunk.join(',')}`, { headers: { accept: 'application/json' } }, { priority, waits: process.env.BOT_FAST_RETRY ? [5] : [2000] });
    if (r.status !== 200 || !Array.isArray(r.body)) throw new Error(`DexScreener answered ${r.status}`);
    const at = Date.now();
    for (const m of chunk) {
      let best = null;
      for (const p of r.body) {
        if (!p || !p.baseToken || p.baseToken.address !== m) continue;
        const price = Number(p.priceUsd);
        const liq = Number(p.liquidity && p.liquidity.usd);
        if (!(price > 0) || !(liq >= MIN_POOL_USD)) continue;
        if (!best || liq > best.liqUsd) best = { priceUsd: price, liqUsd: liq, at, pool: p.pairAddress, dex: p.dexId, quote: p.quoteToken && p.quoteToken.address };
      }
      if (best) { dexCache.set(m, best); out[m] = best; } else dexCache.delete(m);
    }
  }
  if (dexCache.size > 5000) dexCache.clear();
  return out;
}

// SOL price from the biggest SOL/USDC or SOL/USDT pool.
async function dexSolPrice() {
  const r = await net.request('dexscreener', `${DEX_URL}/${SOL_MINT}`, { headers: { accept: 'application/json' } }, { priority: 0, waits: [2000] });
  if (r.status !== 200 || !Array.isArray(r.body)) throw new Error(`DexScreener answered ${r.status}`);
  let best = null;
  for (const p of r.body) {
    if (!p || !p.baseToken || p.baseToken.address !== SOL_MINT || !p.quoteToken || !USD_MINTS.has(p.quoteToken.address)) continue;
    const liq = Number(p.liquidity && p.liquidity.usd);
    const price = Number(p.priceUsd);
    if (price > 0 && liq > (best ? best.liq : 1_000_000)) best = { price, liq };
  }
  if (!best) throw new Error('DexScreener had no big SOL/USD pool');
  return best.price;
}

// Estimated SOL (in lamports) we would get for `rawAmount` of a token, from a DexScreener pool price.
function estimateLamports(d, rawAmount, decimals, solUsd) {
  const gross = (Number(rawAmount) / 10 ** decimals) * d.priceUsd;
  const impact = Math.min(0.5, (2 * gross) / d.liqUsd);
  const usd = gross * (1 - impact - ASSUMED_FEE);
  return { lamports: Math.max(0, Math.floor((usd / solUsd) * 1e9)), impactPct: impact * 100 };
}

function status() {
  return Object.values(breakers).map((b) => ({
    key: b.key, primary: b.primary, backup: b.backup, mode: b.mode, using: b.mode === 'primary' ? b.primary : b.backup,
    since: net.stamp(b.since), lastError: b.lastError, used: b.used,
    switches7d: b.switches.filter((s) => Date.now() - s.at < 7 * 86400_000).length,
  }));
}

module.exports = { breaker, tryPrimary, primaryOk, primaryFailed, usedBackup, onBackup, dexPrices, dexSolPrice, estimateLamports, status, setEventSink, breakers, _test: { dexCache } };
