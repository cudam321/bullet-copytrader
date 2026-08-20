import { test } from "node:test";
import assert from "node:assert/strict";
import { msgTargetFill, msgTargetPosition, msgBotOrder, msgEquity, escapeHtml } from "./telegram.js";

// The fill payloads below are the documented examples from
// https://tradingapi.bullet.xyz/docs/ws/ — field names come straight from there.
const documentedTradeEvent = {
  e: "orderTradeUpdate",
  o: {
    s: "BTC-USD", i: 100001, X: "FILLED", x: "TRADE",
    S: "BUY", ap: "50000", l: "1.0", L: "50000.00",
    n: "0.025", N: "USDC", m: false, t: 200001,
    rp: "10.50", ft: "o", z: "1.0", Z: "50000.00", rs: "0",
  },
};

test("target fill renders symbol, side, size and price", () => {
  const o = documentedTradeEvent.o;
  const msg = msgTargetFill({
    symbol: o.s, side: o.S, qty: o.l, price: o.L,
    realizedPnl: o.rp, fee: o.n, feeAsset: o.N, fillType: o.ft,
  });
  assert.match(msg, /TARGET FILL/);
  assert.match(msg, /BTC-USD/);
  assert.match(msg, /BUY/);
  assert.match(msg, /1\.0/);
  assert.match(msg, /50000\.00/);
  assert.match(msg, /PnL \+\$10\.50/);
  assert.match(msg, /fee 0\.025 USDC/);
});

test("liquidation fills are flagged, ordinary book fills are not", () => {
  const base = { symbol: "HYPE-USD", side: "SELL", qty: "300", price: "72.4" };
  assert.match(msgTargetFill({ ...base, fillType: "l" }), /LIQUIDATION/);
  assert.match(msgTargetFill({ ...base, fillType: "a" }), /AUTO-DELEVERAGED/);
  assert.doesNotMatch(msgTargetFill({ ...base, fillType: "o" }), /LIQUIDATION/);
});

test("zero realised PnL is omitted rather than shown as $0.00", () => {
  const msg = msgTargetFill({
    symbol: "HYPE-USD", side: "SELL", qty: "130.42", price: "74.326", realizedPnl: "0",
  });
  assert.doesNotMatch(msg, /PnL/);
});

test("position transitions are named correctly", () => {
  assert.match(msgTargetPosition("HYPE-USD", 0, -300, 2.25), /OPENED/);
  assert.match(msgTargetPosition("HYPE-USD", -300, 0, 0), /CLOSED/);
  assert.match(msgTargetPosition("HYPE-USD", -300, -400, 3), /INCREASED/);
  assert.match(msgTargetPosition("HYPE-USD", -300, -100, 1), /REDUCED/);
  assert.match(msgTargetPosition("HYPE-USD", -300, 200, 1.5), /FLIPPED/);
});

test("position message shows direction, not a bare signed number", () => {
  const msg = msgTargetPosition("HYPE-USD", 0, -300, 2.25);
  assert.match(msg, /FLAT → <b>SHORT 300<\/b>/);
  assert.match(msg, /2\.25× of their equity/);
});

test("bot order distinguishes sent, dry-run and failed", () => {
  const base = {
    symbol: "HYPE-USD", side: "SELL", qty: 3.14, price: 72.692,
    notionalUsd: 228.84, reason: "open", reduceOnly: false,
  };
  assert.match(msgBotOrder({ ...base, status: "processed", submitted: true }), /BOT ORDER SENT/);
  assert.match(msgBotOrder({ ...base, status: "dry-run", submitted: false }), /dry-run/);

  const failed = msgBotOrder({ ...base, status: "", submitted: false, error: "insufficient margin" });
  assert.match(failed, /BOT ORDER FAILED/);
  assert.match(failed, /insufficient margin/);
});

test("equity summary reports sign and percentage", () => {
  const up = msgEquity(112.5, 100, new Map([["HYPE-USD", -3.1]]));
  assert.match(up, /\+\$12\.50/);
  assert.match(up, /12\.50%/);
  assert.match(up, /SHORT 3\.1/);

  const down = msgEquity(87.5, 100, new Map());
  assert.match(down, /−\$12\.50/);
  assert.match(down, /\(flat\)/);
});

test("html metacharacters in untrusted fields cannot break the markup", () => {
  // Symbols come from the exchange, but error strings are arbitrary text and
  // Telegram rejects the whole message on malformed HTML.
  const msg = msgBotOrder({
    symbol: "HYPE-USD", side: "SELL", qty: 1, price: 1, notionalUsd: 1,
    reason: "open", reduceOnly: false, status: "", submitted: false,
    error: "<script>alert('x')</script> & more",
  });
  assert.doesNotMatch(msg, /<script>/);
  assert.match(msg, /&lt;script&gt;/);
  assert.equal(escapeHtml("a<b>&c"), "a&lt;b&gt;&amp;c");
});
