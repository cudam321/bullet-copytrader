import { config } from "./config.js";
import { setLogLevel, usd } from "./logger.js";
import { BulletRest, parseMarkets } from "./rest.js";
import { desiredPositions, planOrders } from "./strategy.js";
import type { Snapshot } from "./types.js";

// Read-only preview: shows the target's book, yours, and exactly what the bot
// would trade right now. Submits nothing.
setLogLevel(config.logLevel);

const rest = new BulletRest(config.apiUrl);
const markets = parseMarkets(await rest.exchangeInfo());

const target = await rest.snapshot(config.targetAddress);
const mine = config.myAddress
  ? await rest.snapshot(config.myAddress)
  : ({
      address: "(unset)",
      equity: Number(process.env.SIMULATED_EQUITY ?? 100),
      positions: new Map(),
      marks: new Map(),
      notionals: new Map(),
    } satisfies Snapshot);

function show(label: string, snap: Snapshot) {
  const gross = [...snap.notionals.values()].reduce((a, n) => a + Math.abs(n), 0);
  const lev = snap.equity > 0 ? (gross / snap.equity).toFixed(2) : "n/a";
  console.log(`\n${label}  ${snap.address}`);
  console.log(`  equity ${usd(snap.equity)}   gross ${usd(gross)}   leverage ${lev}x`);
  if (!snap.positions.size) {
    console.log("  (flat)");
    return;
  }
  for (const [symbol, qty] of snap.positions) {
    const notional = snap.notionals.get(symbol) ?? 0;
    const share = snap.equity > 0 ? ((notional / snap.equity) * 100).toFixed(1) : "?";
    console.log(
      `  ${symbol.padEnd(12)} ${String(qty).padStart(12)} @ ${snap.marks.get(symbol)}` +
        `   ${usd(notional).padStart(12)}  (${share}% of equity)`,
    );
  }
}

show("TARGET", target);
show(config.myAddress ? "MINE" : `MINE (simulated ${usd(mine.equity)})`, mine);

const desired = desiredPositions(target, mine, markets, config);
console.log(`\nDESIRED at ${config.copyMultiplier}x multiplier`);
if (!desired.size) console.log("  (flat)");
for (const [symbol, qty] of desired) {
  const mark = target.marks.get(symbol) ?? mine.marks.get(symbol) ?? 0;
  console.log(`  ${symbol.padEnd(12)} ${String(qty).padStart(12)}   ${usd(Math.abs(qty * mark))}`);
}

const orders = planOrders(desired, mine, target, markets, config);
console.log(`\nORDERS THE BOT WOULD SEND (${orders.length})`);
if (!orders.length) console.log("  (none — already in sync)");
for (const o of orders) {
  console.log(
    `  ${o.reason.toUpperCase().padEnd(7)} ${o.side.padEnd(4)} ${String(o.qty).padStart(12)} ` +
      `${o.symbol.padEnd(12)} ${usd(o.notionalUsd).padStart(10)}${o.reduceOnly ? "  reduceOnly" : ""}`,
  );
}
console.log("");
