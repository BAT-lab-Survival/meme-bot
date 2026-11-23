// The Recorder's worker thread: owns data/recorder.db. All saving, cleaning up and
// "what happened next" calculations happen here, on a separate thread, so the trading
// engine on the main thread is never slowed down by the database.

const { parentPort, workerData } = require('worker_threads');
const { RecorderDb } = require('./recorder-db');

const rdb = new RecorderDb(workerData.file);
const nowSec = () => Math.floor(Date.now() / 1000);
let cfg = workerData.cfg || {};

const ops = {
  startup: ({ t }) => rdb.startup(t, cfg),
  snapshot: ({ t, rows, lowData }) => rdb.saveSnapshot(t, rows, cfg, lowData),
  due: ({ t, lowData, roundT }) => rdb.due(t, cfg, lowData, roundT),
  prices: ({ items }) => rdb.savePrices(items),
  conditions: ({ t, conditions }) => rdb.setConditions(t, conditions),
  cycle: ({ t, info }) => rdb.saveCycle(t, info),
  alive: ({ t }) => rdb.alive(t),
  stats: ({ t }) => rdb.stats(t),
  trimOldestDay: ({ t }) => rdb.trimOldestDay(t, cfg),
  settings: ({ value }) => { cfg = value || {}; return true; },
  close: () => { rdb.close(); return true; },
};

parentPort.on('message', (msg) => {
  let reply;
  try {
    reply = { id: msg.id, result: ops[msg.op](msg.args || {}) };
  } catch (e) {
    reply = { id: msg.id, error: e.message };
  }
  parentPort.postMessage(reply);
});

// Housekeeping, in small steps: fill in outcomes every 30 seconds, clean up every 10 minutes.
let lastCleanup = 0;
setInterval(() => {
  try {
    rdb.computeOutcomes(nowSec());
    if (Date.now() - lastCleanup > 10 * 60_000) {
      lastCleanup = Date.now();
      rdb.cleanup(nowSec(), cfg);
    }
  } catch (e) {
    parentPort.postMessage({ log: `Recorder housekeeping problem (will retry): ${e.message}` });
  }
}, 30_000);
