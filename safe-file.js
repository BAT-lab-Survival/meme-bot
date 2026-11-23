// SAFE SAVING for the bot's small files (paper wallets, Lab/backup state, ...).
//
// A crash or power cut halfway through saving can't damage the file:
//   1. the new content is written to "<file>.tmp" and forced onto the disk (fsync),
//   2. then it REPLACES the real file in one step (rename): the file is always either the
//      complete old version or the complete new version, never half of each,
//   3. the folder is also forced onto the disk (Linux), so the rename itself survives a power cut.
// A SPARE copy is kept: the first time a file is saved on a new day, the previous day's last
// good version is copied to data/spares/<name> first ("yesterday's copy").
// Reading: if the file is damaged or missing, the spare is used instead (and that is logged).

const fs = require('fs');
const path = require('path');

let onEvent = () => {}; // set by system.js: (kind, text) -> records problems for the System page
function setEventSink(fn) { onEvent = fn; }

const today = () => new Date().toLocaleDateString('en-CA');
const spareDirOf = (file) => path.join(path.dirname(file), 'spares');
const spareOf = (file) => path.join(spareDirOf(file), path.basename(file));
const spareDay = {}; // file -> day the spare was last made

function fsyncPath(p, flags = 'r') {
  let fd = null;
  try { fd = fs.openSync(p, flags); fs.fsyncSync(fd); } catch { /* not supported here (e.g. folders on Windows) */ } finally { if (fd != null) try { fs.closeSync(fd); } catch { /* closed */ } }
}

// Yesterday's copy: made once per day, from the last good version, before it is overwritten.
function keepSpare(file) {
  const d = today();
  if (spareDay[file] === d) return;
  const spare = spareOf(file);
  try {
    const st = fs.statSync(spare, { throwIfNoEntry: false });
    if (st && new Date(st.mtimeMs).toLocaleDateString('en-CA') === d) { spareDay[file] = d; return; }
    if (!fs.existsSync(file)) return;
    fs.mkdirSync(spareDirOf(file), { recursive: true });
    const tmp = spare + '.tmp';
    fs.copyFileSync(file, tmp);
    fsyncPath(tmp, 'r+');
    fs.renameSync(tmp, spare);
    spareDay[file] = d;
  } catch (e) {
    onEvent('save', `Could not make the spare copy of ${path.basename(file)}: ${e.message}`);
  }
}

// Write `text` to `file` safely. Throws if it could not be saved (the old file is then untouched).
function writeAtomic(file, text, { spare = true } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (spare) keepSpare(file);
  const tmp = file + '.tmp';
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'w');
    fs.writeSync(fd, text);
    fs.fsyncSync(fd);
  } catch (e) {
    try { if (fd != null) fs.closeSync(fd); } catch { /* closed */ }
    fd = null;
    try { fs.unlinkSync(tmp); } catch { /* not there */ }
    throw e; // e.g. disk full: the real file still has its last complete version
  } finally {
    if (fd != null) fs.closeSync(fd);
  }
  // Windows can briefly lock a file (antivirus, backup tools): try the swap a few times.
  for (let i = 0; ; i++) {
    try { fs.renameSync(tmp, file); break; } catch (e) {
      if (i >= 5) { try { fs.unlinkSync(tmp); } catch { /* gone */ } throw e; }
      const until = Date.now() + 50 * (i + 1);
      while (Date.now() < until) { /* wait a moment */ }
    }
  }
  if (process.platform !== 'win32') fsyncPath(path.dirname(file));
}

const writeJsonAtomic = (file, obj, opts) => writeAtomic(file, JSON.stringify(obj, null, 1), opts);

// Read a JSON file. Damaged or missing -> the spare copy (yesterday's), if there is one.
// Returns { data, from: 'file'|'spare'|null, problem }.
function readJsonSafe(file) {
  let problem = null;
  try {
    return { data: JSON.parse(fs.readFileSync(file, 'utf8')), from: 'file' };
  } catch (e) {
    if (e.code !== 'ENOENT') problem = `${path.basename(file)} could not be read (${e.message.slice(0, 120)})`;
  }
  try {
    const data = JSON.parse(fs.readFileSync(spareOf(file), 'utf8'));
    if (problem) onEvent('save', `${problem}: used the spare copy from ${new Date(fs.statSync(spareOf(file)).mtimeMs).toLocaleString('sv-SE')} instead.`);
    return { data, from: 'spare', problem };
  } catch {
    if (problem) onEvent('save', `${problem}, and there is no usable spare copy.`);
    return { data: null, from: null, problem };
  }
}

module.exports = { writeAtomic, writeJsonAtomic, readJsonSafe, keepSpare, spareOf, setEventSink };
