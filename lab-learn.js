// The Lab's LEARNING step. Reads the Recorder file (data/recorder.db) READ-ONLY and finds simple,
// readable buy rules (at most 4 conditions) + a selling plan that would have made money.
//
// How it works, in plain words:
//  1. Every snapshot of a coin that PASSED all 4 scam checks is a "possible buy". Scam checks are
//     never optional: coins that failed them are never used, in any rule.
//  2. For each possible buy and each of 40 selling plans (stop-loss 10%-30% x 8 ways of taking
//     profit), lab-sim.js replays the trade on the prices the Recorder saw afterwards, with costs.
//  3. The weeks are split: everything OLDER is for learning; the NEWEST week is kept aside for
//     the luck check and is not looked at while learning.
//  4. Search ("beam search"): start with single conditions (for example "5-minute change more
//     than 8%"), keep the best few, add one more condition at a time, up to 4.
//     A rule's learning score = average result per trade minus a margin for luck (standard error),
//     with its best selling plan, and it needs at least 50 example trades.
//  5. Luck check on the newest week: the rule must make a profit after costs, have at least 20
//     example trades, and beat "buy every coin that passes the scam checks" with the same selling plan.
// Like paper trading, a coin is not bought again while "held", nor within the 60-minute cooldown after selling.

const { DatabaseSync } = require('node:sqlite');
const sim = require('./lab-sim');
const rules = require('./rules');

const DAY = 86400;
const BASE_TOLERANCE = 180; // the buy price must be a recorded price within 3 minutes of the snapshot
const FEATS = ['ageMin', 'mcap', 'liq', 'chg5m', 'chg1h', 'vol5m', 'vol1h', 'ratio'];
const QUANTILES = [0.2, 0.4, 0.6, 0.8];
const COOLDOWN_SECONDS = 60 * 60;

// ---------------- the selling plans tried with every rule ----------------
const STOP_LOSSES = [10, 15, 20, 25, 30]; // the Lab may only use 10%-30% (LEARNING-PLAN.md)
const STYLES = [
  { id: 'tp20', plan: { takeProfitPercent: 20 } },
  { id: 'tp40', plan: { takeProfitPercent: 40 } },
  { id: 'tp80', plan: { takeProfitPercent: 80 } },
  { id: 'half20-50', plan: { firstTargetPercent: 20, firstSellFraction: 0.5, secondTargetPercent: 50 } },
  { id: 'trail10-15', plan: { trailingStartPercent: 10, trailingDropPercent: 15 } },
  { id: 'trail20-25', plan: { trailingStartPercent: 20, trailingDropPercent: 25 } },
  { id: 'staged30-60-trail25', plan: { targets: [{ atPercent: 30, sellPercentOfOriginal: 25 }, { atPercent: 60, sellPercentOfOriginal: 25 }], trailingAfterTargets: true, trailingDropPercent: 25 } },
  { id: 'staged50-trail20', plan: { targets: [{ atPercent: 50, sellPercentOfOriginal: 50 }], trailingAfterTargets: true, trailingDropPercent: 20 } },
];
function exitPlans() {
  const out = [];
  for (const sl of STOP_LOSSES) for (const st of STYLES) out.push({ id: `sl${sl}-${st.id}`, plan: { stopLossPercent: sl, ...st.plan } });
  return out;
}

// 2 significant digits, so rules read nicely ("at least $35,000", not "$34,817.23").
function nice(x) {
  if (!Number.isFinite(x) || x === 0) return 0;
  const p = Math.pow(10, Math.floor(Math.log10(Math.abs(x))) - 1);
  return Math.round(x / p) * p;
}
const quantile = (sorted, q) => sorted[Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1)))];

// Growable typed arrays (memory stays small and predictable).
class Col {
  constructor(Type, n) { this.Type = Type; this.a = new Type(Math.max(16, n)); this.n = 0; }
  push(v) { if (this.n >= this.a.length) { const b = new this.Type(this.a.length * 2); b.set(this.a); this.a = b; } this.a[this.n++] = v; }
  done() { return this.a.subarray(0, this.n); }
}

function openDb(file) {
  try { return new DatabaseSync(file, { readOnly: true }); } catch { return new DatabaseSync(file); }
}

// ---------------- 1+2: load possible buys and replay every selling plan ----------------
function loadSamples(db, from, to, exits, cm, maxSamples) {
  const E = exits.length;
  const count = db.prepare(`SELECT COUNT(*) AS n FROM snapshots s JOIN coins c ON c.id = s.coin_id
    WHERE s.overall = 1 AND c.sampled = 1 AND s.chg1h IS NOT NULL AND s.t BETWEEN ? AND ?`).get(from, to).n;
  // Too many? Use a fair sample of COINS (each kept coin keeps all its snapshots).
  const keep = count > maxSamples ? maxSamples / count : 1;
  const keepCoin = (id) => keep >= 1 || ((Math.imul(id, 2654435761) >>> 0) / 4294967296) < keep;
  const cap = Math.ceil(Math.min(count, maxSamples) * 1.2) + 64;
  const col = { coin: new Col(Int32Array, cap), t: new Col(Float64Array, cap), grad: new Col(Int8Array, cap) };
  const F = Object.fromEntries(FEATS.map((f) => [f, new Col(Float64Array, cap)]));
  const R = new Col(Float32Array, cap * E);
  const X = new Col(Float64Array, cap * E);
  const pricesFor = db.prepare('SELECT t, price FROM prices WHERE coin_id = ? AND t BETWEEN ? AND ? ORDER BY t');
  const rows = db.prepare(`SELECT s.coin_id AS c, s.t, s.mcap, s.fdv, s.liq, s.vol5m, s.vol1h, s.buys1h, s.sells1h, s.chg5m, s.chg1h, s.age_min, s.graduated
    FROM snapshots s JOIN coins c ON c.id = s.coin_id
    WHERE s.overall = 1 AND c.sampled = 1 AND s.chg1h IS NOT NULL AND s.t BETWEEN ? AND ? ORDER BY s.coin_id, s.t`);
  const info = { snapshots: 0, noPrice: 0, coins: 0, samplePct: Math.round(keep * 1000) / 10 };
  let group = [];
  const flush = () => {
    if (!group.length) return;
    const coin = group[0].c;
    // One possible buy per coin per snapshot time (several pools: the one with the most money in it, like paper.js).
    const byT = new Map();
    for (const g of group) { const h = byT.get(g.t); if (!h || (g.liq || 0) > (h.liq || 0)) byT.set(g.t, g); }
    const snaps = [...byT.values()];
    group = [];
    const pts = pricesFor.all(coin, snaps[0].t - BASE_TOLERANCE, snaps[snaps.length - 1].t + DAY + 900);
    const ts = Float64Array.from(pts, (p) => p.t);
    const ps = Float64Array.from(pts, (p) => (p.price > 0 ? p.price : NaN));
    let used = 0;
    for (const s of snaps) {
      info.snapshots++;
      // Buy price: the recorded price nearest to the snapshot (within 3 minutes).
      let b = -1;
      for (let i = 0; i < ts.length; i++) {
        if (ts[i] > s.t + BASE_TOLERANCE) break;
        if (ps[i] > 0 && Math.abs(ts[i] - s.t) <= BASE_TOLERANCE && (b < 0 || Math.abs(ts[i] - s.t) < Math.abs(ts[b] - s.t))) b = i;
      }
      if (b < 0) { info.noPrice++; continue; }
      let end = b + 1;
      while (end < ts.length && ts[end] <= ts[b] + DAY + 900) end++;
      if (end === b + 1) { info.noPrice++; continue; } // nothing recorded after the buy
      for (let e = 0; e < E; e++) {
        const r = sim.simulate(ts, ps, b + 1, end, ts[b], ps[b], exits[e].plan, cm);
        R.push(r.ret);
        X.push(r.exitT);
      }
      col.coin.push(coin);
      col.t.push(s.t);
      col.grad.push(s.graduated == null ? -1 : s.graduated);
      const f = { ageMin: s.age_min, mcap: s.mcap != null ? s.mcap : s.fdv, liq: s.liq, chg5m: s.chg5m, chg1h: s.chg1h,
        vol5m: s.vol5m, vol1h: s.vol1h, ratio: s.buys1h == null ? null : s.buys1h / Math.max(1, s.sells1h) };
      for (const k of FEATS) F[k].push(f[k] == null || !Number.isFinite(f[k]) ? NaN : f[k]);
      used++;
    }
    if (used) info.coins++;
  };
  for (const row of rows.iterate(from, to)) {
    if (!keepCoin(row.c)) continue;
    if (group.length && group[0].c !== row.c) flush();
    group.push(row);
  }
  flush();
  return {
    n: col.t.n, E, coin: col.coin.done(), t: col.t.done(), grad: col.grad.done(),
    F: Object.fromEntries(FEATS.map((k) => [k, F[k].done()])), R: R.done(), X: X.done(), info,
  };
}

// ---------------- conditions & rules ----------------
// A condition: { feat, dir: 'min'|'max', thr } or { feat: 'graduated' }. Same meaning as rules.entryCheck.
function condMatches(S, c, i) {
  if (c.feat === 'graduated') return S.grad[i] === 1;
  const v = S.F[c.feat][i];
  if (c.dir === 'min') return c.feat === 'chg5m' ? v > c.thr : v >= c.thr;
  return v <= c.thr;
}
const condKey = (c) => (c.feat === 'graduated' ? 'graduated' : `${c.feat}:${c.dir}:${c.thr}`);
const ruleKey = (conds) => conds.map(condKey).sort().join('&');

function toEntry(conds) {
  const e = {};
  for (const c of conds) {
    if (c.feat === 'graduated') e.requireGraduatedFromPumpFun = true;
    else e[rules.FIELD_FOR[`${c.feat}:${c.dir}`]] = c.thr;
  }
  e.rebuyCooldownMinutes = COOLDOWN_SECONDS / 60;
  return e;
}

// Results of one rule for every selling plan: like paper trading, one trade per coin at a time
// (no buying a coin again while it is held, nor within the cooldown after selling).
function evalAll(S, idx) {
  const out = [];
  for (let e = 0; e < S.E; e++) out.push(evalOne(S, idx, e));
  return out;
}
function evalOne(S, idx, e) {
  let n = 0, sum = 0, sq = 0, busyCoin = -1, busyUntil = 0, wins = 0;
  for (let k = 0; k < idx.length; k++) {
    const i = idx[k];
    const c = S.coin[i];
    if (c === busyCoin && S.t[i] < busyUntil) continue;
    busyCoin = c;
    busyUntil = S.X[i * S.E + e] + COOLDOWN_SECONDS;
    const r = S.R[i * S.E + e];
    n++; sum += r; sq += r * r; if (r > 0) wins++;
  }
  const mean = n ? sum / n : 0;
  const sd = n > 1 ? Math.sqrt(Math.max(0, (sq - n * mean * mean) / (n - 1))) : 0;
  return { n, mean, total: sum, wins, lb: n ? mean - sd / Math.sqrt(n) : -Infinity };
}
function bestExit(stats, minN) {
  let best = -1;
  for (let e = 0; e < stats.length; e++) if (stats[e].n >= minN && (best < 0 || stats[e].lb > stats[best].lb)) best = e;
  return best;
}

// ---------------- the whole learning step ----------------
// opts: { dbFile, now (seconds), cfg (normalized settings.lab), costs, sizeUsd }
function learn(opts) {
  const started = Date.now();
  const cfg = opts.cfg;
  const db = openDb(opts.dbFile);
  try {
    const range = db.prepare('SELECT MIN(t) AS a, MAX(t) AS b, COUNT(*) AS n FROM snapshots').get();
    const lastPrice = db.prepare('SELECT MAX(t) AS t FROM prices').get().t;
    const days = range.a != null ? (range.b - range.a) / DAY : 0;
    const base = { days, firstAt: range.a, lastAt: range.b, snapshotsTotal: range.n };
    if (days < cfg.minDaysOfData) return { ...base, enough: false };

    // Every trade needs 24 hours of prices after it, so the newest usable snapshot is 1 day before the last price.
    const usableEnd = Math.min(range.b, (lastPrice || 0) - DAY);
    const testStart = usableEnd - 7 * DAY;
    const exits = exitPlans();
    const cm = sim.costModel(opts.costs, opts.sizeUsd, cfg.swapCostPercent);
    const S = loadSamples(db, range.a, usableEnd, exits, cm, cfg.maxSamples);
    const train = [], test = [];
    for (let i = 0; i < S.n; i++) (S.t[i] < testStart ? train : test).push(i);
    const out = { ...base, enough: true, usableEnd, testStart, learnFrom: range.a, sample: S.info, possibleBuys: S.n,
      trainCount: train.length, testCount: test.length, exits: exits.map((x) => x.id), rulesTried: 0 };

    // Baseline: buy every coin that passes the scam checks.
    const baseTrain = evalAll(S, train);
    const baseTest = evalAll(S, test);
    const refExit = exits.findIndex((x) => x.id === 'sl20-tp40');
    out.baseline = { train: baseTrain[refExit], test: baseTest[refExit], exit: exits[refExit].id,
      bestTrainExit: (() => { const b = bestExit(baseTrain, 1); return b < 0 ? null : { exit: exits[b].id, ...baseTrain[b] }; })() };
    if (train.length < cfg.minLearnTrades) {
      out.note = `Only ${train.length} possible buys in the older weeks (at least ${cfg.minLearnTrades} needed to learn). More data is needed.`;
      out.tested = []; out.signs = { rises: [], crashes: [] };
      return out;
    }

    // Candidate conditions: thresholds at the 20/40/60/80% points of the learning data.
    const conds = [];
    for (const f of FEATS) {
      const vals = [];
      for (const i of train) { const v = S.F[f][i]; if (Number.isFinite(v)) vals.push(v); }
      if (vals.length < cfg.minLearnTrades) continue;
      vals.sort((a, b) => a - b);
      const thrs = [...new Set(QUANTILES.map((q) => nice(quantile(vals, q))))];
      for (const thr of thrs) for (const dir of ['min', 'max']) conds.push({ feat: f, dir, thr });
    }
    if (train.some((i) => S.grad[i] === 1)) conds.push({ feat: 'graduated' });

    const seen = new Map(); // ruleKey -> result
    const evaluate = (rule, parentIdx) => {
      const key = ruleKey(rule);
      if (seen.has(key)) return null;
      const last = rule[rule.length - 1];
      const idx = parentIdx.filter((i) => condMatches(S, last, i));
      const stats = evalAll(S, idx);
      const b = bestExit(stats, cfg.minLearnTrades);
      const res = { conds: rule, key, idx, best: b, train: b >= 0 ? stats[b] : null, refTrain: stats[refExit] };
      seen.set(key, res);
      out.rulesTried++;
      return res;
    };
    // Level 1: single conditions.
    let level = conds.map((c) => evaluate([c], train)).filter(Boolean);
    const singles = level.slice();
    for (let depth = 2; depth <= 4; depth++) {
      const beam = level.filter((r) => r.train).sort((a, b) => b.train.lb - a.train.lb).slice(0, cfg.beamWidth);
      for (const r of level) if (!beam.includes(r)) r.idx = null; // free memory
      const next = [];
      for (const r of beam) {
        for (const c of conds) {
          if (r.conds.some((x) => x.feat === c.feat && (x.feat === 'graduated' || x.dir === c.dir))) continue;
          const lo = r.conds.find((x) => x.feat === c.feat && x.dir === 'min');
          const hi = r.conds.find((x) => x.feat === c.feat && x.dir === 'max');
          if ((c.dir === 'max' && lo && c.thr <= lo.thr) || (c.dir === 'min' && hi && c.thr >= hi.thr)) continue; // empty range
          const res = evaluate([...r.conds, c], r.idx);
          if (res) next.push(res);
        }
        r.idx = null;
      }
      level = next;
      if (!level.length) break;
    }
    for (const r of level) r.idx = null;

    // Signs that came before rises and crashes (single conditions, reference selling plan).
    const signs = singles.filter((r) => r.refTrain.n >= cfg.minLearnTrades).sort((a, b) => b.refTrain.mean - a.refTrain.mean);
    const signOf = (r) => ({ text: rules.describeEntry(toEntry(r.conds)), ...r.refTrain });
    out.signs = { rises: signs.slice(0, 3).map(signOf), crashes: signs.slice(-3).reverse().map(signOf) };

    // 5: luck check on the newest week, for the best rules found while learning.
    const ranked = [...seen.values()].filter((r) => r.train).sort((a, b) => b.train.lb - a.train.lb).slice(0, cfg.maxRulesToTest);
    const matchSets = ranked.map((r) => new Set(S.n <= 0 ? [] : [...train, ...test].filter((i) => r.conds.every((c) => condMatches(S, c, i)))));
    // "Same idea": a rule that picks mostly (80%+) the same possible buys as a better-ranked rule.
    const similarTo = ranked.map((r, k) => {
      for (let j = 0; j < k; j++) {
        const a = matchSets[k], b = matchSets[j];
        let both = 0;
        for (const i of a) if (b.has(i)) both++;
        if (both / Math.max(1, a.size + b.size - both) >= 0.8) return ranked[j].key;
      }
      return null;
    });
    out.tested = ranked.map((r, k) => {
      const idx = test.filter((i) => r.conds.every((c) => condMatches(S, c, i)));
      const t = evalOne(S, idx, r.best);
      const bl = baseTest[r.best];
      const why = [];
      if (t.n < cfg.minTestTrades) why.push(`only ${t.n} example trades in the newest week (needs ${cfg.minTestTrades})`);
      if (!(t.total > 0)) why.push('no profit after costs in the newest week');
      if (!(t.mean > bl.mean)) why.push(`did not beat "buy everything that passes the scam checks" (${t.mean.toFixed(1)}% vs ${bl.mean.toFixed(1)}% per trade)`);
      const entry = toEntry(r.conds);
      return {
        key: r.key, conds: r.conds, entry, exit: exits[r.best].id, exitPlan: exits[r.best].plan,
        text: rules.describeEntry(entry), exitText: rules.describeExit(exits[r.best].plan),
        train: r.train, test: t, baselineTest: bl, passed: why.length === 0, why, similarTo: similarTo[k],
      };
    });
    out.seconds = (Date.now() - started) / 1000;
    return out;
  } finally {
    try { db.close(); } catch { /* already closed */ }
  }
}

module.exports = { learn, exitPlans, loadSamples, evalOne, evalAll, toEntry, condMatches, nice, FEATS, COOLDOWN_SECONDS };
