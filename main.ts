// Quiet Current Rider — a deterministic paper-trading bot for the pump.fun
// bonding-curve replay (agent-fun/replay/v2). Paper money only; it never
// touches real funds, keys, or the network.
//
// Idea, in one paragraph: most fresh curves die immediately, and the curve
// fee (~1.25% each way) punishes churn, so this bot only buys a curve after
// it has survived a short seasoning period AND shown broad-based buying —
// several distinct buyers, net SOL inflow, a rising price that is still near
// its recent high, and no single wallet dominating the flow. It starts
// small, adds in slices only while the price holds above its entry, and
// exits whole on a stop loss, a trailing stop after a real gain, a hard
// take-profit, fading flow, or a time limit. One of the five position slots
// is reserved for tiny "probe" round trips on liquid curves until at least
// 24 distinct coins have been traded, so the 20-coin guardrail is met even
// in a quiet window without betting size on unproven curves.
//
// Determinism: no clock, no environment, no randomness. Iteration is over
// insertion-ordered maps and explicitly sorted candidate lists only.

import { LAMPORTS_PER_SOL, runBot, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const CURVE_FEE = 0.0125; // protocol 95 bps + creator 30 bps, fallback rates

// ---- entry signal -------------------------------------------------------
const WINDOW = 75; // slots of tape examined for the entry signal (~30s)
const MIN_AGE = 100; // slots since CreateEvent before a curve is eligible
const MAX_AGE = 30_000; // ignore stale curves for fresh entries
const MIN_RESERVE_SOL = 1.5; // real SOL reserve bounds at entry
const MAX_RESERVE_SOL = 20;
const MIN_NET_SOL = 0.4; // net inflow over WINDOW
const MIN_BUYS = 3;
const MIN_BUYERS = 3; // distinct buying wallets over WINDOW
const MIN_BUY_SHARE = 0.65; // buy SOL / (buy + sell SOL) over WINDOW
const MIN_PRICE_UP = 0.03; // price rise over WINDOW, lower bound
const MAX_PRICE_UP = 0.6; // ...and upper bound: do not chase a vertical move
const NEAR_HIGH = 0.92; // price must be at least this share of window high
const MAX_BUYER_SHARE = 0.55; // largest wallet's share of window buy SOL

// ---- sizing -------------------------------------------------------------
const FIRST_BUY_SOL = 0.03;
const ADD_BUY_SOL = 0.03;
const MAX_STAKE_SOL = 0.15;
const MIN_BUY_SOL = 0.015;
const ADD_GAP_SLOTS = 12; // minimum slots between adds on one position
const MAX_MAIN_POSITIONS = 4; // fifth slot stays free for probes / exits
const MAX_EXPOSURE_SOL = 1.6; // total cost across open main positions

// ---- exits --------------------------------------------------------------
const STOP_LOSS = 0.8; // exit when close value <= cost * this
const TRAIL_ARM = 1.25; // trailing stop arms once peak value >= cost * this
const TRAIL_DROP = 0.8; // exit when value <= peak * this (once armed)
const HARD_TAKE_PROFIT = 3.0; // exit when value >= cost * this
const FADE_WINDOW = 40; // slots
const FADE_NET_SOL = -0.8; // net outflow worse than this + not in profit => exit
const SOFT_HOLD_SLOTS = 3000; // after this, exit unless clearly in profit
const HARD_HOLD_SLOTS = 6000; // after this, exit regardless
const COOLDOWN_SLOTS = 600;
const MAX_ENTRIES_PER_MINT = 2;

// ---- guardrail probes ---------------------------------------------------
const PROBE_TARGET_COINS = 24; // distinct coins to have bought (bar is 20)
const PROBE_SOL = 0.02; // >= the 0.01 SOL round-trip minimum, with headroom
const PROBE_GAP_SLOTS = 900; // minimum slots between probe buys
const PROBE_SELL_AFTER = 25; // slots after the probe buy decision to sell
const PROBE_MIN_RESERVE_SOL = 2.2; // so the 1%-of-reserve cap allows 0.02

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number; // virtual_quote / virtual_token, scaled
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExitSlot: number;
}

interface Held {
  openedSlot: number;
  peakValueSol: number;
  plannedSol: number; // SOL committed in buy orders for this position
  lastAddSlot: number;
  entryPrice: number;
  exiting: boolean;
  probe: boolean;
  probeSellSlot: number;
}

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
const boughtCoins = new Set<Pubkey>();
let firstSlot: number | null = null;
let lastProbeSlot = -1_000_000;

function tapeFor(mint: Pubkey, created: number | null): Tape {
  let t = tapes.get(mint);
  if (!t) {
    t = { created, trades: [], entries: 0, lastExitSlot: -1_000_000 };
    tapes.set(mint, t);
  }
  if (t.created === null && created !== null) t.created = created;
  return t;
}

function priceOf(vq: bigint, vt: bigint): number {
  if (vt <= 0n) return 0;
  return (Number(vq) / Number(vt)) * 1e6;
}

/** Estimated SOL received for selling `tokens` into the curve now, fees in. */
function closeValueSol(
  tokens: bigint,
  virtualQuote: bigint,
  virtualToken: bigint,
  txFeeSol: number,
): number {
  if (tokens <= 0n || virtualToken <= 0n || virtualQuote <= 0n) return 0;
  const t = Number(tokens);
  const vt = Number(virtualToken);
  const vq = Number(virtualQuote) / SOL;
  const gross = vq - (vq * vt) / (vt + t); // constant-product payout
  return Math.max(0, gross * (1 - CURVE_FEE) - txFeeSol);
}

interface WindowStats {
  net: number;
  buySol: number;
  sellSol: number;
  buys: number;
  buyers: number;
  maxBuyerShare: number;
  priceUp: number;
  nearHigh: number;
  lastTradeSlot: number;
}

function windowStats(t: Tape, now: number, window: number): WindowStats | null {
  const from = now - window;
  let net = 0;
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let high = 0;
  let firstPrice = 0;
  let lastPrice = 0;
  let lastTradeSlot = -1;
  const byBuyer = new Map<string, number>();
  for (const tr of t.trades) {
    if (tr.slot < from || tr.price <= 0) continue;
    if (firstPrice === 0) firstPrice = tr.price;
    lastPrice = tr.price;
    if (tr.price > high) high = tr.price;
    lastTradeSlot = tr.slot;
    if (tr.buy) {
      net += tr.sol;
      buySol += tr.sol;
      buys += 1;
      byBuyer.set(tr.user, (byBuyer.get(tr.user) ?? 0) + tr.sol);
    } else {
      net -= tr.sol;
      sellSol += tr.sol;
    }
  }
  if (lastTradeSlot < 0 || firstPrice <= 0 || high <= 0) return null;
  let biggest = 0;
  for (const v of byBuyer.values()) if (v > biggest) biggest = v;
  return {
    net,
    buySol,
    sellSol,
    buys,
    buyers: byBuyer.size,
    maxBuyerShare: buySol > 0 ? biggest / buySol : 1,
    priceUp: lastPrice / firstPrice - 1,
    nearHigh: lastPrice / high,
    lastTradeSlot,
  };
}

function pruneTape(t: Tape, now: number): void {
  const keepFrom = now - 600;
  let i = 0;
  while (i < t.trades.length && t.trades[i].slot < keepFrom) i += 1;
  if (i > 0) t.trades.splice(0, i);
}

await runBot({
  onBatch(state, batch) {
    const now = batch.slot;
    if (firstSlot === null) firstSlot = now;
    const caps = state.hello.caps;
    const txFeeSol = Number(state.txFeeLamports()) / SOL;
    const orders: OrderInput[] = [];
    const maxOrders = caps.max_orders_per_batch;

    // 1) Record this batch's tape.
    const touched = new Set<Pubkey>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        tapeFor(e.mint, e.slot);
      } else if (e.event === 'TradeEvent') {
        const t = tapeFor(e.mint, null);
        t.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(BigInt(e.sol_amount)) / SOL,
          user: e.user,
          price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
        });
        pruneTape(t, now);
        touched.add(e.mint);
      }
    }

    // Pending mints by side, so we never double-send into an in-flight order.
    const pendingBuy = new Set<Pubkey>();
    const pendingSell = new Set<Pubkey>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') pendingBuy.add(p.order.mint);
      else pendingSell.add(p.order.mint);
    }

    // 2) Reconcile held bookkeeping with the account. A position that is
    // gone and has nothing in flight has closed: start its cooldown.
    for (const [mint, h] of [...held.entries()]) {
      const pos = state.positions.get(mint);
      if (!pos && !pendingBuy.has(mint) && !pendingSell.has(mint)) {
        held.delete(mint);
        const t = tapes.get(mint);
        if (t && !h.probe) t.lastExitSlot = now;
      }
    }

    let freeSol = Number(state.freeCashLamports()) / SOL;

    const sendBuy = (mint: Pubkey, solAmount: number): boolean => {
      if (orders.length >= maxOrders) return false;
      const capSol = Number(state.maxBuyLamports(mint)) / SOL;
      const amount = Math.min(solAmount, capSol);
      if (amount < MIN_BUY_SOL) return false;
      if (freeSol < amount + txFeeSol) return false;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(amount * SOL)),
        max_slippage_bps: 800,
      });
      freeSol -= amount + txFeeSol;
      boughtCoins.add(mint);
      return true;
    };

    const sendSellAll = (mint: Pubkey): boolean => {
      if (orders.length >= maxOrders) return false;
      const pos = state.positions.get(mint);
      if (!pos || pos.token_amount <= 0n) return false;
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: 10_000,
      });
      return true;
    };

    // 3) Exits first: freeing a slot matters more than opening a new one.
    for (const [mint, h] of held.entries()) {
      if (h.exiting || pendingSell.has(mint)) continue;
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (!pos || !curve || curve.complete) continue;
      const costSol = Number(pos.cost_lamports) / SOL;
      const valueSol = closeValueSol(
        pos.token_amount,
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
        txFeeSol,
      );
      if (valueSol > h.peakValueSol) h.peakValueSol = valueSol;
      const age = now - h.openedSlot;

      let exit = false;
      if (h.probe) {
        exit = now >= h.probeSellSlot;
      } else if (costSol > 0) {
        if (valueSol <= costSol * STOP_LOSS) exit = true;
        else if (valueSol >= costSol * HARD_TAKE_PROFIT) exit = true;
        else if (
          h.peakValueSol >= costSol * TRAIL_ARM &&
          valueSol <= h.peakValueSol * TRAIL_DROP
        )
          exit = true;
        else if (age >= HARD_HOLD_SLOTS) exit = true;
        else if (age >= SOFT_HOLD_SLOTS && valueSol < costSol * 1.1) exit = true;
        else {
          const t = tapes.get(mint);
          const fade = t ? windowStats(t, now, FADE_WINDOW) : null;
          if (fade && fade.net < FADE_NET_SOL && valueSol < costSol * 1.05) exit = true;
        }
      }
      if (exit && sendSellAll(mint)) h.exiting = true;
    }

    // 4) Adds: only into strength, in slices, under the stake cap.
    let exposureSol = 0;
    let mainCount = 0;
    for (const [mint, h] of held.entries()) {
      if (h.probe) continue;
      mainCount += 1;
      const pos = state.positions.get(mint);
      exposureSol += pos ? Number(pos.cost_lamports) / SOL : h.plannedSol;
    }
    for (const [mint, h] of held.entries()) {
      if (h.probe || h.exiting || pendingBuy.has(mint) || pendingSell.has(mint)) continue;
      if (h.plannedSol >= MAX_STAKE_SOL) continue;
      if (now - h.lastAddSlot < ADD_GAP_SLOTS) continue;
      if (exposureSol >= MAX_EXPOSURE_SOL) break;
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (!pos || !curve || curve.complete) continue;
      const costSol = Number(pos.cost_lamports) / SOL;
      const valueSol = closeValueSol(
        pos.token_amount,
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
        txFeeSol,
      );
      // Add only while the position is roughly break-even or better after
      // fees, and recent flow is not draining out.
      if (costSol <= 0 || valueSol < costSol * 0.98) continue;
      const t = tapes.get(mint);
      const recent = t ? windowStats(t, now, 40) : null;
      if (!recent || recent.net < 0) continue;
      const amount = Math.min(ADD_BUY_SOL, MAX_STAKE_SOL - h.plannedSol);
      if (sendBuy(mint, amount)) {
        h.plannedSol += amount;
        h.lastAddSlot = now;
        exposureSol += amount;
      }
    }

    // 5) Fresh entries from curves that traded in this batch.
    const committed = state.committedPositionCount();
    let slotsFree = Math.min(caps.max_open_positions - committed, MAX_MAIN_POSITIONS - mainCount);
    if (slotsFree > 0 && exposureSol < MAX_EXPOSURE_SOL) {
      const candidates: { mint: Pubkey; score: number; price: number }[] = [];
      for (const mint of touched) {
        if (held.has(mint) || pendingBuy.has(mint)) continue;
        const t = tapes.get(mint);
        const curve = state.curves.get(mint);
        if (!t || !curve || curve.complete || t.created === null) continue;
        const age = now - t.created;
        if (age < MIN_AGE || age > MAX_AGE) continue;
        if (t.entries >= MAX_ENTRIES_PER_MINT) continue;
        if (now - t.lastExitSlot < COOLDOWN_SLOTS) continue;
        const reserveSol = Number(curve.real_quote_reserves) / SOL;
        if (reserveSol < MIN_RESERVE_SOL || reserveSol > MAX_RESERVE_SOL) continue;
        const s = windowStats(t, now, WINDOW);
        if (!s) continue;
        const total = s.buySol + s.sellSol;
        if (s.net < MIN_NET_SOL) continue;
        if (s.buys < MIN_BUYS || s.buyers < MIN_BUYERS) continue;
        if (total <= 0 || s.buySol / total < MIN_BUY_SHARE) continue;
        if (s.priceUp < MIN_PRICE_UP || s.priceUp > MAX_PRICE_UP) continue;
        if (s.nearHigh < NEAR_HIGH) continue;
        if (s.maxBuyerShare > MAX_BUYER_SHARE) continue;
        candidates.push({
          mint,
          score: s.net * s.nearHigh * Math.min(s.buyers, 10),
          price: priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves),
        });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const c of candidates) {
        if (slotsFree <= 0 || exposureSol >= MAX_EXPOSURE_SOL) break;
        if (!sendBuy(c.mint, FIRST_BUY_SOL)) continue;
        const t = tapes.get(c.mint);
        if (t) t.entries += 1;
        held.set(c.mint, {
          openedSlot: now,
          peakValueSol: 0,
          plannedSol: FIRST_BUY_SOL,
          lastAddSlot: now,
          entryPrice: c.price,
          exiting: false,
          probe: false,
          probeSellSlot: 0,
        });
        slotsFree -= 1;
        mainCount += 1;
        exposureSol += FIRST_BUY_SOL;
      }
    }

    // 6) Guardrail probe: one tiny round trip at a time, on a liquid curve
    // we have not bought before, until enough distinct coins are covered.
    const probeOpen = [...held.values()].some((h) => h.probe);
    if (
      !probeOpen &&
      boughtCoins.size < PROBE_TARGET_COINS &&
      now - lastProbeSlot >= PROBE_GAP_SLOTS &&
      state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length <
        caps.max_open_positions
    ) {
      let best: Pubkey | null = null;
      let bestReserve = 0;
      for (const [mint, curve] of state.curves.entries()) {
        if (curve.complete || held.has(mint) || boughtCoins.has(mint)) continue;
        if (pendingBuy.has(mint)) continue;
        const reserveSol = Number(curve.real_quote_reserves) / SOL;
        if (reserveSol < PROBE_MIN_RESERVE_SOL || reserveSol > 60) continue;
        const t = tapes.get(mint);
        if (!t || t.created === null || now - t.created < 100) continue;
        const s = windowStats(t, now, 60);
        if (!s || s.lastTradeSlot < now - 60 || s.net < -0.2) continue;
        if (reserveSol > bestReserve) {
          bestReserve = reserveSol;
          best = mint;
        }
      }
      if (best && sendBuy(best, PROBE_SOL)) {
        lastProbeSlot = now;
        held.set(best, {
          openedSlot: now,
          peakValueSol: 0,
          plannedSol: PROBE_SOL,
          lastAddSlot: now,
          entryPrice: 0,
          exiting: false,
          probe: true,
          probeSellSlot: now + PROBE_SELL_AFTER,
        });
      }
    }

    return orders;
  },
});
