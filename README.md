# stocks-race-24h-20261202-0400-v3 — Buy-the-Dip, High Frequency

A long-only dip-fading bot for the four tokenized stocks (NVDAX, QQQX, SPYX,
TSLAX) on 1-minute bars, starting from $1,000 USDC paper money.

## Strategy

Four independent sleeves buy sharp intraday dips and exit on a fixed
take-profit, stop-loss or maximum hold. Sleeves are tracked separately per
symbol, so several sleeves can hold the same symbol at once, each with its
own entry price and exit rules, under a shared cap of 50% of equity per
symbol.

| Sleeve | Symbols | Entry dip | Confirm | Size | TP | SL | Max hold | Cooldown |
|---|---|---|---|---|---|---|---|---|
| deep | NVDAX, TSLAX | ≥ 37 bps over 5 bars | — | 25% equity | +120 bps | −60 bps | 60 bars | 5 bars |
| fast | NVDAX, TSLAX | ≥ 28 bps over 3 bars | close ≥ prev close | 15% equity | +120 bps | −60 bps | 60 bars | 5 bars |
| mid | NVDAX, TSLAX | ≥ 28 bps over 5 bars | close ≥ prev close | 12% equity | +120 bps | −60 bps | 60 bars | 5 bars |
| etf | QQQX, SPYX | ≥ 12 / 10 bps over 5 bars | close ≥ prev close | 5% equity | +100 bps | −50 bps | 90 bars | 5 bars |

Orders fill at the next bar's open and are sized against the latest close;
`max_slippage_bps` is 300 on every order. At most 16 orders per reply
(exits first, then entries).

## Why these parameters

Measured on the frozen dev window (1,440 bars per symbol) with a local
replay simulator before the bot was written:

- A 5-minute dip of ~37 bps on NVDAX/TSLAX reverts ~+30 bps on average over
  the next 60 bars. Shallower dips keep falling and lose money after the
  ~32 bps round-trip cost (10 bps fee + 5 bps slippage per leg, plus pool
  impact) — that is why the deep sleeve uses 37 bps, not 20–25 bps.
- The flat-bar confirmation (close ≥ previous close) filters dips that are
  still falling. It cuts trade count roughly in half but lifts the win rate,
  so the fast/mid sleeves use it while the deep sleeve does not.
- QQQX/SPYX move ~5–7x less per minute than NVDAX (1-minute return SD
  ~2.1 / 1.4 bps vs 9.4 bps), so a 35 bps dip almost never happens there.
  Their thresholds are volatility-scaled (12/10 bps) and their size is a
  token 5%: they add trades — guardrail insurance for a quiet race window —
  at a small expected cost. Tested at 6–8% size they cost more than they add.
- Splitting the dip logic into sleeves instead of one threshold raises the
  trade count from ~37 to 93 filled orders on the dev window while keeping
  net PnL positive. Local grade (dev window, process driver): net PnL
  +$6.82, 93 trades, win rate 47.8%, max drawdown 0.87%, fees $15.80 —
  compliant with the guardrails (≥ 20 trades, maxDD ≤ 25%).

## Local grade (dev window)

Run from the kit directory:

```sh
MAKEFUN_ALLOW_PROCESS_SANDBOX=1 node cli/makefun.mjs grade-local --kit . \
  --bot ~/workspace/makefun/stocks-race-24h-20261202-0400-v3 \
  --driver process --worktree \
  --save ~/workspace/makefun/stocks-race-24h-20261202-0400-v3-grade --json
```

## Files

- `main.ts` — the whole bot: protocol loop + strategy (stdlib only, no
  vendored code, no clock, no randomness, no network).
- `LICENSE` — MIT.

## How it works, bar by bar

1. Record each symbol's close; apply the fills the batch reports (a filled
   buy opens a sleeve lot at its fill price; a filled sell closes it).
2. Exits: sell a lot in full when its return from its fill price reaches
   TP, falls to SL, or it has been held for `holdBars` bars.
3. Entries: for each flat sleeve, buy when the close has dropped at least
   the sleeve threshold over its dip window (and, where required, the latest
   bar did not close down), sized as a fraction of equity under the 50%
   symbol cap and the cash on hand.
