import { readFileSync, writeFileSync, existsSync, renameSync } from "node:fs";
import { logger } from "./logger.js";

const log = logger("state");

export interface BotState {
  startedAt: string;
  startEquity: number;
  highWaterMark: number;
  halted: boolean;
  haltReason?: string;
  reconciles: number;
  ordersSubmitted: number;
  /** True once the target's pre-existing positions have been recorded. */
  baselineSeeded: boolean;
  /**
   * Markets the target already held when the bot first started, mapped to the
   * signed quantity at that moment. These are skipped until the target exits
   * them, so we never enter a trade halfway through at a price we did not get.
   */
  ignoredSymbols: Record<string, number>;
}

const EMPTY: BotState = {
  startedAt: new Date().toISOString(),
  startEquity: 0,
  highWaterMark: 0,
  halted: false,
  reconciles: 0,
  ordersSubmitted: 0,
  baselineSeeded: false,
  ignoredSymbols: {},
};

export function loadState(path: string): BotState {
  if (!existsSync(path)) return { ...EMPTY, startedAt: new Date().toISOString() };
  try {
    return { ...EMPTY, ...JSON.parse(readFileSync(path, "utf8")) } as BotState;
  } catch (err) {
    log.warn(`could not read ${path}, starting fresh: ${(err as Error).message}`);
    return { ...EMPTY, startedAt: new Date().toISOString() };
  }
}

export function saveState(path: string, state: BotState): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, path);
}
