import assert from 'node:assert/strict';
import { evaluateSetup, buildPineHybridLtfBars } from '../lib/scanner.js';
import { calculateLotSize } from '../lib/lotCalculator.js';
import { resolveInstrument } from '../lib/marketData.js';
import { buildAlertContent } from '../lib/notifier.js';

function makeBars(startSec, stepSec, prices) {
  return prices.map(([open, high, low, close], i) => ({
    time: startSec + i * stepSec,
    open,
    high,
    low,
    close,
    volume: 100,
  }));
}

// Build synthetic 5m bars (pivotLen=1 so 3 bars needed for a pivot):
// Bar 0..2: pivot low at bar 1 (low = 100)
// Bar 3..4: move up
// Bar 5 (t=1500, closes at 1800): sweeps 100 with low=98, closes back inside at 101!
const t0 = 1700000100; // aligned
const bars5m = makeBars(t0, 300, [
  [105, 106, 102, 103],
  [103, 104, 100, 102], // t0+300: 5m pivot low = 100
  [102, 105, 101, 104], // t0+600: confirms pivot low 100
  [104, 107, 103, 106],
  [106, 106, 101, 102],
  [101, 103, 98, 101.5], // t0+1500 (closes at t0+1800): SWEEP low=98, close=101.5 >= open 101!
  [101.5, 104, 101, 103], // live bar (open at t0+1800)
]);

// Build 1m bars matching up to t0+2400:
// Needs a 1m pivot high before sweep close (t0+1800), then a 1m close above that pivot high,
// then a pullback to 50% = (98 + mssHigh)/2
const bars1m = [];
for (let t = t0; t <= t0 + 2100; t += 60) {
  let o = 103, h = 103.5, l = 102.5, c = 103;
  if (t === t0 + 1560) { o = 102; h = 102.5; l = 101.5; c = 102; }
  if (t === t0 + 1620) { o = 102; h = 104.0; l = 101.8; c = 103; } // 1m pivot high = 104.0
  if (t === t0 + 1680) { o = 103; h = 103.2; l = 99.0; c = 99.5; }
  if (t === t0 + 1740) { o = 99.5; h = 102.0; l = 98.0; c = 101.5; } // confirms 1m pivot high 104.0 before sweep close at t0+1800
  if (t === t0 + 1800) { o = 101.5; h = 103.5; l = 101.0; c = 103.0; }
  if (t === t0 + 1860) { o = 103.0; h = 105.5; l = 102.8; c = 105.0; } // 1m CHoCH body close 105 > 104.0! -> 50% = (98+104)/2 = 101.0
  if (t === t0 + 1920) { o = 105.0; h = 105.2; l = 100.8; c = 102.0; } // pulls back to 100.8 <= 101.0!
  bars1m.push({ time: t, open: o, high: h, low: l, close: c, volume: 50 });
}

// Step 1: Initial scan up to t0+1800 (just after sweep, before CHoCH)
const initRes = evaluateSetup({
  symbol: 'XAUUSD',
  bars1m: bars1m.filter((b) => b.time <= t0 + 1800),
  bars5m: bars5m.slice(0, 6),
  prevState: null,
  settings: { htfPivotLen: 1, ltfPivotLen: 1 },
  nowSec: t0 + 1860,
});
assert.equal(initRes.events.length, 0, 'Initial baseline scan should not emit past alerts');
assert.equal(initRes.nextState.bullWaitChoch, true, 'Should be armed waiting for 1m CHoCH');
assert.equal(initRes.nextState.bullSweepLow, 98, 'Sweep low should be 98');
assert.equal(initRes.nextState.bullMssLine, 104, 'MSS line should be 104');

// Step 2: Next scan at t0+1920 (CHoCH bar at t0+1860 just closed)
const chochRes = evaluateSetup({
  symbol: 'XAUUSD',
  bars1m: bars1m.filter((b) => b.time <= t0 + 1860),
  bars5m,
  prevState: initRes.nextState,
  settings: { htfPivotLen: 1, ltfPivotLen: 1 },
  nowSec: t0 + 1920,
});
assert.equal(chochRes.events.length, 1, 'Should emit CHOCH_CONFIRMED');
assert.equal(chochRes.events[0].eventType, 'CHOCH_CONFIRMED');
assert.equal(chochRes.events[0].entry50, 101, '50% entry should be (98+104)/2 = 101');
assert.equal(chochRes.nextState.bullWait50, true);

// Step 3: Next scan at t0+1980 (taps 50% at 100.8 <= 101.0)
const tapRes = evaluateSetup({
  symbol: 'XAUUSD',
  bars1m: bars1m.filter((b) => b.time <= t0 + 1980),
  bars5m,
  prevState: chochRes.nextState,
  settings: { htfPivotLen: 1, ltfPivotLen: 1 },
  nowSec: t0 + 1980,
});
assert.equal(tapRes.events.length, 1, 'Should emit ENTRY_50_TAPPED');
assert.equal(tapRes.events[0].eventType, 'ENTRY_50_TAPPED');
assert.equal(tapRes.nextState.bullWait50, false, 'Should disarm after tap so no duplicates');
assert.equal(tapRes.nextState.inTrade, true, 'Should lock active trade under singleActiveSetup');
assert.equal(tapRes.nextState.tradeTp, 131, 'Default 1:10 TP should be 101 + (101 - 98) * 10 = 131');

// Step 3b: Verify second overlapping sweep + CHoCH does NOT fire while Trade 1 is still active
const bars5mWithSecondSweep = makeBars(t0, 300, [
  [105, 106, 102, 103],
  [103, 104, 100, 102],
  [102, 105, 101, 104],
  [104, 107, 103, 106],
  [106, 106, 101, 102],
  [101, 103, 98, 101.5], // sweep 1 -> Entry @ 101, SL @ 98, 5R TP @ 116
  [101.5, 106, 101, 105],
  [105, 105.5, 101.2, 104], // 5m pivot high/low chops above SL 98 and below TP 116
  [104, 104.5, 101.1, 103],
  [103, 103.5, 99.5, 102.5], // sweeps 101.1 while Trade 1 still open (98 < price < 116)
  [102.5, 104, 102, 103.5],
]);
const bars1mWithSecondSweep = [...bars1m];
for (let t = t0 + 2160; t <= t0 + 3060; t += 60) {
  bars1mWithSecondSweep.push({ time: t, open: 102.5, high: 104.8, low: 101.5, close: 104.2, volume: 50 });
}
const lockedRes = evaluateSetup({
  symbol: 'XAUUSD',
  bars1m: bars1mWithSecondSweep,
  bars5m: bars5mWithSecondSweep,
  prevState: tapRes.nextState,
  settings: { htfPivotLen: 1, ltfPivotLen: 1, singleActiveSetup: true },
  nowSec: t0 + 3120,
});
assert.equal(lockedRes.events.length, 0, 'Should block overlapping second setups/entries while Trade 1 is open');
assert.equal(lockedRes.nextState.inTrade, true, 'Trade 1 should remain active between SL 98 and 5R TP 116');

// Step 3c: Verify Auto Break-Even triggers after +1.5R (101 + 4.5 = 105.5) and closes at 101 BE instead of 98 SL
const bars1mBeCheck = [
  ...bars1mWithSecondSweep,
  { time: t0 + 3120, open: 104.2, high: 106.0, low: 104.0, close: 105.6, volume: 50 }, // hits +1.5R -> moves SL to 101
];
const beArmedRes = evaluateSetup({
  symbol: 'XAUUSD',
  bars1m: bars1mBeCheck,
  bars5m: bars5mWithSecondSweep,
  prevState: lockedRes.nextState,
  settings: { htfPivotLen: 1, ltfPivotLen: 1, singleActiveSetup: true, beTriggerR: 1.5 },
  nowSec: t0 + 3180,
});
assert.equal(beArmedRes.nextState.tradeBeMoved, true, 'Should move SL to Break-Even after +1.5R');
assert.equal(beArmedRes.events.length, 1, 'Should emit BREAKEVEN_TRIGGERED event');
assert.equal(beArmedRes.events[0].eventType, 'BREAKEVEN_TRIGGERED');
assert.equal(beArmedRes.events[0].entry50, 101);
assert.equal(beArmedRes.events[0].beTriggerR, 1.5);

// Re-scanning with another closed bar while still open must NOT duplicate BREAKEVEN_TRIGGERED
const beDupCheck = evaluateSetup({
  symbol: 'XAUUSD',
  bars1m: [
    ...bars1mBeCheck,
    { time: t0 + 3180, open: 105.6, high: 106.2, low: 104.0, close: 105.0, volume: 50 },
  ],
  bars5m: bars5mWithSecondSweep,
  prevState: beArmedRes.nextState,
  settings: { htfPivotLen: 1, ltfPivotLen: 1, singleActiveSetup: true, beTriggerR: 1.5 },
  nowSec: t0 + 3240,
});
assert.equal(beDupCheck.events.length, 0, 'Should not emit duplicate BREAKEVEN_TRIGGERED alert');

const beClosedRes = evaluateSetup({
  symbol: 'XAUUSD',
  bars1m: [
    ...bars1mBeCheck,
    { time: t0 + 3180, open: 105.6, high: 105.7, low: 100.9, close: 101.2, volume: 50 }, // taps 101 BE (never near 98)
  ],
  bars5m: bars5mWithSecondSweep,
  prevState: beArmedRes.nextState,
  settings: { htfPivotLen: 1, ltfPivotLen: 1, singleActiveSetup: true, beTriggerR: 1.5 },
  nowSec: t0 + 3240,
});
assert.equal(beClosedRes.nextState.inTrade, false, 'Trade 1 should close at Break-Even once price returns to entry');
assert.equal(beClosedRes.events.length, 1, 'Should emit SL_HIT (BE stop) event');
assert.equal(beClosedRes.events[0].eventType, 'SL_HIT');
assert.equal(beClosedRes.events[0].isBeStop, true);

// Step 3d: Verify -1R SL_HIT and +10R TP_HIT emissions from open trade
const directSlRes = evaluateSetup({
  symbol: 'XAUUSD',
  bars1m: [
    ...bars1mWithSecondSweep,
    { time: t0 + 3120, open: 102.0, high: 102.5, low: 97.9, close: 98.0, volume: 50 },
  ],
  bars5m: bars5mWithSecondSweep,
  prevState: lockedRes.nextState,
  settings: { htfPivotLen: 1, ltfPivotLen: 1, singleActiveSetup: true, beTriggerR: 1.5 },
  nowSec: t0 + 3180,
});
assert.equal(directSlRes.nextState.inTrade, false);
assert.equal(directSlRes.events[0].eventType, 'SL_HIT');
assert.equal(directSlRes.events[0].isBeStop, false);

const directTpRes = evaluateSetup({
  symbol: 'XAUUSD',
  bars1m: [
    ...bars1mWithSecondSweep,
    { time: t0 + 3120, open: 104.2, high: 132.0, low: 104.0, close: 131.5, volume: 50 },
  ],
  bars5m: bars5mWithSecondSweep,
  prevState: lockedRes.nextState,
  settings: { htfPivotLen: 1, ltfPivotLen: 1, singleActiveSetup: true, beTriggerR: 1.5 },
  nowSec: t0 + 3180,
});
assert.equal(directTpRes.nextState.inTrade, false);
assert.equal(directTpRes.events[0].eventType, 'TP_HIT');
assert.equal(directTpRes.events[0].exitPrice, 131);

// Step 4: Lot size calculator tests
const goldCalc = calculateLotSize({ riskUsd: 100, slDistance: 3.5, usdPerPointPerLot: 100 });
assert.equal(goldCalc.lots, 0.28, 'Gold $100 risk with $3.50 SL at $100/pt should floor to 0.28 lots');
assert.equal(goldCalc.actualRiskUsd, 98, 'Actual risk at 0.28 lots should be $98.00');

const nasCalc = calculateLotSize({ riskUsd: 150, slDistance: 25, usdPerPointPerLot: 1 });
assert.equal(nasCalc.lots, 6, 'NAS100 $150 risk with 25pt SL at $1/pt should be 6.00 lots');

// Step 5: Weak bearish 5m sweep candle (close < open) should be ignored when requireSweepCandleClose=true
const weakBars5m = makeBars(t0, 300, [
  [105, 106, 102, 103],
  [103, 104, 100, 102],
  [102, 105, 101, 104],
  [104, 107, 103, 106],
  [106, 106, 101, 102],
  [103, 103.5, 98, 101.5], // red/weak close (101.5 < open 103) -> filtered out!
  [101.5, 104, 101, 103],
]);
const weakRes = evaluateSetup({
  symbol: 'XAUUSD',
  bars1m: bars1m.filter((b) => b.time <= t0 + 1800),
  bars5m: weakBars5m.slice(0, 6),
  prevState: null,
  settings: { htfPivotLen: 1, ltfPivotLen: 1 },
  nowSec: t0 + 1860,
});
assert.equal(weakRes.nextState.bullWaitChoch, false, 'Weak red 5m sweep candle should not arm bullish CHoCH wait');

// Test 5: Custom intrabar & sweep timeframe (3m intrabar, 15m sweep)
{
  const customSettings = {
    htfMinutes: 15,
    ltfMinutes: 3,
    htfPivotLen: 2,
    ltfPivotLen: 2,
    htfPoolSize: 6,
    maxChochWaitBars: 30,
    maxEntryWaitBars: 45,
    singleActiveSetup: true,
    requireSweepCandleClose: true,
    minSlAtrMult: 0,
    beTriggerR: 1.5,
  };
  const baseT = 1700010000; // divisible by 900 (15m)
  const htfCustom = [];
  for (let i = 0; i < 12; i++) {
    const t = baseT + i * 900;
    const isPivotLow = i === 6;
    htfCustom.push({
      time: t,
      open: 2010,
      high: 2015,
      low: isPivotLow ? 2000 : 2005,
      close: 2012,
      volume: 100,
    });
  }
  // Sweep bar at i=12 (t = baseT + 10800, closes at baseT + 11700): wicks below 2000 to 1998, closes green at 2008
  htfCustom.push({
    time: baseT + 12 * 900,
    open: 2004,
    high: 2009,
    low: 1998,
    close: 2008,
    volume: 100,
  });

  const sweepEnd = baseT + 13 * 900; // 15m sweep closes at +11700
  const ltfCustom = [];
  for (let j = -20; j < 0; j++) {
    const t = sweepEnd + j * 180;
    const isSwingHigh = j === -3;
    ltfCustom.push({
      time: t,
      open: 2006,
      high: isSwingHigh ? 2011 : 2008,
      low: 2004,
      close: 2007,
      volume: 100,
    });
  }
  const initRes = evaluateSetup({
    symbol: 'XAUUSD',
    bars1m: ltfCustom,
    bars5m: htfCustom,
    prevState: null,
    settings: customSettings,
    nowSec: sweepEnd + 180,
  });
  assert.equal(initRes.nextState.statusLabel, 'Scanning 15m liquidity pools');

  // 3m bar starting at sweepEnd triggers sweep pickup and breaks above 2011 -> bullish CHoCH
  ltfCustom.push({
    time: sweepEnd,
    open: 2008,
    high: 2014,
    low: 2007,
    close: 2013,
    volume: 100,
  });

  const customRes = evaluateSetup({
    symbol: 'XAUUSD',
    bars1m: ltfCustom,
    bars5m: htfCustom,
    prevState: initRes.nextState,
    settings: customSettings,
    nowSec: sweepEnd + 360,
  });
  assert.equal(customRes.events.length, 1, 'Custom 15m/3m setup should trigger 1 CHoCH signal');
  assert.equal(customRes.events[0].eventType, 'CHOCH_CONFIRMED', 'Custom 15m/3m event should be CHOCH_CONFIRMED');
  assert.equal(customRes.events[0].direction, 'LONG', 'Custom 15m/3m signal should be LONG');
  assert.equal(customRes.events[0].entry50, 2004.5, '50% entry between 1998 low and 2011 MSS should be 2004.5');
}

// Test 6: SETUP_EXPIRED alert emission on timeout and SL invalidation before 50% fill
{
  // 6a: Timeout before 50% fill (> maxEntryWaitBars)
  const expBars1m = [...bars1m.filter((b) => b.time <= t0 + 1860)];
  for (let t = t0 + 1920; t <= t0 + 1860 + 45 * 60; t += 60) {
    expBars1m.push({ time: t, open: 103.5, high: 104.2, low: 102.5, close: 103.8, volume: 50 });
  }
  const notExpiredYet = evaluateSetup({
    symbol: 'XAUUSD',
    bars1m: expBars1m,
    bars5m,
    prevState: chochRes.nextState,
    settings: { htfPivotLen: 1, ltfPivotLen: 1, maxEntryWaitBars: 45 },
    nowSec: t0 + 1860 + 46 * 60,
  });
  assert.equal(notExpiredYet.events.length, 0, 'Should not expire at exactly maxEntryWaitBars');
  assert.equal(notExpiredYet.nextState.bullWait50, true);

  const expTime = t0 + 1860 + 46 * 60;
  expBars1m.push({ time: expTime, open: 103.8, high: 104.5, low: 102.8, close: 104.0, volume: 50 });
  const timeoutRes = evaluateSetup({
    symbol: 'XAUUSD',
    bars1m: expBars1m,
    bars5m,
    prevState: notExpiredYet.nextState,
    settings: { htfPivotLen: 1, ltfPivotLen: 1, maxEntryWaitBars: 45 },
    nowSec: expTime + 60,
  });
  assert.equal(timeoutRes.events.length, 1, 'Should emit SETUP_EXPIRED on timeout');
  assert.equal(timeoutRes.events[0].eventType, 'SETUP_EXPIRED');
  assert.equal(timeoutRes.events[0].expireReason, 'TIME_EXPIRED');
  assert.equal(timeoutRes.events[0].direction, 'LONG');
  assert.equal(timeoutRes.events[0].entry50, 101);
  assert.equal(timeoutRes.nextState.bullWait50, false);

  // 6b: SL hit before 50% fill -> INVALIDATED_BEFORE_FILL
  const invRes = evaluateSetup({
    symbol: 'XAUUSD',
    bars1m: [
      ...bars1m.filter((b) => b.time <= t0 + 1860),
      { time: t0 + 1920, open: 104.0, high: 104.0, low: 97.5, close: 97.8, volume: 50 },
    ],
    bars5m,
    prevState: chochRes.nextState,
    settings: { htfPivotLen: 1, ltfPivotLen: 1, maxEntryWaitBars: 45 },
    nowSec: t0 + 1980,
  });
  assert.equal(invRes.events.length, 1, 'Should emit SETUP_EXPIRED when SL breaks before 50% fill');
  assert.equal(invRes.events[0].eventType, 'SETUP_EXPIRED');
  assert.equal(invRes.events[0].expireReason, 'INVALIDATED_BEFORE_FILL');
  assert.equal(invRes.nextState.bullWait50, false);
}

// Test 7: Independent pair symbol resolution (XAGUSD, custom FX:EURUSD) and per-pair metadata on events
{
  const xag = resolveInstrument('XAGUSD', { ltfMinutes: 1 });
  assert.equal(xag.tvSymbol, 'FX:XAGUSD');
  assert.equal(xag.decimals, 3);

  const eurusd = resolveInstrument('EURUSD', { ltfMinutes: 3 });
  assert.equal(eurusd.tvSymbol, 'FX:EURUSD');
  assert.equal(eurusd.decimals, 5);
  assert.ok(eurusd.tvChartUrl.includes('interval=3'));

  // Verify custom pair metadata (pair2, 5m/1m, 10R, 3 decimals) attaches cleanly to emitted events
  const metaRes = evaluateSetup({
    symbol: 'XAUUSD',
    bars1m: [
      ...bars1m.filter((b) => b.time <= t0 + 1860),
      { time: t0 + 1920, open: 104.0, high: 104.0, low: 97.5, close: 97.8, volume: 50 },
    ],
    bars5m,
    prevState: chochRes.nextState,
    settings: { id: 'pair2', htfPivotLen: 1, ltfPivotLen: 1, htfMinutes: 5, ltfMinutes: 1, targetRR: 10, decimals: 3 },
    nowSec: t0 + 1980,
  });
  assert.equal(metaRes.events.length, 1);
  assert.equal(metaRes.events[0].pairId, 'pair2');
  assert.equal(metaRes.events[0].htfMinutes, 5);
  assert.equal(metaRes.events[0].ltfMinutes, 1);
  assert.equal(metaRes.events[0].targetRR, 10);
}

// Test 8: Professional organized alert formatting (TRADE DETAILS, MARKET STRUCTURE, RISK MANAGEMENT)
{
  const formatted = buildAlertContent(
    {
      symbol: 'XAUUSD',
      tvSymbol: 'FX:XAUUSD',
      direction: 'LONG',
      eventType: 'ENTRY_50_TAPPED',
      htfMinutes: 5,
      ltfMinutes: 1,
      targetRR: 10,
      entry50: 3558.50,
      sweepExtreme: 3555.00,
      sweptLevel: 3556.20,
      mssLine: 3562.00,
      currentPrice: 3558.45,
    },
    { riskUsd: 10, pointValue: 100, targetRR: 10 }
  );
  assert.equal(formatted.headline, '⚡ GOLD BUY ALERT | XAUUSD');
  assert.ok(formatted.textBody.includes('TRADE DETAILS'));
  assert.ok(formatted.textBody.includes('• Entry: 3558.50'));
  assert.ok(formatted.textBody.includes('• Stop Loss: 3555.00'));
  assert.ok(formatted.textBody.includes('• Take Profit: 3593.50'));
  assert.ok(formatted.textBody.includes('MARKET STRUCTURE'));
  assert.ok(formatted.textBody.includes('• 5M Liquidity Sweep: 3556.20'));
  assert.ok(formatted.textBody.includes('• 1M MSS / CHoCH: 3562.00'));
  assert.ok(formatted.textBody.includes('RISK MANAGEMENT'));
  assert.ok(formatted.textBody.includes('• Risk-to-Reward: 1:10'));
  assert.ok(formatted.textBody.includes('• Lot Size: 0.02'));
  assert.ok(formatted.textBody.includes('• Risk Amount: $7'));
  assert.ok(formatted.telegramHtmlBody.includes('<a href="https://www.tradingview.com/chart/?symbol=FX%3AXAUUSD&amp;interval=1">OPEN LIVE CHART</a>'));
  assert.ok(formatted.discordDescription.includes('**[OPEN LIVE CHART](https://www.tradingview.com/chart/?symbol=FX%3AXAUUSD&interval=1)**'));
}

// Test 9: Break-Even and Expired Setup test alert payloads
{
  const beTest = buildAlertContent(
    {
      symbol: 'XAUUSD',
      tvSymbol: 'FX:XAUUSD',
      direction: 'LONG',
      eventType: 'BREAKEVEN_TRIGGERED',
      htfMinutes: 5,
      ltfMinutes: 1,
      targetRR: 10,
      beTriggerR: 1.5,
      entry50: 3558.50,
      sweepExtreme: 3555.00,
      sweptLevel: 3556.20,
      mssLine: 3562.00,
      currentPrice: 3563.75,
      isTest: true,
    },
    { riskUsd: 10, pointValue: 100, targetRR: 10, beTriggerR: 1.5 }
  );
  assert.equal(beTest.headline, '🧪 TEST — 🛡️ MOVE SL TO BREAKEVEN | XAUUSD');
  assert.equal(beTest.stageSubtitle, 'GOLD BUY Hit +1.5R — Protect Position (5M/1M)');
  assert.ok(!beTest.textBody.includes('ACTION REQUIRED'));
  assert.ok(!beTest.textBody.includes('MARKET STRUCTURE'));
  assert.ok(!beTest.textBody.includes('RISK MANAGEMENT'));
  assert.ok(beTest.telegramHtmlBody.includes('<a href="https://www.tradingview.com/chart/?symbol=FX%3AXAUUSD&amp;interval=1">OPEN LIVE CHART</a>'));
  assert.ok(beTest.discordDescription.includes('**[OPEN LIVE CHART](https://www.tradingview.com/chart/?symbol=FX%3AXAUUSD&interval=1)**'));

  const expTest = buildAlertContent(
    {
      symbol: 'XAUUSD',
      tvSymbol: 'FX:XAUUSD',
      direction: 'LONG',
      eventType: 'SETUP_EXPIRED',
      expireReason: 'INVALIDATED_BEFORE_FILL',
      htfMinutes: 5,
      ltfMinutes: 1,
      targetRR: 10,
      entry50: 3558.50,
      sweepExtreme: 3555.00,
      sweptLevel: 3556.20,
      mssLine: 3562.00,
      currentPrice: 3554.65,
      isTest: true,
    },
    { riskUsd: 10, pointValue: 100, targetRR: 10 }
  );
  assert.equal(expTest.headline, '🧪 TEST — ⏰ GOLD BUY EXPIRED | XAUUSD');
  assert.ok(expTest.textBody.includes('CANCELLED SETUP'));
  assert.ok(expTest.textBody.includes('• Cancelled Limit: 3558.50'));
  assert.ok(expTest.textBody.includes('• Stop Loss Ref: 3555.00'));
  assert.ok(expTest.textBody.includes('• Status: SL Hit Before 50% Fill'));
  assert.ok(!expTest.textBody.includes('MARKET STRUCTURE'));
  assert.ok(!expTest.textBody.includes('RISK MANAGEMENT'));
  assert.ok(expTest.telegramHtmlBody.includes('<a href="https://www.tradingview.com/chart/?symbol=FX%3AXAUUSD&amp;interval=1">OPEN LIVE CHART</a>'));
}

// Test 10: SL_HIT and TP_HIT organized alert formatting
{
  const slTest = buildAlertContent(
    {
      symbol: 'XAUUSD',
      tvSymbol: 'FX:XAUUSD',
      direction: 'LONG',
      eventType: 'SL_HIT',
      isBeStop: false,
      htfMinutes: 5,
      ltfMinutes: 1,
      targetRR: 10,
      entry50: 3558.50,
      sweepExtreme: 3555.00,
      tradeTp: 3593.50,
      currentPrice: 3554.65,
      isTest: true,
    },
    { riskUsd: 10, pointValue: 100, targetRR: 10 }
  );
  assert.equal(slTest.headline, '🧪 TEST — 🛑 STOP LOSS HIT | XAUUSD');
  assert.ok(slTest.textBody.includes('TRADE OUTCOME'));
  assert.ok(slTest.textBody.includes('• SL Hit: 3555.00'));
  assert.ok(slTest.textBody.includes('• Result: -1R (-$7)'));
  assert.ok(!slTest.textBody.includes('MARKET STRUCTURE'));

  const tpTest = buildAlertContent(
    {
      symbol: 'XAUUSD',
      tvSymbol: 'FX:XAUUSD',
      direction: 'LONG',
      eventType: 'TP_HIT',
      htfMinutes: 5,
      ltfMinutes: 1,
      targetRR: 10,
      entry50: 3558.50,
      sweepExtreme: 3555.00,
      tradeTp: 3593.50,
      currentPrice: 3593.50,
      isTest: true,
    },
    { riskUsd: 10, pointValue: 100, targetRR: 10 }
  );
  assert.equal(tpTest.headline, '🧪 TEST — ✅ TAKE PROFIT HIT | XAUUSD');
  assert.ok(tpTest.textBody.includes('TRADE OUTCOME'));
  assert.ok(tpTest.textBody.includes('• TP Hit: 3593.50'));
  assert.ok(tpTest.textBody.includes('• Result: +10R (+$70)'));
  assert.ok(!tpTest.textBody.includes('MARKET STRUCTURE'));
}

// Test 11: BTCUSD (COINBASE:BTCUSD) instrument resolution and 60M/30M 10R alert formatting
{
  const btc = resolveInstrument('BTCUSD', { ltfMinutes: 30 });
  assert.equal(btc.tvSymbol, 'COINBASE:BTCUSD');
  assert.equal(btc.decimals, 2);
  assert.equal(btc.defaultPointValue, 1);
  assert.ok(btc.tvChartUrl.includes('COINBASE%3ABTCUSD'));
  assert.ok(btc.tvChartUrl.includes('interval=30'));

  const btcFromTv = resolveInstrument('COINBASE:BTCUSD', { ltfMinutes: 30 });
  assert.equal(btcFromTv.key, 'BTCUSD');
  assert.equal(btcFromTv.tvSymbol, 'COINBASE:BTCUSD');

  const btcAlert = buildAlertContent(
    {
      symbol: 'BTCUSD',
      tvSymbol: 'COINBASE:BTCUSD',
      direction: 'LONG',
      eventType: 'ENTRY_50_TAPPED',
      htfMinutes: 60,
      ltfMinutes: 30,
      targetRR: 10,
      entry50: 48862.34,
      sweepExtreme: 48128.43,
      sweptLevel: 48250.00,
      mssLine: 49596.25,
      currentPrice: 48963.25,
    },
    { riskUsd: 100, pointValue: 1, targetRR: 10 }
  );
  assert.equal(btcAlert.headline, '⚡ BTC BUY ALERT | BTCUSD');
  assert.ok(btcAlert.textBody.includes('• 60M Liquidity Sweep: 48250.00'));
  assert.ok(btcAlert.textBody.includes('• 30M MSS / CHoCH: 49596.25'));
  assert.ok(btcAlert.textBody.includes('• Risk-to-Reward: 1:10'));
}

// Test 12: Closed trade events (SL_HIT / BE / TP_HIT) include tradeFillTime for calendar history
{
  const beCloseEv = beClosedRes.events.find((e) => e.eventType === 'SL_HIT');
  assert.ok(beCloseEv, 'beClosedRes should emit SL_HIT event');
  assert.equal(beCloseEv.isBeStop, true);
  assert.ok(beCloseEv.tradeFillTime > 0, 'Closed trade event should include tradeFillTime');
}

import { buildPairBarsFromCsv, parseOhlcvCsv, aggregateOhlcvBars } from '../lib/tvCsvImport.js';

// Test 13: Historical replay (prevState: null) populates closedTrades without emitting live alerts
{
  const replayRes = evaluateSetup({
    symbol: 'XAUUSD',
    bars1m: [
      ...bars1mBeCheck,
      { time: t0 + 3180, open: 105.6, high: 105.7, low: 100.9, close: 101.2, volume: 50 },
    ],
    bars5m: bars5mWithSecondSweep,
    prevState: null,
    settings: { htfPivotLen: 1, ltfPivotLen: 1, singleActiveSetup: true, beTriggerR: 1.5 },
    nowSec: t0 + 3240,
  });
  assert.equal(replayRes.events.length, 0, 'Initial replay should not emit live alerts');
  assert.ok(Array.isArray(replayRes.closedTrades) && replayRes.closedTrades.length >= 1, 'Initial replay should return closedTrades');
  assert.equal(replayRes.closedTrades[0].eventType, 'SL_HIT');
  assert.equal(replayRes.closedTrades[0].isBeStop, true);
}

// Test 14: CSV parser, HTF/LTF aggregator, and CSV + live bar merging for Trade Calendar backfill
{
  const csvRows = ['time,open,high,low,close,Volume'];
  for (const b of [...bars1mBeCheck, { time: t0 + 3180, open: 105.6, high: 105.7, low: 100.9, close: 101.2, volume: 50 }]) {
    csvRows.push(`${b.time},${b.open},${b.high},${b.low},${b.close},${b.volume || 10}`);
  }
  const parsed = parseOhlcvCsv(csvRows.join('\n'));
  assert.equal(parsed.detectedTimeframeMinutes, 1, 'Should detect 1m candle resolution from UNIX timestamps');
  assert.ok(parsed.bars.length > 20, 'Should parse all CSV rows');

  const agg5m = aggregateOhlcvBars(parsed.bars, 5);
  assert.ok(agg5m.length >= 6 && agg5m.length < parsed.bars.length, 'Should aggregate 1m bars into 5m buckets');

  const pairCfg = { id: 'pair1', symbol: 'XAUUSD', htfMinutes: 5, ltfMinutes: 1, htfPivotLen: 1, ltfPivotLen: 1, singleActiveSetup: true, beTriggerR: 1.5 };
  const built = buildPairBarsFromCsv({
    csvText: csvRows.join('\n'),
    pair: pairCfg,
    liveBars1m: [],
    liveBars5m: bars5mWithSecondSweep,
  });
  const csvReplay = evaluateSetup({
    symbol: 'XAUUSD',
    bars1m: built.bars1m,
    bars5m: built.bars5m,
    prevState: null,
    settings: pairCfg,
    nowSec: t0 + 3240,
  });
  assert.ok(csvReplay.closedTrades.length >= 1, 'Replaying CSV + HTF bars should recover historical closed trades');

  assert.throws(
    () => buildPairBarsFromCsv({
      csvText: 'time,open,high,low,close\n1700000100,100,105,99,102\n1700000400,102,106,101,104',
      pair: pairCfg,
    }),
    /needs 1m/i,
    'Should reject coarse CSV when pair requires finer 1m intrabars'
  );
}

// Test 15: Explicit FX:BTCUSD resolution preservation and Pine hybrid LTF+HTF fallback parity
{
  const fxBtc = resolveInstrument('FX:BTCUSD', { ltfMinutes: 30 });
  assert.equal(fxBtc.tvSymbol, 'FX:BTCUSD', 'Explicit FX:BTCUSD should remain FXCM instead of overriding to Coinbase');
  assert.equal(fxBtc.key, 'FX:BTCUSD');

  const cbBtc = resolveInstrument('BTCUSD', { ltfMinutes: 30 });
  assert.equal(cbBtc.tvSymbol, 'COINBASE:BTCUSD', 'Default BTCUSD preset remains COINBASE:BTCUSD');

  const older5m = makeBars(t0 - 1500, 300, [
    [100, 102, 99, 101],
    [101, 103, 100, 102],
    [102, 104, 101, 103],
  ]);
  const hybrid = buildPineHybridLtfBars(bars1m, [...older5m, ...bars5m]);
  assert.equal(hybrid[0].time, older5m[0].time, 'Should prepend older HTF bars before LTF start time');
  assert.equal(hybrid.length, older5m.length + bars1m.length, 'Should not duplicate overlapping timestamps');
}

// ---------------------------------------------------------------------------
// 16. UI inline <script> compilation sanity check
// ---------------------------------------------------------------------------
console.log('16. Testing public/index.html inline <script> syntax...');
{
  const fs = await import('node:fs');
  const vm = await import('node:vm');
  const path = await import('node:path');
  const html = fs.readFileSync(path.resolve(process.cwd(), 'public/index.html'), 'utf8');
  const scripts = [...html.matchAll(/<script\b(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)];
  assert.ok(scripts.length >= 1, 'Expected at least one inline <script> in public/index.html');
  for (let i = 0; i < scripts.length; i++) {
    new vm.Script(scripts[i][1], { filename: `public/index.html#script-${i}` });
  }
}

// ---------------------------------------------------------------------------
// 17. HTF equal-low / equal-high left-tie parity with TradingView ta.pivothigh/ta.pivotlow
// ---------------------------------------------------------------------------
console.log('17. Testing HTF equal-low left-tie pivot detection...');
{
  const ht = 1700000000;
  // Double bottom low=100 at bar 1 and bar 2 (pivotLen=2 -> bar 2 has left equal tie at bar 1, strictly lower than bars 3,4)
  const doubleBottomHtf = makeBars(ht, 180, [
    [104, 105, 102, 103],
    [103, 104, 100, 101], // left tie low = 100
    [101, 103, 100, 102], // rightmost equal low = 100 (confirmed at bar 4)
    [102, 104, 101, 103],
    [103, 105, 102, 104], // confirms pivot low 100
    [100.5, 104, 98, 102], // sweeps 100 with low=98, closes inside with green body (>= open)
    [102, 104, 101, 103],
  ]);
  const ltfStub = makeBars(ht, 60, Array.from({ length: 20 }, (_, i) => {
    if (i === 17) return [101, 103.5, 100.5, 102.5];
    if (i === 18) return [102.5, 103.2, 101, 103]; // time = ht + 1080 (sweep confirmTime)
    return [102, 103, 101, 102.2];
  }));
  const resTie = evaluateSetup({
    symbol: 'NAS100',
    bars1m: ltfStub,
    bars5m: doubleBottomHtf.slice(0, 6),
    prevState: null,
    settings: { htfMinutes: 3, ltfMinutes: 1, htfPivotLen: 2, ltfPivotLen: 1 },
    nowSec: ht + 7 * 180,
  });
  assert.equal(resTie.nextState.bullWaitChoch, true, 'Rightmost equal-low HTF pivot should arm bullish sweep like Pine ta.pivotlow');
  assert.equal(resTie.nextState.bullSweptLvl, 100, 'Swept level should match equal-low pivot 100');
}

// ---------------------------------------------------------------------------
// 18. Cold-start catchup (BTCUSD 60m/30m SETUP_EXPIRED within 5-min window)
// ---------------------------------------------------------------------------
console.log('18. Testing cold-start catchup window for recent SETUP_EXPIRED and older signal suppression...');
{
  const btcHtf0 = 1767200400; // aligned to 3600s
  const btcHtf = makeBars(btcHtf0, 3600, [
    [50000, 50200, 49800, 50100],
    [50100, 51000, 50000, 50800], // pivot high = 51000
    [50800, 50900, 50400, 50500], // confirms pivot high 51000 at btcHtf0 + 3*3600
    [50950, 51200, 50700, 50850], // sweeps 51000 (high=51200 > 51000, close=50850 <= open), confirms at btcHtf0 + 4*3600
    [50850, 50900, 50550, 50650],
    [50650, 50800, 50500, 50600],
  ]);
  const btcLtfPrices = [
    [50000, 50200, 49850, 50100], // 0: +0*1800
    [50100, 50250, 49900, 50150], // 1: +1*1800
    [50150, 51000, 50000, 50800], // 2: +2*1800
    [50800, 50900, 50400, 50500], // 3: +3*1800
    [50950, 51000, 50850, 50900], // 4: +4*1800
    [50900, 50950, 50780, 50880], // 5: +5*1800 -> LTF pivot low = 50780
    [50880, 50960, 50850, 50920], // 6: +6*1800 -> confirms pivot low 50780 at +7*1800 (before HTF sweep confirm +8*1800)
    [50920, 51200, 50800, 50850], // 7: +7*1800
    [50850, 50880, 50600, 50650], // 8: +8*1800 -> sweep confirmTime -> CHoCH closes 50650 < 50780 -> entry50=(51200+50780)/2=50990
    [50650, 50900, 50550, 50700], // 9: +9*1800 (barIdx - bearChochBarIdx = 1)
    [50700, 50920, 50600, 50750], // 10: +10*1800 (barIdx - bearChochBarIdx = 2)
    [50750, 50940, 50620, 50720], // 11: +11*1800 (barIdx - bearChochBarIdx = 3 > 2 -> TIME_EXPIRED, closes at btcHtf0 + 12*1800)
  ];
  const btcLtf = makeBars(btcHtf0, 1800, btcLtfPrices);
  const closeOfExpirySec = btcHtf0 + 12 * 1800;

  const coldWithCatchup = evaluateSetup({
    symbol: 'BTCUSD',
    bars1m: btcLtf,
    bars5m: btcHtf,
    prevState: null,
    settings: {
      htfMinutes: 60,
      ltfMinutes: 30,
      htfPivotLen: 1,
      ltfPivotLen: 1,
      maxChochWaitBars: 10,
      maxEntryWaitBars: 2,
      minSlAtrMult: 0,
      singleActiveSetup: true,
    },
    nowSec: closeOfExpirySec + 120,
    coldStartCatchupSec: 300,
  });
  const expEvents = coldWithCatchup.events.filter((e) => e.eventType === 'SETUP_EXPIRED');
  const chochEvents = coldWithCatchup.events.filter((e) => e.eventType === 'CHOCH_CONFIRMED');
  assert.equal(expEvents.length, 1, 'Cold-start catchup should emit recently closed SETUP_EXPIRED within 5 minutes');
  assert.equal(expEvents[0].expireReason, 'TIME_EXPIRED');
  assert.equal(expEvents[0].direction, 'SHORT');
  assert.equal(expEvents[0].barTime, btcHtf0 + 11 * 1800);
  assert.equal(chochEvents.length, 0, 'Cold-start catchup must NOT replay older historical CHOCH_CONFIRMED signals outside 5-min window');

  const coldNoCatchup = evaluateSetup({
    symbol: 'BTCUSD',
    bars1m: btcLtf,
    bars5m: btcHtf,
    prevState: null,
    settings: {
      htfMinutes: 60,
      ltfMinutes: 30,
      htfPivotLen: 1,
      ltfPivotLen: 1,
      maxChochWaitBars: 10,
      maxEntryWaitBars: 2,
      minSlAtrMult: 0,
      singleActiveSetup: true,
    },
    nowSec: closeOfExpirySec + 120,
    coldStartCatchupSec: 0,
  });
  assert.equal(coldNoCatchup.events.length, 0, 'With coldStartCatchupSec=0, cold start suppresses all historical alerts');
}

// ---------------------------------------------------------------------------
// 19. Live forming-bar multi-scan state & live BREAKEVEN_TRIGGERED
// ---------------------------------------------------------------------------
console.log('19. Testing multi-scan live1m fill state preservation and live BE trigger...');
{
  // Using base t0/bars5m/bars1m: CHoCH fires on t0+1860 (entry50=101, stop=98, risk=3 -> BE 1.5R=105.5)
  // First seed initialized state right after t0+1860 closes (at nowSec = t0+1920)
  const barsUpToChoch = bars1m.filter((b) => b.time <= t0 + 1860);
  const seeded = evaluateSetup({
    symbol: 'XAUUSD',
    bars1m: barsUpToChoch,
    bars5m,
    prevState: null,
    settings: { htfPivotLen: 1, ltfPivotLen: 1, singleActiveSetup: true, beTriggerR: 1.5 },
    nowSec: t0 + 1920,
  });
  assert.equal(seeded.nextState.bullWait50, true);

  // Scan #1 during forming bar t0+1920 (nowSec = t0+1950): wick taps 100.8 <= entry50 (101)
  const barsScan1 = [
    ...barsUpToChoch,
    { time: t0 + 1920, open: 105.0, high: 105.2, low: 100.8, close: 102.0, volume: 100 },
  ];
  const scan1 = evaluateSetup({
    symbol: 'XAUUSD',
    bars1m: barsScan1,
    bars5m,
    prevState: seeded.nextState,
    settings: { htfPivotLen: 1, ltfPivotLen: 1, singleActiveSetup: true, beTriggerR: 1.5 },
    nowSec: t0 + 1950,
  });
  assert.equal(scan1.events.filter((e) => e.eventType === 'ENTRY_50_TAPPED').length, 1, 'First live forming tap should emit ENTRY_50_TAPPED');
  assert.equal(scan1.nextState.inTrade, true);
  assert.equal(scan1.nextState.bullWait50, false);

  // Scan #2 on SAME forming bar (t0+1920), 20s later: note wait->fill transition must still occur and trigger live BE when high hits 105.8 (+1.5R = 105.5)
  const barsScan2 = [
    ...barsUpToChoch,
    { time: t0 + 1920, open: 105.0, high: 105.8, low: 100.8, close: 105.6, volume: 100 },
  ];
  // Wait: in live1m BE check requires live1m.time > state.tradeFillTime; on subsequent forming bar t0+1980, tradeFillTime was recorded on t0+1920!
  // Let's check both: repeat scan on t0+1920 (keeps inTrade=true, no duplicate ENTRY_50_TAPPED) AND next forming bar t0+1980 hitting BE!
  const scan2SameBar = evaluateSetup({
    symbol: 'XAUUSD',
    bars1m: barsScan2,
    bars5m,
    prevState: scan1.nextState,
    settings: { htfPivotLen: 1, ltfPivotLen: 1, singleActiveSetup: true, beTriggerR: 1.5 },
    nowSec: t0 + 1970,
  });
  assert.equal(scan2SameBar.events.filter((e) => e.eventType === 'ENTRY_50_TAPPED').length, 0, 'Repeat scan on same forming bar must not duplicate ENTRY_50_TAPPED');
  assert.equal(scan2SameBar.nextState.inTrade, true, 'Repeat scan on same forming bar must keep inTrade=true instead of reverting to Wait 50%');
  assert.equal(scan2SameBar.nextState.bullWait50, false, 'Repeat scan on same forming bar must keep bullWait50=false');

  // Next forming bar t0+1980 (t0+1920 closed as tap bar, t0+1980 forming reaches +1.5R = 105.5)
  const barsScan3 = [
    ...barsUpToChoch,
    { time: t0 + 1920, open: 105.0, high: 105.2, low: 100.8, close: 102.5, volume: 100 },
    { time: t0 + 1980, open: 102.5, high: 105.8, low: 102.4, close: 105.6, volume: 100 },
  ];
  const scan3BeLive = evaluateSetup({
    symbol: 'XAUUSD',
    bars1m: barsScan3,
    bars5m,
    prevState: scan2SameBar.nextState,
    settings: { htfPivotLen: 1, ltfPivotLen: 1, singleActiveSetup: true, beTriggerR: 1.5 },
    nowSec: t0 + 2010,
  });
  const liveBeEv = scan3BeLive.events.find((e) => e.eventType === 'BREAKEVEN_TRIGGERED');
  assert.ok(liveBeEv, 'Live forming bar reaching +1.5R must emit BREAKEVEN_TRIGGERED');
  assert.equal(liveBeEv.tradeFillTime, t0 + 1920, 'Live BREAKEVEN_TRIGGERED must include stable tradeFillTime');
  assert.equal(scan3BeLive.nextState.tradeBeMoved, true);
}

// ---------------------------------------------------------------------------
// 20. All 6 alert types format cleanly in buildAlertContent
// ---------------------------------------------------------------------------
console.log('20. Testing buildAlertContent across all 6 event types...');
{
  const allEventTypes = ['CHOCH_CONFIRMED', 'ENTRY_50_TAPPED', 'BREAKEVEN_TRIGGERED', 'SETUP_EXPIRED', 'TP_HIT', 'SL_HIT'];
  for (const eventType of allEventTypes) {
    const out = buildAlertContent(
      {
        symbol: 'BTCUSD',
        tvSymbol: 'COINBASE:BTCUSD',
        direction: 'SHORT',
        eventType,
        expireReason: eventType === 'SETUP_EXPIRED' ? 'TIME_EXPIRED' : undefined,
        htfMinutes: 60,
        ltfMinutes: 30,
        targetRR: 10,
        beTriggerR: 1.5,
        entry50: 50893.92,
        mssLine: 50780.0,
        sweepExtreme: 51007.83,
        sweptLevel: 50980.0,
        tradeTp: 49754.82,
        exitPrice: eventType === 'TP_HIT' ? 49754.82 : (eventType === 'SL_HIT' ? 51007.83 : null),
        currentPrice: 50850.0,
      },
      { riskUsd: 10, pointValue: 1, targetRR: 10 }
    );
    assert.ok(out.headline && out.headline.length > 5, `Missing headline for ${eventType}`);
    assert.ok(out.textBody && out.textBody.includes('OPEN LIVE CHART'), `Missing body/link for ${eventType}`);
    assert.ok(out.discordDescription && out.discordDescription.includes('OPEN LIVE CHART'), `Missing Discord description for ${eventType}`);
    assert.ok(out.telegramHtmlBody && out.telegramHtmlBody.includes('OPEN LIVE CHART'), `Missing Telegram HTML for ${eventType}`);
  }
}

// ---------------------------------------------------------------------------
// 21. Dashboard Admin PIN protection, secret redaction, and 403 enforcement
// ---------------------------------------------------------------------------
console.log('21. Testing Admin PIN protection, secret redaction, and mutating route locks...');
{
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { spawn } = await import('node:child_process');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sweeppulse-pin-test-'));
  const port = 18940 + Math.floor(Math.random() * 200);
  const baseUrl = `http://127.0.0.1:${port}`;
  const proc = spawn('node', ['server.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port),
      SWEEPPULSE_DATA_DIR: tmpDir,
      DASHBOARD_PIN: '',
      SCAN_SECRET: 'secret-cron-tok-999',
      TELEGRAM_BOT_TOKEN: '123:tg-secret',
      TELEGRAM_CHAT_ID: '99887766',
      DISCORD_WEBHOOK_URL: 'https://discord.com/api/webhooks/111/secret',
      NTFY_TOPIC: 'my-private-ntfy-topic-xyz',
      EMAIL_TO: 'owner@example.com',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    for (let i = 0; i < 40; i++) {
      try {
        const r = await fetch(`${baseUrl}/api/health`);
        if (r.ok) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }

    // 1. Before PIN: public, can set runtime PIN
    const initialState = await (await fetch(`${baseUrl}/api/state`)).json();
    assert.equal(initialState.requiresPin, false);
    assert.equal(initialState.unlocked, true);
    assert.equal(initialState.pinSource, 'none');

    // Short PIN rejected
    const shortRes = await fetch(`${baseUrl}/api/security/pin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ newPin: '12' }),
    });
    assert.equal(shortRes.status, 400);

    // Valid PIN saved
    const setRes = await fetch(`${baseUrl}/api/security/pin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ newPin: '4829' }),
    });
    assert.equal(setRes.status, 200);
    const setBody = await setRes.json();
    assert.equal(setBody.requiresPin, true);
    assert.equal(setBody.pinSource, 'runtime');

    // 2. Friend (no PIN) sees View-Only masked state and gets 403 on ALL mutating endpoints
    const lockedState = await (await fetch(`${baseUrl}/api/state`)).json();
    assert.equal(lockedState.requiresPin, true);
    assert.equal(lockedState.unlocked, false);
    assert.equal(lockedState.config.dashboardPin, undefined);
    assert.equal(lockedState.config.cronToken, '********');
    assert.equal(lockedState.config.channels.telegramBotToken, '********');
    assert.equal(lockedState.config.channels.telegramChatId, '********');
    assert.equal(lockedState.config.channels.discordWebhookUrl, '********');
    assert.equal(lockedState.config.channels.ntfyTopic, '********');
    assert.equal(lockedState.config.channels.emailTo, '********');

    const protectedRequests = [
      ['POST', '/api/config', { riskUsd: 999 }],
      ['DELETE', '/api/trade-history', undefined],
      ['POST', '/api/backfill-history', {}],
      ['POST', '/api/import-tv-csv', { csvText: 'time,open,high,low,close' }],
      ['POST', '/api/scan-now', {}],
      ['POST', '/api/test-alert', { symbol: 'XAUUSD' }],
      ['POST', '/api/security/pin', { newPin: '0000' }],
    ];
    for (const [method, urlPath, payload] of protectedRequests) {
      const noPinRes = await fetch(`${baseUrl}${urlPath}`, {
        method,
        headers: payload ? { 'Content-Type': 'application/json' } : {},
        body: payload ? JSON.stringify(payload) : undefined,
      });
      assert.equal(noPinRes.status, 403, `Expected 403 without PIN for ${method} ${urlPath}`);

      const wrongPinRes = await fetch(`${baseUrl}${urlPath}`, {
        method,
        headers: payload ? { 'Content-Type': 'application/json', 'x-dashboard-pin': '9999' } : { 'x-dashboard-pin': '9999' },
        body: payload ? JSON.stringify(payload) : undefined,
      });
      assert.equal(wrongPinRes.status, 403, `Expected 403 with wrong PIN for ${method} ${urlPath}`);
    }

    // 3. Admin with valid PIN sees channels/tokens and preserves PIN across POST /api/config
    const unlockedState = await (await fetch(`${baseUrl}/api/state`, { headers: { 'x-dashboard-pin': '4829' } })).json();
    assert.equal(unlockedState.unlocked, true);
    assert.equal(unlockedState.config.dashboardPin, undefined);
    assert.equal(unlockedState.config.cronToken, 'secret-cron-tok-999');
    assert.equal(unlockedState.config.channels.ntfyTopic, 'my-private-ntfy-topic-xyz');

    const saveCfgRes = await fetch(`${baseUrl}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-dashboard-pin': '4829' },
      body: JSON.stringify({ ...unlockedState.config }),
    });
    assert.equal(saveCfgRes.status, 200);
    const saveCfgJson = await saveCfgRes.json();
    assert.equal(saveCfgJson.config.dashboardPin, undefined);

    // Ensure runtime PIN still enforced after /api/config save
    const stillLockedRes = await fetch(`${baseUrl}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ riskUsd: 50 }),
    });
    assert.equal(stillLockedRes.status, 403);

    // Ensure HTML contains no 'Exit View-Only' bypass button
    const htmlPage = fs.readFileSync(path.resolve(process.cwd(), 'public/index.html'), 'utf8');
    assert.equal(htmlPage.includes('Exit View-Only'), false, 'UI must not provide an Exit View-Only bypass button');
  } finally {
    proc.kill('SIGKILL');
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 4. Env DASHBOARD_PIN locks permanently across restarts and blocks /api/security/pin overrides
  const envDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sweeppulse-envpin-test-'));
  const envPort = port + 1;
  const envUrl = `http://127.0.0.1:${envPort}`;
  const envProc = spawn('node', ['server.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(envPort),
      SWEEPPULSE_DATA_DIR: envDir,
      DASHBOARD_PIN: '7744',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    for (let i = 0; i < 40; i++) {
      try {
        const r = await fetch(`${envUrl}/api/health`);
        if (r.ok) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }
    const envStateLocked = await (await fetch(`${envUrl}/api/state`)).json();
    assert.equal(envStateLocked.requiresPin, true);
    assert.equal(envStateLocked.unlocked, false);
    assert.equal(envStateLocked.pinSource, 'env');

    const envChangeRes = await fetch(`${envUrl}/api/security/pin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-dashboard-pin': '7744' },
      body: JSON.stringify({ newPin: '1111' }),
    });
    assert.equal(envChangeRes.status, 400);

    // Unauthenticated View-Only /api/auto-sync succeeds safely without leaking config/secrets
    const autoSync1Res = await fetch(`${envUrl}/api/auto-sync`, { method: 'POST' });
    assert.equal(autoSync1Res.status, 200, 'View-Only visitors must be allowed to auto-sync on load');
    const autoSync1 = await autoSync1Res.json();
    assert.equal(autoSync1.ok, true);
    assert.equal(autoSync1.config, undefined, 'Auto-sync must not expose config or secrets');
    assert.ok(Array.isArray(autoSync1.scannerStates));
    assert.ok(Array.isArray(autoSync1.tradeHistory));
    assert.ok(Array.isArray(autoSync1.backfillCoverage));
    if (autoSync1.backfillCoverage.length === 4 && autoSync1.backfillCoverage.every((c) => c.ok)) {
      assert.equal(autoSync1.syncedLive, true);
      assert.equal(autoSync1.syncedBackfill, true);
      assert.equal(autoSync1.scannerStates.length, 4);
      assert.ok(autoSync1.tradeHistory.length > 0);
      const autoSync2 = await (await fetch(`${envUrl}/api/auto-sync`, { method: 'POST' })).json();
      assert.equal(autoSync2.syncedLive, false, 'Immediate repeat auto-sync must hit live scan cooldown');
      assert.equal(autoSync2.syncedBackfill, false, 'Immediate repeat auto-sync must hit backfill cooldown');

      // Explicit /api/scan-now on warm state must NOT add phantom 1500-bar boundary trades
      const scanNowRes = await fetch(`${envUrl}/api/scan-now`, {
        method: 'POST',
        headers: { 'x-dashboard-pin': '7744' },
      });
      assert.equal(scanNowRes.status, 200);
      const stateAfterScan = await (await fetch(`${envUrl}/api/state`, { headers: { 'x-dashboard-pin': '7744' } })).json();
      assert.equal(stateAfterScan.tradeHistory.length, autoSync1.tradeHistory.length, 'Warm 1500-bar scan must preserve exact canonical backfill count');
    }

    // Manual admin backfill remains 403 locked for View-Only visitors
    const manualBackfillNoPin = await fetch(`${envUrl}/api/backfill-history`, { method: 'POST' });
    assert.equal(manualBackfillNoPin.status, 403);
  } finally {
    envProc.kill('SIGKILL');
    fs.rmSync(envDir, { recursive: true, force: true });
  }
}

console.log('ALL SCANNER AND CALCULATOR TESTS PASSED!');
