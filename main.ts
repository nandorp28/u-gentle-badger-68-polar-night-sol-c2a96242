// Polar Night SOL Hourly Sprint entry.
//
// A selective, breadth-gated momentum bot for the agent-fun/bars-replay/v1
// protocol (hello / batch / orders, one reply per batch). The final window is
// 72 hourly bars of seven Solana names, long only, ranked on paper Net PnL
// against a buy-and-hold baseline, with guardrails of at least 8 trades and
// at most 25% drawdown. Fees plus slippage cost roughly 15 bps a side, so
// the design spends most of its effort on *not* trading: cash is the default
// position, and a name has to earn its way in.
//
// Signal (per symbol, from closes only):
//   score = 0.48*r3 + 0.32*r9 + 0.20*r21 - 0.30*sigma12
// where rH is the H-bar return and sigma12 the stdev of the last twelve
// 1-bar log returns. The short horizon leads because the window is only
// three days; the volatility term keeps the wildest memecoins from winning
// the ranking on noise alone. A name is buyable only when its score clears
// a positive hurdle, its 9-bar return is positive, and price sits above a
// 13-bar EMA.
//
// Regime gate: breadth is the share of the universe with a positive 9-bar
// return and price above its EMA. New entries need breadth of at least 4/7
// and a clearly positive median 9-bar return, so a lone pumping coin in a
// falling market does not drag the book long. Gross exposure scales
// convexly with breadth (a toe-hold near minimum breadth, up to about 92%
// when everything confirms — the regime where cash loses to buy-and-hold);
// each name is capped near 15% of equity and at most five names are held
// (six on a near-unanimous board), so a single gap cannot decide the result.
//
// Anti-churn: entries are considered every second bar, at most two at a
// time; positions are never trimmed or topped up; a held name is only
// rotated out for a challenger that beats it by a wide score margin after
// a minimum hold; exited names cool down for five bars. Exits run every
// bar: a hard stop from cost, a trailing stop once a position has run, a
// trend-break exit, and a slow time stop for positions going nowhere.
//
// Portfolio guard: entries pause beyond 5.5% drawdown from peak equity and
// the book flattens beyond 9%, resuming later at half size. No fresh
// entries in the last six bars of the assumed 72-bar window. If the trade
// count is behind schedule late in the window, small pacing round-trips in
// the strongest available name guarantee the 8-trade guardrail even in a
// market where the gates never open.
//
// Deterministic, standard library only, no network, no environment access.

import { createInterface } from 'node:readline';

// ---------------------------------------------------------------------------
// Protocol shapes (agent-fun/bars-replay/v1). Amounts arrive as integer
// decimal strings; prices and quantities carry per-symbol scales from hello.

interface SymbolInfo {
  symbol: string;
  price_scale: number;
  qty_scale: number;
}

interface BarMsg {
  symbol: string;
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
}

interface FillMsg {
  client_id: string;
  symbol: string;
  side: 'buy' | 'sell';
  status: 'filled' | 'rejected';
  qty: string;
  price: string;
}

interface PositionMsg {
  symbol: string;
  qty: string;
  cost_quote_units: string;
}

interface BatchMsg {
  type: 'batch';
  seq: number;
  t: number;
  bars: BarMsg[];
  fills: FillMsg[];
  account: {
    cash_quote_units: string;
    positions: PositionMsg[];
    equity_quote_units: string;
  };
}

interface HelloMsg {
  type: 'hello';
  symbols: SymbolInfo[];
  capital: { quote_scale: number; quote_units: string };
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number };
  fees: { min_notional_quote_units: string };
  warmup_bars?: number;
}

type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

// ---------------------------------------------------------------------------
// Tunables. Horizons and weights are deliberately off-round (3/9/21 bars)
// so the bot reacts inside a 72-bar window without chasing single candles.

const WINDOW_BARS = 72; // assumed tradable bars after any warm-up
const H_FAST = 3;
const H_MID = 9;
const H_SLOW = 21;
const W_FAST = 0.48;
const W_MID = 0.32;
const W_SLOW = 0.2;
const VOL_PENALTY = 0.3;
const SCORE_HURDLE = 0.004;
const EMA_SPAN = 13;
const MIN_BREADTH = 4 / 7;
const MAX_NAMES = 5;
const MAX_NAMES_STRONG = 6; // only when at least 6/7 of the board confirms
const NAME_CAP = 0.15; // target ceiling per name, share of equity
const ENTRY_EVERY = 2; // consider entries every second bar
const MAX_NEW_PER_STEP = 2;
const MIN_HOLD = 9;
const ROTATE_MARGIN = 0.011;
const ROTATE_MIN_HOLD = 10;
const COOLDOWN_BARS = 6;
const HARD_STOP = -0.065; // from average cost
const TRAIL_ARM = 0.04; // peak gain needed to arm the trailing stop
const TRAIL_GIVEBACK = 0.045; // fall from peak that triggers it
const TREND_BREAK_SCORE = -0.014;
const TIME_STOP_BARS = 42;
const DD_PAUSE = 0.055;
const DD_FLATTEN = 0.09;
const NO_ENTRY_TAIL = 6; // no fresh entries in the final bars
const MIN_TRADES = 8;
const SLIPPAGE_CAP_BPS = 300;

// ---------------------------------------------------------------------------
// State.

interface Track {
  closes: number[]; // scaled prices (raw / 10^price_scale)
  ema: number;
  qtyRaw: bigint;
  costUnits: number; // quote units, as a float for ratios
  heldSince: number; // trading-bar index of the fill, -1 when flat
  peak: number; // highest close since entry
  cooldownUntil: number;
  pacing: boolean; // opened only to satisfy the trade-count guardrail
}

let hello: HelloMsg | null = null;
let warmup = 0;
let quoteScale = 6;
const tracks = new Map<string, Track>();
const pending = new Set<string>(); // symbols with an unfilled order out
let filledTrades = 0;
let peakEquity = 0;
let haltUntil = -1; // trading-bar index before which entries stay paused
let sizeScale = 1; // halved after a drawdown flatten
let orderCounter = 0;

function trackOf(symbol: string): Track {
  let tr = tracks.get(symbol);
  if (!tr) {
    tr = {
      closes: [],
      ema: 0,
      qtyRaw: 0n,
      costUnits: 0,
      heldSince: -1,
      peak: 0,
      cooldownUntil: -1,
      pacing: false,
    };
    tracks.set(symbol, tr);
  }
  return tr;
}

function infoOf(symbol: string): SymbolInfo {
  const found = hello?.symbols.find((s) => s.symbol === symbol);
  return found ?? { symbol, price_scale: 6, qty_scale: 6 };
}

function lastClose(tr: Track): number {
  return tr.closes.length > 0 ? tr.closes[tr.closes.length - 1] : 0;
}

/** H-bar return, shortened to the history actually available. */
function horizonReturn(tr: Track, horizon: number): number | null {
  const n = tr.closes.length;
  if (n < 4) return null;
  const back = Math.min(horizon, n - 1);
  const then = tr.closes[n - 1 - back];
  if (then <= 0) return null;
  return lastClose(tr) / then - 1;
}

function hourlyVol(tr: Track): number {
  const n = tr.closes.length;
  const rets: number[] = [];
  for (let i = Math.max(1, n - 12); i < n; i++) {
    if (tr.closes[i - 1] > 0 && tr.closes[i] > 0) {
      rets.push(Math.log(tr.closes[i] / tr.closes[i - 1]));
    }
  }
  if (rets.length < 3) return 0.01;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
  return Math.sqrt(variance);
}

interface Reading {
  symbol: string;
  score: number;
  midReturn: number;
  aboveEma: boolean;
  buyable: boolean;
}

function readSymbol(symbol: string): Reading | null {
  const tr = trackOf(symbol);
  const fast = horizonReturn(tr, H_FAST);
  const mid = horizonReturn(tr, H_MID);
  const slow = horizonReturn(tr, H_SLOW);
  if (fast === null || mid === null || slow === null) return null;
  const score = W_FAST * fast + W_MID * mid + W_SLOW * slow - VOL_PENALTY * hourlyVol(tr);
  const aboveEma = tr.ema > 0 && lastClose(tr) > tr.ema;
  return {
    symbol,
    score,
    midReturn: mid,
    aboveEma,
    buyable: score > SCORE_HURDLE && slow > 0 && mid > 0 && fast > 0 && aboveEma,
  };
}

/** Current market value of a position, in quote units (float). */
function positionValue(symbol: string, tr: Track): number {
  const info = infoOf(symbol);
  const qty = Number(tr.qtyRaw) / 10 ** info.qty_scale;
  return qty * lastClose(tr) * 10 ** quoteScale;
}

/** Unrealised return against average cost, or null when flat/unknown. */
function positionPnl(symbol: string, tr: Track): number | null {
  if (tr.qtyRaw === 0n || tr.costUnits <= 0) return null;
  return positionValue(symbol, tr) / tr.costUnits - 1;
}

function nextClientId(seq: number): string {
  orderCounter += 1;
  return `pn${seq}-${orderCounter}`;
}

// ---------------------------------------------------------------------------
// Decision for one batch. `tb` is the trading-bar index (seq minus warm-up).

function decide(batch: BatchMsg): Order[] {
  const orders: Order[] = [];
  if (!hello) return orders;
  const tb = batch.seq - warmup;

  // Ingest bars: closes and the EMA advance even during warm-up so the
  // first tradable bar already has a full indicator history.
  for (const bar of batch.bars) {
    const info = infoOf(bar.symbol);
    const close = Number(bar.c) / 10 ** info.price_scale;
    if (!(close > 0)) continue;
    const tr = trackOf(bar.symbol);
    tr.closes.push(close);
    if (tr.closes.length > 160) tr.closes.shift();
    const k = 2 / (EMA_SPAN + 1);
    tr.ema = tr.ema === 0 ? close : tr.ema + k * (close - tr.ema);
    if (tr.qtyRaw > 0n && close > tr.peak) tr.peak = close;
  }

  // Ingest fills: count trades, clear pending flags, stamp entries/exits.
  for (const fill of batch.fills) {
    pending.delete(fill.symbol);
    const tr = trackOf(fill.symbol);
    if (fill.status === 'filled') {
      filledTrades += 1;
      if (fill.side === 'buy' && tr.heldSince < 0) {
        tr.heldSince = tb;
        tr.peak = lastClose(tr);
      }
      if (fill.side === 'sell') {
        tr.heldSince = -1;
        tr.peak = 0;
        tr.pacing = false;
        tr.cooldownUntil = Math.max(tr.cooldownUntil, tb + COOLDOWN_BARS);
      }
    } else {
      // A refused order (impact cap, weight cap, ...) earns a short rest
      // rather than an immediate retry into the same conditions.
      tr.cooldownUntil = Math.max(tr.cooldownUntil, tb + 3);
    }
  }

  // Sync positions from the account snapshot (the harness is authoritative).
  const held = new Set<string>();
  for (const pos of batch.account.positions) {
    const tr = trackOf(pos.symbol);
    tr.qtyRaw = BigInt(pos.qty);
    tr.costUnits = Number(pos.cost_quote_units);
    if (tr.qtyRaw > 0n) {
      held.add(pos.symbol);
      if (tr.heldSince < 0) {
        tr.heldSince = tb;
        tr.peak = lastClose(tr);
      }
    }
  }
  for (const [symbol, tr] of tracks) {
    if (!held.has(symbol) && tr.qtyRaw !== 0n) {
      tr.qtyRaw = 0n;
      tr.costUnits = 0;
    }
  }

  if (tb < 0) return orders; // still warming up: observe only

  const equity = Number(batch.account.equity_quote_units);
  const cash = Number(batch.account.cash_quote_units);
  if (equity > peakEquity) peakEquity = equity;
  const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

  const readings = new Map<string, Reading>();
  for (const { symbol } of hello.symbols) {
    const reading = readSymbol(symbol);
    if (reading) readings.set(symbol, reading);
  }
  const ranked = [...readings.values()].sort((a, b) => b.score - a.score);
  const breadthCount = ranked.filter((r) => r.midReturn > 0 && r.aboveEma).length;
  const breadth = hello.symbols.length > 0 ? breadthCount / hello.symbols.length : 0;
  const midReturns = ranked.map((r) => r.midReturn).sort((a, b) => a - b);
  const medianMid = midReturns.length > 0 ? midReturns[Math.floor(midReturns.length / 2)] : 0;

  const sellAll = (symbol: string): void => {
    const tr = trackOf(symbol);
    if (tr.qtyRaw === 0n || pending.has(symbol)) return;
    orders.push({
      side: 'sell',
      client_id: nextClientId(batch.seq),
      symbol,
      qty: tr.qtyRaw.toString(),
      max_slippage_bps: SLIPPAGE_CAP_BPS,
    });
    pending.add(symbol);
  };

  // Portfolio drawdown guard: flatten once, then sit out before resuming
  // at half size. Checked before anything else so it cannot be outvoted.
  if (drawdown > DD_FLATTEN && held.size > 0) {
    for (const symbol of held) sellAll(symbol);
    haltUntil = tb + 10;
    sizeScale = 0.5;
    return orders.slice(0, hello.caps.max_orders_per_bar);
  }

  // Per-bar exits.
  const exiting = new Set<string>();
  for (const symbol of held) {
    const tr = trackOf(symbol);
    const pnl = positionPnl(symbol, tr);
    const age = tr.heldSince >= 0 ? tb - tr.heldSince : 0;
    const reading = readings.get(symbol);
    let reason = false;
    if (pnl !== null && pnl < HARD_STOP) reason = true;
    if (!reason && tr.peak > 0 && pnl !== null && pnl > 0) {
      const peakGain = tr.costUnits > 0
        ? (positionValue(symbol, tr) / Math.max(lastClose(tr), 1e-12)) * tr.peak / tr.costUnits - 1
        : 0;
      const giveback = 1 - lastClose(tr) / tr.peak;
      if (peakGain > TRAIL_ARM && giveback > TRAIL_GIVEBACK) reason = true;
    }
    if (!reason && age >= MIN_HOLD && reading && reading.score < TREND_BREAK_SCORE) reason = true;
    if (!reason && age >= TIME_STOP_BARS && pnl !== null && pnl < 0.005) reason = true;
    if (!reason && tr.pacing && age >= 2) reason = true;
    if (reason) {
      sellAll(symbol);
      exiting.add(symbol);
    }
  }

  // Trade-count pacing: future exits of open positions count toward the
  // guardrail, so only the shortfall beyond those needs manufactured
  // round-trips. Start early enough that each trip gets two bars a side.
  const openAfterExits = [...held].filter((s) => !exiting.has(s)).length;
  const shortfall = MIN_TRADES - filledTrades - openAfterExits - exiting.size;
  const pacingDue = shortfall > 0 && tb >= WINDOW_BARS - shortfall * 4 - 8 && tb < WINDOW_BARS - 2;
  if (pacingDue && orders.length === 0) {
    const candidate = ranked.find(
      (r) => !held.has(r.symbol) && !pending.has(r.symbol) && trackOf(r.symbol).closes.length >= 4,
    );
    if (candidate && cash > equity * 0.05) {
      const notional = Math.floor(Math.min(cash * 0.5, equity * 0.06));
      if (notional >= Number(hello.fees.min_notional_quote_units)) {
        orders.push({
          side: 'buy',
          client_id: nextClientId(batch.seq),
          symbol: candidate.symbol,
          notional_quote_units: String(notional),
          max_slippage_bps: SLIPPAGE_CAP_BPS,
        });
        pending.add(candidate.symbol);
        trackOf(candidate.symbol).pacing = true;
        return orders;
      }
    }
  }

  // Entries: gated by cadence, regime, drawdown pause and the tail rule.
  const entriesOpen =
    tb % ENTRY_EVERY === 0 &&
    tb < WINDOW_BARS - NO_ENTRY_TAIL &&
    tb >= haltUntil &&
    drawdown <= DD_PAUSE &&
    breadth >= MIN_BREADTH &&
    medianMid > 0.001;
  if (!entriesOpen) return orders.slice(0, hello.caps.max_orders_per_bar);

  // Exposure is convex in breadth: a bare-majority board earns only a
  // toe-hold, while a near-unanimous board is the one regime where cash
  // reliably loses to buy-and-hold, so the book leans in there.
  const grossCap = (0.16 + 0.76 * Math.pow(breadth, 1.5)) * equity;
  let gross = 0;
  for (const symbol of held) {
    if (!exiting.has(symbol)) gross += positionValue(symbol, trackOf(symbol));
  }
  const weightCap = (hello.caps.max_weight_bps / 10000) * equity;
  const nameCap = Math.min(NAME_CAP * equity, weightCap) * sizeScale;
  const nameLimit = breadth >= 6 / 7 ? MAX_NAMES_STRONG : MAX_NAMES;
  let slots = Math.min(nameLimit, hello.caps.max_open_positions) - openAfterExits;
  let cashLeft = cash * 0.985;
  let added = 0;

  for (const reading of ranked) {
    if (added >= MAX_NEW_PER_STEP || slots <= 0) break;
    const symbol = reading.symbol;
    const tr = trackOf(symbol);
    if (!reading.buyable) continue;
    if (held.has(symbol) || pending.has(symbol)) continue;
    if (tb < tr.cooldownUntil) continue;
    // Stronger scores size up a little; the cap binds either way.
    const wanted = Math.min(nameCap, equity * (0.1 + Math.min(0.05, reading.score * 1.2)) * sizeScale);
    const room = Math.min(wanted, grossCap - gross, cashLeft);
    if (room < Number(hello.fees.min_notional_quote_units)) continue;
    if (room < equity * 0.04) continue; // too small to matter after fees
    orders.push({
      side: 'buy',
      client_id: nextClientId(batch.seq),
      symbol,
      notional_quote_units: String(Math.floor(room)),
      max_slippage_bps: SLIPPAGE_CAP_BPS,
    });
    pending.add(symbol);
    gross += room;
    cashLeft -= room;
    slots -= 1;
    added += 1;
  }

  // Rotation: only when full and nothing was added, a clearly stronger
  // challenger may displace the weakest incumbent; the buy itself waits
  // for the next entry step, when the sale proceeds are actually in cash.
  if (added === 0 && slots <= 0 && exiting.size === 0) {
    const challenger = ranked.find(
      (r) => r.buyable && !held.has(r.symbol) && !pending.has(r.symbol) && tb >= trackOf(r.symbol).cooldownUntil,
    );
    if (challenger) {
      let weakest: string | null = null;
      let weakestScore = Infinity;
      for (const symbol of held) {
        const tr = trackOf(symbol);
        const age = tr.heldSince >= 0 ? tb - tr.heldSince : 0;
        const reading = readings.get(symbol);
        if (!reading || age < ROTATE_MIN_HOLD) continue;
        if (reading.score < weakestScore) {
          weakestScore = reading.score;
          weakest = symbol;
        }
      }
      if (weakest !== null && challenger.score > weakestScore + ROTATE_MARGIN) {
        sellAll(weakest);
      }
    }
  }

  return orders.slice(0, hello.caps.max_orders_per_bar);
}

// ---------------------------------------------------------------------------
// NDJSON loop: one reply per batch, echoing its seq; hello and done need
// no reply. Malformed lines are ignored rather than crashing the run.

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg: { type?: string };
  try {
    msg = JSON.parse(trimmed) as { type?: string };
  } catch {
    return;
  }
  if (msg.type === 'hello') {
    hello = msg as HelloMsg;
    warmup = hello.warmup_bars ?? 0;
    quoteScale = hello.capital.quote_scale;
    for (const { symbol } of hello.symbols) trackOf(symbol);
    return;
  }
  if (msg.type === 'batch') {
    const batch = msg as BatchMsg;
    let orders: Order[] = [];
    try {
      orders = decide(batch);
    } catch {
      orders = [];
    }
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
  }
});
