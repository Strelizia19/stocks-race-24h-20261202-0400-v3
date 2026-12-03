// v3 — buy-the-dip bot for stocks-race-24h-20261202-0400.
//
// Strategy (written from the race brief + RULES.txt + the dev dataset only):
// Four independent "sleeves" buy sharp intraday dips and exit on a fixed
// take-profit, stop-loss or a maximum hold. Every sleeve is long-only and
// sized as a fraction of equity; one symbol never exceeds 50% of equity.
//
//   DEEP  NVDAX/TSLAX  dip >= 35 bps over 5 bars, no confirmation, 25% equity
//   FAST  NVDAX/TSLAX  dip >= 28 bps over 3 bars + flat-bar confirm, 15%
//   MID   NVDAX/TSLAX  dip >= 28 bps over 5 bars + flat-bar confirm, 12%
//   ETF   QQQX/SPYX    dip >= 12/10 bps over 5 bars + flat-bar confirm, 5%
//   All sleeves: TP +120 bps (ETF +100), SL -60 bps (ETF -50), hold <= 60 bars
//   (ETF 90), re-entry cooldown 5 bars after a filled buy.
//
// Why this shape (measured on the dev bars before writing the bot):
// - A 5-minute dip of ~35 bps on NVDAX/TSLAX reverts on average ~+30 bps over
//   the next 60 bars; shallower dips keep falling and lose after the ~32 bps
//   round-trip cost (10 bps fee + 5 bps slippage per leg, plus pool impact).
// - The flat-bar confirmation (close >= previous close) filters dips that are
//   still falling; it roughly halves the trade count but lifts win rate.
// - QQQX/SPYX move ~5-7x less per minute than NVDAX, so their dips need
//   volatility-scaled thresholds (12/10 bps) and a token 5% size: they add
//   trades (guardrail insurance for a quiet race window) at a small cost.
// - Sleeves are tracked separately per symbol, so a deep dip and a confirmed
//   shallow dip can both hold the same symbol, each with its own entry price
//   and exit rules, under the shared 50%-of-equity symbol cap.
//
// Protocol: agent-fun/bars-replay/v1, newline-delimited JSON on stdin/stdout.
// Self-contained: node:readline only, no vendored code. Deterministic: every
// decision is a pure function of the bars, fills and account the harness
// sent; no clock, no environment, no randomness.

import { createInterface } from "node:readline";

// ---------------------------------------------------------------- constants

const BPS = 10_000n;
const MIN_NOTIONAL = 1_000_000n; // 1 USDC in micro-USDC
const MAX_WEIGHT_BPS = 5_000n; // 50% of equity per symbol
const MAX_SLIPPAGE_BPS = 300;
const MAX_ORDERS_PER_BAR = 16;
// value of qty raw units at price p (price_scale 7, qty_scale 8) in micro-USDC:
// qty / 1e8 tokens * p / 1e7 USDC/token * 1e6 micro/USDC = qty * p / 1e9.
const QTY_PRICE_DIVISOR = 1_000_000_000n;

interface Sleeve {
  name: string;
  symbols: string[];
  dipBars: number;
  thrBps: Record<string, number>;
  confirmFlatBar: boolean;
  sizeBps: number; // of equity
  tpBps: number;
  slBps: number;
  holdBars: number;
  coolBars: number;
}

const SLEEVES: Sleeve[] = [
  {
    name: "deep",
    symbols: ["NVDAX", "TSLAX"],
    dipBars: 5,
    thrBps: { NVDAX: 37, TSLAX: 37 },
    confirmFlatBar: false,
    sizeBps: 2500,
    tpBps: 120,
    slBps: 60,
    holdBars: 60,
    coolBars: 5,
  },
  {
    name: "fast",
    symbols: ["NVDAX", "TSLAX"],
    dipBars: 3,
    thrBps: { NVDAX: 28, TSLAX: 28 },
    confirmFlatBar: true,
    sizeBps: 1500,
    tpBps: 120,
    slBps: 60,
    holdBars: 60,
    coolBars: 5,
  },
  {
    name: "mid",
    symbols: ["NVDAX", "TSLAX"],
    dipBars: 5,
    thrBps: { NVDAX: 28, TSLAX: 28 },
    confirmFlatBar: true,
    sizeBps: 1200,
    tpBps: 120,
    slBps: 60,
    holdBars: 60,
    coolBars: 5,
  },
  {
    name: "etf",
    symbols: ["QQQX", "SPYX"],
    dipBars: 5,
    thrBps: { QQQX: 12, SPYX: 10 },
    confirmFlatBar: true,
    sizeBps: 500,
    tpBps: 100,
    slBps: 50,
    holdBars: 90,
    coolBars: 5,
  },
];

// ---------------------------------------------------------------- types

interface FillMsg {
  client_id: string;
  symbol: string;
  side: string;
  status: string;
  reason: string | null;
  decided_bar: number;
  fill_bar: number;
  price: string;
  qty: string;
  notional_quote_units: string;
  fee_quote_units: string;
}

interface BarMsg {
  symbol: string;
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string | null;
  o_depth: string[];
  c_depth: string[];
}

interface OrderMsg {
  side: string;
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

interface SubPosition {
  qty: bigint;
  entry: bigint; // fill price of the lot
  bar: number; // fill_bar of the buy
  exiting: boolean; // a sell for this lot is already decided, awaiting its fill
}

// ---------------------------------------------------------------- state

const closes = new Map<string, bigint[]>(); // per symbol, oldest -> newest close
const subs = new Map<string, SubPosition>(); // key `${sleeveIndex}|${symbol}`
const lastCool = new Map<string, number>(); // key -> fill_bar of last filled buy
let orderCounter = 1;

function subKey(sleeveIndex: number, symbol: string): string {
  return `${sleeveIndex}|${symbol}`;
}

function latestClose(symbol: string): bigint | null {
  const h = closes.get(symbol);
  return h !== undefined && h.length > 0 ? h[h.length - 1] : null;
}

function closeBack(symbol: string, barsBack: number): bigint | null {
  const h = closes.get(symbol);
  if (h === undefined || h.length <= barsBack) return null;
  return h[h.length - 1 - barsBack];
}

// ---------------------------------------------------------------- fills

function applyFills(fills: FillMsg[], seq: number): void {
  for (const f of fills) {
    const parts = f.client_id.split("-");
    if (parts.length < 3) continue;
    const kind = parts[0];
    const sleeveIndex = Number(parts[1]);
    if (!Number.isInteger(sleeveIndex) || sleeveIndex < 0 || sleeveIndex >= SLEEVES.length) continue;
    const symbol = f.symbol;
    const key = subKey(sleeveIndex, symbol);
    if (kind === "b") {
      if (f.status !== "filled") continue; // rejected buy: sleeve stays flat
      const qty = BigInt(f.qty);
      const price = BigInt(f.price);
      if (qty <= 0n) continue;
      const prev = subs.get(key);
      if (prev !== undefined) {
        // Defensive blend; normally a sleeve holds at most one lot.
        const totalQty = prev.qty + qty;
        const entry = (prev.entry * prev.qty + price * qty) / totalQty;
        subs.set(key, { qty: totalQty, entry, bar: prev.bar, exiting: false });
      } else {
        // NOTE: fill.fill_bar is a millisecond bar time, not a batch seq,
        // so it must never be compared with seq. The lot's age and the
        // re-entry cooldown are counted from the batch seq in which this
        // fill was observed (the bar after the fill bar).
        subs.set(key, { qty, entry: price, bar: seq, exiting: false });
      }
      lastCool.set(key, seq);
    } else if (kind === "s") {
      const sub = subs.get(key);
      if (sub === undefined) continue;
      if (f.status === "filled") {
        const sold = BigInt(f.qty);
        const remaining = sub.qty - sold;
        if (remaining <= 0n) subs.delete(key);
        else subs.set(key, { qty: remaining, entry: sub.entry, bar: sub.bar, exiting: false });
      } else {
        // Rejected sell: allow a fresh exit decision on the next batch.
        subs.set(key, { qty: sub.qty, entry: sub.entry, bar: sub.bar, exiting: false });
      }
    }
  }
}

// ---------------------------------------------------------------- decisions

interface AccountMsg {
  cash_quote_units: string;
  positions: { symbol: string; qty: string; cost_quote_units: string }[];
  equity_quote_units: string;
}

function decide(
  seq: number,
  account: AccountMsg,
): OrderMsg[] {
  const orders: OrderMsg[] = [];
  const equity = BigInt(account.equity_quote_units);
  let cashLeft = BigInt(account.cash_quote_units);
  if (equity <= 0n) return orders;

  // Symbol value at latest close, from the authoritative account positions.
  const symbolValue = new Map<string, bigint>();
  for (const p of account.positions) {
    const close = latestClose(p.symbol);
    if (close === null) continue;
    symbolValue.set(p.symbol, (BigInt(p.qty) * close) / QTY_PRICE_DIVISOR);
  }

  // 1) Exits first: every sleeve lot past TP / SL / max hold is sold in full.
  for (let si = 0; si < SLEEVES.length; si++) {
    const sleeve = SLEEVES[si];
    for (const symbol of sleeve.symbols) {
      const key = subKey(si, symbol);
      const sub = subs.get(key);
      if (sub === undefined || sub.exiting) continue;
      const close = latestClose(symbol);
      if (close === null || sub.entry <= 0n) continue;
      const retBps = ((close - sub.entry) * BPS) / sub.entry;
      const age = seq - sub.bar;
      if (retBps >= BigInt(sleeve.tpBps) || retBps <= -BigInt(sleeve.slBps) || age >= sleeve.holdBars) {
        orders.push({
          side: "sell",
          client_id: `s-${si}-${symbol}-${orderCounter++}`,
          symbol,
          qty: sub.qty.toString(),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        subs.set(key, { qty: sub.qty, entry: sub.entry, bar: sub.bar, exiting: true });
      }
    }
  }

  // 2) Entries: one buy per flat sleeve whose dip fired this bar.
  for (let si = 0; si < SLEEVES.length; si++) {
    const sleeve = SLEEVES[si];
    for (const symbol of sleeve.symbols) {
      if (orders.length >= MAX_ORDERS_PER_BAR) return orders;
      const key = subKey(si, symbol);
      if (subs.has(key)) continue; // sleeve already holds this symbol
      const coolBar = lastCool.get(key);
      if (coolBar !== undefined && seq - coolBar < sleeve.coolBars) continue;
      const close = latestClose(symbol);
      const ref = closeBack(symbol, sleeve.dipBars);
      if (close === null || ref === null || ref <= 0n) continue;
      const dropBps = ((close - ref) * BPS) / ref;
      if (dropBps > -BigInt(sleeve.thrBps[symbol])) continue;
      if (sleeve.confirmFlatBar) {
        const prev = closeBack(symbol, 1);
        if (prev === null || close < prev) continue; // dip still falling: wait
      }
      // Size: fraction of equity, capped by the 50% symbol cap and by cash.
      const room =
        (MAX_WEIGHT_BPS * equity) / BPS - (symbolValue.get(symbol) ?? 0n);
      let size = (BigInt(sleeve.sizeBps) * equity) / BPS;
      if (size > room) size = room;
      if (size > cashLeft) size = cashLeft;
      if (size < MIN_NOTIONAL) continue;
      orders.push({
        side: "buy",
        client_id: `b-${si}-${symbol}-${orderCounter++}`,
        symbol,
        notional_quote_units: size.toString(),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      cashLeft -= size;
      symbolValue.set(symbol, (symbolValue.get(symbol) ?? 0n) + size);
    }
  }
  return orders;
}

// ---------------------------------------------------------------- wire loop

async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let warmupBars = 0;
  let seenHello = false;
  for await (const line of lines) {
    if (line.trim() === "") continue;
    const msg = JSON.parse(line) as Record<string, unknown>;
    if (msg.type === "hello") {
      seenHello = true;
      const hello = msg as unknown as { warmup_bars?: number };
      warmupBars = hello.warmup_bars ?? 0;
    } else if (msg.type === "batch") {
      if (!seenHello) throw new Error("batch before hello");
      const batch = msg as unknown as {
        seq: number;
        bars: BarMsg[];
        fills: FillMsg[];
        account: AccountMsg;
      };
      for (const b of batch.bars) {
        const h = closes.get(b.symbol) ?? [];
        h.push(BigInt(b.c));
        if (h.length > 16) h.shift();
        closes.set(b.symbol, h);
      }
      applyFills(batch.fills, batch.seq);
      let orders: OrderMsg[] = [];
      if (!(warmupBars > 0 && batch.seq < warmupBars)) {
        orders = decide(batch.seq, batch.account);
      }
      process.stdout.write(
        JSON.stringify({ type: "reply", seq: batch.seq, orders }) + "\n",
      );
    } else if (msg.type === "done") {
      return;
    } else {
      throw new Error(`unknown message type ${String(msg.type)}`);
    }
  }
  if (!seenHello) throw new Error("input ended before hello");
  throw new Error("input ended before done");
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});
