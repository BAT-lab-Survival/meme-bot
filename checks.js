// Stage 2: the four scam checks.
// 1) Sellable  2) Creator powers  3) Holder spread  4) Market depth
//
// Free data sources (no keys, no payment):
//  - Solana public network service (api.mainnet-beta.solana.com): token rules & creator powers
//  - RugCheck (api.rugcheck.xyz): top holders, which accounts are liquidity pools
//  - Jupiter (lite-api.jup.ag): pretend buy-then-sell quotes — "how much would I get back?"
//    (quotes only: nothing is ever signed or sent)
//
// Data is gathered slowly in the background (to respect free rate limits) and
// stored as "facts". The PASS/FAIL decision is made fresh from those facts and
// settings.js every time the page refreshes, so settings changes apply at once.

const fs = require('fs');
const path = require('path');

const RPC_URL = 'https://api.mainnet-beta.solana.com';
const RUGCHECK_URL = 'https://api.rugcheck.xyz/v1/tokens';
const JUP_QUOTE_URL = 'https://lite-api.jup.ag/swap/v1/quote';
const SOL_MINT = 'So11111111111111111111111111111111111111112';
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const BURN_OWNERS = new Set(['11111111111111111111111111111111', '1nc1nerator11111111111111111111111111111111']);
const RETRY_AFTER_ERROR_MS = 60_000;
const FORGET_AFTER_MS = 30 * 60_000;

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
      console.log('  Loaded settings.js');
    }
  } catch (err) {
    console.log('  settings.js has a mistake in it, keeping the previous settings:', err.message);
    if (!settings) throw err;
  }
  return settings;
}

// ---------------- helpers ----------------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
const jupLimit = makeLimiter(1200);

async function fetchJson(url, options, limiter) {
  await limiter();
  const res = await fetch(url, { ...options, signal: AbortSignal.timeout(15_000) });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* not JSON */ }
  if (res.status === 429) limiter.backOff(15_000);
  return { status: res.status, body, text };
}

// ---------------- facts store ----------------
// mint -> { row, lastSeen, mint:{data,at,err}, holders:{data,at,err}, quote:{data,at,err} }
const facts = new Map();
let solUsd = null;
let solUsdAt = 0;

function track(rows) {
  const now = Date.now();
  for (const r of rows) {
    if (!r.token) continue;
    const f = facts.get(r.token) || { mint: {}, holders: {}, quote: {} };
    f.row = r;
    f.lastSeen = now;
    facts.set(r.token, f);
  }
  for (const [m, f] of facts) if (now - f.lastSeen > FORGET_AFTER_MS) facts.delete(m);
}

// Does this piece of data need (re)fetching?
function isStale(part, maxAgeMs) {
  if (part.at == null) return true;
  const age = Date.now() - part.at;
  return part.err ? age > RETRY_AFTER_ERROR_MS : age > maxAgeMs;
}

// Money in a token's pools, from GeckoTerminal or RugCheck (whichever is higher).
function liquidityOf(f) {
  return Math.max(f.row.liquidityUsd || 0, (f.holders.data && f.holders.data.totalMarketLiquidity) || 0);
}

// Pick what to work on next. Order: tokens with enough liquidity first (others
// fail market depth anyway), then never-checked, then most recently seen.
function pickNext(partName, maxAgeMs) {
  const now = Date.now();
  const minLiq = getSettings().depth.minLiquidityUsd;
  let best = null;
  for (const [mint, f] of facts) {
    if (now - f.lastSeen > 10 * 60_000) continue;
    if (!isStale(f[partName], maxAgeMs)) continue;
    const score = (liquidityOf(f) >= minLiq ? 2e15 : 0) + (f[partName].at == null ? 1e15 : 0) + f.lastSeen;
    if (!best || score > best.score) best = { mint, f, score };
  }
  return best;
}

// ---------------- data gathering ----------------

// Creator powers & token rules — straight from the Solana network, up to 100 tokens per call.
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
    try {
      const maxAge = getSettings().recheck.creatorPowersMinutes * 60_000;
      const now = Date.now();
      const due = [...facts.entries()]
        .filter(([, f]) => now - f.lastSeen < 10 * 60_000 && isStale(f.mint, maxAge))
        .sort((a, b) => (a[1].mint.at ?? 0) - (b[1].mint.at ?? 0))
        .slice(0, 100)
        .map(([m]) => m);
      if (due.length) {
        const { status, body } = await fetchJson(RPC_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getMultipleAccounts', params: [due, { encoding: 'jsonParsed' }] }),
        }, rpcLimit);
        const at = Date.now();
        if (status === 200 && body && body.result) {
          body.result.value.forEach((acc, i) => {
            const f = facts.get(due[i]);
            if (f) f.mint = { data: parseMintAccount(acc), at, err: null };
          });
        } else {
          const err = `Solana network answered ${status}`;
          for (const m of due) { const f = facts.get(m); if (f) f.mint = { ...f.mint, at, err }; }
        }
      }
    } catch (err) {
      console.log('  creator-powers check error:', err.message);
    }
    await sleep(2000);
  }
}

// Holder spread — RugCheck's free report lists top holders and labels pool accounts.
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
  // Pool locks: for each trading pool, how much of its money the creator can't pull out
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
    insiders: (r.topHolders || []).filter((h) => h.insider).length,
    totalMarketLiquidity: r.totalMarketLiquidity ?? null,
    rugged: !!r.rugged,
    risks: (r.risks || []).map((x) => x.name),
  };
}

async function holdersLoop() {
  for (;;) {
    try {
      const next = pickNext('holders', getSettings().recheck.holdersMinutes * 60_000);
      if (!next) { await sleep(2000); continue; }
      const { status, body } = await fetchJson(`${RUGCHECK_URL}/${next.mint}/report`, {}, rugLimit);
      const at = Date.now();
      if (status === 200 && body) next.f.holders = { data: parseRugcheck(body), at, err: null };
      else next.f.holders = { ...next.f.holders, at, err: `RugCheck answered ${status}` };
    } catch (err) {
      console.log('  holder check error:', err.message);
      await sleep(2000);
    }
  }
}

// Sellable & market depth — ask Jupiter "if I sold $X of this token, how much SOL would I get?"
async function refreshSolPrice() {
  if (solUsd && Date.now() - solUsdAt < 60_000) return;
  const { status, body } = await fetchJson(`${JUP_QUOTE_URL}?inputMint=${SOL_MINT}&outputMint=${USDC_MINT}&amount=1000000000&slippageBps=50`, {}, jupLimit);
  if (status === 200 && body && body.outAmount) {
    solUsd = Number(body.outAmount) / 1e6;
    solUsdAt = Date.now();
  }
}

async function quoteLoop() {
  for (;;) {
    try {
      const s = getSettings();
      await refreshSolPrice();
      const next = pickNext('quote', s.recheck.tradeTestMinutes * 60_000);
      // Also re-test if the test trade size in settings changed.
      const changed = !next && [...facts.entries()].find(([, f]) =>
        f.quote.data && f.quote.data.tradeUsd !== s.depth.testTradeUsd);
      const target = next || (changed && { mint: changed[0], f: changed[1] });
      if (!target || !solUsd) { await sleep(2000); continue; }

      // Round-trip test: quote buying $X of the token with SOL, then quote selling
      // those exact tokens straight back. Needs no outside price, includes all fees.
      const { f, mint } = target;
      const tradeUsd = s.depth.testTradeUsd;
      if (mint === SOL_MINT) {
        f.quote = { data: { buyRoute: true, routeFound: true, roundTripLossPct: 0, tradeUsd }, at: Date.now(), err: null };
        continue;
      }
      const lamportsIn = Math.floor((tradeUsd / solUsd) * 1e9);
      const noRoute = (status, text) => status === 400 && /ROUTE|TRADABLE|NOT_FOUND/i.test(text);

      const buy = await fetchJson(`${JUP_QUOTE_URL}?inputMint=${SOL_MINT}&outputMint=${mint}&amount=${lamportsIn}&slippageBps=1000`, {}, jupLimit);
      if (noRoute(buy.status, buy.text)) {
        f.quote = { data: { buyRoute: false, routeFound: false, tradeUsd }, at: Date.now(), err: null };
        continue;
      }
      if (buy.status !== 200 || !buy.body || !buy.body.outAmount) {
        f.quote = { ...f.quote, at: Date.now(), err: `Jupiter answered ${buy.status}` };
        continue;
      }
      const sell = await fetchJson(`${JUP_QUOTE_URL}?inputMint=${mint}&outputMint=${SOL_MINT}&amount=${buy.body.outAmount}&slippageBps=1000`, {}, jupLimit);
      const at = Date.now();
      if (sell.status === 200 && sell.body && sell.body.outAmount) {
        const back = Number(sell.body.outAmount) / lamportsIn;
        f.quote = { data: { buyRoute: true, routeFound: true, gotBackUsd: back * tradeUsd, roundTripLossPct: Math.max(0, (1 - back) * 100), tradeUsd }, at, err: null };
      } else if (noRoute(sell.status, sell.text)) {
        f.quote = { data: { buyRoute: true, routeFound: false, tradeUsd }, at, err: null };
      } else {
        f.quote = { ...f.quote, at, err: `Jupiter answered ${sell.status}` };
      }
    } catch (err) {
      console.log('  sell-quote error:', err.message);
      await sleep(2000);
    }
  }
}

function start() {
  getSettings();
  mintLoop();
  holdersLoop();
  quoteLoop();
}

// ---------------- the PASS / FAIL decisions ----------------
const PASS = (reason) => ({ status: 'PASS', reason });
const FAIL = (reason) => ({ status: 'FAIL', reason });
const CHECKING = (reason) => ({ status: 'CHECKING', reason });
const money = (n) => '$' + Math.round(n).toLocaleString('en-US');
const p1 = (n) => n.toFixed(1) + '%';
const noData = (part, what) => part.err
  ? FAIL(`Couldn't get ${what} (${part.err}). Treated as unsafe until the next try.`)
  : CHECKING(`Getting ${what}…`);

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
  if (!d) return noData(f.mint, 'token rules');
  if (!q) return noData(f.quote, 'a test buy-and-sell quote');
  return PASS(`A test sell found a buyer (via Jupiter), with no sell blocks and a ${taxPct ? p1(taxPct) : '0%'} built-in tax. ${row.sells1h} sells happened in the last hour.`);
}

function checkHolders(f, s) {
  const h = f.holders.data;
  if (!h) return noData(f.holders, 'the holder list from RugCheck');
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
  const h = f.holders.data;
  if (!h || !h.markets || !h.markets.length) return null;
  let locked = 0;
  for (const m of h.markets) {
    // For the pool we're watching, also use GeckoTerminal's size (RugCheck's can lag for launch curves).
    const fromGecko = m.pubkey === f.row.pool ? ((f.row.liquidityUsd || 0) * m.lockedPct) / 100 : 0;
    locked += Math.max(m.lockedUsd, fromGecko);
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
  // Locked liquidity: could the creator pull the pool's money out (a "rug pull")?
  if (!f.holders.data) return noData(f.holders, 'pool lock info from RugCheck');
  const locked = lockedLiquidity(f);
  if (locked == null) return FAIL('Couldn\'t find any pool lock info, so we can\'t confirm the creator is unable to pull the money out.');
  const lockedShare = p1(Math.min(100, (locked / liquidity) * 100));
  const lockText = `${money(locked)} of the ${money(liquidity)} in its pools is locked (${lockedShare}), so the creator can't pull it out`;
  if (locked < lim.minLockedLiquidityUsd) {
    return FAIL(`Only ${money(locked)} of the ${money(liquidity)} in its pools is locked (${lockedShare}). The rest could be pulled out by whoever added it, leaving you unable to sell (a "rug pull"). You need at least ${money(lim.minLockedLiquidityUsd)} locked.`);
  }
  if (!q || q.tradeUsd !== lim.testTradeUsd) return f.quote.err && !q ? noData(f.quote, 'a test buy-and-sell quote') : CHECKING('Getting a test buy-and-sell quote…');
  if (!q.routeFound) return FAIL('No way to sell it right now, so you couldn\'t get out.');
  const test = `Buying ${money(lim.testTradeUsd)} and selling straight back would return about $${q.gotBackUsd.toFixed(2)} (a ${p1(q.roundTripLossPct)} loss to fees and price movement)`;
  if (q.roundTripLossPct > lim.maxRoundTripLossPercent) {
    return FAIL(`${test}. Your limit is ${lim.maxRoundTripLossPercent}%. ${lockText}.`);
  }
  return PASS(`${lockText}. ${test}.`);
}

function judge(row) {
  const s = getSettings();
  const f = facts.get(row.token);
  if (!f) return { overall: 'CHECKING', checks: {} };
  const checks = {
    sellable: checkSellable(f, s),
    creator: checkCreator(f),
    holders: checkHolders(f, s),
    depth: checkDepth(f, s),
  };
  const statuses = Object.values(checks).map((c) => c.status);
  const overall = statuses.includes('FAIL') ? 'FAIL' : statuses.includes('CHECKING') ? 'CHECKING' : 'PASS';
  const extra = f.holders.data ? { totalHolders: f.holders.data.totalHolders, rugcheckRisks: f.holders.data.risks } : {};
  return { overall, checks, ...extra };
}

module.exports = { start, track, judge, getSettings };
