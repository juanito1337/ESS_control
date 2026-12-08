const MAX_HORIZON_MS = 50 * 3_600_000;
const MAX_ROWS = 200;
const timestamp = value => Number.isSafeInteger(value) && value >= 0 &&
  Number.isFinite(new Date(value).getTime());
const iso = value => new Date(value).toISOString();
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function validRow(slot, cadenceMs) {
  return object(slot) && timestamp(slot.startMs) && timestamp(slot.endMs) &&
    slot.endMs - slot.startMs === cadenceMs && Number.isFinite(slot.totalEurPerKwh);
}

function readFreshTariff(nowMs, tariff, maxPriceAgeSeconds) {
  if (!timestamp(nowMs) || !object(tariff) || tariff.currentOk !== true ||
      !['OK', 'PRICE_HORIZON_INCOMPLETE'].includes(tariff.code) ||
      !Number.isFinite(maxPriceAgeSeconds) || maxPriceAgeSeconds <= 0) return null;
  const { fetchedAtMs, coverageEndMs, intervalMinutes, intervals } = tariff;
  if (!timestamp(fetchedAtMs) || fetchedAtMs > nowMs || !timestamp(coverageEndMs) ||
      ![15, 60].includes(intervalMinutes) || !Array.isArray(intervals) ||
      intervals.length === 0 || intervals.length > MAX_ROWS) return null;

  const validUntilMs = Math.floor(Math.min(coverageEndMs, fetchedAtMs + maxPriceAgeSeconds * 1000));
  const cadenceMs = intervalMinutes * 60_000;
  if (validUntilMs <= nowMs || intervals.length * cadenceMs > MAX_HORIZON_MS) return null;

  let previousEnd = null;
  let coveredNow = false;
  for (const slot of intervals) {
    if (!validRow(slot, cadenceMs) || (previousEnd !== null && slot.startMs !== previousEnd)) return null;
    previousEnd = slot.endMs;
    coveredNow ||= slot.startMs <= nowMs && nowMs < slot.endMs;
  }
  return coveredNow && previousEnd === coverageEndMs
    ? { fetchedAtMs, coverageEndMs, intervalMinutes, cadenceMs, intervals, validUntilMs }
    : null;
}

function precedingRows(nowMs, fresh, previousHistory) {
  const { observedAtMs, fetchedAtMs, intervalMinutes, intervals, prefix } = previousHistory ?? {};
  if (!timestamp(observedAtMs) || observedAtMs > nowMs || !timestamp(fetchedAtMs) ||
      fetchedAtMs > observedAtMs || fetchedAtMs > fresh.fetchedAtMs || intervalMinutes !== fresh.intervalMinutes ||
      !Array.isArray(intervals) || intervals.length > MAX_ROWS || !timestamp(intervals[0]?.startMs) ||
      !Array.isArray(prefix) || prefix.length > MAX_ROWS) return [];

  const firstStartMs = fresh.intervals[0].startMs;
  const overlapIndex = (firstStartMs - intervals[0].startMs) / fresh.cadenceMs;
  if (!Number.isSafeInteger(overlapIndex) || overlapIndex < 0 || overlapIndex >= intervals.length ||
      !validRow(intervals[overlapIndex], fresh.cadenceMs) ||
      intervals[overlapIndex].startMs !== firstStartMs) return [];

  // Only rows omitted before the fresh horizon can contribute to an ongoing window.
  const candidates = [...prefix, ...intervals.slice(0, overlapIndex)].slice(-MAX_ROWS);
  const oldestStartMs = nowMs - MAX_HORIZON_MS;
  let endMs = firstStartMs;
  let index = candidates.length - 1;
  for (; index >= 0; index--) {
    const slot = candidates[index];
    if (!validRow(slot, fresh.cadenceMs) || slot.endMs !== endMs) return [];
    if (slot.startMs < oldestStartMs) break;
    endMs = slot.startMs;
  }
  return candidates.slice(index + 1);
}

/** Retain bounded, cap-independent price evidence from a published status. */
export function rememberTeslaTariff({ nowMs, tariff, maxPriceAgeSeconds, previousHistory } = {}) {
  const fresh = readFreshTariff(nowMs, tariff, maxPriceAgeSeconds);
  if (!fresh) return null;
  return {
    observedAtMs: nowMs,
    fetchedAtMs: fresh.fetchedAtMs,
    intervalMinutes: fresh.intervalMinutes,
    intervals: fresh.intervals,
    prefix: precedingRows(nowMs, fresh, previousHistory),
  };
}

function includePrice(window, price) {
  window.minPrice = Math.min(window.minPrice, price);
  window.maxPrice = Math.max(window.maxPrice, price);
}

/** Display published price opportunities independently of vehicle or planner state. */
export function buildTeslaPriceOpportunities(input = {}) {
  const { nowMs, tariff, maxPriceAgeSeconds, maxPriceEurPerKwh, previousHistory } = input ?? {};
  const priceLimit = Number.isFinite(maxPriceEurPerKwh) &&
    maxPriceEurPerKwh >= -1 && maxPriceEurPerKwh <= 2 ? maxPriceEurPerKwh : null;
  const unavailable = {
    schema_version: 1,
    state: 'UNAVAILABLE',
    observed_at: timestamp(nowMs) ? iso(nowMs) : null,
    fetched_at: null,
    valid_until: null,
    coverage_end: null,
    price_limit_eur_per_kwh: priceLimit,
    windows: [],
  };
  if (priceLimit === null) return unavailable;
  const fresh = readFreshTariff(nowMs, tariff, maxPriceAgeSeconds);
  if (!fresh) return unavailable;
  const { fetchedAtMs, coverageEndMs, intervals, validUntilMs } = fresh;

  const merged = [];
  for (const { startMs, endMs, totalEurPerKwh } of intervals) {
    if (totalEurPerKwh > priceLimit) continue;

    const window = merged.at(-1);
    if (window?.endMs === startMs) {
      window.endMs = endMs;
      includePrice(window, totalEurPerKwh);
    } else {
      merged.push({ startMs, endMs, minPrice: totalEurPerKwh, maxPrice: totalEurPerKwh });
    }
  }

  const first = merged[0];
  if (first?.startMs === intervals[0].startMs && first.endMs > nowMs) {
    for (const slot of precedingRows(nowMs, fresh, previousHistory).reverse()) {
      if (slot.totalEurPerKwh > priceLimit) break;
      first.startMs = slot.startMs;
      includePrice(first, slot.totalEurPerKwh);
    }
  }

  // Filter after merging so an ongoing window keeps its original start and ID.
  const windows = merged.filter(window => window.endMs > nowMs).map(window => ({
    id: `ts-${window.startMs}`,
    start: iso(window.startMs),
    end: iso(window.endMs),
    min_price_eur_per_kwh: window.minPrice,
    max_price_eur_per_kwh: window.maxPrice,
  }));
  return {
    ...unavailable,
    state: windows.length ? 'READY' : 'NO_CHEAP_WINDOW',
    fetched_at: iso(fetchedAtMs),
    valid_until: iso(validUntilMs),
    coverage_end: iso(coverageEndMs),
    windows,
  };
}
