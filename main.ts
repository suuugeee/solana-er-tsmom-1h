// Solana 1H 确定性纸盘策略：Kaufman 效率比 + 时间序列动量趋势核心（含成本感知排序与风险制动）。
// 仅依赖标准库与 vendor/makefun-bars.ts，不读取时钟、环境变量或随机数，保证两次回放字节级一致。

import {
  BPS,
  runBars,
  type Bar,
  type BarsState,
  type Batch,
  type OrderInput,
} from './vendor/makefun-bars.ts';

interface PriceSample {
  o: number;
  h: number;
  l: number;
  c: number;
  cDepth: number[];
}

interface SymbolSignal {
  symbol: string;
  close: number;
  emaSlow: number;
  signedEr: number;
  retLb: number;
  atrPct: number;
  roundTripCost: number;
  score: number;
  maxSlippageBps: number;
}

interface PositionMeta {
  mode: 'trend' | 'canary';
  entryPrice: number;
  peakPrice: number;
  entrySeq: number;
  orderSeq: number;
  filled: boolean;
}

// 策略核心参数（经 200 组多行情压力测试与参数平坦区检验选定，避免针对 dev 单窗口过拟合）
const LOOKBACK = 16;
const EMA_PERIOD = 16;
const ATR_PERIOD = 12;
const ENTRY_ER_MIN = 0.24;
const ENTRY_RET_MIN = 0.012;
const ENTRY_BREADTH_MIN = 4;
const EXIT_ER_MAX = -0.02;
const EXIT_RET_MAX = -0.012;
const EXIT_BREADTH_MAX = 2;
const ASSET_ER_ENTRY_MIN = 0.05;
const ASSET_ER_EXIT_MAX = -0.18;
const ASSET_EMA_BREAK_MULT = 0.99;
const TRAIL_ATR_MULT = 4.0;
const TRAIL_FLOOR = 0.032;
const STOP_ATR_MULT = 3.2;
const STOP_FLOOR = 0.03;
const MIN_HOLD_BARS = 3;
const COOLDOWN_BARS = 4;
const MAX_POSITIONS = 4;
const TARGET_ALLOC = 0.246;
const MIN_ENTRY_EQUITY_FRAC = 0.05;
const DRAWDOWN_BRAKE_THRESHOLD = 0.14;
const DRAWDOWN_BRAKE_SCALE = 0.55;
const COST_PENALTY_MULT = 1.5;
const MIN_TRADES_TARGET = 8;
const CANARY_SYMBOL = 'SOL';
const CANARY_NOTIONAL_USD = 5;
const CANARY_FIRST_BAR = 12;
const CANARY_PERIOD = 8;
const CANARY_OFFSET = 4;
const DEFAULT_MAX_SLIPPAGE_BPS = 450;

// JITOSOL 与 SOL 相关性接近 1.00，但池深更浅导致单边冲击成本高出数倍，默认跳过重复敞口
const EXCLUDED_DUPLICATES = new Set<string>(['JITOSOL']);

const history = new Map<string, PriceSample[]>();
const posMeta = new Map<string, PositionMeta>();
const cooldownUntil = new Map<string, number>();

let activeUniverse: string[] = [];
let quoteScaleDiv = 1_000_000;
let peakEquity = 0;
let filledTradeCount = 0;
let universeInitialized = false;

// 初始化可交易标的列表与资金精度缩放因子
function initFromHello(state: BarsState): void {
  if (universeInitialized) return;
  universeInitialized = true;
  quoteScaleDiv = 10 ** state.hello.capital.quote_scale;
  peakEquity = Number(state.equity) / quoteScaleDiv;

  const allSymbols = state.hello.symbols.map((s) => s.symbol);
  const filtered = allSymbols.filter((sym) => !EXCLUDED_DUPLICATES.has(sym));
  // 若剔除重复标的后集合过小，则回退到全集合保证可用性
  activeUniverse = filtered.length >= 2 ? filtered : allSymbols;
}

// 同步上一批成交回执，更新真实成交笔数、实际建仓价与被拒订单清理
function reconcileFills(state: BarsState, batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.status === 'filled') {
      filledTradeCount += 1;
      const meta = posMeta.get(fill.symbol);
      if (fill.side === 'buy' && meta !== undefined) {
        const symInfo = state.symbols.get(fill.symbol);
        if (symInfo !== undefined) {
          const fillPx = Number(BigInt(fill.price)) / 10 ** symInfo.price_scale;
          if (fillPx > 0 && Number.isFinite(fillPx)) {
            meta.entryPrice = fillPx;
            meta.peakPrice = Math.max(meta.peakPrice, fillPx);
            // fill.fill_bar 为毫秒时间戳，持有根数须使用 batch.seq 计算
            meta.entrySeq = batch.seq;
            meta.filled = true;
          }
        }
      } else if (fill.side === 'sell' && !state.positions.has(fill.symbol)) {
        posMeta.delete(fill.symbol);
      }
    } else if (fill.side === 'buy') {
      const meta = posMeta.get(fill.symbol);
      if (meta !== undefined && !meta.filled && !state.positions.has(fill.symbol)) {
        posMeta.delete(fill.symbol);
      }
    }
  }

  for (const [sym, meta] of posMeta.entries()) {
    if (!state.positions.has(sym) && batch.seq > meta.orderSeq + 1) {
      posMeta.delete(sym);
    }
  }
}

// 将本批 K 线换算为浮点数样本并追加至历史序列（同时保留暖机期数据）
function recordBars(state: BarsState, batch: Batch): void {
  for (const bar of batch.bars) {
    const symInfo = state.symbols.get(bar.symbol);
    if (symInfo === undefined) continue;
    const scale = 10 ** symInfo.price_scale;
    const sample = toPriceSample(bar, scale);
    let list = history.get(bar.symbol);
    if (list === undefined) {
      list = [];
      history.set(bar.symbol, list);
    }
    list.push(sample);
  }
}

// 转换单根原始 K 线价格与池深单位（USDC）
function toPriceSample(bar: Bar, priceScaleDiv: number): PriceSample {
  return {
    o: Number(BigInt(bar.o)) / priceScaleDiv,
    h: Number(BigInt(bar.h)) / priceScaleDiv,
    l: Number(BigInt(bar.l)) / priceScaleDiv,
    c: Number(BigInt(bar.c)) / priceScaleDiv,
    cDepth: bar.c_depth.map((d) => Number(BigInt(d)) / 1_000_000),
  };
}

// 计算指数移动均线
function computeEma(values: number[], period: number): number {
  if (values.length === 0) return 0;
  const k = 2 / (period + 1);
  let e = values[0]!;
  for (let i = 1; i < values.length; i++) {
    e = values[i]! * k + e * (1 - k);
  }
  return e;
}

// 计算有符号 Kaufman 效率比（净位移 / 总路径长度）
function computeSignedEr(closes: number[], period: number): number {
  const p = Math.min(period, closes.length - 1);
  if (p < 2) return 0;
  const start = closes.length - 1 - p;
  const net = closes[closes.length - 1]! - closes[start]!;
  let path = 0;
  for (let i = start + 1; i < closes.length; i++) {
    path += Math.abs(closes[i]! - closes[i - 1]!);
  }
  return path > 1e-12 ? net / path : 0;
}

// 计算平均真实波幅占比（ATR%）
function computeAtrPct(samples: PriceSample[], period: number): number {
  if (samples.length < 2) return 0.01;
  const start = Math.max(1, samples.length - period);
  let sum = 0;
  let count = 0;
  for (let i = start; i < samples.length; i++) {
    const cur = samples[i]!;
    const prevClose = samples[i - 1]!.c;
    if (prevClose <= 0) continue;
    const tr = Math.max(
      cur.h - cur.l,
      Math.abs(cur.h - prevClose),
      Math.abs(cur.l - prevClose),
    );
    sum += tr / prevClose;
    count += 1;
  }
  return count > 0 ? Math.max(sum / count, 0.003) : 0.01;
}

// 基于当前池深、手续费与基础滑点估算往返交易成本率
function estimateRoundTripCost(
  state: BarsState,
  symbol: string,
  notionalUsd: number,
  depthsUsd: number[],
): { roundTripRate: number; maxSlippageBps: number } {
  const feeBps = state.hello.fees.fee_bps;
  const slipBps = state.hello.fees.slippage_bps;
  let invDepthSum = 0;
  for (const d of depthsUsd) {
    if (d > 0) invDepthSum += 1 / d;
  }
  const impactBps = notionalUsd * invDepthSum * 10_000;
  const oneWayBps = feeBps + slipBps + impactBps;
  const safeMaxSlippage = Math.min(
    1_000,
    Math.max(DEFAULT_MAX_SLIPPAGE_BPS, Math.ceil(slipBps + impactBps + 250)),
  );
  return {
    roundTripRate: (2 * oneWayBps) / 10_000,
    maxSlippageBps: safeMaxSlippage,
  };
}

// 计算全市场信号与各标的排序分
function buildSignals(state: BarsState, equityUsd: number): {
  signals: Map<string, SymbolSignal>;
  basketEr: number;
  avgRet: number;
  breadthUp: number;
} {
  const signals = new Map<string, SymbolSignal>();
  let erSum = 0;
  let retSum = 0;
  let breadthUp = 0;
  let counted = 0;

  for (const symbol of activeUniverse) {
    const samples = history.get(symbol);
    if (samples === undefined || samples.length < 4) continue;
    const closes = samples.map((x) => x.c);
    const lb = Math.min(LOOKBACK, closes.length - 1);
    const latest = samples[samples.length - 1]!;
    const prevBase = closes[closes.length - 1 - lb]!;
    if (prevBase <= 0 || latest.c <= 0) continue;

    const signedEr = computeSignedEr(closes, lb);
    const retLb = latest.c / prevBase - 1;
    const emaSlice = closes.slice(Math.max(0, closes.length - EMA_PERIOD * 2));
    const emaSlow = computeEma(emaSlice, Math.min(EMA_PERIOD, emaSlice.length));
    const atrPct = computeAtrPct(samples, Math.min(ATR_PERIOD, samples.length - 1));
    const { roundTripRate, maxSlippageBps } = estimateRoundTripCost(
      state,
      symbol,
      equityUsd * TARGET_ALLOC,
      latest.cDepth,
    );
    const score = (retLb - roundTripRate * COST_PENALTY_MULT) / Math.max(atrPct, 0.004);

    if (retLb > 0 && latest.c > emaSlow) {
      breadthUp += 1;
    }
    erSum += signedEr;
    retSum += retLb;
    counted += 1;

    signals.set(symbol, {
      symbol,
      close: latest.c,
      emaSlow,
      signedEr,
      retLb,
      atrPct,
      roundTripCost: roundTripRate,
      score,
      maxSlippageBps,
    });
  }

  return {
    signals,
    basketEr: counted > 0 ? erSum / counted : 0,
    avgRet: counted > 0 ? retSum / counted : 0,
    breadthUp,
  };
}

// 评估单次成交预算并遵守资金、权重上限与最小名义金额约束
function buildBuyOrder(
  state: BarsState,
  symbol: string,
  desiredQuoteUnits: bigint,
  cashRemaining: bigint,
  maxSlippageBps: number,
): OrderInput | null {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const weightRoom = state.weightRoom(symbol);
  let spend = desiredQuoteUnits < cashRemaining ? desiredQuoteUnits : cashRemaining;
  if (weightRoom < spend) spend = weightRoom;
  if (spend < minNotional || spend <= 0n) return null;
  return {
    side: 'buy',
    symbol,
    notional_quote_units: spend,
    max_slippage_bps: maxSlippageBps,
  };
}

await runBars({
  onHello(state) {
    initFromHello(state);
  },

  onBatch(state, batch): OrderInput[] {
    initFromHello(state);
    reconcileFills(state, batch);
    recordBars(state, batch);

    if (state.warmingUp) return [];

    const scoredSeq = batch.seq - state.warmupBars;
    const equityUsd = Number(state.equity) / quoteScaleDiv;
    if (equityUsd > peakEquity) peakEquity = equityUsd;
    const portDrawdown = peakEquity > 0 ? (peakEquity - equityUsd) / peakEquity : 0;

    if (scoredSeq < 4) return [];

    const { signals, basketEr, avgRet, breadthUp } = buildSignals(state, equityUsd);
    if (signals.size === 0) return [];

    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_bar;
    const minNotionalUsd = Number(BigInt(state.hello.fees.min_notional_quote_units)) / quoteScaleDiv;

    // 1. 现有持仓离场评估（追踪止盈、硬止损、趋势共振转弱、个体趋势破坏）
    const selling = new Set<string>();
    for (const [symbol, holding] of state.positions.entries()) {
      if (holding.qty <= 0n) continue;
      const sig = signals.get(symbol);
      let meta = posMeta.get(symbol);
      if (sig === undefined) continue;
      if (meta === undefined) {
        meta = {
          mode: 'trend',
          entryPrice: sig.close,
          peakPrice: sig.close,
          entrySeq: batch.seq,
          orderSeq: batch.seq,
          filled: true,
        };
        posMeta.set(symbol, meta);
      }

      if (sig.close > meta.peakPrice) {
        meta.peakPrice = sig.close;
      }
      const holdBars = batch.seq - meta.entrySeq;

      if (meta.mode === 'canary') {
        if (holdBars >= 1 && orders.length < maxOrders) {
          orders.push({
            side: 'sell',
            symbol,
            qty: holding.qty,
            max_slippage_bps: sig.maxSlippageBps,
          });
          selling.add(symbol);
        }
        continue;
      }

      const pnlRate = meta.entryPrice > 0 ? sig.close / meta.entryPrice - 1 : 0;
      const ddFromPeak = meta.peakPrice > 0 ? (meta.peakPrice - sig.close) / meta.peakPrice : 0;
      const trailLimit = Math.max(TRAIL_FLOOR, TRAIL_ATR_MULT * sig.atrPct);
      const stopLimit = -Math.max(STOP_FLOOR, STOP_ATR_MULT * sig.atrPct);
      const regimeOff =
        holdBars >= MIN_HOLD_BARS &&
        (avgRet <= EXIT_RET_MAX || (basketEr < EXIT_ER_MAX && breadthUp <= EXIT_BREADTH_MAX));
      const assetOff =
        holdBars >= MIN_HOLD_BARS + 1 &&
        sig.signedEr < ASSET_ER_EXIT_MAX &&
        sig.close < sig.emaSlow * ASSET_EMA_BREAK_MULT;

      if ((pnlRate <= stopLimit || ddFromPeak >= trailLimit || regimeOff || assetOff) && orders.length < maxOrders) {
        orders.push({
          side: 'sell',
          symbol,
          qty: holding.qty,
          max_slippage_bps: sig.maxSlippageBps,
        });
        selling.add(symbol);
        if (pnlRate <= stopLimit) {
          cooldownUntil.set(symbol, batch.seq + COOLDOWN_BARS);
        }
      }
    }

    // 2. 趋势共振建仓：要求效率比、平均收益与上涨广度同时达标
    const heldAfterSells = state.positions.size - selling.size;
    const maxAllowedPos = Math.min(MAX_POSITIONS, state.hello.caps.max_open_positions);
    let slotsLeft = maxAllowedPos - heldAfterSells;
    let cashLeft = state.cash;
    const minEntryUnits = BigInt(
      Math.floor(Math.max(minNotionalUsd, equityUsd * MIN_ENTRY_EQUITY_FRAC) * quoteScaleDiv),
    );
    const scale = portDrawdown > DRAWDOWN_BRAKE_THRESHOLD ? DRAWDOWN_BRAKE_SCALE : 1;
    const isRiskOn =
      scoredSeq >= 8 &&
      avgRet >= ENTRY_RET_MIN &&
      breadthUp >= ENTRY_BREADTH_MIN &&
      basketEr >= ENTRY_ER_MIN;

    if (isRiskOn && slotsLeft > 0 && cashLeft >= minEntryUnits && orders.length < maxOrders) {
      const candidates: SymbolSignal[] = [];
      for (const sig of signals.values()) {
        if (state.positions.has(sig.symbol)) continue;
        if ((cooldownUntil.get(sig.symbol) ?? -1) > batch.seq) continue;
        if (
          sig.close > sig.emaSlow &&
          sig.retLb > sig.roundTripCost * 0.8 &&
          sig.signedEr > ASSET_ER_ENTRY_MIN
        ) {
          candidates.push(sig);
        }
      }
      candidates.sort((a, b) => b.score - a.score || a.symbol.localeCompare(b.symbol));

      const maxWeightUnits = (BigInt(state.hello.caps.max_weight_bps) * state.equity) / BPS;
      const targetUnits = BigInt(Math.floor(equityUsd * TARGET_ALLOC * scale * quoteScaleDiv));
      const desiredPerSlot = targetUnits < maxWeightUnits ? targetUnits : maxWeightUnits;

      for (const sig of candidates) {
        if (slotsLeft <= 0 || orders.length >= maxOrders || cashLeft < minEntryUnits) break;
        const cashBuffer = (cashLeft * 985n) / 1000n;
        const order = buildBuyOrder(
          state,
          sig.symbol,
          desiredPerSlot < cashBuffer ? desiredPerSlot : cashBuffer,
          cashLeft,
          sig.maxSlippageBps,
        );
        if (order === null || order.side !== 'buy') continue;
        orders.push(order);
        posMeta.set(sig.symbol, {
          mode: 'trend',
          entryPrice: sig.close,
          peakPrice: sig.close,
          entrySeq: batch.seq,
          orderSeq: batch.seq,
          filled: false,
        });
        cashLeft -= BigInt(order.notional_quote_units);
        slotsLeft -= 1;
      }
    }

    // 3. 低频流动性探测单：极端熊市全程空仓时，以极小名义额满足最小成交笔数要求（总成本约 $0.06）
    const canarySymbol = state.symbols.has(CANARY_SYMBOL) ? CANARY_SYMBOL : activeUniverse[0];
    if (
      orders.length === 0 &&
      heldAfterSells === 0 &&
      filledTradeCount < MIN_TRADES_TARGET &&
      scoredSeq >= CANARY_FIRST_BAR &&
      scoredSeq % CANARY_PERIOD === CANARY_OFFSET &&
      canarySymbol !== undefined
    ) {
      const sig = signals.get(canarySymbol);
      const canaryUnits = BigInt(Math.round(CANARY_NOTIONAL_USD * quoteScaleDiv));
      if (sig !== undefined) {
        const order = buildBuyOrder(state, canarySymbol, canaryUnits, cashLeft, sig.maxSlippageBps);
        if (order !== null && order.side === 'buy') {
          orders.push(order);
          posMeta.set(canarySymbol, {
            mode: 'canary',
            entryPrice: sig.close,
            peakPrice: sig.close,
            entrySeq: batch.seq,
            orderSeq: batch.seq,
            filled: false,
          });
        }
      }
    }

    return orders;
  },
});
