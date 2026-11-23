// The list of paper-trading versions added AUTOMATICALLY (by the Lab), kept in
// data/lab-versions.json. Versions A-D stay in settings.js and are not in this file.
//
// Two tiers (see LEARNING-PLAN.md):
//   - "explore":   pretend money only, can NEVER lead to real money. Looser limits
//                  (no daily loss stop, up to 10 open trades, restarts itself with a
//                  fresh $100 after a 25% loss). Scam checks always stay on.
//   - "candidate": all the CLAUDE.md safety rules, exactly like A-D.
//
// How the Lab uses this file (all functions return { ok: true, ... } or { ok: false, error }):
//   const lab = require('./lab-versions');
//   lab.addExplore({ name, entry, stopLossPercent, ... }, { reason: 'why' })  -> { ok, key }
//   lab.removeVersion('E', 'why')            // switch off: sells its open trades, then hidden
//   lab.promote('E', 'why', { retireSource }) // new Candidate copy with a fresh wallet -> { ok, key }
//   lab.list()                               // { versions: [...], history: [...] }
// The paper engine re-reads this file by itself within a few seconds (no restart needed),
// even if the Lab runs as a separate program.
//
// Rules this file enforces (the Lab cannot get around them):
//   - at most 8 active Explore versions; at most `maxLabCandidates` added Candidates
//   - stop-loss 10%-30%, trade size 1%-3% of the wallet, every version has a stop-loss
//   - a version letter is never used twice, so trade histories never mix
//   - nothing is ever deleted: switched-off versions are kept (marked "retired")

const fs = require('fs');
const path = require('path');

const DATA_DIR = process.env.BOT_DATA_DIR || path.join(__dirname, 'data');
const FILE = path.join(DATA_DIR, 'lab-versions.json');

// Hard limits from LEARNING-PLAN.md. settings.js may be stricter, never looser.
const LIMITS = {
  maxExploreVersions: 8,
  maxExploreOpenTrades: 10,
  exploreRestartLossPercent: 25,
  stopLossMin: 10, stopLossMax: 30,
  sizeMin: 1, sizeMax: 3,
};
const RESERVED_KEYS = ['A', 'B', 'C', 'D']; // the hand-made versions in settings.js

// Explore and Candidate are the only tiers. Only a Candidate can ever be considered for real money
// (and even then only after 200 trades, a profitable unseen test, and the owner's approval).
const canLeadToRealMoney = (tier) => tier === 'candidate';

// ---------------- reading & writing ----------------
let cache = null;
let cacheMtime = null;

function emptyFile() { return { versions: [], history: [] }; }

function read() {
  try {
    const mtime = fs.statSync(FILE).mtimeMs;
    if (cache && mtime === cacheMtime) return cache;
    const data = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (!Array.isArray(data.versions)) data.versions = [];
    if (!Array.isArray(data.history)) data.history = [];
    cache = data;
    cacheMtime = mtime;
    return cache;
  } catch (err) {
    if (err.code === 'ENOENT') { cache = emptyFile(); cacheMtime = null; return cache; }
    // Damaged file: keep using the last good copy (if any) rather than losing versions.
    if (cache) return cache;
    const spare = require('./safe-file').readJsonSafe(FILE).data; // or yesterday's spare copy
    if (spare && Array.isArray(spare.versions)) { cache = { history: [], ...spare }; cacheMtime = null; return cache; }
    throw new Error(`data/lab-versions.json could not be read (${err.message})`);
  }
}

function write(data) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  require('./safe-file').writeAtomic(FILE, JSON.stringify(data, null, 1)); // crash-proof, with yesterday's spare copy
  cache = data;
  try { cacheMtime = fs.statSync(FILE).mtimeMs; } catch { cacheMtime = null; }
}

// A fresh copy to change, so a failed change never leaves the cached copy half-edited.
const editable = () => JSON.parse(JSON.stringify(read()));

// ---------------- checking a version's rules ----------------
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const rules = require('./rules');
const ENTRY_NUMBERS = [...Object.keys(rules.FIELDS), 'rebuyCooldownMinutes'];
const MAX_CONDITIONS = 4; // simple, readable rules only
const EXIT_NUMBERS = ['takeProfitPercent', 'firstTargetPercent', 'firstSellFraction', 'secondTargetPercent',
  'trailingStartPercent', 'trailingDropPercent'];
const SIZE_PERCENTS = ['normalPercent', 'strongPercent', 'veryStrongPercent'];
const SIZE_OTHER = ['strongBuySellRatio', 'strongVolumePace', 'veryStrongBuySellRatio', 'veryStrongVolumePace'];

// Returns { plan } (only the known trading fields, in a fixed order) or { error } in plain words.
function cleanPlan(def) {
  if (!def || typeof def !== 'object') return { error: 'no rules given' };
  const name = String(def.name || '').trim();
  if (!name) return { error: 'every version needs a short name in plain words' };
  const e = def.entry;
  if (!e || typeof e !== 'object') return { error: 'a buy rule ("entry") is required' };
  const entry = {};
  for (const k of ENTRY_NUMBERS) {
    if (e[k] == null) continue; // left out = not checked
    if (!isNum(e[k])) return { error: `buy rule: ${k} must be a number or null` };
    entry[k] = e[k];
  }
  if (e.requireGraduatedFromPumpFun) entry.requireGraduatedFromPumpFun = true;
  const n = rules.conditionCount(entry);
  if (n < 1) return { error: 'the buy rule needs at least one condition' };
  if (n > MAX_CONDITIONS) return { error: `the buy rule has ${n} conditions; at most ${MAX_CONDITIONS} are allowed` };

  const sl = def.stopLossPercent;
  if (!isNum(sl) || sl < LIMITS.stopLossMin || sl > LIMITS.stopLossMax) {
    return { error: `stop-loss must be between ${LIMITS.stopLossMin}% and ${LIMITS.stopLossMax}% (got ${sl})` };
  }
  const plan = { name, entry, stopLossPercent: sl };
  for (const k of EXIT_NUMBERS) {
    if (def[k] == null) continue;
    if (!isNum(def[k]) || def[k] <= 0) return { error: `${k} must be a positive number` };
    plan[k] = def[k];
  }
  if (plan.firstSellFraction != null && plan.firstSellFraction > 1) return { error: 'firstSellFraction must be between 0 and 1' };
  if (plan.firstTargetPercent != null && plan.secondTargetPercent == null) return { error: 'firstTargetPercent needs a secondTargetPercent too' };
  if (def.targets != null) {
    if (!Array.isArray(def.targets)) return { error: 'targets must be a list' };
    plan.targets = [];
    for (const t of def.targets) {
      if (!t || !isNum(t.atPercent) || t.atPercent <= 0 || !isNum(t.sellPercentOfOriginal) || t.sellPercentOfOriginal <= 0 || t.sellPercentOfOriginal > 100) {
        return { error: 'each target needs atPercent > 0 and sellPercentOfOriginal between 0 and 100' };
      }
      plan.targets.push({ atPercent: t.atPercent, sellPercentOfOriginal: t.sellPercentOfOriginal });
    }
    plan.trailingAfterTargets = !!def.trailingAfterTargets;
  }
  if (def.sizing != null) {
    const z = def.sizing;
    if (typeof z !== 'object') return { error: 'sizing must be an object' };
    plan.sizing = {};
    for (const k of SIZE_PERCENTS) {
      if (!isNum(z[k]) || z[k] < LIMITS.sizeMin || z[k] > LIMITS.sizeMax) {
        return { error: `trade size ${k} must be between ${LIMITS.sizeMin}% and ${LIMITS.sizeMax}% of the wallet` };
      }
      plan.sizing[k] = z[k];
    }
    for (const k of SIZE_OTHER) {
      if (!isNum(z[k])) return { error: `sizing needs a number for ${k}` };
      plan.sizing[k] = z[k];
    }
  }
  return { plan };
}

// ---------------- version letters ----------------
// E, F, ... Z, then AA, AB, ... Never reuses a letter that was ever used (here, in settings.js, or in saved trades).
function keyName(n) { // 0 -> A, 25 -> Z, 26 -> AA
  let s = '';
  n += 1;
  while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); }
  return s;
}
function nextKey(data, extraUsed = []) {
  const used = new Set([...RESERVED_KEYS, ...data.versions.map((v) => v.key), ...extraUsed]);
  for (let i = 4; ; i++) { const k = keyName(i); if (!used.has(k)) return k; }
}
// Keys that already have saved trades (so a removed-by-hand file can't make a letter reused).
function keysInSavedTrades() {
  try { return Object.keys(JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'paper-state.json'), 'utf8')).versions || {}); } catch { return []; }
}

// ---------------- limits (settings may be stricter, never looser) ----------------
function exploreLimits(settingsExplore = {}) {
  const pos = (v, fb) => (isNum(Number(v)) && Number(v) > 0 ? Number(v) : fb);
  return {
    endDate: /^\d{4}-\d{2}-\d{2}$/.test(String(settingsExplore.endDate || '')) ? settingsExplore.endDate : '2027-02-28',
    maxVersions: Math.min(Math.floor(pos(settingsExplore.maxVersions, LIMITS.maxExploreVersions)), LIMITS.maxExploreVersions),
    maxOpenTrades: Math.min(Math.floor(pos(settingsExplore.maxOpenTrades, LIMITS.maxExploreOpenTrades)), LIMITS.maxExploreOpenTrades),
    restartAfterLossPercent: Math.min(pos(settingsExplore.restartAfterLossPercent, LIMITS.exploreRestartLossPercent), LIMITS.exploreRestartLossPercent),
    startingWalletUsd: pos(settingsExplore.startingWalletUsd, 100),
    maxLabCandidates: Math.floor(pos(settingsExplore.maxLabCandidates, 4)),
  };
}
function settingsExplore() {
  try { return require('./checks').getSettings().paper.explore || {}; } catch { return {}; }
}

const active = (data, tier) => data.versions.filter((v) => v.status === 'active' && (!tier || v.tier === tier));

function note(data, action, key, reason, extra = {}) {
  data.history.push({ time: new Date().toISOString(), action, key, reason: String(reason || ''), ...extra });
}

// ---------------- what the Lab calls ----------------
function addExplore(def, opts = {}) {
  const { plan, error } = cleanPlan(def);
  if (error) return { ok: false, error };
  const lim = exploreLimits(opts.settingsExplore || settingsExplore());
  const data = editable();
  if (active(data, 'explore').length >= lim.maxVersions) {
    return { ok: false, error: `already ${lim.maxVersions} Explore versions running (the most allowed); switch one off first` };
  }
  const key = nextKey(data, keysInSavedTrades());
  data.versions.push({ key, tier: 'explore', status: 'active', createdAt: new Date().toISOString(),
    reason: String(opts.reason || ''), source: opts.source || null, plan: { ...plan, name: `${key}: ${plan.name}` } });
  note(data, 'added', key, opts.reason, { tier: 'explore' });
  write(data);
  return { ok: true, key };
}

function removeVersion(key, reason) {
  const data = editable();
  const v = data.versions.find((x) => x.key === key);
  if (!v) return { ok: false, error: RESERVED_KEYS.includes(key) ? `version ${key} is a hand-made version in settings.js; only the owner can change it` : `no added version called ${key}` };
  if (v.status !== 'active') return { ok: false, error: `version ${key} is already switched off` };
  v.status = 'retired';
  v.retiredAt = new Date().toISOString();
  v.retiredReason = String(reason || '');
  note(data, 'removed', key, reason, { tier: v.tier });
  write(data);
  return { ok: true };
}

// A promoted idea is re-tested from zero as a Candidate (new letter, fresh wallet, all CLAUDE.md
// safety rules). Its Explore trades never count toward real money.
function promote(key, reason, opts = {}) {
  const data = editable();
  const src = data.versions.find((x) => x.key === key);
  if (!src) return { ok: false, error: `no added version called ${key}` };
  if (src.tier !== 'explore') return { ok: false, error: `version ${key} is already a Candidate` };
  const lim = exploreLimits(opts.settingsExplore || settingsExplore());
  if (active(data, 'candidate').length >= lim.maxLabCandidates) {
    return { ok: false, error: `already ${lim.maxLabCandidates} Candidate versions added by the Lab (the most allowed); switch one off first` };
  }
  const newKey = nextKey(data, keysInSavedTrades());
  const name = src.plan.name.replace(/^[A-Z]+:\s*/, '');
  data.versions.push({ key: newKey, tier: 'candidate', status: 'active', createdAt: new Date().toISOString(),
    reason: String(reason || ''), promotedFrom: key, plan: { ...src.plan, name: `${newKey}: ${name}` } });
  note(data, 'promoted', newKey, reason, { from: key, tier: 'candidate' });
  if (opts.retireSource && src.status === 'active') {
    src.status = 'retired';
    src.retiredAt = new Date().toISOString();
    src.retiredReason = `Promoted to Candidate ${newKey}.`;
    note(data, 'removed', key, src.retiredReason, { tier: 'explore' });
  }
  write(data);
  return { ok: true, key: newKey };
}

function list() { return JSON.parse(JSON.stringify(read())); }

module.exports = { FILE, LIMITS, RESERVED_KEYS, read, list, addExplore, removeVersion, promote, cleanPlan, exploreLimits, canLeadToRealMoney };
