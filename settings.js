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
};
