import { runBot, type Batch, type Bot, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

interface CurveState {
  vq: bigint;
  rq: bigint;
  vt: bigint;
  rt: bigint;
}

interface BotOffset {
  quote: bigint;
  tokens: bigint;
}

interface WinTrade {
  slot: number;
  u: string;
  isBuy: boolean;
  sol: number;
}

interface MintTrack {
  cSlot: number;
  initRt: number;
  bal: Map<string, number>;
  e3Set: Set<string>;
  win: WinTrade[];
  rec: CurveState | null;
  rq: number;
  rqPeak: number;
  status: 'NONE' | 'OPEN' | 'CLOSED' | 'COMPLETED';
  entryTier: 'NONE' | 'A' | 'PACE';
  entryRq: number;
  peakRqSinceEntry: number;
  buyFills: number;
  lastBuySlot: number;
  firstFillSlot: number;
  peakMarkVal: number;
  lastTokens: bigint;
  harvested1: boolean;
  harvested2: boolean;
  paceDone: boolean;
  cooldownUntil: number;
}

interface PosMark {
  val: bigint;
  s: CurveState;
  tokenAmount: bigint;
  costLamports: bigint;
}

function ceilDiv(a: bigint, b: bigint): bigint {
  return (a + b - 1n) / b;
}

/**
 * Exact replica of simulator self-impact reserve shifting, including boundary scaling
 * when bot net tokens exceed recorded real tokens or net proceeds exceed recorded real quote.
 */
function offsetReserves(rec: CurveState, off: BotOffset | undefined): CurveState {
  if (!off || (off.quote === 0n && off.tokens === 0n)) {
    return { vq: rec.vq, rq: rec.rq, vt: rec.vt, rt: rec.rt };
  }
  let num = 1n;
  let den = 1n;
  if (off.tokens > rec.rt) {
    num = rec.rt;
    den = off.tokens;
  }
  if (off.quote < 0n) {
    const negQ = -off.quote;
    if (rec.rq * den < num * negQ) {
      num = rec.rq;
      den = negQ;
    }
  }
  const q = (off.quote * num) / den;
  const t = (off.tokens * num) / den;
  return { vq: rec.vq + q, rq: rec.rq + q, vt: rec.vt - t, rt: rec.rt - t };
}

function quoteSellExact(tokens: bigint, s: CurveState, pBps: bigint, cBps: bigint): { q: bigint; proceeds: bigint } {
  if (tokens <= 0n || s.vt + tokens <= 0n) return { q: 0n, proceeds: 0n };
  const q = (tokens * s.vq) / (s.vt + tokens);
  const pf = ceilDiv(q * pBps, 10_000n);
  const cf = ceilDiv(q * cBps, 10_000n);
  return { q, proceeds: q - pf - cf };
}

function quoteBuyTokensExact(spend: bigint, s: CurveState, pBps: bigint, cBps: bigint): bigint {
  if (spend <= 0n || s.vq <= 0n || s.vt <= 0n || s.rt <= 0n) return 0n;
  const pf = ceilDiv(spend * pBps, 10_000n);
  const cf = ceilDiv(spend * cBps, 10_000n);
  const netQ = spend > pf + cf ? spend - pf - cf : 0n;
  if (netQ <= 0n) return 0n;
  const t = (netQ * s.vt) / (s.vq + netQ);
  return t <= s.rt ? t : s.rt;
}

/**
 * Binary-search maximum sellable token quantity so gross quote output stays within s.rq,
 * preventing max_order_size rejections after partial profit harvests.
 */
function clampSellTokens(wantTokens: bigint, s: CurveState, pBps: bigint, cBps: bigint): bigint {
  if (wantTokens <= 0n || s.rq <= 0n) return 0n;
  if (quoteSellExact(wantTokens, s, pBps, cBps).q <= s.rq) return wantTokens;
  let lo = 0n;
  let hi = wantTokens;
  while (lo < hi) {
    const mid = (lo + hi + 1n) >> 1n;
    if (quoteSellExact(mid, s, pBps, cBps).q <= s.rq) lo = mid;
    else hi = mid - 1n;
  }
  return lo;
}

const CFG = {
  minRq: 4.0,
  maxRqEntry: 55.0,
  maxE3: 0.03,
  minHolders: 28,
  minUb30: 8,
  minNet10: 0.15,
  maxTop3: 0.55,
  maxTop1: 0.265,
  // 6h minimum activity safeguard (guarantees >= 20 distinct mints in sparse windows)
  paceTargetMints: 26,
  paceMinFloorLate: 22,
  paceLateElapsed: 0.68,
  paceWindowSlots: 54_000,
  paceSizeSol: 0.0112,
  // Base positioning & pyramiding
  maxConcurrentA: 4,
  stage0Fills: 12,
  stage0CapFrac: 0.17,
  stage1Fills: 18,
  rqGate1: 0.99,
  stage1CapFrac: 0.30,
  maxBuyFills: 20,
  rqGate2: 1.05,
  maxPosEquityFrac: 0.35,
  maxAddRq: 66.0,
  totalExposureCapFrac: 0.72,
  cashReserveFrac: 0.02,
  maxPendingBuysPerMint: 2,
  pipeMinFills: 7,
  pipeMinGain: 0.15,
  addMinNet5: 0.03,
  // High-equity compounding boost (activates only after >= 90% profit cushion is built)
  highEqThreshold: 19.0,
  highEqStage0Cap: 0.24,
  highEqStage1Cap: 0.40,
  highEqMaxPosFrac: 0.62,
  highEqMaxFills: 38,
  highEqExpCap: 0.90,
  highEqMaxAddRq: 72.0,
  // CPPI drawdown risk budget
  ddSoftStart: 0.09,
  ddSoftEnd: 0.18,
  ddMinScale: 0.25,
  ddFreeze: 0.38,
  // Exits & profit locking
  slPct: 0.28,
  trailPct: 0.34,
  wideArmCurveMult: 1.65,
  wideArmGain: 1.10,
  wideTrailPct: 0.42,
  ultraArmGain: 2.20,
  ultraTrailPct: 0.48,
  highRqTightFrom: 55.0,
  highRqTightUntil: 75.0,
  highRqTrail: 0.26,
  highRqSkipIfStrongNet10: 2.0,
  harvestRq1: 48.0,
  harvestFrac1: 0.30,
  harvestRq2: 68.0,
  harvestFrac2: 0.40,
  staleSlots: 120,
  staleMinGain: 0.12,
  rqFloorExit: 0.65,
};

export function createStrategyBot(): Bot {
  const mints = new Map<string, MintTrack>();
  const offsets = new Map<string, BotOffset>();
  const countedMints = new Set<string>();
  const mintBuyCum = new Map<string, bigint>();
  let eqPeak = 10.0;
  let firstSlot = -1;

  function getMint(mint: string, cSlot: number, initRt?: string): MintTrack {
    let m = mints.get(mint);
    if (!m) {
      m = {
        cSlot,
        initRt: initRt ? Number(initRt) : 793_100_000_000_000,
        bal: new Map(),
        e3Set: new Set(),
        win: [],
        rec: null,
        rq: 0,
        rqPeak: 0,
        status: 'NONE',
        entryTier: 'NONE',
        entryRq: 0,
        peakRqSinceEntry: 0,
        buyFills: 0,
        lastBuySlot: -1,
        firstFillSlot: -1,
        peakMarkVal: 0,
        lastTokens: 0n,
        harvested1: false,
        harvested2: false,
        paceDone: false,
        cooldownUntil: 0,
      };
      mints.set(mint, m);
    }
    return m;
  }

  function computeFeatures(m: MintTrack, curSlot: number) {
    while (m.win.length > 0 && m.win[0]!.slot < curSlot - 30) m.win.shift();
    if (!m.rec) return null;
    const circ = m.initRt - Number(m.rec.rt);
    if (circ <= 0) return null;
    let eh3 = 0;
    for (const w of m.e3Set) eh3 += m.bal.get(w) ?? 0;
    const e3 = eh3 / circ;

    let holders = 0;
    const vals: number[] = [];
    const cut = circ * 0.0005;
    for (const v of m.bal.values()) {
      if (v > cut) {
        holders++;
        vals.push(v);
      }
    }
    let top1 = 1.0;
    let top3 = 1.0;
    if (vals.length > 0) {
      vals.sort((a, b) => b - a);
      top1 = (vals[0] ?? 0) / circ;
      top3 = ((vals[0] ?? 0) + (vals[1] ?? 0) + (vals[2] ?? 0)) / circ;
    }

    const ub30 = new Set<string>();
    let net5 = 0;
    let net10 = 0;
    for (let i = 0; i < m.win.length; i++) {
      const t = m.win[i]!;
      const ds = curSlot - t.slot;
      if (t.isBuy) {
        ub30.add(t.u);
        if (ds <= 10) net10 += t.sol;
        if (ds <= 5) net5 += t.sol;
      } else {
        if (ds <= 10) net10 -= t.sol;
        if (ds <= 5) net5 -= t.sol;
      }
    }
    return { rq: m.rq, e3, holders, top1, top3, ub30: ub30.size, net5, net10 };
  }

  function safeMaxOrder(s: CurveState, maxOrderBps: number): bigint {
    return (s.rq * BigInt(maxOrderBps)) / 10_000n;
  }

  function pruneMintHistory(m: MintTrack): void {
    m.bal.clear();
    m.e3Set.clear();
    m.win.length = 0;
  }

  return {
    onHello(state: BotState): void {
      eqPeak = Number(state.cash) / 1e9;
    },

    onBatch(state: BotState, batch: Batch): OrderInput[] {
      if (firstSlot < 0) firstSlot = batch.slot;
      const caps = state.hello.caps;
      const fees = state.hello.fees;
      const pBps = BigInt(fees.protocol_bps_fallback);
      const cBps = BigInt(fees.creator_bps_fallback);
      const txFee = state.txFeeLamports();

      // 1. Update self-impact offsets & lifecycle only from confirmed fills
      for (const f of batch.fills) {
        if (f.status !== 'filled') continue;
        let off = offsets.get(f.mint);
        if (!off) {
          off = { quote: 0n, tokens: 0n };
          offsets.set(f.mint, off);
        }
        const qLam = BigInt(f.quote_lamports);
        const fLam = BigInt(f.fee_lamports);
        const tk = BigInt(f.token_amount);
        if (f.side === 'buy') {
          off.quote += qLam - fLam;
          off.tokens += tk;
          mintBuyCum.set(f.mint, (mintBuyCum.get(f.mint) ?? 0n) + qLam);
          const m = mints.get(f.mint);
          if (m) {
            if (m.status !== 'OPEN') {
              m.status = 'OPEN';
              m.firstFillSlot = f.slot;
              m.entryRq = m.rq;
              m.peakRqSinceEntry = m.rq;
              m.peakMarkVal = 0;
              m.lastTokens = 0n;
              m.harvested1 = false;
              m.harvested2 = false;
            }
            m.buyFills++;
          }
        } else {
          off.quote -= qLam + fLam;
          off.tokens -= tk;
          if ((mintBuyCum.get(f.mint) ?? 0n) >= 10_000_000n) countedMints.add(f.mint);
          const pos = state.positions.get(f.mint);
          if (!pos || pos.token_amount <= 0n) {
            const m = mints.get(f.mint);
            if (m && m.status !== 'COMPLETED') {
              const cid = f.client_id || '';
              if (cid.startsWith('_')) {
                m.status = 'COMPLETED';
                pruneMintHistory(m);
              } else if (m.entryTier === 'PACE') {
                m.status = 'NONE';
                m.paceDone = true;
                m.buyFills = 0;
              } else {
                m.status = 'CLOSED';
                m.buyFills = 0;
                m.cooldownUntil = f.slot + 15;
                pruneMintHistory(m);
              }
            }
          }
        }
      }

      // 2. Process incoming events
      const touched = new Set<string>();
      for (const ev of batch.events) {
        if (ev.event === 'CreateEvent') {
          getMint(ev.mint, ev.slot, ev.real_token_reserves);
        } else if (ev.event === 'TradeEvent') {
          const m = getMint(ev.mint, ev.slot);
          const tk = Number(ev.token_amount);
          const cur = (m.bal.get(ev.user) ?? 0) + (ev.is_buy ? tk : -tk);
          if (cur > 1) m.bal.set(ev.user, cur);
          else m.bal.delete(ev.user);
          if (ev.is_buy && ev.slot <= m.cSlot + 3) m.e3Set.add(ev.user);
          m.win.push({ slot: ev.slot, u: ev.user, isBuy: ev.is_buy, sol: Number(ev.sol_amount) / 1e9 });
          m.rec = {
            vq: BigInt(ev.virtual_quote_reserves),
            rq: BigInt(ev.real_quote_reserves),
            vt: BigInt(ev.virtual_token_reserves),
            rt: BigInt(ev.real_token_reserves),
          };
          m.rq = Number(m.rec.rq) / 1e9;
          if (m.rq > m.rqPeak) m.rqPeak = m.rq;
          if (m.status === 'OPEN' && m.rq > m.peakRqSinceEntry) m.peakRqSinceEntry = m.rq;
          touched.add(ev.mint);
        } else if (ev.event === 'CompleteEvent') {
          const m = mints.get(ev.mint);
          if (m) {
            m.status = 'COMPLETED';
            pruneMintHistory(m);
          }
        }
      }

      // 3. Track pending order counts & committed quote amounts via PendingOrder.order
      const pendingBuyCnt = new Map<string, number>();
      const pendingBuyLam = new Map<string, bigint>();
      const pendingSellMints = new Set<string>();
      let totalPendingBuyLam = 0n;
      for (const p of state.pending.values()) {
        if (p.order.side === 'buy') {
          const mt = p.order.mint;
          const qLam = BigInt(p.order.quote_lamports);
          pendingBuyCnt.set(mt, (pendingBuyCnt.get(mt) ?? 0) + 1);
          pendingBuyLam.set(mt, (pendingBuyLam.get(mt) ?? 0n) + qLam);
          totalPendingBuyLam += qLam;
        } else {
          pendingSellMints.add(p.order.mint);
        }
      }

      // 4. Mark positions & compute CPPI envelope
      let equityLam = state.cash;
      let totalOpenCostLam = totalPendingBuyLam;
      let openACount = 0;
      let openPaceCount = 0;
      const posMarks = new Map<string, PosMark>();
      for (const [mint, pos] of state.positions.entries()) {
        const m = mints.get(mint);
        totalOpenCostLam += pos.cost_lamports;
        if (m && m.entryTier === 'PACE') openPaceCount++;
        else if (m) openACount++;
        if (!m || !m.rec) continue;
        const off = offsets.get(mint);
        const s = offsetReserves(m.rec, off);
        const tk = clampSellTokens(pos.token_amount, s, pBps, cBps);
        const q = quoteSellExact(tk, s, pBps, cBps);
        const val = q.proceeds > txFee ? q.proceeds - txFee : 0n;
        equityLam += val;
        posMarks.set(mint, { val, s, tokenAmount: pos.token_amount, costLamports: pos.cost_lamports });
      }
      const eqSol = Number(equityLam) / 1e9;
      if (eqSol > eqPeak) eqPeak = eqSol;
      const curDd = eqPeak > 0 ? (eqPeak - eqSol) / eqPeak : 0;

      const isHighEq = eqSol >= CFG.highEqThreshold;
      const activeStage0Cap = isHighEq ? CFG.highEqStage0Cap : CFG.stage0CapFrac;
      const activeStage1Cap = isHighEq ? CFG.highEqStage1Cap : CFG.stage1CapFrac;
      const activeMaxPosFrac = isHighEq ? CFG.highEqMaxPosFrac : CFG.maxPosEquityFrac;
      const activeMaxFills = isHighEq ? CFG.highEqMaxFills : CFG.maxBuyFills;
      const activeExpCap = isHighEq ? CFG.highEqExpCap : CFG.totalExposureCapFrac;
      const activeMaxAddRq = isHighEq ? CFG.highEqMaxAddRq : CFG.maxAddRq;

      let ddMult = 1.0;
      if (curDd >= CFG.ddFreeze) ddMult = 0.0;
      else if (curDd > CFG.ddSoftStart) {
        const ratio = Math.min(1, (curDd - CFG.ddSoftStart) / (CFG.ddSoftEnd - CFG.ddSoftStart));
        ddMult = Math.max(CFG.ddMinScale, 1.0 - ratio * (1.0 - CFG.ddMinScale));
      }

      const orders: OrderInput[] = [];
      const soldThisBatch = new Set<string>();
      const sortedPosMarks = [...posMarks.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

      // 5. Exits & partial harvests
      for (const [mint, info] of sortedPosMarks) {
        if (orders.length >= caps.max_orders_per_batch) break;
        if (pendingSellMints.has(mint)) continue;
        const m = mints.get(mint);
        if (!m || m.status === 'COMPLETED') continue;
        const vSol = Number(info.val) / 1e9;
        const costSol = Number(info.costLamports) / 1e9;
        if (costSol <= 0) continue;

        if (m.lastTokens > 0n && info.tokenAmount < m.lastTokens) {
          m.peakMarkVal = (m.peakMarkVal * Number(info.tokenAmount)) / Number(m.lastTokens);
        }
        m.lastTokens = info.tokenAmount;

        if (vSol > m.peakMarkVal) m.peakMarkVal = vSol;
        const peakGain = (m.peakMarkVal - costSol) / costSol;
        const pnlPct = (vSol - costSol) / costSol;
        const ddFromPeak = m.peakMarkVal > 0 ? (m.peakMarkVal - vSol) / m.peakMarkVal : 0;
        const holdSlots = m.firstFillSlot >= 0 ? batch.slot - m.firstFillSlot : 0;

        if (m.entryTier === 'PACE') {
          if (holdSlots >= 30 || pnlPct >= 0.08 || pnlPct <= -0.07 || m.rq < CFG.rqFloorExit) {
            const safeTk = clampSellTokens(info.tokenAmount, info.s, pBps, cBps);
            if (safeTk > 0n && quoteSellExact(safeTk, info.s, pBps, cBps).proceeds > txFee && state.cash >= txFee) {
              orders.push({ side: 'sell', mint, token_amount: safeTk, max_slippage_bps: 9900 });
              soldThisBatch.add(mint);
            }
          }
          continue;
        }

        const curveRatio = m.entryRq > 0 ? (30 + m.peakRqSinceEntry) / (30 + m.entryRq) : 1.0;
        const curvePriceMult = curveRatio * curveRatio;
        let trail = CFG.trailPct;
        if (peakGain >= CFG.ultraArmGain || curvePriceMult >= 3.0) trail = CFG.ultraTrailPct;
        else if (peakGain >= CFG.wideArmGain || curvePriceMult >= CFG.wideArmCurveMult) trail = CFG.wideTrailPct;

        if (m.rq >= CFG.highRqTightFrom && m.rq < CFG.highRqTightUntil) {
          const feat = computeFeatures(m, batch.slot);
          if (!feat || feat.net10 < CFG.highRqSkipIfStrongNet10) {
            trail = Math.min(trail, CFG.highRqTrail);
          }
        }

        const staleHit = holdSlots >= CFG.staleSlots && pnlPct < CFG.staleMinGain;
        const fullExit = pnlPct <= -CFG.slPct || ddFromPeak >= trail || staleHit || m.rq < CFG.rqFloorExit;

        let sellTokens = 0n;
        if (fullExit) {
          sellTokens = info.tokenAmount;
        } else if (!m.harvested1 && m.rq >= CFG.harvestRq1 && pnlPct >= 0.35) {
          sellTokens = (info.tokenAmount * BigInt(Math.round(CFG.harvestFrac1 * 100))) / 100n;
          m.harvested1 = true;
        } else if (!m.harvested2 && m.rq >= CFG.harvestRq2 && pnlPct >= 0.75) {
          sellTokens = (info.tokenAmount * BigInt(Math.round(CFG.harvestFrac2 * 100))) / 100n;
          m.harvested2 = true;
        }

        if (sellTokens > 0n) {
          const safeTk = clampSellTokens(sellTokens, info.s, pBps, cBps);
          if (safeTk > 0n && quoteSellExact(safeTk, info.s, pBps, cBps).proceeds > txFee && state.cash >= txFee) {
            orders.push({ side: 'sell', mint, token_amount: safeTk, max_slippage_bps: 9900 });
            soldThisBatch.add(mint);
          }
        }
      }

      let freeCash = state.freeCashLamports();
      const minCashReserve = BigInt(Math.floor(Number(equityLam) * CFG.cashReserveFrac));
      const maxTotalExposure = BigInt(Math.floor(Number(equityLam) * activeExpCap));
      const spendableCash = (): bigint => {
        const cashRoom = freeCash > minCashReserve ? freeCash - minCashReserve : 0n;
        const expRoom = maxTotalExposure > totalOpenCostLam ? maxTotalExposure - totalOpenCostLam : 0n;
        return cashRoom < expRoom ? cashRoom : expRoom;
      };

      // 6. Pipelined pyramiding on confirmed momentum
      if (ddMult > 0) {
        for (const [mint, info] of sortedPosMarks) {
          if (orders.length >= caps.max_orders_per_batch) break;
          if (soldThisBatch.has(mint) || pendingSellMints.has(mint)) continue;
          const pCnt = pendingBuyCnt.get(mint) ?? 0;
          if (pCnt >= CFG.maxPendingBuysPerMint) continue;
          const m = mints.get(mint);
          if (!m || !m.rec || m.status === 'COMPLETED' || m.entryTier === 'PACE') continue;
          if (m.harvested1 || m.harvested2) continue;
          if (m.buyFills + pCnt >= activeMaxFills) continue;
          if (m.rq > activeMaxAddRq) continue;
          if (batch.slot - m.lastBuySlot < 1) continue;

          const costSol = Number(info.costLamports) / 1e9;
          const pnlPct = (Number(info.val) / 1e9 - costSol) / Math.max(0.01, costSol);
          if (pCnt >= 1 && (m.buyFills < CFG.pipeMinFills || pnlPct < CFG.pipeMinGain)) continue;

          const feat = computeFeatures(m, batch.slot);
          if (!feat || feat.e3 > CFG.maxE3 * 1.15 || feat.net5 < CFG.addMinNet5) continue;

          const rqMult = m.entryRq > 0 ? m.rq / m.entryRq : 1.0;
          let allowedFills = CFG.stage0Fills;
          let sCap = activeStage0Cap;
          if (rqMult >= CFG.rqGate2 || pnlPct >= 0.08) {
            allowedFills = activeMaxFills;
            sCap = activeMaxPosFrac;
          } else if (rqMult >= CFG.rqGate1 || pnlPct >= 0.0) {
            allowedFills = CFG.stage1Fills;
            sCap = activeStage1Cap;
          }
          if (m.buyFills + pCnt >= allowedFills) continue;

          const committedCost = info.costLamports + (pendingBuyLam.get(mint) ?? 0n);
          const maxPosLam = BigInt(Math.floor(eqSol * sCap * ddMult * 1e9));
          if (committedCost >= maxPosLam) continue;

          const maxOrd = safeMaxOrder(info.s, caps.max_order_bps_of_real_reserve);
          const remain = maxPosLam - committedCost;
          let qAmt = maxOrd < remain ? maxOrd : remain;
          const avail = spendableCash();
          if (qAmt + txFee > avail) qAmt = avail > txFee + 5_000n ? avail - txFee - 5_000n : 0n;
          if (qAmt >= 10_000_000n && qAmt >= maxOrd / 2n && quoteBuyTokensExact(qAmt, info.s, pBps, cBps) > 0n) {
            orders.push({ side: 'buy', mint, quote_lamports: qAmt, max_slippage_bps: 3500 });
            m.lastBuySlot = batch.slot;
            freeCash -= qAmt + txFee;
            totalOpenCostLam += qAmt;
          }
        }
      }

      // 7. New entries (deterministic tie-break)
      let slotsLeft = caps.max_open_positions - state.committedPositionCount();
      if (ddMult > 0 && slotsLeft > 0 && orders.length < caps.max_orders_per_batch) {
        const candidates: Array<{ mint: string; m: MintTrack; tier: 'A' | 'PACE'; score: number }> = [];
        const paceElapsed = Math.min(1, (batch.slot - firstSlot) / CFG.paceWindowSlots);
        const needPace = countedMints.size < Math.ceil(CFG.paceTargetMints * (0.15 + paceElapsed));
        const needPaceCatchup = paceElapsed >= CFG.paceLateElapsed && countedMints.size < CFG.paceMinFloorLate && openPaceCount === 0;

        for (const mint of touched) {
          const m = mints.get(mint);
          if (!m || !m.rec) continue;
          if (state.positions.has(mint) || pendingBuyCnt.has(mint) || soldThisBatch.has(mint)) continue;
          if (m.status === 'OPEN' || m.status === 'COMPLETED' || m.status === 'CLOSED') continue;
          if (batch.slot < m.cooldownUntil) continue;
          if (m.rq > CFG.maxRqEntry) continue;

          const feat = computeFeatures(m, batch.slot);
          if (!feat) continue;

          const isTierA =
            openACount < CFG.maxConcurrentA &&
            feat.rq >= CFG.minRq &&
            feat.e3 <= CFG.maxE3 &&
            feat.holders >= CFG.minHolders &&
            feat.ub30 >= CFG.minUb30 &&
            feat.net10 >= CFG.minNet10 &&
            feat.top3 <= CFG.maxTop3 &&
            feat.top1 <= CFG.maxTop1;

          const isPaceStd =
            needPace &&
            !isTierA &&
            !m.paceDone &&
            !mintBuyCum.has(mint) &&
            feat.rq >= 2.0 &&
            feat.e3 <= 0.15 &&
            feat.holders >= 20 &&
            feat.top3 <= 0.35 &&
            feat.net5 > 0.05;

          const isPaceLate =
            needPaceCatchup &&
            !isTierA &&
            !isPaceStd &&
            !m.paceDone &&
            !mintBuyCum.has(mint) &&
            feat.rq >= 1.5 &&
            feat.e3 <= 0.40 &&
            feat.holders >= 12 &&
            feat.top3 <= 0.45 &&
            feat.net5 > 0.0;

          if (isTierA || isPaceStd || isPaceLate) {
            const tier = isTierA ? 'A' : 'PACE';
            const score = (isTierA ? 1000 : isPaceStd ? 20 : 5) + feat.holders * 0.5 + feat.ub30 - feat.e3 * 500 + feat.net10;
            candidates.push({ mint, m, tier, score });
          }
        }

        candidates.sort((a, b) => (b.score - a.score) || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));
        for (const c of candidates) {
          if (slotsLeft <= 0 || orders.length >= caps.max_orders_per_batch) break;
          if (c.tier === 'PACE' && state.committedPositionCount() >= 3) continue;
          if (c.tier !== 'PACE' && openACount >= CFG.maxConcurrentA) continue;
          const off = offsets.get(c.mint);
          const s = offsetReserves(c.m.rec!, off);
          const maxOrd = safeMaxOrder(s, caps.max_order_bps_of_real_reserve);
          let qAmt =
            c.tier === 'PACE'
              ? BigInt(Math.floor(CFG.paceSizeSol * 1e9))
              : BigInt(Math.floor(eqSol * activeStage0Cap * ddMult * 1e9));
          if (maxOrd < qAmt) qAmt = maxOrd;
          const avail = spendableCash();
          if (qAmt + txFee > avail) qAmt = avail > txFee + 5_000n ? avail - txFee - 5_000n : 0n;
          if (qAmt >= 10_000_000n && quoteBuyTokensExact(qAmt, s, pBps, cBps) > 0n) {
            orders.push({ side: 'buy', mint: c.mint, quote_lamports: qAmt, max_slippage_bps: 3500 });
            c.m.lastBuySlot = batch.slot;
            c.m.entryTier = c.tier;
            freeCash -= qAmt + txFee;
            totalOpenCostLam += qAmt;
            if (c.tier !== 'PACE') openACount++;
            else openPaceCount++;
            slotsLeft--;
          }
        }
      }

      return orders;
    },
  };
}

await runBot(createStrategyBot());
