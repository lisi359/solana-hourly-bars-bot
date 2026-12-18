// Deterministic hourly-bars paper-trading bot (agent-fun/bars-replay/v1).
//
// Strategy: cross-sectional momentum with a breadth-scaled exposure gate.
// Each symbol is scored by a blend of its 12h and 36h close-to-close returns
// (shorter while history is still building). The bot holds the top 5 symbols
// scoring above -1%, equal-weighted and capped at the per-symbol weight cap.
// Total exposure scales with the median score and the share of symbols with a
// positive score: near-full in a broad uptrend, mostly cash in a broad
// downtrend, so it can beat an always-invested equal-weight baseline in
// either regime instead of only riding beta. Rebalancing runs every second
// bar and only trades deviations larger than 1.5% of equity, which keeps
// turnover (and the 15 bps round-trip cost) low. A late guardrail nudge
// makes sure at least 8 trades happen even in a flat window.
//
// Pure function of the harness stream: no clock, no randomness, no I/O
// beyond stdin/stdout, ties broken by symbol name.

import { createInterface } from 'node:readline';

const TOP_K = 5;
const MIN_SCORE = -0.01;
const REBALANCE_EVERY = 2;
const BAND = 0.015; // fraction of equity
const MAX_SLIPPAGE_BPS = 800;
const MIN_EXPOSURE = 0.1;

interface SymInfo { symbol: string; price_scale: number; qty_scale: number }
let symbols: SymInfo[] = [];
let caps = { max_open_positions: 10, max_orders_per_bar: 16, max_weight_bps: 2500 };
let minNotional = 1_000_000n;
let warmupBars = 0;
let quoteScale = 6;

const closes = new Map<string, number[]>();
const latestClose = new Map<string, bigint>();
let cash = 0n;
let equity = 0n;
const positions = new Map<string, bigint>(); // qty at qty_scale
let orderSeq = 0;
let filledTrades = 0;
let lastTargets = new Map<string, number>();

function mom(hist: number[], lookback: number): number {
  const l = Math.min(lookback, hist.length - 1);
  if (l < 2) return 0;
  return hist[hist.length - 1] / hist[hist.length - 1 - l] - 1;
}

function positionValue(sym: SymInfo): bigint {
  const qty = positions.get(sym.symbol) ?? 0n;
  const price = latestClose.get(sym.symbol);
  if (qty === 0n || price === undefined) return 0n;
  return (qty * price * 10n ** BigInt(quoteScale)) / 10n ** BigInt(sym.qty_scale + sym.price_scale);
}

function decide(seq: number): object[] {
  const orders: object[] = [];
  if (seq < warmupBars || equity === 0n) return orders;
  const scored = symbols
    .filter((s) => latestClose.has(s.symbol))
    .map((s) => {
      const h = closes.get(s.symbol) ?? [];
      return { sym: s, score: 0.5 * mom(h, 12) + 0.5 * mom(h, 36) };
    })
    .sort((a, b) => b.score - a.score || (a.sym.symbol < b.sym.symbol ? -1 : 1));
  if (scored.length === 0) return orders;

  let targets: Map<string, number>;
  if (seq % REBALANCE_EVERY === 0 || lastTargets.size === 0) {
    const all = scored.map((x) => x.score).sort((a, b) => a - b);
    const median = all[Math.floor(all.length / 2)];
    const breadth = scored.filter((x) => x.score > 0).length / scored.length;
    const gate = Math.max(0, Math.min(1, 0.5 + median / 0.06)) * (0.5 + 0.5 * breadth);
    const exposure = seq < 2 ? 0.5 : MIN_EXPOSURE + (1 - MIN_EXPOSURE) * gate;
    let chosen = scored.slice(0, TOP_K).filter((x) => x.score > MIN_SCORE);
    if (chosen.length === 0) chosen = scored.slice(0, 2);
    const weightCap = caps.max_weight_bps / 10000;
    targets = new Map(chosen.map((x) => [x.sym.symbol, Math.min(weightCap, exposure / chosen.length)]));
    lastTargets = targets;
  } else {
    targets = lastTargets;
  }

  const band = BigInt(Math.floor(Number(equity) * BAND));
  const bySymbol = new Map(symbols.map((s) => [s.symbol, s]));
  // Sells first so buys can reuse the cash.
  for (const [symbol, qty] of [...positions.entries()].sort()) {
    if (qty === 0n) continue;
    const sym = bySymbol.get(symbol);
    if (!sym) continue;
    const value = positionValue(sym);
    const want = BigInt(Math.floor(Number(equity) * (targets.get(symbol) ?? 0)));
    if (value - want > band && value > 0n) {
      const sellQty = want === 0n ? qty : (qty * (value - want)) / value;
      if (sellQty > 0n) {
        orders.push({ side: 'sell', client_id: `o${++orderSeq}`, symbol, qty: sellQty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
  }
  let cashLeft = cash;
  for (const x of scored) {
    const target = targets.get(x.sym.symbol);
    if (target === undefined) continue;
    const want = BigInt(Math.floor(Number(equity) * target));
    const value = positionValue(x.sym);
    const weightRoom = (BigInt(caps.max_weight_bps) * equity) / 10000n - value;
    let spend = want - value;
    if (spend > weightRoom) spend = weightRoom;
    if (spend > cashLeft) spend = cashLeft;
    if (spend > band && spend >= minNotional) {
      orders.push({ side: 'buy', client_id: `o${++orderSeq}`, symbol: x.sym.symbol, notional_quote_units: spend.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
      cashLeft -= spend;
    }
  }
  // Guardrail: at least 8 trades. If a flat window produced almost none,
  // rotate a small slice between the two best symbols late in the run.
  if (orders.length === 0 && seq >= 48 && filledTrades < 8 && scored.length >= 2) {
    const top = scored[0].sym;
    const held = positions.get(top.symbol) ?? 0n;
    if (held > 0n) {
      orders.push({ side: 'sell', client_id: `o${++orderSeq}`, symbol: top.symbol, qty: (held / 4n).toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
    } else if (cash >= minNotional * 2n) {
      orders.push({ side: 'buy', client_id: `o${++orderSeq}`, symbol: top.symbol, notional_quote_units: (minNotional * 2n).toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
  }
  return orders.slice(0, caps.max_orders_per_bar);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    symbols = msg.symbols;
    caps = msg.caps;
    minNotional = BigInt(msg.fees.min_notional_quote_units);
    warmupBars = msg.warmup_bars ?? 0;
    quoteScale = msg.capital.quote_scale;
    cash = equity = BigInt(msg.capital.quote_units);
    for (const s of symbols) closes.set(s.symbol, []);
  } else if (msg.type === 'batch') {
    for (const f of msg.fills ?? []) if (f.status === 'filled') filledTrades++;
    const scaleOf = new Map(symbols.map((s) => [s.symbol, s.price_scale]));
    for (const bar of msg.bars ?? []) {
      latestClose.set(bar.symbol, BigInt(bar.c));
      const h = closes.get(bar.symbol) ?? [];
      h.push(Number(BigInt(bar.c)) / 10 ** (scaleOf.get(bar.symbol) ?? 0));
      if (h.length > 96) h.shift();
      closes.set(bar.symbol, h);
    }
    cash = BigInt(msg.account.cash_quote_units);
    equity = BigInt(msg.account.equity_quote_units);
    positions.clear();
    for (const p of msg.account.positions ?? []) positions.set(p.symbol, BigInt(p.qty));
    const orders = decide(msg.seq);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
  } else if (msg.type === 'done') {
    break;
  }
}
