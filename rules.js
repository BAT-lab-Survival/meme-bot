// Shared BUY-RULE check, used by both the paper trader (paper.js) and the Lab (lab-learn.js),
// so a rule the Lab learned from Recorder data is traded in exactly the same way it was tested.
//
// A coin is described by these numbers ("features"):
//   ageMin  minutes since its pool was created      mcap   market cap in $ (or fully-diluted value)
//   liq     $ in the trading pool                   chg5m  % price change, last 5 minutes
//   chg1h   % price change, last hour               vol5m  $ traded, last 5 minutes
//   vol1h   $ traded, last hour                     ratio  buys ÷ sells in the last hour
//   graduated  true/false/null: left the pump.fun launch curve for a full pool
// Scam checks are NOT part of a rule: every buy must pass all 4 of them, always.

// Each entry setting: which feature it limits, and whether it is a minimum or maximum.
// (Version A-D settings use some of these; the Lab may use all of them.)
const FIELDS = {
  minChange5mPercent: ['chg5m', 'min'], maxChange5mPercent: ['chg5m', 'max'],
  minChange1hPercent: ['chg1h', 'min'], maxChange1hPercent: ['chg1h', 'max'],
  minBuySellRatio: ['ratio', 'min'], maxBuySellRatio: ['ratio', 'max'],
  minVolume1hUsd: ['vol1h', 'min'], maxVolume1hUsd: ['vol1h', 'max'],
  minVolume5mUsd: ['vol5m', 'min'], maxVolume5mUsd: ['vol5m', 'max'],
  minLiquidityUsd: ['liq', 'min'], maxLiquidityUsd: ['liq', 'max'],
  minMarketCapUsd: ['mcap', 'min'], maxMarketCapUsd: ['mcap', 'max'],
  minAgeMinutes: ['ageMin', 'min'], maxAgeMinutes: ['ageMin', 'max'],
};
const FIELD_FOR = {}; // 'chg5m:min' -> 'minChange5mPercent'
for (const [k, [f, dir]] of Object.entries(FIELDS)) FIELD_FOR[`${f}:${dir}`] = k;

// A token-list row (feed.js) -> features. `graduated` comes from the scam-check facts.
function featuresOfRow(row, graduated, nowMs = Date.now()) {
  const created = row.createdAt ? Date.parse(row.createdAt) : NaN;
  return {
    ageMin: Number.isFinite(created) ? Math.max(0, Math.round((nowMs - created) / 60000)) : null,
    mcap: row.marketCapUsd != null ? row.marketCapUsd : row.fdvUsd,
    liq: row.liquidityUsd, chg5m: row.change5m, chg1h: row.change1h,
    vol5m: row.volume5m, vol1h: row.volume1h,
    ratio: row.buys1h / Math.max(1, row.sells1h),
    graduated,
  };
}

// True when the features meet every limit in the entry rule `e` (limits left out / null are not checked).
// The 5-minute minimum is "more than"; every other minimum is "at least". The 1-hour change must be
// known, as it always was for versions A-D.
function entryCheck(f, e) {
  if (f.chg1h == null) return false;
  for (const [k, [feat, dir]] of Object.entries(FIELDS)) {
    const lim = e[k];
    if (lim == null) continue;
    const v = f[feat];
    if (dir === 'min') {
      if (k === 'minChange5mPercent' ? !(v > lim) : !(v >= lim)) return false;
    } else if (!(v <= lim)) return false;
  }
  if (e.requireGraduatedFromPumpFun && f.graduated !== true) return false;
  return true;
}

// How many conditions a rule has (each minimum or maximum counts as one).
const conditionCount = (e) => Object.keys(FIELDS).filter((k) => e[k] != null).length + (e.requireGraduatedFromPumpFun ? 1 : 0);

// ---------------- plain words ----------------
const WORDS = {
  chg5m: ['price change in 5 minutes', (n) => `${n > 0 ? '+' : ''}${n}%`],
  chg1h: ['price change in 1 hour', (n) => `${n > 0 ? '+' : ''}${n}%`],
  ratio: ['buys per sell (last hour)', (n) => String(n)],
  vol1h: ['traded in the last hour', usd], vol5m: ['traded in the last 5 minutes', usd],
  liq: ['money in the pool', usd], mcap: ['market cap', usd],
  ageMin: ['coin age', (n) => (n >= 120 ? `${+(n / 60).toFixed(1)} hours` : `${n} minutes`)],
};
function usd(n) { return '$' + Math.round(n).toLocaleString('en-US'); }

function describeEntry(e) {
  const parts = [];
  if (e.requireGraduatedFromPumpFun) parts.push('has graduated from the pump.fun launch curve to a full pool');
  const byFeat = {};
  for (const [k, [feat, dir]] of Object.entries(FIELDS)) if (e[k] != null) (byFeat[feat] = byFeat[feat] || {})[dir] = e[k];
  for (const [feat, lim] of Object.entries(byFeat)) {
    const [label, fmt] = WORDS[feat];
    if (lim.min != null && lim.max != null) parts.push(`${label} ${fmt(lim.min)} to ${fmt(lim.max)}`);
    else if (lim.min != null) parts.push(`${label} ${feat === 'chg5m' ? 'more than' : 'at least'} ${fmt(lim.min)}`);
    else parts.push(`${label} at most ${fmt(lim.max)}`);
  }
  return parts.length ? parts.join(', ') : 'no extra conditions';
}

function describeExit(plan) {
  const sell = [`everything at a ${plan.stopLossPercent}% loss`];
  if (plan.takeProfitPercent != null) sell.push(`everything at +${plan.takeProfitPercent}%`);
  if (plan.firstTargetPercent != null) sell.push(`${Math.round((plan.firstSellFraction ?? 0.5) * 100)}% at +${plan.firstTargetPercent}% and the rest at +${plan.secondTargetPercent}%`);
  for (const t of plan.targets || []) sell.push(`${t.sellPercentOfOriginal}% of the original amount at +${t.atPercent}%`);
  if (plan.trailingDropPercent != null) {
    sell.push(plan.trailingAfterTargets
      ? `the rest after a ${plan.trailingDropPercent}% drop from its highest point (once all targets are reached)`
      : `everything after a ${plan.trailingDropPercent}% drop from its highest point (once it has been up ${plan.trailingStartPercent || 0}%)`);
  }
  return sell.join('; ');
}

module.exports = { FIELDS, FIELD_FOR, featuresOfRow, entryCheck, conditionCount, describeEntry, describeExit };
