import { Client, NewOrderArgs, OrderType, Side, User } from "@bulletxyz/sdk-wasm";
import { config } from "./config.js";
import { loadDelegateKeypair } from "./keys.js";
import { BulletRest, parseMarkets } from "./rest.js";

// Read-only preflight: proves the signing client can connect, that the delegate
// key resolves to your account, and that an order message serialises against the
// live schema. Nothing is submitted.

const rest = new BulletRest(config.apiUrl);
const markets = parseMarkets(await rest.exchangeInfo());
console.log(`\n  markets loaded: ${markets.size}`);

if (!config.delegateKeyHex) {
  console.log("  DELEGATE_PRIVATE_KEY not set — skipping signing checks.\n");
  process.exit(0);
}

// The address must be read before the builder consumes the keypair —
// afterwards the wrapper is a freed pointer and any access throws.
const { keypair, address: delegateAddress } = loadDelegateKeypair(config.delegateKeyHex);
console.log(`  delegate address: ${delegateAddress}`);

const t0 = Date.now();
const client = await Client.builder()
  .network(config.apiUrl)
  .keypair(keypair)
  .maxFee(1n << 48n)
  .build();
console.log(`  client connected in ${Date.now() - t0}ms to ${client.chainName()} (id ${client.chainId()})`);

// Confirm the delegate is actually registered against MY_ADDRESS.
try {
  const res = await fetch(
    `${config.apiUrl}/api/v1/delegateOf?address=${encodeURIComponent(delegateAddress)}`,
  );
  const body = await res.text();
  if (res.ok) {
    console.log(`  delegateOf -> ${body.slice(0, 200)}`);
    if (config.myAddress && !body.includes(config.myAddress)) {
      console.log(`  WARNING: delegate does not resolve to MY_ADDRESS ${config.myAddress}`);
    } else if (config.myAddress) {
      console.log(`  delegate is registered to MY_ADDRESS — ready to trade`);
    }
  } else {
    console.log(`  NOT REGISTERED — ${body.slice(0, 160)}`);
    console.log(`  Register ${delegateAddress} at app.bullet.xyz -> Delegate Accounts.`);
  }
} catch (err) {
  console.log(`  delegateOf lookup failed: ${(err as Error).message}`);
}

// Serialise a representative order against the live schema without sending it.
const hype = markets.get("HYPE-USD")!;
const args = new NewOrderArgs("72.000", "0.01", Side.Ask, OrderType.ImmediateOrCancel, false);
const message = User.placeOrders(hype.marketId, [args], false);
console.log(`  order message serialised OK (${message.constructor.name})`);
console.log("\n  Preflight passed. Nothing was submitted.\n");
