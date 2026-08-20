import { Keypair } from "@bulletxyz/sdk-wasm";

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** Decodes a base58 string (Bitcoin/Solana alphabet) to bytes. */
export function base58Decode(input: string): Uint8Array {
  const index = new Map([...BASE58_ALPHABET].map((c, i) => [c, i]));
  const bytes: number[] = [];

  for (const char of input) {
    let carry = index.get(char);
    if (carry === undefined) throw new Error(`invalid base58 character "${char}"`);
    for (let i = 0; i < bytes.length; i++) {
      carry += bytes[i] * 58;
      bytes[i] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  // Each leading '1' encodes a leading zero byte.
  for (let i = 0; i < input.length && input[i] === "1"; i++) bytes.push(0);
  return new Uint8Array(bytes.reverse());
}

/**
 * Extracts the 32-byte ed25519 seed from any of the formats a Bullet delegate
 * key realistically arrives in.
 *
 * The webapp's Generate button and `solana-keygen` both produce a 64-byte
 * secret key (seed followed by public key); the docs' Rust and Python snippets
 * produce 32-byte hex. Accepting only one of those silently breaks for anyone
 * who used the other, so all of them are handled here.
 */
export function parseDelegateSeed(raw: string): Uint8Array {
  const value = raw.trim().replace(/^["']|["']$/g, "");
  if (!value) throw new Error("delegate key is empty");

  // solana-keygen JSON file contents: [12, 34, ...] with 64 entries.
  if (value.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      throw new Error("delegate key looks like a JSON array but could not be parsed");
    }
    if (!Array.isArray(parsed) || !parsed.every((n) => Number.isInteger(n) && n >= 0 && n < 256)) {
      throw new Error("delegate key JSON must be an array of byte values");
    }
    return takeSeed(new Uint8Array(parsed as number[]), "JSON array");
  }

  const hex = value.replace(/^0x/, "");
  if (/^[0-9a-fA-F]+$/.test(hex) && (hex.length === 64 || hex.length === 128)) {
    const bytes = new Uint8Array(hex.length / 2);
    for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    return takeSeed(bytes, "hex");
  }

  let decoded: Uint8Array;
  try {
    decoded = base58Decode(value);
  } catch (err) {
    throw new Error(
      `delegate key is not valid hex, base58, or a JSON byte array (${(err as Error).message})`,
    );
  }
  return takeSeed(decoded, "base58");
}

function takeSeed(bytes: Uint8Array, format: string): Uint8Array {
  // A 64-byte secret key is the seed followed by the public key; the SDK wants
  // only the seed, and passing all 64 bytes yields a different, wrong address.
  if (bytes.length === 64) return bytes.slice(0, 32);
  if (bytes.length === 32) return bytes;
  throw new Error(
    `delegate key decoded from ${format} is ${bytes.length} bytes; expected 32 or 64`,
  );
}

/** Builds the signing keypair and returns it alongside its public address. */
export function loadDelegateKeypair(raw: string): { keypair: Keypair; address: string } {
  const keypair = Keypair.fromBytes(parseDelegateSeed(raw));
  // Read the address before anything consumes the keypair — the WASM builder
  // moves the underlying value and later access throws.
  return { keypair, address: keypair.address() };
}
