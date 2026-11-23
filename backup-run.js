// ONE BACKUP to the owner's separate, private GitHub repository "meme-bot-backups".
// Started by backup.js as a separate low-priority program (weekly after the Lab, or the
// "Back up now" button). Trading is never slowed down.
//
// What is backed up (an exact list: nothing else is ever copied):
//   main branch      reports/        the weekly Lab reports (.txt + .json)
//                    paper/          trade-log.jsonl (every buy/sell/note of all versions),
//                                    paper-state.json, lab-versions.json, lab-state.json,
//                                    offline-periods.json
//                    README.md, backup-info.json
//   recorder branch  the newest compact Recorder export ONLY (each backup replaces the old one,
//                    so the repository stays small) + a summary of all Recorder data.
//                    If the full export is too big, only the last 14 days of Recorder data
//                    (fewer if even that is too big) plus the summary.
// NEVER backed up: private.env, passwords, tokens, keys, the code. Before anything is uploaded,
// every text file is checked for anything that looks like a password, token or key; if one is
// found, NOTHING is uploaded.
//
// Size rules (GitHub refuses files over 100 MB and gets slow when repositories are big):
//   every file stays under settings.backup.maxFileMb (max 90). A text file that is too big is
//   compressed; if still too big it is split into parts. The Recorder export is kept under
//   settings.backup.recorderMaxMb (default 60): weekly until the end of February 2027 that stays
//   under 1 GB even if GitHub never cleans up replaced exports.
//
// Sign-in to GitHub:
//   - laptop: the GitHub sign-in that already works for "git push" (Git Credential Manager).
//     It never pops up a window: if the sign-in doesn't work, the backup fails and is retried.
//   - cloud server: BACKUP_GITHUB_TOKEN in private.env (a token limited to meme-bot-backups only).
//     The token is passed to git through environment variables only: it is never written to a
//     file, a web address, the log or the page.

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { execFileSync } = require('child_process');
const { DatabaseSync } = require('node:sqlite');

const MB = 1024 * 1024;
const DAY = 86400;
const HARD_MAX_FILE_MB = 90;

function normBackup(c = {}) {
  const n = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
  return {
    enabled: c.enabled !== false,
    afterLab: c.afterLab !== false,
    maxFileMb: Math.min(HARD_MAX_FILE_MB, n(c.maxFileMb, 90)),
    recorderMaxMb: Math.min(HARD_MAX_FILE_MB, n(c.maxFileMb, 90), n(c.recorderMaxMb, 60)), // never above the file limit
    recorderRecentDays: Math.max(1, Math.floor(n(c.recorderRecentDays, 14))),
    retryMinutes: Array.isArray(c.retryMinutes) && c.retryMinutes.length ? c.retryMinutes.map((x) => n(x, 60)) : [30, 60, 120, 360],
    everyDays: n(c.everyDays, 8),
    warnRepoMb: n(c.warnRepoMb, 900),
    maxRunMinutes: n(c.maxRunMinutes, 60),
  };
}

// ---------------- where to, and how to sign in ----------------
const REPO_RE = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
function findRepo(priv, codeDir) {
  if (priv.BACKUP_REPO) {
    if (!REPO_RE.test(priv.BACKUP_REPO)) return { error: `BACKUP_REPO in private.env should look like "your-github-name/meme-bot-backups" (got "${priv.BACKUP_REPO}")` };
    return { repo: priv.BACKUP_REPO, from: 'private.env' };
  }
  // Laptop: same GitHub account as the code repository.
  try {
    const url = execFileSync('git', ['-C', codeDir, 'remote', 'get-url', 'origin'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000 }).trim();
    const m = url.match(/github\.com[:/]([A-Za-z0-9-]+)\//);
    if (m) return { repo: `${m[1]}/meme-bot-backups`, from: 'the code repository' };
  } catch { /* no git folder (e.g. on the server) */ }
  return { error: 'Could not tell which GitHub repository to use. Put BACKUP_REPO=your-github-name/meme-bot-backups in private.env' };
}

// Environment for git: never ask questions or open windows (nobody is there to answer).
function gitEnv(token) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_ASKPASS: '', SSH_ASKPASS: '' };
  for (const k of Object.keys(env)) if (k.startsWith('GIT_CONFIG_')) delete env[k];
  if (token) {
    // Token in an HTTP header via environment variables (not visible in the process list or any file).
    const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
    Object.assign(env, {
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: '', // don't use (or store into) the laptop sign-in
      GIT_CONFIG_KEY_1: 'http.https://github.com/.extraheader', GIT_CONFIG_VALUE_1: `AUTHORIZATION: basic ${basic}`,
    });
  }
  return env;
}

// Remove anything secret from a message before it is saved or shown.
function scrub(text, secrets) {
  let t = String(text || '');
  for (const s of secrets) if (s && s.length >= 4) t = t.split(s).join('[hidden]');
  return t.replace(/github_pat_[A-Za-z0-9_]+/g, '[hidden]').replace(/gh[pousr]_[A-Za-z0-9]{20,}/g, '[hidden]')
    .replace(/AUTHORIZATION: basic [A-Za-z0-9+/=]+/gi, 'AUTHORIZATION: [hidden]');
}

// Plain-words explanation of common git/GitHub problems.
function explain(msg, repo, usingToken) {
  if (/Repository not found|not found/i.test(msg)) return `GitHub says the repository ${repo} was not found. Create it (private, empty) as described in SERVER-SETUP.md, and check the name${usingToken ? ', and that the token is allowed to use it' : ''}.`;
  if (/Authentication failed|could not read Username|terminal prompts disabled|403|401|Invalid username or token|Permission .* denied/i.test(msg)) {
    return usingToken
      ? 'GitHub did not accept the token in private.env (wrong, expired, or not allowed to write to meme-bot-backups). Make a new token as described in SERVER-SETUP.md.'
      : 'GitHub sign-in did not work. On the laptop, push the code repository once by hand (or sign in to GitHub again) so the saved sign-in works, then press "Back up now".';
  }
  if (/Could not resolve host|unable to access|Failed to connect|timed out|Connection reset|SSL/i.test(msg)) return 'Could not reach GitHub (internet problem). It will try again later.';
  if (/ENOENT|not recognized|spawn git/i.test(msg)) return 'The program "git" is not installed on this computer. Install it (server: sudo apt install -y git).';
  return null;
}

// ---------------- small helpers ----------------
const exists = (f) => { try { fs.statSync(f); return true; } catch { return false; } };
const sizeOf = (f) => { try { return fs.statSync(f).size; } catch { return 0; } };
const mb = (b) => (b / MB).toFixed(1) + ' MB';
const stampOf = (ms) => { const d = new Date(ms), p = (x) => String(x).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`; };
function rmrf(dir) { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* best effort */ } }
function gzipFile(src, dst) { fs.writeFileSync(dst, zlib.gzipSync(fs.readFileSync(src), { level: 9 })); }
function freeDisk(dir) { try { const s = fs.statfsSync(dir); return Number(s.bavail) * Number(s.bsize); } catch { return null; } }

// ---------------- secret check ----------------
const SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/, /github_pat_[A-Za-z0-9_]{20,}/, /\bgh[pousr]_[A-Za-z0-9]{30,}/,
  /BOT_PASSWORD\s*=/, /BACKUP_GITHUB_TOKEN\s*=/, /"(private_?key|secret_?key|seed_?phrase|mnemonic)"\s*:/i,
];
function findSecret(dir, secrets) {
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.name === '.git' ? [] : e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
  for (const f of walk(dir)) {
    if (/\.(gz|db|part\d+)$/.test(f)) continue; // compressed: made from files already checked, or market data only
    if (/(^|[\\/])(private\.env|\.env.*|.*\.(pem|key))$/i.test(f)) return `${path.relative(dir, f)} (a private settings or key file)`;
    const text = fs.readFileSync(f, 'utf8');
    for (const s of secrets) if (s && s.length >= 6 && text.includes(s)) return `${path.relative(dir, f)} (contains a password or token from private.env)`;
    for (const re of SECRET_PATTERNS) if (re.test(text)) return `${path.relative(dir, f)} (looks like it contains a password, token or key)`;
  }
  return null;
}

// Put a file into the backup folder under the size limit: as is, compressed, or split into parts.
function placeFile(src, dstDir, name, maxBytes) {
  for (const f of fs.existsSync(dstDir) ? fs.readdirSync(dstDir) : []) {
    if (f === name || f === name + '.gz' || f.startsWith(name + '.gz.part')) fs.unlinkSync(path.join(dstDir, f)); // old variants
  }
  fs.mkdirSync(dstDir, { recursive: true });
  if (sizeOf(src) <= maxBytes) { fs.copyFileSync(src, path.join(dstDir, name)); return [name]; }
  const gz = path.join(dstDir, name + '.gz');
  gzipFile(src, gz);
  if (sizeOf(gz) <= maxBytes) return [name + '.gz'];
  const buf = fs.readFileSync(gz);
  fs.unlinkSync(gz);
  const parts = [];
  for (let i = 0, k = 1; i < buf.length; i += maxBytes, k++) {
    const p = `${name}.gz.part${k}`;
    fs.writeFileSync(path.join(dstDir, p), buf.subarray(i, i + maxBytes));
    parts.push(p);
  }
  return parts;
}

// ---------------- the Recorder export ----------------
// Returns { files: [...in outDir], mode: 'full'|'recent', days, bytes, summary }
function recorderExport(dataDir, outDir, cfg, log) {
  const dbFile = path.join(dataDir, 'recorder.db');
  if (!exists(dbFile)) return { files: [], mode: 'none', note: 'No Recorder data yet.' };
  const work = path.join(dataDir, 'backup', 'work');
  rmrf(work);
  fs.mkdirSync(work, { recursive: true });
  const dbBytes = sizeOf(dbFile) + sizeOf(dbFile + '-wal');
  const free = freeDisk(dataDir);
  if (free != null && free < dbBytes * 2.2 + 300 * MB) throw new Error(`not enough free disk space for the Recorder export (needs about ${mb(dbBytes * 2.2 + 300 * MB)}, ${mb(free)} free)`);
  const limit = cfg.recorderMaxMb * MB;
  try {
    // 1) A clean, compact copy of the whole database (safe while the bot keeps recording).
    const copy = path.join(work, 'copy.db');
    const src = new DatabaseSync(dbFile);
    src.exec('PRAGMA busy_timeout = 15000');
    src.exec(`VACUUM INTO '${copy.replace(/'/g, "''")}'`);
    src.close();
    const db = new DatabaseSync(copy);
    const summary = recorderSummary(db);
    const full = path.join(outDir, 'recorder-export.db.gz');
    gzipFile(copy, full);
    if (sizeOf(full) <= limit) {
      db.close();
      return { files: ['recorder-export.db.gz'], mode: 'full', days: summary.days, bytes: sizeOf(full), summary };
    }
    log(`full Recorder export is ${mb(sizeOf(full))} (limit ${cfg.recorderMaxMb} MB): keeping only the newest days`);
    fs.unlinkSync(full);
    // 2) Too big: only the newest days (14, or fewer if even that is too big).
    let days = cfg.recorderRecentDays;
    const newest = db.prepare('SELECT MAX(t) AS t FROM snapshots').get().t || Math.floor(Date.now() / 1000);
    const recent = path.join(outDir, 'recorder-recent.db.gz');
    for (let tries = 0; tries < 6; tries++) {
      keepNewest(db, newest - days * DAY);
      const small = path.join(work, `recent-${days}.db`);
      db.exec(`VACUUM INTO '${small.replace(/'/g, "''")}'`);
      gzipFile(small, recent);
      fs.unlinkSync(small);
      const got = sizeOf(recent);
      if (got <= limit) { db.close(); return { files: ['recorder-recent.db.gz'], mode: 'recent', days, bytes: got, summary }; }
      if (days <= 1) break;
      days = Math.max(1, Math.floor(days * (limit / got) * 0.85));
      log(`last-days export still ${mb(got)}: trying ${days} days`);
    }
    db.close();
    try { fs.unlinkSync(recent); } catch { /* not there */ }
    return { files: [], mode: 'summary-only', days: 0, bytes: 0, summary, note: `Even one day of Recorder data was over ${cfg.recorderMaxMb} MB, so only the summary was backed up.` };
  } finally {
    rmrf(work);
  }
}

function keepNewest(db, cutoff) {
  db.exec('BEGIN');
  const run = (sql, ...a) => db.prepare(sql).run(...a);
  run('DELETE FROM outcomes WHERE snapshot_id IN (SELECT id FROM snapshots WHERE t < ?)', cutoff);
  run('DELETE FROM snapshots WHERE t < ?', cutoff);
  run('DELETE FROM prices WHERE t < ?', cutoff);
  run('DELETE FROM cycles WHERE t < ?', cutoff);
  run('DELETE FROM gaps WHERE end IS NOT NULL AND end < ?', cutoff);
  run('DELETE FROM coins WHERE id NOT IN (SELECT DISTINCT coin_id FROM snapshots) AND id NOT IN (SELECT DISTINCT coin_id FROM prices)');
  run('DELETE FROM pools WHERE coin_id NOT IN (SELECT id FROM coins)');
  db.exec('COMMIT');
}

// A short description of ALL Recorder data (kept even when only the newest days are exported).
function recorderSummary(db) {
  const r = db.prepare('SELECT MIN(t) AS a, MAX(t) AS b, COUNT(*) AS n FROM snapshots').get();
  const one = (sql) => db.prepare(sql).get().n;
  const perDay = db.prepare(`SELECT date(t, 'unixepoch') AS day, COUNT(*) AS snapshots, COUNT(DISTINCT coin_id) AS coins,
    SUM(CASE WHEN overall = 1 THEN 1 ELSE 0 END) AS passed FROM snapshots GROUP BY day ORDER BY day`).all();
  const pricesPerDay = Object.fromEntries(db.prepare(`SELECT date(t, 'unixepoch') AS day, COUNT(*) AS n FROM prices GROUP BY day`).all().map((x) => [x.day, x.n]));
  const gaps = db.prepare('SELECT kind, COUNT(*) AS times, SUM(COALESCE(end, strftime(\'%s\',\'now\')) - start) AS seconds FROM gaps GROUP BY kind').all();
  const outcome = db.prepare('SELECT COUNT(*) AS n, AVG(p60) AS p60, AVG(p1440) AS p1440 FROM outcomes WHERE base IS NOT NULL').get();
  return {
    from: r.a ? new Date(r.a * 1000).toISOString() : null, to: r.b ? new Date(r.b * 1000).toISOString() : null,
    days: r.a ? +((r.b - r.a) / DAY).toFixed(1) : 0,
    snapshots: r.n, coins: one('SELECT COUNT(*) AS n FROM coins'), followedCoins: one('SELECT COUNT(*) AS n FROM coins WHERE sampled = 1'),
    prices: one('SELECT COUNT(*) AS n FROM prices'), outcomes: outcome.n,
    averageChangeAfter1hPercent: outcome.p60 == null ? null : +outcome.p60.toFixed(2),
    averageChangeAfter24hPercent: outcome.p1440 == null ? null : +outcome.p1440.toFixed(2),
    perDay: perDay.map((d) => ({ ...d, prices: pricesPerDay[d.day] || 0 })),
    gaps: gaps.map((g) => ({ kind: g.kind, times: g.times, hours: +((g.seconds || 0) / 3600).toFixed(1) })),
  };
}

function summaryText(s, exp, cfg) {
  const lines = [
    'RECORDER SUMMARY (all Recorder data on the bot, not only what is in this backup)',
    `Data from ${s.from || '–'} to ${s.to || '–'} (${s.days} days): ${s.snapshots.toLocaleString('en-US')} snapshots, ${s.coins.toLocaleString('en-US')} coins (${s.followedCoins.toLocaleString('en-US')} followed), ${s.prices.toLocaleString('en-US')} follow-up prices, ${s.outcomes.toLocaleString('en-US')} finished "what happened next" results.`,
    exp.mode === 'full' ? 'This backup has ALL of it in recorder-export.db.gz.'
      : exp.mode === 'recent' ? `The full export was over ${cfg.recorderMaxMb} MB, so recorder-recent.db.gz has only the newest ${exp.days} days. The older data is still on the bot (it keeps up to 10 weeks).`
        : exp.note || 'No Recorder export in this backup.',
    '', 'Per day (UTC): snapshots / coins / passed scam checks / follow-up prices',
    ...s.perDay.map((d) => `  ${d.day}: ${d.snapshots} / ${d.coins} / ${d.passed} / ${d.prices}`),
    '', 'Times the Recorder recorded nothing or less: ' + (s.gaps.length ? s.gaps.map((g) => `${g.kind} ${g.times}x, ${g.hours} h`).join('; ') : 'none'),
    '', 'To open: unzip the .db.gz file (gunzip, or 7-Zip on Windows) and open the .db with any SQLite tool. The view "snapshot_view" has everything joined.',
  ];
  return lines.join('\n');
}

// ---------------- git ----------------
function makeGit(env, secrets) {
  return (cwd, args, timeoutMs = 10 * 60_000) => {
    try {
      return execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: timeoutMs, maxBuffer: 20 * MB });
    } catch (e) {
      const msg = scrub([e.stderr, e.stdout, e.message].filter(Boolean).join(' ').trim(), secrets);
      const err = new Error(msg.split('\n').filter(Boolean).slice(-3).join(' ').slice(0, 600));
      err.raw = msg;
      throw err;
    }
  };
}
function setupRepo(git, dir, url, branch) {
  fs.mkdirSync(dir, { recursive: true });
  if (!exists(path.join(dir, '.git'))) git(dir, ['init', '-q']);
  git(dir, ['symbolic-ref', 'HEAD', `refs/heads/${branch}`]);
  try { git(dir, ['remote', 'remove', 'origin']); } catch { /* none yet */ }
  git(dir, ['remote', 'add', 'origin', url]);
  // Automatic commits by the bot: a generic name (no personal details), files stored exactly as they are.
  for (const [k, v] of [['user.name', 'meme-bot backup'], ['user.email', 'backup@meme-bot.invalid'], ['core.autocrlf', 'false'], ['gc.auto', '0']]) git(dir, ['config', k, v]);
}

const README = `# meme-bot backups (private)

Automatic weekly backups made by the meme-bot (pretend-money paper trading only).
Nothing here is a password, token or key: those are never backed up.

## Branch "main" (full history, one commit per backup)
- \`reports/\` — the Lab's weekly reports (plain text + JSON).
- \`paper/trade-log.jsonl\` — every buy, sell and note of every version (one line each).
- \`paper/paper-state.json\` — the pretend wallets and open trades of every version.
- \`paper/lab-versions.json\` — the versions the Lab started, switched off or promoted, with reasons.
- \`paper/lab-state.json\`, \`paper/offline-periods.json\` — Lab timer and internet/bot-off times.
- \`backup-info.json\` — when this backup was made and what is in it.
Files that would be over the size limit are stored compressed (\`.gz\`), or split into \`.gz.partN\` pieces
(join them in order, then unzip).

## Branch "recorder" (only the newest backup is kept)
- \`recorder-export.db.gz\` — all Recorder data, or \`recorder-recent.db.gz\` — only the newest days when the
  full export is too big for GitHub.
- \`recorder-summary.txt\` / \`.json\` — a summary of ALL Recorder data, day by day.
Each backup REPLACES this branch, so old exports don't pile up and the repository stays small.

## Restoring onto a bot
Stop the bot, copy the files from \`paper/\` into the bot's \`data/\` folder and \`reports/\` into \`data/reports/\`,
unzip the Recorder export to \`data/recorder.db\`, then start the bot.
`;

// ---------------- the backup ----------------
// opts: { dataDir, codeDir, settings, priv (private.env values), remoteUrl (tests only), now, trigger, log }
function runBackup(opts) {
  const started = Date.now();
  const cfg = normBackup((opts.settings || {}).backup);
  const priv = opts.priv || {};
  const log = opts.log || (() => {});
  const token = priv.BACKUP_GITHUB_TOKEN || '';
  const secrets = [token, priv.BOT_PASSWORD].filter(Boolean);
  let repo = null;
  let url = opts.remoteUrl;
  if (!url) {
    const r = findRepo(priv, opts.codeDir);
    if (r.error) throw new Error(r.error);
    repo = r.repo;
    url = `https://github.com/${repo}.git`;
  }
  const git = makeGit(gitEnv(token), secrets);
  const maxBytes = cfg.maxFileMb * MB;
  const root = path.join(opts.dataDir, 'backup');
  const mainDir = path.join(root, 'main');
  const recDir = path.join(root, 'recorder');
  const label = stampOf(opts.now || Date.now());
  const fail = (e) => { const why = explain(e.raw || e.message, repo || url, !!token); throw new Error(why ? `${why} (${e.message.slice(0, 200)})` : e.message); };

  // 1) Can we reach the repository, and does it have a main branch yet?
  setupRepo(git, mainDir, url, 'main');
  let heads;
  try { heads = git(mainDir, ['ls-remote', '--heads', 'origin'], 120_000); } catch (e) { fail(e); }
  if (/refs\/heads\/main$/m.test(heads)) {
    git(mainDir, ['fetch', '-q', '--depth', '1', 'origin', 'main'], 15 * 60_000); // only the newest commit: the local copy stays small
    git(mainDir, ['reset', '-q', '--hard', 'FETCH_HEAD']);
  }

  // 2) Copy the exact list of files.
  const placed = [];
  const put = (src, sub, name) => { if (exists(src)) for (const f of placeFile(src, path.join(mainDir, sub), name, maxBytes)) placed.push(path.posix.join(sub, f)); };
  const reportDir = path.join(opts.dataDir, 'reports');
  if (exists(reportDir)) for (const f of fs.readdirSync(reportDir).filter((x) => /^lab-report-[\d-]+\.(txt|json)$/.test(x)).sort()) put(path.join(reportDir, f), 'reports', f);
  for (const f of ['trade-log.jsonl', 'paper-state.json', 'lab-versions.json', 'lab-state.json', 'offline-periods.json']) put(path.join(opts.dataDir, f), 'paper', f);
  fs.writeFileSync(path.join(mainDir, 'README.md'), README);
  const info = { madeAt: new Date(opts.now || Date.now()).toISOString(), trigger: opts.trigger || 'weekly', files: placed, note: 'Pretend money only. No passwords, tokens or keys are ever backed up.' };
  fs.writeFileSync(path.join(mainDir, 'backup-info.json'), JSON.stringify(info, null, 1));
  const secret = findSecret(mainDir, secrets);
  if (secret) throw new Error(`Stopped: ${secret}. Nothing was uploaded. Please tell whoever maintains the bot.`);

  // 3) Commit and upload the main branch.
  git(mainDir, ['add', '-A']);
  // Only the time in backup-info.json changed? Then there is nothing new to back up: no extra commit.
  const staged = git(mainDir, ['diff', '--cached', '--name-only']).split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  let hasHead = true;
  try { git(mainDir, ['rev-parse', '-q', '--verify', 'HEAD']); } catch { hasHead = false; }
  const changed = !hasHead || staged.some((f) => f !== 'backup-info.json');
  if (!changed && staged.length) { git(mainDir, ['reset', '-q', 'HEAD', '--', 'backup-info.json']); git(mainDir, ['checkout', '-q', '--', 'backup-info.json']); }
  if (changed) git(mainDir, ['commit', '-q', '-m', `Backup ${label} (${opts.trigger || 'weekly'})`]);
  try { git(mainDir, ['push', '-q', 'origin', 'HEAD:refs/heads/main'], 20 * 60_000); } catch (e) { fail(e); }
  const mainCommit = git(mainDir, ['rev-parse', '--short', 'HEAD']).trim();
  const mainBytes = placed.reduce((a, f) => a + sizeOf(path.join(mainDir, f)), 0);
  git(mainDir, ['gc', '-q', '--prune=now']); // keep the local copy small

  // 4) The Recorder: a brand-new one-commit branch that REPLACES the old one.
  rmrf(recDir);
  setupRepo(git, recDir, url, 'recorder');
  const exp = recorderExport(opts.dataDir, recDir, cfg, log);
  const recFiles = [...exp.files];
  if (exp.summary) {
    fs.writeFileSync(path.join(recDir, 'recorder-summary.json'), JSON.stringify({ ...exp.summary, backup: { mode: exp.mode, days: exp.days, file: exp.files[0] || null, bytes: exp.bytes } }, null, 1));
    fs.writeFileSync(path.join(recDir, 'recorder-summary.txt'), summaryText(exp.summary, exp, cfg));
    recFiles.push('recorder-summary.json', 'recorder-summary.txt');
  }
  for (const f of recFiles) if (sizeOf(path.join(recDir, f)) > maxBytes) throw new Error(`${f} is over ${cfg.maxFileMb} MB; nothing of the Recorder was uploaded`);
  let recorderPushed = false;
  if (recFiles.length) {
    const s2 = findSecret(recDir, secrets);
    if (s2) throw new Error(`Stopped: ${s2}. The Recorder backup was not uploaded.`);
    git(recDir, ['add', '-A']);
    git(recDir, ['commit', '-q', '-m', `Recorder backup ${label} (${exp.mode}${exp.mode === 'recent' ? `, newest ${exp.days} days` : ''})`]);
    try { git(recDir, ['push', '-q', '--force', 'origin', 'HEAD:refs/heads/recorder'], 30 * 60_000); } catch (e) { fail(e); }
    recorderPushed = true;
  }
  rmrf(recDir);

  return {
    ok: true, repo: repo || url, at: new Date().toISOString(), seconds: Math.round((Date.now() - started) / 1000),
    mainCommit, mainChanged: changed, files: placed.length, mainMb: +(mainBytes / MB).toFixed(2),
    recorder: { pushed: recorderPushed, mode: exp.mode, days: exp.days ?? null, mb: +((exp.bytes || 0) / MB).toFixed(2), note: exp.note || null },
    signIn: token ? 'token from private.env' : 'this computer\'s GitHub sign-in',
    warning: mainBytes + (exp.bytes || 0) > cfg.warnRepoMb * MB ? `The backup is getting big (${mb(mainBytes + (exp.bytes || 0))}).` : null,
  };
}

module.exports = { runBackup, normBackup, gitEnv, scrub, findSecret, placeFile, recorderExport, explain, findRepo };

// Run as a separate program (from backup.js): low priority, so trading always goes first.
if (require.main === module) {
  try { os.setPriority(19); } catch { /* not allowed: fine */ }
  const send = (m) => { if (process.send) process.send(m); else console.log(JSON.stringify(m)); };
  let priv = {};
  try {
    priv = require('./auth').loadPrivateSettings();
    const result = runBackup({
      dataDir: process.env.BOT_DATA_DIR || path.join(__dirname, 'data'), codeDir: __dirname,
      settings: require('./settings'), priv, trigger: process.argv[2] || 'weekly',
      remoteUrl: process.env.BACKUP_TEST_REMOTE || undefined, // tests only: a local pretend GitHub
      log: (m) => send({ log: m }),
    });
    send({ ok: true, result });
    process.exit(0);
  } catch (err) {
    send({ ok: false, error: scrub(err.message, [priv.BACKUP_GITHUB_TOKEN, priv.BOT_PASSWORD]) });
    process.exit(1);
  }
}
