// The Recorder's storage: one SQLite file (data/recorder.db), using Node's built-in SQLite
// (nothing to install). It runs inside its own worker thread (recorder-worker.js), so saving,
// cleaning up and calculating never slow down the trading engine.
//
// What is stored (all times are Unix seconds, UTC):
//   coins      one row per coin ever seen: when first/last seen, whether it is in the followed sample
//   pools      pool addresses (stored once, referred to by number to save space)
//   texts      scam-check reasons (each different sentence stored once)
//   snapshots  every 5 minutes: every meme coin on the Newest + Trending lists, with price, market
//              cap, liquidity, volume, buys/sells, age, pump.fun graduation and scam-check results
//   prices     the followed coins' Jupiter price + liquidity, every 5-15 minutes for 24 hours
//              (price empty = Jupiter had no price: no trading, maybe a dead coin)
//   outcomes   for each snapshot (once 24 h have passed): % change after 15 min, 1 h, 4 h, 24 h,
//              plus the lowest and highest point in between (lo/hi)
//   gaps       times when nothing (or less) could be recorded, and why
//   cycles     one row per 5-minute round: how many coins, requests, data used, sample size
// The view `snapshot_view` joins everything into one readable table for analysis.

const fs = require('fs');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');

const DAY = 86400;
const HARD_MAX_BYTES = 2 * 1024 ** 3; // owner's rule: under 2 GB, whatever settings say
// Horizons: minutes after the snapshot, and how far (minutes) the nearest price may be from that time.
const HORIZONS = [[15, 3], [60, 5], [240, 10], [1440, 15]];
const BASE_TOLERANCE = 180; // the starting price must be within 3 minutes of the snapshot
const CODE = { PASS: 1, FAIL: 0, CHECKING: 2 };
const CHECK_NAMES = ['sellable', 'creator', 'holders', 'depth'];

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS coins (
  id INTEGER PRIMARY KEY, mint TEXT NOT NULL UNIQUE, symbol TEXT, name TEXT,
  first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL, follow_until INTEGER NOT NULL,
  sampled INTEGER NOT NULL, sample_pct REAL NOT NULL, last_priced INTEGER, pool_created INTEGER);
CREATE INDEX IF NOT EXISTS coins_follow ON coins(follow_until);
CREATE TABLE IF NOT EXISTS pools (id INTEGER PRIMARY KEY, address TEXT NOT NULL UNIQUE, coin_id INTEGER NOT NULL, dex TEXT);
CREATE TABLE IF NOT EXISTS texts (id INTEGER PRIMARY KEY, text TEXT NOT NULL UNIQUE);
CREATE TABLE IF NOT EXISTS snapshots (
  id INTEGER PRIMARY KEY, t INTEGER NOT NULL, coin_id INTEGER NOT NULL, pool_id INTEGER NOT NULL, lists INTEGER NOT NULL,
  price REAL, mcap REAL, fdv REAL, liq REAL, vol5m REAL, vol1h REAL, vol24h REAL,
  buys5m INTEGER, sells5m INTEGER, buys1h INTEGER, sells1h INTEGER, chg5m REAL, chg1h REAL,
  age_min INTEGER, graduated INTEGER, overall INTEGER,
  sellable INTEGER, sellable_why INTEGER, creator INTEGER, creator_why INTEGER,
  holders INTEGER, holders_why INTEGER, depth INTEGER, depth_why INTEGER);
CREATE INDEX IF NOT EXISTS snapshots_t ON snapshots(t);
CREATE INDEX IF NOT EXISTS snapshots_coin ON snapshots(coin_id, t);
CREATE TABLE IF NOT EXISTS prices (coin_id INTEGER NOT NULL, t INTEGER NOT NULL, price REAL, liq REAL,
  PRIMARY KEY (coin_id, t)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS outcomes (snapshot_id INTEGER PRIMARY KEY, base REAL, base_t INTEGER,
  p15 REAL, lo15 REAL, hi15 REAL, p60 REAL, lo60 REAL, hi60 REAL,
  p240 REAL, lo240 REAL, hi240 REAL, p1440 REAL, lo1440 REAL, hi1440 REAL, noprice_after_min INTEGER);
CREATE TABLE IF NOT EXISTS gaps (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER, note TEXT);
CREATE TABLE IF NOT EXISTS cycles (t INTEGER PRIMARY KEY, list_rows INTEGER, list_coins INTEGER, due INTEGER,
  priced INTEGER, requests INTEGER, bytes INTEGER, sample_pct REAL, low_data INTEGER, note TEXT);
DROP VIEW IF EXISTS snapshot_view;
CREATE VIEW snapshot_view AS
SELECT s.id, datetime(s.t, 'unixepoch') AS time_utc, s.t, c.mint, c.symbol, p.address AS pool, p.dex,
  CASE s.lists WHEN 1 THEN 'new' WHEN 2 THEN 'trending' ELSE 'new+trending' END AS lists,
  s.price AS price_gecko, s.mcap, s.fdv, s.liq, s.vol5m, s.vol1h, s.vol24h, s.buys5m, s.sells5m, s.buys1h, s.sells1h,
  s.chg5m, s.chg1h, s.age_min, s.graduated,
  ${['overall', ...CHECK_NAMES].map((k) => `CASE s.${k} WHEN 1 THEN 'PASS' WHEN 0 THEN 'FAIL' WHEN 2 THEN 'CHECKING' END AS ${k}`).join(', ')},
  ${CHECK_NAMES.map((k) => `t_${k}.text AS ${k}_why`).join(', ')},
  c.sampled AS followed, c.sample_pct,
  o.base AS price_jupiter, o.p15, o.lo15, o.hi15, o.p60, o.lo60, o.hi60, o.p240, o.lo240, o.hi240,
  o.p1440, o.lo1440, o.hi1440, o.noprice_after_min
FROM snapshots s JOIN coins c ON c.id = s.coin_id LEFT JOIN pools p ON p.id = s.pool_id
  ${CHECK_NAMES.map((k) => `LEFT JOIN texts t_${k} ON t_${k}.id = s.${k}_why`).join(' ')}
  LEFT JOIN outcomes o ON o.snapshot_id = s.id;
`;

const bucketOf = (mint) => crypto.createHash('sha1').update(mint).digest().readUInt32BE(0) % 10000 / 100; // 0.00-99.99
const numOrNull = (v) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));
const fileSize = (f) => { try { return fs.statSync(f).size; } catch { return 0; } };

// Settings with safe defaults (settings.js -> recorder).
function normCfg(c = {}, lowData = false) {
  const n = (v, d, min = 0) => (Number.isFinite(Number(v)) && Number(v) >= min ? Number(v) : d);
  const mode = (lowData ? c.lowData : c.normal) || {};
  const def = lowData ? { fast: 15, slow: 60, req: 4, gap: 20 } : { fast: 5, slow: 15, req: 20, gap: 12 };
  return {
    snapshotMinutes: n(c.snapshotMinutes, 5, 1),
    followHours: n(c.followHours, 24, 1),
    fastForHours: n(c.fastForHours, 2, 0),
    keepWeeks: n(c.keepWeeks, 10, 1),
    maxBytes: Math.min(HARD_MAX_BYTES, n(c.maxStorageGb, 2, 0.05) * 1024 ** 3),
    fastEveryMinutes: n(mode.fastEveryMinutes, def.fast, 1),
    slowEveryMinutes: n(mode.slowEveryMinutes, def.slow, 1),
    maxRequestsPerCycle: Math.floor(n(mode.maxRequestsPerCycle, def.req, 0)),
    secondsBetweenRequests: n(mode.secondsBetweenRequests, def.gap, 2),
    lowData,
  };
}

class RecorderDb {
  constructor(file) {
    this.file = file;
    this.db = new DatabaseSync(file);
    const db = this.db;
    db.exec('PRAGMA auto_vacuum = INCREMENTAL'); // only takes effect on a brand-new file: lets deleted space be given back
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');
    db.exec(SCHEMA);
    // Which source each follow-up price came from: empty = Jupiter, 1 = DexScreener (backup while Jupiter was down).
    if (!db.prepare('PRAGMA table_info(prices)').all().some((c) => c.name === 'src')) db.exec('ALTER TABLE prices ADD COLUMN src INTEGER');
    this.textIds = new Map();
    this.coinIds = new Map();
    this.cached = {};
    const q = (sql) => db.prepare(sql);
    this.q = {
      getMeta: q('SELECT value FROM meta WHERE key = ?'),
      setMeta: q('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'),
      coinByMint: q('SELECT id, sampled FROM coins WHERE mint = ?'),
      addCoin: q('INSERT INTO coins (mint, symbol, name, first_seen, last_seen, follow_until, sampled, sample_pct, pool_created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'),
      seenCoin: q('UPDATE coins SET last_seen = ?, follow_until = MAX(follow_until, ?), symbol = COALESCE(?, symbol) WHERE id = ?'),
      poolByAddr: q('SELECT id FROM pools WHERE address = ?'),
      addPool: q('INSERT INTO pools (address, coin_id, dex) VALUES (?, ?, ?)'),
      textId: q('SELECT id FROM texts WHERE text = ?'),
      addText: q('INSERT INTO texts (text) VALUES (?)'),
      addSnap: q(`INSERT INTO snapshots (t, coin_id, pool_id, lists, price, mcap, fdv, liq, vol5m, vol1h, vol24h, buys5m, sells5m,
        buys1h, sells1h, chg5m, chg1h, age_min, graduated, overall, sellable, sellable_why, creator, creator_why, holders, holders_why, depth, depth_why)
        VALUES (${Array(28).fill('?').join(', ')})`),
      addPrice: q('INSERT OR REPLACE INTO prices (coin_id, t, price, liq, src) VALUES (?, ?, ?, ?, ?)'),
      priced: q('UPDATE coins SET last_priced = ? WHERE id = ?'),
      openGap: q('SELECT id FROM gaps WHERE kind = ? AND end IS NULL'),
      addGap: q('INSERT INTO gaps (kind, start, end, note) VALUES (?, ?, ?, ?)'),
      closeGap: q('UPDATE gaps SET end = ? WHERE id = ?'),
      addCycle: q(`INSERT OR REPLACE INTO cycles (t, list_rows, list_coins, due, priced, requests, bytes, sample_pct, low_data, note)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      followed: q('SELECT id, mint, first_seen, last_seen, last_priced FROM coins WHERE sampled = 1 AND follow_until >= ?'),
      load: q(`SELECT COUNT(*) AS n, SUM(CASE WHEN ? - first_seen < ? OR ? - last_seen < 3600 THEN 1 ELSE 0 END) AS fast
        FROM coins WHERE follow_until >= ?`),
      pricesFor: q('SELECT t, price FROM prices WHERE coin_id = ? AND t BETWEEN ? AND ? ORDER BY t'),
      addOutcome: q(`INSERT OR REPLACE INTO outcomes (snapshot_id, base, base_t, p15, lo15, hi15, p60, lo60, hi60, p240, lo240, hi240,
        p1440, lo1440, hi1440, noprice_after_min) VALUES (${Array(16).fill('?').join(', ')})`),
      readySnaps: q(`SELECT s.id, s.t, s.coin_id, c.sampled FROM snapshots s JOIN coins c ON c.id = s.coin_id
        WHERE s.id > ? AND s.t < ? ORDER BY s.id LIMIT ?`),
    };
  }

  meta(key, value) {
    if (value === undefined) { const r = this.q.getMeta.get(key); return r ? r.value : null; }
    this.q.setMeta.run(key, String(value));
    return value;
  }

  tx(fn) {
    this.db.exec('BEGIN');
    try { const r = fn(); this.db.exec('COMMIT'); return r; } catch (e) { try { this.db.exec('ROLLBACK'); } catch { /* already gone */ } throw e; }
  }

  textId(text) {
    if (text == null || text === '') return null;
    text = String(text).slice(0, 1000);
    let id = this.textIds.get(text);
    if (id) return id;
    const row = this.q.textId.get(text);
    id = row ? row.id : Number(this.q.addText.run(text).lastInsertRowid);
    if (this.textIds.size > 20000) this.textIds.clear();
    this.textIds.set(text, id);
    return id;
  }

  coinId(mint) {
    let id = this.coinIds.get(mint);
    if (id) return id;
    const row = this.q.coinByMint.get(mint);
    if (!row) return null;
    if (this.coinIds.size > 50000) this.coinIds.clear();
    this.coinIds.set(mint, row.id);
    return row.id;
  }

  // What share (%) of NEW coins can be followed, so the followed set fits the request budget.
  // Counts every coin being watched right now (followed or not), as if all were followed.
  samplePercent(t, c) {
    const capacity = c.maxRequestsPerCycle * 50 * 0.8; // keep 20% spare
    if (capacity <= 0) return 0;
    const r = this.q.load.get(t, c.fastForHours * 3600, t, t);
    const fast = r.fast || 0;
    const slow = (r.n || 0) - fast;
    const perCycle = fast * Math.min(1, c.snapshotMinutes / c.fastEveryMinutes) + slow * Math.min(1, c.snapshotMinutes / c.slowEveryMinutes);
    if (perCycle <= capacity) return 100;
    return Math.max(1, Math.floor((capacity / perCycle) * 100));
  }

  // rows: [{ mint, symbol, name, pool, dex, lists, price, ..., checks: {sellable:{status,reason},...}, overall, graduated }]
  saveSnapshot(t, rows, cfgRaw, lowData) {
    const c = normCfg(cfgRaw, lowData);
    const pct = this.samplePercent(t, c);
    let newCoins = 0;
    const coinsInRound = new Set();
    this.tx(() => {
      for (const r of rows) {
        if (!r.mint || !r.pool) continue;
        let id = this.coinId(r.mint);
        const followUntil = t + c.followHours * 3600;
        if (!id) {
          const sampled = bucketOf(r.mint) < pct ? 1 : 0;
          const created = r.createdAt ? Math.floor(Date.parse(r.createdAt) / 1000) || null : null;
          id = Number(this.q.addCoin.run(r.mint, r.symbol || null, r.name || null, t, t, followUntil, sampled, pct, created).lastInsertRowid);
          this.coinIds.set(r.mint, id);
          newCoins++;
        } else {
          this.q.seenCoin.run(t, followUntil, r.symbol || null, id);
        }
        coinsInRound.add(id);
        let pool = this.q.poolByAddr.get(r.pool);
        const poolId = pool ? pool.id : Number(this.q.addPool.run(r.pool, id, r.dex || null).lastInsertRowid);
        const ck = r.checks || {};
        const code = (s) => (s && s in CODE ? CODE[s] : null);
        const age = r.createdAt ? Math.max(0, Math.round((t * 1000 - Date.parse(r.createdAt)) / 60000)) : null;
        this.q.addSnap.run(t, id, poolId, r.lists || 1, numOrNull(r.price), numOrNull(r.mcap), numOrNull(r.fdv), numOrNull(r.liq),
          numOrNull(r.vol5m), numOrNull(r.vol1h), numOrNull(r.vol24h), numOrNull(r.buys5m), numOrNull(r.sells5m),
          numOrNull(r.buys1h), numOrNull(r.sells1h), numOrNull(r.chg5m), numOrNull(r.chg1h), Number.isFinite(age) ? age : null,
          r.graduated == null ? null : r.graduated ? 1 : 0, code(r.overall),
          ...CHECK_NAMES.flatMap((k) => [code(ck[k] && ck[k].status), this.textId(ck[k] && ck[k].reason)]));
      }
    });
    return { saved: rows.length, coins: coinsInRound.size, newCoins, samplePct: pct };
  }

  // Which followed coins need a new price now. Coins on the list in this round come first
  // (their price is the starting point for "what happened next"), then the longest-waiting.
  due(t, cfgRaw, lowData, roundT) {
    const c = normCfg(cfgRaw, lowData);
    const out = [];
    for (const r of this.q.followed.all(t)) {
      const fast = t - r.first_seen < c.fastForHours * 3600 || t - r.last_seen < 3600;
      const every = (fast ? c.fastEveryMinutes : c.slowEveryMinutes) * 60;
      if (r.last_priced != null && t - r.last_priced < every - 60) continue; // 1 minute slack
      out.push({ mint: r.mint, onList: roundT != null && r.last_seen === roundT ? 1 : 0, fast: fast ? 1 : 0, last: r.last_priced ?? 0 });
    }
    out.sort((a, b) => b.onList - a.onList || b.fast - a.fast || a.last - b.last);
    const max = c.maxRequestsPerCycle * 50;
    return { total: out.length, mints: out.slice(0, max).map((x) => x.mint), max };
  }

  savePrices(items) {
    let n = 0;
    this.tx(() => {
      for (const it of items) {
        const id = this.coinId(it.mint);
        if (!id) continue;
        this.q.addPrice.run(id, it.t, numOrNull(it.price), numOrNull(it.liq), it.src === 'dexscreener' ? 1 : null);
        this.q.priced.run(it.t, id);
        n++;
      }
    });
    return n;
  }

  // A gap = a time when the recorder could not record (fully or partly). kind -> note (on) or null (off).
  setConditions(t, conditions) {
    this.tx(() => {
      for (const [kind, note] of Object.entries(conditions)) {
        const open = this.q.openGap.get(kind);
        if (note && !open) this.q.addGap.run(kind, t, null, note);
        else if (!note && open) this.q.closeGap.run(t, open.id);
      }
    });
  }

  // Called when the recorder starts: was the bot (or the recorder) off for a while?
  startup(t, cfgRaw) {
    const c = normCfg(cfgRaw);
    const last = Number(this.meta('last_alive')) || null;
    this.tx(() => {
      // Anything still "open" from before stopped when the bot stopped.
      for (const g of this.db.prepare('SELECT id, start FROM gaps WHERE end IS NULL').all()) this.q.closeGap.run(Math.max(g.start, last || g.start), g.id);
      // "Still alive" is saved every minute, so a longer silence means at least one round was missed.
      if (last && t - last > c.snapshotMinutes * 60 + 90) {
        this.q.addGap.run('bot-off', last, t, 'The bot was not running (power cut, crash, restart or computer off).');
      }
    });
    this.alive(t);
  }

  alive(t) { this.meta('last_alive', t); }

  saveCycle(t, info) {
    this.q.addCycle.run(t, info.listRows ?? 0, info.listCoins ?? 0, info.due ?? 0, info.priced ?? 0, info.requests ?? 0,
      Math.round(info.bytes || 0), info.samplePct ?? null, info.lowData ? 1 : 0, info.note || null);
    this.alive(t);
    this.cached = {}; // recount for the page after every round
  }

  // Fill in "what happened next" for snapshots that are at least 24 h 20 min old.
  // Works in small batches so the worker can answer other messages in between.
  computeOutcomes(now, maxMs = 200) {
    const started = Date.now();
    const ready = now - (1440 + 20) * 60;
    let cursor = Number(this.meta('outcome_cursor')) || 0;
    let done = 0;
    while (Date.now() - started < maxMs) {
      const batch = this.q.readySnaps.all(cursor, ready, 200);
      if (!batch.length) break;
      this.tx(() => {
        for (const s of batch) {
          if (s.sampled) { this.outcomeFor(s); done++; }
          cursor = s.id;
        }
        this.meta('outcome_cursor', cursor);
      });
    }
    return done;
  }

  outcomeFor(s) {
    const pts = this.q.pricesFor.all(s.coin_id, s.t - BASE_TOLERANCE, s.t + (1440 + 15) * 60);
    let base = null;
    for (const p of pts) {
      if (p.price == null || p.price <= 0 || Math.abs(p.t - s.t) > BASE_TOLERANCE) continue;
      if (!base || Math.abs(p.t - s.t) < Math.abs(base.t - s.t)) base = p;
    }
    const vals = [s.id, base ? base.price : null, base ? base.t : null];
    let noPrice = null;
    if (base) {
      const ch = (price) => (price / base.price - 1) * 100;
      const after = pts.filter((p) => p.t > base.t);
      const gone = after.find((p) => p.price == null);
      if (gone) noPrice = Math.round((gone.t - base.t) / 60);
      for (const [min, tol] of HORIZONS) {
        const target = base.t + min * 60;
        let near = null;
        for (const p of after) if (Math.abs(p.t - target) <= tol * 60 && (!near || Math.abs(p.t - target) < Math.abs(near.t - target))) near = p;
        const end = near ? near.t : target;
        const between = after.filter((p) => p.t <= end && p.price != null && p.price > 0).map((p) => ch(p.price));
        vals.push(near && near.price != null ? ch(near.price) : null,
          between.length ? Math.min(...between) : null, between.length ? Math.max(...between) : null);
      }
    } else {
      for (let i = 0; i < HORIZONS.length * 3; i++) vals.push(null);
    }
    vals.push(noPrice);
    this.q.addOutcome.run(...vals);
  }

  // Delete data older than keepWeeks, and the oldest days if the file is near its size limit.
  // Small steps (limited time) so nothing is blocked for long.
  // forceCutoff: delete everything older than this (used when the disk is almost full).
  cleanup(now, cfgRaw, maxMs = 500, forceCutoff = null) {
    const c = normCfg(cfgRaw);
    const started = Date.now();
    let cutoff = now - c.keepWeeks * 7 * DAY;
    const sizeNow = this.usedBytes();
    let reason = 'older than ' + c.keepWeeks + ' weeks';
    if (forceCutoff != null && forceCutoff > cutoff) { cutoff = forceCutoff; reason = 'disk almost full: oldest day deleted'; }
    if (sizeNow > c.maxBytes * 0.9) {
      const oldest = this.db.prepare('SELECT MIN(t) AS t FROM snapshots').get().t;
      if (oldest != null) { cutoff = Math.max(cutoff, Math.min(now - DAY, oldest + DAY)); reason = 'storage limit reached'; }
    }
    let deleted = 0;
    const del = (sql, ...args) => { deleted += Number(this.db.prepare(sql).run(...args).changes); };
    while (Date.now() - started < maxMs) {
      const before = deleted;
      this.tx(() => {
        del('DELETE FROM snapshots WHERE id IN (SELECT id FROM snapshots WHERE t < ? ORDER BY id LIMIT 5000)', cutoff);
        const firstSnap = this.db.prepare('SELECT MIN(id) AS id FROM snapshots').get().id;
        del('DELETE FROM outcomes WHERE snapshot_id < ?', firstSnap ?? Number.MAX_SAFE_INTEGER);
        for (const r of this.db.prepare('SELECT id FROM coins WHERE first_seen < ? LIMIT 2000').all(cutoff)) {
          del('DELETE FROM prices WHERE coin_id = ? AND t < ?', r.id, cutoff);
        }
        const gone = this.db.prepare('SELECT id, mint FROM coins WHERE last_seen < ? AND follow_until < ? LIMIT 2000').all(cutoff, cutoff);
        for (const r of gone) {
          if (this.db.prepare('SELECT 1 FROM snapshots WHERE coin_id = ? LIMIT 1').get(r.id)) continue;
          del('DELETE FROM prices WHERE coin_id = ?', r.id);
          del('DELETE FROM pools WHERE coin_id = ?', r.id);
          del('DELETE FROM coins WHERE id = ?', r.id);
          this.coinIds.delete(r.mint);
        }
        del('DELETE FROM gaps WHERE end IS NOT NULL AND end < ?', cutoff);
        del('DELETE FROM cycles WHERE t < ?', cutoff);
      });
      if (deleted === before) break;
    }
    if (deleted) {
      this.db.exec('PRAGMA incremental_vacuum(20000)'); // give freed space back to the disk (in steps)
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      this.meta('last_cleanup', JSON.stringify({ at: now, deleted, reason }));
    }
    return { deleted, reason };
  }

  // Disk almost full: delete the OLDEST day of Recorder data (never the newest day). Returns what was deleted.
  trimOldestDay(now, cfgRaw) {
    const r = this.db.prepare('SELECT MIN(t) AS a, MAX(t) AS b FROM snapshots').get();
    if (r.a == null || r.b - r.a < 2 * DAY) return { deleted: 0, days: r.a == null ? 0 : (r.b - r.a) / DAY, note: 'only the newest day is left' };
    const cutoff = Math.min(r.a + DAY, now - DAY);
    let total = 0;
    for (let i = 0; i < 50; i++) { const x = this.cleanup(now, cfgRaw, 2000, cutoff); total += x.deleted; if (!x.deleted) break; }
    this.db.exec('PRAGMA incremental_vacuum'); // give ALL freed space back to the disk
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    this.cached = {};
    return { deleted: total, from: r.a, to: cutoff, bytes: this.usedBytes() };
  }

  usedBytes() { return fileSize(this.file) + fileSize(this.file + '-wal'); }

  // Numbers for the Paper Trading page.
  stats(now) {
    const db = this.db;
    // Counting big tables takes a moment, so those counts are refreshed every 5 minutes.
    if (!this.cached.at || now - this.cached.at > 300) {
      this.cached = {
        at: now,
        snapshots: db.prepare('SELECT COUNT(*) AS n FROM snapshots').get().n,
        prices: db.prepare('SELECT COUNT(*) AS n FROM prices').get().n,
        outcomes: db.prepare('SELECT COUNT(*) AS n FROM outcomes').get().n,
        coins: db.prepare('SELECT COUNT(*) AS n FROM coins').get().n,
      };
    }
    const range = db.prepare('SELECT MIN(t) AS a, MAX(t) AS b FROM snapshots').get();
    const day = now - DAY;
    const following = db.prepare('SELECT COUNT(*) AS n FROM coins WHERE sampled = 1 AND follow_until >= ?').get(now).n;
    const watching = db.prepare('SELECT COUNT(*) AS n FROM coins WHERE follow_until >= ?').get(now).n;
    const seen24 = db.prepare('SELECT COUNT(*) AS n, SUM(sampled) AS s FROM coins WHERE first_seen >= ?').get(day);
    const cyc24 = db.prepare('SELECT COUNT(*) AS n, SUM(bytes) AS b, SUM(requests) AS r, MIN(t) AS first FROM cycles WHERE t >= ?').get(day);
    const startToday = Math.floor(new Date(new Date(now * 1000).toDateString()).getTime() / 1000);
    const today = db.prepare('SELECT SUM(bytes) AS b FROM cycles WHERE t >= ?').get(startToday);
    const last = db.prepare('SELECT * FROM cycles ORDER BY t DESC LIMIT 1').get() || null;
    const short = db.prepare("SELECT COUNT(*) AS n FROM cycles WHERE t >= ? AND due > priced").get(day).n;
    const gaps = db.prepare('SELECT kind, start, end, note FROM gaps ORDER BY start DESC LIMIT 100').all();
    const gapSec = db.prepare('SELECT kind, SUM(COALESCE(end, ?) - MAX(start, ?)) AS s FROM gaps WHERE COALESCE(end, ?) > ? GROUP BY kind').all(now, day, now, day);
    let cleanup = null;
    try { cleanup = JSON.parse(this.meta('last_cleanup')); } catch { /* none yet */ }
    // Data per day: measured over the hours the recorder actually ran in the last 24 h.
    const ranHours = cyc24.n ? Math.max(1 / 12, Math.min(24, (now - cyc24.first) / 3600 + 1 / 12)) : 0;
    return {
      ...this.cached,
      firstAt: range.a, lastAt: range.b,
      daysOfData: range.a != null ? (range.b - range.a) / DAY : 0,
      following, watching,
      seen24h: seen24.n || 0, sampled24h: seen24.s || 0,
      bytesUsed: this.usedBytes(),
      bytes24h: cyc24.b || 0, bytesToday: today.b || 0, requests24h: cyc24.r || 0,
      perDayBytes: ranHours ? ((cyc24.b || 0) / ranHours) * 24 : 0,
      measuredHours: ranHours,
      cyclesShort24h: short,
      lastCycle: last,
      gaps, gapSeconds24h: Object.fromEntries(gapSec.map((g) => [g.kind, g.s])),
      cleanup,
    };
  }

  close() { try { this.db.close(); } catch { /* already closed */ } }
}

module.exports = { RecorderDb, normCfg, bucketOf, HORIZONS, HARD_MAX_BYTES };
