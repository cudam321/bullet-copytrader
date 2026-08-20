import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";

/** Minimal .env loader — avoids pulling in dotenv. */
function loadEnvFile(path: string) {
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    const quoted =
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"));
    if (quoted) {
      value = value.slice(1, -1);
    } else {
      // Strip trailing inline comments. Requires whitespace before the `#` so
      // values that legitimately contain one are left alone.
      value = value.replace(/\s+#.*$/, "").trim();
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

loadEnvFile(resolve(process.cwd(), ".env"));

function str(key: string, fallback?: string): string {
  const v = process.env[key] ?? fallback;
  if (v === undefined) throw new Error(`Missing required env var ${key}`);
  return v;
}

function num(key: string, fallback: number): number {
  const raw = process.env[key];
  if (raw === undefined || raw === "") return fallback;
  const v = Number(raw);
  if (!Number.isFinite(v)) throw new Error(`${key} must be a number, got "${raw}"`);
  return v;
}

function bool(key: string, fallback: boolean): boolean {
  const raw = process.env[key];
  if (raw === undefined || raw === "") return fallback;
  return ["1", "true", "yes", "on"].includes(raw.toLowerCase());
}

function list(key: string): string[] {
  const raw = process.env[key];
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
}

export const config = {
  apiUrl: str("BULLET_API_URL", "https://tradingapi.bullet.xyz"),
  wsUrl: str("BULLET_WS_URL", "wss://tradingapi.bullet.xyz/ws"),

  /** The account being copied. */
  targetAddress: str("TARGET_ADDRESS", "55Yb1htWrjT4Rxwax4m3HvH17DQJcB6BBDLhyJHF6EnL"),
  /** Your main Bullet account address — where balances and positions live. */
  myAddress: str("MY_ADDRESS", ""),
  /** Hex ed25519 private key of a delegate registered to MY_ADDRESS. */
  delegateKeyHex: process.env.DELEGATE_PRIVATE_KEY ?? "",

  /** When true, nothing is submitted — planned orders are logged only. */
  dryRun: bool("DRY_RUN", true),
  /**
   * Runs the full loop against a simulated account of this size instead of a
   * real one. Dry-run only, and MY_ADDRESS is not required. 0 disables it.
   */
  paperEquity: num("PAPER_EQUITY", 0),

  /**
   * Scales the copied exposure. 1.0 mirrors the target's leverage exactly:
   * if they run 2x of their equity, you run 2x of yours.
   */
  copyMultiplier: num("COPY_MULTIPLIER", 1.0),
  /** Hard cap on sum of |notional| as a multiple of your equity. */
  maxGrossLeverage: num("MAX_GROSS_LEVERAGE", 3),
  /** Hard cap on a single market's |notional| as a multiple of your equity. */
  maxSymbolLeverage: num("MAX_SYMBOL_LEVERAGE", 2.5),

  /** Deltas below this are ignored as dust — except full closes, which always run. */
  minOrderUsd: num("MIN_ORDER_USD", 5),
  /** How far through the book the marketable IOC is priced. */
  slippageBps: num("SLIPPAGE_BPS", 25),
  /** Ignore target position changes smaller than this fraction of your equity. */
  rebalanceThresholdPct: num("REBALANCE_THRESHOLD_PCT", 1.5),

  /** Only copy these symbols. Empty means all. */
  allowlist: list("SYMBOL_ALLOWLIST"),
  /** Never copy these symbols. Applied after the allowlist. */
  denylist: list("SYMBOL_DENYLIST"),

  pollIntervalMs: num("POLL_INTERVAL_MS", 3000),
  /** After a WebSocket signal, wait this long to let the target's fills settle. */
  wsDebounceMs: num("WS_DEBOUNCE_MS", 400),

  /** Flatten and halt if equity falls this far below the high-water mark. */
  maxDrawdownPct: num("MAX_DRAWDOWN_PCT", 30),
  /** Halt if equity falls below this absolute floor, in USD. */
  minEquityUsd: num("MIN_EQUITY_USD", 25),

  /** Telegram notifications. Disabled unless both token and chat id are set. */
  telegramBotToken: process.env.TELEGRAM_BOT_TOKEN ?? "",
  telegramChatId: process.env.TELEGRAM_CHAT_ID ?? "",
  /** Label prefixed to every message — useful when running more than one bot. */
  telegramPrefix: str("TELEGRAM_PREFIX", "bullet-copytrader"),
  /** Notify on every fill the target takes. */
  notifyTargetFills: bool("NOTIFY_TARGET_FILLS", true),
  /** Notify when the target's net position in a market changes. */
  notifyTargetPositions: bool("NOTIFY_TARGET_POSITIONS", true),
  /** Notify on every order this bot sends, including dry-run ones. */
  notifyBotOrders: bool("NOTIFY_BOT_ORDERS", true),
  /** Periodic equity summary, in minutes. 0 disables. */
  notifyHeartbeatMinutes: num("NOTIFY_HEARTBEAT_MINUTES", 360),

  stateFile: str("STATE_FILE", ".copytrader-state.json"),
  logLevel: str("LOG_LEVEL", "info"),
};

export type Config = typeof config;

/** Validates the config for the mode we are about to run in. */
export function assertRunnable(cfg: Config): void {
  const problems: string[] = [];
  const paper = cfg.paperEquity > 0;
  if (paper && !cfg.dryRun) {
    problems.push("PAPER_EQUITY requires DRY_RUN=true — refusing to trade a simulated book live");
  }
  if (!cfg.myAddress && !paper) problems.push("MY_ADDRESS is not set");
  if (!cfg.dryRun && !cfg.delegateKeyHex) {
    problems.push("DELEGATE_PRIVATE_KEY is required when DRY_RUN=false");
  }
  if (cfg.myAddress && cfg.targetAddress === cfg.myAddress) {
    problems.push("TARGET_ADDRESS and MY_ADDRESS are the same account");
  }
  if (cfg.copyMultiplier <= 0) problems.push("COPY_MULTIPLIER must be > 0");
  if (cfg.maxGrossLeverage <= 0) problems.push("MAX_GROSS_LEVERAGE must be > 0");
  if (cfg.slippageBps < 0) problems.push("SLIPPAGE_BPS must be >= 0");
  if (problems.length) {
    throw new Error(`Invalid configuration:\n  - ${problems.join("\n  - ")}`);
  }
}
