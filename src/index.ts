import WebSocket from "ws";
import { config, assertRunnable } from "./config.js";
import { logger, setLogLevel, usd, pct } from "./logger.js";
import { BulletRest, parseMarkets } from "./rest.js";
import { desiredPositions, planOrders } from "./strategy.js";
import { Executor } from "./executor.js";
import { loadState, saveState, type BotState } from "./state.js";
import { PaperBook } from "./paper.js";
import {
  Notifier,
  msgBotOrder,
  msgEquity,
  msgTargetFill,
  msgTargetPosition,
  escapeHtml,
  fmtQty,
} from "./telegram.js";
import type { Market, Snapshot } from "./types.js";

setLogLevel(config.logLevel);
const log = logger("bot");

/** The subset of the order-update payload we read. */
interface WsMessage {
  e?: string;
  o?: {
    s?: string;
    x?: string;
    X?: string;
    S?: string;
    q?: string;
    p?: string;
    l?: string;
    L?: string;
    ap?: string;
    n?: string;
    N?: string;
    rp?: string;
    ft?: string;
  };
}

class CopyTrader {
  private rest = new BulletRest(config.apiUrl);
  private markets = new Map<string, Market>();
  private executor!: Executor;
  private state: BotState = loadState(config.stateFile);
  private paper: PaperBook | null =
    config.paperEquity > 0 ? new PaperBook(config.paperEquity) : null;
  private tg = new Notifier({
    botToken: config.telegramBotToken,
    chatId: config.telegramChatId,
    prefix: config.telegramPrefix,
  });
  /** Last seen target book, for diffing position changes between reconciles. */
  private lastTargetPositions: Map<string, number> | null = null;
  private heartbeat: NodeJS.Timeout | null = null;
  private lastErrorNotify = 0;

  private running = false;
  private queued = false;
  private stopped = false;
  private ws: WebSocket | null = null;
  private wsBackoffMs = 1000;
  private debounce: NodeJS.Timeout | null = null;
  private poll: NodeJS.Timeout | null = null;

  async start(): Promise<void> {
    assertRunnable(config);

    const info = await this.rest.exchangeInfo();
    this.markets = parseMarkets(info);
    this.executor = new Executor(config, this.rest, this.markets);
    log.info(`loaded ${this.markets.size} markets from ${info.chainInfo.chainName}`);

    if (!config.dryRun) {
      const delegate = await this.executor.connect();
      log.warn(`LIVE MODE — orders will be submitted for ${config.myAddress} via ${delegate}`);
    } else if (this.paper) {
      log.info(`PAPER MODE — simulated ${usd(config.paperEquity)} account, nothing submitted`);
    } else {
      log.info("DRY-RUN — no orders will be submitted (set DRY_RUN=false to go live)");
    }

    // Seed before the first reconcile so pre-existing trades are never copied.
    const targetAtStart = await this.rest.snapshot(config.targetAddress);
    this.seedBaseline(targetAtStart);

    const mine = await this.mySnapshot(targetAtStart.marks);
    if (this.state.startEquity === 0) {
      this.state.startEquity = mine.equity;
      this.state.highWaterMark = mine.equity;
      saveState(config.stateFile, this.state);
    }
    log.info(
      `copying ${config.targetAddress} | own equity ${usd(mine.equity)} | ` +
        `multiplier ${config.copyMultiplier}x | max gross ${config.maxGrossLeverage}x`,
    );
    if (this.state.halted) {
      log.error(`state file says HALTED (${this.state.haltReason}). Delete ${config.stateFile} to resume.`);
      this.tg.send(`🛑 <b>HALTED</b>\nBot started but state says halted:\n<i>${escapeHtml(this.state.haltReason ?? "")}</i>`);
      await this.tg.flush();
      return;
    }

    const mode = !config.dryRun ? "LIVE" : this.paper ? "PAPER" : "DRY-RUN";
    this.tg.send(
      `🟢 <b>STARTED</b> · ${mode}\n` +
        `copying <code>${escapeHtml(config.targetAddress)}</code>\n` +
        `equity ${usd(mine.equity)} · multiplier ${config.copyMultiplier}× · max gross ${config.maxGrossLeverage}×`,
    );

    this.connectWs();
    this.poll = setInterval(() => void this.reconcile("poll"), config.pollIntervalMs);
    if (config.notifyHeartbeatMinutes > 0) {
      this.heartbeat = setInterval(
        () => void this.sendHeartbeat(),
        config.notifyHeartbeatMinutes * 60_000,
      );
    }
    await this.reconcile("startup");
  }

  private async sendHeartbeat(): Promise<void> {
    try {
      const target = await this.rest.snapshot(config.targetAddress);
      const mine = await this.mySnapshot(target.marks);
      this.tg.send(msgEquity(mine.equity, this.state.startEquity, mine.positions));
    } catch (err) {
      log.warn(`heartbeat failed: ${(err as Error).message}`);
    }
  }

  /** Subscribes to the target's order stream so fills trigger an immediate reconcile. */
  private connectWs(): void {
    if (this.stopped) return;
    const ws = new WebSocket(config.wsUrl);
    this.ws = ws;

    ws.on("open", () => {
      this.wsBackoffMs = 1000;
      log.info("websocket connected — subscribing to target order stream");
      ws.send(
        JSON.stringify({
          method: "subscribe",
          params: [`${config.targetAddress}@user.orders`],
          id: 1,
        }),
      );
    });

    ws.on("message", (data) => {
      let msg: WsMessage;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (msg.e === "ping") {
        ws.send(JSON.stringify({ e: "pong", E: Date.now() * 1000 }));
        return;
      }
      // The stream emits "orderTradeUpdate"; the uppercase Binance alias is
      // accepted as a topic name but is not what arrives on the wire.
      if (msg.e !== "orderTradeUpdate" && msg.e !== "ORDER_TRADE_UPDATE") return;

      const o = msg.o;
      if (o && o.x === "TRADE" && config.notifyTargetFills) {
        this.tg.send(
          msgTargetFill({
            symbol: o.s ?? "?",
            side: o.S ?? "?",
            qty: o.l ?? o.q ?? "?",
            price: o.L ?? o.ap ?? o.p ?? "?",
            realizedPnl: o.rp,
            fee: o.n,
            feeAsset: o.N,
            fillType: o.ft,
          }),
        );
      }
      log.debug(`target order update (${o?.x ?? "?"}) — scheduling reconcile`);
      this.scheduleReconcile();
    });

    ws.on("error", (err) => log.warn(`websocket error: ${err.message}`));
    ws.on("close", () => {
      if (this.stopped) return;
      log.warn(`websocket closed — reconnecting in ${this.wsBackoffMs}ms`);
      setTimeout(() => this.connectWs(), this.wsBackoffMs);
      this.wsBackoffMs = Math.min(this.wsBackoffMs * 2, 30_000);
    });
  }

  private scheduleReconcile(): void {
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = setTimeout(() => void this.reconcile("ws"), config.wsDebounceMs);
  }

  /**
   * One full pass: read both accounts, derive the exposure we should hold,
   * and send whatever closes the gap. Idempotent — running it twice in a row
   * is a no-op, which is what makes recovery after downtime automatic.
   */
  private async reconcile(trigger: string): Promise<void> {
    if (this.stopped || this.state.halted) return;
    if (this.running) {
      this.queued = true;
      return;
    }
    this.running = true;
    try {
      const target = await this.rest.snapshot(config.targetAddress);
      const mine = await this.mySnapshot(target.marks);

      this.state.reconciles += 1;
      if (mine.equity > this.state.highWaterMark) this.state.highWaterMark = mine.equity;
      this.notifyTargetChanges(target);

      if (await this.checkRiskLimits(mine)) return;

      const ignored = this.resolveIgnored(target, mine);
      const desired = desiredPositions(target, mine, this.markets, config, ignored);
      const orders = planOrders(desired, mine, target, this.markets, config);

      const summary =
        `[${trigger}] target ${usd(target.equity)} lev ${this.leverage(target)} | ` +
        `mine ${usd(mine.equity)} lev ${this.leverage(mine)} | ` +
        `${orders.length} order(s)`;

      if (!orders.length) {
        log.debug(summary);
        saveState(config.stateFile, this.state);
        return;
      }
      log.info(summary);
      this.logDiff(desired, mine);

      const marks = new Map([...target.marks, ...mine.marks]);
      const results = await this.executor.execute(orders, marks);
      this.state.ordersSubmitted += results.filter((r) => r.submitted).length;

      if (config.notifyBotOrders) {
        for (const r of results) {
          this.tg.send(
            msgBotOrder({
              symbol: r.order.symbol,
              side: r.order.side,
              qty: r.order.qty,
              price: r.order.limitPrice,
              notionalUsd: r.order.notionalUsd,
              reason: r.order.reason,
              reduceOnly: r.order.reduceOnly,
              status: r.status ?? "",
              submitted: r.submitted,
              error: r.error,
            }),
          );
        }
      }

      if (this.paper) {
        for (const r of results) {
          if (r.status === "dry-run") this.paper.fill(r.order);
        }
        log.info(this.paper.summary(marks));
      }
      saveState(config.stateFile, this.state);
    } catch (err) {
      const message = (err as Error).message;
      log.error(`reconcile failed: ${message}`);
      this.notifyError(message);
    } finally {
      this.running = false;
      if (this.queued) {
        this.queued = false;
        setTimeout(() => void this.reconcile("queued"), 250);
      }
    }
  }

  /**
   * Records the trades the target was already in, so we start from flat rather
   * than buying into a position halfway at a price they never paid.
   *
   * Seeded exactly once and persisted: after a restart we must keep copying
   * whatever we joined, and keep skipping whatever we skipped.
   */
  private seedBaseline(target: Snapshot): void {
    if (this.state.baselineSeeded) return;
    this.state.ignoredSymbols = Object.fromEntries(target.positions);
    this.state.baselineSeeded = true;
    saveState(config.stateFile, this.state);

    const skipped = Object.keys(this.state.ignoredSymbols);
    if (!skipped.length) {
      log.info("baseline: target is flat — copying everything from here");
      return;
    }
    log.info(`baseline: skipping ${skipped.join(", ")} until the target exits them`);
    this.tg.send(
      `⏭️ <b>BASELINE SET</b>\nSkipping the target's open trades:\n` +
        Object.entries(this.state.ignoredSymbols)
          .map(([s, q]) => `  <code>${escapeHtml(s)}</code> ${fmtQty(q)}`)
          .join("\n") +
        `\nThese are copied only after the target closes and re-opens them.`,
    );
  }

  /**
   * Which markets are still off-limits. A skipped trade becomes copyable once
   * the target is out of it — flat, or reversed into the other direction.
   */
  private resolveIgnored(target: Snapshot, mine: Snapshot): Set<string> {
    const ignored = new Set<string>();
    let changed = false;

    for (const [symbol, baseline] of Object.entries(this.state.ignoredSymbols)) {
      const current = target.positions.get(symbol) ?? 0;
      const exited = current === 0 || Math.sign(current) !== Math.sign(baseline);
      if (exited) {
        delete this.state.ignoredSymbols[symbol];
        changed = true;
        log.info(`${symbol}: target exited their pre-existing trade — now copying it`);
        this.tg.send(
          `▶️ <b>NOW COPYING</b> <code>${escapeHtml(symbol)}</code>\n` +
            `The target closed the position they held before this bot started.`,
        );
        continue;
      }
      // Never skip a market we hold — we must always be able to manage and
      // close our own book, whatever the baseline said.
      if ((mine.positions.get(symbol) ?? 0) !== 0) continue;
      ignored.add(symbol);
    }

    if (changed) saveState(config.stateFile, this.state);
    return ignored;
  }

  /**
   * Reports failures, but at most one message per 10 minutes — a sustained API
   * outage would otherwise fill the chat at the poll interval.
   */
  private notifyError(message: string): void {
    const now = Date.now();
    if (now - this.lastErrorNotify < 10 * 60_000) return;
    this.lastErrorNotify = now;
    this.tg.send(`⚠️ <b>ERROR</b>\n<i>${escapeHtml(message.slice(0, 300))}</i>`);
  }

  /**
   * Diffs the target's book against the previous pass and reports what moved.
   * The first pass only seeds the baseline — otherwise every restart would
   * announce their existing positions as fresh entries.
   */
  private notifyTargetChanges(target: Snapshot): void {
    const current = new Map(target.positions);
    const previous = this.lastTargetPositions;
    this.lastTargetPositions = current;
    if (!previous || !config.notifyTargetPositions) return;

    for (const symbol of new Set([...previous.keys(), ...current.keys()])) {
      const from = previous.get(symbol) ?? 0;
      const to = current.get(symbol) ?? 0;
      if (from === to) continue;
      const notional = target.notionals.get(symbol) ?? 0;
      const leverage = target.equity > 0 ? Math.abs(notional) / target.equity : 0;
      this.tg.send(msgTargetPosition(symbol, from, to, leverage));
    }
  }

  /** Our side of the mirror: either the real account or the simulated book. */
  private async mySnapshot(marks: Map<string, number>): Promise<Snapshot> {
    if (this.paper) return this.paper.snapshot(marks);
    try {
      return await this.rest.snapshot(config.myAddress);
    } catch (err) {
      const message = (err as Error).message;
      if (message.includes("404")) {
        throw new Error(
          `MY_ADDRESS ${config.myAddress} has no Bullet account. Sign in at app.bullet.xyz ` +
            `and deposit first, or set PAPER_EQUITY to run in simulation.`,
        );
      }
      throw err;
    }
  }

  private leverage(snap: Snapshot): string {
    if (!(snap.equity > 0)) return "n/a";
    const gross = [...snap.notionals.values()].reduce((a, n) => a + Math.abs(n), 0);
    return `${(gross / snap.equity).toFixed(2)}x`;
  }

  private logDiff(desired: Map<string, number>, mine: Snapshot): void {
    const symbols = new Set([...desired.keys(), ...mine.positions.keys()]);
    for (const symbol of symbols) {
      const have = mine.positions.get(symbol) ?? 0;
      const want = desired.get(symbol) ?? 0;
      if (have === want) continue;
      log.info(`  ${symbol}: have ${have} -> want ${want}`);
    }
  }

  /** Returns true if the bot halted and the caller should stop this pass. */
  private async checkRiskLimits(mine: Snapshot): Promise<boolean> {
    const drawdown =
      this.state.highWaterMark > 0
        ? (this.state.highWaterMark - mine.equity) / this.state.highWaterMark
        : 0;

    let reason: string | null = null;
    if (mine.equity < config.minEquityUsd) {
      reason = `equity ${usd(mine.equity)} below MIN_EQUITY_USD ${usd(config.minEquityUsd)}`;
    } else if (drawdown > config.maxDrawdownPct / 100) {
      reason = `drawdown ${pct(drawdown)} exceeds MAX_DRAWDOWN_PCT ${config.maxDrawdownPct}%`;
    }
    if (!reason) return false;

    log.error(`KILL SWITCH: ${reason} — flattening and halting`);
    this.state.halted = true;
    this.state.haltReason = reason;
    saveState(config.stateFile, this.state);
    this.tg.send(
      `🛑 <b>KILL SWITCH</b>\n<i>${escapeHtml(reason)}</i>\nFlattening all positions and halting.`,
    );
    try {
      await this.executor.flatten(mine.positions, mine.marks);
    } catch (err) {
      const message = (err as Error).message;
      log.error(`flatten failed: ${message}`);
      this.tg.send(`❌ <b>FLATTEN FAILED</b>\n<i>${escapeHtml(message.slice(0, 300))}</i>\nClose positions manually.`);
    }
    await this.tg.flush();
    return true;
  }

  async stop(reason: string): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.poll) clearInterval(this.poll);
    if (this.heartbeat) clearInterval(this.heartbeat);
    if (this.debounce) clearTimeout(this.debounce);
    this.ws?.close();
    saveState(config.stateFile, this.state);
    const summary = `stopped after ${this.state.reconciles} reconcile(s), ${this.state.ordersSubmitted} order(s) submitted`;
    log.info(summary);
    this.tg.send(`🔴 <b>STOPPED</b> · ${escapeHtml(reason)}\n${escapeHtml(summary)}`);
    await this.tg.flush(5000);
  }

  /** Reports a crash before the process dies, so a silent death is impossible. */
  async reportFatal(err: unknown): Promise<void> {
    const message = (err as Error)?.stack ?? String(err);
    log.error(message);
    this.tg.send(`💀 <b>CRASHED</b>\n<i>${escapeHtml(message.slice(0, 500))}</i>`);
    await this.tg.flush(5000);
  }
}

const bot = new CopyTrader();

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    log.info(`${signal} received — shutting down`);
    void bot.stop(signal).then(() => process.exit(0));
  });
}

// Railway restarts the container on exit; make sure the reason reaches Telegram
// first rather than vanishing into the platform logs.
process.on("uncaughtException", (err) => {
  void bot.reportFatal(err).then(() => process.exit(1));
});
process.on("unhandledRejection", (err) => {
  void bot.reportFatal(err).then(() => process.exit(1));
});

bot.start().catch(async (err) => {
  await bot.reportFatal(err);
  process.exit(1);
});
