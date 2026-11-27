// TEST (about 30 seconds): the weekly backup, using a PRETEND GitHub (a local git repository in a
// temporary folder). Nothing is sent to the internet and the real data/ folder is not touched.
//   Run:  node test/backup.js   (or: npm run test-backup)
const os = require('os');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { execFileSync } = require('child_process');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'memebot-backup-'));
process.env.BOT_DATA_DIR = path.join(TMP, 'botdata');

const results = [];
const check = (ok, text) => { results.push(!!ok); console.log(ok ? 'PASS' : 'FAIL', text); };
const git = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const fileUrl = (p) => 'file:///' + p.split(path.sep).join('/').replace(/^\/+/, '');

const B = require('../backup-run');
const { RecorderDb } = require('../recorder-db');
const realSettings = require('../settings');
const settingsWith = (backup) => ({ ...realSettings, backup: { ...realSettings.backup, ...backup } });

function makeData(dir) {
  fs.mkdirSync(path.join(dir, 'reports'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'reports', 'lab-report-2026-11-29-0200.txt'), 'LAB WEEKLY REPORT\nNot enough data yet.');
  fs.writeFileSync(path.join(dir, 'reports', 'lab-report-2026-11-29-0200.json'), '{"short":true}');
  fs.writeFileSync(path.join(dir, 'reports', 'notes.txt'), 'not a report: never copied');
  fs.writeFileSync(path.join(dir, 'trade-log.jsonl'), Array.from({ length: 400 }, (_, i) => JSON.stringify({ version: 'A', type: 'BUY', i, reason: 'Passed all 4 scam checks. ' + require('crypto').randomBytes(40).toString('hex') })).join('\n') + '\n');
  fs.writeFileSync(path.join(dir, 'paper-state.json'), JSON.stringify({ versions: { A: { cash: 99 } } }));
  fs.writeFileSync(path.join(dir, 'lab-versions.json'), JSON.stringify({ versions: [], history: [] }));
  fs.writeFileSync(path.join(dir, 'private.env'), 'BOT_PASSWORD=super-secret-pass\n'); // must NEVER be backed up
  fs.writeFileSync(path.join(dir, 'last-alive.json'), '{}');                            // not on the list: not backed up
  // A small made-up Recorder: 20 days, a few coins per 5-minute round.
  const db = new RecorderDb(path.join(dir, 'recorder.db'));
  const end = Math.floor(Date.now() / 1000 / 300) * 300;
  for (let t = end - 20 * 86400; t < end; t += 1800) {
    const rows = [0, 1, 2].map((k) => ({ mint: `M${Math.floor(t / 7200)}-${k}`, pool: `P${Math.floor(t / 7200)}-${k}`, dex: 'pumpswap', lists: 1, price: 0.001, mcap: 1e5 + t % 977, liq: 2e4, vol5m: 1e3, vol1h: 1e4,
      buys1h: 50, sells1h: 40, chg5m: 3, chg1h: 9, createdAt: new Date((t - 600) * 1000).toISOString(), graduated: true, overall: 'PASS', checks: {} }));
    db.saveSnapshot(t, rows, {}, false);
    db.savePrices(rows.map((r) => ({ mint: r.mint, t: t + 10, price: 0.001 + (t % 991) / 1e7, liq: 2e4 })));
  }
  db.close();
}

async function main() {
  const data = process.env.BOT_DATA_DIR;
  makeData(data);
  const remote = path.join(TMP, 'remote.git');
  git(['init', '-q', '--bare', remote]);
  const url = fileUrl(remote);
  const priv = { BOT_PASSWORD: 'super-secret-pass' };
  const ls = (branch) => git(['--git-dir', remote, 'ls-tree', '-r', '--name-only', branch]).split('\n');
  const count = (branch) => Number(git(['--git-dir', remote, 'rev-list', '--count', branch]));

  // ---------- 1. First backup ----------
  const r1 = B.runBackup({ dataDir: data, settings: realSettings, priv, remoteUrl: url, trigger: 'test' });
  const main1 = ls('main');
  check(r1.ok && ['paper/trade-log.jsonl', 'paper/paper-state.json', 'paper/lab-versions.json', 'reports/lab-report-2026-11-29-0200.txt', 'reports/lab-report-2026-11-29-0200.json', 'README.md', 'backup-info.json'].every((f) => main1.includes(f)),
    `main branch has the reports, trade history, paper state and version list (${main1.length} files)`);
  check(!main1.some((f) => /private\.env|last-alive|notes\.txt|recorder/.test(f)), 'private.env and files not on the list are NOT backed up');
  const rec1 = ls('recorder');
  check(r1.recorder.mode === 'full' && rec1.includes('recorder-export.db.gz') && rec1.includes('recorder-summary.txt') && count('recorder') === 1, `recorder branch: the full Recorder export + summary (${r1.recorder.mb} MB)`);
  const gz = execFileSync('git', ['--git-dir', remote, 'show', 'recorder:recorder-export.db.gz'], { maxBuffer: 1e8 });
  const restored = path.join(TMP, 'restored.db');
  fs.writeFileSync(restored, zlib.gunzipSync(gz));
  const { DatabaseSync } = require('node:sqlite');
  const rdb = new DatabaseSync(restored, { readOnly: true });
  check(rdb.prepare('SELECT COUNT(*) AS n FROM snapshots').get().n === 960 * 3, 'the Recorder export can be unzipped and opened, with all snapshots');
  rdb.close();
  check(git(['--git-dir', remote, 'log', '-1', '--format=%an <%ae>', 'main']) === 'meme-bot backup <backup@meme-bot.invalid>', 'commits use a generic name, no personal details');

  // ---------- 2. Second backup: history kept on main, only the newest Recorder export kept ----------
  fs.appendFileSync(path.join(data, 'trade-log.jsonl'), JSON.stringify({ version: 'B', type: 'SELL' }) + '\n');
  const r2 = B.runBackup({ dataDir: data, settings: realSettings, priv, remoteUrl: url, trigger: 'test' });
  check(r2.ok && count('main') === 2 && count('recorder') === 1, `main keeps history (${count('main')} backups), recorder branch keeps only the newest export (${count('recorder')} commit)`);
  const r2b = B.runBackup({ dataDir: data, settings: realSettings, priv, remoteUrl: url, trigger: 'test' });
  check(r2b.ok && !r2b.mainChanged && count('main') === 2, 'nothing changed: no empty extra backup commit');

  // ---------- 3. Size limits ----------
  const tiny = settingsWith({ maxFileMb: 0.01, recorderMaxMb: 0.05, recorderRecentDays: 14 }); // 10 KB files (the Recorder limit can't be higher), to test the rules
  const r3 = B.runBackup({ dataDir: data, settings: tiny, priv, remoteUrl: url, trigger: 'test' });
  const sizes = ls('main').map((f) => Number(git(['--git-dir', remote, 'cat-file', '-s', `main:${f}`])));
  check(r3.ok && sizes.every((s) => s <= 0.01 * 1024 * 1024), `every file stays under the size limit (biggest ${Math.max(...sizes)} bytes)`);
  const parts = ls('main').filter((f) => f.startsWith('paper/trade-log.jsonl.gz')).sort((a, b) => Number(a.split('part')[1]) - Number(b.split('part')[1]));
  const joined = Buffer.concat(parts.map((p) => execFileSync('git', ['--git-dir', remote, 'show', `main:${p}`])));
  check(parts.length > 1 && zlib.gunzipSync(joined).toString() === fs.readFileSync(path.join(data, 'trade-log.jsonl'), 'utf8') && !ls('main').includes('paper/trade-log.jsonl'),
    `a too-big file is compressed and split into ${parts.length} parts that join back exactly`);
  const rec3 = ls('recorder');
  const sum3 = JSON.parse(execFileSync('git', ['--git-dir', remote, 'show', 'recorder:recorder-summary.json'], { encoding: 'utf8' }));
  check(['recent', 'summary-only'].includes(r3.recorder.mode) && !rec3.includes('recorder-export.db.gz') && rec3.includes('recorder-summary.txt') && sum3.days >= 19.9 && count('recorder') === 1,
    `Recorder too big: only the newest ${r3.recorder.days} days (${r3.recorder.mode}) + a summary of all ${sum3.days} days; the old full export is gone`);
  if (r3.recorder.mode === 'recent') {
    fs.writeFileSync(restored, zlib.gunzipSync(execFileSync('git', ['--git-dir', remote, 'show', 'recorder:recorder-recent.db.gz'], { maxBuffer: 1e8 })));
    const d2 = new DatabaseSync(restored, { readOnly: true });
    const span = d2.prepare('SELECT (MAX(t) - MIN(t)) / 86400.0 AS d FROM snapshots').get().d;
    d2.close();
    check(span <= r3.recorder.days + 0.01, `the recent export really holds only ${span.toFixed(1)} days`);
  }
  const r4 = B.runBackup({ dataDir: data, settings: settingsWith({ recorderRecentDays: 14 }), priv, remoteUrl: url, trigger: 'test' });
  const twoWeeks = B.normBackup({}).recorderRecentDays === 14 && r4.ok;
  check(twoWeeks, 'the default "too big" fallback is the last 14 days');

  // ---------- 4. Secrets are never uploaded ----------
  const before = count('main');
  fs.writeFileSync(path.join(data, 'reports', 'lab-report-2026-12-06-0200.txt'), 'oops token github_pat_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789');
  let e1 = null;
  try { B.runBackup({ dataDir: data, settings: realSettings, priv, remoteUrl: url }); } catch (e) { e1 = e.message; }
  check(e1 && /Stopped/.test(e1) && count('main') === before && !e1.includes('github_pat_ABC'), `a file that looks like it holds a token stops the backup; nothing uploaded ("${(e1 || '').slice(0, 70)}…")`);
  fs.writeFileSync(path.join(data, 'reports', 'lab-report-2026-12-06-0200.txt'), 'the password is super-secret-pass');
  let e2 = null;
  try { B.runBackup({ dataDir: data, settings: realSettings, priv, remoteUrl: url }); } catch (e) { e2 = e.message; }
  check(e2 && /Stopped/.test(e2) && count('main') === before && !e2.includes('super-secret-pass'), 'a file containing the website password stops the backup too');
  fs.unlinkSync(path.join(data, 'reports', 'lab-report-2026-12-06-0200.txt'));

  // ---------- 5. Token handling ----------
  const token = 'github_pat_TESTTOKEN1234567890abcdefghijklmnop';
  const env = B.gitEnv(token);
  check(Object.values(env).every((v) => !String(v).includes(token)) && /AUTHORIZATION: basic /.test(env.GIT_CONFIG_VALUE_1) && env.GIT_CONFIG_VALUE_0 === '' && env.GIT_TERMINAL_PROMPT === '0',
    'the token goes to git only inside an HTTP header in environment variables (never in a web address or file); no pop-ups');
  let e3 = null;
  try { B.runBackup({ dataDir: data, settings: realSettings, priv: { BACKUP_GITHUB_TOKEN: token }, remoteUrl: fileUrl(path.join(TMP, 'missing.git')) }); } catch (e) { e3 = e.message; }
  check(e3 && !e3.includes(token) && !fs.readFileSync(path.join(data, 'backup', 'main', '.git', 'config'), 'utf8').includes(token), `a failed backup never shows or saves the token ("${(e3 || '').slice(0, 80)}…")`);
  check(B.scrub(`fatal: ${token} x ghp_abcdefghijklmnopqrstuvwxyz0123456789 AUTHORIZATION: basic eDp5`, [token]).match(/\[hidden\]/g).length === 3, 'token-looking text is hidden from messages');
  check(/not found/.test(B.explain('remote: Repository not found.', 'me/meme-bot-backups', false)) && /sign-in/.test(B.explain('fatal: could not read Username', 'x', false)) && /token/.test(B.explain('HTTP 403', 'x', true)), 'common GitHub problems are explained in plain words');
  check(B.findRepo({ BACKUP_REPO: 'someone/meme-bot-backups' }, TMP).repo === 'someone/meme-bot-backups' && B.findRepo({ BACKUP_REPO: 'bad name; rm' }, TMP).error, 'BACKUP_REPO from private.env is used (and checked)');
  // A pretend code repository (the server copy has no .git folder, so don't use the real one).
  const codeDir = path.join(TMP, 'code-repo');
  fs.mkdirSync(codeDir, { recursive: true });
  require('child_process').spawnSync('git', ['init', '-q'], { cwd: codeDir });
  require('child_process').spawnSync('git', ['remote', 'add', 'origin', 'https://github.com/someone/meme-bot.git'], { cwd: codeDir });
  const fromCode = B.findRepo({}, codeDir);
  check(fromCode.repo === 'someone/meme-bot-backups', `laptop: the backup repository is found from the code repository's GitHub account (${fromCode.repo})`);

  // ---------- 6. The timer in the bot: failure -> retry later; then success ----------
  process.env.BACKUP_TEST_REMOTE = fileUrl(path.join(TMP, 'missing.git'));
  const backup = require('../backup');
  const wait = async () => { for (let i = 0; i < 600 && backup.summary().running; i++) await new Promise((r) => setTimeout(r, 200)); };
  check(backup.runNow().ok && !backup.runNow().ok, '"Back up now" starts a backup; a second press while running is refused');
  await wait();
  let s = backup.summary();
  check(s.lastAttempt && !s.lastAttempt.ok && s.pending && s.nextTryAt && !s.lastSuccessAt, `a failed backup is planned again (next try ${s.nextTryAt}) and the page says so`);
  process.env.BACKUP_TEST_REMOTE = url;
  backup.runNow();
  await wait();
  s = backup.summary();
  check(s.lastAttempt.ok && !s.pending && s.lastSuccessAt && s.lastSuccess.files > 0, `after a success: last successful backup ${s.lastSuccessAt}, nothing pending`);
  const st = JSON.parse(fs.readFileSync(path.join(data, 'backup-state.json'), 'utf8'));
  check(st.lastSuccess && st.failures === 0 && !JSON.stringify(st).includes('super-secret'), 'the result is remembered in data/backup-state.json (no secrets in it)');
  backup.afterLab();
  check(backup.summary().pending, 'after the weekly Lab run a backup is planned');

  const ok = results.filter(Boolean).length;
  console.log(`\n${ok} of ${results.length} checks passed.`);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* Windows may still hold a file */ }
  process.exit(ok === results.length ? 0 : 1);
}
main().catch((e) => { console.error('TEST CRASHED:', e); process.exit(1); });
