// The bot's PROBLEM DIARY: every self-repair and problem worth knowing about (a data source
// switched to its backup, a part restarted by the watchdog, a crash, low disk space, a file that
// could not be saved) is written to data/system-events.jsonl. The System section of the Paper
// Trading page shows the last 7 days. The file keeps 60 days and stays small.

const fs = require('fs');
const path = require('path');

const DATA_DIR = process.env.BOT_DATA_DIR || path.join(__dirname, 'data');
const FILE = path.join(DATA_DIR, 'system-events.jsonl');
const KEEP_DAYS = 60;
const MAX_BYTES = 2 * 1024 * 1024;

const KINDS = {
  restart: 'Restart', crash: 'Crash / power cut', watchdog: 'Watchdog repair', source: 'Data source',
  disk: 'Disk space', save: 'Saving', memory: 'Memory', other: 'Other',
};

let memory = null; // recent events, loaded once
function load() {
  if (memory) return memory;
  memory = [];
  try {
    for (const line of fs.readFileSync(FILE, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try { memory.push(JSON.parse(line)); } catch { /* a half-written last line after a power cut: skipped */ }
    }
  } catch { /* no file yet */ }
  return memory;
}

function event(kind, text) {
  const e = { t: Date.now(), kind: KINDS[kind] ? kind : 'other', text: String(text).slice(0, 500) };
  load().push(e);
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.appendFileSync(FILE, JSON.stringify(e) + '\n');
    if (fs.statSync(FILE).size > MAX_BYTES) trim();
  } catch { /* disk full: it stays in memory and on the page */ }
  if (memory.length > 5000) memory = memory.slice(-3000);
}

// Keep only the last 60 days (or the newest half if still too big). Written safely.
function trim() {
  const cutoff = Date.now() - KEEP_DAYS * 86400_000;
  let keep = load().filter((e) => e.t >= cutoff);
  let text = keep.map((e) => JSON.stringify(e)).join('\n') + '\n';
  if (text.length > MAX_BYTES) { keep = keep.slice(Math.floor(keep.length / 2)); text = keep.map((e) => JSON.stringify(e)).join('\n') + '\n'; }
  memory = keep;
  try { require('./safe-file').writeAtomic(FILE, text, { spare: false }); } catch { /* try again next time */ }
}

function recent(days = 7) {
  const cutoff = Date.now() - days * 86400_000;
  return load().filter((e) => e.t >= cutoff).reverse();
}

// Data sources and safe saving report their problems here.
require('./safe-file').setEventSink(event);
require('./sources').setEventSink(event);

module.exports = { event, recent, trim, KINDS, FILE };
