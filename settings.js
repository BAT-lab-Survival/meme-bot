// ===================================================================
//  SCAM CHECK SETTINGS — change the numbers below to make checks
//  stricter or looser. Save the file; the website picks up changes
//  on its next refresh (within about 30 seconds). No restart needed.
// ===================================================================

module.exports = {
  // ---------- Check 1: SELLABLE (can you actually sell it?) ----------
  sellable: {
    // Highest built-in tax on transfers/sells we accept, in percent.
    maxSellTaxPercent: 5,

    // Honeypot warning sign: lots of people bought in the last hour
    // but NOBODY managed to sell. If buys in the last hour are at least
    // this number and sells are 0, the check fails.
    buysWithNoSellsLimit: 15,
  },

  // ---------- Check 2: CREATOR POWERS ----------
  // No numbers here: any active mint authority (can print more tokens),
  // freeze authority (can lock your tokens) or similar power is a FAIL.

  // ---------- Check 3: HOLDER SPREAD ----------
  // Liquidity pools and burned tokens are NOT counted as holders.
  holders: {
    // Biggest single wallet may own at most this % of all tokens.
    maxSingleWalletPercent: 10,

    // The 10 biggest wallets together may own at most this %.
    maxTop10Percent: 30,
  },

  // ---------- Check 4: MARKET DEPTH (can you get out?) ----------
  depth: {
    // Minimum money in the token's trading pools, in US dollars.
    minLiquidityUsd: 10000,

    // Minimum money that is LOCKED in pools, in US dollars. Locked
    // means the creator can't pull it out (a "rug pull"). Even if every
    // unlocked pool were emptied, this much would still be there to
    // sell into.
    minLockedLiquidityUsd: 10000,

    // Size of the pretend trade we test with, in US dollars.
    // We ask: "if I bought this much and sold it straight back,
    // how much would I get?" (Later this should match the bot's
    // real trade size.)
    testTradeUsd: 50,

    // Most we accept losing on that buy-then-sell-back test
    // (all fees + price movement, both directions), in percent.
    maxRoundTripLossPercent: 6,
  },

  // ---------- Meme-coin filter ----------
  // Jupiter (free) puts labels on tokens. Tokens with any of these labels
  // are NOT meme coins and are hidden from the website.
  memeFilter: {
    hideTags: [
      'stocks', 'xstocks', 'equities', // tokenized company shares (TTWO, GMEx, ...)
      'rwa',                           // other "real-world assets"
      'stablecoin',                    // dollar coins like USDC
      'lst',                           // staked-SOL tokens
      'defi',                          // app/platform tokens (e.g. PUMP)
    ],
  },

  // ---------- How often data is re-checked (minutes) ----------
  recheck: {
    creatorPowersMinutes: 10,
    holdersMinutes: 3,
    tradeTestMinutes: 2,
  },

  // ===================================================================
  //  INTERNET CONNECTION — for slow, shaky or limited internet (phone hotspot).
  //  Changes apply within ~10 seconds, no restart needed.
  // ===================================================================
  network: {
    // LOW DATA MODE: set to true to use much less internet data (for example on a phone
    // hotspot). Set back to false for normal mode. What it changes is listed under lowData.
    lowDataMode: false,

    // How long to wait for an answer before giving up on one try, in seconds.
    // The bot waits longer by itself when answers are slow, up to maxTimeoutSeconds.
    timeoutSeconds: 30,
    maxTimeoutSeconds: 90,

    // Optional: what your hotspot data costs per GB (any currency), e.g. 2.5.
    // If set, the Paper Trading page also shows the estimated cost. null = don't show.
    hotspotPricePerGb: null,

    // Used only when lowDataMode is true:
    lowData: {
      tokenListSeconds: 60,        // refresh the first page of the token list every 60s (normal: 20s)
      morePagesMinutes: 10,        // refresh pages 2-3 every 10 minutes (normal: 1.5 minutes)
      recheckTimes: 5,             // keep scam-check results 5x longer before checking again
      onlyCheckPossibleBuys: true, // run scam checks only on tokens close to a buy rule (skip the rest)
      priceCheckSeconds: 15,       // re-price open trades every 15s (normal: priceCheckSeconds below)
    },
  },

  // ===================================================================
  //  PAPER TRADING (Stage 3) — pretend trades only. No wallet, no real money.
  //  Changes here apply within ~10 seconds, no restart needed.
  //  The safety rules from CLAUDE.md are also enforced inside the code:
  //  settings can make them STRICTER, never looser (trade size max 3%,
  //  daily loss stop max 10%, total loss shutdown max 25%, stop-loss always on).
  // ===================================================================
  paper: {
    // Each version starts with this much pretend money, in US dollars.
    startingWalletUsd: 100,

    // ---------- When to BUY (all must be true, plus all 4 scam checks PASS) ----------
    entry: {
      minChange5mPercent: 3,      // price up MORE than this % in the last 5 minutes
      minChange1hPercent: 10,     // price up at least this % in the last hour...
      maxChange1hPercent: 100,    // ...but not more than this (a wild spike is too late)
      minBuySellRatio: 1.2,       // buys ÷ sells in the last hour
      minVolume1hUsd: 50000,      // dollars traded in the last hour
      minLiquidityUsd: 50000,     // dollars in the trading pool
      rebuyCooldownMinutes: 60,   // after selling a token, wait this long before buying it again
    },

    // ---------- How BIG each trade is (% of that version's whole wallet) ----------
    // "Volume rising" = the last 5 minutes traded faster than the hour's average pace.
    // The pace number: 1.0 = same speed as the hourly average, 2.0 = twice as fast.
    sizing: {
      normalPercent: 1,
      strongPercent: 2,           // used if buys/sells >= strongBuySellRatio AND pace >= strongVolumePace
      strongBuySellRatio: 1.5,
      strongVolumePace: 1.0,
      veryStrongPercent: 3,       // used if buys/sells >= veryStrongBuySellRatio AND pace >= veryStrongVolumePace
      veryStrongBuySellRatio: 2.0,
      veryStrongVolumePace: 2.0,
    },

    // ---------- Safety rules (shared by all versions) ----------
    stopLossPercent: 20,          // sell if a trade is down this much
    maxOpenTrades: 3,             // per version
    dailyLossStopPercent: 10,     // no new buys for the rest of the day after losing this much today
    totalLossShutdownPercent: 25, // sell everything and switch off after losing this much in total

    // ---------- Estimated costs (added to every pretend buy and sell) ----------
    // Exchange fees and price movement caused by our own trade are already included,
    // because prices come from real Jupiter quotes for our exact trade size.
    costs: {
      networkFeeUsd: 0.01,        // Solana transaction + priority fee, per buy or sell
      extraSlippagePercent: 1,    // real trades usually fill a bit worse than the quote
    },

    // How often open trades are re-priced, in seconds.
    priceCheckSeconds: 10,

    // ---------- The 3 versions: only the SELLING method differs ----------
    versions: {
      A: { name: 'A: Sell all at +30%', takeProfitPercent: 30 },
      B: { name: 'B: Half at +20%, rest at +50%', firstTargetPercent: 20, firstSellFraction: 0.5, secondTargetPercent: 50 },
      // C: the trailing sell only switches on after the trade has been up trailingStartPercent.
      // Before that, it uses the normal stop-loss like A and B.
      C: { name: 'C: Once up 10%, follow the price up and sell after a 15% drop from the top', trailingStartPercent: 10, trailingDropPercent: 15 },

      // D: its OWN buy rule (A, B and C share the "entry" rule above) and its own selling plan.
      // Same pretend wallet size, trade sizes and safety rules as the others.
      D: {
        name: 'D: Graduated pump.fun coins: sell 25% at +30%, 25% at +60%, trail the rest',
        entry: {
          requireGraduatedFromPumpFun: true, // left the pump.fun launch curve for a full pool (e.g. pumpswap)
          minMarketCapUsd: 100000,           // market cap at least this...
          maxMarketCapUsd: 2000000,          // ...and at most this
          minChange5mPercent: 3,             // price up MORE than this % in the last 5 minutes
          minChange1hPercent: null,          // no minimum for the last hour
          maxChange1hPercent: 25,            // but up no more than this % in the last hour (don't buy after the move)
          minBuySellRatio: 1.2,              // buys ÷ sells in the last hour
          minVolume1hUsd: 20000,             // dollars traded in the last hour
          minLiquidityUsd: null,             // no extra pool-size rule (the scam checks still need enough money in the pool)
          rebuyCooldownMinutes: 60,          // after selling a token, wait this long before buying it again
        },
        stopLossPercent: 20,                 // sell everything if the trade is down this much
        targets: [                           // sell a share of the ORIGINAL amount at each profit target
          { atPercent: 30, sellPercentOfOriginal: 25 },
          { atPercent: 60, sellPercentOfOriginal: 25 },
        ],
        trailingAfterTargets: true,          // after both targets, let the rest run with no profit cap...
        trailingDropPercent: 25,             // ...and sell it after a 25% drop from its highest point
      },
    },

    // ---------- EXPLORE tier (testing period, see LEARNING-PLAN.md) ----------
    // A-D above are "Candidate" versions: they keep ALL the safety rules above.
    // Explore versions are added automatically by the Lab (saved in data/lab-versions.json,
    // not here). They are pretend money only and can NEVER lead to real money.
    // For Explore only: no daily loss stop, more open trades, and after a big loss they
    // restart by themselves with a fresh wallet (every restart is recorded).
    // Scam checks, stop-losses and the 1-3% trade size stay on for them too.
    // The hard limits (8 versions, 10 open trades, 25% restart line) can only be made stricter here.
    explore: {
      endDate: '2027-02-28',         // after this day Explore versions make no new buys (open trades still sell normally)
      maxVersions: 8,                // Explore versions running at once (max 8)
      maxOpenTrades: 10,             // open trades per Explore version (max 10)
      restartAfterLossPercent: 25,   // after losing this much: sell everything and restart with a fresh wallet (max 25)
      startingWalletUsd: 100,        // the fresh pretend wallet for each start and restart
      maxLabCandidates: 4,           // most Candidate versions the Lab may add by promoting Explore ideas
    },
  },

  // ===================================================================
  //  RECORDER — collects market data for the future learning bot. It only records:
  //  it never buys or sells and never changes how versions A-D trade. Trading always
  //  goes first on the internet connection. Saved in data/recorder.db.
  //  Changes apply within ~10 seconds, no restart needed.
  // ===================================================================
  recorder: {
    on: true,                 // false = stop recording (the time it is off is noted as a gap)
    snapshotMinutes: 5,       // save a snapshot of every coin on the Newest + Trending lists this often
    followHours: 24,          // keep following a coin this long after it was last seen on a list
    fastForHours: 2,          // follow often for the first 2 hours (and for 1 hour after each time on a list)...
    keepWeeks: 10,            // delete data older than this
    maxStorageGb: 2,          // never let the recorder file grow past this (oldest days are deleted first); max 2
    minFreeDiskGb: 1,         // pause recording if the laptop has less free disk space than this

    // Following coins uses Jupiter's free price service: up to 50 coins per request.
    // If there are more coins than these limits allow, a fair random sample is followed
    // (the same coins for their whole 24 hours) and that is recorded.
    normal: {
      fastEveryMinutes: 5,    // ...price every 5 minutes while "often"...
      slowEveryMinutes: 15,   // ...and every 15 minutes after that
      maxRequestsPerCycle: 20, // at most 20 requests (= 1,000 coins) per 5-minute round
      secondsBetweenRequests: 12,
    },
    lowData: {                // used when network.lowDataMode is true
      fastEveryMinutes: 15,
      slowEveryMinutes: 60,
      maxRequestsPerCycle: 4,
      secondsBetweenRequests: 20,
    },
  },

  // ===================================================================
  //  LAB — the learning part. Once a week it learns simple buy + sell rules from the
  //  Recorder data, checks them on a week it did not learn from (luck check), and turns the
  //  rules that pass into EXPLORE versions (pretend money only). It switches off clearly
  //  losing Explore versions and makes Candidate copies of ones that stay profitable.
  //  It never touches versions A-D, never switches off scam checks, never uses real money.
  //  Reports: data/reports. The minimums below can only be made STRICTER (bigger).
  // ===================================================================
  lab: {
    enabled: true,              // false = no weekly runs (the button still works)
    runDay: 'Sunday',           // weekly run: this day...
    runTime: '02:00',           // ...at this time (the server's clock)
    minDaysOfData: 7,           // with less Recorder data than this, only a short report is written (min 7)
    minLearnTrades: 50,         // a rule needs at least this many example trades in the learning weeks (min 50)
    minTestTrades: 20,          // ...and at least this many in the newest week (luck check) (min 20)
    switchOffAfterTrades: 30,   // an Explore version clearly losing after this many trades is switched off (min 30)
    promoteAfterTrades: 50,     // an Explore version still profitable after this many trades gets a Candidate copy (min 50)
    maxNewVersionsPerWeek: 4,   // new Explore versions per week at most (leaves room for later weeks' ideas)
    maxRulesToTest: 20,         // how many of the best learned rules go to the luck check
    swapCostPercent: 1,         // estimated exchange fee + price movement per buy and per sell (the Recorder has prices, not quotes)
    maxSamples: 40000,          // keeps the Lab light on a small server: above this, a fair sample of coins is used
    beamWidth: 12,              // how many rules are kept and extended at each step of the search
    maxRunMinutes: 90,          // a run taking longer than this is stopped
  },

  // ===================================================================
  //  BACKUP — weekly copy to your SEPARATE private GitHub repository "meme-bot-backups"
  //  (not the code repository). Backs up: Lab reports, trade history, paper-trading state,
  //  Lab version list, and the newest compact Recorder export. NEVER private.env, passwords
  //  or keys. Laptop: uses the GitHub sign-in that already works. Server: a token in
  //  private.env (see SERVER-SETUP.md, step 8).
  // ===================================================================
  backup: {
    enabled: true,
    afterLab: true,             // back up right after each weekly Lab run
    everyDays: 8,               // safety net: also back up if no backup has worked for this many days
    maxFileMb: 90,              // every file stays under this (GitHub refuses files over 100 MB); max 90
    recorderMaxMb: 60,          // the Recorder export stays under this, so the backup repository stays small
    recorderRecentDays: 14,     // if the full Recorder export is too big: only the newest days (+ a summary)
    retryMinutes: [30, 60, 120, 360], // after a failed backup, try again after these waits (then every 6 hours)
    warnRepoMb: 900,            // show a warning on the page when a backup is bigger than this
    maxRunMinutes: 60,          // a backup taking longer than this is stopped (and tried again later)
  },

  // ===================================================================
  //  SYSTEM — self-repair for running alone for months (system.js, keeper.js).
  //  Backup data sources switch on and off by themselves (no setting needed).
  // ===================================================================
  system: {
    dailyRestart: true,         // restart the whole bot once a day (clears memory build-up; nothing is lost)
    dailyRestartTime: '04:30',  // ...at this quiet time (server clock). Never during the Lab, a backup or an export.
    maxMemoryMb: 550,           // restart earlier if the bot uses more memory than this (server has 1 GB + 2 GB swap)
    lowDiskGb: 2,               // below this much free disk: delete temp files, old logs, then the OLDEST Recorder days
    priceLoopMaxMinutes: 3,     // trading's price loop must make progress within this time, or it is restarted
    scanLoopMaxMinutes: 15,     // the token-list loop: same, with more time (slow internet)
  },
};
