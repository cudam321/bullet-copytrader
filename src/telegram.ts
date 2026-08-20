import { logger } from "./logger.js";

const log = logger("telegram");

/** Telegram allows ~20 messages/minute to a single chat; stay well under. */
const MIN_GAP_MS = 1200;
const MAX_QUEUE = 40;

export interface TelegramOptions {
  botToken: string;
  chatId: string;
  /** Prefixed to every message so multiple deployments stay distinguishable. */
  prefix?: string;
}

/**
 * Fire-and-forget Telegram notifier.
 *
 * Sends are queued and paced rather than awaited by callers — a Telegram outage
 * or rate limit must never stall or crash the trading loop, so failures are
 * logged and dropped.
 */
export class Notifier {
  private queue: string[] = [];
  private draining = false;
  private dropped = 0;
  readonly enabled: boolean;

  constructor(private readonly opts: Partial<TelegramOptions>) {
    this.enabled = Boolean(opts.botToken && opts.chatId);
    if (!this.enabled) {
      log.info("telegram not configured — notifications disabled");
    }
  }

  send(text: string): void {
    if (!this.enabled) return;
    if (this.queue.length >= MAX_QUEUE) {
      this.dropped += 1;
      return;
    }
    const prefix = this.opts.prefix ? `<b>${escapeHtml(this.opts.prefix)}</b>\n` : "";
    this.queue.push(prefix + text);
    void this.drain();
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.queue.length) {
        const text = this.queue.shift()!;
        await this.post(text);
        if (this.queue.length) await sleep(MIN_GAP_MS);
      }
      if (this.dropped) {
        const n = this.dropped;
        this.dropped = 0;
        await sleep(MIN_GAP_MS);
        await this.post(`⚠️ ${n} notification(s) dropped — queue overflow`);
      }
    } finally {
      this.draining = false;
    }
  }

  private async post(text: string, attempt = 0): Promise<void> {
    try {
      const res = await fetch(
        `https://api.telegram.org/bot${this.opts.botToken}/sendMessage`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            chat_id: this.opts.chatId,
            text,
            parse_mode: "HTML",
            disable_web_page_preview: true,
          }),
          signal: AbortSignal.timeout(10_000),
        },
      );
      if (res.status === 429 && attempt < 2) {
        const body = (await res.json().catch(() => ({}))) as {
          parameters?: { retry_after?: number };
        };
        const wait = (body.parameters?.retry_after ?? 3) * 1000;
        log.warn(`rate limited, retrying in ${wait}ms`);
        await sleep(wait);
        return this.post(text, attempt + 1);
      }
      if (!res.ok) {
        log.warn(`send failed: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
      }
    } catch (err) {
      log.warn(`send failed: ${(err as Error).message}`);
    }
  }

  /** Waits for the queue to flush, so shutdown messages actually arrive. */
  async flush(timeoutMs = 8000): Promise<void> {
    if (!this.enabled) return;
    const deadline = Date.now() + timeoutMs;
    while ((this.queue.length || this.draining) && Date.now() < deadline) {
      await sleep(100);
    }
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

const fmtUsd = (n: number) => `$${Math.abs(n).toFixed(2)}`;

/** Signed quantity rendered with an explicit direction, e.g. "SHORT 300". */
export function fmtQty(qty: number): string {
  if (qty === 0) return "FLAT";
  return `${qty > 0 ? "LONG" : "SHORT"} ${Math.abs(qty)}`;
}

// ── Message templates ────────────────────────────────────────────────────────

export function msgTargetFill(o: {
  symbol: string;
  side: string;
  qty: string;
  price: string;
  realizedPnl?: string;
  fee?: string;
  feeAsset?: string;
  fillType?: string;
  remaining?: string;
}): string {
  const arrow = o.side.toUpperCase() === "BUY" ? "🟩" : "🟥";
  const lines = [
    `${arrow} <b>TARGET FILL</b>`,
    `<code>${escapeHtml(o.symbol)}</code> · ${escapeHtml(o.side)} <b>${escapeHtml(o.qty)}</b> @ ${escapeHtml(o.price)}`,
  ];
  const pnl = Number(o.realizedPnl);
  if (Number.isFinite(pnl) && pnl !== 0) {
    lines.push(`PnL ${pnl >= 0 ? "+" : "−"}${fmtUsd(pnl)}`);
  }
  if (o.fee && Number(o.fee) !== 0) {
    lines.push(`fee ${escapeHtml(o.fee)} ${escapeHtml(o.feeAsset ?? "")}`.trim());
  }
  if (o.fillType && o.fillType !== "o") {
    const kinds: Record<string, string> = {
      l: "⚠️ LIQUIDATION",
      b: "⚠️ BACKSTOP LIQUIDATION",
      a: "⚠️ AUTO-DELEVERAGED",
    };
    lines.push(kinds[o.fillType] ?? `fill type ${escapeHtml(o.fillType)}`);
  }
  return lines.join("\n");
}

export function msgTargetPosition(
  symbol: string,
  from: number,
  to: number,
  leverageOfEquity: number,
): string {
  const verb =
    from === 0 ? "OPENED" : to === 0 ? "CLOSED" : Math.sign(from) !== Math.sign(to) ? "FLIPPED" : Math.abs(to) > Math.abs(from) ? "INCREASED" : "REDUCED";
  const icon = to === 0 ? "⬜" : to > 0 ? "🟢" : "🔴";
  const lines = [
    `${icon} <b>TARGET ${verb}</b>`,
    `<code>${escapeHtml(symbol)}</code>  ${fmtQty(from)} → <b>${fmtQty(to)}</b>`,
  ];
  if (to !== 0) lines.push(`${leverageOfEquity.toFixed(2)}× of their equity`);
  return lines.join("\n");
}

export function msgBotOrder(o: {
  symbol: string;
  side: string;
  qty: number;
  price: number;
  notionalUsd: number;
  reason: string;
  reduceOnly: boolean;
  status: string;
  submitted: boolean;
  error?: string;
}): string {
  const icon = o.error ? "❌" : o.submitted ? "🤖" : "📝";
  const head = o.error ? "BOT ORDER FAILED" : o.submitted ? "BOT ORDER SENT" : "BOT ORDER (dry-run)";
  const lines = [
    `${icon} <b>${head}</b>`,
    `<code>${escapeHtml(o.symbol)}</code> · ${escapeHtml(o.side)} <b>${o.qty}</b> @ ${o.price}`,
    `${fmtUsd(o.notionalUsd)} · ${escapeHtml(o.reason)}${o.reduceOnly ? " · reduceOnly" : ""}`,
  ];
  if (o.error) lines.push(`<i>${escapeHtml(o.error.slice(0, 200))}</i>`);
  else if (o.status && o.status !== "dry-run") lines.push(`status: ${escapeHtml(o.status)}`);
  return lines.join("\n");
}

export function msgEquity(equity: number, startEquity: number, positions: Map<string, number>): string {
  const pnl = equity - startEquity;
  const sign = pnl >= 0 ? "+" : "−";
  const pctStr = startEquity > 0 ? ` (${sign}${((Math.abs(pnl) / startEquity) * 100).toFixed(2)}%)` : "";
  const book = positions.size
    ? [...positions].map(([s, q]) => `  <code>${escapeHtml(s)}</code> ${fmtQty(q)}`).join("\n")
    : "  (flat)";
  return `💼 <b>BOT ACCOUNT</b>\nequity ${fmtUsd(equity)} · ${sign}${fmtUsd(pnl)}${pctStr}\n${book}`;
}
