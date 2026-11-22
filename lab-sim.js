// The Lab's TRADE SIMULATOR: "if we had bought this coin at this snapshot, what would the
// selling rules have done, using the prices the Recorder saw afterwards?"
//
// It copies paper.js -> checkExits step by step (stop-loss, take-profit, first/second target,
// staged targets, trailing sell; one action per price check), with the same costs as paper
// trading: the network fee on every buy and sell, the extra slippage, and an estimate of the
// exchange fee + price movement (paper trading gets those from real quotes; the Recorder only
// has prices, so the Lab uses settings.lab.swapCostPercent per buy and per sell).
//
// Careful (pessimistic) choices, so results are not better than real life:
//  - Profit targets are filled AT the target, never at a higher price that jumped past it.
//    Stop-losses and trailing sells are filled at the price actually seen (which can be worse).
//  - Between two recorded prices we can't see what happened. If the gap is longer than
//    30 minutes and a profit target (or any sell) would trigger at the end of it, we assume the
//    stop-loss could have happened first, so it is sold at the stop-loss instead.
//    (With shorter gaps, the stop-loss is still always checked before any target.)
//  - If the coin has no price any more (Jupiter had no price until the end), what is left is
//    counted as worth $0.
//  - Still open after 24 hours (the end of the Recorder's follow-up): sold at the last price.

const HOLE_SECONDS = 30 * 60;

// sizeUsd = trade size; costs = settings.paper.costs; swapCostPercent = per buy and per sell.
function costModel(costs, sizeUsd, swapCostPercent) {
  return { S: sizeUsd, fee: Number(costs.networkFeeUsd) || 0, sw: ((Number(costs.extraSlippagePercent) || 0) + (Number(swapCostPercent) || 0)) / 100 };
}

const WHY = ['stop-loss', 'target', 'trailing sell', 'stop-loss assumed (data gap)', 'no price any more', 'still open after 24 h'];

// ts/ps: times (seconds) and prices (NaN or 0 = no price). from/to: the index range AFTER the buy.
// t0 / base: time and price of the buy. Returns { ret (% after costs), exitT, why (index into WHY) }.
function simulate(ts, ps, from, to, t0, base, plan, cm) {
  const { S, fee, sw } = cm;
  const units = (S - fee) * (1 - sw); // what the coins are worth at the buy price, before selling costs
  let rem = 1;                         // share of the coins still held
  let received = 0;
  let peak = null;                     // best value per coin held (as paper.js: value after costs ÷ amount)
  let firstDone = false;
  let done = 0;
  let prevT = t0;
  let lastR = 1;
  let lastT = t0;
  let why = -1;
  const SL = plan.stopLossPercent;
  const targets = plan.targets || [];
  const ratioFor = (pct) => ((1 + pct / 100) * S * rem + fee) / (units * rem * (1 - sw));
  const sell = (frac, r) => { const part = rem * frac; received += units * part * r * (1 - sw) - fee; rem -= part; if (rem < 1e-9) rem = 0; };

  for (let i = from; i < to && rem > 0; i++) {
    const r = ps[i] / base;
    const t = ts[i];
    if (!(r > 0)) {
      let later = false;
      for (let j = i + 1; j < to; j++) if (ps[j] / base > 0) { later = true; break; }
      if (!later) { rem = 0; why = 4; lastT = t; break; } // gone: counted as $0
      continue;
    }
    const hole = t - prevT > HOLE_SECONDS;
    prevT = t; lastR = r; lastT = t;
    const cost = S * rem;
    const V = units * rem * r * (1 - sw) - fee;
    const pct = ((V - cost) / cost) * 100;
    const perRaw = V / rem;
    if (peak == null || perRaw > peak) peak = perRaw;

    if (pct <= -SL) { sell(1, r); why = 0; break; }

    // Work out what paper.js would do at this price check (at most one action).
    let action = null; // [fraction, fillRatio, why, extra]
    if (plan.takeProfitPercent != null && pct >= plan.takeProfitPercent) action = [1, ratioFor(plan.takeProfitPercent), 1];
    else if (plan.firstTargetPercent != null && !firstDone && pct >= plan.firstTargetPercent) action = [plan.firstSellFraction ?? 0.5, ratioFor(plan.firstTargetPercent), 1, 'first'];
    else if (plan.firstTargetPercent != null && firstDone && pct >= plan.secondTargetPercent) action = [1, ratioFor(plan.secondTargetPercent), 1];
    else if (done < targets.length && pct >= targets[done].atPercent) {
      action = [Math.min(1, (targets[done].sellPercentOfOriginal / 100) / rem), ratioFor(targets[done].atPercent), 1, 'staged'];
    } else if (plan.trailingDropPercent != null && peak > 0 && (!plan.trailingAfterTargets || done >= targets.length)) {
      const peakPct = ((peak * rem - cost) / cost) * 100;
      const drop = (1 - perRaw / peak) * 100;
      if (drop >= plan.trailingDropPercent && (plan.trailingAfterTargets || peakPct >= (plan.trailingStartPercent || 0))) action = [1, r, 2];
    }
    if (!action) continue;
    if (hole) { sell(1, Math.min(r, ratioFor(-SL))); why = 3; break; } // unknown order: the stop-loss came first
    sell(action[0], action[1]);
    if (action[3] === 'first') firstDone = true;
    if (action[3] === 'staged') done++;
    if (rem <= 0) { why = action[2]; break; }
  }
  if (rem > 0) { sell(1, lastR); why = 5; }
  return { ret: ((received - S) / S) * 100, exitT: lastT, why };
}

module.exports = { simulate, costModel, WHY, HOLE_SECONDS };
