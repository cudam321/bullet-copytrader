import { randomBytes } from "node:crypto";
import { Keypair } from "@bulletxyz/sdk-wasm";

// Generates the ed25519 delegate keypair you register at
// app.bullet.xyz -> ⋯ -> Delegate Accounts.
//
// The seed is generated here rather than by Keypair.generate() so we hold the
// secret half — the SDK only exposes the public key of a generated keypair.
const seed = randomBytes(32);
const keypair = Keypair.fromBytes(new Uint8Array(seed));

console.log("");
console.log("  Delegate address — register this in the Bullet webapp:");
console.log(`    ${keypair.address()}`);
console.log("");
console.log("  Private key — put in .env as DELEGATE_PRIVATE_KEY, never share:");
console.log(`    ${seed.toString("hex")}`);
console.log("");
console.log("  A delegate can place and cancel orders. It cannot deposit or");
console.log("  withdraw, and you can revoke it from the webapp at any time.");
console.log("");
