// Stage 2: the four scam checks, plus the meme-coin filter.
// 1) Sellable  2) Creator powers  3) Holder spread  4) Market depth (incl. locked liquidity)
//
// Free data sources (no keys, no payment):
//  - Solana public network service (api.mainnet-beta.solana.com, backup: solana-rpc.publicnode.com,
//    also free with no sign-up): token rules & creator powers
//  - RugCheck (api.rugcheck.xyz): top holders, liquidity pools and how much of them is locked
//  - Jupiter (lite-api.jup.ag): pretend buy-then-sell quotes ("how much would I get back?"),
//    and token labels (meme, stocks, stablecoin, ...). Quotes only: nothing is ever signed or sent.
//
// Data is gathered slowly in the background (to respect free rate limits) and
// stored as "facts". The PASS/FAIL decision is made fresh from those facts and
// settings.js every time the page refreshes, so settings changes apply at once.
//
// Rule for the background workers: every attempt is recorded (success OR failure),
// so one slow or broken token can never block the queue.

const fs = require('fs');
const path = require('path');
const net = require('./net');

const RPC_URLS = ['https://api.mainnet-beta.solana.com', 'https://solana-rpc.publicnode.com']; // main, backup
const RUGCHECK_URL = 'https://api.rugcheck.xyz/v1/tokens';
const JUP_QUOTE_URL = 'https://lite-api.jup.ag/swap/v1/quote';
const JUP_TOKENS_URL = 'https://lite-api.jup.ag/tokens/v2/search';
const SOL_MINT = 'So11111111111111111111111111111111111111112';
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const BURN_OWNERS = new Set(['11111111111111111111111111111111', '1nc1nerator11111111111111111111111111111111']);
const RETRY_AFTER_ERROR_MS = 60_000;
const ACTIVE_MS = 2 * 60_000; // only work on tokens shown on the page in the last 2 minutes
const FORGET_AFTER_MS = 30 * 60_000;
const LABELS_MAX_AGE_MS = 6 * 60 * 60_000;
// pump.fun tokens that haven't graduated yet are re-asked more often, so version D
// notices a graduation within minutes instead of hours.
const LABELS_NOT_GRADUATED_MAX_AGE_MS = 5 * 60_000;
const MINTS_PER_RPC_CALL = 30;
const MINTS_PER_LABEL_CALL = 50;
// Launch curves: the money in them is held by a program nobody can withdraw from,
// so it counts as locked even when RugCheck has no lock info for the pool.
const LAUNCH_CURVE_DEXES = new Set(['pump-fun', 'meteora-dbc', 'raydium-launchlab']);

// ---------------- settings (re-read automatically when the file changes) ----------------
const SETTINGS_PATH = path.join(__dirname, 'settings.js');
let settings = null;
let settingsMtime = 0;
function getSettings() {
  try {
    const mtime = fs.statSync(SETTINGS_PATH).mtimeMs;
    if (mtime !== settingsMtime) {
      settingsMtime = mtime;
      delete require.cache[require.resolve(SETTINGS_PATH)];
      settings = require(SETTINGS_PATH);
      net.log('Loaded settings.js');
    }
  } catch (err) {
    net.log('settings.js has a mistake in it, keeping the previous settings:', err.message);
    if (!settings) throw err;
  }
  return settings;
}
net.setSettingsGetter(getSettings); // so net.js can read settings.network

// ---------------- low data mode (settings.js -> network) ----------------
// Scam-check results are kept longer, and (optionally) only tokens close to a buy rule are checked.
function recheckMs(minutes) {
  const c = net.cfg();
  return minutes * 60_000 * (c.lowDataMode ? Math.max(1, Number(c.lowData.recheckTimes) || 5) : 1);
}
let interestFilter = null; // given by the paper trader: "could this token become a buy soon?"
function setInterestFilter(fn) { interestFilter = fn; }
function skippedToSaveData(f) {
  const c = net.cfg();
  if (!c.lowDataMode || c.lowData.onlyCheckPossibleBuys === false || !interestFilter || !f.row) return false;
  try { return !interestFilter(f.row); } catch { return false; }
}
// Background workers: rest while the internet is down, and go slower on a bad connection.
async function workerPause() {
  while (net.isOffline()) await sleep(2000);
  const extra = net.backgroundPauseMs();
  if (extra) await sleep(extra);
}

// ---------------- helpers ----------------
const sleep = net.sleep;

// Spaces out calls to one service so we never hammer a free API.
function makeLimiter(gapMs) {
  let next = 0;
  const wait = async () => {
    const now = Date.now();
    const delay = Math.max(0, next - now);
    next = Math.max(now, next) + gapMs;
    if (delay) await sleep(delay);
  };
  wait.backOff = (ms) => { next = Math.max(next, Date.now() + ms); };
  return wait;
}
const rpcLimit = makeLimiter(600);
const rugLimit = makeLimiter(1300);
const jupLimit = makeLimiter(750);

// Retries with waits (2s, 5s, 10s) and data-health tracking live in net.js.
// priority: 0 = open-trade prices, 1 = buys, 2 = scam checks (net.js serves them in that order on a bad connection).
const sources = require('./sources');
// Backup switches (see sources.js). RugCheck has no honest free backup: recent results are used instead.
const B_PRICES = sources.breaker('prices', 'Jupiter (trade prices)', 'DexScreener (estimated trade prices)');
const B_SOL = sources.breaker('sol', 'Jupiter (SOL price)', 'DexScreener (SOL price)');
const B_RUG = sources.breaker('rugcheck', 'RugCheck (holders & locks)', 'recent RugCheck results (at most 6 hours old)');
const RUGCHECK_MAX_AGE_MS = 6 * 3600_000; // older RugCheck results count as missing (= FAIL, no buy)
let solSource = 'jupiter';
const fetchJson = (source, url, options, limiter, priority) => net.request(source, url, options, { limiter, priority });
const failText = (err) => (err && err.message) || 'unknown error';

// ---------------- facts store ----------------
// mint -> { row, pools:{poolAddress: liquidityUsd}, lastSeen,
//           mint:{data,at,err}, holders:{...}, quote:{...}, labels:{...} }
const facts = new Map();
let solUsd = null;
let solUsdAt = 0;

function track(rows) {
  const now = Date.now();
  for (const r of rows) {
    if (!r.token) continue;
    const f = facts.get(r.token) || { pools: {}, poolDex: {}, mint: {}, holders: {}, quote: {}, labels: {} };
    f.pools[r.pool] = r.liquidityUsd || 0;
    f.poolDex[r.pool] = r.dex;
    if (!f.row || f.lastSeen !== now || (r.liquidityUsd || 0) > (f.row.liquidityUsd || 0)) f.row = r; // keep the biggest pool
    f.lastSeen = now;
    facts.set(r.token, f);
  }
  for (const [m, f] of facts) if (now - f.lastSeen > FORGET_AFTER_MS) facts.delete(m);
}

// Money in a token's pools: its biggest GeckoTerminal pool, or RugCheck's total (whichever is higher).
function liquidityOf(f) {
  const bestPool = Math.max(0, ...Object.values(f.pools || {}));
  return Math.max(bestPool, (f.holders.data && f.holders.data.totalMarketLiquidity) || 0);
}

// Does this piece of data need (re)fetching?
function isStale(part, maxAgeMs) {
  if (part.at == null) return true;
  const age = Date.now() - part.at;
  return part.err ? age > RETRY_AFTER_ERROR_MS : age > maxAgeMs;
}

const isActive = (f) => Date.now() - f.lastSeen < ACTIVE_MS;

// Pick what to work on next. Order: tokens never checked (those with enough
// liquidity first), then re-checks. Tokens with too little liquidity are
// re-checked 5x less often, since they fail market depth anyway.
function pickNext(partName, maxAgeMs) {
  const minLiq = getSettings().depth.minLiquidityUsd;
  let best = null;
  for (const [mint, f] of facts) {
    if (!isActive(f) || skippedToSaveData(f)) continue;
    const liquid = liquidityOf(f) >= minLiq;
    if (!isStale(f[partName], liquid ? maxAgeMs : maxAgeMs * 5)) continue;
    const never = f[partName].at == null;
    const score = (never ? 4e15 : 0) + (liquid ? 2e15 : 0) + f.lastSeen;
    if (!best || score > best.score) best = { mint, f, score };
  }
  return best;
}

// Pick a batch of tokens whose `partName` is due, never-checked first.
// maxAgeMs may be a number, or a function (facts) -> number.
function dueBatch(partName, maxAgeMs, size, saveData = false) {
  const ageFor = typeof maxAgeMs === 'function' ? maxAgeMs : () => maxAgeMs;
  return [...facts.entries()]
    .filter(([, f]) => isActive(f) && !(saveData && skippedToSaveData(f)) && isStale(f[partName], ageFor(f)))
    .sort((a, b) => (a[1][partName].at ?? 0) - (b[1][partName].at ?? 0))
    .slice(0, size)
    .map(([m]) => m);
}

// ---------------- data gathering ----------------

// Creator powers & token rules — straight from the Solana network, in batches.
function parseMintAccount(acc) {
  if (!acc) return { missing: true };
  const p = acc.data && acc.data.parsed;
  if (!p || p.type !== 'mint') return { notAToken: true };
  const ext = {};
  for (const e of p.info.extensions || []) ext[e.extension] = e.state || true;
  return {
    program: acc.owner === TOKEN_2022 ? 'token-2022' : 'token',
    decimals: p.info.decimals,
    mintAuthority: p.info.mintAuthority || null,
    freezeAuthority: p.info.freezeAuthority || null,
    ext,
  };
}

async function mintLoop() {
  for (;;) {
    await workerPause();
    const due = dueBatch('mint', recheckMs(getSettings().recheck.creatorPowersMinutes), MINTS_PER_RPC_CALL, true);
    if (!due.length) { await sleep(2000); continue; }
    let err = null;
    try {
      const { status, body } = await fetchJson('solana', RPC_URLS, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getMultipleAccounts', params: [due, { encoding: 'jsonParsed' }] }),
      }, rpcLimit);
      if (status === 200 && body && body.result) {
        const at = Date.now();
        body.result.value.forEach((acc, i) => {
          const f = facts.get(due[i]);
          if (f) f.mint = { data: parseMintAccount(acc), at, err: null };
        });
      } else {
        err = `the Solana network answered ${status}`;
      }
    } catch (e) {
      err = failText(e);
    }
    if (err) {
      const at = Date.now();
      for (const m of due) { const f = facts.get(m); if (f) f.mint = { ...f.mint, at, err }; }
    }
  }
}

// Holder spread + pool locks — RugCheck's free report.
function parseRugcheck(r) {
  const pools = new Set();
  const labels = {};
  for (const [addr, k] of Object.entries(r.knownAccounts || {})) {
    labels[addr] = k;
    if (k.type === 'AMM') pools.add(addr);
  }
  for (const m of r.markets || []) {
    for (const a of [m.pubkey, m.liquidityA, m.liquidityB, m.liquidityAAccount, m.liquidityBAccount]) if (a) pools.add(a);
  }
  let poolPct = 0;
  let burnedPct = 0;
  const byOwner = {};
  for (const h of r.topHolders || []) {
    if (pools.has(h.address) || pools.has(h.owner)) poolPct += h.pct;
    else if (BURN_OWNERS.has(h.owner)) burnedPct += h.pct;
    else byOwner[h.owner] = (byOwner[h.owner] || 0) + h.pct;
  }
  const wallets = Object.entries(byOwner)
    .map(([owner, pct]) => ({ owner, pct, isCreator: owner === r.creator || (labels[owner] && labels[owner].type === 'CREATOR') }))
    .sort((a, b) => b.pct - a.pct);
  // Pool locks: for each trading pool, how much of its money can't be pulled out
  // (pool shares burned, held by a locker, or a launch curve nobody can withdraw from).
  const markets = (r.markets || [])
    .map((m) => {
      const lp = m.lp || {};
      return {
        pubkey: m.pubkey,
        usd: (lp.baseUSD || 0) + (lp.quoteUSD || 0),
        lockedPct: Math.min(100, Math.max(0, lp.lpLockedPct || 0)),
        lockedUsd: lp.lpLockedUSD || 0,
      };
    })
    .sort((a, b) => b.usd - a.usd)
    .slice(0, 50);
  return {
    markets,
    hasList: (r.topHolders || []).length > 0,
    wallets: wallets.slice(0, 10),
    top1Pct: wallets[0] ? wallets[0].pct : 0,
    top10Pct: wallets.slice(0, 10).reduce((s, w) => s + w.pct, 0),
    poolPct,
    burnedPct,
    totalHolders: r.totalHolders ?? null,
    totalMarketLiquidity: r.totalMarketLiquidity ?? null,
    rugged: !!r.rugged,
    risks: (r.risks || []).map((x) => x.name),
  };
}

async function holdersLoop() {
  for (;;) {
    await workerPause();
    const next = pickNext('holders', recheckMs(getSettings().recheck.holdersMinutes));
    if (!next) { await sleep(2000); continue; }
    if (!sources.tryPrimary(B_RUG)) { sources.usedBackup(B_RUG); await sleep(5000); continue; } // RugCheck down: test it once a minute
    try {
      const { status, body } = await fetchJson('rugcheck', `${RUGCHECK_URL}/${next.mint}/report`, {}, rugLimit);
      sources.primaryOk(B_RUG); // it answered (a "not found" is a real answer too)
      if (status === 200 && body) next.f.holders = { data: parseRugcheck(body), at: Date.now(), dataAt: Date.now(), err: null };
      else next.f.holders = { ...next.f.holders, at: Date.now(), err: `RugCheck answered ${status}` };
    } catch (e) {
      sources.primaryFailed(B_RUG, failText(e));
      next.f.holders = { ...next.f.holders, at: Date.now(), err: `RugCheck: ${failText(e)}` };
    }
  }
}

// Sellable & market depth — Jupiter round trip: quote buying $X of the token with SOL,
// then quote selling those exact tokens straight back. Needs no outside price, includes all fees.
let solBusy = null;
let solBusyAt = 0;
async function refreshSolPrice() {
  if (solUsd && Date.now() - solUsdAt < 60_000) return;
  // One fetch at a time, but never wait for one that is already 2 minutes old (it is stuck).
  if (solBusy && Date.now() - solBusyAt < 2 * 60_000) return solBusy;
  solBusyAt = Date.now();
  const mine = (async () => {
    if (sources.tryPrimary(B_SOL)) {
      try {
        // Priority 0: every price of an open trade depends on the SOL price.
        const { status, body } = await fetchJson('jupiter', `${JUP_QUOTE_URL}?inputMint=${SOL_MINT}&outputMint=${USDC_MINT}&amount=1000000000&slippageBps=50`, {}, jupLimit, 0);
        if (status === 200 && body && body.outAmount) {
          solUsd = Number(body.outAmount) / 1e6;
          solUsdAt = Date.now();
          solSource = 'jupiter';
          sources.primaryOk(B_SOL);
          return;
        }
        sources.primaryFailed(B_SOL, `Jupiter answered ${status}`);
      } catch (e) {
        sources.primaryFailed(B_SOL, failText(e));
      }
    }
    if (B_SOL.mode !== 'backup') return; // not switched yet: the old price stays, marked with its time
    try {
      const p = await sources.dexSolPrice();
      // Sanity check: a backup price far from the last real one is not trusted.
      if (solUsd && Math.abs(p / solUsd - 1) > 0.3) throw new Error(`DexScreener SOL price ${p} is far from the last one (${solUsd})`);
      solUsd = p;
      solUsdAt = Date.now();
      solSource = 'dexscreener';
      sources.usedBackup(B_SOL);
    } catch {
      // Both down: the old price is kept but marked with its time, so the paper trader pauses.
    }
  })().finally(() => { if (solBusy === mine) solBusy = null; });
  solBusy = mine;
  return mine;
}

const noRoute = (status, text) => status === 400 && /ROUTE|TRADABLE|NOT_FOUND/i.test(text);

async function roundTrip(mint, tradeUsd) {
  if (mint === SOL_MINT) return { data: { buyRoute: true, routeFound: true, gotBackUsd: tradeUsd, roundTripLossPct: 0, tradeUsd } };
  const lamportsIn = Math.floor((tradeUsd / solUsd) * 1e9);
  const buy = await fetchJson('jupiter', `${JUP_QUOTE_URL}?inputMint=${SOL_MINT}&outputMint=${mint}&amount=${lamportsIn}&slippageBps=1000`, {}, jupLimit);
  if (noRoute(buy.status, buy.text)) return { data: { buyRoute: false, routeFound: false, tradeUsd } };
  if (buy.status !== 200 || !buy.body || !buy.body.outAmount) return { err: `Jupiter answered ${buy.status}` };
  const sell = await fetchJson('jupiter', `${JUP_QUOTE_URL}?inputMint=${mint}&outputMint=${SOL_MINT}&amount=${buy.body.outAmount}&slippageBps=1000`, {}, jupLimit);
  if (noRoute(sell.status, sell.text)) return { data: { buyRoute: true, routeFound: false, tradeUsd } };
  if (sell.status !== 200 || !sell.body || !sell.body.outAmount) return { err: `Jupiter answered ${sell.status}` };
  const back = Number(sell.body.outAmount) / lamportsIn;
  return { data: { buyRoute: true, routeFound: true, gotBackUsd: back * tradeUsd, roundTripLossPct: Math.max(0, (1 - back) * 100), tradeUsd } };
}

async function quoteLoop() {
  for (;;) {
    await workerPause();
    const s = getSettings();
    await refreshSolPrice();
    if (sources.onBackup('prices') && Date.now() < B_PRICES.nextProbeAt) { await sleep(5000); continue; } // Jupiter down
    let target = pickNext('quote', recheckMs(s.recheck.tradeTestMinutes));
    if (!target) {
      // Re-test if the test trade size in settings changed.
      const changed = [...facts.entries()].find(([, f]) => isActive(f) && !skippedToSaveData(f) && f.quote.data && f.quote.data.tradeUsd !== s.depth.testTradeUsd);
      if (changed) target = { mint: changed[0], f: changed[1] };
    }
    if (!target || !solUsd) { await sleep(1000); continue; }
    try {
      const result = await roundTrip(target.mint, s.depth.testTradeUsd);
      target.f.quote = result.data
        ? { data: result.data, at: Date.now(), err: null }
        : { ...target.f.quote, at: Date.now(), err: result.err };
    } catch (e) {
      target.f.quote = { ...target.f.quote, at: Date.now(), err: `Jupiter: ${failText(e)}` };
    }
  }
}

// Token labels from Jupiter (e.g. "meme", "stocks", "stablecoin"), used to hide non-meme tokens.
async function labelsLoop() {
  for (;;) {
    await workerPause();
    const due = dueBatch('labels', (f) => {
      const d = f.labels.data;
      return d && d.launchpad === 'pump.fun' && !d.graduatedPool ? LABELS_NOT_GRADUATED_MAX_AGE_MS : LABELS_MAX_AGE_MS;
    }, MINTS_PER_LABEL_CALL);
    if (!due.length) { await sleep(2000); continue; }
    let err = null;
    try {
      const { status, body } = await fetchJson('jupiterTokens', `${JUP_TOKENS_URL}?query=${due.join(',')}`, {}, jupLimit);
      if (status === 200 && Array.isArray(body)) {
        const byMint = {};
        for (const t of body) byMint[t.id] = t;
        const at = Date.now();
        for (const m of due) {
          const f = facts.get(m);
          const t = byMint[m];
          if (f) {
            f.labels = { data: {
              known: !!t, tags: (t && t.tags) || [], launchpad: (t && t.launchpad) || null,
              graduatedPool: (t && t.graduatedPool) || null, graduatedAt: (t && t.graduatedAt) || null,
            }, at, err: null };
          }
        }
      } else {
        err = `Jupiter answered ${status}`;
      }
    } catch (e) {
      err = failText(e);
    }
    if (err) {
      const at = Date.now();
      for (const m of due) { const f = facts.get(m); if (f) f.labels = { ...f.labels, at, err }; }
    }
  }
}

function start() {
  getSettings();
  mintLoop();
  holdersLoop();
  quoteLoop();
  labelsLoop();
}

// ---------------- meme-coin filter ----------------
// Returns null for meme coins (keep), or a short reason why the token is hidden.
function nonMemeReason(row) {
  const f = facts.get(row.token);
  if (!f) return null;
  const hideTags = getSettings().memeFilter.hideTags.map((t) => t.toLowerCase());
  const tags = (f.labels.data && f.labels.data.tags) || [];
  const hit = tags.find((t) => hideTags.includes(String(t).toLowerCase()));
  if (hit) return `Jupiter labels it "${hit}"`;
  // Backup: special token features used by tokenized stocks and other regulated assets, never by meme coins.
  const ext = (f.mint.data && f.mint.data.ext) || {};
  if (ext.scaledUiAmountConfig || ext.pausableConfig) return 'it has stock-style token features';
  return null;
}

// ---------------- the PASS / FAIL decisions ----------------
const PASS = (reason) => ({ status: 'PASS', reason });
const FAIL = (reason) => ({ status: 'FAIL', reason });
const CHECKING = (reason) => ({ status: 'CHECKING', reason });
const money = (n) => '$' + Math.round(n).toLocaleString('en-US');
const p1 = (n) => n.toFixed(1) + '%';
const noData = (part, what) => part.err
  ? FAIL(`Couldn't get ${what} at ${net.stamp(part.at)} (${part.err}). Treated as unsafe until the next try, in about a minute.`)
  : CHECKING(`Waiting in line for ${what}…`);

function checkCreator(f) {
  const d = f.mint.data;
  if (!d) return noData(f.mint, 'token rules from the Solana network');
  if (d.missing || d.notAToken) return FAIL('This address is not a normal Solana token.');
  const bad = [];
  if (d.mintAuthority) bad.push('The creator can still make new tokens out of thin air (mint authority is on), which can make yours worthless.');
  if (d.freezeAuthority) bad.push('The creator can freeze your tokens so you can\'t sell them (freeze authority is on).');
  if (d.ext.permanentDelegate && d.ext.permanentDelegate.delegate) bad.push('A special account can take or burn anyone\'s tokens (permanent delegate).');
  if (d.ext.pausableConfig && d.ext.pausableConfig.authority) bad.push('The creator can pause all trading at any time.');
  if (d.ext.transferFeeConfig && d.ext.transferFeeConfig.transferFeeConfigAuthority) bad.push('The creator can raise the sell tax at any time.');
  if (d.ext.transferHook && d.ext.transferHook.authority) bad.push('The creator can change the program that runs on every transfer.');
  for (const k of ['scaledUiAmountConfig', 'interestBearingConfig']) {
    if (d.ext[k] && (d.ext[k].authority || d.ext[k].rateAuthority)) bad.push('The creator can change how many tokens your balance shows.');
  }
  if (bad.length) return FAIL(bad.join(' '));
  return PASS('No creator powers: nobody can make new tokens, freeze yours, or take them.');
}

function checkSellable(f, s) {
  const d = f.mint.data;
  const h = f.holders.data;
  const q = f.quote.data;
  const row = f.row;
  const bad = [];
  if (d && d.ext) {
    if (d.ext.nonTransferable) bad.push('This token can\'t be transferred at all, so it can\'t be sold.');
    if (d.ext.defaultAccountState && d.ext.defaultAccountState.accountState === 'frozen') bad.push('New holders start out frozen, so you couldn\'t sell.');
    if (d.ext.pausableConfig && d.ext.pausableConfig.paused) bad.push('Trading is paused right now.');
    if (d.ext.transferHook && d.ext.transferHook.programId) bad.push('Every transfer runs a custom program picked by the creator, which can block selling.');
  }
  const fee = d && d.ext && d.ext.transferFeeConfig;
  const taxPct = fee ? Math.max(fee.olderTransferFee?.transferFeeBasisPoints ?? 0, fee.newerTransferFee?.transferFeeBasisPoints ?? 0) / 100 : 0;
  if (taxPct > s.sellable.maxSellTaxPercent) bad.push(`It has a built-in sell tax of ${p1(taxPct)} (your limit is ${s.sellable.maxSellTaxPercent}%).`);
  if (h && h.rugged) bad.push('RugCheck says this token has been rugged (its money was pulled out).');
  if (row.buys1h >= s.sellable.buysWithNoSellsLimit && row.sells1h === 0) {
    bad.push(`${row.buys1h} buys in the last hour but zero sells. That's a classic trap (honeypot) sign.`);
  }
  if (q && !q.buyRoute) bad.push('No exchange can trade this token right now (Jupiter found no route), so you couldn\'t sell it.');
  else if (q && !q.routeFound) bad.push('A test buy works, but NO exchange will buy it back. That\'s exactly how a trap (honeypot) works.');
  if (bad.length) return FAIL(bad.join(' '));
  if (!d) return noData(f.mint, 'token rules from the Solana network');
  if (!q) return noData(f.quote, 'a test buy-and-sell quote from Jupiter');
  return PASS(`A test sell found a buyer (via Jupiter), with no sell blocks and a ${taxPct ? p1(taxPct) : '0%'} built-in tax. ${row.sells1h} sells happened in the last hour.`);
}

// RugCheck results are used for at most 6 hours after they were fetched (also while RugCheck is down).
function rugData(f) {
  const h = f.holders.data;
  if (!h) return null;
  const at = f.holders.dataAt || f.holders.at;
  return at && Date.now() - at <= RUGCHECK_MAX_AGE_MS ? h : null;
}
const rugMissing = (f, what) => (f.holders.data
  ? FAIL(`The RugCheck results for this token are more than 6 hours old (RugCheck has not answered since ${net.stamp(f.holders.dataAt || f.holders.at)}). Old results are not trusted: no buy until RugCheck works again.`)
  : noData(f.holders, what));

function checkHolders(f, s) {
  const h = rugData(f);
  if (!h) return rugMissing(f, 'the holder list from RugCheck');
  if (!h.hasList) return FAIL('No holder list available, so we can\'t confirm the tokens are spread out.');
  const lim = s.holders;
  const who = h.wallets[0] && h.wallets[0].isCreator ? ' (that\'s the creator\'s wallet)' : '';
  const extra = ` Not counting liquidity pools (${p1(h.poolPct)}) or burned tokens (${p1(h.burnedPct)}).`;
  const bad = [];
  if (h.top1Pct > lim.maxSingleWalletPercent) bad.push(`One wallet owns ${p1(h.top1Pct)} of all tokens${who}. Your limit is ${lim.maxSingleWalletPercent}%.`);
  if (h.top10Pct > lim.maxTop10Percent) bad.push(`The 10 biggest wallets own ${p1(h.top10Pct)} together. Your limit is ${lim.maxTop10Percent}%.`);
  if (bad.length) return FAIL(bad.join(' ') + ' A few people could dump on you.' + extra);
  return PASS(`Well spread: the biggest wallet owns ${p1(h.top1Pct)}${who}, and the top 10 own ${p1(h.top10Pct)}.` + extra);
}

// How many dollars sit in pools the creator can't pull out.
function lockedLiquidity(f) {
  const markets = (f.holders.data && f.holders.data.markets) || [];
  const curvePools = Object.keys(f.pools).filter((p) => LAUNCH_CURVE_DEXES.has(f.poolDex[p]));
  if (!markets.length && !curvePools.length) return null;
  let locked = 0;
  for (const m of markets) {
    if (curvePools.includes(m.pubkey)) continue; // counted below
    // Also use GeckoTerminal's pool size where we have it (RugCheck's can lag for new pools).
    const fromGecko = ((f.pools[m.pubkey] || 0) * m.lockedPct) / 100;
    locked += Math.max(m.lockedUsd, fromGecko);
  }
  for (const p of curvePools) {
    const fromRug = markets.find((m) => m.pubkey === p);
    locked += Math.max(f.pools[p] || 0, fromRug ? fromRug.lockedUsd : 0);
  }
  return locked;
}

function checkDepth(f, s) {
  const lim = s.depth;
  const liquidity = liquidityOf(f);
  const q = f.quote.data;
  if (liquidity < lim.minLiquidityUsd) {
    return FAIL(`Only ${money(liquidity)} in its trading pools (you need at least ${money(lim.minLiquidityUsd)}). Too thin to get out safely.`);
  }
  // Locked liquidity: could the pool's money be pulled out (a "rug pull")?
  if (!rugData(f)) return rugMissing(f, 'pool lock info from RugCheck');
  const locked = lockedLiquidity(f);
  if (locked == null) return FAIL('Couldn\'t find any pool lock info, so we can\'t confirm the creator is unable to pull the money out.');
  const lockedShare = p1(Math.min(100, (locked / liquidity) * 100));
  const lockText = `${money(locked)} of the ${money(liquidity)} in its pools is locked (${lockedShare}), so the creator can't pull it out`;
  if (locked < lim.minLockedLiquidityUsd) {
    const unknownPools = Object.keys(f.pools).filter((p) => f.pools[p] > 0 && !f.holders.data.markets.some((m) => m.pubkey === p));
    const note = unknownPools.length ? ' (RugCheck has no lock info yet for a pool this page shows, maybe because it\'s brand new. It is re-checked every few minutes.)' : '';
    return FAIL(`Only ${money(locked)} of the ${money(liquidity)} in its pools is locked (${lockedShare}). The rest could be pulled out by whoever added it, leaving you unable to sell (a "rug pull"). You need at least ${money(lim.minLockedLiquidityUsd)} locked.${note}`);
  }
  if (!q || q.tradeUsd !== lim.testTradeUsd) return f.quote.err && !q ? noData(f.quote, 'a test buy-and-sell quote from Jupiter') : CHECKING('Waiting in line for a test buy-and-sell quote from Jupiter…');
  if (!q.routeFound) return FAIL('No way to sell it right now, so you couldn\'t get out.');
  const test = `Buying ${money(lim.testTradeUsd)} and selling straight back would return about $${q.gotBackUsd.toFixed(2)} (a ${p1(q.roundTripLossPct)} loss to fees and price movement)`;
  if (q.roundTripLossPct > lim.maxRoundTripLossPercent) {
    return FAIL(`${test}. Your limit is ${lim.maxRoundTripLossPercent}%. ${lockText}.`);
  }
  return PASS(`${lockText}. ${test}.`);
}

// Judge one row of the page. The row decides which pool is shown; the token's
// facts (all its pools) decide the checks.
function judge(row) {
  const s = getSettings();
  const stored = facts.get(row.token);
  if (!stored) return { overall: 'CHECKING', checks: {} };
  const f = { ...stored, row };
  const checks = {
    sellable: checkSellable(f, s),
    creator: checkCreator(f),
    holders: checkHolders(f, s),
    depth: checkDepth(f, s),
  };
  if (skippedToSaveData(f)) {
    for (const c of Object.values(checks)) {
      if (c.status === 'CHECKING') c.reason = 'Skipped to save data (low data mode is on): this token is not close to any buy rule right now. It gets checked as soon as it is.';
    }
  }
  const statuses = Object.values(checks).map((c) => c.status);
  const overall = statuses.includes('FAIL') ? 'FAIL' : statuses.includes('CHECKING') ? 'CHECKING' : 'PASS';
  const extra = f.holders.data ? { totalHolders: f.holders.data.totalHolders, rugcheckRisks: f.holders.data.risks } : {};
  return { overall, checks, ...extra };
}

// Has this token graduated from the pump.fun launch curve to a full pool?
// Needs Jupiter to say it was launched on pump.fun AND has graduated, and this page row
// must be a full pool (not the launch curve itself). Missing info = not graduated (no buy).
function pumpFunGraduation(row) {
  const f = facts.get(row.token);
  const d = f && f.labels.data;
  if (!d) return { graduated: false, why: 'no launch info from Jupiter yet' };
  if (d.launchpad !== 'pump.fun') return { graduated: false, why: 'not launched on pump.fun' };
  if (!d.graduatedPool) return { graduated: false, why: 'still on the pump.fun launch curve' };
  if (LAUNCH_CURVE_DEXES.has(row.dex)) return { graduated: false, why: 'this row is the launch curve, not the full pool' };
  return { graduated: true, graduatedAt: d.graduatedAt, dex: row.dex };
}

// Read-only snapshot of the background work, for troubleshooting.
function inspect() {
  const now = Date.now();
  const age = (p) => (p.at == null ? null : Math.round((now - p.at) / 1000));
  return [...facts.entries()].map(([mint, f]) => ({
    mint, symbol: f.row && f.row.symbol, seenSecondsAgo: Math.round((now - f.lastSeen) / 1000),
    mint_: [age(f.mint), f.mint.err], holders: [age(f.holders), f.holders.err], quote: [age(f.quote), f.quote.err], labels: [age(f.labels), f.labels.err],
  }));
}

// ---------------- helpers for the paper-trading engine ----------------
// A Jupiter price quote (just a question: "how much would I get?"). Nothing is signed or sent.
// amount is in the smallest unit of inputMint (lamports for SOL), as a string.
// priority: 0 = price of an open trade / a sell (default), 1 = a buy.
async function jupiterQuote(inputMint, outputMint, amount, priority = 0) {
  try {
    const r = await fetchJson('jupiter', `${JUP_QUOTE_URL}?inputMint=${inputMint}&outputMint=${outputMint}&amount=${amount}&slippageBps=1000`, {}, jupLimit, priority);
    if (noRoute(r.status, r.text)) return { noRoute: true };
    if (r.status !== 200 || !r.body || !r.body.outAmount) return { err: `Jupiter answered ${r.status}` };
    return { outAmount: r.body.outAmount };
  } catch (e) {
    return { err: `Jupiter: ${failText(e)}` };
  }
}

// Decimals of a token (needed to turn a DexScreener price into the value of our amount).
const decimalsCache = new Map();
async function decimalsOf(mint) {
  const f = facts.get(mint);
  const d = f && f.mint.data && f.mint.data.decimals;
  if (Number.isInteger(d)) { decimalsCache.set(mint, d); return d; }
  if (decimalsCache.has(mint)) return decimalsCache.get(mint);
  const { status, body } = await fetchJson('solana', RPC_URLS, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getMultipleAccounts', params: [[mint], { encoding: 'jsonParsed' }] }),
  }, rpcLimit, 0);
  const acc = status === 200 && body && body.result && body.result.value[0];
  const parsed = parseMintAccount(acc);
  if (!Number.isInteger(parsed.decimals)) throw new Error("could not read the token's decimals");
  decimalsCache.set(mint, parsed.decimals);
  return parsed.decimals;
}

// "How much SOL would selling rawAmount of this token bring?" for open trades and sells.
// Jupiter (a real quote) when it works; otherwise a DexScreener estimate (marked as such).
// Returns { outAmount, source } | { noRoute: true, source } | { err }.
async function sellQuote(mint, rawAmount) {
  if (sources.tryPrimary(B_PRICES)) {
    const q = await jupiterQuote(mint, SOL_MINT, String(rawAmount), 0);
    if (!q.err) { sources.primaryOk(B_PRICES); return { ...q, source: 'jupiter' }; }
    sources.primaryFailed(B_PRICES, q.err);
    if (B_PRICES.mode !== 'backup') return q; // not switched yet
  }
  try {
    if (!solUsd || Date.now() - solUsdAt > 2 * 60_000) return { err: 'no up-to-date SOL price for the backup estimate' };
    const d = (await sources.dexPrices([mint]))[mint];
    if (!d) return { err: 'Jupiter is down and DexScreener has no usable pool for this token' };
    const decimals = await decimalsOf(mint);
    const est = sources.estimateLamports(d, rawAmount, decimals, solUsd);
    sources.usedBackup(B_PRICES);
    return { outAmount: String(est.lamports), source: 'dexscreener', estimated: true, impactPct: est.impactPct };
  } catch (e) {
    return { err: `Jupiter is down and the backup failed too: ${failText(e)}` };
  }
}
// Fetch backup prices for many tokens in one go (used while Jupiter is down).
async function prefetchBackupPrices(mints) {
  if (!sources.onBackup('prices') || !mints.length) return;
  try { await sources.dexPrices(mints); } catch { /* each token then reports its own problem */ }
}
const jupiterDown = () => sources.onBackup('prices');
const solPriceSource = () => solSource;

// The SOL price and WHEN it was last fetched successfully (so callers can tell if it's out of date).
// Never waits more than 45 seconds: after that it answers with the last price (marked with its
// time, so the paper trader pauses instead of using an old price), and the fetch carries on.
async function getSolPrice() {
  let timer;
  await Promise.race([refreshSolPrice().catch(() => {}), new Promise((r) => { timer = setTimeout(r, 45_000); })]);
  clearTimeout(timer);
  return { usd: solUsd, at: solUsdAt };
}
const solPriceAt = () => solUsdAt;

// The token's last buy-then-sell-back test loss (%), used to estimate trading costs.
function roundTripLossPct(mint) {
  const f = facts.get(mint);
  return f && f.quote.data && f.quote.data.routeFound ? f.quote.data.roundTripLossPct : null;
}

module.exports = { start, track, judge, nonMemeReason, getSettings, inspect, jupiterQuote, getSolPrice, solPriceAt, roundTripLossPct, pumpFunGraduation, setInterestFilter, SOL_MINT,
  sellQuote, prefetchBackupPrices, jupiterDown, solPriceSource, decimalsOf, _test: { facts, setSol: (usd, at) => { solUsd = usd; solUsdAt = at; } } };
