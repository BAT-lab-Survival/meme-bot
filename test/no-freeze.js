// Test: trading never freezes on a very slow / hanging connection.
//  - a request that hangs gives up within its total time budget (priority 0 and 1);
//  - a trading step that hangs is stopped, gives the lock up, and can no longer trade;
//  - getSolPrice answers within 45 seconds even when the SOL request hangs.
// Run: node test/no-freeze.js  (~3 minutes)
const os = require('os');
const fs = require('fs');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'memebot-nofreeze-'));
process.env.BOT_DATA_DIR = path.join(TMP, 'data');
process.env.BOT_FAST_RETRY = '1';
fs.mkdirSync(process.env.BOT_DATA_DIR, { recursive: true });

const results = [];
const check = (ok, text) => { results.push(!!ok); console.log(ok ? 'PASS' : 'FAIL', text); };

// Fake internet that never answers (and ignores the abort signal, the worst case).
globalThis.fetch = () => new Promise(() => {});

const net = require('../net');
const checks = require('../checks');
const paper = require('../paper');
const T = paper._test;

(async () => {
  // 1) A hanging request with a 3-second budget gives up in time.
  let t0 = Date.now();
  let failed = false;
  try { await net.request('jupiter', 'https://lite-api.jup.ag/swap/v1/quote?x=1', {}, { priority: 0, maxMs: 3000 }); } catch { failed = true; }
  const took = Date.now() - t0;
  check(failed && took < 10_000, `a request that never answers gives up after ${(took / 1000).toFixed(1)} s (budget 3 s + 5 s hard limit)`);

  // 2) A step that hangs while holding the lock is stopped; the next step gets the lock.
  const ctx = { epoch: T.epoch(), cancelled: false, name: 'price' };
  const hung = T.runStep('price', () => T.withLock(() => new Promise(() => {})), ctx);
  t0 = Date.now();
  // A second step waits for the lock; the step limit (120 s) must free it.
  const second = T.loopCtx.run({ epoch: T.epoch(), cancelled: false }, () => T.withLock(async () => 'got the lock'));
  const realLimit = await Promise.race([second, new Promise((r) => setTimeout(() => r('timeout'), 130_000))]);
  check(realLimit === 'got the lock', `after a hanging step is stopped, the next step gets the lock (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
  let hungErr = null;
  try { await hung; } catch (e) { hungErr = e; }
  check(!!hungErr, 'the hanging step was stopped with a plain-words reason: ' + (hungErr && hungErr.message));
  check(T.loopCtx.run(ctx, () => T.stale()), 'a stopped step counts as stale, so it can never buy or sell');

  // 3) getSolPrice never waits more than ~45 s.
  t0 = Date.now();
  await checks.getSolPrice();
  const solTook = Date.now() - t0;
  check(solTook < 50_000, `getSolPrice answered after ${(solTook / 1000).toFixed(0)} s even though the internet hangs`);

  const ok = results.every(Boolean);
  console.log(`\n${results.filter(Boolean).length} of ${results.length} checks passed.`);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* temp */ }
  process.exit(ok ? 0 : 1);
})();
