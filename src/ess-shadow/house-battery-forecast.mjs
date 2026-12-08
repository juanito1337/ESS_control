const HOUR_MS = 3_600_000;
const finite = value => typeof value === 'number' && Number.isFinite(value);
const positive = value => finite(value) && value > 0;
const timestamp = value => Number.isSafeInteger(value) && value >= 0 && finite(new Date(value).getTime());
const iso = value => new Date(value).toISOString();
const rounded = value => Number(value.toFixed(6)) || 0;

function pricedSlots(horizon, nowMs, currentPrice) {
  const { start, interval_minutes: minutes, prices, valid_until: validUntil } = horizon ?? {};
  const maxSlots = minutes === 15 ? 196 : 49;
  const explicitZone = /(?:Z|[+-]\d{2}:\d{2})$/;
  if (![15, 60].includes(minutes) || !Array.isArray(prices) || prices.length > maxSlots ||
      !finite(currentPrice) || typeof start !== 'string' || !explicitZone.test(start) ||
      typeof validUntil !== 'string' || !explicitZone.test(validUntil)) return null;

  const stepMs = minutes * 60_000;
  const boundaryMs = Date.parse(start);
  const expiryMs = Date.parse(validUntil);
  const coverageEndMs = boundaryMs + prices.length * stepMs;
  if (!timestamp(boundaryMs) || !timestamp(coverageEndMs) || !timestamp(expiryMs) ||
      nowMs < boundaryMs - stepMs || nowMs >= boundaryMs || expiryMs <= nowMs ||
      expiryMs > coverageEndMs) return null;

  const slots = [{ startMs: nowMs, endMs: boundaryMs, price: currentPrice }];
  for (const price of prices) {
    if (!finite(price)) return null;
    const startMs = slots.at(-1).endMs;
    slots.push({ startMs, endMs: startMs + stepMs, price });
  }
  return { slots, expiryMs: Math.min(expiryMs, boundaryMs) };
}

function sampleExpiry(soc, nowMs, maxAgeSeconds) {
  if (!finite(soc?.value) || soc.value < 0 || soc.value > 100 || !timestamp(soc.observedAtMs) ||
      soc.observedAtMs > nowMs || !positive(maxAgeSeconds) || maxAgeSeconds > 30) return null;
  const expiryMs = Math.floor(soc.observedAtMs + maxAgeSeconds * 1000);
  return timestamp(expiryMs) && expiryMs > nowMs ? expiryMs : null;
}

function cheapWindows(slots) {
  const windows = [];
  for (const slot of slots) {
    const previous = windows.at(-1);
    if (previous?.endMs === slot.startMs) previous.endMs = slot.endMs;
    else windows.push({ startMs: slot.startMs, endMs: slot.endMs });
  }
  return windows.map(({ startMs, endMs }) => ({ start: iso(startMs), end: iso(endMs) }));
}

/** Model the AC energy and minimum-SoC trajectory using published prices and site inputs. */
export function buildHouseBatteryForecast({ nowMs, houseBattery, priceHorizon, currentPrice, model } = {}) {
  const { config, soc, maxTelemetryAgeSeconds } = houseBattery ?? {};
  const { targetMinSoc, maxPriceEurPerKwh } = config ?? {};
  const { capacityKwh, maxChargeKw, oneWayEfficiency, expiresAtMs } = model ?? {};
  const forecast = {
    state: 'INPUT_UNAVAILABLE',
    observed_at: timestamp(nowMs) ? iso(nowMs) : null,
    valid_until: null,
    tariff_valid_until: null,
    start_soc: null,
    target_soc: Number.isInteger(targetMinSoc) && targetMinSoc > 0 && targetMinSoc <= 100 ? targetMinSoc : null,
    max_price_eur_per_kwh: finite(maxPriceEurPerKwh) ? maxPriceEurPerKwh : null,
    capacity_kwh: positive(capacityKwh) ? capacityKwh : null,
    max_charge_kw: positive(maxChargeKw) ? maxChargeKw : null,
    required_kwh: null, planned_kwh: null, missing_kwh: null, cost_eur: null, target_at: null,
    cheap_windows: [], cycles: [],
  };
  if (forecast.observed_at === null) return forecast;

  const socExpiryMs = sampleExpiry(soc, nowMs, maxTelemetryAgeSeconds);
  if (socExpiryMs !== null) forecast.start_soc = soc.value;
  const tariff = pricedSlots(priceHorizon, nowMs, currentPrice);
  if (!tariff || forecast.max_price_eur_per_kwh === null) return forecast;

  const eligible = tariff.slots.filter(slot => slot.price <= maxPriceEurPerKwh);
  forecast.cheap_windows = cheapWindows(eligible);
  forecast.tariff_valid_until = iso(tariff.expiryMs);
  forecast.valid_until = iso(Math.min(tariff.expiryMs, socExpiryMs ?? tariff.expiryMs));
  if (forecast.target_soc === null) return forecast;

  if (socExpiryMs !== null && soc.value >= targetMinSoc) {
    return { ...forecast, state: 'TARGET_REACHED', required_kwh: 0, planned_kwh: 0,
      missing_kwh: 0, cost_eur: 0, target_at: forecast.observed_at };
  }
  const modelReady = forecast.capacity_kwh !== null && forecast.max_charge_kw !== null &&
    finite(oneWayEfficiency) && oneWayEfficiency >= 0.75 && oneWayEfficiency <= 1 &&
    (expiresAtMs == null || (timestamp(expiresAtMs) && nowMs < expiresAtMs));
  if (modelReady && expiresAtMs != null) {
    forecast.valid_until = iso(Math.min(tariff.expiryMs, socExpiryMs ?? tariff.expiryMs, expiresAtMs));
  }
  if (eligible.length === 0) {
    forecast.state = 'NO_CHEAP_WINDOW';
    forecast.planned_kwh = 0;
    forecast.cost_eur = 0;
  }
  if (socExpiryMs === null) return forecast;
  if (!modelReady) {
    if (eligible.length > 0) forecast.state = 'MODEL_REQUIRED';
    return forecast;
  }

  const deficitSoc = targetMinSoc - soc.value;
  const requiredKwh = capacityKwh * (deficitSoc / 100) / oneWayEfficiency;
  if (!positive(requiredKwh)) return forecast;
  if (eligible.length === 0) {
    return { ...forecast, required_kwh: rounded(requiredKwh), missing_kwh: rounded(requiredKwh) };
  }

  const allocations = [];
  let remainingKwh = requiredKwh;
  let costEur = 0;
  eligible.sort((a, b) => a.price - b.price || a.startMs - b.startMs);
  for (const { startMs, endMs, price } of eligible) {
    const energyKwh = Math.min(remainingKwh, maxChargeKw * ((endMs - startMs) / HOUR_MS));
    if (energyKwh <= 0) continue;
    const durationMs = Math.ceil(energyKwh / maxChargeKw * HOUR_MS);
    allocations.push({ startMs, endMs: Math.min(endMs, startMs + Math.max(1, durationMs)), energyKwh, price });
    remainingKwh -= energyKwh;
    costEur += energyKwh * price;
    if (remainingKwh === 0) break;
  }
  if (!finite(costEur)) return forecast;

  const complete = remainingKwh <= Number.EPSILON * requiredKwh * allocations.length;
  allocations.sort((a, b) => a.startMs - b.startMs);
  let deliveredKwh = 0;
  let projectedSoc = soc.value;
  forecast.cycles = allocations.map(({ startMs, endMs, energyKwh, price }, index) => {
    const socFrom = projectedSoc;
    deliveredKwh += energyKwh;
    projectedSoc = complete && index === allocations.length - 1 ? targetMinSoc :
      Math.min(targetMinSoc, soc.value + deliveredKwh / requiredKwh * deficitSoc);
    return { start: iso(startMs), end: iso(endMs), soc_from: rounded(socFrom), soc_to: rounded(projectedSoc),
      energy_kwh: rounded(energyKwh), price_eur_per_kwh: price };
  });
  return { ...forecast, state: complete ? 'READY' : 'PARTIAL', required_kwh: rounded(requiredKwh),
    planned_kwh: rounded(requiredKwh - remainingKwh), missing_kwh: complete ? 0 : rounded(remainingKwh),
    cost_eur: rounded(costEur), target_at: complete ? forecast.cycles.at(-1).end : null };
}
