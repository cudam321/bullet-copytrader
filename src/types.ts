// Shapes of the Bullet REST responses we consume.
// Numeric fields arrive as decimal strings — we parse at the edge.

export interface RawPosition {
  symbol: string;
  marketId: number;
  positionAmt: string;
  entryPrice: string;
  markPrice: string;
  notional: string;
  unrealizedProfit: string;
  initialMargin: string;
  maintMargin: string;
  leverage: number;
  liquidationPrice: string;
  marginType: string;
  positionSide: string;
  updateTime: number;
}

export interface RawAccount {
  totalWalletBalance: string;
  totalUnrealizedProfit: string;
  totalMarginBalance: string;
  totalInitialMargin: string;
  totalMaintMargin: string;
  availableBalance: string;
  maxWithdrawAmount: string;
  feeTier: number;
  assets: { asset: string; assetId: number; walletBalance: string }[];
  positions: RawPosition[];
}

export interface RawFilter {
  filterType: string;
  tickSize?: string;
  stepSize?: string;
  minQty?: string;
  maxQty?: string;
  minPrice?: string;
  maxPrice?: string;
  limit?: number;
  multiplierUp?: string;
  multiplierDown?: string;
}

export interface RawSymbol {
  marketId: number;
  symbol: string;
  status: string;
  baseAsset: string;
  quoteAsset: string;
  pricePrecision: number;
  quantityPrecision: number;
  marketTakeBound: string;
  filters: RawFilter[];
}

export interface RawExchangeInfo {
  symbols: RawSymbol[];
  chainHash: string;
  chainInfo: { chainId: number; chainName: string };
}

export interface RawDepth {
  bids: [string, string][];
  asks: [string, string][];
  E: number;
}

/** Normalised per-market trading rules. */
export interface Market {
  symbol: string;
  marketId: number;
  status: string;
  tickSize: number;
  stepSize: number;
  minQty: number;
  /** Max fraction the take price may deviate from mark before the engine rejects it. */
  takeBound: number;
}

/** A position expressed as a signed base-asset quantity. */
export interface Snapshot {
  address: string;
  /** Wallet balance + unrealised PnL. The denominator for all sizing. */
  equity: number;
  /** symbol -> signed quantity (positive long, negative short) */
  positions: Map<string, number>;
  /** symbol -> mark price */
  marks: Map<string, number>;
  /** symbol -> signed notional */
  notionals: Map<string, number>;
}

/** One order the reconciler wants to send. */
export interface PlannedOrder {
  symbol: string;
  marketId: number;
  /** Signed quantity delta to trade (positive buy, negative sell). */
  delta: number;
  qty: number;
  side: "BUY" | "SELL";
  limitPrice: number;
  reduceOnly: boolean;
  notionalUsd: number;
  reason: string;
}
