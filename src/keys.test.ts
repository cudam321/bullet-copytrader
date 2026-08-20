import { test } from "node:test";
import assert from "node:assert/strict";
import { base58Decode, parseDelegateSeed, loadDelegateKeypair } from "./keys.js";

const seedHex = "459df6455d32c5a1a87b0aa4f325a63a09d0ae9d503dd3e629e36245d635c570";
const seedBytes = Uint8Array.from(Buffer.from(seedHex, "hex"));
// Address this seed derives to, verified against the SDK.
const expectedAddress = "wQTP8pEZNAzxupApwaeSUHKTNCMMXD2g8v5wkHqmKFy";

function base58Encode(bytes: Uint8Array): string {
  const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  const digits: number[] = [];
  for (const byte of bytes) {
    let carry = byte;
    for (let i = 0; i < digits.length; i++) {
      carry += digits[i] << 8;
      digits[i] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  for (let i = 0; i < bytes.length && bytes[i] === 0; i++) digits.push(0);
  return digits.reverse().map((d) => ALPHABET[d]).join("");
}

test("base58 round-trips arbitrary bytes", () => {
  for (const sample of [seedBytes, new Uint8Array([0, 0, 1, 2, 3]), new Uint8Array(32)]) {
    assert.deepEqual(base58Decode(base58Encode(sample)), sample);
  }
});

test("base58 preserves leading zero bytes", () => {
  const withZeros = new Uint8Array([0, 0, 9, 9]);
  const encoded = base58Encode(withZeros);
  assert.ok(encoded.startsWith("11"), `expected leading 1s, got ${encoded}`);
  assert.deepEqual(base58Decode(encoded), withZeros);
});

test("32-byte hex, with and without 0x", () => {
  assert.deepEqual(parseDelegateSeed(seedHex), seedBytes);
  assert.deepEqual(parseDelegateSeed(`0x${seedHex}`), seedBytes);
  assert.deepEqual(parseDelegateSeed(`  ${seedHex}  `), seedBytes);
  assert.deepEqual(parseDelegateSeed(`"${seedHex}"`), seedBytes);
});

test("64-byte secret key keeps only the seed half", () => {
  // A 64-byte secret is seed ++ pubkey. Using all 64 bytes would derive a
  // different address and every signature would be rejected.
  const publicHalf = "00".repeat(32);
  assert.deepEqual(parseDelegateSeed(seedHex + publicHalf), seedBytes);
});

test("base58 secret keys are accepted in both lengths", () => {
  const full = new Uint8Array(64);
  full.set(seedBytes, 0);
  full.set(new Uint8Array(32).fill(7), 32);
  assert.deepEqual(parseDelegateSeed(base58Encode(full)), seedBytes, "64-byte base58");
  assert.deepEqual(parseDelegateSeed(base58Encode(seedBytes)), seedBytes, "32-byte base58");
});

test("solana-keygen JSON array is accepted", () => {
  const full = [...seedBytes, ...new Uint8Array(32).fill(3)];
  assert.deepEqual(parseDelegateSeed(JSON.stringify(full)), seedBytes);
  assert.deepEqual(parseDelegateSeed(JSON.stringify([...seedBytes])), seedBytes);
});

test("every accepted format derives the same address", () => {
  const full = new Uint8Array(64);
  full.set(seedBytes, 0);
  const forms = [
    seedHex,
    `0x${seedHex}`,
    base58Encode(seedBytes),
    base58Encode(full),
    JSON.stringify([...full]),
  ];
  for (const form of forms) {
    assert.equal(loadDelegateKeypair(form).address, expectedAddress, `form: ${form.slice(0, 12)}…`);
  }
});

test("malformed keys fail loudly rather than deriving a wrong address", () => {
  assert.throws(() => parseDelegateSeed(""), /empty/);
  assert.throws(() => parseDelegateSeed("0O0O0O"), /invalid base58|expected 32 or 64/);
  assert.throws(() => parseDelegateSeed("[1,2,3]"), /expected 32 or 64/);
  assert.throws(() => parseDelegateSeed("[1,2,notanumber]"), /could not be parsed|array of byte/);
  assert.throws(() => parseDelegateSeed("[1,2,999]"), /array of byte values/);
  assert.throws(() => parseDelegateSeed("abc123"), /expected 32 or 64/);
});
