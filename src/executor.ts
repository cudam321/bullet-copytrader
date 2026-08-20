import {
  Client,
  Keypair,
  NewOrderArgs,
  OrderType,
  Side,
  User,
} from "@bulletxyz/sdk-wasm";
import type { Config } from "./config.js";
import type { BulletRest } from "./rest.js";
import type { Market, PlannedOrder } from "./types.js";
import { logger, usd } from "./logger.js";
import { roundPrice } from "./strategy.js";

const log = logger("exec");

/** Recommended by the docs; gas is covered by the paymaster, this is just a ceiling. */
const MAX_FEE = 1n << 48n;

function decimalsOf(increment: number): number {
  const s = increment.toString();
  if (s.includes("e-")) return Number(s.split("e-")[1]);
  const dot = s.indexOf(".");
  return dot === -1 ? 0 : s.length - dot - 1;
}

export interface ExecutionResult {
  order: PlannedOrder;
  submitted: boolean;
  status?: string;
  error?: string;
}

/**
 * Turns planned deltas into marketable IOC orders and submits them.
 *
 * IOC rather than a resting limit: an unfilled remainder simply disappears and
 * the next reconcile re-derives the gap from live state, so a partial fill or a
 * rejection can never leave the mirror holding a stale working order.
 */
export class Executor {
  private client: Client | null = null;

  constructor(
    private readonly cfg: Config,
    private readonly rest: BulletRest,
    private readonly markets: Map<string, Market>,
  ) {}

  /** Connects the signing client. Not called in dry-run mode. */
  async connect(): Promise<string> {
    if (this.client) return this.client.address();
    if (!this.cfg.delegateKeyHex) {
      throw new Error("DELEGATE_PRIVATE_KEY is required to submit orders");
    }
    const keypair = Keypair.fromHex(this.cfg.delegateKeyHex.replace(/^0x/, ""));
    // Read the address before handing the keypair to the builder — the builder
    // moves the underlying Rust value, and touching the wrapper afterwards
    // throws "null pointer passed to rust".
    const address = keypair.address();
    this.client = await Client.builder()
      .network(this.cfg.apiUrl)
      .keypair(keypair)
      .maxFee(MAX_FEE)
      .build();
    log.info(`signing as delegate ${address}`);
    return address;
  }

  /**
   * Prices the order aggressively enough to cross, then clamps it inside the
   * exchange's take bound so the engine cannot reject it on price protection.
   */
  private async priceOrder(order: PlannedOrder, mark: number): Promise<number | null> {
    const market = this.markets.get(order.symbol)!;
    const book = await this.rest.depth(order.symbol, 5);
    const bestAsk = Number(book.asks?.[0]?.[0]);
    const bestBid = Number(book.bids?.[0]?.[0]);

    const reference =
      order.side === "BUY"
        ? Number.isFinite(bestAsk) && bestAsk > 0
          ? bestAsk
          : mark
        : Number.isFinite(bestBid) && bestBid > 0
          ? bestBid
          : mark;

    const slip = this.cfg.slippageBps / 10_000;
    let price = order.side === "BUY" ? reference * (1 + slip) : reference * (1 - slip);

    // Stay strictly inside the take bound — the boundary itself is rejected.
    const bound = market.takeBound * 0.9;
    const ceiling = mark * (1 + bound);
    const floor = mark * (1 - bound);
    price = Math.min(Math.max(price, floor), ceiling);

    const snapped = roundPrice(price, market.tickSize, order.side);
    if (!(snapped > 0)) {
      log.warn(`${order.symbol}: could not derive a valid price (mark ${mark})`);
      return null;
    }
    return snapped;
  }

  async execute(orders: PlannedOrder[], marks: Map<string, number>): Promise<ExecutionResult[]> {
    const results: ExecutionResult[] = [];

    for (const order of orders) {
      const market = this.markets.get(order.symbol)!;
      const mark = marks.get(order.symbol);
      if (!mark || !(mark > 0)) {
        results.push({ order, submitted: false, error: "no mark price" });
        continue;
      }

      const price = await this.priceOrder(order, mark);
      if (price === null) {
        results.push({ order, submitted: false, error: "no valid price" });
        continue;
      }
      order.limitPrice = price;

      const priceStr = price.toFixed(decimalsOf(market.tickSize));
      const sizeStr = order.qty.toFixed(decimalsOf(market.stepSize));
      const label =
        `${order.reason.toUpperCase()} ${order.side} ${sizeStr} ${order.symbol} ` +
        `@ ${priceStr} (${usd(order.notionalUsd)}${order.reduceOnly ? ", reduceOnly" : ""})`;

      if (this.cfg.dryRun) {
        log.info(`DRY-RUN would send: ${label}`);
        results.push({ order, submitted: false, status: "dry-run" });
        continue;
      }

      try {
        const client = this.client ?? (await this.connect(), this.client!);
        const args = new NewOrderArgs(
          priceStr,
          sizeStr,
          order.side === "BUY" ? Side.Bid : Side.Ask,
          OrderType.ImmediateOrCancel,
          order.reduceOnly,
        );
        const callMessage = User.placeOrders(market.marketId, [args], false);
        const response = await client.sendCallMessage(callMessage);
        const status = response.status;
        const receipt = response.receipt?.result;
        log.info(`sent: ${label} -> ${status}${receipt ? ` / ${receipt}` : ""}`);
        results.push({ order, submitted: true, status });
      } catch (err) {
        const message = (err as Error)?.message ?? String(err);
        log.error(`failed: ${label} -> ${message}`);
        results.push({ order, submitted: false, error: message });
      }
    }

    return results;
  }

  /** Emergency flatten: closes every open position with reduce-only IOC orders. */
  async flatten(positions: Map<string, number>, marks: Map<string, number>): Promise<void> {
    const orders: PlannedOrder[] = [];
    for (const [symbol, qty] of positions) {
      const market = this.markets.get(symbol);
      if (!market || qty === 0) continue;
      const mark = marks.get(symbol) ?? 0;
      orders.push({
        symbol,
        marketId: market.marketId,
        delta: -qty,
        qty: Math.abs(qty),
        side: qty > 0 ? "SELL" : "BUY",
        limitPrice: 0,
        reduceOnly: true,
        notionalUsd: Math.abs(qty) * mark,
        reason: "close",
      });
    }
    if (!orders.length) {
      log.info("flatten: no open positions");
      return;
    }
    log.warn(`flatten: closing ${orders.length} position(s)`);
    await this.execute(orders, marks);
  }
}
