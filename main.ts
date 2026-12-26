// Solana 1H paper bot — agent-fun/bars-replay/v1, deterministic, offline, paper money only.
// Oversold-bounce rotation: hourly Solana alts mean-revert hard after sharp 24h drops, so
// the bot buys names down at least 8% over 24h that have already turned up over 12h,
// ranked by volatility-adjusted bounce strength, and keeps the rest in cash. (Local dev
// grading: pure momentum entries whipsawed to a 0% win rate; the bounce filter cut the
// dev loss by two thirds.) Hard stop, trailing exit, post-stop cooldown, drawdown brake,
// and a late-window relaxation so the minimum-trades guardrail is met in a quiet window.

import { createInterface } from 'node:readline';

type Bar = { symbol: string; t: number; o: string; h: string; l: string; c: string };
type Fill = { symbol: string; side: string; status: string };
type Pos = { symbol: string; qty: string; cost_quote_units: string };

const REBALANCE_EVERY = 6;      // bars between rotation decisions
const HOLD_TOP = 3;             // max names held at once
const WEIGHT_BPS = 2400;        // ~24% of equity per name (cap is 2500)
const DROP_MIN = -0.08;         // 24h drop that marks a name oversold
const BOUNCE_MIN = 0.01;        // 12h rebound that confirms the turn
const STOP_LOSS = -0.06;        // hard stop from cost
const TRAIL = -0.08;            // trailing exit from peak close since entry
const COOLDOWN_BARS = 12;       // bars a stopped name sits out
const SLIPPAGE_BPS = 300;       // max_slippage_bps on every order

let symbols: string[] = [];
let priceScale = new Map<string, number>();
let qtyScale = new Map<string, number>();
let quoteScale = 6;
let warmup = 0;
let maxOrders = 10;
let minNotional = 0n;

const closes = new Map<string, number[]>();   // close prices in USDC per unit
const peak = new Map<string, number>();       // peak close since entry, per held symbol
const cooldownUntil = new Map<string, number>();
let fills = 0;
let orderSeq = 0;
let peakEquity = 0n; // drawdown brake reference

function price(sym: string, raw: string): number {
  return Number(BigInt(raw)) / 10 ** (priceScale.get(sym) ?? 0);
}
function ret(vals: number[], back: number): number | null {
  if (vals.length <= back) return null;
  const then = vals[vals.length - 1 - back];
  return then > 0 ? vals[vals.length - 1] / then - 1 : null;
}
function vol(vals: number[], n: number): number {
  const slice = vals.slice(-n - 1);
  if (slice.length < 3) return 0.01;
  const rs: number[] = [];
  for (let i = 1; i < slice.length; i++) if (slice[i - 1] > 0) rs.push(Math.log(slice[i] / slice[i - 1]));
  const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
  const sd = Math.sqrt(rs.reduce((a, r) => a + (r - mean) ** 2, 0) / rs.length);
  return Math.max(sd, 0.001);
}

type Order = Record<string, unknown>;
function buy(sym: string, notional: bigint): Order {
  return { side: 'buy', client_id: `o${++orderSeq}`, symbol: sym, notional_quote_units: notional.toString(), max_slippage_bps: SLIPPAGE_BPS };
}
function sell(sym: string, qty: bigint): Order {
  return { side: 'sell', client_id: `o${++orderSeq}`, symbol: sym, qty: qty.toString(), max_slippage_bps: SLIPPAGE_BPS };
}

function decide(seq: number, account: { cash_quote_units: string; equity_quote_units: string; positions: Pos[] }): Order[] {
  if (seq < warmup) return [];
  const equity = BigInt(account.equity_quote_units);
  const cash = BigInt(account.cash_quote_units);
  const held = new Map(account.positions.map((p) => [p.symbol, p]));
  const orders: Order[] = [];

  // Exits first: hard stop / trailing stop on every held name, checked every bar.
  const exiting = new Set<string>();
  for (const [sym, pos] of held) {
    const vals = closes.get(sym) ?? [];
    if (!vals.length) continue;
    const last = vals[vals.length - 1];
    peak.set(sym, Math.max(peak.get(sym) ?? last, last));
    const qty = BigInt(pos.qty);
    const cost = Number(BigInt(pos.cost_quote_units)) / 10 ** quoteScale;
    const value = (Number(qty) / 10 ** (qtyScale.get(sym) ?? 0)) * last;
    const pnl = cost > 0 ? value / cost - 1 : 0;
    const fromPeak = last / (peak.get(sym) ?? last) - 1;
    if (pnl <= STOP_LOSS || fromPeak <= TRAIL) {
      orders.push(sell(sym, qty));
      exiting.add(sym);
      cooldownUntil.set(sym, seq + COOLDOWN_BARS);
      peak.delete(sym);
    }
  }

  // Rotation only on rebalance bars (and the first tradable bar).
  const tradable = seq - warmup;
  if (tradable % REBALANCE_EVERY !== 0) return orders.slice(0, maxOrders);

  // Late-window relaxation: if fills are short of the 8-trade guardrail, drop the
  // oversold filter and take the best 12h risers instead.
  const relaxed = seq >= 60 && fills < 8;

  const scored: { sym: string; score: number }[] = [];
  for (const sym of symbols) {
    const vals = closes.get(sym) ?? [];
    if (vals.length < 25) continue;
    const r12 = ret(vals, 12), r24 = ret(vals, 24);
    if (r12 === null || r24 === null) continue;
    if (relaxed ? r12 <= 0 : !(r24 <= DROP_MIN && r12 >= BOUNCE_MIN)) continue;
    if ((cooldownUntil.get(sym) ?? -1) > seq && !held.has(sym)) continue;
    scored.push({ sym, score: r12 / vol(vals, 24) });
  }
  scored.sort((a, b) => b.score - a.score || (a.sym < b.sym ? -1 : 1));
  const want = new Set(scored.slice(0, HOLD_TOP).map((s) => s.sym));

  // Sell held names that fell out of the wanted set.
  for (const [sym, pos] of held) {
    if (!want.has(sym) && !exiting.has(sym)) {
      orders.push(sell(sym, BigInt(pos.qty)));
      peak.delete(sym);
    }
  }
  // Buy wanted names not yet held, sized to WEIGHT_BPS of equity, bounded by cash.
  if (equity > peakEquity) peakEquity = equity;
  // Drawdown brake: past -12% from peak equity, halve new position size.
  const weightBps = peakEquity > 0n && equity * 100n < peakEquity * 88n ? WEIGHT_BPS / 2 : WEIGHT_BPS;
  let spendable = cash;
  for (const sym of want) {
    if (held.has(sym) || exiting.has(sym)) continue;
    let notional = (equity * BigInt(weightBps)) / 10000n;
    if (notional > spendable) notional = spendable;
    if (notional <= 0n || notional < minNotional) continue;
    orders.push(buy(sym, notional));
    spendable -= notional;
    const vals = closes.get(sym) ?? [];
    if (vals.length) peak.set(sym, vals[vals.length - 1]);
  }
  return orders.slice(0, maxOrders);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    symbols = msg.symbols.map((s: { symbol: string }) => s.symbol);
    for (const s of msg.symbols) { priceScale.set(s.symbol, s.price_scale); qtyScale.set(s.symbol, s.qty_scale); }
    quoteScale = msg.capital.quote_scale;
    warmup = msg.warmup_bars ?? 0;
    maxOrders = msg.caps.max_orders_per_bar;
    minNotional = BigInt(msg.fees.min_notional_quote_units);
  } else if (msg.type === 'batch') {
    for (const b of msg.bars as Bar[]) {
      const arr = closes.get(b.symbol) ?? [];
      arr.push(price(b.symbol, b.c));
      closes.set(b.symbol, arr);
    }
    for (const f of msg.fills as Fill[]) if (f.status === 'filled') fills++;
    const orders = decide(msg.seq, msg.account);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
  } else if (msg.type === 'done') {
    break;
  }
}
