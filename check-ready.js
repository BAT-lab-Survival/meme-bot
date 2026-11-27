// READINESS CHECK — run this on the cloud server before leaving:   npm run check-ready
// It tests everything the bot needs to run alone for months and prints a clear list:
//   PASS = fine · WARN = works, but worth a look · FAIL = must be fixed (with what to do).
// It never trades, never changes your trades or settings, and sends nothing private anywhere.
// Takes about 3-5 minutes (most of it is the self-repair simulations at the end).

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const DIR = __dirname;
const DATA = process.env.BOT_DATA_DIR || path.join(DIR, 'data');
const GB = 1024 ** 3;
const rows = [];
const add = (status, what, detail = '', fix = '') => { rows.push({ status, what, detail, fix }); console.log(`${status.padEnd(4)}  ${what}${detail ? ' — ' + detail : ''}${status === 'FAIL' && fix ? `\n      What to do: ${fix}` : ''}`); };
const isLinux = process.platform === 'linux';
const run = (cmd, args, opts = {}) => { try { return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000, ...opts }).trim(); } catch (e) { return null; } };
async function get(url, opts = {}) {
  const t = Date.now();
  const r = await fetch(url, { ...opts, signal: AbortSignal.timeout(30_000) });
  const text = await r.text();
  let body = null; try { body = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, body, ms: Date.now() - t, date: r.headers.get('date') };
}

async function main() {
  console.log(`\nREADINESS CHECK — ${new Date().toLocaleString('sv-SE')} on ${os.hostname()} (${process.platform})\n`);

  // ---------- 1. Programs ----------
  console.log('1. Programs');
  const [maj, min] = process.versions.node.split('.').map(Number);
  let sqliteOk = false; try { require('node:sqlite'); sqliteOk = true; } catch { /* old node */ }
  add(sqliteOk && (maj > 22 || (maj === 22 && min >= 12)) ? 'PASS' : 'FAIL', 'Node.js version', process.versions.node, 'install Node.js 22 or newer (SERVER-SETUP.md step 4)');
  const gitV = run('git', ['--version']);
  add(gitV ? 'PASS' : 'FAIL', 'git installed (needed for backups)', gitV || 'not found', isLinux ? 'run: sudo apt-get install -y git' : 'install Git for Windows');

  // ---------- 2. Settings & safety rules ----------
  console.log('\n2. Settings and safety rules');
  let settings = null;
  try { settings = require('./settings'); add('PASS', 'settings.js loads'); } catch (e) { add('FAIL', 'settings.js loads', e.message, 'undo the last change to settings.js'); }
  if (settings) {
    const p = settings.paper || {};
    const sizes = [p.sizing.normalPercent, p.sizing.strongPercent, p.sizing.veryStrongPercent];
    const capsOk = sizes.every((x) => x >= 1 && x <= 3) && p.dailyLossStopPercent <= 10 && p.totalLossShutdownPercent <= 25 && p.stopLossPercent > 0;
    add(capsOk ? 'PASS' : 'FAIL', 'risk rules within the CLAUDE.md limits', `trades ${sizes.join('/')}%, daily stop ${p.dailyLossStopPercent}%, total stop ${p.totalLossShutdownPercent}%, stop-loss ${p.stopLossPercent}%`, 'restore the paper settings in settings.js');
    const scamOk = !!(settings.sellable && settings.holders && settings.depth && settings.holders.maxSingleWalletPercent && settings.depth.minLiquidityUsd);
    add(scamOk ? 'PASS' : 'FAIL', 'all four scam checks configured', '', 'restore the sellable/holders/depth sections of settings.js');
    const ex = (p.explore || {});
    add(ex.endDate ? 'PASS' : 'WARN', 'Explore testing period end date', ex.endDate || 'not set');
  }

  // ---------- 3. Private settings ----------
  console.log('\n3. Password and private settings');
  let priv = {};
  try { priv = require('./auth').loadPrivateSettings(); } catch { /* none */ }
  const host = priv.HOST || '127.0.0.1';
  const local = ['127.0.0.1', 'localhost', '::1'].includes(host);
  if (local) add('PASS', 'website only reachable from this computer (or through the SSH tunnel)', `HOST=${host}`);
  else add(priv.BOT_PASSWORD && priv.BOT_PASSWORD.length >= 12 ? 'PASS' : 'FAIL', 'website password (HOST is open to the internet)', priv.BOT_PASSWORD ? `${priv.BOT_PASSWORD.length} characters` : 'none', 'set a long BOT_PASSWORD (12+ characters) in private.env');
  if (isLinux && fs.existsSync(path.join(DIR, 'private.env'))) {
    const mode = fs.statSync(path.join(DIR, 'private.env')).mode & 0o777;
    add(mode & 0o077 ? 'FAIL' : 'PASS', 'private.env readable only by you', mode.toString(8), 'run: chmod 600 private.env');
  }

  // ---------- 4. Disk, memory, folders, saving ----------
  console.log('\n4. Disk, memory and saving');
  let free = null, total = null;
  try { const s = fs.statfsSync(fs.existsSync(DATA) ? DATA : DIR); free = Number(s.bavail) * Number(s.bsize); total = Number(s.blocks) * Number(s.bsize); } catch { /* unknown */ }
  const lowGb = (settings && settings.system && settings.system.lowDiskGb) || 2;
  add(free == null ? 'WARN' : free >= 5 * GB ? 'PASS' : free >= lowGb * GB ? 'WARN' : 'FAIL', 'free disk space', free == null ? 'unknown' : `${(free / GB).toFixed(1)} GB free of ${(total / GB).toFixed(1)} GB (Recorder uses up to 2 GB; clean-up starts below ${lowGb} GB)`, 'free some space or use a bigger disk');
  const memMb = Math.round(os.totalmem() / 1048576);
  add(memMb >= 900 ? 'PASS' : 'WARN', 'memory', `${memMb} MB in total, ${Math.round(os.freemem() / 1048576)} MB free`);
  try {
    const t = path.join(DATA, 'ready-check-tmp');
    fs.mkdirSync(t, { recursive: true });
    const sf = require('./safe-file');
    const f = path.join(t, 'test.json');
    sf.writeJsonAtomic(f, { a: 1 }); sf.writeJsonAtomic(f, { a: 2 });
    fs.writeFileSync(f, '{"a":'); // damaged on purpose
    const r = sf.readJsonSafe(f);
    fs.rmSync(t, { recursive: true, force: true });
    add(r.data && r.from === 'spare' ? 'PASS' : 'FAIL', 'crash-proof saving + spare copy work in the data folder', '', 'check that the data folder is writable');
  } catch (e) { add('FAIL', 'data folder writable', e.message, 'check the folder permissions of data/'); }
  for (const [f, what] of [['paper-state.json', 'paper trades (paper-state.json)'], ['lab-versions.json', 'Lab version list'], ['backup-state.json', 'backup status']]) {
    const full = path.join(DATA, f);
    if (!fs.existsSync(full)) { add('WARN', `${what} readable`, 'not there yet (normal before the first run)'); continue; }
    try { JSON.parse(fs.readFileSync(full, 'utf8')); add('PASS', `${what} readable`); } catch (e) { add('FAIL', `${what} readable`, e.message, 'the bot will use the spare copy automatically; tell whoever maintains it'); }
  }
  const dbFile = path.join(DATA, 'recorder.db');
  if (fs.existsSync(dbFile)) {
    try {
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(dbFile, { readOnly: true });
      const r = db.prepare('PRAGMA quick_check').get();
      const span = db.prepare('SELECT MIN(t) AS a, MAX(t) AS b FROM snapshots').get();
      db.close();
      const ok = Object.values(r)[0] === 'ok';
      add(ok ? 'PASS' : 'FAIL', 'Recorder database not damaged', span.a ? `${((span.b - span.a) / 86400).toFixed(1)} days of data` : 'empty', 'copy a Recorder export back, or delete data/recorder.db to start a fresh one');
    } catch (e) { add('WARN', 'Recorder database check', e.message); }
  } else add('WARN', 'Recorder database', 'not created yet (normal before the first start)');

  // ---------- 5. Data sources (live) ----------
  console.log('\n5. Data sources (live tests)');
  const SOL = 'So11111111111111111111111111111111111111112', USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
  let jupSol = null, dexSol = null, serverDate = null;
  const tests = [
    ['GeckoTerminal (token list)', 'https://api.geckoterminal.com/api/v2/networks/solana/new_pools?page=1', (r) => r.status === 200 && r.body && Array.isArray(r.body.data)],
    ['Solana network (main)', 'https://api.mainnet-beta.solana.com', (r) => r.status === 200 && r.body && r.body.result === 'ok', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' }],
    ['Solana network (backup)', 'https://solana-rpc.publicnode.com', (r) => r.status === 200 && r.body && r.body.result === 'ok', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' }],
    ['RugCheck (holders & locks)', `https://api.rugcheck.xyz/v1/tokens/${USDC}/report/summary`, (r) => r.status === 200],
    ['Jupiter (trade prices)', `https://lite-api.jup.ag/swap/v1/quote?inputMint=${SOL}&outputMint=${USDC}&amount=1000000000&slippageBps=50`, (r) => { if (r.status === 200 && r.body && r.body.outAmount) { jupSol = Number(r.body.outAmount) / 1e6; return true; } return false; }],
    ['Jupiter (Recorder prices)', `https://lite-api.jup.ag/price/v3?ids=${SOL}`, (r) => r.status === 200 && r.body && r.body[SOL]],
    ['Jupiter (token labels)', `https://lite-api.jup.ag/tokens/v2/search?query=${SOL}`, (r) => r.status === 200 && Array.isArray(r.body)],
    ['DexScreener (backup prices)', `https://api.dexscreener.com/tokens/v1/solana/${SOL}`, (r) => {
      if (r.status !== 200 || !Array.isArray(r.body)) return false;
      const best = r.body.filter((p) => p.baseToken.address === SOL && p.quoteToken && p.quoteToken.address === USDC).sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0))[0];
      dexSol = best ? Number(best.priceUsd) : null; return !!dexSol;
    }],
  ];
  for (const [name, url, ok, opts] of tests) {
    try {
      let r = await get(url, opts);
      // 429 = "too many requests": the running bot shares this free limit. Wait and ask again.
      for (let i = 0; i < 3 && r.status === 429; i++) { await new Promise((res) => setTimeout(res, 30_000)); r = await get(url, opts); }
      if (r.status === 429) { add('WARN', name, 'answers, but says "too many requests" (the running bot uses the same free limit)', 'normal now and then; if the page shows the token list, all is fine'); continue; }
      if (r.date && !serverDate) serverDate = Date.parse(r.date);
      add(ok(r) ? 'PASS' : 'FAIL', name, `answered ${r.status} in ${r.ms} ms`, 'check the internet connection; if only this one fails, it is probably down for a while (the bot handles that)');
    } catch (e) { add('FAIL', name, `no answer (${e.cause && e.cause.code || e.message})`, 'check the internet connection / firewall of the server'); }
  }
  if (jupSol && dexSol) add(Math.abs(dexSol / jupSol - 1) < 0.03 ? 'PASS' : 'WARN', 'backup SOL price agrees with Jupiter', `Jupiter $${jupSol.toFixed(2)}, DexScreener $${dexSol.toFixed(2)}`);
  if (serverDate) {
    const drift = Math.round((Date.now() - serverDate) / 1000);
    add(Math.abs(drift) < 60 ? 'PASS' : 'FAIL', 'clock is correct', `${drift >= 0 ? '+' : ''}${drift} s vs internet time · time zone ${Intl.DateTimeFormat().resolvedOptions().timeZone}`, isLinux ? 'run: sudo timedatectl set-ntp true' : 'turn on "Set time automatically" in Windows settings');
  }

  // ---------- 6. Backup to GitHub ----------
  console.log('\n6. Weekly backup');
  try {
    const B = require('./backup-run');
    const where = B.findRepo(priv, DIR);
    if (where.error) add('FAIL', 'backup repository known', where.error, 'put BACKUP_REPO=your-github-name/meme-bot-backups in private.env');
    else {
      if (isLinux && !priv.BACKUP_GITHUB_TOKEN) add('FAIL', 'backup token in private.env', 'missing', 'make a token as in SERVER-SETUP.md step 8');
      const out = spawnSync('git', ['ls-remote', '--heads', `https://github.com/${where.repo}.git`], { env: B.gitEnv(priv.BACKUP_GITHUB_TOKEN || ''), encoding: 'utf8', timeout: 60_000 });
      const msg = B.scrub(`${out.stderr || ''} ${out.stdout || ''}`, [priv.BACKUP_GITHUB_TOKEN]);
      add(out.status === 0 ? 'PASS' : 'FAIL', `GitHub sign-in can reach ${where.repo}`, out.status === 0 ? (priv.BACKUP_GITHUB_TOKEN ? 'with the token from private.env' : "with this computer's GitHub sign-in") : (B.explain(msg, where.repo, !!priv.BACKUP_GITHUB_TOKEN) || msg.trim().slice(0, 200)), 'see SERVER-SETUP.md step 8');
    }
    const st = (() => { try { return JSON.parse(fs.readFileSync(path.join(DATA, 'backup-state.json'), 'utf8')); } catch { return null; } })();
    add(st && st.lastSuccess ? 'PASS' : 'WARN', 'a backup has worked', st && st.lastSuccess ? `last one ${new Date(st.lastSuccess.at).toLocaleString('sv-SE')}` : 'none yet: press "Back up now" on the Paper Trading page');
  } catch (e) { add('FAIL', 'backup check', e.message); }

  // ---------- 7. Auto-start and the running bot ----------
  console.log('\n7. Automatic start and the running bot');
  if (isLinux) {
    const enabled = run('systemctl', ['is-enabled', 'meme-bot']);
    const unit = run('systemctl', ['cat', 'meme-bot']) || '';
    add(enabled === 'enabled' ? 'PASS' : 'FAIL', 'starts by itself after a reboot (systemd)', enabled || 'not installed', 'follow SERVER-SETUP.md step 6');
    add(/keeper\.js/.test(unit) ? 'PASS' : 'FAIL', 'runs under the keeper (restarts a frozen bot)', /keeper\.js/.test(unit) ? 'ExecStart uses keeper.js' : 'ExecStart does not use keeper.js', 'redo SERVER-SETUP.md step 6 (ExecStart=/usr/bin/node keeper.js)');
  } else if (process.platform === 'win32') {
    const task = run('schtasks', ['/Query', '/TN', 'Meme Bot']);
    add(task ? 'PASS' : 'WARN', 'starts by itself when Windows starts', task ? 'task "Meme Bot" installed' : 'not installed (double-click autostart-on.bat)');
  }
  let alive = null; try { alive = Number(JSON.parse(fs.readFileSync(path.join(DATA, 'last-alive.json'), 'utf8')).at); } catch { /* none */ }
  add(alive && Date.now() - alive < 2 * 60_000 ? 'PASS' : 'WARN', 'the bot is running now', alive ? `last sign of life ${Math.round((Date.now() - alive) / 1000)} s ago` : 'no sign of life yet');
  try {
    const ev = fs.readFileSync(path.join(DATA, 'system-events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((e) => e && Date.now() - e.t < 7 * 86400_000);
    const crashes = ev.filter((e) => e.kind === 'crash').length;
    add(crashes <= 2 ? 'PASS' : 'WARN', 'problems in the last 7 days', `${ev.length} notes, ${crashes} unexpected stops (see the System section)`);
  } catch { add('PASS', 'problems in the last 7 days', 'none recorded'); }

  // ---------- 8. Self-repair simulations ----------
  console.log('\n8. Self-repair simulations (fake internet, temporary folders: nothing real is touched)');
  for (const [name, file] of [['dead data source, frozen parts, full disk', 'test/selfrepair.js'], ['Explore/Candidate tiers', 'test/explore.js'], ['the Lab', 'test/lab.js'], ['weekly backup', 'test/backup.js'], ['internet priority & low data', 'test/net-priority.js']]) {
    const t = Date.now();
    const r = spawnSync(process.execPath, [path.join(DIR, file)], { encoding: 'utf8', timeout: 10 * 60_000, env: { ...process.env, BOT_DATA_DIR: '' } });
    const out = `${r.stdout || ''}${r.stderr || ''}`;
    const summary = (out.match(/(\d+ of \d+ checks passed|All \d+ checks passed|RESULT: [^\n]+)/g) || []).pop() || '';
    const fails = out.split('\n').filter((l) => l.startsWith('FAIL')).slice(0, 3).join(' | ');
    add(r.status === 0 ? 'PASS' : 'FAIL', `simulation: ${name}`, `${summary}${fails ? ' — ' + fails : ''} (${Math.round((Date.now() - t) / 1000)} s)`, `run: node ${file}  and send the output to whoever maintains the bot`);
  }

  // ---------- result ----------
  const fail = rows.filter((r) => r.status === 'FAIL');
  const warn = rows.filter((r) => r.status === 'WARN');
  console.log('\n' + '='.repeat(70));
  console.log(fail.length ? `NOT READY: ${fail.length} FAIL, ${warn.length} WARN, ${rows.length - fail.length - warn.length} PASS` : `READY: ${rows.length - warn.length} PASS, ${warn.length} WARN (look at the WARN lines), 0 FAIL`);
  for (const f of fail) console.log(`  FAIL ${f.what}: ${f.fix}`);
  console.log('='.repeat(70) + '\n');
  process.exit(fail.length ? 1 : 0);
}
main().catch((e) => { console.error('The readiness check itself failed:', e); process.exit(1); });
