/**
 * Calculates recommended position lot size for a given account risk ($) and stop-loss distance.
 *
 * @param {object} params
 * @param {number} params.riskUsd - Dollar amount willing to risk on the trade.
 * @param {number} params.slDistance - Absolute price distance between entry and stop loss.
 * @param {number} params.usdPerPointPerLot - Dollar PnL per 1.00 price move at 1.00 lot
 *   (e.g. 100 for standard 100oz XAUUSD; 1 for FXCM 1oz XAUUSD or 1-contract NAS100; 10 or 20 for other NAS100 specs).
 * @param {number} [params.lotStep=0.01] - Minimum lot increment (e.g. 0.01).
 */
export function calculateLotSize({
  riskUsd,
  slDistance,
  usdPerPointPerLot,
  lotStep = 0.01,
}) {
  const risk = Number(riskUsd);
  const dist = Math.abs(Number(slDistance));
  const pointVal = Number(usdPerPointPerLot);
  const step = Number(lotStep) > 0 ? Number(lotStep) : 0.01;

  if (!Number.isFinite(risk) || risk <= 0 || !Number.isFinite(dist) || dist <= 0 || !Number.isFinite(pointVal) || pointVal <= 0) {
    return null;
  }

  const rawLots = risk / (dist * pointVal);
  // Floor to lotStep so actual dollar risk never exceeds target riskUsd
  const lots = Math.floor(rawLots / step + 1e-9) * step;
  const roundedLots = Number(lots.toFixed(4));
  const actualRiskUsd = Number((roundedLots * dist * pointVal).toFixed(2));

  return {
    lots: roundedLots,
    rawLots: Number(rawLots.toFixed(4)),
    slDistance: dist,
    actualRiskUsd,
  };
}
