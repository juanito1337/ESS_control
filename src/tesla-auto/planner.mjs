const HOUR_MS = 3_600_000;
const NOMINAL_W_PER_A = 3 * 230;
const MAX_W_PER_A = 3 * 253;
const whole = (value, low, high) => Number.isInteger(value) && value >= low && value <= high;
const positive = (value, high) => Number.isFinite(value) && value > 0 && value <= high;
const time = value => Number.isSafeInteger(value) && value >= 0;

export function validAutoConfig(config) {
  return config?.enabled === true && config.commissioningConfirmed === true &&
    config.independentStopConfirmed === true && config.testControllerDisabled === true &&
    positive(config.gridLimitW, 14000) && positive(config.maxPowerW, 11000) &&
    whole(config.maxCurrentA, 6, 16) && Array.isArray(config.phaseLimitsA) &&
    config.phaseLimitsA.length === 3 && [0, 1, 2].every(i => positive(config.phaseLimitsA[i], 1000));
}

/** Whole amps available with fresh validated direct readings in W/A. ownedA is zero before start. */
export function autoBudgetA(config, values, ownedA, {
  minPowerW = values.evPower, minCurrentA = values.evCurrent, maxCurrentA = values.evCurrent,
} = {}) {
  if (!validAutoConfig(config)) return 0;
  const phases = [values.gridL1, values.gridL2, values.gridL3].map(Math.abs);
  if (values.gridPower > config.gridLimitW || phases.some((amps, i) => amps > config.phaseLimitsA[i]) ||
      values.evPower > config.maxPowerW || values.evCurrent > config.maxCurrentA) return 0;
  const meteredA = Math.min(ownedA, values.evCurrent, minCurrentA);
  const evWatts = Math.min(values.evPower, minPowerW, meteredA * MAX_W_PER_A);
  // Even if two legs draw their full setpoint, the remainder must be on the third leg.
  // A total watt reading alone is insufficient evidence that the car loads all legs equally.
  const minimumLegA = Math.min(meteredA, Math.max(0, evWatts / 253 - 2 * Math.max(ownedA, values.evCurrent, maxCurrentA)));
  const houseWatts = Math.max(0, values.gridPower - evWatts);
  const amps = Math.floor(Math.min(config.maxCurrentA, values.maxCurrent, config.maxPowerW / MAX_W_PER_A,
    (config.gridLimitW - houseWatts) / MAX_W_PER_A,
    ...phases.map((amps, i) => config.phaseLimitsA[i] - Math.max(0, amps - minimumLegA))));
  return amps >= 6 ? amps : 0;
}

function tariffIssue(tariff, nowMs, deadlineMs) {
  if (!time(tariff?.fetchedAtMs) || tariff.fetchedAtMs > nowMs || nowMs - tariff.fetchedAtMs >= 600000 ||
      ![15, 60].includes(tariff.intervalMinutes) || !Array.isArray(tariff.intervals) ||
      tariff.intervals.length === 0 || tariff.intervals.length > 196) return 'PRICE_UNAVAILABLE';
  const cadence = tariff.intervalMinutes * 60000;
  let end = null;
  for (const slot of tariff.intervals) {
    if (!time(slot?.startMs) || !time(slot.endMs) || slot.endMs - slot.startMs !== cadence ||
        !Number.isFinite(slot.totalEurPerKwh)) return 'PRICE_UNAVAILABLE';
    if (end !== null && slot.startMs !== end) return 'PRICE_COVERAGE_INCOMPLETE';
    end = slot.endMs;
  }
  if (end !== tariff.coverageEndMs || end < deadlineMs || tariff.intervals[0].startMs > nowMs) {
    return 'PRICE_COVERAGE_INCOMPLETE';
  }
  return null;
}

/** Cheapest-first AC energy plan clipped to [nowMs,deadlineMs), with chronological next interval. */
export function planAutoSlots(tariff, nowMs, deadlineMs, remainingKwh, currentA, wishPrice) {
  const plan = { reason: null, plannedKwh: 0, missingKwh: remainingKwh, aboveWishKwh: 0,
    plannedPowerW: 0, nextStartMs: null, nextEndMs: null, nextPriceEurPerKwh: null,
    currentA: 0, cycles: [], plannedCostEur: 0 };
  if (remainingKwh <= 1e-9) return {...plan, reason: 'TARGET_REACHED'};
  if (nowMs >= deadlineMs) return {...plan, reason: 'DEADLINE_PASSED'};
  plan.reason = tariffIssue(tariff, nowMs, deadlineMs);
  if (plan.reason) return plan;
  if (currentA < 6) return {...plan, reason: 'GRID_LIMIT'};
  const powerW = currentA * NOMINAL_W_PER_A;
  const slots = tariff.intervals.filter(slot => slot.startMs < deadlineMs && slot.endMs > nowMs)
    .sort((a, b) => a.totalEurPerKwh - b.totalEurPerKwh || a.startMs - b.startMs);
  for (const slot of slots) {
    if (plan.missingKwh <= 1e-9) break;
    const start = Math.max(nowMs, slot.startMs);
    const end = Math.min(deadlineMs, slot.endMs);
    const kwh = Math.min(plan.missingKwh, (end - start) / HOUR_MS * powerW / 1000);
    plan.missingKwh -= kwh;
    plan.plannedKwh += kwh;
    const aboveWishPrice = slot.totalEurPerKwh > wishPrice;
    plan.plannedCostEur += kwh * slot.totalEurPerKwh;
    if (aboveWishPrice) plan.aboveWishKwh += kwh;
    plan.cycles.push({ startMs: start, endMs: Math.min(end, start + Math.ceil(kwh * 1000 / powerW * HOUR_MS)),
      powerW, currentA, energyKwh: kwh, priceEurPerKwh: slot.totalEurPerKwh, aboveWishPrice });
  }
  plan.cycles.sort((a,b) => a.startMs - b.startMs);
  const next = plan.cycles[0];
  if (next) {
    plan.nextStartMs = next.startMs;
    plan.nextEndMs = next.endMs;
    plan.nextPriceEurPerKwh = next.priceEurPerKwh;
  }
  plan.plannedPowerW = powerW;
  plan.currentA = currentA;
  plan.reason = plan.nextStartMs === nowMs ? null : 'WAITING_FOR_SLOT';
  return plan;
}
