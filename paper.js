// Stage 3: the PAPER TRADING engine. Pretend trades only — no wallet, no real money,
// nothing is ever signed or sent. Prices come from real Jupiter quotes ("if I sold
// exactly this many tokens right now, how much would I get?"), so exchange fees and
// the price movement our own trade would cause are included automatically. On top
// of that, every buy and sell pays an estimated network fee and extra slippage.
//
// Several versions run side by side, each with its own pretend wallet. Two tiers:
//  - CANDIDATE versions (A-D in settings.js, plus any the Lab promotes) keep every safety
//    rule in CLAUDE.md: stop-loss, 10% daily loss stop, 25% total shutdown, 1-3% trades, max 3 open.
//  - EXPLORE versions (added by the Lab, listed in data/lab-versions.json, see lab-versions.js)
//    are pretend money only and can never lead to real money. They have no daily loss stop,
//    up to 10 open trades, and restart with a fresh $100 after a 25% loss (recorded).
//    Scam checks, stop-losses and the 1-3% trade size stay on for them too.
//
// Everything is saved to data/paper-state.json after every change (and every trade
// is also appended to data/trade-log.jsonl), so nothing is lost if the laptop restarts.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const checks = require('./checks');
const feed = require('./feed');
const net = require('./net');
const labVersions = require('./lab-versions');
const rules = require('./rules');
const safeFile = require('./safe-file');
const system = require('./system-events');
const { AsyncLocalStorage } = require('async_hooks');

const DATA_DIR = process.env.BOT_DATA_DIR || path.join(__dirname, 'data'); // tests use their own folder
const STATE_FILE = path.join(DATA_DIR, 'paper-state.json');
const LOG_FILE = path.join(DATA_DIR, 'trade-log.jsonl');
const PRICE_FRESH_MS = 60_000;
// If the SOL price is older than this, ALL trading pauses (no buys, no sells): every dollar
// figure depends on it, so trading on an old one would mean buying/selling at a wrong price.
const SOL_PRICE_MAX_AGE_MS = 2 * 60_000;

// Hard limits from CLAUDE.md. Settings may be stricter, never looser.
const MAX_TRADE_PERCENT = 3;
const MAX_DAILY_LOSS_PERCENT = 10;
const MAX_TOTAL_LOSS_PERCENT = 25;

// After the internet comes back: no new buys for at least this long, AND until every open
// trade, the SOL price and the token list have fresh data from after the reconnect.
const BUY_BLOCK_AFTER_RECONNECT_MS = 5 * 60_000;
// Sells within this time after the bot was blind (offline / not running) get a note saying so.
const BLIND_NOTE_MS = 5 * 60_000;

let state = null;
const prices = {}; // token -> { usdPerRaw, at, noRoute, err }
const engine = { lastTickAt: null, lastError: null, lastErrorAt: null, solUsd: null, solUsdAt: null, paused: false, warnings: [], watched: 0, passingChecks: 0, signalGroups: [],
  reconnect: null, // { at, until } after the internet came back, until buying is allowed again
  listAt: null,    // when the token list used for buy signals was really fetched
};
const loopErrors = { price: null, scan: null };
const solFresh = () => { const at = checks.solPriceAt(); return !!at && Date.now() - at < SOL_PRICE_MAX_AGE_MS; };

// ---------------- small helpers ----------------
const money = (n) => (n < 0 ? '-$' : '$') + Math.abs(n).toFixed(2);
const pctText = (n) => (n > 0 ? '+' : '') + n.toFixed(1) + '%';
const today = () => new Date().toLocaleDateString('en-CA'); // YYYY-MM-DD in local time
const newId = () => crypto.randomBytes(5).toString('hex');

// Versions added by the Lab (data/lab-versions.json), checked again here so a broken or
// unsafe entry is skipped instead of traded. Re-read automatically when the file changes.
const labWarned = new Set();
function labWarn(msg) { if (!labWarned.has(msg)) { labWarned.add(msg); net.log('Lab versions: ' + msg); } }
let labCache = { file: null, handKeys: '', ex: '', out: null };
function labPlans(p, ex) {
  let file;
  try { file = labVersions.read(); } catch (err) { labWarn(err.message + ' (using only the versions in settings.js)'); file = { versions: [] }; }
  const handKeys = Object.keys(p.versions).join(',');
  const exKey = JSON.stringify(ex);
  if (labCache.file === file && labCache.handKeys === handKeys && labCache.ex === exKey) return labCache.out;
  const plans = {};
  const info = {};
  let exploreCount = 0;
  for (const d of file.versions) {
    if (!d || typeof d.key !== 'string' || !/^[A-Z]+$/.test(d.key)) { labWarn('skipped an entry without a proper version letter'); continue; }
    if (p.versions[d.key]) { labWarn(`version ${d.key} is also in settings.js; the settings.js one is used`); continue; }
    if (d.tier !== 'explore' && d.tier !== 'candidate') { labWarn(`version ${d.key} has an unknown tier "${d.tier}", skipped`); continue; }
    const { plan, error } = labVersions.cleanPlan(d.plan);
    if (error) { labWarn(`version ${d.key} skipped: ${error}`); continue; }
    const retired = d.status !== 'active';
    if (!retired && d.tier === 'explore' && ++exploreCount > ex.maxVersions) { labWarn(`version ${d.key} skipped: more than ${ex.maxVersions} Explore versions`); continue; }
    plans[d.key] = plan;
    info[d.key] = { tier: d.tier, retired, retiredReason: d.retiredReason || null, retiredAt: d.retiredAt || null,
      createdAt: d.createdAt || null, reason: d.reason || '', promotedFrom: d.promotedFrom || null };
  }
  labCache = { file, handKeys, ex: exKey, out: { plans, info } };
  return labCache.out;
}

function paperSettings() {
  const p = checks.getSettings().paper;
  const explore = labVersions.exploreLimits(p.explore);
  const { plans, info } = labPlans(p, explore);
  // Enforce the CLAUDE.md risk rules no matter what settings.js says.
  const num = (v, fallback) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : fallback);
  return {
    ...p,
    versions: { ...p.versions, ...plans }, // A-D keep their own objects, so their rule fingerprints don't change
    lab: info,                             // key -> { tier, retired, ... } for Lab versions only
    explore,
    stopLossPercent: Math.min(num(p.stopLossPercent, 20), 100),
    maxOpenTrades: Math.max(0, Math.floor(num(p.maxOpenTrades, 3))),
    dailyLossStopPercent: Math.min(num(p.dailyLossStopPercent, MAX_DAILY_LOSS_PERCENT), MAX_DAILY_LOSS_PERCENT),
    totalLossShutdownPercent: Math.min(num(p.totalLossShutdownPercent, MAX_TOTAL_LOSS_PERCENT), MAX_TOTAL_LOSS_PERCENT),
    priceCheckSeconds: net.lowDataMode()
      ? Math.max(5, num(net.cfg().lowData.priceCheckSeconds, 15))
      : Math.max(5, num(p.priceCheckSeconds, 10)),
  };
}

// Tier helpers. Everything not added by the Lab (A-D) is a Candidate.
const tierOf = (s, key) => (s.lab[key] ? s.lab[key].tier : 'candidate');
const isExplore = (s, key) => tierOf(s, key) === 'explore';
const isRetired = (s, key) => !!(s.lab[key] && s.lab[key].retired);
const maxOpenFor = (s, key) => (isExplore(s, key) ? s.explore.maxOpenTrades : s.maxOpenTrades);
const startUsdFor = (s, key) => (isExplore(s, key) ? s.explore.startingWalletUsd : s.startingWalletUsd);
const exploreEnded = (s) => today() > s.explore.endDate;

// Buy rule for a version: its own "entry" if it has one (D), otherwise the shared one (A, B, C).
const entryFor = (s, key) => (s.versions[key] && s.versions[key].entry) || s.entry;
// Stop-loss for a version: its own if set (D), otherwise the shared one. Always on, max 100%.
function stopLossFor(s, plan) {
  const n = Number(plan.stopLossPercent);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 100) : s.stopLossPercent;
}

// A short fingerprint of the trading rules. Every trade records it, so later we can
// tell apart trades made BEFORE a settings change from "unseen" trades made after it.
function rulesId(s, versionKey) {
  const scam = checks.getSettings();
  if (s.lab[versionKey]) { // Lab versions: their own plan plus the limits of their tier
    const plan = s.versions[versionKey];
    const limits = isExplore(s, versionKey)
      ? ['explore', s.explore.maxOpenTrades, s.explore.restartAfterLossPercent]
      : ['candidate', s.maxOpenTrades, s.dailyLossStopPercent, s.totalLossShutdownPercent];
    const labJson = JSON.stringify([plan, plan.sizing ? null : s.sizing, s.costs, limits, scam.sellable, scam.holders, scam.depth]);
    return crypto.createHash('sha1').update(labJson).digest('hex').slice(0, 8);
  }
  const json = JSON.stringify([s.entry, s.sizing, s.stopLossPercent, s.costs, s.versions[versionKey],
    scam.sellable, scam.holders, scam.depth]);
  return crypto.createHash('sha1').update(json).digest('hex').slice(0, 8);
}

// ---------------- saving & loading ----------------
function freshVersion(startUsd, tier) {
  const v = {
    cash: startUsd, baselineUsd: startUsd, status: 'running', shutdownReason: null,
    day: today(), dayStartEquity: startUsd, dailyStopped: false,
    positions: [], closed: [], events: [], lastSold: {},
  };
  if (tier) { v.tier = tier; v.firstStartUsd = startUsd; v.restarts = []; } // Lab versions only (A-D stay as they were)
  return v;
}

function load() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const r = safeFile.readJsonSafe(STATE_FILE); // damaged or missing: yesterday's spare copy is used
  if (r.problem && fs.existsSync(STATE_FILE)) {
    const broken = STATE_FILE.replace('.json', `.broken-${Date.now()}.json`);
    try { fs.renameSync(STATE_FILE, broken); } catch { /* keep going */ }
    net.log(`Paper trading: the saved file was damaged (kept as ${path.basename(broken)}). ${r.data ? "Using yesterday's spare copy." : 'Started fresh.'} (Every trade is also in data/trade-log.jsonl.)`);
  }
  state = r.data && r.data.versions ? r.data : null;
  if (state) net.log(`Paper trading: loaded saved trades from ${r.from === 'spare' ? "yesterday's spare copy (data/spares)" : 'data/paper-state.json'}`);
  if (!state) state = { createdAt: new Date().toISOString(), emergencyStop: false, versions: {} };
  ensureVersions(paperSettings());
  save();
}

// Crash-proof saving (safe-file.js): the file is always the complete old or the complete new
// version, and yesterday's copy is kept in data/spares. Disk full: the old file stays as it was.
let saveProblem = null;
function save() {
  try {
    safeFile.writeAtomic(STATE_FILE, JSON.stringify(state, null, 1));
    if (saveProblem) { net.log('Paper trading: saving works again.'); saveProblem = null; }
  } catch (e) {
    if (!saveProblem) { net.log(`Paper trading: could not save (${e.message}). The last saved version is kept; it keeps trying.`); system.event('save', `Could not save the paper trades: ${e.message}. The last saved version is kept.`); }
    saveProblem = e.message;
  }
}

function logEvent(v, key, event) {
  const e = { time: new Date().toISOString(), ...event };
  v.events.push(e);
  try { fs.appendFileSync(LOG_FILE, JSON.stringify({ version: key, ...e }) + '\n'); } catch { /* the main file still has it */ }
}

// ---------------- valuing what we hold ----------------
function remainingCost(pos) {
  return pos.spentUsd * (Number(pos.rawAmount) / Number(pos.rawBought));
}

// What the position would bring in if sold now, after all costs.
function valueOf(pos, s) {
  const p = prices[pos.token];
  if (p && p.noRoute) return { usd: 0, noBuyer: true };
  if (!p || p.usdPerRaw == null) return { usd: remainingCost(pos), pending: true };
  const gross = Number(pos.rawAmount) * p.usdPerRaw;
  return { usd: Math.max(0, gross * (1 - s.costs.extraSlippagePercent / 100) - s.costs.networkFeeUsd), fresh: Date.now() - p.at < PRICE_FRESH_MS, priceAt: p.at };
}

function equityOf(v, s) {
  return v.cash + v.positions.reduce((sum, pos) => sum + valueOf(pos, s).usd, 0);
}

// One quote per token we hold (for the biggest amount held), used to value every position in it.
// Tokens with the OLDEST price go first, 3 at a time, and no new quote is started after
// `untilMs`: on a very bad connection some tokens wait for the next step (they keep their old,
// time-marked price and are never sold at it), but the step always finishes in time.
const PRICE_PARALLEL = 3;
async function updatePrices(solUsd, untilMs = Infinity) {
  const held = {};
  for (const v of Object.values(state.versions)) {
    for (const pos of v.positions) {
      const amt = BigInt(pos.rawAmount);
      if (!held[pos.token] || amt > held[pos.token]) held[pos.token] = amt;
    }
  }
  for (const t of Object.keys(prices)) if (!held[t]) delete prices[t];
  await checks.prefetchBackupPrices(Object.keys(held)); // Jupiter down: one DexScreener request for many tokens
  const lastTry = (t) => { const p = prices[t]; return p ? Math.max(p.at || 0, p.errAt || 0) : 0; };
  const todo = Object.entries(held).filter(([, amt]) => amt > 0n).sort((a, b) => lastTry(a[0]) - lastTry(b[0]));
  const worker = async () => {
    while (todo.length) {
      if (net.isOffline() || stale() || Date.now() > untilMs) return; // keep the old prices (marked with their time); they are never sold at
      const [token, amt] = todo.shift();
      // Jupiter quote, or (only while Jupiter is down) a DexScreener estimate. Top priority.
      const q = await checks.sellQuote(token, amt.toString());
      if (stale()) return;
      if (q.noRoute) prices[token] = { usdPerRaw: null, noRoute: true, at: Date.now(), src: q.source };
      else if (q.err) prices[token] = { ...(prices[token] || {}), err: q.err, errAt: Date.now() };
      else prices[token] = { usdPerRaw: (Number(q.outAmount) / 1e9) * solUsd / Number(amt), at: Date.now(), src: q.source };
    }
  };
  await Promise.all(Array.from({ length: Math.min(PRICE_PARALLEL, todo.length) }, worker));
}

// ---------------- pretend buy & sell ----------------
async function paperBuy(v, key, sig, sizePct, sizeReason, equity, s, solUsd) {
  if (!solFresh()) return; // never buy on an out-of-date SOL price
  const sizeUsd = equity * (sizePct / 100);
  if (sizeUsd > v.cash) return;
  const intoSwap = sizeUsd - s.costs.networkFeeUsd;
  if (intoSwap <= 0) return;
  const lamports = Math.floor((intoSwap / solUsd) * 1e9);
  const q = await checks.jupiterQuote(checks.SOL_MINT, sig.row.token, String(lamports), 1);
  if (!q.outAmount) return; // no quote right now; it will be tried again next round
  if (stale()) return; // this loop was replaced by the watchdog while it waited: it must not trade
  // Things may have changed while we waited for the quote (emergency stop, loss limit, internet down).
  if (buyBlockReason(v, key, s) || v.positions.length >= maxOpenFor(s, key) || sizeUsd > v.cash) return;
  const slip = s.costs.extraSlippagePercent / 100;
  const raw = (BigInt(q.outAmount) * BigInt(Math.round((1 - slip) * 1e6))) / 1_000_000n;
  if (raw <= 0n) return;
  const rt = checks.roundTripLossPct(sig.row.token) || 0;
  const costUsd = s.costs.networkFeeUsd + intoSwap * slip + intoSwap * (rt / 2 / 100);
  const pos = {
    id: newId(), token: sig.row.token, symbol: sig.row.symbol, name: sig.row.name, pool: sig.row.pool,
    boughtAt: new Date().toISOString(), spentUsd: sizeUsd, sizePercent: sizePct,
    rawBought: raw.toString(), rawAmount: raw.toString(), costUsd, receivedUsd: 0,
    peakValuePerRaw: null, firstTargetDone: false, sells: [], rulesId: rulesId(s, key),
    buyReason: `${sig.reason} ${sizeReason}`,
  };
  v.cash -= sizeUsd;
  v.positions.push(pos);
  logEvent(v, key, {
    type: 'BUY', symbol: pos.symbol, token: pos.token, usd: sizeUsd, costUsd,
    reason: `${pos.buyReason} Estimated costs ≈ ${money(costUsd)} (network fee, exchange fee, price movement).`,
  });
}

// Sell `fraction` (0-1) of a position. Returns true if it went through.
async function paperSell(v, key, pos, fraction, reason, s, solUsd) {
  const held = BigInt(pos.rawAmount);
  const amount = fraction >= 1 ? held : (held * BigInt(Math.round(fraction * 1e6))) / 1_000_000n;
  if (amount <= 0n) return false;
  if (!solFresh()) return false; // never "sell" at an out-of-date SOL price; try again when it is back
  if (stale()) return false;
  const q = await checks.sellQuote(pos.token, amount.toString()); // Jupiter, or the DexScreener backup while Jupiter is down
  if (stale()) return false; // this loop was replaced by the watchdog while it waited: it must not trade
  if (!q.outAmount) {
    // Can't sell right now. Note it once, then keep trying every round.
    if (!pos.sellProblemNoted) {
      pos.sellProblemNoted = true;
      logEvent(v, key, { type: 'INFO', symbol: pos.symbol, token: pos.token,
        reason: `Wanted to sell (${reason}) but ${q.noRoute ? 'no exchange would buy it right now' : 'could not get a price (' + q.err + ')'}. Will keep trying every few seconds.` });
    }
    return false;
  }
  pos.sellProblemNoted = false;
  const note = blindNote(pos);
  if (note) reason = `${reason} ${note}`;
  if (q.source === 'dexscreener') reason = `${reason} (Jupiter was not working, so this pretend sell used DexScreener's pool price as a backup, estimated with ${q.impactPct.toFixed(1)}% price movement and a 1% exchange fee.)`;
  const gross = (Number(q.outAmount) / 1e9) * solUsd;
  const slip = s.costs.extraSlippagePercent / 100;
  const rt = checks.roundTripLossPct(pos.token) || 0;
  const received = Math.max(0, gross * (1 - slip) - s.costs.networkFeeUsd);
  const costUsd = s.costs.networkFeeUsd + gross * slip + gross * (rt / 2 / 100);
  const costShare = pos.spentUsd * (Number(amount) / Number(pos.rawBought));
  const profit = received - costShare;
  pos.rawAmount = (held - amount).toString();
  pos.receivedUsd += received;
  pos.costUsd += costUsd;
  pos.sells.push({ time: new Date().toISOString(), usd: received, reason });
  v.cash += received;
  logEvent(v, key, {
    type: 'SELL', symbol: pos.symbol, token: pos.token, usd: received, profitUsd: profit, costUsd,
    reason: `${reason} Sold ${fraction >= 1 ? 'all remaining' : Math.round(fraction * 100) + '%'} for ${money(received)} (${profit >= 0 ? 'profit' : 'loss'} on this part: ${money(profit)}, after estimated costs ≈ ${money(costUsd)}).`,
  });
  if (BigInt(pos.rawAmount) <= 0n) {
    v.positions = v.positions.filter((p) => p !== pos);
    const totalProfit = pos.receivedUsd - pos.spentUsd;
    v.closed.push({ ...pos, closedAt: new Date().toISOString(), profitUsd: totalProfit, profitPct: (totalProfit / pos.spentUsd) * 100 });
    v.lastSold[pos.token] = Date.now();
  }
  return true;
}

// ---------------- selling rules ----------------
async function checkExits(v, key, s, solUsd) {
  if (stale()) return;
  const plan = s.versions[key] || {};
  const stopLoss = stopLossFor(s, plan);
  for (const pos of [...v.positions]) {
    const val = valueOf(pos, s);
    if (val.pending || (!val.fresh && !val.noBuyer)) continue; // wait for a fresh price
    const cost = remainingCost(pos);
    const pct = ((val.usd - cost) / cost) * 100;
    const perRaw = val.usd / Number(pos.rawAmount);
    if (pos.peakValuePerRaw == null || perRaw > pos.peakValuePerRaw) pos.peakValuePerRaw = perRaw;

    if (pct <= -stopLoss) {
      await paperSell(v, key, pos, 1, `Stop-loss: the trade was at ${pctText(pct)} (limit −${stopLoss}%).`, s, solUsd);
      continue;
    }
    if (plan.takeProfitPercent != null && pct >= plan.takeProfitPercent) {
      await paperSell(v, key, pos, 1, `Take profit: the trade reached ${pctText(pct)} (target +${plan.takeProfitPercent}%).`, s, solUsd);
      continue;
    }
    if (plan.firstTargetPercent != null) {
      if (!pos.firstTargetDone && pct >= plan.firstTargetPercent) {
        const ok = await paperSell(v, key, pos, plan.firstSellFraction ?? 0.5,
          `First target: the trade reached ${pctText(pct)} (target +${plan.firstTargetPercent}%).`, s, solUsd);
        if (ok) pos.firstTargetDone = true;
        continue;
      }
      if (pos.firstTargetDone && pct >= plan.secondTargetPercent) {
        await paperSell(v, key, pos, 1, `Second target: the rest reached ${pctText(pct)} (target +${plan.secondTargetPercent}%).`, s, solUsd);
        continue;
      }
    }
    // Staged targets (version D): sell a set share of the ORIGINAL position at each target, one at a time.
    const targets = Array.isArray(plan.targets) ? plan.targets : [];
    const done = pos.targetsDone || 0;
    if (done < targets.length && pct >= targets[done].atPercent) {
      const t = targets[done];
      const fraction = Math.min(1, (Number(pos.rawBought) * (t.sellPercentOfOriginal / 100)) / Number(pos.rawAmount));
      const ok = await paperSell(v, key, pos, fraction,
        `Target ${done + 1}: the trade reached ${pctText(pct)} (target +${t.atPercent}%), selling ${t.sellPercentOfOriginal}% of the original amount.`, s, solUsd);
      if (ok) pos.targetsDone = done + 1;
      continue;
    }
    // Trailing sell: only switched on once the trade has been up at least trailingStartPercent
    // (C), or once all staged targets are done (D). Until then, only the stop-loss protects it.
    const trailingReady = !plan.trailingAfterTargets || done >= targets.length;
    if (plan.trailingDropPercent != null && pos.peakValuePerRaw > 0 && trailingReady) {
      const peakPct = ((pos.peakValuePerRaw * Number(pos.rawAmount) - cost) / cost) * 100;
      const drop = (1 - perRaw / pos.peakValuePerRaw) * 100;
      if (plan.trailingAfterTargets && drop >= plan.trailingDropPercent) {
        await paperSell(v, key, pos, 1, `Trailing stop: the rest dropped ${drop.toFixed(1)}% from its best point (best was ${pctText(peakPct)}, now ${pctText(pct)}; limit ${plan.trailingDropPercent}% drop, active after all targets were reached).`, s, solUsd);
      } else if (!plan.trailingAfterTargets && peakPct >= (plan.trailingStartPercent || 0) && drop >= plan.trailingDropPercent) {
        await paperSell(v, key, pos, 1, `Trailing stop: dropped ${drop.toFixed(1)}% from its best point (best was ${pctText(peakPct)}, now ${pctText(pct)}; limit ${plan.trailingDropPercent}% drop, active since it passed +${plan.trailingStartPercent || 0}%).`, s, solUsd);
      }
    }
  }
}

// ---------------- poor internet: being "blind" ----------------
// While the internet is down (or the bot was not running), open trades can't be watched.
// Each open trade remembers that, and a sell soon after gets a note in its reason.
function markBlind(kind, from, to) {
  for (const v of Object.values(state.versions)) {
    for (const pos of v.positions) {
      if (!pos.blind || pos.blind.to) pos.blind = { kind, from, to: to || null };
      else if (to) pos.blind.to = to;
    }
  }
}
function blindNote(pos) {
  const b = pos.blind;
  if (!b || !b.to) return '';
  if (Date.now() - b.to > BLIND_NOTE_MS) { delete pos.blind; return ''; }
  const what = b.kind === 'bot-off' ? 'the bot was not running' : 'the bot was offline (no internet)';
  return `Note: ${what} from ${net.stamp(b.from)} to ${net.stamp(b.to)} (${net.duration(b.to - b.from)}), so it could not watch this trade then; this sell uses the real price after it came back.`;
}

// Why buying is not allowed right now because of the connection (or null if it is).
function connectionBuyBlock() {
  if (net.isOffline()) return 'the internet is down';
  const r = engine.reconnect;
  if (!r) return null;
  const now = Date.now();
  const allFresh = checks.solPriceAt() > r.at
    && engine.listAt > r.at
    && Object.values(state.versions).every((v) => v.positions.every((pos) => {
      const p = prices[pos.token];
      return p && p.at > r.at;
    }));
  if (now >= r.until && allFresh) {
    engine.reconnect = null;
    net.log('Buying allowed again: 5 minutes have passed since the internet came back and all prices are fresh.');
    for (const [key, v] of Object.entries(state.versions)) {
      logEvent(v, key, { type: 'INFO', reason: 'Buying allowed again: 5 minutes have passed since the internet came back, and every open trade, the SOL price and the token list have fresh data.' });
    }
    return null;
  }
  const waits = [];
  if (now < r.until) waits.push(`until ${net.stamp(r.until)} (5 minutes after the internet came back)`);
  if (!allFresh) waits.push('until fresh prices arrive for everything');
  return `the internet just came back: no buys ${waits.join(' and ')}`;
}

// Every reason a version may not buy right now, or null if it may.
function buyBlockReason(v, key, s) {
  if (state.emergencyStop) return 'emergency stop';
  if (checks.jupiterDown()) return 'Jupiter is not working (new buys need a real Jupiter quote; open trades use the backup prices)';
  if (isRetired(s, key)) return 'switched off';
  if (v.status === 'restarting') return 'restarting after a big loss';
  if (v.status !== 'running') return 'shut down';
  if (v.dailyStopped) return 'daily loss limit';
  if (isExplore(s, key) && exploreEnded(s)) return 'the Explore testing period has ended';
  return connectionBuyBlock();
}

net.onConnectionChange((kind, info) => {
  if (!state) return;
  if (kind === 'offline') {
    markBlind('internet', info.since, null);
    for (const [key, v] of Object.entries(state.versions)) {
      logEvent(v, key, { type: 'INFO', reason: `OFFLINE: the internet looks down since ${net.stamp(info.since)}. No buys. Open trades are not sold at old prices; their stop-loss and selling rules run again at the real price as soon as the internet is back.` });
    }
  } else {
    const now = Date.now();
    markBlind('internet', info.start, info.end);
    engine.reconnect = { at: now, until: now + BUY_BLOCK_AFTER_RECONNECT_MS };
    for (const [key, v] of Object.entries(state.versions)) {
      logEvent(v, key, { type: 'INFO', reason: `Internet is back. It was down from ${net.stamp(info.start)} to ${net.stamp(info.end)} (${net.duration(info.end - info.start)}). Open trades are re-priced first and their normal stop-loss and selling rules apply at the real price. No new buys until ${net.stamp(engine.reconnect.until)} and until fresh prices are back for everything.` });
    }
  }
  save();
});

// Low data mode: scam checks are only run on tokens that could become a buy soon,
// i.e. that roughly (with a wide margin) meet at least one version's buy rule.
function possibleBuy(row) {
  const s = paperSettings();
  const ratio = row.buys1h / Math.max(1, row.sells1h);
  const mcap = marketCapOf(row);
  return Object.keys(s.versions).some((key) => {
    if (isRetired(s, key)) return false;
    const e = entryFor(s, key);
    if (e.requireGraduatedFromPumpFun) {
      const g = checks.pumpFunGraduation(row);
      if (!g.graduated && g.why !== 'no launch info from Jupiter yet') return false;
    }
    return row.change1h != null
      && (row.volume1h || 0) >= (e.minVolume1hUsd || 0) * 0.5
      && (e.minLiquidityUsd == null || (row.liquidityUsd || 0) >= e.minLiquidityUsd * 0.5)
      && ratio >= Math.min(1, e.minBuySellRatio || 0)
      && (e.minChange1hPercent == null || row.change1h >= e.minChange1hPercent * 0.5)
      && (e.maxChange1hPercent == null || row.change1h <= e.maxChange1hPercent * 1.5 + 10)
      && (e.minMarketCapUsd == null || mcap >= e.minMarketCapUsd * 0.5)
      && (e.maxMarketCapUsd == null || mcap <= e.maxMarketCapUsd * 1.5);
  });
}
checks.setInterestFilter(possibleBuy);

// ---------------- safety rules ----------------
// True when every open trade has a real, recent price (or a real "no buyer" answer).
function allPricesFresh(v, s) {
  return v.positions.every((pos) => { const val = valueOf(pos, s); return val.noBuyer || (!val.pending && val.fresh); });
}

// Explore restarts: if a coin has had no buyer at all for this long during a restart,
// it is written off as worth $0 so the restart isn't blocked forever.
const WRITE_OFF_AFTER_MS = 10 * 60_000;

// A version the Lab switched off: no buys, sell what is left at the real price, then it is hidden.
async function retireVersion(v, key, s, solUsd) {
  if (v.status !== 'retired') {
    v.status = 'retired';
    logEvent(v, key, { type: 'INFO', reason: `SWITCHED OFF by the Lab: ${s.lab[key].retiredReason || 'no reason given.'} No more buys; open trades are sold now at the real price.` });
  }
  for (const pos of [...v.positions]) await paperSell(v, key, pos, 1, 'Switched off by the Lab: selling everything.', s, solUsd);
}

function writeOff(v, key, pos) {
  v.positions = v.positions.filter((p) => p !== pos);
  const lostUsd = remainingCost(pos);
  const totalProfit = pos.receivedUsd - pos.spentUsd;
  v.closed.push({ ...pos, rawAmount: '0', writtenOff: true, closedAt: new Date().toISOString(), profitUsd: totalProfit, profitPct: (totalProfit / pos.spentUsd) * 100 });
  v.lastSold[pos.token] = Date.now();
  logEvent(v, key, { type: 'SELL', symbol: pos.symbol, token: pos.token, usd: 0, profitUsd: -lostUsd, costUsd: 0,
    reason: `Written off during the restart: no exchange would buy ${pos.symbol} for ${WRITE_OFF_AFTER_MS / 60_000} minutes, so it is counted as worth $0 (loss ${money(-lostUsd)}).` });
}

// Explore versions only: after a big loss, sell everything, then start again with a fresh wallet.
// (No daily loss stop and no total shutdown for them. Stop-losses still apply to every trade.)
async function checkExploreRisk(v, key, s, solUsd, equity, fresh) {
  const ex = s.explore;
  if (fresh && v.day !== today()) { v.day = today(); v.dayStartEquity = equity; } // only shown on the page
  if (fresh && v.status === 'running' && equity <= v.baselineUsd * (1 - ex.restartAfterLossPercent / 100)) {
    const lossPct = 100 - (equity / v.baselineUsd) * 100;
    v.status = 'restarting';
    v.restartPending = { at: new Date().toISOString(), valueBeforeUsd: equity, lossPercent: lossPct, baselineUsd: v.baselineUsd };
    logEvent(v, key, { type: 'INFO', reason: `Lost ${lossPct.toFixed(1)}% (restart line ${ex.restartAfterLossPercent}%): wallet value ${money(equity)} vs ${money(v.baselineUsd)}. Explore version: selling everything, then starting again with a fresh ${money(ex.startingWalletUsd)} (pretend money).` });
  }
  if (v.status !== 'restarting') return;
  const since = Date.parse(v.restartPending.at);
  for (const pos of [...v.positions]) {
    if (valueOf(pos, s).noBuyer && Date.now() - since >= WRITE_OFF_AFTER_MS) { writeOff(v, key, pos); continue; }
    await paperSell(v, key, pos, 1, `Restart: the ${ex.restartAfterLossPercent}% loss line was reached, selling everything first.`, s, solUsd);
  }
  if (v.positions.length) return; // still selling; try again next round
  if (!Array.isArray(v.restarts)) v.restarts = [];
  const start = ex.startingWalletUsd;
  const r = {
    number: v.restarts.length + 1, at: new Date().toISOString(), lossSeenAt: v.restartPending.at,
    lossPercent: v.restartPending.lossPercent, valueBeforeUsd: v.restartPending.valueBeforeUsd,
    baselineUsd: v.restartPending.baselineUsd, cashLeftUsd: v.cash, topUpUsd: start - v.cash, newWalletUsd: start,
    closedTradesBefore: v.closed.length,
  };
  v.restarts.push(r);
  v.cash = start;
  v.baselineUsd = start;
  v.day = today();
  v.dayStartEquity = start;
  v.status = 'running';
  delete v.restartPending;
  logEvent(v, key, { type: 'RESTART', usd: start, restart: r,
    reason: `RESTART #${r.number}: everything sold, ${money(r.cashLeftUsd)} was left of ${money(r.baselineUsd)} (lost ${r.lossPercent.toFixed(1)}%). Starting again with a fresh ${money(start)} of pretend money. Earlier trades stay in the history.` });
}

async function checkRisk(v, key, s, solUsd) {
  if (stale()) return;
  if (isRetired(s, key)) return retireVersion(v, key, s, solUsd);
  const equity = equityOf(v, s);
  // Loss limits are only judged on real, recent prices, never on old or guessed ones.
  const fresh = allPricesFresh(v, s);
  if (isExplore(s, key)) return checkExploreRisk(v, key, s, solUsd, equity, fresh);
  if (fresh && v.day !== today()) {
    v.day = today();
    v.dayStartEquity = equity;
    if (v.dailyStopped) logEvent(v, key, { type: 'INFO', reason: 'New day: the daily loss limit has reset, buying is allowed again.' });
    v.dailyStopped = false;
  }
  if (fresh && v.status === 'running' && equity <= v.baselineUsd * (1 - s.totalLossShutdownPercent / 100)) {
    v.status = 'shutdown';
    v.shutdownReason = `Total loss reached ${(100 - (equity / v.baselineUsd) * 100).toFixed(1)}% (limit ${s.totalLossShutdownPercent}%): wallet value ${money(equity)} vs ${money(v.baselineUsd)}.`;
    logEvent(v, key, { type: 'INFO', reason: `SHUT DOWN. ${v.shutdownReason} Selling everything. This version stays off until you restart it.` });
  }
  if (v.status === 'shutdown') {
    for (const pos of [...v.positions]) await paperSell(v, key, pos, 1, 'Shutdown: total loss limit reached, selling everything.', s, solUsd);
    return;
  }
  if (fresh && !v.dailyStopped && equity <= v.dayStartEquity * (1 - s.dailyLossStopPercent / 100)) {
    v.dailyStopped = true;
    logEvent(v, key, { type: 'INFO', reason: `Daily loss limit: down ${(100 - (equity / v.dayStartEquity) * 100).toFixed(1)}% today (limit ${s.dailyLossStopPercent}%). No new buys until tomorrow. Open trades still have their stop-loss and targets.` });
  }
}

// ---------------- buy signals ----------------
// Rows that pass all 4 scam checks (and are meme coins). Shared by every version.
function safeRows(rows) {
  const out = rows.filter((row) => row.token && !checks.nonMemeReason(row) && checks.judge(row).overall === 'PASS');
  engine.passingChecks = out.length;
  return out;
}

// Market cap: GeckoTerminal's market cap, or its fully-diluted value when that's missing
// (for pump.fun coins the two are nearly the same: almost all tokens are in circulation).
const marketCapOf = (row) => (row.marketCapUsd != null ? row.marketCapUsd : row.fdvUsd);

// Buy signals for one set of buy rules (e). Limits left out (null) are not checked.
function findSignals(rows, e) {
  const best = new Map();
  for (const row of rows) {
    const ratio = row.buys1h / Math.max(1, row.sells1h);
    const pace = row.volume1h > 0 ? (row.volume5m * 12) / row.volume1h : 0;
    // Same check as the Lab uses when it tests rules on Recorder data (rules.js).
    const f = rules.featuresOfRow(row, e.requireGraduatedFromPumpFun ? checks.pumpFunGraduation(row).graduated : null);
    if (!rules.entryCheck(f, e)) continue;
    const mcap = marketCapOf(row);
    let extra = '';
    if (e.requireGraduatedFromPumpFun) {
      const g = checks.pumpFunGraduation(row);
      if (!g.graduated) continue;
      extra = `Graduated from the pump.fun launch curve${g.graduatedAt ? ' on ' + g.graduatedAt.slice(0, 10) : ''}, now trading in a full ${g.dex} pool. `;
    }
    if (e.minMarketCapUsd != null || e.maxMarketCapUsd != null) extra += `Market cap about ${Math.round(mcap).toLocaleString('en-US')}. `;
    const prev = best.get(row.token);
    if (prev && prev.row.liquidityUsd >= row.liquidityUsd) continue;
    best.set(row.token, {
      row, ratio, pace,
      reason: `Passed all 4 scam checks. ${extra}Price ${pctText(row.change5m)} in 5 min and ${pctText(row.change1h)} in 1 hour. `
        + `Buys beat sells ${ratio.toFixed(2)} to 1. ${Math.round(row.volume1h).toLocaleString('en-US')} traded in the last hour, `
        + `${Math.round(row.liquidityUsd).toLocaleString('en-US')} in the pool.`,
    });
  }
  return [...best.values()].sort((a, b) => b.row.volume1h - a.row.volume1h);
}

function sizeFor(sig, s, key) {
  const z = (key && s.versions[key] && s.versions[key].sizing) || s.sizing; // Lab versions may have their own (1-3%)
  const paceText = `last 5 min traded at ${sig.pace.toFixed(1)}× the hour's average pace`;
  let pct = z.normalPercent;
  let why = `Size ${z.normalPercent}% of the wallet (normal).`;
  if (sig.ratio >= z.veryStrongBuySellRatio && sig.pace >= z.veryStrongVolumePace) {
    pct = z.veryStrongPercent;
    why = `Size ${pct}% of the wallet: very strong (buys/sells ${sig.ratio.toFixed(2)} ≥ ${z.veryStrongBuySellRatio}, ${paceText} ≥ ${z.veryStrongVolumePace}×).`;
  } else if (sig.ratio >= z.strongBuySellRatio && sig.pace >= z.strongVolumePace) {
    pct = z.strongPercent;
    why = `Size ${pct}% of the wallet: strong (buys/sells ${sig.ratio.toFixed(2)} ≥ ${z.strongBuySellRatio}, ${paceText} ≥ ${z.strongVolumePace}×).`;
  }
  if (pct > MAX_TRADE_PERCENT) { pct = MAX_TRADE_PERCENT; why += ` (Capped at the ${MAX_TRADE_PERCENT}% safety limit.)`; }
  return { pct, why };
}

async function tryBuys(v, key, signals, s, solUsd) {
  if (buyBlockReason(v, key, s) || !signals) return;
  const cooldownMs = (entryFor(s, key).rebuyCooldownMinutes || 0) * 60_000;
  for (const sig of signals) {
    if (v.positions.length >= maxOpenFor(s, key)) return;
    if (buyBlockReason(v, key, s)) return; // the owner may press the button (or the internet drop) while we wait for a quote
    const token = sig.row.token;
    if (v.positions.some((p) => p.token === token)) continue;
    if (v.lastSold[token] && Date.now() - v.lastSold[token] < cooldownMs) continue;
    const { pct, why } = sizeFor(sig, s, key);
    await paperBuy(v, key, sig, pct, why, equityOf(v, s), s, solUsd);
  }
}

// ---------------- the main loops ----------------
// Two loops, so a slow token list can never delay the price checks of open trades:
//  - the PRICE loop re-prices open trades and applies the selling and safety rules (top priority);
//  - the SCAN loop loads the token list, finds buy signals and buys.
// They change the pretend wallets only while holding this lock, one at a time.
// A step that runs out of time (see runLoop) gives the lock up at once, and anything of it
// still waiting for the lock is dropped, so a stuck step can never block the next one.
const lock = { holder: null, waiters: [] };
function withLock(fn) {
  const ctx = loopCtx.getStore() || { epoch: null, cancelled: false };
  return new Promise((resolve, reject) => {
    const go = () => loopCtx.run(ctx, async () => {
      lock.holder = ctx;
      try {
        if (stale()) throw new Error('this trading step was stopped (it took too long or was replaced)');
        resolve(await fn());
      } catch (e) { reject(e); } finally { if (lock.holder === ctx) handOverLock(); }
    });
    if (!lock.holder) go(); else lock.waiters.push({ ctx, go, reject });
  });
}
function handOverLock() {
  lock.holder = null;
  while (lock.waiters.length) {
    const w = lock.waiters.shift();
    if (w.ctx.cancelled) { w.reject(new Error('this trading step was stopped (it took too long)')); continue; }
    w.go();
    return;
  }
}
function cancelStep(ctx) {
  ctx.cancelled = true;
  lock.waiters = lock.waiters.filter((w) => { if (w.ctx !== ctx) return true; w.reject(new Error('this trading step was stopped (it took too long)')); return false; });
  if (lock.holder === ctx) handOverLock();
}

// Never buy from a token list older than this (e.g. a saved copy kept during an internet problem).
const LIST_MAX_AGE_MS = 3 * 60_000;

function ensureVersions(s) {
  for (const key of Object.keys(s.versions)) {
    if (state.versions[key] || isRetired(s, key)) continue;
    const info = s.lab[key];
    state.versions[key] = freshVersion(startUsdFor(s, key), info ? info.tier : null);
    if (info) {
      logEvent(state.versions[key], key, { type: 'INFO', reason: `Started by the Lab as ${isExplore(s, key) ? 'an EXPLORE version (pretend money only, can never lead to real money)' : 'a CANDIDATE version (all safety rules)'}${info.promotedFrom ? `, promoted from Explore version ${info.promotedFrom}` : ''}, with ${money(startUsdFor(s, key))}. ${info.reason}`.trim() });
    }
  }
}

async function priceTick() {
  const s = paperSettings();
  ensureVersions(s);
  const warnings = [];

  // Internet down: nothing can be priced, so nothing is bought or sold. No requests are sent.
  if (net.isOffline()) {
    const c = net.connection();
    warnings.push(`OFFLINE since ${c.offlineSince}: the internet looks down. Paper trading is PAUSED: no buys, and open trades are not sold at old prices.`
      + ' The bot tests the connection every 30 seconds. When it is back, open trades are re-priced first and their stop-loss and selling rules apply at the real price.');
    engine.paused = true; // the note in each version's history already says why
    engine.warnings = warnings;
    return;
  }

  const sol = await checks.getSolPrice();
  const solUsd = sol.usd;
  engine.solUsd = solUsd;
  engine.solUsdAt = sol.at ? net.stamp(sol.at) : null;
  const solOk = solFresh();

  // Re-price what we hold, then apply each version's selling rules and the safety rules.
  // Without an up-to-date SOL price: do nothing at all (no buys, no sells) and show a warning.
  if (solOk) {
    await withLock(async () => {
      await updatePrices(solUsd, Date.now() + 45_000);
      for (const [key, v] of Object.entries(state.versions)) {
        if (stale()) return;
        if (!s.versions[key]) continue;
        if (v.status === 'running') await checkExits(v, key, s, solUsd);
        await checkRisk(v, key, s, solUsd);
      }
    });
    warnings.push(...stalePriceWarnings());
  } else {
    warnings.push((sol.at ? `No up-to-date SOL price since ${net.stamp(sol.at)}.` : 'No SOL price yet.')
      + ' Paper trading is PAUSED: no buys and no sells until real prices are back (it checks every few seconds).'
      + ' Open trades are not sold at a guessed price; their stop-loss and targets resume as soon as prices return.');
  }
  setPaused(!solOk, warnings[0]);
  const block = connectionBuyBlock();
  if (block) warnings.push(`No new buys: ${block}. Open trades keep their stop-loss and selling rules.`);
  engine.warnings = warnings;
}

async function scanTick() {
  const s = paperSettings();
  ensureVersions(s);
  if (net.isOffline()) return;

  // Look for new buy signals. A, B and C share one buy rule; D has its own.
  const lists = await Promise.allSettled([feed.getPools('new'), feed.getPools('trending')]);
  const got = lists.filter((r) => r.status === 'fulfilled').map((r) => r.value);
  const rows = got.flatMap((d) => d.rows);
  if (!rows.length) throw new Error('could not load the token list from GeckoTerminal');
  engine.listAt = Math.min(...got.map((d) => d.page1At || 0));
  checks.track(rows); // keeps the scam checks running even when the website is closed
  engine.watched = new Set(rows.map((r) => r.token)).size;
  const safe = safeRows(rows);
  const byRule = new Map(); // one signal list per distinct buy rule
  const groups = [];
  for (const key of Object.keys(s.versions)) {
    if (isRetired(s, key)) continue;
    const e = entryFor(s, key);
    if (!byRule.has(e)) {
      const list = findSignals(safe, e);
      byRule.set(e, list);
      groups.push({ versions: [], signals: list.map((g) => ({ symbol: g.row.symbol, token: g.row.token, pool: g.row.pool, reason: g.reason, size: sizeFor(g, s, key).pct })) });
      byRule.get(e).group = groups[groups.length - 1];
    }
    byRule.get(e).group.versions.push(key);
  }
  engine.signalGroups = groups;
  if (Date.now() - engine.listAt > LIST_MAX_AGE_MS) return; // only an old saved copy of the list: don't buy from it
  // The lock is taken per version, so the price checks of open trades (stop-losses) get their
  // turn in between instead of waiting for every version's buy quotes.
  for (const [key, v] of Object.entries(state.versions)) {
    if (!s.versions[key] || isRetired(s, key)) continue;
    await withLock(async () => {
      if (!solFresh() || net.isOffline()) return; // the SOL price may have gone stale while we were busy
      await tryBuys(v, key, byRule.get(entryFor(s, key)), s, engine.solUsd);
    });
  }
}

// Open trades whose own price couldn't be updated: they wait (no selling at an old price).
function stalePriceWarnings() {
  const out = [];
  const seen = new Set();
  for (const v of Object.values(state.versions)) {
    for (const pos of v.positions) {
      if (seen.has(pos.token)) continue;
      seen.add(pos.token);
      const p = prices[pos.token];
      if (!p || p.noRoute || !p.err) continue; // not tried yet, or a real answer
      if (p.at && Date.now() - p.at < PRICE_FRESH_MS) continue; // the last good price is still recent
      out.push(`No fresh price for ${pos.symbol}${p.at ? ' since ' + net.stamp(p.at) : ''} (last try ${net.stamp(p.errAt)}: ${p.err}).`
        + ' Its stop-loss and targets wait until a real price is back; it will not be sold at a guessed price.');
    }
  }
  return out;
}

// Note in each version's history when trading pauses/resumes because prices are missing.
function setPaused(on, why) {
  if (engine.paused === on) return;
  engine.paused = on;
  net.log(on ? why : 'Paper trading resumed: prices are back.');
  for (const [key, v] of Object.entries(state.versions)) {
    logEvent(v, key, { type: 'INFO', reason: on ? why : 'Resumed: real prices are back, normal trading rules apply again.' });
  }
}

// ---------------- self-repair: the watchdog can restart the two loops ----------------
// Each loop runs in a numbered "generation". If a loop freezes (waits forever for something),
// the watchdog starts new loops with a new number and a fresh lock. If the old loop ever wakes
// up, stale() tells it it was replaced, so it stops and never buys or sells.
let loopEpoch = 0;
const loopCtx = new AsyncLocalStorage();
function stale() { const c = loopCtx.getStore(); return !!c && (!!c.cancelled || (c.epoch != null && c.epoch !== loopEpoch)); }
const health = { priceDoneAt: null, scanDoneAt: null, priceStartedAt: null, scanStartedAt: null, restarts: 0, lastRestart: null, stepTimeouts: 0 };

function restartLoops(why) {
  loopEpoch++;
  // The old loop may be stuck holding the lock: take it away from it.
  for (const w of lock.waiters.splice(0)) { w.ctx.cancelled = true; w.reject(new Error('the trading loops were restarted')); }
  if (lock.holder) cancelStep(lock.holder);
  health.restarts++;
  health.lastRestart = { at: Date.now(), why };
  net.log(`Paper trading: restarting the trading loops (${why}).`);
  const now = Date.now();
  health.priceDoneAt = now; health.scanDoneAt = now; // give the new loops time to run
  runLoop('price', priceTick, loopEpoch);
  runLoop('scan', scanTick, loopEpoch);
}

// Wait until no trading step is in progress, then save (used before a planned restart).
const quiesce = () => withLock(async () => { save(); });

// Longest time one step may take (settings.system.priceStepMaxSeconds / scanStepMaxSeconds).
// After that the step is stopped: it can no longer buy or sell (stale()), it gives up the lock,
// and the loop simply starts its next step. So trading never freezes, whatever the internet does.
function stepLimitMs(name) {
  let c = {};
  try { c = checks.getSettings().system || {}; } catch { /* defaults */ }
  const n = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
  return name === 'price' ? Math.min(150, n(c.priceStepMaxSeconds, 120)) * 1000 : Math.min(900, n(c.scanStepMaxSeconds, 480)) * 1000;
}
async function runStep(name, fn, ctx) {
  const limit = stepLimitMs(name);
  let timer;
  const step = loopCtx.run(ctx, fn);
  step.catch(() => {}); // if it fails after being stopped, nobody is waiting for it any more
  try {
    return await Promise.race([step, new Promise((_, reject) => {
      timer = setTimeout(() => {
        cancelStep(ctx);
        health.stepTimeouts++;
        const msg = `One ${name === 'price' ? 'price-check' : 'token-list'} step of paper trading took longer than ${Math.round(limit / 1000)} s (very slow or broken internet): it was stopped and the next step started. A stopped step can never buy or sell.`;
        try { system.event('watchdog', msg); } catch { /* not important */ }
        reject(new Error(`a step took longer than ${Math.round(limit / 1000)} s; stopped it and started the next one`));
      }, limit);
    })]);
  } finally { clearTimeout(timer); }
}

async function runLoop(name, fn, epoch = loopEpoch) {
  while (epoch === loopEpoch) {
    health[name + 'StartedAt'] = Date.now();
    try {
      await runStep(name, fn, { epoch, cancelled: false, name });
      if (epoch !== loopEpoch) return; // replaced while it was running
      loopErrors[name] = null;
      health[name + 'DoneAt'] = Date.now();
    } catch (err) {
      if (epoch !== loopEpoch) return;
      health[name + 'DoneAt'] = Date.now(); // a failed step still is progress (the loop is alive)
      // Only print it when the problem changes, so a long outage doesn't flood the window.
      if (!loopErrors[name] || loopErrors[name].msg !== err.message) net.log('Paper trading problem (will retry):', err.message);
      loopErrors[name] = { msg: err.message, at: net.stamp() };
    }
    const e = loopErrors.price || loopErrors.scan;
    engine.lastError = e ? e.msg : null;
    engine.lastErrorAt = e ? e.at : null;
    engine.lastTickAt = new Date().toISOString();
    try { save(); } catch (err) { net.log('Could not save paper trades:', err.message); }
    let wait = 10;
    try { wait = paperSettings().priceCheckSeconds; } catch { /* keep 10 */ }
    await new Promise((r) => setTimeout(r, wait * 1000));
  }
}

function start() {
  load();
  // After a power cut / crash / restart: note in each history that the bot was not running,
  // and add the same note to the first sells of the trades that were open during that time.
  const off = net.getBotOffInfo();
  if (off) {
    markBlind('bot-off', off.start, off.end);
    for (const [key, v] of Object.entries(state.versions)) {
      if (!v.positions.length) continue;
      logEvent(v, key, { type: 'INFO', reason: `The bot was not running from ${net.stamp(off.start)} to ${net.stamp(off.end)} (${net.duration(off.end - off.start)}), e.g. a power cut or restart. Open trades are re-priced now; their stop-loss and selling rules apply at the real price.` });
    }
    save();
  }
  runLoop('price', priceTick);
  runLoop('scan', scanTick);
}

// The computer was asleep: nothing ran, so nothing was frozen. Give the loops fresh time.
function noteWake() {
  const now = Date.now();
  health.priceDoneAt = now; health.scanDoneAt = now;
}

// For the watchdog (system.js).
function loopHealth() {
  return { ...health, epoch: loopEpoch, openTrades: state ? Object.values(state.versions).reduce((n, v) => n + v.positions.length, 0) : 0, saveProblem };
}

// ---------------- for the website ----------------
// A Lab version's rules in plain words (also handy for the Lab's weekly report).
function describePlan(plan, s, key) {
  const z = plan.sizing || s.sizing;
  return `Buys when a token passes all 4 scam checks and: ${rules.describeEntry(plan.entry)}. `
    + `Sells ${rules.describeExit({ ...plan, stopLossPercent: stopLossFor(s, plan) })}. `
    + `Trade size ${z.normalPercent}–${z.veryStrongPercent}% of the wallet; at most ${maxOpenFor(s, key)} open trades.`;
}

function summary() {
  const s = paperSettings();
  const keys = Object.keys(s.versions).filter((key) => state.versions[key] && !isRetired(s, key));
  const versions = keys.map((key) => [key, state.versions[key]]).map(([key, v]) => {
    const explore = isExplore(s, key);
    const restarts = Array.isArray(v.restarts) ? v.restarts : [];
    // Money put in: the first wallet plus every top-up at an Explore restart (A-D: just the first wallet).
    const fundedUsd = (v.firstStartUsd ?? s.startingWalletUsd) + restarts.reduce((sum, r) => sum + (r.topUpUsd || 0), 0);
    const maxOpen = maxOpenFor(s, key);
    const equity = equityOf(v, s);
    const wins = v.closed.filter((c) => c.profitUsd > 0).length;
    const realized = v.closed.reduce((sum, c) => sum + c.profitUsd, 0);
    const currentRules = rulesId(s, key);
    const open = v.positions.map((pos) => {
      const val = valueOf(pos, s);
      const cost = remainingCost(pos);
      return {
        symbol: pos.symbol, token: pos.token, pool: pos.pool, boughtAt: pos.boughtAt, spentUsd: pos.spentUsd,
        costLeftUsd: cost, valueUsd: val.usd, pct: ((val.usd - cost) / cost) * 100, pending: !!val.pending, noBuyer: !!val.noBuyer,
        stale: !val.pending && !val.noBuyer && !val.fresh, priceAt: val.priceAt ? net.stamp(val.priceAt) : null,
        receivedUsd: pos.receivedUsd, firstTargetDone: pos.firstTargetDone, buyReason: pos.buyReason,
        soldPct: (1 - Number(pos.rawAmount) / Number(pos.rawBought)) * 100,
        peakPct: pos.peakValuePerRaw != null ? ((pos.peakValuePerRaw * Number(pos.rawAmount) - cost) / cost) * 100 : null,
      };
    });
    let status = 'Running: looking for buys';
    if (v.status === 'shutdown') status = 'SHUT DOWN';
    else if (v.status === 'restarting') status = 'Restarting: selling everything after a big loss';
    else if (state.emergencyStop) status = 'Emergency stop: no buying';
    else if (v.dailyStopped) status = 'Daily loss limit hit: no buying until tomorrow';
    else if (explore && exploreEnded(s)) status = `Explore period ended (${s.explore.endDate}): no new buys`;
    else if (net.isOffline()) status = 'OFFLINE: no buying';
    else if (engine.reconnect) status = 'Internet just came back: no buying yet';
    else if (v.positions.length >= maxOpen) status = `Full (${maxOpen} open trades)`;
    const info = s.lab[key];
    return {
      key, name: s.versions[key].name, status, shutdown: v.status === 'shutdown', shutdownReason: v.shutdownReason,
      tier: explore ? 'Explore' : 'Candidate', canLeadToRealMoney: labVersions.canLeadToRealMoney(tierOf(s, key)),
      addedByLab: !!info, promotedFrom: info ? info.promotedFrom : null, labReason: info ? info.reason : null,
      createdAt: info ? info.createdAt : null, rulesText: info ? describePlan(s.versions[key], s, key) : null,
      maxOpenTrades: maxOpen, restarts: restarts.length, lastRestart: restarts.length ? restarts[restarts.length - 1] : null, fundedUsd,
      startUsd: startUsdFor(s, key), cash: v.cash, equity, open,
      totalPnl: equity - fundedUsd, realizedPnl: realized,
      trades: v.closed.length, wins, winRate: v.closed.length ? (wins / v.closed.length) * 100 : null,
      tradesCurrentRules: v.closed.filter((c) => c.rulesId === currentRules).length,
      totalCosts: [...v.closed, ...v.positions].reduce((sum, p) => sum + (p.costUsd || 0), 0),
      dayStartEquity: v.dayStartEquity, events: v.events.slice(-300).reverse(),
    };
  });
  // Versions the Lab switched off: hidden from the main list, but their results are kept.
  const retired = Object.keys(s.lab).filter((key) => isRetired(s, key) && state.versions[key]).map((key) => {
    const v = state.versions[key];
    const realized = v.closed.reduce((sum, c) => sum + c.profitUsd, 0);
    return { key, name: s.versions[key].name, tier: isExplore(s, key) ? 'Explore' : 'Candidate', retiredAt: s.lab[key].retiredAt,
      reason: s.lab[key].retiredReason, trades: v.closed.length, realizedPnl: realized, stillSelling: v.positions.length,
      restarts: Array.isArray(v.restarts) ? v.restarts.length : 0 };
  });
  let labHistory = [];
  try { labHistory = labVersions.read().history.slice(-30).reverse(); } catch { /* shown as empty */ }
  const price = Number((checks.getSettings().network || {}).hotspotPricePerGb);
  return {
    emergencyStop: state.emergencyStop, versions, retired, labHistory,
    explore: { ...s.explore, ended: exploreEnded(s), running: versions.filter((x) => x.tier === 'Explore').length },
    engine: { ...engine, reconnect: engine.reconnect ? { at: net.stamp(engine.reconnect.at), until: net.stamp(engine.reconnect.until) } : null },
    connection: net.connection(),
    dataUsage: { ...net.dataUsage(), pricePerGb: Number.isFinite(price) && price > 0 ? price : null },
    offlinePeriods: net.offlinePeriods(),
    rules: { stopLossPercent: s.stopLossPercent, maxOpenTrades: s.maxOpenTrades, dailyLossStopPercent: s.dailyLossStopPercent, totalLossShutdownPercent: s.totalLossShutdownPercent, entry: s.entry,
      own: Object.fromEntries(Object.entries(s.versions).filter(([k, p]) => p.entry && !s.lab[k]).map(([k, p]) => [k, { entry: p.entry, stopLossPercent: stopLossFor(s, p), targets: p.targets || [], trailingDropPercent: p.trailingDropPercent }])) },
  };
}

function setEmergencyStop(on) {
  on = !!on;
  if (state.emergencyStop === on) return;
  state.emergencyStop = on;
  for (const [key, v] of Object.entries(state.versions)) {
    logEvent(v, key, { type: 'INFO', reason: on
      ? 'EMERGENCY STOP pressed by the owner: all buying halted. Open trades keep their stop-loss and selling rules.'
      : 'Emergency stop turned off by the owner: buying allowed again (if the other safety rules allow it).' });
  }
  save();
}

// Owner's manual restart after a 25% shutdown. The 25% line is measured from the wallet value at restart.
function restartVersion(key) {
  const v = state.versions[key];
  if (!v || v.status !== 'shutdown') return false;
  const s = paperSettings();
  const equity = equityOf(v, s);
  v.status = 'running';
  v.shutdownReason = null;
  v.baselineUsd = equity;
  logEvent(v, key, { type: 'INFO', reason: `Restarted by the owner with ${money(equity)}. It will shut down again if it loses ${s.totalLossShutdownPercent}% from here.` });
  save();
  return true;
}

const saveNow = () => { if (state) save(); };

module.exports = { start, summary, setEmergencyStop, restartVersion, saveNow, describePlan, restartLoops, loopHealth, quiesce, noteWake,
  // for the tests only
  _test: { stale, loopCtx, withLock, lock, runStep, updatePrices, epoch: () => loopEpoch, load, paperSettings, checkRisk, checkExits, tryBuys, rulesId, buyBlockReason, prices, state: () => state, equityOf } };
