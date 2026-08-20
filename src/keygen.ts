import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { Keypair } from "@bulletxyz/sdk-wasm";

// Generates the ed25519 delegate keypair you register at
// app.bullet.xyz -> ⋯ -> Delegate Accounts.
//
// The seed is generated here rather than by Keypair.generate() so we hold the
// secret half — the SDK only exposes the public key of a generated keypair.
//
// By default the private key is written straight into .env and never printed,
// so it cannot end up in a terminal scrollback or a pasted transcript.
// Pass --print if you would rather copy it yourself.

const seed = randomBytes(32);
const keypair = Keypair.fromBytes(new Uint8Array(seed));
const privateKey = seed.toString("hex");
const shouldPrint = process.argv.includes("--print");

console.log("");
console.log("  Delegate address — register this in the Bullet webapp:");
console.log("");
console.log(`      ${keypair.address()}`);
console.log("");

if (shouldPrint) {
  console.log("  Private key — keep this secret:");
  console.log(`      ${privateKey}`);
  console.log("");
} else {
  const envPath = resolve(process.cwd(), ".env");
  let contents = existsSync(envPath) ? readFileSync(envPath, "utf8") : "";

  const existing = /^DELEGATE_PRIVATE_KEY=(.*)$/m.exec(contents);
  if (existing && existing[1].trim()) {
    console.error(
      "  .env already has a DELEGATE_PRIVATE_KEY set. Refusing to overwrite it —\n" +
        "  clear that line first, or re-run with --print to handle the key yourself.\n",
    );
    process.exit(1);
  }

  if (existing) {
    contents = contents.replace(/^DELEGATE_PRIVATE_KEY=.*$/m, `DELEGATE_PRIVATE_KEY=${privateKey}`);
  } else {
    contents += `${contents.endsWith("\n") || !contents ? "" : "\n"}DELEGATE_PRIVATE_KEY=${privateKey}\n`;
  }
  writeFileSync(envPath, contents, { mode: 0o600 });
  console.log("  Private key written to .env (not printed, not committed).");
  console.log("");
}

console.log("  Next:");
console.log("    1. Register the address above at app.bullet.xyz -> ⋯ -> Delegate Accounts");
console.log("    2. Put your MAIN Bullet address in .env as MY_ADDRESS");
console.log("    3. Run: npm run preflight");
console.log("");
console.log("  A delegate can place and cancel orders. It cannot deposit or");
console.log("  withdraw, and you can revoke it from the webapp at any time.");
console.log("");
