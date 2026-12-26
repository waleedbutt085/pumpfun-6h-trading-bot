// Deterministic multi-lane bonding-curve trading bot for agent-fun/replay/v2.
//
// Three independent lanes share the 10 SOL paper account under strict reserve, slot, and
// drawdown controls:
//   1. Momentum ladder: mature curves with broad, low-concentration buyer demand and
//      accelerating inflow. Starts small, pyramids only into confirmed winners with ongoing
//      demand, and exits via hard stop, tiered trailing stop, large sell, or flow reversal.
//   2. Broad-demand pullback: established curves pulling back in a controlled drawdown from
//      their recent high while fresh buying returns; exits via quick take-profit, hard stop,
//      or max hold time.
//   3. Guardrail probe sleeve: paces minimal >= 0.01 SOL round trips across liquid curves so
//      the 20-distinct-coin round-trip requirement is met even on a quiet 6-hour window.
//
// Strictly deterministic and Node 22 compatible (erasable TypeScript only, no external imports,
// no clock, no randomness, no environment or file access).

import {
  BPS,
  runBot,
  type Batch,
  type BotState,
  type Mark,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

interface TradeSample {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: Pubkey;
  price: number;
  rq: number;
}

interface CoinStats {
  mint: Pubkey;
  createdSlot: number | null;
  creator: Pubkey | null;
  devBuySol: number;
  devSold: boolean;
  devSoldSol: number;
  tradeCount: number;
  buyCount: number;
  tinyBuyCount: number;
  feeBps: number;
  buyerSol: Map<Pubkey, number>;
  totalBuySol: number;
  totalSellSol: number;
  top3Share: number;
  allTimeHigh: number;
  lastTradeSlot: number;
  lastPrice: number;
  lastRqSol: number;
  recent: TradeSample[];
  entries: number;
  cooldownUntil: number;
  complete: boolean;
}

type Lane = 'momentum' | 'pullback';

interface OpenTrack {
  lane: Lane;
  openedSlot: number;
  entryPrice: number;
  lastAddPrice: number;
  lastAddSlot: number;
  investedSol: number;
  peakValueSol: number;
  lastValueSol: number;
  filled: boolean;
  exiting: boolean;
  txPaidSol: number;
  realizedOutSol: number;
}

interface ProbeTrack {
  mint: Pubkey;
  selling: boolean;
  filledBuyLamports: bigint;
  startedSlot: number;
}

interface StrategyConfig {
  // Common universe filters
  maxTotalFeeBps: number;
  maxTinyBuyFrac: number;
  minAvgBuySol: number;
  reserveMarginBps: number;
  buySlippageBps: number;
  sellSlippageBps: number;
  minOrderSol: number;

  // Rolling windows (slots)
  keepSlots: number;
  shortWindow: number;
  medWindow: number;
  highWindow: number;

  // Lane 1: Confirmed-momentum ladder
  momMinAgeSlots: number;
  momMinBuyers: number;
  momMaxTop3Share: number;
  momMinRqSol: number;
  momMaxRqSol: number;
  momMinNetShortSol: number;
  momMinBuyersShort: number;
  momMinPriceRise: number;
  momMaxPriceRise: number;
  momMinNearHigh: number;
  momMinBuyVolRatio: number;
  momInitialSol: number;
  momAddSol: number;
  momMaxStakeSol: number;
  momAddMinUp: number;
  momAddStep: number;
  momAddMinDelay: number;
  momAddMinNetShort: number;
  momTakeProfit: number;
  momStopLoss: number;
  momMaxHoldSlots: number;
  momBigSellFrac: number;
  momFadeNetSol: number;

  // Lane 2: Broad-demand pullback
  pbEnabled: boolean;
  pbMinAgeSlots: number;
  pbMinBuyers: number;
  pbMaxTop3Share: number;
  pbMinRqSol: number;
  pbMaxRqSol: number;
  pbMinDd: number;
  pbMaxDd: number;
  pbMinNetShortSol: number;
  pbMinLastBuyFrac: number;
  pbInitialSol: number;
  pbMaxStakeSol: number;
  pbTakeProfit: number;
  pbStopLoss: number;
  pbMaxHoldSlots: number;

  // Cooldowns & position limits
  cooldownSlots: number;
  maxEntriesPerCoin: number;
  maxTotalExposureSol: number;
  maxPortfolioDrawdownPause: number;

  // Lane 3: Guardrail probe sleeve
  targetRoundTripCoins: number;
  probePaceSecs: number;
  probeSol: number;
  probeMinRqSol: number;
  probeMinAgeSlots: number;
  probeMaxOpen: number;
  minRoundTripBuyLamports: bigint;
}

const DEFAULT_CFG: StrategyConfig = {
  maxTotalFeeBps: 150,
  maxTinyBuyFrac: 0.24,
  minAvgBuySol: 0.35,
  reserveMarginBps: 9300,
  buySlippageBps: 800,
  sellSlippageBps: 10_000,
  minOrderSol: 0.011,

  keepSlots: 1500,
  shortWindow: 60,
  medWindow: 200,
  highWindow: 1200,

  momMinAgeSlots: 150,
  momMinBuyers: 70,
  momMaxTop3Share: 0.35,
  momMinRqSol: 18,
  momMaxRqSol: 74,
  momMinNetShortSol: 2.5,
  momMinBuyersShort: 6,
  momMinPriceRise: 0.03,
  momMaxPriceRise: 0.45,
  momMinNearHigh: 0.90,
  momMinBuyVolRatio: 0.60,
  momInitialSol: 0.14,
  momAddSol: 0.10,
  momMaxStakeSol: 0.50,
  momAddMinUp: 0.20,
  momAddStep: 0.12,
  momAddMinDelay: 12,
  momAddMinNetShort: 2.0,
  momTakeProfit: 0.40,
  momStopLoss: 0.15,
  momMaxHoldSlots: 2200,
  momBigSellFrac: 0.10,
  momFadeNetSol: -3.5,

  pbEnabled: true,
  pbMinAgeSlots: 200,
  pbMinBuyers: 80,
  pbMaxTop3Share: 0.35,
  pbMinRqSol: 18,
  pbMaxRqSol: 70,
  pbMinDd: 0.22,
  pbMaxDd: 0.48,
  pbMinNetShortSol: 0.85,
  pbMinLastBuyFrac: 0.60,
  pbInitialSol: 0.18,
  pbMaxStakeSol: 0.30,
  pbTakeProfit: 0.35,
  pbStopLoss: 0.15,
  pbMaxHoldSlots: 1400,

  cooldownSlots: 600,
  maxEntriesPerCoin: 2,
  maxTotalExposureSol: 3.0,
  maxPortfolioDrawdownPause: 0.28,

  targetRoundTripCoins: 22,
  probePaceSecs: 14_400,
  probeSol: 0.011,
  probeMinRqSol: 2.0,
  probeMinAgeSlots: 20,
  probeMaxOpen: 1,
  minRoundTripBuyLamports: 10_000_000n,
};

const LAMPORTS_NUM = 1_000_000_000;
const FALLBACK_FEE_BPS = 125n;

function estimateSellValueLamports(
  tokens: bigint,
  vq: bigint,
  vt: bigint,
  rq: bigint,
  feeBps: bigint,
  txFee: bigint,
): bigint {
  if (tokens <= 0n || vt <= 0n || vq <= 0n) return 0n;
  let gross = (tokens * vq) / (vt + tokens);
  if (gross > rq) gross = rq;
  const fee = (gross * feeBps + BPS - 1n) / BPS;
  const net = gross - fee - txFee;
  return net > 0n ? net : 0n;
}

function safeBuyCapLamports(state: BotState, mint: Pubkey, marginBps: number): bigint {
  const raw = state.maxBuyLamports(mint);
  return (raw * BigInt(marginBps)) / BPS;
}

function solToLamports(sol: number): bigint {
  if (sol <= 0) return 0n;
  return BigInt(Math.floor(sol * LAMPORTS_NUM));
}

function computeTop3Share(buyerSol: Map<Pubkey, number>, totalBuySol: number): number {
  if (totalBuySol <= 0) return 1;
  let t1 = 0;
  let t2 = 0;
  let t3 = 0;
  for (const v of buyerSol.values()) {
    if (v > t1) {
      t3 = t2;
      t2 = t1;
      t1 = v;
    } else if (v > t2) {
      t3 = t2;
      t2 = v;
    } else if (v > t3) {
      t3 = v;
    }
  }
  return (t1 + t2 + t3) / totalBuySol;
}

interface FlowSnapshot {
  netShort: number;
  buyVolShort: number;
  sellVolShort: number;
  buysShort: number;
  sellsShort: number;
  buyersShort: number;
  startPriceShort: number;
  netOldHalf: number;
  netNewHalf: number;
  highMed: number;
  highLong: number;
  last10BuyRatio: number;
  lastIsBuy: boolean;
}

function computeFlow(c: CoinStats, slot: number, cfg: StrategyConfig): FlowSnapshot {
  const recent = c.recent;
  const shortCut = slot - cfg.shortWindow;
  const midCut = slot - cfg.shortWindow / 2;
  const medCut = slot - cfg.medWindow;

  let buyVolShort = 0;
  let sellVolShort = 0;
  let buysShort = 0;
  let sellsShort = 0;
  let netOldHalf = 0;
  let netNewHalf = 0;
  let startPriceShort = c.lastPrice;
  let highMed = 0;
  let highLong = 0;
  const buyersSet = new Set<Pubkey>();

  for (let i = recent.length - 1; i >= 0; i--) {
    const tr = recent[i]!;
    const dt = slot - tr.slot;
    if (dt > cfg.highWindow) break;
    if (tr.price > highLong) highLong = tr.price;
    if (tr.slot >= medCut && tr.price > highMed) highMed = tr.price;
    if (tr.slot >= shortCut) {
      startPriceShort = tr.price;
      const signed = tr.isBuy ? tr.sol : -tr.sol;
      if (tr.slot <= midCut) netOldHalf += signed;
      else netNewHalf += signed;
      if (tr.isBuy) {
        buyVolShort += tr.sol;
        buysShort += 1;
        buyersSet.add(tr.user);
      } else {
        sellVolShort += tr.sol;
        sellsShort += 1;
      }
    }
  }

  let l10Buy = 0;
  let l10Count = 0;
  const l10Start = Math.max(0, recent.length - 10);
  for (let i = l10Start; i < recent.length; i++) {
    l10Count += 1;
    if (recent[i]!.isBuy) l10Buy += 1;
  }

  return {
    netShort: buyVolShort - sellVolShort,
    buyVolShort,
    sellVolShort,
    buysShort,
    sellsShort,
    buyersShort: buyersSet.size,
    startPriceShort,
    netOldHalf,
    netNewHalf,
    highMed,
    highLong,
    last10BuyRatio: l10Count > 0 ? l10Buy / l10Count : 0,
    lastIsBuy: recent.length > 0 ? recent[recent.length - 1]!.isBuy : false,
  };
}

function tieredTrailDrop(gain: number): number | null {
  if (gain >= 0.75) return 0.12;
  if (gain >= 0.45) return 0.15;
  if (gain >= 0.25) return 0.18;
  return null;
}

export function createBot(cfg: StrategyConfig = DEFAULT_CFG) {
  const coins = new Map<Pubkey, CoinStats>();
  const openTracks = new Map<Pubkey, OpenTrack>();
  const probes = new Map<Pubkey, ProbeTrack>();

  // Track exact completed qualifying round trips (>= 0.01 SOL buy spend and closed).
  const roundTripBuyLamports = new Map<Pubkey, bigint>();
  const qualifiedCoins = new Set<Pubkey>();
  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;
  let peakEquityLamports = 0n;

  function ensureCoin(mint: Pubkey): CoinStats {
    let c = coins.get(mint);
    if (c === undefined) {
      c = {
        mint,
        createdSlot: null,
        creator: null,
        devBuySol: 0,
        devSold: false,
        devSoldSol: 0,
        tradeCount: 0,
        buyCount: 0,
        tinyBuyCount: 0,
        feeBps: Number(FALLBACK_FEE_BPS),
        buyerSol: new Map(),
        totalBuySol: 0,
        totalSellSol: 0,
        top3Share: 1,
        allTimeHigh: 0,
        lastTradeSlot: -1,
        lastPrice: 0,
        lastRqSol: 0,
        recent: [],
        entries: 0,
        cooldownUntil: -1,
        complete: false,
      };
      coins.set(mint, c);
    }
    return c;
  }

  return {
    onHello(state: BotState): void {
      peakEquityLamports = BigInt(state.hello.capital.lamports);
    },

    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      const cap = state.hello.caps.max_orders_per_batch;
      const txFee = state.txFeeLamports();
      const txFeeSol = Number(txFee) / LAMPORTS_NUM;

      // 1. Fold fills first to update round-trip guardrail accounting and position tracks.
      for (const f of batch.fills) {
        if (f.status === 'filled') {
          if (f.side === 'buy') {
            const prev = roundTripBuyLamports.get(f.mint) ?? 0n;
            roundTripBuyLamports.set(f.mint, prev + BigInt(f.quote_lamports));
            const tr = openTracks.get(f.mint);
            if (tr !== undefined) {
              tr.filled = true;
              tr.txPaidSol += Number(f.tx_fee_lamports) / LAMPORTS_NUM;
            }
            const pr = probes.get(f.mint);
            if (pr !== undefined) {
              pr.filledBuyLamports += BigInt(f.quote_lamports);
            }
          } else {
            const tr = openTracks.get(f.mint);
            if (tr !== undefined) {
              tr.txPaidSol += Number(f.tx_fee_lamports) / LAMPORTS_NUM;
              tr.realizedOutSol += Number(f.quote_lamports) / LAMPORTS_NUM;
            }
            if (!state.positions.has(f.mint)) {
              const bought = roundTripBuyLamports.get(f.mint) ?? 0n;
              if (bought >= cfg.minRoundTripBuyLamports) {
                qualifiedCoins.add(f.mint);
              }
              roundTripBuyLamports.delete(f.mint);
            }
          }
        } else if (f.status === 'failed') {
          const tr = openTracks.get(f.mint);
          if (tr !== undefined) {
            tr.txPaidSol += Number(f.tx_fee_lamports) / LAMPORTS_NUM;
          }
        }
      }

      // 2. Process batch events and keep rolling per-coin microstructure stats.
      const tradedThisBatch = new Set<Pubkey>();
      const bigSellThisBatch = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstBlockTime === null || e.block_time < firstBlockTime) firstBlockTime = e.block_time;
          if (lastBlockTime === null || e.block_time > lastBlockTime) lastBlockTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const c = ensureCoin(e.mint);
          c.createdSlot = e.slot;
          c.creator = e.creator;
        } else if (e.event === 'CompleteEvent') {
          const c = ensureCoin(e.mint);
          c.complete = true;
        } else if (e.event === 'TradeEvent') {
          const c = ensureCoin(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS_NUM;
          const vq = Number(e.virtual_quote_reserves);
          const vt = Number(e.virtual_token_reserves);
          const rq = Number(e.real_quote_reserves) / LAMPORTS_NUM;
          const price = vt > 0 ? vq / vt : 0;
          c.tradeCount += 1;
          c.feeBps = Number(e.fee_basis_points) + Number(e.creator_fee_basis_points);
          c.lastTradeSlot = e.slot;
          c.lastPrice = price;
          c.lastRqSol = rq;
          if (price > c.allTimeHigh) c.allTimeHigh = price;
          if (e.is_buy) {
            c.buyCount += 1;
            if (sol < 0.05) c.tinyBuyCount += 1;
            c.totalBuySol += sol;
            c.buyerSol.set(e.user, (c.buyerSol.get(e.user) ?? 0) + sol);
            if (c.creator !== null && e.user === c.creator) c.devBuySol += sol;
          } else {
            c.totalSellSol += sol;
            if (c.creator !== null && e.user === c.creator) {
              c.devSold = true;
              c.devSoldSol += sol;
            }
            const rqBefore = rq + sol;
            if (rqBefore > 0 && sol / rqBefore >= cfg.momBigSellFrac) {
              bigSellThisBatch.add(e.mint);
            }
          }
          c.recent.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user, price, rq });
          tradedThisBatch.add(e.mint);
        }
      }

      for (const mint of tradedThisBatch) {
        const c = coins.get(mint)!;
        const cutSlot = slot - cfg.keepSlots;
        let drop = 0;
        while (drop < c.recent.length && c.recent[drop]!.slot < cutSlot) drop += 1;
        if (drop > 0) c.recent.splice(0, drop);
        c.top3Share = computeTop3Share(c.buyerSol, c.totalBuySol);
      }

      const marks = new Map<Pubkey, Mark>();
      for (const m of batch.marks) marks.set(m.mint, m);

      const pendingBuyMints = new Set<Pubkey>();
      const pendingSellMints = new Set<Pubkey>();
      for (const p of state.pending.values()) {
        if (p.order.side === 'buy') pendingBuyMints.add(p.order.mint);
        else pendingSellMints.add(p.order.mint);
      }

      // Compute current mark-to-market equity for portfolio drawdown control.
      let equityLamports = state.cash;
      for (const [mint, pos] of state.positions) {
        const mk = marks.get(mint);
        const cv = state.curves.get(mint);
        const vq = mk !== undefined ? BigInt(mk.virtual_quote_reserves) : cv?.virtual_quote_reserves ?? 0n;
        const vt = mk !== undefined ? BigInt(mk.virtual_token_reserves) : cv?.virtual_token_reserves ?? 0n;
        const rq = mk !== undefined ? BigInt(mk.real_quote_reserves) : cv?.real_quote_reserves ?? 0n;
        const feeBps = BigInt(coins.get(mint)?.feeBps ?? Number(FALLBACK_FEE_BPS));
        equityLamports += estimateSellValueLamports(pos.token_amount, vq, vt, rq, feeBps, txFee);
      }
      if (equityLamports > peakEquityLamports) peakEquityLamports = equityLamports;
      const drawdown =
        peakEquityLamports > 0n
          ? Number(peakEquityLamports - equityLamports) / Number(peakEquityLamports)
          : 0;
      const tradingPaused = drawdown >= cfg.maxPortfolioDrawdownPause;

      const orders: OrderInput[] = [];

      // 3. Evaluate exits for open strategy positions first.
      for (const [mint, tr] of openTracks) {
        const pos = state.positions.get(mint);
        const cv = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingBuyMints.has(mint) && !pendingSellMints.has(mint)) {
            openTracks.delete(mint);
            const c = coins.get(mint);
            if (c !== undefined) {
              if (tr.filled) c.cooldownUntil = slot + cfg.cooldownSlots;
              else c.entries = Math.max(0, c.entries - 1);
            }
          }
          continue;
        }
        tr.filled = true;
        if (cv === undefined || cv.complete) continue;

        const c = coins.get(mint);
        const mk = marks.get(mint);
        const vq = mk !== undefined ? BigInt(mk.virtual_quote_reserves) : cv.virtual_quote_reserves;
        const vt = mk !== undefined ? BigInt(mk.virtual_token_reserves) : cv.virtual_token_reserves;
        const rq = mk !== undefined ? BigInt(mk.real_quote_reserves) : cv.real_quote_reserves;
        const feeBps = BigInt(c?.feeBps ?? Number(FALLBACK_FEE_BPS));
        const valSol = Number(estimateSellValueLamports(pos.token_amount, vq, vt, rq, feeBps, txFee)) / LAMPORTS_NUM;
        const costSol = Number(pos.cost_lamports) / LAMPORTS_NUM;
        tr.lastValueSol = valSol;
        if (valSol > tr.peakValueSol) tr.peakValueSol = valSol;

        const gain = costSol > 0 ? valSol / costSol - 1 : 0;
        const peakGain = costSol > 0 ? tr.peakValueSol / costSol - 1 : 0;
        const ageHeld = slot - tr.openedSlot;
        let shouldExit = tr.exiting;

        if (!shouldExit && tr.lane === 'momentum') {
          const drop = tieredTrailDrop(peakGain);
          if (gain >= cfg.momTakeProfit) shouldExit = true;
          else if (gain <= -cfg.momStopLoss) shouldExit = true;
          else if (drop !== null && valSol <= tr.peakValueSol * (1 - drop)) shouldExit = true;
          else if (bigSellThisBatch.has(mint)) shouldExit = true;
          else if (c !== undefined) {
            const fl = computeFlow(c, slot, cfg);
            if (fl.netShort <= cfg.momFadeNetSol && gain < 0.15) shouldExit = true;
          }
          if (!shouldExit && ageHeld >= cfg.momMaxHoldSlots && gain < 0.15) shouldExit = true;
        } else if (!shouldExit && tr.lane === 'pullback') {
          if (gain >= cfg.pbTakeProfit) shouldExit = true;
          else if (gain <= -cfg.pbStopLoss) shouldExit = true;
          else if (ageHeld >= cfg.pbMaxHoldSlots) shouldExit = true;
        }

        if (!shouldExit) continue;
        tr.exiting = true;
        if (pendingSellMints.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: cfg.sellSlippageBps,
        });
        pendingSellMints.add(mint);
      }

      // 4. Close any filled guardrail probes immediately.
      for (const [mint, pr] of probes) {
        const pos = state.positions.get(mint);
        const cv = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingBuyMints.has(mint) && !pendingSellMints.has(mint)) {
            probes.delete(mint);
          }
          continue;
        }
        if (cv === undefined || cv.complete) continue;
        if (pendingSellMints.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: cfg.sellSlippageBps,
        });
        pendingSellMints.add(mint);
        if (!pr.selling) pr.selling = true;
      }

      // Compute available capital, exposure, and open position slots.
      let freeCashLamports = state.freeCashLamports() - txFee * BigInt(orders.length);
      let openCount = state.committedPositionCount();
      let exposureSol = 0;
      for (const [mint, tr] of openTracks) {
        const posCost = Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS_NUM;
        exposureSol += Math.max(tr.investedSol, posCost);
      }

      // Check if guardrail probe sleeve needs a slot right now.
      let probeNeeded = false;
      if (firstBlockTime !== null && lastBlockTime !== null && qualifiedCoins.size < cfg.targetRoundTripCoins) {
        const elapsed = Math.max(0, lastBlockTime - firstBlockTime);
        const pace = Math.min(1, elapsed / cfg.probePaceSecs);
        const targetNow = Math.max(1, Math.ceil(cfg.targetRoundTripCoins * pace));
        probeNeeded = qualifiedCoins.size + probes.size < targetNow;
      }
      const reserveForProbe = probeNeeded && probes.size === 0 ? 1 : 0;

      // 5. Pyramid adds on existing winning momentum positions.
      if (!tradingPaused) {
        for (const mint of tradedThisBatch) {
          if (orders.length >= cap) break;
          const tr = openTracks.get(mint);
          if (tr === undefined || tr.lane !== 'momentum' || tr.exiting || !tr.filled) continue;
          if (pendingBuyMints.has(mint) || pendingSellMints.has(mint)) continue;
          if (tr.investedSol >= cfg.momMaxStakeSol - cfg.minOrderSol) continue;
          if (slot - tr.lastAddSlot < cfg.momAddMinDelay) continue;

          const c = coins.get(mint);
          const cv = state.curves.get(mint);
          const pos = state.positions.get(mint);
          if (c === undefined || cv === undefined || cv.complete || pos === undefined) continue;
          if (c.lastRqSol > cfg.momMaxRqSol) continue;

          const costSol = Number(pos.cost_lamports) / LAMPORTS_NUM;
          if (costSol <= 0 || tr.lastValueSol < costSol * (1 + cfg.momAddMinUp)) continue;
          if (c.lastPrice < tr.lastAddPrice * (1 + cfg.momAddStep)) continue;
          const fl = computeFlow(c, slot, cfg);
          if (fl.netShort < cfg.momAddMinNetShort) continue;

          const capSol = Number(safeBuyCapLamports(state, mint, cfg.reserveMarginBps)) / LAMPORTS_NUM;
          let amtSol = Math.min(
            capSol,
            cfg.momAddSol,
            cfg.momMaxStakeSol - tr.investedSol,
            cfg.maxTotalExposureSol - exposureSol,
          );
          const maxFreeSol = Number(freeCashLamports - txFee) / LAMPORTS_NUM;
          if (amtSol > maxFreeSol) amtSol = maxFreeSol;
          if (amtSol < cfg.minOrderSol) continue;

          const amtLamports = solToLamports(amtSol);
          if (amtLamports <= 0n || freeCashLamports < amtLamports + txFee) continue;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: amtLamports,
            max_slippage_bps: cfg.buySlippageBps,
          });
          pendingBuyMints.add(mint);
          freeCashLamports -= amtLamports + txFee;
          exposureSol += amtSol;
          tr.investedSol += amtSol;
          tr.lastAddPrice = c.lastPrice;
          tr.lastAddSlot = slot;
        }
      }

      // 6. New entries: momentum ladder first, then broad-demand pullback.
      if (!tradingPaused) {
        const candidates = [...tradedThisBatch].sort();
        for (const mint of candidates) {
          if (orders.length >= cap) break;
          if (openCount + reserveForProbe >= state.hello.caps.max_open_positions) break;
          if (openTracks.has(mint) || probes.has(mint) || state.positions.has(mint)) continue;
          if (pendingBuyMints.has(mint) || pendingSellMints.has(mint)) continue;

          const c = coins.get(mint);
          const cv = state.curves.get(mint);
          if (c === undefined || cv === undefined || cv.complete || c.createdSlot === null) continue;
          if (c.feeBps > cfg.maxTotalFeeBps) continue;
          if (c.entries >= cfg.maxEntriesPerCoin || slot < c.cooldownUntil) continue;
          const tinyFrac = c.buyCount > 0 ? c.tinyBuyCount / c.buyCount : 1;
          const avgBuySol = c.buyCount > 0 ? c.totalBuySol / c.buyCount : 0;
          if (tinyFrac > cfg.maxTinyBuyFrac || avgBuySol < cfg.minAvgBuySol) continue;

          const age = slot - c.createdSlot;
          const rqSol = c.lastRqSol;
          const buyers = c.buyerSol.size;
          const fl = computeFlow(c, slot, cfg);

          let lane: Lane | null = null;
          let wantSol = 0;

          // Lane 1: confirmed-momentum ladder
          if (
            age >= cfg.momMinAgeSlots &&
            buyers >= cfg.momMinBuyers &&
            c.top3Share <= cfg.momMaxTop3Share &&
            rqSol >= cfg.momMinRqSol &&
            rqSol <= cfg.momMaxRqSol &&
            fl.netShort >= cfg.momMinNetShortSol &&
            fl.buyersShort >= cfg.momMinBuyersShort &&
            fl.netNewHalf > 0 &&
            fl.netNewHalf >= fl.netOldHalf &&
            fl.startPriceShort > 0 &&
            fl.highMed > 0
          ) {
            const rise = c.lastPrice / fl.startPriceShort - 1;
            const totalVol = fl.buyVolShort + fl.sellVolShort;
            const buyVolRatio = totalVol > 0 ? fl.buyVolShort / totalVol : 0;
            if (
              rise >= cfg.momMinPriceRise &&
              rise <= cfg.momMaxPriceRise &&
              c.lastPrice >= fl.highMed * cfg.momMinNearHigh &&
              buyVolRatio >= cfg.momMinBuyVolRatio
            ) {
              lane = 'momentum';
              wantSol = cfg.momInitialSol;
            }
          }

          // Lane 2: broad-demand pullback
          if (
            lane === null &&
            cfg.pbEnabled &&
            age >= cfg.pbMinAgeSlots &&
            buyers >= cfg.pbMinBuyers &&
            c.top3Share <= cfg.pbMaxTop3Share &&
            rqSol >= cfg.pbMinRqSol &&
            rqSol <= cfg.pbMaxRqSol &&
            fl.highLong > 0 &&
            fl.lastIsBuy &&
            fl.netShort >= cfg.pbMinNetShortSol &&
            fl.last10BuyRatio >= cfg.pbMinLastBuyFrac
          ) {
            const dd = 1 - c.lastPrice / fl.highLong;
            if (dd >= cfg.pbMinDd && dd <= cfg.pbMaxDd) {
              lane = 'pullback';
              wantSol = cfg.pbInitialSol;
            }
          }

          if (lane === null) continue;
          const capSol = Number(safeBuyCapLamports(state, mint, cfg.reserveMarginBps)) / LAMPORTS_NUM;
          let amtSol = Math.min(capSol, wantSol, cfg.maxTotalExposureSol - exposureSol);
          const maxFreeSol = Number(freeCashLamports - txFee) / LAMPORTS_NUM;
          if (amtSol > maxFreeSol) amtSol = maxFreeSol;
          if (amtSol < cfg.minOrderSol) continue;

          const amtLamports = solToLamports(amtSol);
          if (amtLamports <= 0n || freeCashLamports < amtLamports + txFee) continue;

          orders.push({
            side: 'buy',
            mint,
            quote_lamports: amtLamports,
            max_slippage_bps: cfg.buySlippageBps,
          });
          pendingBuyMints.add(mint);
          freeCashLamports -= amtLamports + txFee;
          exposureSol += amtSol;
          openCount += 1;
          c.entries += 1;
          openTracks.set(mint, {
            lane,
            openedSlot: slot,
            entryPrice: c.lastPrice,
            lastAddPrice: c.lastPrice,
            lastAddSlot: slot,
            investedSol: amtSol,
            peakValueSol: 0,
            lastValueSol: 0,
            filled: false,
            exiting: false,
            txPaidSol: txFeeSol,
            realizedOutSol: 0,
          });
        }
      }

      // 7. Guardrail probe sleeve: minimal >= 0.01 SOL round trips across distinct liquid coins.
      if (probeNeeded && probes.size < cfg.probeMaxOpen && openCount < state.hello.caps.max_open_positions) {
        const probeCandidates = [...tradedThisBatch].sort();
        for (const mint of probeCandidates) {
          if (orders.length >= cap || probes.size >= cfg.probeMaxOpen) break;
          if (qualifiedCoins.has(mint) || roundTripBuyLamports.has(mint)) continue;
          if (openTracks.has(mint) || probes.has(mint) || state.positions.has(mint)) continue;
          if (pendingBuyMints.has(mint) || pendingSellMints.has(mint)) continue;

          const c = coins.get(mint);
          const cv = state.curves.get(mint);
          if (c === undefined || cv === undefined || cv.complete || c.createdSlot === null) continue;
          if (c.feeBps > cfg.maxTotalFeeBps) continue;
          if (slot - c.createdSlot < cfg.probeMinAgeSlots) continue;
          if (c.lastRqSol < cfg.probeMinRqSol) continue;

          const capLamports = safeBuyCapLamports(state, mint, cfg.reserveMarginBps);
          const amtLamports = solToLamports(cfg.probeSol);
          if (amtLamports > capLamports || amtLamports < cfg.minRoundTripBuyLamports) continue;
          if (freeCashLamports < amtLamports + txFee * 2n) break;

          orders.push({
            side: 'buy',
            mint,
            quote_lamports: amtLamports,
            max_slippage_bps: cfg.buySlippageBps,
          });
          pendingBuyMints.add(mint);
          freeCashLamports -= amtLamports + txFee;
          openCount += 1;
          probes.set(mint, {
            mint,
            selling: false,
            filledBuyLamports: 0n,
            startedSlot: slot,
          });
        }
      }

      return orders;
    },
  };
}

await runBot(createBot(DEFAULT_CFG));
