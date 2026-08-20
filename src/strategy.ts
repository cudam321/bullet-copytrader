import type { Config } from "./config.js";
import type { Market, PlannedOrder, Snapshot } from "./types.js";
import { logger, usd } from "./logger.js";

const log = logger("strategy");

/** Number of decimal places implied by an increment like 0.001. */
function decimalsOf(increment: number): number {
  if (!Number.isFinite(increment) || increment <= 0) return 8;
  const s = increment.toString();
  if (s.includes("e-")) return Number(s.split("e-")[1]);
  const dot = s.indexOf(".");
  return dot === -1 ? 0 : s.length - dot - 1;
}

/**
 * Snaps a value to a multiple of `increment`. Rounds the magnitude toward zero
 * so we never overshoot the exposure we intended.
 */
export function roundToIncrement(value: number, increment: number): number {
  if (increment <= 0) return value;
  const decimals = decimalsOf(increment);
  const scale = 10 ** decimals;
  const steps = Math.trunc((Math.abs(value) * scale) / (increment * scale) + 1e-9);
  const snapped = (steps * increment * scale) / scale;
  return Number((Math.sign(value) * snapped).toFixed(decimals));
}

/** Snaps a price to the market tick, rounding in the direction that is safe to cross. */
export function roundPrice(price: number, tickSize: number, side: "BUY" | "SELL"): number {
  const decimals = decimalsOf(tickSize);
  const ticks = price / tickSize;
  const snapped = side === "BUY" ? Math.ceil(ticks - 1e-9) : Math.floor(ticks + 1e-9);
  return Number((snapped * tickSize).toFixed(decimals));
}

export function isCopyable(symbol: string, market: Market | undefined, cfg: Config): boolean {
  if (!market) return false;
  if (market.status !== "TRADING") return false;
  if (cfg.allowlist.length && !cfg.allowlist.includes(symbol.toUpperCase())) return false;
  if (cfg.denylist.includes(symbol.toUpperCase())) return false;
  return true;
}

/**
 * Converts the target's positions into the position sizes we want to hold.
 *
 * Exposure is mirrored as a fraction of equity, not as an absolute quantity —
 * so a $100 account tracking a $10k account runs the same leverage, and the
 * mirror stays correct when either side deposits, withdraws, or takes PnL.
 */
export function desiredPositions(
  target: Snapshot,
  mine: Snapshot,
  markets: Map<string, Market>,
  cfg: Config,
  /** Markets to skip — trades the target was already in before we started. */
  ignored: Set<string> = new Set(),
): Map<string, number> {
  const desired = new Map<string, number>();
  if (!(target.equity > 0)) {
    log.warn(`target equity is ${usd(target.equity)} — holding flat`);
    return desired;
  }
  if (!(mine.equity > 0)) {
    log.warn(`own equity is ${usd(mine.equity)} — holding flat`);
    return desired;
  }

  // 1. Mirror each position as a fraction of equity, capped per symbol.
  const notionals = new Map<string, number>();
  for (const [symbol, targetNotional] of target.notionals) {
    const market = markets.get(symbol);
    if (!isCopyable(symbol, market, cfg)) {
      log.debug(`skipping ${symbol}: not copyable`);
      continue;
    }
    if (ignored.has(symbol)) {
      log.debug(`skipping ${symbol}: pre-existing trade, waiting for them to exit`);
      continue;
    }
    const leverageFraction = targetNotional / target.equity;
    let notional = leverageFraction * mine.equity * cfg.copyMultiplier;

    const symbolCap = mine.equity * cfg.maxSymbolLeverage;
    if (Math.abs(notional) > symbolCap) {
      log.warn(
        `${symbol} capped: ${usd(Math.abs(notional))} -> ${usd(symbolCap)} (MAX_SYMBOL_LEVERAGE)`,
      );
      notional = Math.sign(notional) * symbolCap;
    }
    notionals.set(symbol, notional);
  }

  // 2. Cap total gross exposure, scaling every leg down together so the
  //    relative shape of the portfolio is preserved.
  const gross = [...notionals.values()].reduce((a, n) => a + Math.abs(n), 0);
  const grossCap = mine.equity * cfg.maxGrossLeverage;
  if (gross > grossCap && gross > 0) {
    const factor = grossCap / gross;
    log.warn(
      `gross exposure ${usd(gross)} exceeds cap ${usd(grossCap)} — scaling all legs by ${factor.toFixed(3)}`,
    );
    for (const [symbol, n] of notionals) notionals.set(symbol, n * factor);
  }

  // 3. Convert notional to a tradable quantity.
  for (const [symbol, notional] of notionals) {
    const market = markets.get(symbol)!;
    const mark = target.marks.get(symbol) ?? mine.marks.get(symbol);
    if (!mark || !(mark > 0)) {
      log.warn(`no mark price for ${symbol} — skipping`);
      continue;
    }
    const qty = roundToIncrement(notional / mark, market.stepSize);
    if (Math.abs(qty) < market.minQty) {
      log.debug(`${symbol} target ${qty} below minQty ${market.minQty} — treating as flat`);
      continue;
    }
    desired.set(symbol, qty);
  }

  return desired;
}

/**
 * Diffs desired against current holdings and emits the orders that close the gap.
 * Full closes always execute; incremental adjustments must clear the dust and
 * churn thresholds so we are not paying taker fees to chase rounding noise.
 */
export function planOrders(
  desired: Map<string, number>,
  mine: Snapshot,
  target: Snapshot,
  markets: Map<string, Market>,
  cfg: Config,
): PlannedOrder[] {
  const orders: PlannedOrder[] = [];
  const symbols = new Set([...desired.keys(), ...mine.positions.keys()]);

  for (const symbol of symbols) {
    const market = markets.get(symbol);
    if (!market) continue;

    const current = mine.positions.get(symbol) ?? 0;
    const want = desired.get(symbol) ?? 0;

    // A position we hold but no longer want is always closed, even if the
    // symbol has since been denylisted or delisted from the copy set.
    const isClose = want === 0 && current !== 0;
    if (!isClose && !isCopyable(symbol, market, cfg)) continue;

    const delta = roundToIncrement(want - current, market.stepSize);
    if (delta === 0) continue;

    const mark = mine.marks.get(symbol) ?? target.marks.get(symbol);
    if (!mark || !(mark > 0)) {
      log.warn(`no mark price for ${symbol} — cannot size order`);
      continue;
    }

    const notionalUsd = Math.abs(delta) * mark;
    let reason = isClose ? "close" : current === 0 ? "open" : "adjust";

    if (!isClose) {
      if (notionalUsd < cfg.minOrderUsd) {
        log.debug(`${symbol} delta ${usd(notionalUsd)} below MIN_ORDER_USD — skipping`);
        continue;
      }
      if (Math.abs(delta) < market.minQty) {
        log.debug(`${symbol} delta ${delta} below minQty ${market.minQty} — skipping`);
        continue;
      }
      // Churn guard: only applies to resizing a position we already hold.
      if (reason === "adjust") {
        const churnFloor = mine.equity * (cfg.rebalanceThresholdPct / 100);
        if (notionalUsd < churnFloor) {
          log.debug(
            `${symbol} adjust ${usd(notionalUsd)} below churn floor ${usd(churnFloor)} — skipping`,
          );
          continue;
        }
      }
    }

    const sameSide = current !== 0 && want !== 0 && Math.sign(current) === Math.sign(want);
    const reduceOnly = want === 0 || (sameSide && Math.abs(want) < Math.abs(current));

    orders.push({
      symbol,
      marketId: market.marketId,
      delta,
      qty: Math.abs(delta),
      side: delta > 0 ? "BUY" : "SELL",
      limitPrice: 0, // filled in by the executor from live book depth
      reduceOnly,
      notionalUsd,
      reason,
    });
  }

  // Close and reduce first: frees margin before anything new is opened.
  const rank = (o: PlannedOrder) => (o.reason === "close" ? 0 : o.reduceOnly ? 1 : 2);
  orders.sort((a, b) => rank(a) - rank(b) || b.notionalUsd - a.notionalUsd);
  return orders;
}
