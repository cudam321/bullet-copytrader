import { test } from "node:test";
import assert from "node:assert/strict";
import { config } from "./config.js";
import { desiredPositions, planOrders, roundToIncrement, roundPrice } from "./strategy.js";
import type { Market, Snapshot } from "./types.js";

const markets = new Map<string, Market>([
  ["HYPE-USD", { symbol: "HYPE-USD", marketId: 4, status: "TRADING", tickSize: 0.001, stepSize: 0.01, minQty: 0.01, takeBound: 0.4 }],
  ["BTC-USD", { symbol: "BTC-USD", marketId: 1, status: "TRADING", tickSize: 1, stepSize: 0.0001, minQty: 0.0001, takeBound: 0.4 }],
  ["XRP-USD", { symbol: "XRP-USD", marketId: 6, status: "TRADING", tickSize: 0.0001, stepSize: 1, minQty: 1, takeBound: 0.4 }],
]);

const cfg = { ...config, allowlist: [], denylist: [], minOrderUsd: 5, rebalanceThresholdPct: 1.5 };

function snap(equity: number, positions: [string, number, number][]): Snapshot {
  const p = new Map<string, number>();
  const m = new Map<string, number>();
  const n = new Map<string, number>();
  for (const [symbol, qty, mark] of positions) {
    m.set(symbol, mark);
    if (qty !== 0) {
      p.set(symbol, qty);
      n.set(symbol, qty * mark);
    }
  }
  return { address: "x", equity, positions: p, marks: m, notionals: n };
}

test("roundToIncrement truncates magnitude toward zero", () => {
  assert.equal(roundToIncrement(3.1049, 0.01), 3.1);
  assert.equal(roundToIncrement(-3.1049, 0.01), -3.1);
  assert.equal(roundToIncrement(0.00019, 0.0001), 0.0001);
  assert.equal(roundToIncrement(7.9, 1), 7);
  assert.equal(roundToIncrement(-7.9, 1), -7);
  assert.equal(roundToIncrement(0.004, 0.01), 0);
});

test("roundPrice crosses the spread in the aggressive direction", () => {
  assert.equal(roundPrice(72.3671, 0.001, "BUY"), 72.368);
  assert.equal(roundPrice(72.3671, 0.001, "SELL"), 72.367);
  assert.equal(roundPrice(71896.4, 1, "BUY"), 71897);
  assert.equal(roundPrice(71896.4, 1, "SELL"), 71896);
});

test("mirrors leverage, not absolute size", () => {
  // Target: $10k equity, 2.25x short HYPE. Mine: $100 flat.
  const target = snap(10_000, [["HYPE-USD", -310, 72.5]]);
  const mine = snap(100, [["HYPE-USD", 0, 72.5]]);
  const desired = desiredPositions(target, mine, markets, cfg);
  const qty = desired.get("HYPE-USD")!;
  const notional = Math.abs(qty * 72.5);
  assert.ok(qty < 0, "should be short");
  // 310 * 72.5 / 10000 = 2.2475x -> $224.75 on $100
  assert.ok(Math.abs(notional - 224.75) < 1, `expected ~$224.75, got ${notional}`);
});

test("copyMultiplier scales exposure", () => {
  const target = snap(10_000, [["HYPE-USD", -100, 72.5]]);
  const mine = snap(100, [["HYPE-USD", 0, 72.5]]);
  const base = desiredPositions(target, mine, markets, cfg).get("HYPE-USD")!;
  const half = desiredPositions(target, mine, markets, { ...cfg, copyMultiplier: 0.5 }).get("HYPE-USD")!;
  assert.ok(Math.abs(half / base - 0.5) < 0.02, `expected half exposure, got ${half}/${base}`);
});

test("gross leverage cap scales every leg proportionally", () => {
  // Target runs 8x total across two markets; our cap is 3x.
  const target = snap(10_000, [
    ["HYPE-USD", 800, 72.5],   // ~5.8x
    ["BTC-USD", 0.3, 72_000],  // ~2.16x
  ]);
  const mine = snap(100, [["HYPE-USD", 0, 72.5], ["BTC-USD", 0, 72_000]]);
  const desired = desiredPositions(target, mine, markets, { ...cfg, maxGrossLeverage: 3, maxSymbolLeverage: 10 });
  const gross =
    Math.abs(desired.get("HYPE-USD")! * 72.5) + Math.abs(desired.get("BTC-USD")! * 72_000);
  assert.ok(gross <= 300 + 1, `gross ${gross} should be capped at ~$300`);
  assert.ok(gross > 290, `gross ${gross} should be near the cap, not far under`);
});

test("per-symbol cap limits a single concentrated market", () => {
  const target = snap(10_000, [["HYPE-USD", 1000, 72.5]]); // 7.25x
  const mine = snap(100, [["HYPE-USD", 0, 72.5]]);
  const desired = desiredPositions(target, mine, markets, { ...cfg, maxSymbolLeverage: 2, maxGrossLeverage: 10 });
  const notional = Math.abs(desired.get("HYPE-USD")! * 72.5);
  assert.ok(notional <= 200 + 1, `expected <= $200, got ${notional}`);
});

test("target going flat produces a reduce-only close", () => {
  const target = snap(10_000, [["HYPE-USD", 0, 72.5]]);
  const mine = snap(100, [["HYPE-USD", -3.1, 72.5]]);
  const orders = planOrders(new Map(), mine, target, markets, cfg);
  assert.equal(orders.length, 1);
  assert.equal(orders[0].reason, "close");
  assert.equal(orders[0].side, "BUY");
  assert.equal(orders[0].qty, 3.1);
  assert.equal(orders[0].reduceOnly, true);
});

test("flipping long to short is not reduce-only", () => {
  const target = snap(10_000, [["HYPE-USD", -200, 72.5]]);
  const mine = snap(100, [["HYPE-USD", 2, 72.5]]);
  const desired = desiredPositions(target, mine, markets, cfg);
  const orders = planOrders(desired, mine, target, markets, cfg);
  assert.equal(orders.length, 1);
  assert.equal(orders[0].side, "SELL");
  assert.equal(orders[0].reduceOnly, false, "a flip must not be reduce-only or it gets rejected");
  assert.ok(orders[0].qty > 2, "must sell through zero into a short");
});

test("shrinking a position is reduce-only", () => {
  const target = snap(10_000, [["HYPE-USD", 100, 72.5]]);
  const mine = snap(100, [["HYPE-USD", 3, 72.5]]);
  const desired = desiredPositions(target, mine, markets, cfg);
  const orders = planOrders(desired, mine, target, markets, cfg);
  assert.equal(orders.length, 1);
  assert.equal(orders[0].side, "SELL");
  assert.equal(orders[0].reduceOnly, true);
});

test("dust deltas are skipped but full closes are not", () => {
  const target = snap(10_000, [["HYPE-USD", 100, 72.5]]);
  // Want ~1.0 HYPE, have 0.99 -> $0.72 delta, well under MIN_ORDER_USD.
  const mine = snap(100, [["HYPE-USD", 0.99, 72.5]]);
  assert.equal(planOrders(desiredPositions(target, mine, markets, cfg), mine, target, markets, cfg).length, 0);

  // A tiny position we no longer want still gets closed.
  const flatTarget = snap(10_000, [["HYPE-USD", 0, 72.5]]);
  const tiny = snap(100, [["HYPE-USD", 0.02, 72.5]]);
  const closes = planOrders(new Map(), tiny, flatTarget, markets, cfg);
  assert.equal(closes.length, 1);
  assert.equal(closes[0].reason, "close");
});

test("denylist blocks new exposure but still closes what we hold", () => {
  const target = snap(10_000, [["HYPE-USD", -300, 72.5]]);
  const flat = snap(100, [["HYPE-USD", 0, 72.5]]);
  const denied = { ...cfg, denylist: ["HYPE-USD"] };
  assert.equal(desiredPositions(target, flat, markets, denied).size, 0);

  const held = snap(100, [["HYPE-USD", -3.1, 72.5]]);
  const orders = planOrders(new Map(), held, target, markets, denied);
  assert.equal(orders.length, 1, "an existing denylisted position must still be closable");
  assert.equal(orders[0].reason, "close");
});

test("closes and reduces are ordered before opens so margin is freed first", () => {
  const target = snap(10_000, [["HYPE-USD", 0, 72.5], ["BTC-USD", 0.3, 72_000]]);
  const mine = snap(100, [["HYPE-USD", -3, 72.5], ["BTC-USD", 0, 72_000]]);
  const desired = desiredPositions(target, mine, markets, cfg);
  const orders = planOrders(desired, mine, target, markets, cfg);
  assert.equal(orders.length, 2);
  assert.equal(orders[0].reason, "close");
  assert.equal(orders[1].reason, "open");
});

test("integer-lot markets round correctly", () => {
  const target = snap(10_000, [["XRP-USD", 50_000, 2.1]]);
  const mine = snap(100, [["XRP-USD", 0, 2.1]]);
  const qty = desiredPositions(target, mine, markets, cfg).get("XRP-USD")!;
  assert.ok(Number.isInteger(qty), `XRP step is 1, got ${qty}`);
});

test("a pre-existing target trade is skipped entirely", () => {
  const target = snap(10_000, [["HYPE-USD", -300, 72.5]]);
  const mine = snap(100, [["HYPE-USD", 0, 72.5]]);
  const desired = desiredPositions(target, mine, markets, cfg, new Set(["HYPE-USD"]));
  assert.equal(desired.size, 0, "must not buy into a trade that was already open");
  assert.equal(planOrders(desired, mine, target, markets, cfg).length, 0);
});

test("skipping one market does not block copying another", () => {
  const target = snap(10_000, [
    ["HYPE-USD", -300, 72.5],   // held before we started
    ["BTC-USD", 0.3, 72_000],   // opened after
  ]);
  const mine = snap(100, [["HYPE-USD", 0, 72.5], ["BTC-USD", 0, 72_000]]);
  const desired = desiredPositions(target, mine, markets, cfg, new Set(["HYPE-USD"]));
  assert.equal(desired.has("HYPE-USD"), false);
  assert.ok(desired.has("BTC-USD"), "a newly opened market must still be copied");
});

test("skipped market is sized off our full equity once un-skipped", () => {
  // Un-skipping must give the same exposure as any other fresh entry — the
  // skipped period must not leave the sizing scaled down.
  const target = snap(10_000, [["HYPE-USD", -300, 72.5]]);
  const mine = snap(100, [["HYPE-USD", 0, 72.5]]);
  const fresh = desiredPositions(target, mine, markets, cfg, new Set());
  assert.ok(Math.abs(Math.abs(fresh.get("HYPE-USD")! * 72.5) - 217.5) < 1);
});

test("gross cap ignores skipped markets when scaling the rest", () => {
  // The skipped leg must not consume cap budget that belongs to live trades.
  const target = snap(10_000, [
    ["HYPE-USD", 800, 72.5],
    ["BTC-USD", 0.3, 72_000],
  ]);
  const mine = snap(100, [["HYPE-USD", 0, 72.5], ["BTC-USD", 0, 72_000]]);
  const desired = desiredPositions(target, mine, markets, { ...cfg, maxGrossLeverage: 3, maxSymbolLeverage: 10 }, new Set(["HYPE-USD"]));
  const btc = Math.abs(desired.get("BTC-USD")! * 72_000);
  // BTC alone is 2.16x of their equity -> $216 on $100, under the $300 cap,
  // so it must NOT be scaled down by the skipped HYPE leg.
  assert.ok(btc > 210, `BTC should keep full size, got ${btc}`);
});

test("zero or negative equity holds flat instead of throwing", () => {
  const target = snap(0, [["HYPE-USD", -300, 72.5]]);
  const mine = snap(100, []);
  assert.equal(desiredPositions(target, mine, markets, cfg).size, 0);

  const liveTarget = snap(10_000, [["HYPE-USD", -300, 72.5]]);
  const broke = snap(0, []);
  assert.equal(desiredPositions(liveTarget, broke, markets, cfg).size, 0);
});
