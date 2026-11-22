# Solana Meme Coin Trading Bot — Permanent Project Rules

These rules apply to every session and every stage. They can only be changed by the owner.

## The owner
- The owner is a complete beginner on Windows. Explain everything in plain, simple language.
- Whenever the owner needs to do something, say exactly what to do, step by step.

## Scope and process
- **Solana only.** No other blockchains.
- **Build in stages.** Finish one stage, then STOP and wait for the owner's approval before starting the next stage.

## Paper trading first
- Paper trading means: live market data, pretend trades, **no wallet, no real money**.
- Live trading is allowed only when ALL of these are true:
  1. At least **200 paper trades** have been completed, AND
  2. The bot shows a **profit on later, unseen trades** (trades not used to tune the strategy), AND
  3. The owner has explicitly approved going live.

## Risk rules (always on, in paper and live mode)
- Each trade risks **1–3% of the wallet**.
- **Stop new buys after a 10% loss in one day.**
- **Every trade has a stop-loss.**
- There is an **emergency stop** the owner can trigger at any time.
- **Total loss shutdown at 25%:** stop buying, try to sell everything, and stay off until the owner restarts it manually.
- **Owner-approved exception (until end of Feb 2027): the Explore tier.** Explore versions are pretend money only and can never lead to real money; for them only: no daily loss stop, no trades-per-day limit, up to 10 open trades, up to 8 Explore versions, automatic restart with a fresh $100 after a 25% loss (recorded). Stop-loss, 1–3% size, emergency stop and all four scam checks still apply. All other versions ("Candidate", incl. A–D) keep every rule above. See LEARNING-PLAN.md.

## Scam checks — every buy must pass all four
1. **Sellable token** — the token can actually be sold (no honeypot / sell block).
2. **Creator powers** — the creator cannot mint more tokens, freeze accounts, or otherwise control holders' tokens.
3. **Holder spread** — tokens are not concentrated in a few wallets.
4. **Market depth** — enough liquidity to buy and sell without huge price impact.

## Security and money
- **Never ask for, store, or print a private key or recovery (seed) phrase.**
- **Never spend money or sign up for paid services without asking the owner first.**

## Social signals
- Signals from X (Twitter) and Telegram come in a later stage.
- Social signals can **never override** the risk rules or the scam checks.

## Stage log
- **Stage 1:** Private local website showing live Solana meme coin data (new tokens, price, volume, liquidity, age), auto-refreshing. Free data source: GeckoTerminal public API (no key, no payment, small rate limit — page 1 every 20s, pages 2–3 every 90s). Run with `npm start` or `start.bat`, open http://localhost:3000.
- **Stage 2:** The four scam checks shown per token on the website (PASS/FAIL + plain-words reason), in `checks.js`. Limits live in `settings.js` (re-read automatically, no restart). Free sources only:
  - Creator powers + Token-2022 sell blocks/tax: Solana public RPC `getMultipleAccounts` (jsonParsed).
  - Holder spread: RugCheck `/v1/tokens/{mint}/report` (pools and burn addresses excluded). The public Solana RPC blocks `getTokenLargestAccounts` (429), and other free RPCs need sign-up — don't use them.
  - Sellable + market depth: Jupiter `lite-api.jup.ag` quotes, buy $X then sell back (round-trip). Don't compare against GeckoTerminal prices — they can be several % off.
  - Locked liquidity (part of market depth): sum of RugCheck `markets[].lp.lpLockedUSD` (burned LP, lockers, launch curves) must be ≥ `minLockedLiquidityUsd`. Uses locked dollars, not locked %, so unlocked side pools added by others don't fail good tokens.
  - Launch curves (GeckoTerminal dex `pump-fun`, `meteora-dbc`, `raydium-launchlab`) count as fully locked — nobody can withdraw from them.
  - Missing data = treated as FAIL (unsafe), never as PASS.
  - Background workers must record every attempt (success or failure) so one slow token can't block the queue; facts are per token across all its pools, but each page row is judged with its own row.
- **Stage 3:** Paper trading engine in `paper.js` (page: http://localhost:3000/paper). Runs in the background while the server runs; token list shared with the website via `feed.js`. Settings in `settings.js` → `paper`.
  - 3 versions (A/B/C), same buy signals, own pretend $100 wallet each, only profit-taking differs. Max 3 open trades, 20% stop-loss for all. C's trailing sell (15% drop from top) only switches on after the trade has been up 10% (`trailingStartPercent`).
  - Prices = Jupiter quotes for our exact amount (exchange fees + price impact included), plus `costs.networkFeeUsd` and `costs.extraSlippagePercent` on every buy/sell. All % = what you'd get back after costs.
  - CLAUDE.md risk limits are hard-coded caps (trade ≤3%, daily ≤10%, total ≤25%); settings can only be stricter.
  - Saved to `data/paper-state.json` (atomic write) + append-only `data/trade-log.jsonl`. `data/` is git-ignored.
  - Each trade records `rulesId` (hash of the trading + scam-check settings) so "unseen" trades after a settings change can be counted separately.
  - Emergency stop and post-shutdown restart are owner buttons (POST needs header `x-owner: yes`). Restart measures the 25% line from the wallet value at restart.
- **Meme filter:** tokens whose Jupiter labels match `settings.memeFilter.hideTags` (stocks, xstocks, equities, rwa, stablecoin, lst, defi) are hidden; backup rule hides tokens with stock-style Token-2022 features (scaled UI amount, pausable).
- **Data reliability (after Stage 3):** all internet calls go through `net.js`: up to 4 tries with waits (2s, 5s, 10s) on connection drops, 429 and 5xx; errors in plain words with date+time; a problem is printed only after it lasts 1 minute (then every 5 min, plus one "working again" line). `/api/health` feeds the "Data health" line on both pages (OK / TROUBLE / DOWN per source). Solana network has a free no-sign-up backup: `solana-rpc.publicnode.com` (tries alternate). Paper trading pauses completely (no buys, no sells, no loss-limit decisions) when the SOL price is older than 2 minutes; an open trade without a fresh price of its own is never sold at an old price.
- **Version D (paper):** own buy rule in `settings.paper.versions.D.entry` (A/B/C keep the shared `paper.entry`; their rule fingerprints are unchanged). Buys only pump.fun coins that have graduated to a full pool: Jupiter token info `launchpad === 'pump.fun'` AND `graduatedPool` set, and the row's pool is not a launch curve (`checks.pumpFunGraduation`). Non-graduated pump.fun tokens get their Jupiter info re-checked every 5 min. Market cap = GeckoTerminal `market_cap_usd`, or `fdv_usd` when empty. Selling: own `stopLossPercent` (20), staged `targets` (25% of the original amount at +30%, 25% at +60%), then `trailingAfterTargets` with a 25% drop from the top and no profit cap. Same sizes, wallet and risk rules as the others.
- **Server prep (cloud-ready):** `auth.js` reads `BOT_PASSWORD`, `HOST` (default 127.0.0.1), `PORT` (default 3000) from environment variables or the git-ignored `private.env` (template: `private.env.example`). With a password set, every page and `/api/*` needs login (signed 30-day cookie, HMAC keyed by the password; 5 wrong tries = 15 min lockout). The server refuses to start on a non-local HOST without a password. Steps for Ubuntu/Oracle + systemd are in `SERVER-SETUP.md`; never commit `private.env`, `data/`, or keys.
- **Poor / on-off internet (phone hotspot):** all in `net.js`. Offline mode = ≥80% of tries failing for 1 minute → no data requests at all, one tiny test request every 30s (rotating Solana getHealth / HEAD to Jupiter / GeckoTerminal), resume on any answer. "OFFLINE since <time>" banner on both pages (`/api/health` → `connection`). No buys while offline and after reconnect until 5 min passed AND fresh prices for every open trade + SOL + token list (`paper.js` `connectionBuyBlock`). Sells within 5 min after being blind (offline or bot not running) carry a note in the reason. Priority line: 0 = open-trade prices/sells/SOL price, 1 = token list/buys, 2 = scam checks; on a SLOW/SHAKY connection max 2 requests at once, scam checks max 1. Paper engine runs two loops (price loop, scan loop) sharing a lock, so a slow token list never delays stop-losses. Wait-for-answer = `network.timeoutSeconds` (30), grows with slow answers up to `maxTimeoutSeconds` (90). Low data mode = `settings.network.lowDataMode` (page 1 every 60s, pages 2–3 every 10 min, scam-check results kept 5×, scam checks only on tokens near a buy rule, open trades priced every 15s). Data used measured from real socket bytes (+5 KB per new connection, +5% overhead) → `data/data-usage.json`, shown on Paper page. Offline periods + "bot not running" gaps → `data/offline-periods.json` (heartbeat `data/last-alive.json` every 30s). Tests: `npm run test-offline` (~9 min, fake internet goes down and comes back), `npm run test-quick` (priority order, partial outage is not offline, low data mode). Offline also needs "no service mostly working" (one broken service ≠ offline); answer-time tracking and wait boost are per service (host).
- **Recorder (learning bot, part 1 — data only, never trades):** `recorder.js` (main thread: rounds + requests) + `recorder-worker.js` / `recorder-db.js` (worker thread, Node built-in `node:sqlite`, file `data/recorder.db`). Settings in `settings.js` → `recorder` (not part of `rulesId`). Every 5 min (on the clock): snapshot of every meme coin on Newest + Trending from `feed.peekPools()` (the cached list — no extra GeckoTerminal requests; GeckoTerminal is already near its ~10/min free limit) with scam checks + reasons (`texts` table, deduplicated). Following: Jupiter `lite-api.jup.ag/price/v3?ids=` (50 per request, own rate bucket, separate from quotes), every 5 min for the first 2 h and for 1 h after each list sighting, then every 15 min, until 24 h after last seen. Budget 20 requests/round (low data: 4, cadence 15/60 min). Too many coins → hash-based fair sample of NEW coins (`coins.sampled`, `sample_pct`). `outcomes` (% after 15m/1h/4h/24h + lo/hi in between, base = Jupiter price within 3 min) filled once 24 h 20 min passed. net.js priority 3 = Recorder (one at a time, only on GOOD connection, only when <4 requests active); SLOW = half the requests, SHAKY/offline = paused; 429 = 10 min pause. Gaps (`gaps` table): offline, bot-off (no "alive" for 6.5+ min), list-old, follow-paused, disk (<`minFreeDiskGb` free), off. Clean-up every 10 min: older than `keepWeeks` (10), oldest days first above 90% of `maxStorageGb` (hard cap 2 GB), incremental vacuum. Export: `export-recorder.bat` / `npm run export-recorder` / page button → `data/exports/recorder-export-<date>.db.gz` (VACUUM INTO + gzip, separate low-priority process, keeps only newest). View `snapshot_view` = everything joined. Test: `npm run test-recorder` (also in `test-quick`).
- **Explore / Candidate tiers (learning plan, until 2027-02-28):** A–D (settings.js) are Candidates. Lab-made versions live in `data/lab-versions.json`, managed only through `lab-versions.js`: `addExplore(def, {reason})`, `removeVersion(key, reason)`, `promote(key, reason, {retireSource})`, `list()`. It enforces: max 8 active Explore, max `paper.explore.maxLabCandidates` (4) Lab Candidates, stop-loss 10–30%, sizes 1–3%, required buy-rule numbers; letters never reused (E, F, … Z, AA …); nothing deleted (status `retired` + `history`). `paper.js` re-reads the file by mtime and re-validates every entry (bad ones skipped and logged). Settings `paper.explore` (endDate, maxVersions ≤8, maxOpenTrades ≤10, restartAfterLossPercent ≤25, startingWalletUsd, maxLabCandidates) — stricter only. Explore: no daily stop; at the restart line → status `restarting`, sell all (no-buyer coins written off at $0 after 10 min), then `RESTART` event + `v.restarts[]` (cash left, top-up); after endDate no new buys. Retired: sell all, no buys, hidden from the main list (shown under "Switched-off versions"). Promotion = new Candidate letter with fresh wallet and all CLAUDE.md rules. A–D rule fingerprints unchanged; Lab versions hash plan + tier limits. Page shows tier badge per version. Test: `npm run test-explore` (also in `test-quick`).
- **Auto-start (power cuts):** `keeper.js` runs `server.js` and restarts it after crashes (5s, doubling to max 5 min); logs in `data/logs/`. Windows Task Scheduler task "Meme Bot" (at startup, S4U = no stored password, restart on failure), installed by `autostart-on.bat`, removed by `autostart-off.bat`; `stop-bot.bat` stops it now. These need admin once (UAC Yes). The web port is the single-copy lock: a second copy exits with code 3 before starting any trading.
