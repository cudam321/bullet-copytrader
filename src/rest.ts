import type {
  Market,
  RawAccount,
  RawDepth,
  RawExchangeInfo,
  Snapshot,
} from "./types.js";
import { logger } from "./logger.js";

const log = logger("rest");

/**
 * Read-only REST client. Every endpoint here is public — account state is keyed
 * by address and needs no authentication, which is what makes copying possible.
 */
export class BulletRest {
  constructor(private readonly baseUrl: string) {}

  private async get<T>(path: string, attempt = 0): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    try {
      const res = await fetch(url, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        const err = new Error(`HTTP ${res.status} for ${path}${body ? `: ${body.slice(0, 200)}` : ""}`);
        // A 4xx is a bad request, not a blip — retrying just delays the real error.
        (err as { permanent?: boolean }).permanent = res.status >= 400 && res.status < 500;
        throw err;
      }
      return (await res.json()) as T;
    } catch (err) {
      if (attempt >= 2 || (err as { permanent?: boolean }).permanent) throw err;
      const backoff = 250 * 2 ** attempt;
      log.debug(`retry ${path} in ${backoff}ms: ${(err as Error).message}`);
      await new Promise((r) => setTimeout(r, backoff));
      return this.get<T>(path, attempt + 1);
    }
  }

  exchangeInfo(): Promise<RawExchangeInfo> {
    return this.get<RawExchangeInfo>("/fapi/v1/exchangeInfo");
  }

  account(address: string): Promise<RawAccount> {
    return this.get<RawAccount>(`/fapi/v3/account?address=${encodeURIComponent(address)}`);
  }

  depth(symbol: string, limit = 5): Promise<RawDepth> {
    return this.get<RawDepth>(
      `/fapi/v1/depth?symbol=${encodeURIComponent(symbol)}&limit=${limit}`,
    );
  }

  /** Fetches an account and reduces it to the fields the strategy needs. */
  async snapshot(address: string): Promise<Snapshot> {
    const raw = await this.account(address);
    const positions = new Map<string, number>();
    const marks = new Map<string, number>();
    const notionals = new Map<string, number>();

    for (const p of raw.positions) {
      const qty = Number(p.positionAmt);
      const mark = Number(p.markPrice);
      if (Number.isFinite(mark) && mark > 0) marks.set(p.symbol, mark);
      if (!Number.isFinite(qty) || qty === 0) continue;
      positions.set(p.symbol, qty);
      notionals.set(p.symbol, Number(p.notional));
    }

    return {
      address,
      equity: Number(raw.totalMarginBalance),
      positions,
      marks,
      notionals,
    };
  }
}

/** Extracts the trading rules we enforce locally before sending an order. */
export function parseMarkets(info: RawExchangeInfo): Map<string, Market> {
  const markets = new Map<string, Market>();
  for (const s of info.symbols) {
    const byType = new Map(s.filters.map((f) => [f.filterType, f]));
    const price = byType.get("PRICE_FILTER");
    const lot = byType.get("LOT_SIZE");
    markets.set(s.symbol, {
      symbol: s.symbol,
      marketId: s.marketId,
      status: s.status,
      tickSize: Number(price?.tickSize ?? "0.01"),
      stepSize: Number(lot?.stepSize ?? "0.001"),
      minQty: Number(lot?.minQty ?? "0"),
      takeBound: Number(s.marketTakeBound ?? "0.4"),
    });
  }
  return markets;
}
