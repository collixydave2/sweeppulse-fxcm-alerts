import { splitClosedAndLiveBars } from './marketData.js';

/**
 * Detects pivot highs and lows using exact symmetric lookback (len left, len right),
 * returning arrays of { barIndex, time, price } ordered by confirmation bar time.
 * A pivot at index `p = i - len` confirms on closed bar `i`.
 *
 * When `allowLeftTies` is true (matching TradingView's built-in `ta.pivothigh` /
 * `ta.pivotlow` used on the HTF sweep tracker), older equal highs/lows on the left
 * do not disqualify the rightmost pivot, while equal bars on the right still do.
 */
function findConfirmedPivots(bars, len, { allowLeftTies = false } = {}) {
  const pivots = [];
  if (!Array.isArray(bars) || bars.length < len * 2 + 1) return pivots;

  for (let i = len * 2; i < bars.length; i++) {
    const p = i - len;
    const candHigh = bars[p].high;
    const candLow = bars[p].low;

    let isHigh = true;
    let isLow = true;
    for (let j = p - len; j <= p + len; j++) {
      if (j === p) continue;
      const rejectEqual = !allowLeftTies || j > p;
      if (rejectEqual ? bars[j].high >= candHigh : bars[j].high > candHigh) isHigh = false;
      if (rejectEqual ? bars[j].low <= candLow : bars[j].low < candLow) isLow = false;
      if (!isHigh && !isLow) break;
    }

    if (isHigh) {
      pivots.push({ type: 'HIGH', price: candHigh, pivotTime: bars[p].time, confirmTime: bars[i].time });
    }
    if (isLow) {
      pivots.push({ type: 'LOW', price: candLow, pivotTime: bars[p].time, confirmTime: bars[i].time });
    }
  }
  return pivots;
}

export function createEmptyState(symbol) {
  return {
    symbol,
    bullWaitChoch: false,
    bullSweepLow: null,
    bullSweepClose: null,
    bullSweptLvl: null,
    bullMssLine: null,
    bullSweepTime: null,
    bullWait50: false,
    bullEntry50: null,
    bullStop50: null,
    bullMss50: null,
    bullChochTime: null,
    bearWaitChoch: false,
    bearSweepHigh: null,
    bearSweepClose: null,
    bearSweptLvl: null,
    bearMssLine: null,
    bearSweepTime: null,
    bearWait50: false,
    bearEntry50: null,
    bearStop50: null,
    bearMss50: null,
    bearChochTime: null,
    inTrade: false,
    tradeDir: null,
    tradeEntry: null,
    tradeStop: null,
    tradeTp: null,
    tradeMssLine: null,
    tradeSweptLvl: null,
    tradeBeMoved: false,
    tradeFillTime: 0,
    active5mHigh: null,
    active5mLow: null,
    lastProcessedBarTime: 0,
    lastAlertedTapKey: '',
    lastAlertedBeKey: '',
    lastAlertedOutcomeKey: '',
    lastPrice: null,
    statusLabel: 'Scanning 5m liquidity pools',
  };
}

/**
 * Matches TradingView Pine Script `SweepPulse_5m_1m.pine` (`nSub > 0 ? ltf[k] : htf`)
 * by prepending HTF bars strictly older than the earliest available LTF bar so full
 * historical HTF replays match TradingView's exact W / BE / L counts.
 */
export function buildPineHybridLtfBars(bars1m = [], bars5m = []) {
  if (!Array.isArray(bars1m) || bars1m.length === 0) return Array.isArray(bars5m) ? bars5m : [];
  if (!Array.isArray(bars5m) || bars5m.length === 0) return bars1m;
  const firstLtfTime = bars1m[0].time;
  const prefixHtf = bars5m.filter((b) => b && Number.isFinite(b.time) && b.time < firstLtfTime);
  return prefixHtf.length ? [...prefixHtf, ...bars1m] : bars1m;
}

/**
 * Evaluates 5m Liquidity Sweep (wick & close inside) -> 1m CHoCH (body close) -> 50% Entry.
 *
 * When `prevState` is null/empty (first run), replays recent bars to build current live
 * state without emitting historical alerts. On subsequent runs (`prevState.lastProcessedBarTime > 0`),
 * only events on bars strictly newer than `prevState.lastProcessedBarTime` (plus live 50% tap)
 * are returned in `events`.
 */
export function evaluateSetup({
  symbol,
  bars1m,
  bars5m,
  prevState = null,
  settings = {},
  nowSec = Math.floor(Date.now() / 1000),
  coldStartCatchupSec = 0,
}) {
  const ltfMinutes = Math.max(1, Number(settings.ltfMinutes ?? 1));
  const htfMinutes = Math.max(ltfMinutes, Number(settings.htfMinutes ?? 5));
  const ltfStepSec = ltfMinutes * 60;
  const htfStepSec = htfMinutes * 60;
  const htfPivotLen = Number(settings.htfPivotLen ?? 2);
  const ltfPivotLen = Number(settings.ltfPivotLen ?? 6);
  const htfPoolSize = Number(settings.htfPoolSize ?? 6);
  const maxChochWaitBars = Number(settings.maxChochWaitBars ?? 30);
  const maxEntryWaitBars = Number(settings.maxEntryWaitBars ?? 45);
  const targetRR = Number(settings.targetRR ?? 10.0);
  const singleActiveSetup = settings.singleActiveSetup !== false;
  const requireSweepCandleClose = settings.requireSweepCandleClose !== false;
  const minSlAtrMult = Number(settings.minSlAtrMult ?? 1.0);
  const beTriggerR = Number(settings.beTriggerR ?? 1.5);
  const allowLongs = settings.allowLongs !== false;
  const allowShorts = settings.allowShorts !== false;

  const { closedBars: closed5m } = splitClosedAndLiveBars(bars5m, htfStepSec, nowSec);
  const { closedBars: closed1m, liveBar: live1m } = splitClosedAndLiveBars(bars1m, ltfStepSec, nowSec);

  if (closed5m.length < htfPivotLen * 2 + 2 || closed1m.length < ltfPivotLen * 2 + 2) {
    const base = prevState ? { ...createEmptyState(symbol), ...prevState } : createEmptyState(symbol);
    base.lastPrice = live1m?.close ?? closed1m[closed1m.length - 1]?.close ?? null;
    base.statusLabel = 'Insufficient bar history';
    return { nextState: base, events: [], closedTrades: [] };
  }

  // 1. Precompute HTF pivots & liquidity sweep events across closed HTF bars
  const pivots5m = findConfirmedPivots(closed5m, htfPivotLen, { allowLeftTies: true });
  const pivots5mByConfirm = new Map();
  for (const pv of pivots5m) {
    if (!pivots5mByConfirm.has(pv.confirmTime)) pivots5mByConfirm.set(pv.confirmTime, []);
    pivots5mByConfirm.get(pv.confirmTime).push(pv);
  }

  const swingHighs5m = [];
  const swingLows5m = [];
  // List HTF bar close timestamps (bar.time + htfStepSec) -> sweep events confirmed at that HTF close
  const sweepsList = [];

  for (const bar5 of closed5m) {
    const newPivs = pivots5mByConfirm.get(bar5.time);
    if (newPivs) {
      for (const pv of newPivs) {
        if (pv.type === 'HIGH') {
          swingHighs5m.push(pv.price);
          if (swingHighs5m.length > htfPoolSize) swingHighs5m.shift();
        } else {
          swingLows5m.push(pv.price);
          if (swingLows5m.length > htfPoolSize) swingLows5m.shift();
        }
      }
    }

    let bullSweep = null;
    for (let i = swingLows5m.length - 1; i >= 0; i--) {
      const lvl = swingLows5m[i];
      if (bar5.low < lvl && bar5.close > lvl) {
        if (!requireSweepCandleClose || bar5.close >= bar5.open) {
          bullSweep = {
            direction: 'LONG',
            sweptLevel: lvl,
            sweepExtreme: bar5.low,
            sweepClose: bar5.close,
            confirmTime: bar5.time + htfStepSec,
          };
        }
        swingLows5m.splice(i, 1);
      } else if (bar5.close < lvl) {
        swingLows5m.splice(i, 1);
      }
    }

    let bearSweep = null;
    for (let i = swingHighs5m.length - 1; i >= 0; i--) {
      const lvl = swingHighs5m[i];
      if (bar5.high > lvl && bar5.close < lvl) {
        if (!requireSweepCandleClose || bar5.close <= bar5.open) {
          bearSweep = {
            direction: 'SHORT',
            sweptLevel: lvl,
            sweepExtreme: bar5.high,
            sweepClose: bar5.close,
            confirmTime: bar5.time + htfStepSec,
          };
        }
        swingHighs5m.splice(i, 1);
      } else if (bar5.close > lvl) {
        swingHighs5m.splice(i, 1);
      }
    }

    if (bullSweep || bearSweep) {
      sweepsList.push({ confirmTime: bar5.time + htfStepSec, bullSweep, bearSweep });
    }
  }

  // 2. Precompute 1m pivots
  const pivots1m = findConfirmedPivots(closed1m, ltfPivotLen);
  const pivots1mByConfirm = new Map();
  for (const pv of pivots1m) {
    if (!pivots1mByConfirm.has(pv.confirmTime)) pivots1mByConfirm.set(pv.confirmTime, []);
    pivots1mByConfirm.get(pv.confirmTime).push(pv);
  }

  // 3. Replay 1m closed bars deterministically to produce current state, emitting alerts only
  //    for bars strictly newer than `prevLastBarTime` (when initializing, emitCount = 0).
  const isInitialized = Boolean(prevState && prevState.lastProcessedBarTime > 0);
  const catchupSec = !isInitialized ? Math.max(0, Number(coldStartCatchupSec) || 0) : 0;
  const coldCatchupFloorSec = catchupSec > 0 ? nowSec - catchupSec : Number.MAX_SAFE_INTEGER;
  const shouldEmitClosedBar = (barOpenSec) => (
    isInitialized
      ? barOpenSec > prevState.lastProcessedBarTime
      : (barOpenSec + ltfStepSec) >= coldCatchupFloorSec
  );
  const allowLiveEmit = isInitialized || catchupSec > 0;
  let lastAlertedTapKey = prevState?.lastAlertedTapKey || '';
  let lastAlertedBeKey = prevState?.lastAlertedBeKey || '';
  let lastAlertedOutcomeKey = prevState?.lastAlertedOutcomeKey || '';

  const state = createEmptyState(symbol);
  state.active5mHigh = swingHighs5m.length ? swingHighs5m[swingHighs5m.length - 1] : null;
  state.active5mLow = swingLows5m.length ? swingLows5m[swingLows5m.length - 1] : null;

  let last1mSwingHigh = null;
  let last1mSwingLow = null;
  let prev1mClose = null;
  let rmaAtr1m = null;
  let swIdx = 0;
  const first1mTime = closed1m[0]?.time ?? 0;
  while (swIdx < sweepsList.length && sweepsList[swIdx].confirmTime < first1mTime) {
    swIdx++;
  }
  let bullSweepBarIdx = -1;
  let bearSweepBarIdx = -1;
  let bullChochBarIdx = -1;
  let bearChochBarIdx = -1;
  const events = [];
  const closedTrades = [];

  for (let barIdx = 0; barIdx < closed1m.length; barIdx++) {
    const bar1 = closed1m[barIdx];
    const tr1m = prev1mClose == null
      ? (bar1.high - bar1.low)
      : Math.max(
          bar1.high - bar1.low,
          Math.abs(bar1.high - prev1mClose),
          Math.abs(bar1.low - prev1mClose)
        );
    prev1mClose = bar1.close;
    rmaAtr1m = rmaAtr1m == null ? tr1m : ((rmaAtr1m * 13 + tr1m) / 14);

    // 1. Update 1m pivots confirmed on this closed 1m bar
    const new1mPivs = pivots1mByConfirm.get(bar1.time);
    if (new1mPivs) {
      for (const pv of new1mPivs) {
        if (pv.type === 'HIGH') {
          last1mSwingHigh = pv.price;
          if (state.bullWaitChoch && pv.price > state.bullSweepLow) {
            if (pv.pivotTime >= state.bullSweepTime || pv.price > state.bullSweepClose) {
              state.bullMssLine = state.bullMssLine == null ? pv.price : Math.min(state.bullMssLine, pv.price);
            }
          }
        } else {
          last1mSwingLow = pv.price;
          if (state.bearWaitChoch && pv.price < state.bearSweepHigh) {
            if (pv.pivotTime >= state.bearSweepTime || pv.price < state.bearSweepClose) {
              state.bearMssLine = state.bearMssLine == null ? pv.price : Math.max(state.bearMssLine, pv.price);
            }
          }
        }
      }
    }

    // 2. Release an active open trade when SL, BE, or Target RR hits (matching Pine Script)
    if (state.inTrade && bar1.time > state.tradeFillTime) {
      const effSl = state.tradeBeMoved ? state.tradeEntry : state.tradeStop;
      const hitSl = state.tradeDir === 'LONG' ? bar1.low <= effSl : bar1.high >= effSl;
      const hitTp = state.tradeDir === 'LONG' ? bar1.high >= state.tradeTp : bar1.low <= state.tradeTp;
      const closed = hitSl || hitTp;
      if (closed) {
        const outcomeKey = `${state.tradeDir}_${state.tradeFillTime}_${state.tradeEntry}`;
        if (hitSl || hitTp) {
          closedTrades.push({
            symbol,
            direction: state.tradeDir,
            eventType: hitSl ? 'SL_HIT' : 'TP_HIT',
            isBeStop: hitSl ? Boolean(state.tradeBeMoved) : false,
            exitPrice: hitSl ? effSl : state.tradeTp,
            entry50: state.tradeEntry,
            mssLine: state.tradeMssLine ?? state.tradeEntry,
            sweepExtreme: state.tradeStop,
            sweptLevel: state.tradeSweptLvl ?? state.tradeStop,
            tradeTp: state.tradeTp,
            tradeFillTime: state.tradeFillTime || bar1.time,
            currentPrice: bar1.close,
            barTime: bar1.time,
          });
        }
        if ((hitSl || hitTp) && shouldEmitClosedBar(bar1.time) && lastAlertedOutcomeKey !== outcomeKey) {
          events.push({
            symbol,
            direction: state.tradeDir,
            eventType: hitSl ? 'SL_HIT' : 'TP_HIT',
            isBeStop: hitSl ? Boolean(state.tradeBeMoved) : false,
            exitPrice: hitSl ? effSl : state.tradeTp,
            entry50: state.tradeEntry,
            mssLine: state.tradeMssLine ?? state.tradeEntry,
            sweepExtreme: state.tradeStop,
            sweptLevel: state.tradeSweptLvl ?? state.tradeStop,
            tradeTp: state.tradeTp,
            tradeFillTime: state.tradeFillTime || bar1.time,
            currentPrice: bar1.close,
            barTime: bar1.time,
          });
          lastAlertedOutcomeKey = outcomeKey;
        }
        state.inTrade = false;
        state.tradeDir = null;
        state.tradeEntry = null;
        state.tradeStop = null;
        state.tradeTp = null;
        state.tradeMssLine = null;
        state.tradeSweptLvl = null;
        state.tradeBeMoved = false;
        state.tradeFillTime = 0;
      } else if (beTriggerR > 0 && !state.tradeBeMoved) {
        const risk = Math.abs(state.tradeEntry - state.tradeStop);
        const fav = state.tradeDir === 'LONG' ? (bar1.high - state.tradeEntry) : (state.tradeEntry - bar1.low);
        if (risk > 0 && fav >= risk * beTriggerR) {
          state.tradeBeMoved = true;
          const beKey = `${state.tradeDir}_${state.tradeFillTime}_${state.tradeEntry}`;
          if (shouldEmitClosedBar(bar1.time) && lastAlertedBeKey !== beKey) {
            events.push({
              symbol,
              direction: state.tradeDir,
              eventType: 'BREAKEVEN_TRIGGERED',
              beTriggerR,
              entry50: state.tradeEntry,
              mssLine: state.tradeMssLine ?? state.tradeEntry,
              sweepExtreme: state.tradeStop,
              sweptLevel: state.tradeSweptLvl ?? state.tradeStop,
              tradeTp: state.tradeTp,
              tradeFillTime: state.tradeFillTime,
              currentPrice: bar1.close,
              barTime: bar1.time,
            });
            lastAlertedBeKey = beKey;
          }
        }
      }
    }

    // 3. Check pending 50% entry tap on subsequent closed intrabars before arming/confirming new setups
    if (state.bullWait50 && bar1.time > state.bullChochTime) {
      const stopHit = bar1.low < state.bullStop50;
      const timeExpired = (barIdx - bullChochBarIdx) > maxEntryWaitBars;
      if (stopHit || timeExpired) {
        if (shouldEmitClosedBar(bar1.time)) {
          events.push({
            symbol,
            direction: 'LONG',
            eventType: 'SETUP_EXPIRED',
            expireReason: stopHit ? 'INVALIDATED_BEFORE_FILL' : 'TIME_EXPIRED',
            entry50: state.bullEntry50,
            mssLine: state.bullMss50,
            sweepExtreme: state.bullStop50,
            sweptLevel: state.bullSweptLvl,
            currentPrice: bar1.close,
            barTime: bar1.time,
          });
        }
        state.bullWait50 = false;
      } else if (bar1.low <= state.bullEntry50) {
        const tapKey = `LONG_${state.bullChochTime}_${state.bullEntry50}`;
        if (shouldEmitClosedBar(bar1.time) && lastAlertedTapKey !== tapKey) {
          events.push({
            symbol,
            direction: 'LONG',
            eventType: 'ENTRY_50_TAPPED',
            entry50: state.bullEntry50,
            mssLine: state.bullMss50,
            sweepExtreme: state.bullStop50,
            sweptLevel: state.bullSweptLvl,
            currentPrice: bar1.close,
            barTime: bar1.time,
          });
          lastAlertedTapKey = tapKey;
        }
        if (singleActiveSetup || !state.inTrade) {
          const dist = Math.abs(state.bullEntry50 - state.bullStop50);
          state.inTrade = true;
          state.tradeDir = 'LONG';
          state.tradeEntry = state.bullEntry50;
          state.tradeStop = state.bullStop50;
          state.tradeTp = state.bullEntry50 + dist * targetRR;
          state.tradeMssLine = state.bullMss50;
          state.tradeSweptLvl = state.bullSweptLvl;
          state.tradeBeMoved = false;
          state.tradeFillTime = bar1.time;
        }
        state.bullWait50 = false;
      }
    }

    if (state.bearWait50 && bar1.time > state.bearChochTime) {
      const stopHit = bar1.high > state.bearStop50;
      const timeExpired = (barIdx - bearChochBarIdx) > maxEntryWaitBars;
      if (stopHit || timeExpired) {
        if (shouldEmitClosedBar(bar1.time)) {
          events.push({
            symbol,
            direction: 'SHORT',
            eventType: 'SETUP_EXPIRED',
            expireReason: stopHit ? 'INVALIDATED_BEFORE_FILL' : 'TIME_EXPIRED',
            entry50: state.bearEntry50,
            mssLine: state.bearMss50,
            sweepExtreme: state.bearStop50,
            sweptLevel: state.bearSweptLvl,
            currentPrice: bar1.close,
            barTime: bar1.time,
          });
        }
        state.bearWait50 = false;
      } else if (bar1.high >= state.bearEntry50) {
        const tapKey = `SHORT_${state.bearChochTime}_${state.bearEntry50}`;
        if (shouldEmitClosedBar(bar1.time) && lastAlertedTapKey !== tapKey) {
          events.push({
            symbol,
            direction: 'SHORT',
            eventType: 'ENTRY_50_TAPPED',
            entry50: state.bearEntry50,
            mssLine: state.bearMss50,
            sweepExtreme: state.bearStop50,
            sweptLevel: state.bearSweptLvl,
            currentPrice: bar1.close,
            barTime: bar1.time,
          });
          lastAlertedTapKey = tapKey;
        }
        if (singleActiveSetup || !state.inTrade) {
          const dist = Math.abs(state.bearStop50 - state.bearEntry50);
          state.inTrade = true;
          state.tradeDir = 'SHORT';
          state.tradeEntry = state.bearEntry50;
          state.tradeStop = state.bearStop50;
          state.tradeTp = state.bearEntry50 - dist * targetRR;
          state.tradeMssLine = state.bearMss50;
          state.tradeSweptLvl = state.bearSweptLvl;
          state.tradeBeMoved = false;
          state.tradeFillTime = bar1.time;
        }
        state.bearWait50 = false;
      }
    }

    // 4. Arm sweep if not already waiting / active (carry forward across any session gap)
    let sweepBull = null;
    let sweepBear = null;
    while (swIdx < sweepsList.length && sweepsList[swIdx].confirmTime <= bar1.time) {
      if (sweepsList[swIdx].bullSweep) sweepBull = sweepsList[swIdx].bullSweep;
      if (sweepsList[swIdx].bearSweep) sweepBear = sweepsList[swIdx].bearSweep;
      swIdx++;
    }
    const hasPendingEntry = state.bullWait50 || state.bearWait50;
    const lockedByActive = singleActiveSetup && (state.inTrade || hasPendingEntry);

    if (
      sweepBull &&
      allowLongs &&
      !state.bullWaitChoch &&
      !state.bullWait50 &&
      (!singleActiveSetup || (!lockedByActive && !state.bearWaitChoch))
    ) {
      state.bullWaitChoch = true;
      state.bullSweepLow = sweepBull.sweepExtreme;
      state.bullSweepClose = sweepBull.sweepClose;
      state.bullSweptLvl = sweepBull.sweptLevel;
      state.bullMssLine =
        last1mSwingHigh != null &&
        last1mSwingHigh > state.bullSweepLow &&
        last1mSwingHigh > state.bullSweepClose
          ? last1mSwingHigh
          : null;
      state.bullSweepTime = bar1.time;
      bullSweepBarIdx = barIdx;
    }

    if (
      sweepBear &&
      allowShorts &&
      !state.bearWaitChoch &&
      !state.bearWait50 &&
      (!singleActiveSetup || (!lockedByActive && !state.bullWaitChoch))
    ) {
      state.bearWaitChoch = true;
      state.bearSweepHigh = sweepBear.sweepExtreme;
      state.bearSweepClose = sweepBear.sweepClose;
      state.bearSweptLvl = sweepBear.sweptLevel;
      state.bearMssLine =
        last1mSwingLow != null &&
        last1mSwingLow < state.bearSweepHigh &&
        last1mSwingLow < state.bearSweepClose
          ? last1mSwingLow
          : null;
      state.bearSweepTime = bar1.time;
      bearSweepBarIdx = barIdx;
    }

    // 5. Check intrabar CHoCH confirmation (candle body close beyond MSS line)
    if (singleActiveSetup && (state.inTrade || state.bullWait50 || state.bearWait50)) {
      state.bullWaitChoch = false;
      state.bearWaitChoch = false;
    }

    if (state.bullWaitChoch) {
      if (bar1.low < state.bullSweepLow || (barIdx - bullSweepBarIdx) > maxChochWaitBars) {
        state.bullWaitChoch = false;
      } else if (state.bullMssLine != null && state.bullMssLine > state.bullSweepLow && bar1.close > state.bullMssLine) {
        const entry50 = (state.bullSweepLow + state.bullMssLine) / 2;
        const slDist = Math.abs(entry50 - state.bullSweepLow);
        const slOk = minSlAtrMult <= 0 || (rmaAtr1m != null && slDist >= rmaAtr1m * minSlAtrMult);
        if (slOk) {
          state.bullWaitChoch = false;
          if (singleActiveSetup) state.bearWaitChoch = false;
          state.bullWait50 = true;
          state.bullEntry50 = entry50;
          state.bullStop50 = state.bullSweepLow;
          state.bullMss50 = state.bullMssLine;
          state.bullChochTime = bar1.time;
          bullChochBarIdx = barIdx;

          if (shouldEmitClosedBar(bar1.time)) {
            events.push({
              symbol,
              direction: 'LONG',
              eventType: 'CHOCH_CONFIRMED',
              entry50,
              mssLine: state.bullMssLine,
              sweepExtreme: state.bullSweepLow,
              sweptLevel: state.bullSweptLvl,
              currentPrice: bar1.close,
              barTime: bar1.time,
            });
          }
        }
      }
    }

    if (state.bearWaitChoch && (!singleActiveSetup || !state.bullWait50)) {
      if (bar1.high > state.bearSweepHigh || (barIdx - bearSweepBarIdx) > maxChochWaitBars) {
        state.bearWaitChoch = false;
      } else if (state.bearMssLine != null && state.bearMssLine < state.bearSweepHigh && bar1.close < state.bearMssLine) {
        const entry50 = (state.bearSweepHigh + state.bearMssLine) / 2;
        const slDist = Math.abs(state.bearSweepHigh - entry50);
        const slOk = minSlAtrMult <= 0 || (rmaAtr1m != null && slDist >= rmaAtr1m * minSlAtrMult);
        if (slOk) {
          state.bearWaitChoch = false;
          if (singleActiveSetup) state.bullWaitChoch = false;
          state.bearWait50 = true;
          state.bearEntry50 = entry50;
          state.bearStop50 = state.bearSweepHigh;
          state.bearMss50 = state.bearMssLine;
          state.bearChochTime = bar1.time;
          bearChochBarIdx = barIdx;

          if (shouldEmitClosedBar(bar1.time)) {
            events.push({
              symbol,
              direction: 'SHORT',
              eventType: 'CHOCH_CONFIRMED',
              entry50,
              mssLine: state.bearMssLine,
              sweepExtreme: state.bearSweepHigh,
              sweptLevel: state.bearSweptLvl,
              currentPrice: bar1.close,
              barTime: bar1.time,
            });
          }
        }
      }
    }
  }

  // 4. Live intrabar check for 50% entry tap on the currently forming intrabar
  if (live1m) {
    if (state.bullWait50 && live1m.time > state.bullChochTime) {
      const tapKey = `LONG_${state.bullChochTime}_${state.bullEntry50}`;
      if (live1m.low >= state.bullStop50 && live1m.low <= state.bullEntry50) {
        if (allowLiveEmit && lastAlertedTapKey !== tapKey) {
          events.push({
            symbol,
            direction: 'LONG',
            eventType: 'ENTRY_50_TAPPED',
            entry50: state.bullEntry50,
            mssLine: state.bullMss50,
            sweepExtreme: state.bullStop50,
            sweptLevel: state.bullSweptLvl,
            currentPrice: live1m.close,
            barTime: live1m.time,
          });
          lastAlertedTapKey = tapKey;
        }
        if (singleActiveSetup || !state.inTrade) {
          const dist = Math.abs(state.bullEntry50 - state.bullStop50);
          state.inTrade = true;
          state.tradeDir = 'LONG';
          state.tradeEntry = state.bullEntry50;
          state.tradeStop = state.bullStop50;
          state.tradeTp = state.bullEntry50 + dist * targetRR;
          state.tradeMssLine = state.bullMss50;
          state.tradeSweptLvl = state.bullSweptLvl;
          state.tradeBeMoved = false;
          state.tradeFillTime = live1m.time;
        }
        state.bullWait50 = false;
      }
    }
    if (state.bearWait50 && live1m.time > state.bearChochTime) {
      const tapKey = `SHORT_${state.bearChochTime}_${state.bearEntry50}`;
      if (live1m.high <= state.bearStop50 && live1m.high >= state.bearEntry50) {
        if (allowLiveEmit && lastAlertedTapKey !== tapKey) {
          events.push({
            symbol,
            direction: 'SHORT',
            eventType: 'ENTRY_50_TAPPED',
            entry50: state.bearEntry50,
            mssLine: state.bearMss50,
            sweepExtreme: state.bearStop50,
            sweptLevel: state.bearSweptLvl,
            currentPrice: live1m.close,
            barTime: live1m.time,
          });
          lastAlertedTapKey = tapKey;
        }
        if (singleActiveSetup || !state.inTrade) {
          const dist = Math.abs(state.bearStop50 - state.bearEntry50);
          state.inTrade = true;
          state.tradeDir = 'SHORT';
          state.tradeEntry = state.bearEntry50;
          state.tradeStop = state.bearStop50;
          state.tradeTp = state.bearEntry50 - dist * targetRR;
          state.tradeMssLine = state.bearMss50;
          state.tradeSweptLvl = state.bearSweptLvl;
          state.tradeBeMoved = false;
          state.tradeFillTime = live1m.time;
        }
        state.bearWait50 = false;
      }
    }

    if (state.inTrade && live1m.time > state.tradeFillTime) {
      const effSl = state.tradeBeMoved ? state.tradeEntry : state.tradeStop;
      const hitSlLive = state.tradeDir === 'LONG' ? live1m.low <= effSl : live1m.high >= effSl;
      const hitTpLive = state.tradeDir === 'LONG' ? live1m.high >= state.tradeTp : live1m.low <= state.tradeTp;
      const outcomeKey = `${state.tradeDir}_${state.tradeFillTime}_${state.tradeEntry}`;
      if (hitSlLive || hitTpLive) {
        if (allowLiveEmit && lastAlertedOutcomeKey !== outcomeKey) {
          events.push({
            symbol,
            direction: state.tradeDir,
            eventType: hitSlLive ? 'SL_HIT' : 'TP_HIT',
            isBeStop: hitSlLive ? Boolean(state.tradeBeMoved) : false,
            exitPrice: hitSlLive ? effSl : state.tradeTp,
            entry50: state.tradeEntry,
            mssLine: state.tradeMssLine ?? state.tradeEntry,
            sweepExtreme: state.tradeStop,
            sweptLevel: state.tradeSweptLvl ?? state.tradeStop,
            tradeTp: state.tradeTp,
            tradeFillTime: state.tradeFillTime || live1m.time,
            currentPrice: live1m.close,
            barTime: live1m.time,
          });
          lastAlertedOutcomeKey = outcomeKey;
        }
      } else if (beTriggerR > 0 && !state.tradeBeMoved) {
        const risk = Math.abs(state.tradeEntry - state.tradeStop);
        const fav = state.tradeDir === 'LONG' ? (live1m.high - state.tradeEntry) : (state.tradeEntry - live1m.low);
        if (risk > 0 && fav >= risk * beTriggerR) {
          const beKey = `${state.tradeDir}_${state.tradeFillTime}_${state.tradeEntry}`;
          if (allowLiveEmit && lastAlertedBeKey !== beKey) {
            events.push({
              symbol,
              direction: state.tradeDir,
              eventType: 'BREAKEVEN_TRIGGERED',
              beTriggerR,
              entry50: state.tradeEntry,
              mssLine: state.tradeMssLine ?? state.tradeEntry,
              sweepExtreme: state.tradeStop,
              sweptLevel: state.tradeSweptLvl ?? state.tradeStop,
              tradeTp: state.tradeTp,
              tradeFillTime: state.tradeFillTime || live1m.time,
              currentPrice: live1m.close,
              barTime: live1m.time,
            });
            lastAlertedBeKey = beKey;
          }
          state.tradeBeMoved = true;
        }
      }
    }
  }

  const lastClosed1m = closed1m[closed1m.length - 1];
  state.lastProcessedBarTime = lastClosed1m.time;
  state.lastAlertedTapKey = lastAlertedTapKey;
  state.lastAlertedBeKey = lastAlertedBeKey;
  state.lastAlertedOutcomeKey = lastAlertedOutcomeKey;
  state.lastPrice = live1m?.close ?? lastClosed1m.close;

  const dec = Number(settings.decimals ?? 2);
  const statusParts = [];
  if (state.inTrade) {
    const slTag = state.tradeBeMoved ? `BE ${state.tradeEntry.toFixed(dec)}` : `SL ${state.tradeStop.toFixed(dec)}`;
    statusParts.push(`${state.tradeDir} Open @ ${state.tradeEntry.toFixed(dec)} (${slTag} | ${targetRR}R TP ${state.tradeTp.toFixed(dec)})`);
  }
  if (state.bullWait50) statusParts.push(`LONG 50% Limit @ ${state.bullEntry50.toFixed(dec)}`);
  else if (state.bullWaitChoch) statusParts.push(`${htfMinutes}m Low Swept -> Watching ${ltfMinutes}m Bullish CHoCH`);
  if (state.bearWait50) statusParts.push(`SHORT 50% Limit @ ${state.bearEntry50.toFixed(dec)}`);
  else if (state.bearWaitChoch) statusParts.push(`${htfMinutes}m High Swept -> Watching ${ltfMinutes}m Bearish CHoCH`);
  state.statusLabel = statusParts.length ? statusParts.join(' | ') : `Scanning ${htfMinutes}m liquidity pools`;

  for (const ev of events) {
    ev.htfMinutes = htfMinutes;
    ev.ltfMinutes = ltfMinutes;
    ev.targetRR = targetRR;
    ev.beTriggerR = beTriggerR;
    if (settings.id) ev.pairId = settings.id;
  }

  return { nextState: state, events, closedTrades };
}
