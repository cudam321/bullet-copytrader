# Bullet copy-trader

Mirrors the positions of a Bullet account onto yours, scaled to your equity.

Built for a $100 account copying
[`55Yb1htW…F6EnL`](https://app.bullet.xyz/portfolio?bulletAddress=55Yb1htWrjT4Rxwax4m3HvH17DQJcB6BBDLhyJHF6EnL).

## How it works

Bullet's account endpoints are public and keyed by address, so the target's
equity and positions can be read without any permission from them.

The bot **mirrors state, not trades**. Every few seconds it reads both accounts
and asks one question: *given what they hold as a fraction of their equity, what
should I hold as a fraction of mine?* It then sends whatever closes the gap.

```
target: -300 HYPE on $9,650 equity  ->  -2.25x of equity
you:    -3.12 HYPE on $100 equity   ->  -2.25x of equity
```

This matters more than it sounds. A trade-copier that replays fills drifts
permanently the moment it misses one — a dropped WebSocket frame, a restart, a
rejected order. A state mirror has no memory to corrupt: it re-derives the
correct position from scratch on every pass, so a missed fill self-heals on the
next tick and a restart after an hour offline converges immediately.

A WebSocket subscription to the target's order stream triggers a reconcile
within ~400ms of their fills; the poll loop is the backstop.

### What is copied

- Perp positions the target opens **after the bot starts**, sized as a fraction
  of equity.

Trades they already had open when the bot first ran are recorded as a baseline
and skipped. Buying into a position mid-flight means paying a price they never
paid, with none of the unrealised cushion they are sitting on — if they are
already up 8% on a short, you enter at their *current* mark and eat the next
move with no buffer.

A skipped market becomes copyable the moment they are out of it — flat, or
reversed into the other direction. Until then the bot holds nothing there.

The baseline is seeded once and persisted to the state file, so a redeploy
neither drops a trade you joined nor jumps into one you deliberately skipped.
A market you currently hold is never skipped, so your own book always stays
manageable. Delete the state file to re-baseline against whatever is open then.

### What is not

- Their resting limit orders. Only realised positions are mirrored.
- Their TP/SL triggers. When their stop fires and their position closes, your
  next reconcile closes yours — you follow, a beat behind, rather than holding
  your own trigger at a price derived from their entry.
- Deposits and withdrawals. A delegate key cannot move funds, by design.

## Setup

**1. Install**

```bash
npm install
cp .env.example .env
```

**2. Watch it on paper first**

Works immediately — no account, no key, no money:

```bash
npm run status      # one-shot: what would it hold right now?
npm start           # continuous, with PAPER_EQUITY=100 in .env
```

**3. Fund a real account**

Sign in at [app.bullet.xyz](https://app.bullet.xyz), deposit your $100, and put
your main address in `.env` as `MY_ADDRESS`.

**4. Create a delegate key**

```bash
npm run keygen
```

Register the printed address at app.bullet.xyz → ⋯ → **Delegate Accounts**, and
put the private key in `.env` as `DELEGATE_PRIVATE_KEY`. A delegate can place and
cancel orders but **cannot withdraw**, and you can revoke it at any time.

**5. Verify the wiring**

```bash
npm run preflight   # connects and signs a message; submits nothing
```

**6. Go live**

Set `PAPER_EQUITY=0` and `DRY_RUN=false` in `.env`, then `npm start`.

## Telegram notifications

```bash
npm run tg
```

Run it once with no config and it tells you what to do; run it with just a token
and it prints your chat id; run it with both and it sends a test message.

Setup is three steps: message [@BotFather](https://t.me/BotFather) → `/newbot` →
put the token in `.env`, send your new bot any message, then `npm run tg` to get
`TELEGRAM_CHAT_ID`.

You get a message for:

| Event | Example |
|---|---|
| Target fills | 🟥 `HYPE-USD · SELL 130.42 @ 74.326` + realised PnL and fee |
| Target position changes | 🔴 `TARGET OPENED  HYPE-USD  FLAT → SHORT 300` · `2.25× of their equity` |
| Every order the bot sends | 🤖 `SELL 3.14 HYPE-USD @ 72.692` · `$228.84 · open` |
| Kill switch, crashes, start/stop | 🛑 / 💀 / 🟢 |
| Periodic equity summary | 💼 every 6h, `NOTIFY_HEARTBEAT_MINUTES=0` to disable |

Liquidations and ADL on the target's side are flagged explicitly — those are the
fills you most want to see.

Sends are queued and paced under Telegram's rate limit, and a Telegram outage
can never stall the trading loop: failed sends are logged and dropped. Repeated
errors are throttled to one message per 10 minutes.

## Commands

| Command | What it does |
|---|---|
| `npm run status` | One-shot preview: both books and the orders it would send |
| `npm run preflight` | Checks the delegate key connects and is registered |
| `npm run tg` | Telegram setup and test |
| `npm start` | Runs the bot |
| `npm test` | Strategy unit tests |
| `npm run keygen` | Generates a delegate keypair |

## Risk controls

| Setting | Default | Effect |
|---|---|---|
| `DRY_RUN` | `true` | Submits nothing until you turn it off |
| `COPY_MULTIPLIER` | `1.0` | Scales copied exposure |
| `MAX_GROSS_LEVERAGE` | `3` | Caps total exposure at 3× your equity |
| `MAX_SYMBOL_LEVERAGE` | `2.5` | Caps any single market |
| `MAX_DRAWDOWN_PCT` | `30` | Flattens and halts at 30% off the high-water mark |
| `MIN_EQUITY_USD` | `25` | Flattens and halts below $25 |
| `SYMBOL_DENYLIST` | — | Never open these; existing positions still close |

The caps override the target. If they lever to 8x, you stop at
`MAX_GROSS_LEVERAGE` and every leg scales down together so the portfolio keeps
its shape.

Once the kill switch trips, the halt is written to `.copytrader-state.json` and
survives restarts. Delete that file to resume.

## Things worth knowing before you fund it

**You are always behind.** They fill first; you fill after the reconcile. On a
fast move you get a worse entry than they did, and that gap is pure cost. It is
worst exactly when it hurts most — on the violent moves.

**$100 is a hostile size.** Orders are IOC takers at up to 4bps, and the current
target runs ~2.25x, so a full round trip through their position costs roughly
0.2% of your equity in fees alone before slippage. Their $9.6k account barely
feels that. Yours does. `MIN_ORDER_USD` and `REBALANCE_THRESHOLD_PCT` exist to
stop the bot from grinding your balance away chasing small adjustments — raising
them trades tracking accuracy for survival.

**Mirroring leverage mirrors risk.** At `COPY_MULTIPLIER=1.0` you take the same
percentage loss they do. Their liquidation price is not yours — you have a
different balance and different margin — so check `MAX_GROSS_LEVERAGE` against
what you can actually afford to lose, not against what they are doing.

**One position is not a strategy.** The target currently holds a single
concentrated short. Copying them is a bet on one trader, not a diversified book.

**Nothing here validates that the target is good.** The bot copies whoever you
point it at, including into a blow-up.

## Deploying to Railway

The repo ships a Dockerfile and `railway.json`. Railway builds the image, runs
`node dist/index.js`, and restarts on failure. Linking the GitHub repo means
every push to `main` redeploys automatically.

Tested against Railway CLI **5.41.3**:

```bash
railway login
railway init  --name bullet-copytrader --workspace "<your workspace>"
railway add   --service bullet-copytrader --repo <you>/bullet-copytrader --branch main
railway service bullet-copytrader          # link the service to this directory
```

**Attach a volume at `/data`** — this step is not optional:

```bash
railway volume add    --mount-path /data
railway volume update --volume <volume-name> --mount-path /data   # see below
railway volume list                                               # verify
```

> `volume add --mount-path` is currently ignored — the volume is created at
> `/tmp` regardless, and attaches to the linked service on its own. Run
> `volume update` afterwards to move it, and check `volume list` shows
> `Mount path: /data` before trusting it.

The Dockerfile points `STATE_FILE` at `/data`. Without a working volume the
container filesystem is wiped on every redeploy, which resets the drawdown
high-water mark *and* clears any halt the kill switch recorded — meaning a bot
that halted itself would silently resume trading on your next deploy.

**Set the variables.** Never commit them; set them on the service:

```bash
railway variable set TELEGRAM_BOT_TOKEN=... TELEGRAM_CHAT_ID=...
railway variable set MY_ADDRESS=... DELEGATE_PRIVATE_KEY=...
railway variable set DRY_RUN=false PAPER_EQUITY=0      # only when going live
```

Everything else has a working default. Setting a variable triggers a redeploy;
add `--skip-deploys` to batch several first.

There is no HTTP server, so no public domain is needed — this is a worker, not a
web service.

### Verifying the deploy

`railway logs` should show `websocket connected`, and Telegram should receive a
🟢 `STARTED` message. If Telegram is silent, the bot is not running.

## Layout

```
src/
  index.ts      main loop, WebSocket trigger, kill switch
  strategy.ts   exposure sizing and the order diff (pure, unit-tested)
  executor.ts   order pricing and submission via the Bullet WASM SDK
  rest.ts       public REST reads
  telegram.ts   notification queue and message templates
  paper.ts      simulated account for dry runs
  config.ts     env parsing and validation
  state.ts      halt/high-water persistence
```

`strategy.ts` is pure and has no network dependency — that is where the sizing,
capping, rounding, and reduce-only logic lives, and where `npm test` points.

## References

- [Bullet trading API](https://tradingapi.bullet.xyz/docs/)
- [Delegate accounts](https://tradingapi.bullet.xyz/docs/delegate-accounts.html)
- [`@bulletxyz/sdk-wasm`](https://github.com/bulletxyz/bullet-rust-sdk)
