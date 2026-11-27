// ONE RUN OF THE LAB. Started by lab.js as a separate, low-priority program (so trading is
// never slowed down), once a week or when the owner presses "Run the Lab now".
// Pretend money only: it only reads the Recorder data and the paper trades, and adds, switches
// off or promotes EXPLORE versions through lab-versions.js. It never touches versions A-D,
// never changes the scam checks or the safety limits, and nothing here can use real money.
//
// Steps:
//  1. Less than 7 days of Recorder data: write a short report saying how much data exists. Stop.
//  2. Learn rules from the older weeks, luck-check them on the newest week (lab-learn.js).
//  3. Look at the running Explore versions' paper trades:
//       - 30+ trades and clearly losing        -> switch off
//       - 50+ trades and still profitable      -> make a Candidate copy (all safety rules)
//  4. Turn the best rules that passed the luck check into new Explore versions (free places only).
//  5. Write the weekly report (data/reports/lab-report-<date>.txt + .json).

const fs = require('fs');
const os = require('os');
const path = require('path');
const labVersions = require('./lab-versions');
const learnLib = require('./lab-learn');
const rules = require('./rules');

const DAY = 86400;

// Settings with the minimums from the owner's instructions. settings.js can only make them stricter.
function normLab(c = {}) {
  const n = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
  return {
    enabled: c.enabled !== false,
    runDay: typeof c.runDay === 'string' ? c.runDay : 'Sunday',
    runTime: /^\d{1,2}:\d{2}$/.test(String(c.runTime || '')) ? c.runTime : '02:00',
    minDaysOfData: Math.max(7, n(c.minDaysOfData, 7)),
    minLearnTrades: Math.max(50, Math.floor(n(c.minLearnTrades, 50))),
    minTestTrades: Math.max(20, Math.floor(n(c.minTestTrades, 20))),
    switchOffAfterTrades: Math.max(30, Math.floor(n(c.switchOffAfterTrades, 30))),
    promoteAfterTrades: Math.max(50, Math.floor(n(c.promoteAfterTrades, 50))),
    maxNewVersionsPerWeek: Math.min(8, Math.floor(n(c.maxNewVersionsPerWeek, 4))),
    maxRulesToTest: Math.min(50, Math.floor(n(c.maxRulesToTest, 20))),
    beamWidth: Math.min(30, Math.floor(n(c.beamWidth, 12))),
    maxSamples: Math.min(200000, Math.floor(n(c.maxSamples, 40000))),
    swapCostPercent: Math.max(0, Number.isFinite(Number(c.swapCostPercent)) ? Number(c.swapCostPercent) : 1),
    maxRunMinutes: Math.min(240, n(c.maxRunMinutes, 90)),
  };
}

const pct = (n) => (n == null || !Number.isFinite(n) ? '–' : `${n > 0 ? '+' : ''}${n.toFixed(1)}%`);
const money = (n) => (n < 0 ? '-$' : '$') + Math.abs(n).toFixed(2);
const stampOf = (sec) => { const d = new Date(sec * 1000), p = (x) => String(x).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`; };
const dateOf = (sec) => stampOf(sec).slice(0, 10);

function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } }

// Paper results of one version, from data/paper-state.json (read only).
function versionResults(v) {
  const closed = (v && v.closed) || [];
  const r = closed.map((c) => Number(c.profitPct)).filter(Number.isFinite);
  const n = r.length;
  const mean = n ? r.reduce((a, b) => a + b, 0) / n : 0;
  const sd = n > 1 ? Math.sqrt(r.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1)) : 0;
  const totalUsd = closed.reduce((a, c) => a + (Number(c.profitUsd) || 0), 0);
  return { n, mean, se: n ? sd / Math.sqrt(n) : 0, totalUsd, wins: r.filter((x) => x > 0).length, restarts: (v && Array.isArray(v.restarts)) ? v.restarts.length : 0 };
}

// Same plan (buy rule + selling plan), ignoring the name.
const planKey = (plan) => { const { plan: p } = labVersions.cleanPlan(plan); if (!p) return null; const { name, ...rest } = p; return JSON.stringify(rest); };
const entryKey = (entry) => JSON.stringify(Object.keys(entry).sort().map((k) => [k, entry[k]]));

function shortName(t) {
  const words = { chg5m: '5m', chg1h: '1h', ratio: 'buys/sells', vol1h: 'vol 1h', vol5m: 'vol 5m', liq: 'pool', mcap: 'mcap', ageMin: 'age' };
  const fmt = (c) => {
    if (c.feat === 'graduated') return 'graduated';
    const v = ['vol1h', 'vol5m', 'liq', 'mcap'].includes(c.feat) ? '$' + Math.round(c.thr).toLocaleString('en-US')
      : c.feat === 'ageMin' ? `${c.thr}min` : ['chg5m', 'chg1h'].includes(c.feat) ? `${c.thr}%` : String(c.thr);
    return `${words[c.feat]} ${c.dir === 'min' ? '≥' : '≤'} ${v}`;
  };
  return `${t.conds.map(fmt).join(', ')} | ${t.exit}`;
}

// ---------------- the run ----------------
function runLab({ dataDir, now = Math.floor(Date.now() / 1000), settings, trigger = 'schedule' }) {
  const cfg = normLab(settings.lab);
  const paper = settings.paper || {};
  const exploreCfg = labVersions.exploreLimits(paper.explore);
  const sizeUsd = (Number(exploreCfg.startingWalletUsd) || 100) * ((paper.sizing && Number(paper.sizing.normalPercent)) || 1) / 100;
  const dbFile = path.join(dataDir, 'recorder.db');
  const report = { at: new Date(now * 1000).toISOString(), trigger, started: [], stopped: [], promoted: [], notes: [], suggestions: [] };

  // 1-2: learning
  let L;
  if (!fs.existsSync(dbFile)) L = { enough: false, days: 0, snapshotsTotal: 0 };
  else L = learnLib.learn({ dbFile, now, cfg, costs: paper.costs || { networkFeeUsd: 0.01, extraSlippagePercent: 1 }, sizeUsd });
  report.learning = L;
  report.cfg = cfg;

  if (!L.enough) {
    report.short = true;
    report.text = shortReport(report, L, cfg, now);
    return save(dataDir, report, now);
  }

  // 3: running Explore versions
  const state = readJson(path.join(dataDir, 'paper-state.json')) || { versions: {} };
  const reg = labVersions.list();
  const live = [];
  for (const d of reg.versions.filter((x) => x.status === 'active')) {
    const r = versionResults(state.versions[d.key]);
    live.push({ key: d.key, tier: d.tier, name: d.plan.name, ...r });
    if (d.tier !== 'explore') continue;
    const already = reg.versions.some((x) => x.promotedFrom === d.key);
    if (!already && r.n >= cfg.promoteAfterTrades && r.totalUsd > 0 && r.mean > 0) {
      const why = `Still profitable after ${r.n} paper trades (${money(r.totalUsd)} in total, ${pct(r.mean)} per trade on average). The Candidate copy starts from zero with all the safety rules, so the idea is tested properly.`;
      const res = labVersions.promote(d.key, why, { settingsExplore: paper.explore });
      if (res.ok) report.promoted.push({ from: d.key, key: res.key, why });
      else report.notes.push(`Wanted to promote ${d.key}, but ${res.error}.`);
      continue;
    }
    if (r.n >= cfg.switchOffAfterTrades && r.totalUsd < 0 && r.mean + r.se < 0) {
      const why = `Clearly losing after ${r.n} paper trades: ${money(r.totalUsd)} in total, ${pct(r.mean)} per trade on average, and still below zero after allowing for luck.`;
      const res = labVersions.removeVersion(d.key, why);
      if (res.ok) report.stopped.push({ key: d.key, why });
    }
  }
  report.live = live;

  // 4: new Explore versions from rules that passed the luck check
  const passed = (L.tested || []).filter((t) => t.passed);
  const ended = new Date(now * 1000).toLocaleDateString('en-CA') > exploreCfg.endDate;
  const reg2 = labVersions.list();
  const active = reg2.versions.filter((x) => x.status === 'active' && x.tier === 'explore');
  const activePlans = new Set(active.map((x) => planKey(x.plan)));
  const activeEntries = new Set(active.map((x) => entryKey(labVersions.cleanPlan(x.plan).plan.entry)));
  // A buy rule that was already tried as an Explore version and switched off is not started again.
  const triedEntries = new Set(reg2.versions.filter((x) => x.status !== 'active' && x.tier === 'explore')
    .map((x) => { const c = labVersions.cleanPlan(x.plan).plan; return c ? entryKey(c.entry) : null; }));
  // "Same idea" = one rule's conditions are all inside the other's (e.g. "1h ≥ +32%" and
  // "1h ≥ +32% and age ≤ 30 min"). Only one version per idea, so the places go to different ideas.
  const condSet = (entry) => new Set(Object.entries(entry).filter(([k]) => k !== 'rebuyCooldownMinutes').map(([k, v]) => `${k}=${v}`));
  const ideas = [...reg2.versions.filter((x) => x.tier === 'explore' && (x.status === 'active' || x.status === 'retired'))
    .map((x) => { const c = labVersions.cleanPlan(x.plan).plan; return c ? { set: condSet(c.entry), active: x.status === 'active' } : null; }).filter(Boolean)];
  // Also the same idea: rules that differ in only ONE condition (and share at least 2), or that
  // use exactly the same kinds of conditions with only slightly different numbers. Otherwise four
  // near-copies of one rule can take all the free places in one week.
  const within = (a, b) => [...a].every((k) => b.has(k));
  const kindsOf = (set) => [...set].map((k) => k.split('=')[0]).sort().join('&');
  const nearCopy = (a, b) => {
    const common = [...a].filter((k) => b.has(k)).length;
    return (common >= 2 && common >= Math.max(a.size, b.size) - 1) || kindsOf(a) === kindsOf(b);
  };
  const sameIdea = (set) => ideas.find((i) => within(i.set, set) || within(set, i.set) || nearCopy(i.set, set));
  let free = Math.min(exploreCfg.maxVersions - active.length, cfg.maxNewVersionsPerWeek);
  if (ended) report.notes.push(`The Explore testing period ended on ${exploreCfg.endDate}, so no new Explore versions were started.`);
  for (const t of passed) {
    if (ended || free <= 0) break;
    const plan = { name: shortName(t), entry: t.entry, ...t.exitPlan };
    const { plan: clean, error } = labVersions.cleanPlan(plan);
    if (error) { report.notes.push(`Skipped a rule (${error}).`); continue; }
    const ek = entryKey(clean.entry);
    if (activePlans.has(planKey(plan)) || activeEntries.has(ek)) { t.alreadyRunning = true; continue; }
    if (triedEntries.has(ek)) { t.triedBefore = true; continue; }
    if (t.similarTo) { t.duplicate = true; continue; } // picks mostly the same coins as a better rule
    const set = condSet(clean.entry);
    const same = sameIdea(set);
    if (same) { if (same.active) t.alreadyRunning = true; else t.triedBefore = true; continue; }
    const why = `Passed the luck check. Learning weeks: ${t.train.n} trades, ${pct(t.train.mean)} per trade. Newest week (not used for learning): ${t.test.n} trades, ${pct(t.test.mean)} per trade (about ${money(t.test.total * sizeUsd / 100)} in total with ${money(sizeUsd)} trades), vs ${pct(t.baselineTest.mean)} per trade for buying everything that passes the scam checks.`;
    const res = labVersions.addExplore(plan, { reason: why, source: { week: dateOf(L.testStart), rule: t.key, exit: t.exit }, settingsExplore: paper.explore });
    if (res.ok) { report.started.push({ key: res.key, rule: t.text, exit: t.exitText, why }); activeEntries.add(ek); ideas.push({ set, active: true }); free--; }
    else { report.notes.push(`Could not start a new version: ${res.error}.`); break; }
  }
  if (passed.length && free <= 0 && !ended && !report.started.length) {
    report.notes.push(`No free places for new Explore versions this week (up to ${exploreCfg.maxVersions} at once, at most ${cfg.maxNewVersionsPerWeek} new per week).`);
  }

  // Suggestions for the owner (looser limits are never changed by the Lab itself).
  const edge = passed.filter((t) => t.exitPlan.stopLossPercent === 30).length;
  if (edge && edge >= Math.ceil(passed.length / 2)) {
    report.suggestions.push(`Most rules that passed did best with the widest stop-loss the Lab may use (30%). A wider stop-loss might do even better. The Lab is not allowed to try that; it is your decision.`);
  }
  const fullExplore = live.filter((x) => x.tier === 'explore' && x.n >= cfg.switchOffAfterTrades && x.restarts >= 3);
  if (fullExplore.length) report.suggestions.push(`Explore version(s) ${fullExplore.map((x) => x.key).join(', ')} restarted 3+ times after 25% losses. Nothing to change: Explore restarts are expected, but their ideas are clearly risky.`);

  report.text = fullReport(report, L, cfg, now, sizeUsd);
  return save(dataDir, report, now);
}

// ---------------- report text (plain words) ----------------
function shortReport(report, L, cfg, now) {
  return [
    `LAB WEEKLY REPORT — ${stampOf(now)} (${report.trigger === 'button' ? 'started with the button' : 'weekly run'})`,
    'Pretend money only. Nothing here uses or can use real money.',
    '',
    `Not enough data yet. The Recorder has ${L.days.toFixed(1)} days of data (${(L.snapshotsTotal || 0).toLocaleString('en-US')} snapshots${L.firstAt ? `, from ${stampOf(L.firstAt)} to ${stampOf(L.lastAt)}` : ''}).`,
    `The Lab needs at least ${cfg.minDaysOfData} days: older weeks to learn from, plus the newest week for the luck check.`,
    'Nothing was learned, and no versions were started, stopped or promoted. It will try again next week.',
  ].join('\n');
}

function fullReport(r, L, cfg, now, sizeUsd) {
  const lines = [];
  const add = (...x) => lines.push(...x);
  const trades = (s) => `${s.n} trades, ${pct(s.mean)} per trade on average, ${s.n ? Math.round((s.wins / s.n) * 100) : 0}% won`;
  add(`LAB WEEKLY REPORT — ${stampOf(now)} (${r.trigger === 'button' ? 'started with the button' : 'weekly run'})`,
    'Pretend money only. Nothing here uses or can use real money. Versions A-D were not touched. Scam checks stay on for every rule.', '');
  add('THE DATA',
    `- Recorder data: ${L.days.toFixed(1)} days (${stampOf(L.firstAt)} to ${stampOf(L.lastAt)}).`,
    `- Learned from: ${stampOf(L.learnFrom)} to ${stampOf(L.testStart)}. Luck check on the newest week: ${stampOf(L.testStart)} to ${stampOf(L.usableEnd)}.`,
    `  (The last day of data is not used yet: every trade needs 24 hours of prices after it.)`,
    `- Possible buys (snapshots of coins that passed all 4 scam checks, with prices after them): ${L.possibleBuys.toLocaleString('en-US')} — ${L.trainCount.toLocaleString('en-US')} for learning, ${L.testCount.toLocaleString('en-US')} for the luck check.`,
    `  ${L.sample.noPrice.toLocaleString('en-US')} snapshots had no recorded price near them and were skipped.${L.sample.samplePct < 100 ? ` To keep the server light, a fair sample of ${L.sample.samplePct}% of coins was used.` : ''}`,
    `- Costs included in every pretend trade: network fee, ${cfg.swapCostPercent}% exchange fee + price movement and the extra slippage from settings.js, on every buy and every sell (${money(sizeUsd)} trades).`, '');
  add('WHAT IT LEARNED');
  if (L.note) add(`- ${L.note}`);
  if (L.signs && L.signs.rises.length) {
    add('Signs that came before rises (one condition each, selling plan: 20% stop-loss, sell all at +40%):');
    for (const s of L.signs.rises) add(`  + ${s.text}: ${trades(s)}`);
    add('Signs that came before crashes:');
    for (const s of L.signs.crashes) add(`  - ${s.text}: ${trades(s)}`);
  }
  const b = L.baseline;
  add(`Baseline "buy every coin that passes the scam checks" (20% stop-loss, sell all at +40%): learning weeks ${trades(b.train)}; newest week ${trades(b.test)}.`, '');
  const tested = L.tested || [];
  const passed = tested.filter((t) => t.passed);
  add(`RULES: ${L.rulesTried.toLocaleString('en-US')} rules tried while learning; the best ${tested.length} were luck-checked on the newest week; ${passed.length} passed.`,
    'A rule passes only if, on the newest week, it made a profit after costs, had at least 20 example trades, and beat the baseline with the same selling plan.', '');
  const show = (t, i) => {
    add(`${i + 1}. Buy when it passes all 4 scam checks and: ${t.text}.`,
      `   Sell: ${t.exitText}.`,
      `   Learning weeks: ${trades(t.train)}. Newest week: ${trades(t.test)} (baseline ${pct(t.baselineTest.mean)}).`,
      `   ${t.passed ? 'PASSED' + (t.alreadyRunning ? ' (the same idea is already running as a version)' : t.duplicate ? ' (picks mostly the same coins as a better rule, so not started separately)' : t.triedBefore ? ' (the same idea was tried before as a version and switched off, so not started again)' : '') : 'FAILED: ' + t.why.join('; ')}.`);
  };
  const byTest = [...tested].sort((a, b) => b.test.mean - a.test.mean);
  if (tested.length) {
    add('BEST RULES (by their result on the newest week)');
    byTest.slice(0, 5).forEach(show);
    add('', 'WORST RULES (looked good while learning, had the lowest results on the newest week)');
    byTest.slice(-3).reverse().forEach(show);
    add('');
  }
  add('VERSIONS');
  if (!r.started.length && !r.stopped.length && !r.promoted.length) add('- No changes this week.');
  for (const x of r.started) add(`- STARTED Explore version ${x.key}: buy when ${x.rule}; sell ${x.exit}.`, `  Why: ${x.why}`);
  for (const x of r.stopped) add(`- SWITCHED OFF ${x.key}. Why: ${x.why}`);
  for (const x of r.promoted) add(`- PROMOTED ${x.from} -> new Candidate version ${x.key}. Why: ${x.why}`);
  for (const n of r.notes) add(`- Note: ${n}`);
  if (r.live && r.live.length) {
    add('', 'Lab versions before this run (paper results so far):');
    for (const v of r.live) add(`- ${v.name} [${v.tier}]: ${v.n} trades, ${money(v.totalUsd)} in total${v.n ? `, ${pct(v.mean)} per trade` : ''}${v.restarts ? `, ${v.restarts} restarts` : ''}.`);
  }
  add('', 'SUGGESTIONS FOR YOU (the Lab never makes limits looser by itself)');
  if (!r.suggestions.length) add('- None this week.');
  for (const s of r.suggestions) add(`- ${s}`);
  add('', 'HOW THE TRADES WERE PRETENDED',
    '- Each possible buy uses the recorded price nearest to the snapshot (within 3 minutes), then the prices recorded after it (every 5-15 minutes, for 24 hours).',
    '- Profit targets are sold exactly at the target, never higher. When a stop-loss and a target could both have happened between two recorded prices, the stop-loss is assumed to have happened first.',
    '- A coin with no price any more counts as worth $0. A trade still open after 24 hours is counted as sold at the last price.',
    `- One trade per coin at a time, and no buying the same coin again within 60 minutes after selling, like paper trading.`,
    `- Run time: ${L.seconds != null ? L.seconds.toFixed(0) : '?'} seconds.`);
  return lines.join('\n');
}

function save(dataDir, report, now) {
  const dir = path.join(dataDir, 'reports');
  fs.mkdirSync(dir, { recursive: true });
  let name = `lab-report-${stampOf(now).replace(' ', '-').replace(':', '')}`;
  for (let i = 2; fs.existsSync(path.join(dir, name + '.txt')); i++) name = name.replace(/(-\d+)?$/, '') + '-' + i;
  const learning = { ...report.learning };
  if (learning.tested) learning.tested = learning.tested.map(({ conds, ...t }) => t);
  fs.writeFileSync(path.join(dir, name + '.json'), JSON.stringify({ ...report, learning }, null, 1));
  fs.writeFileSync(path.join(dir, name + '.txt'), report.text);
  return { name: name + '.txt', short: !!report.short, started: report.started.length, stopped: report.stopped.length, promoted: report.promoted.length };
}

module.exports = { runLab, normLab, versionResults };

// Run as a separate program (from lab.js): low priority, so trading always goes first.
if (require.main === module) {
  try { os.setPriority(19); } catch { /* not allowed: fine */ }
  const dataDir = process.env.BOT_DATA_DIR || path.join(__dirname, 'data');
  const send = (m) => { if (process.send) process.send(m); else console.log(JSON.stringify(m)); };
  try {
    const settings = require('./settings');
    const result = runLab({ dataDir, settings, trigger: process.argv[2] || 'schedule' });
    send({ ok: true, result });
    process.exit(0);
  } catch (err) {
    send({ ok: false, error: err.message, stack: String(err.stack || '').split('\n').slice(0, 4).join(' | ') });
    process.exit(1);
  }
}
