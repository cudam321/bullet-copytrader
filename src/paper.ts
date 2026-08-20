import type { PlannedOrder, Snapshot } from "./types.js";
import { logger, usd } from "./logger.js";

const log = logger("paper");

interface PaperPosition {
  qty: number;
  entryPrice: number;
}

/**
 * A simulated account for validating the strategy before real money is at risk.
 *
 * Fills are assumed at the order's limit price plus taker fees — optimistic on
 * slippage, so treat paper PnL as an upper bound rather than a forecast.
 */
export class PaperBook {
  private positions = new Map<string, PaperPosition>();
  private realized = 0;
  private fees = 0;

  constructor(
    private readonly startEquity: number,
    private readonly takerFeeBps: number = 4,
  ) {}

  /** Builds the Snapshot the strategy consumes, marked against live prices. */
  snapshot(marks: Map<string, number>): Snapshot {
    const positions = new Map<string, number>();
    const notionals = new Map<string, number>();
    let unrealized = 0;

    for (const [symbol, p] of this.positions) {
      if (p.qty === 0) continue;
      const mark = marks.get(symbol) ?? p.entryPrice;
      positions.set(symbol, p.qty);
      notionals.set(symbol, p.qty * mark);
      unrealized += (mark - p.entryPrice) * p.qty;
    }

    return {
      address: "(paper)",
      equity: this.startEquity + this.realized - this.fees + unrealized,
      positions,
      marks: new Map(marks),
      notionals,
    };
  }

  /** Applies a planned order as if it filled completely at its limit price. */
  fill(order: PlannedOrder): void {
    const price = order.limitPrice;
    if (!(price > 0)) {
      log.warn(`${order.symbol}: paper fill skipped, no price`);
      return;
    }
    this.fees += Math.abs(order.delta) * price * (this.takerFeeBps / 10_000);

    const existing = this.positions.get(order.symbol) ?? { qty: 0, entryPrice: price };
    const nextQty = Number((existing.qty + order.delta).toFixed(8));

    if (existing.qty !== 0 && Math.sign(order.delta) !== Math.sign(existing.qty)) {
      // Closing or flipping: realise PnL on the portion that was closed.
      const closedQty = Math.min(Math.abs(order.delta), Math.abs(existing.qty));
      this.realized += (price - existing.entryPrice) * closedQty * Math.sign(existing.qty);
    }

    if (nextQty === 0) {
      this.positions.delete(order.symbol);
      return;
    }
    const isIncrease = existing.qty !== 0 && Math.sign(nextQty) === Math.sign(existing.qty) &&
      Math.abs(nextQty) > Math.abs(existing.qty);
    const entryPrice = isIncrease
      ? (existing.entryPrice * Math.abs(existing.qty) + price * Math.abs(order.delta)) /
        Math.abs(nextQty)
      : Math.sign(nextQty) !== Math.sign(existing.qty) || existing.qty === 0
        ? price
        : existing.entryPrice;

    this.positions.set(order.symbol, { qty: nextQty, entryPrice });
  }

  summary(marks: Map<string, number>): string {
    const snap = this.snapshot(marks);
    const pnl = snap.equity - this.startEquity;
    const sign = pnl >= 0 ? "+" : "-";
    return (
      `paper equity ${usd(snap.equity)} (${sign}${usd(Math.abs(pnl))}, ` +
      `${((pnl / this.startEquity) * 100).toFixed(2)}%) | fees ${usd(this.fees)}`
    );
  }
}
