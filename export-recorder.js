// EXPORT the Recorder's data to ONE file, to move it to the cloud server later.
//   Run:  double-click export-recorder.bat,  or  npm run export-recorder,
//         or press "Export to one file" in the Recorder section of the Paper Trading page.
// It is safe while the bot is running (it reads a consistent copy and changes nothing).
//
// Result: data/exports/recorder-export-<date>_<time>.db.gz  — a compressed SQLite database.
// On the server: unzip it (gunzip file.db.gz) and open it with any SQLite tool; the table
// "snapshot_view" has everything joined together. To save disk space, only the newest export
// is kept: older exports in data/exports are deleted after a new one succeeds.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { pipeline } = require('stream/promises');
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = process.env.BOT_DATA_DIR || path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'recorder.db');
const OUT_DIR = path.join(DATA_DIR, 'exports');
const asJson = process.argv.includes('--json');
const size = (b) => (b >= 1024 ** 3 ? (b / 1024 ** 3).toFixed(2) + ' GB' : (b / 1024 ** 2).toFixed(1) + ' MB');
const fileSize = (f) => { try { return fs.statSync(f).size; } catch { return 0; } };

function finish(result) {
  if (asJson) console.log(JSON.stringify({ result }));
  else if (result.ok) console.log(`\n  DONE. Exported to:\n  ${result.file}\n  Size: ${size(result.bytes)}\n`);
  else console.log(`\n  EXPORT DID NOT WORK: ${result.error}\n`);
  process.exitCode = result.ok ? 0 : 1;
}

(async () => {
  if (!fs.existsSync(DB_FILE)) return finish({ ok: false, error: 'There is no Recorder data yet (data/recorder.db not found). Start the bot and wait a few minutes.' });
  const dbBytes = fileSize(DB_FILE) + fileSize(DB_FILE + '-wal');
  // Room needed: a full copy for a moment, plus the compressed file.
  let free = null;
  try { const s = fs.statfsSync(DATA_DIR); free = Number(s.bavail) * Number(s.bsize); } catch { /* unknown */ }
  const need = dbBytes * 1.7 + 200 * 1024 ** 2;
  if (free != null && free < need) {
    return finish({ ok: false, error: `Not enough free disk space: the export needs about ${size(need)} for a moment, but only ${size(free)} is free. Free some space and try again.` });
  }
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const name = `recorder-export-${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`;
  const tmp = path.join(OUT_DIR, name + '.db');
  const out = path.join(OUT_DIR, name + '.db.gz');
  try {
    // 1) A clean, compact copy of the whole database (works while the bot keeps recording).
    const db = new DatabaseSync(DB_FILE);
    db.exec('PRAGMA busy_timeout = 15000');
    db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
    db.close();
    // 2) Compress it into the final single file, then remove the uncompressed copy.
    await pipeline(fs.createReadStream(tmp), zlib.createGzip({ level: 6 }), fs.createWriteStream(out));
    fs.unlinkSync(tmp);
    // 3) Keep only this newest export (the laptop has little free disk space).
    for (const f of fs.readdirSync(OUT_DIR)) {
      if (f.startsWith('recorder-export-') && path.join(OUT_DIR, f) !== out) { try { fs.unlinkSync(path.join(OUT_DIR, f)); } catch { /* in use */ } }
    }
    finish({ ok: true, file: out, bytes: fileSize(out) });
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* not there */ }
    try { fs.unlinkSync(out); } catch { /* not there */ }
    finish({ ok: false, error: e.message });
  }
})();
