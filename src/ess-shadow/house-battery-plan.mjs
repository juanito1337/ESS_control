const finite = value => typeof value === 'number' && Number.isFinite(value);
const percent = value => finite(value) && value >= 0 && value <= 100;
const timestamp = value => Number.isSafeInteger(value) && value >= 0 && finite(new Date(value).getTime());
const iso = value => new Date(value).toISOString();

function sampleExpiry(sample, nowMs, maxAgeMs) {
  if (!percent(sample?.value) || !Number.isSafeInteger(sample.observedAtMs) ||
      sample.observedAtMs < 0 || sample.observedAtMs > nowMs) return null;
  return Math.floor(sample.observedAtMs + maxAgeMs);
}

/** Project one read-only minimum-SoC proposal from the validated status price horizon. */
export function buildHouseBatteryPreview({ nowMs, houseBattery, priceHorizon, currentPrice }) {
  const { config, soc, minSoc, maxTelemetryAgeSeconds } = houseBattery ?? {};
  const { targetMinSoc, maxPriceEurPerKwh } = config ?? {};
  const preview = {
    state: 'CONFIG_REQUIRED',
    battery_soc: null, baseline_min_soc: null,
    target_min_soc: Number.isInteger(targetMinSoc) && targetMinSoc > 0 && targetMinSoc <= 100
      ? targetMinSoc : null,
    max_price_eur_per_kwh: finite(maxPriceEurPerKwh) ? maxPriceEurPerKwh : null,
    start: null, end: null, valid_until: null,
  };
  if ((targetMinSoc != null && preview.target_min_soc === null) ||
      (maxPriceEurPerKwh != null && preview.max_price_eur_per_kwh === null)) {
    return { ...preview, state: 'CONFIG_INVALID' };
  }
  if (targetMinSoc == null || maxPriceEurPerKwh == null) return preview;

  preview.state = 'BATTERY_DATA_UNAVAILABLE';
  if (!timestamp(nowMs) || !finite(maxTelemetryAgeSeconds) ||
      maxTelemetryAgeSeconds <= 0 || maxTelemetryAgeSeconds > 30) return preview;
  const maxAgeMs = maxTelemetryAgeSeconds * 1000;
  const socExpiry = sampleExpiry(soc, nowMs, maxAgeMs);
  const minSocExpiry = sampleExpiry(minSoc, nowMs, maxAgeMs);
  if (socExpiry === null || minSocExpiry === null) return preview;
  const expiry = Math.min(socExpiry, minSocExpiry);
  if (!timestamp(expiry) || expiry <= nowMs) return preview;
  preview.battery_soc = soc.value;
  preview.baseline_min_soc = minSoc.value;
  if (soc.value >= targetMinSoc) {
    return { ...preview, state: 'TARGET_ALREADY_MET', valid_until: iso(expiry) };
  }
  if (minSoc.value >= targetMinSoc) {
    return { ...preview, state: 'MIN_SOC_ALREADY_AT_TARGET', valid_until: iso(expiry) };
  }

  if (!priceHorizon || !finite(currentPrice)) return { ...preview, state: 'TARIFF_UNAVAILABLE' };
  const nextStart = Date.parse(priceHorizon.start);
  const priceExpiry = Math.min(nextStart, Date.parse(priceHorizon.valid_until), expiry);
  if (!finite(priceExpiry) || priceExpiry <= nowMs) return { ...preview, state: 'TARIFF_UNAVAILABLE' };

  const intervalMs = priceHorizon.interval_minutes * 60_000;
  const prices = [currentPrice, ...priceHorizon.prices];
  const first = prices.findIndex(price => price <= maxPriceEurPerKwh);
  preview.valid_until = iso(priceExpiry);
  if (first === -1) return { ...preview, state: 'NO_CHEAP_WINDOW' };

  let end = first + 1;
  while (end < prices.length && prices[end] <= maxPriceEurPerKwh) end++;
  return { ...preview, state: 'PLANNED',
    start: iso(nextStart + (first - 1) * intervalMs),
    end: iso(nextStart + (end - 1) * intervalMs) };
}
