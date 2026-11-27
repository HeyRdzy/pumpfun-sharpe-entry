// pumpfun-sharpe: a paper-trading bot for the pump.fun bonding-curve
// replay (agent-fun/replay/v2), built to maximise HOURLY SHARPE, not PnL.
//
// The tape is hostile: most new coins die (median coin ends ~29% below its
// early price) while only ~27% ever spike +50%. A bot that chases the spikes
// with big stakes and wide stops bleeds on the other 73%. So this bot does
// the opposite of a moonshot hunter:
//
//   * Small fixed stake (0.05 SOL) and ONE buy per coin, no pyramiding.
//   * Entry only on a confirmed 2-minute uptrend with broad buy flow
//     (net buys, several buyers, price near its window high) — never on
//     a single-trade spike, never on a coin that already ran 2x in-window.
//   * Bank winners EARLY: take-profit +25%. Letting winners ride to +50%
//     gives the tape time to reverse; +25% is where the sprint bot's
//     research showed gains actually survive.
//   * Cut losers FAST: hard stop -10% (half the sprint bot's -20%), plus a
//     fade exit when buy flow turns negative while underwater, plus a
//     trailing stop that arms at +15% and gives back at most 8%.
//   * Recycle capital: 900-slot max hold so a flat coin frees its slot.
//   * Tiny 0.02 SOL probe round trips pace the 20-coin guardrail when the
//     momentum signal goes quiet.
//
// Sharpe = mean hourly return / std of hourly returns. Every rule above
// serves the denominator as much as the numerator: small stakes cap the
// size of any one loss, early exits cap drawdown, and steady small wins
// beat one lucky moonshot followed by five losers.
//
// Deterministic by construction: no clock, no randomness, iteration only
// over insertion-ordered maps fed by the batch stream. The hello, batch
// and done messages arrive on stdin; the bot answers each batch with one
// reply echoing its seq and the orders for that batch.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
// Curve fee on both sides of a bonding-curve trade: 95bps protocol +
// 30bps creator = 1.25%.
const FEE = 0.0125;

// ---- entry: 2-minute trend with broad buy flow ----
const LOOKBACK = 300; // slots
const NET_BUY_MIN = 2.0; // SOL of net buys (buys minus sells) in LOOKBACK
const BUYS_MIN = 4; // buy trades in LOOKBACK
const BUYERS_MIN = 5; // distinct buying wallets in LOOKBACK
const RISE_MIN = 0.12; // price up at least this much over LOOKBACK
const RISE_MAX = 1.5; // skip coins that already ran this far in-window
const HIGH_FRAC = 0.9; // price now at least this share of the window high
const RESERVE_MIN = 5; // real SOL reserves at entry, lower bound
const RESERVE_MAX = 60; // real SOL reserves at entry, upper bound
const AGE_MIN = 500; // slots since CreateEvent before an entry is allowed

// ---- sizing / exits ----
const STAKE = 0.05; // SOL per position
const MIN_BUY = 0.015; // smallest buy worth sending
const TP = 0.25; // take profit: value >= cost * (1 + TP)
const SL = 0.1; // stop loss: value <= cost * (1 - SL)
const TRAIL_ARM = 0.15; // trailing stop arms once value >= cost * (1 + ARM)
const TRAIL_GIVEBACK = 0.08; // ...then exit if value falls this far off peak
const HOLD_MAX = 900; // slots; time exit
const FADE_LOOKBACK = 60; // slots; exit when net flow here turns negative
const FADE_NET = -1.0; // ...below this many SOL while underwater
const COOLDOWN = 300; // slots to wait after an exit before re-buying a coin
const BUY_SLIP = 2000; // bps
const SELL_SLIP = 10_000; // bps

// ---- guardrail pacing: >= 20 distinct mints with round trips >= 0.01 SOL ----
const PACE_TARGET = 40; // coins to have filled by the end of the window
const PACE_SECS = 21_600; // 6h, the final window length
const PROBE = 0.02; // SOL per probe round trip
const PROBES_MAX = 1; // probes in flight at once

type Tick = { slot: number; buy: boolean; sol: number; user: string; price: number };

type CoinTape = {
  created: number | null;
  ticks: Tick[];
  buys: number;
  lastExit: number;
};

type Open = { opened: number; peak: number };

const tapes = new Map<Pubkey, CoinTape>();
const open = new Map<Pubkey, Open>();
// Probes in flight: false = buy sent, awaiting fill; true = selling.
const probes = new Map<Pubkey, boolean>();
const filledCoins = new Set<Pubkey>();
let firstBlock: number | null = null;
let lastBlock: number | null = null;

function tape(mint: Pubkey): CoinTape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { created: null, ticks: [], buys: 0, lastExit: -1e12 };
    tapes.set(mint, t);
  }
  return t;
}

/** Mark-to-market value of a position in SOL, net of curve fee and tx fee. */
function markValue(state: BotState, batch: Batch, mint: Pubkey, tokens: bigint): number {
  const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
  const curve = state.curves.get(mint);
  const mk = marks.get(mint);
  const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve!.virtual_quote_reserves);
  const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve!.virtual_token_reserves);
  const tx = Number(state.txFeeLamports()) / LAMPORTS;
  return ((Number(tokens) * vq) / (vt + Number(tokens)) / LAMPORTS) * (1 - FEE) - tx;
}

/** The entry signal: sustained uptrend + broad net buying, not a spike. */
function trending(t: CoinTape, now: number, reserveSol: number): boolean {
  if (reserveSol < RESERVE_MIN || reserveSol > RESERVE_MAX) return false;
  if (t.created === null || now - t.created < AGE_MIN) return false;
  const from = now - LOOKBACK;
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let start = -1;
  let high = 0;
  let last = 0;
  const buyers = new Set<string>();
  for (const tk of t.ticks) {
    if (tk.slot <= from) {
      start = tk.price;
      continue;
    }
    if (start < 0) start = tk.price;
    if (tk.buy) {
      buySol += tk.sol;
      buys++;
      buyers.add(tk.user);
    } else {
      sellSol += tk.sol;
    }
    if (tk.price > high) high = tk.price;
    last = tk.price;
  }
  if (buys < BUYS_MIN || buyers.size < BUYERS_MIN) return false;
  if (buySol - sellSol < NET_BUY_MIN) return false;
  if (start <= 0 || last <= 0) return false;
  const rise = last / start - 1;
  if (rise < RISE_MIN || rise > RISE_MAX) return false;
  if (last < high * HIGH_FRAC) return false;
  return true;
}

/** Net buy flow over the last `window` slots; negative means the crowd left. */
function recentNet(t: CoinTape, now: number, window: number): number {
  let net = 0;
  for (let i = t.ticks.length - 1; i >= 0; i--) {
    const tk = t.ticks[i]!;
    if (tk.slot <= now - window) break;
    net += tk.buy ? tk.sol : -tk.sol;
  }
  return net;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const touched = new Set<Pubkey>();

    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) filledCoins.add(f.mint);
    }
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstBlock === null) firstBlock = e.block_time;
        if (lastBlock === null || e.block_time > lastBlock) lastBlock = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        tape(e.mint).created = e.slot;
      } else if (e.event === 'TradeEvent') {
        const t = tape(e.mint);
        t.ticks.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(e.sol_amount) / LAMPORTS,
          user: e.user,
          price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
        });
        touched.add(e.mint);
      }
    }
    // Prune ticks older than the entry window (plus slack).
    for (const mint of touched) {
      const t = tapes.get(mint)!;
      let cut = 0;
      while (cut < t.ticks.length && t.ticks[cut]!.slot <= now - LOOKBACK - 5) cut++;
      if (cut > 0) t.ticks.splice(0, cut);
    }

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = Number(state.txFeeLamports()) / LAMPORTS;
    const pending = new Set<Pubkey>();
    for (const po of state.pending.values()) pending.add(po.order.mint);

    // --- exits first: TP, stop, trailing stop, time exit, fade exit ---
    for (const [mint, o] of open) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pending.has(mint)) {
          open.delete(mint);
          tape(mint).lastExit = now;
        }
        continue;
      }
      if (curve === undefined || curve.complete) continue;
      const value = markValue(state, batch, mint, pos.token_amount);
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      if (value > o.peak) o.peak = value;
      let out = false;
      if (value >= cost * (1 + TP)) out = true;
      if (value <= cost * (1 - SL)) out = true;
      if (!out && o.peak >= cost * (1 + TRAIL_ARM) && value <= o.peak * (1 - TRAIL_GIVEBACK)) out = true;
      if (!out && now - o.opened > HOLD_MAX) out = true;
      if (!out && value < cost && recentNet(tape(mint), now, FADE_LOOKBACK) < FADE_NET) out = true;
      if (!out) continue;
      let sellPending = false;
      for (const po of state.pending.values()) {
        if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
      }
      if (sellPending) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIP });
    }

    // --- probe round trips: sell the probe as soon as its buy lands ---
    for (const [mint, selling] of probes) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pending.has(mint)) probes.delete(mint);
        continue;
      }
      if (curve === undefined || curve.complete || pending.has(mint)) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIP });
      if (!selling) probes.set(mint, true);
    }

    // --- entries: one small buy per coin on the trend signal ---
    let free = Number(state.freeCashLamports()) / LAMPORTS;
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    for (const mint of touched) {
      if (orders.length >= cap) break;
      if (slotsLeft <= 0) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (open.has(mint) || probes.has(mint) || pending.has(mint)) continue;
      const t = tapes.get(mint)!;
      if (t.buys >= 1 || now - t.lastExit < COOLDOWN) continue;
      const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
      if (!trending(t, now, reserveSol)) continue;
      const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
      let amount = Math.min(capSol, STAKE);
      if (amount > free - tx) amount = free - tx;
      if (amount < MIN_BUY) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
        max_slippage_bps: BUY_SLIP,
      });
      free -= amount + tx;
      slotsLeft--;
      open.set(mint, { opened: now, peak: 0 });
      t.buys++;
    }

    // --- guardrail pacing: open a probe when filled coins lag the pace ---
    if (probes.size < PROBES_MAX && slotsLeft > 0 && firstBlock !== null && lastBlock !== null) {
      const pace = Math.min(1, (lastBlock - firstBlock) / PACE_SECS);
      if (filledCoins.size < Math.ceil(PACE_TARGET * pace)) {
        const minReserve = (PROBE * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
        for (const mint of touched) {
          if (orders.length >= cap || probes.size >= PROBES_MAX) break;
          if (open.has(mint) || probes.has(mint) || pending.has(mint) || state.positions.has(mint)) continue;
          if (filledCoins.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (Number(curve.real_quote_reserves) / LAMPORTS < minReserve * 1.5) continue;
          if (free < PROBE + 2 * tx) break;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(PROBE * LAMPORTS)),
            max_slippage_bps: BUY_SLIP,
          });
          probes.set(mint, false);
          free -= PROBE + tx;
        }
      }
    }
    return orders;
  },
});
