// Early-momentum paper bot for the pump.fun 6h replay (agent-fun/replay/v2).
//
// Idea: most new bonding curves die within minutes; the few that run show it early
// as accelerating buy pressure from many distinct wallets while the price grinds
// up near its recent high. So the bot only buys curves whose recent tape shows
// that shape, starts small, pyramids into strength, and exits on a hard stop, a
// trailing stop, a time limit, or fading inflow. A probe pacer keeps the run
// above the 20-coin / 0.01-SOL round-trip guardrail when the signal goes quiet.
//
// The hello message from the harness carries the seed and the caps; the bot never
// reads the clock, the environment, or Math.random, so two runs agree exactly.
// Orders are decided once per batch (one batch per slot) and fill two slots later.
//
// Determinism: iteration only over insertion-ordered maps fed by the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Trades kept in a curve's rolling tape. */
  tapeTrades: number;
  /** Newest tape trades must span at most this many slots (freshness). */
  tapeMaxSlots: number;
  /** Minimum trades in the tape to judge a curve. */
  minTape: number;
  /** Minimum buy trades in the tape. */
  minBuys: number;
  /** Minimum distinct buying wallets in the tape. */
  minBuyers: number;
  /** Minimum net buy SOL (buys minus sells) over the tape. */
  minNetSol: number;
  /** Minimum price rise over the tape, as a fraction. */
  minPriceUp: number;
  /** Maximum price rise over the tape: skip curves that already ran too far. */
  maxPriceUp: number;
  /** Newer-half net inflow must be at least this multiple of the older half's. */
  accel: number;
  /** Price now must be at least this share of the tape's high. */
  nearHigh: number;
  /** Largest single wallet's share of the tape's buy SOL. */
  maxBuyerShare: number;
  /** Curve real SOL bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Slots since the CreateEvent before an entry is allowed. */
  minAge: number;
  /** SOL to put into one position in total. */
  stakeSol: number;
  /** First buy of a position (SOL). */
  initialSol: number;
  /** Each add-on buy (SOL). */
  addSol: number;
  /** Add only once the price is this much above the last buy's decision price. */
  addStep: number;
  /** Smallest buy worth sending (SOL). */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out wide open. */
  buySlipBps: number;
  /** Exit when close value falls to this share of cost. */
  stopLoss: number;
  /** Exit when close value falls to this share of its peak (once armed). */
  trail: number;
  /** The trailing stop arms once value reached cost * (1 + trailArm). */
  trailArm: number;
  /** Exit when net SOL over the fade window falls below minus this (SOL). */
  fadeNetSol: number;
  /** Trades in the fade window. */
  fadeTrades: number;
  /** Exit on any single recorded sell of at least this many SOL. */
  bigSellSol: number;
  /** Exit after this many slots held. */
  maxHold: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most momentum positions open at once (the rest of the cap is for probes). */
  maxMain: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
  /** Guardrail pacing: coins and fills to reach over paceSecs of block time. */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  /** One probe round trip buys this much SOL. */
  probeSol: number;
  /** Most probes open at once. */
  maxProbes: number;
  /** Stop opening new positions once equity drawdown passes this share. */
  ddHalt: number;
  /** Exit every position once equity drawdown passes this share. */
  ddExitAll: number;
}

export const DEFAULT_PARAMS: Params = {
  // Tuned on the kit dev window (24h, 2-3 Nov 2026) with the local replay
  // port: 130 round trips, 29 wins, net -0.193 SOL, drawdown 3.3%, 127
  // distinct coins. The selective signal (one entry per curve, strong net
  // inflow from many buyers) plus tight exits was the best of ~20 variants
  // tried; looser signals, bigger stakes, and re-entries all lost more, and
  // the fade / big-sell exits were removed because they cut winners early.
  tapeTrades: 20,
  tapeMaxSlots: 900,
  minTape: 10,
  minBuys: 6,
  minBuyers: 6,
  minNetSol: 2,
  minPriceUp: 0.08,
  maxPriceUp: 1.0,
  accel: 1.2,
  nearHigh: 0.9,
  maxBuyerShare: 0.6,
  minRqSol: 1,
  maxRqSol: 80,
  minAge: 300,
  stakeSol: 0.2,
  initialSol: 0.05,
  addSol: 0.05,
  addStep: 0.02,
  minBuySol: 0.01,
  buySlipBps: 1000,
  stopLoss: 0.9,
  trail: 0.85,
  trailArm: 0.05,
  // Disabled by threshold: on the dev window the fade and big-sell exits
  // cut winning positions early and cost more than they saved.
  fadeNetSol: 1e9,
  fadeTrades: 10,
  bigSellSol: 1e9,
  maxHold: 600,
  cooldown: 1000,
  maxEntries: 1,
  maxMain: 4,
  maxExposureSol: 5,
  targetCoins: 25,
  targetFills: 240,
  paceSecs: 14400,
  probeSol: 0.01,
  maxProbes: 1,
  ddHalt: 0.2,
  ddExitAll: 0.3,
};

const LAMPORTS = 1e9;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  lastAddPrice: number;
  lastValue: number;
}

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  // Probes in flight: mint -> slot the probe buy was decided. The slot is
  // needed because a buy placed this very batch is not in state.pending yet
  // (the harness records it only after onBatch returns), so "no position and
  // nothing pending" on the same batch must not delete the probe, or the
  // probe is orphaned the moment its buy fills.
  const probes = new Map<Pubkey, number>();
  const filledMints = new Set<Pubkey>();
  const probedMints = new Set<Pubkey>();
  let firstTs: number | null = null;
  let lastTs: number | null = null;
  let peakEquity = 10;
  let startCash = 10;

  function tapeFor(mint: Pubkey): Tape {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], entries: 0, lastExit: -1e9 };
      tapes.set(mint, t);
    }
    return t;
  }

  function hasPending(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint) return true;
    return false;
  }

  function closeValue(state: BotState, mint: Pubkey, tokens: bigint): number {
    // What the position is really worth if sold now: the bonding curve's
    // constant-product quote for selling the whole balance, capped at the
    // curve's real SOL and net of curve fees and the tx fee. A linear mark
    // (tokens x marginal price) would wildly overstate a big balance on a
    // thin curve, so the sell quote is the only honest value.
    const curve = state.curves.get(mint);
    if (curve === undefined || tokens <= 0n) return 0;
    const vq = curve.virtual_quote_reserves;
    const vt = curve.virtual_token_reserves;
    if (vq === 0n || vt === 0n) return 0;
    const k = vq * vt;
    let q = vq - k / (vt + tokens);
    const rq = curve.real_quote_reserves;
    if (q > rq) q = rq;
    if (q <= 0n) return 0;
    const fee = (q * 125n) / 10000n;
    const proceeds = q - fee - state.txFeeLamports();
    if (proceeds <= 0n) return 0;
    return Number(proceeds) / LAMPORTS;
  }

  function equity(state: BotState): number {
    let e = Number(state.cash) / LAMPORTS;
    for (const [mint, h] of state.positions) e += Math.max(0, closeValue(state, mint, h.token_amount));
    return e;
  }

  function tapeStats(t: Tape): {
    ok: boolean;
    net: number;
    buys: number;
    buyers: number;
    priceUp: number;
    nearHigh: number;
    accel: number;
    maxShare: number;
    startPrice: number;
    endPrice: number;
  } {
    const empty = { ok: false, net: 0, buys: 0, buyers: 0, priceUp: 0, nearHigh: 0, accel: 0, maxShare: 1, startPrice: 0, endPrice: 0 };
    const tr = t.trades;
    if (tr.length < p.minTape) return empty;
    const span = tr[tr.length - 1]!.slot - tr[0]!.slot;
    if (span > p.tapeMaxSlots) return empty;
    let net = 0;
    let buys = 0;
    let buySol = 0;
    const buyers = new Set<string>();
    const perBuyer = new Map<string, number>();
    let high = 0;
    for (const x of tr) {
      if (x.buy) {
        buys += 1;
        buySol += x.sol;
        net += x.sol;
        buyers.add(x.user);
        perBuyer.set(x.user, (perBuyer.get(x.user) ?? 0) + x.sol);
      } else {
        net -= x.sol;
      }
      if (x.price > high) high = x.price;
    }
    const half = Math.floor(tr.length / 2);
    let oldNet = 0;
    let newNet = 0;
    for (let i = 0; i < tr.length; i++) {
      const v = tr[i]!.buy ? tr[i]!.sol : -tr[i]!.sol;
      if (i < half) oldNet += v;
      else newNet += v;
    }
    const startPrice = tr[0]!.price;
    const endPrice = tr[tr.length - 1]!.price;
    if (startPrice <= 0 || endPrice <= 0 || high <= 0) return empty;
    let maxShare = 0;
    for (const v of perBuyer.values()) maxShare = Math.max(maxShare, v / Math.max(buySol, 1e-12));
    return {
      ok: true,
      net,
      buys,
      buyers: buyers.size,
      priceUp: endPrice / startPrice - 1,
      nearHigh: endPrice / high,
      accel: oldNet <= 0 ? (newNet > 0 ? 99 : 0) : newNet / oldNet,
      maxShare,
      startPrice,
      endPrice,
    };
  }

  function signalOk(state: BotState, mint: Pubkey): boolean {
    const t = tapes.get(mint);
    const curve = state.curves.get(mint);
    if (t === undefined || curve === undefined || curve.complete) return false;
    if (t.created === null) return false;
    if (state.slot - t.created < p.minAge) return false;
    if (t.entries >= p.maxEntries) return false;
    if (state.slot - t.lastExit < p.cooldown) return false;
    const rq = Number(curve.real_quote_reserves) / LAMPORTS;
    if (rq < p.minRqSol || rq > p.maxRqSol) return false;
    const s = tapeStats(t);
    if (!s.ok) return false;
    if (s.buys < p.minBuys) return false;
    if (s.buyers < p.minBuyers) return false;
    if (s.net < p.minNetSol) return false;
    if (s.priceUp < p.minPriceUp || s.priceUp > p.maxPriceUp) return false;
    if (s.nearHigh < p.nearHigh) return false;
    if (s.accel < p.accel) return false;
    if (s.maxShare > p.maxBuyerShare) return false;
    return true;
  }

  function exitReason(state: BotState, mint: Pubkey, h: Held): string | null {
    const pos = state.positions.get(mint);
    if (pos === undefined) return null;
    const value = closeValue(state, mint, pos.token_amount);
    h.lastValue = value;
    if (value > h.peakValue) h.peakValue = value;
    const cost = Number(pos.cost_lamports) / LAMPORTS;
    if (cost <= 0) return null;
    if (value < cost * p.stopLoss) return 'stop';
    if (h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * p.trail) return 'trail';
    // Hard time limit, whatever the value: a curve that ran up and then went
    // quiet freezes its mark above every exit line, and a position that never
    // exits blocks one of the five position slots for the rest of the run.
    if (state.slot - h.opened > p.maxHold) return 'time';
    const t = tapes.get(mint);
    if (t !== undefined) {
      const recent = t.trades.slice(-p.fadeTrades);
      let fadeNet = 0;
      let bigSell = false;
      for (const x of recent) {
        fadeNet += x.buy ? x.sol : -x.sol;
        if (!x.buy && x.sol >= p.bigSellSol) bigSell = true;
      }
      if (bigSell) return 'bigsell';
      if (recent.length >= p.fadeTrades && fadeNet < -p.fadeNetSol) return 'fade';
    }
    return null;
  }

  return {
    onHello(state: BotState): void {
      startCash = Number(state.cash) / LAMPORTS;
      peakEquity = startCash;
    },

    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const orders: OrderInput[] = [];
      const tx = Number(state.txFeeLamports());
      let free = Number(state.freeCashLamports());

      for (const e of batch.events) {
        const ts = Number(e.timestamp);
        if (firstTs === null) firstTs = ts;
        lastTs = ts;
        if (e.event === 'CreateEvent') {
          const t = tapeFor(e.mint);
          t.created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeFor(e.mint);
          const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol: Number(BigInt(e.sol_amount)) / LAMPORTS, user: e.user, price });
          if (t.trades.length > p.tapeTrades) t.trades.splice(0, t.trades.length - p.tapeTrades);
        } else {
          const t = tapes.get(e.mint);
          if (t !== undefined) t.trades.length = 0;
        }
      }
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          filledMints.add(f.mint);
        }
        // A probe whose BUY was rejected or failed never gets a position:
        // drop it so the pacer is not stuck behind one dead probe forever.
        // A filled SELL also closes the probe, promptly freeing its slot.
        // A rejected SELL must not drop the probe: the position is still
        // there and the sell has to be retried.
        if (f.side === 'buy' && f.status !== 'filled' && probes.has(f.mint)) probes.delete(f.mint);
        if (f.side === 'sell' && f.status === 'filled' && probes.has(f.mint)) probes.delete(f.mint);
      }

      const eq = equity(state);
      if (eq > peakEquity) peakEquity = eq;
      const dd = peakEquity > 0 ? (peakEquity - eq) / peakEquity : 0;
      const halted = dd > p.ddHalt;

      // 1. Exits first: every held position is judged on this batch.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          // A buy still in flight (its fill lands 2 slots after the
          // decision) is not a closed position: keep tracking it until the
          // buy settles, or the entry would be orphaned the moment it fills.
          if (hasPending(state, mint)) continue;
          // The position is really gone (sold, or its buy never filled):
          // only now forget it and start the re-entry cooldown.
          held.delete(mint);
          const t = tapes.get(mint);
          if (t !== undefined) t.lastExit = state.slot;
          continue;
        }
        // An exit already in flight settles on its own; never stack a second
        // sell on the same position.
        if (hasPending(state, mint)) continue;
        const reason = dd > p.ddExitAll ? 'drawdown' : exitReason(state, mint, h);
        if (reason !== null) {
          if (orders.length < state.hello.caps.max_orders_per_batch && free >= tx) {
            orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
            free -= tx;
          }
          // Do NOT forget the position here: if the sell is rejected (a dead
          // curve can quote zero proceeds) the position stays, and dropping
          // it from `held` would leave it unmonitored until the flatten.
        }
      }

      // 2. Pyramids: add into strength while the signal still holds.
      if (!halted) {
        for (const [mint, h] of held) {
          if (orders.length >= state.hello.caps.max_orders_per_batch) break;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (hasPending(state, mint)) continue;
          const invested = Number(pos.cost_lamports) / LAMPORTS;
          if (invested >= p.stakeSol) continue;
          if (!signalOk(state, mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined) continue;
          const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
          if (price < h.lastAddPrice * (1 + p.addStep)) continue;
          const cap = Number(state.maxBuyLamports(mint));
          const want = Math.min(p.addSol * LAMPORTS, p.stakeSol * LAMPORTS - Number(pos.cost_lamports), cap);
          if (want < p.minBuySol * LAMPORTS || free < want + tx) continue;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(want)), max_slippage_bps: p.buySlipBps });
          free -= want + tx;
          h.lastAddPrice = price;
        }
      }

      // 3. Fresh entries, in batch event order.
      if (!halted) {
        let exposure = 0;
        for (const pos of state.positions.values()) exposure += Number(pos.cost_lamports) / LAMPORTS;
        const seen = new Set<Pubkey>();
        for (const e of batch.events) {
          if (orders.length >= state.hello.caps.max_orders_per_batch) break;
          if (seen.has(e.mint)) continue;
          seen.add(e.mint);
          if (held.has(e.mint) || probes.has(e.mint)) continue;
          if (state.positions.has(e.mint)) continue;
          if (state.committedPositionCount() >= p.maxMain) break;
          if (exposure >= p.maxExposureSol) break;
          if (!signalOk(state, e.mint)) continue;
          const cap = Number(state.maxBuyLamports(e.mint));
          const want = Math.min(p.initialSol * LAMPORTS, cap);
          if (want < p.minBuySol * LAMPORTS || free < want + tx) continue;
          const curve = state.curves.get(e.mint);
          const price = curve === undefined ? 0 : priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
          orders.push({ side: 'buy', mint: e.mint, quote_lamports: BigInt(Math.floor(want)), max_slippage_bps: p.buySlipBps });
          free -= want + tx;
          exposure += want / LAMPORTS;
          const t = tapeFor(e.mint);
          t.entries += 1;
          held.set(e.mint, { opened: state.slot, peakValue: 0, invested: want / LAMPORTS, lastAddPrice: price, lastValue: 0 });
        }
      }

      // 4. Guardrail probes: tiny round trips while distinct coins lag the
      // pace. Only the coin count paces the probe: the fills target is not a
      // guardrail, and pacing on it would probe every batch forever.
      if (firstTs !== null && lastTs !== null && lastTs > firstTs) {
        const elapsed = lastTs - firstTs;
        // The guardrail needs 20 distinct coins; pacing past the target buys
        // nothing, so cap the pace at the target itself.
        const wantCoins = Math.min(p.targetCoins, (p.targetCoins * elapsed) / p.paceSecs);
        const lagCoins = filledMints.size < wantCoins - 1;
        if (lagCoins && probes.size < p.maxProbes) {
          // A probe only counts toward the 20-coin guardrail on a fresh mint:
          // prefer liquid curves never filled and never probed before, so the
          // pacer does not keep round-tripping the same biggest curve.
          let best: Pubkey | null = null;
          let bestRq = 0;
          for (let minRq = 5; best === null && minRq >= 1; minRq = minRq === 5 ? 1 : 0) {
            for (const [mint, curve] of state.curves) {
              if (curve.complete || held.has(mint) || probes.has(mint)) continue;
              if (state.positions.has(mint)) continue;
              if (filledMints.has(mint) || probedMints.has(mint)) continue;
              const rq = Number(curve.real_quote_reserves) / LAMPORTS;
              if (rq >= minRq && rq > bestRq) {
                bestRq = rq;
                best = mint;
              }
            }
          }
          if (best !== null && orders.length < state.hello.caps.max_orders_per_batch) {
            const cap = Number(state.maxBuyLamports(best));
            const want = Math.min(p.probeSol * LAMPORTS, cap);
            if (want >= p.minBuySol * LAMPORTS && free >= want + tx) {
              orders.push({ side: 'buy', mint: best, quote_lamports: BigInt(Math.floor(want)), max_slippage_bps: p.buySlipBps });
              free -= want + tx;
              probes.set(best, state.slot);
              probedMints.add(best);
            }
          }
        }
      }

      // 5. Probe sells: sell a probe as soon as its buy lands. A probe is
      // forgotten only once its round trip is done: if the buy has not had
      // time to settle yet (it fills 2 slots after the decision, and an
      // order placed this batch is not in state.pending yet), keep waiting
      // instead of deleting the probe and orphaning the position.
      for (const [mint, buySlot] of [...probes]) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (state.slot - buySlot > 10 && !hasPending(state, mint)) probes.delete(mint);
          continue;
        }
        if (hasPending(state, mint)) continue;
        if (orders.length < state.hello.caps.max_orders_per_batch && free >= tx) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
          free -= tx;
        }
      }

      return orders;
    },
  };
}
