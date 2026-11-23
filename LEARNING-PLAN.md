# Learning bot plan

Copied from the owner's build spec on 22 Nov 2026. Read this together with CLAUDE.md.

## Goal

The owner will be off grid and unreachable from about late November 2026 until the end of February 2027.
During that time everything must run 24/7 on its own, on a cloud server, with nobody to fix problems.
When the owner returns, the bots should have collected as much information and learned as much as possible.
Everything is paper trading (pretend money). Nothing in this plan may ever use real money.

## Parts

1. **Recorder** (built): every 5 minutes, saves a snapshot of every meme coin seen, then records what
   happened next (price 15 minutes, 1 hour, 4 hours and 24 hours later, plus the lowest and highest point).
2. **Lab** (built): runs automatically once a week (Sunday 02:00), with no human review.
   - Finds the signs that came before rises and crashes, using the Recorder's data.
   - Turns the strongest patterns into simple, readable buy and sell rules.
   - Luck check: tests each rule on a week it did not learn from. Rules that only worked on their own data are dropped.
   - Rules that pass become new Explore versions (E, F, G and so on), each with its own pretend $100.
   - Switches off the worst Explore versions after enough trades, and promotes the best ideas to Candidate versions.
   - Writes a weekly report in plain words: what it learned, which versions it started, stopped or promoted, and why.
3. **Weekly backup** (built): copies the weekly reports, trade history and a compact Recorder export to the owner's
   private GitHub repository, so nothing is lost if the server disappears.

## Two tiers of versions (until the end of February 2027)

| Tier | Limits | Can lead to real money? |
| --- | --- | --- |
| Explore | No daily loss stop, no cap on trades per day, up to 10 open trades, up to 8 Explore versions at once. Scam checks stay on. After a 25% loss it restarts with a fresh $100, and the restart is recorded. | No |
| Candidate | All real-money safety rules in CLAUDE.md: stop-loss, 10% daily loss stop, 25% total shutdown, 1%-3% trade size, max 3 open trades. | Yes, only after 200 trades, a profitable unseen-week test, and the owner's approval |

Versions A-D are Candidate versions. An idea found in the Explore tier must be re-tested as a Candidate before it can ever use real money.

## What the Lab may change

| Setting | What the Lab may do |
| --- | --- |
| Stop-loss | Learn and test any value from 10% to 30% |
| Trade size | Learn within 1%-3% of the wallet |
| Daily loss stop (Candidates) | Make it stricter than 10%, never looser |
| Total loss shutdown (Candidates) | Make it stricter than 25%, never looser |
| Looser limits | Recommend in the weekly report only; the owner decides |
| Scam checks | Can tune strictness, but can never switch them off |
| Real money | Never |

## Running unattended (required before the owner leaves)

- Runs on a cloud server (Oracle Cloud Always Free, Ubuntu), not the owner's laptop.
- Restarts itself after crashes and server reboots.
- Deletes old data before the disk fills.
- Installs security updates automatically. Server login by key only. Website protected by password.
- Switches to backup data sources when one fails, and records every gap.
- Final check: run on the server for 2-3 days while the owner can still look at it.
