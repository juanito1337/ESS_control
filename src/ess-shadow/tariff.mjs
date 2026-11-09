const MINUTE_MS = 60_000;
const finite = value => typeof value === 'number' && Number.isFinite(value);
const timestamp = value => Number.isSafeInteger(value) && value >= 0 &&
  Number.isFinite(new Date(value).getTime());
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function buildTibberGraphqlBody() {
  return { query: '{ viewer { homes { currentSubscription { priceInfo { today { total startsAt } tomorrow { total startsAt } } } } } }' };
}

function parseStart(value) {
  if (typeof value !== 'string') return null;
  const parts = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!parts) return null;
  const [, year, month, day, hour, minute, second] = parts.map((part, index) =>
    index >= 1 && index <= 6 ? Number(part) : part);
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 ||
      date.getUTCDate() !== day || hour > 23 || minute > 59 || second > 59) return null;
  const instant = Date.parse(value);
  return timestamp(instant) ? instant : null;
}

/** Normalize public prices; currentOk is independent of full-horizon planning ok. */
export function normalizeTariff(payload, input = {}) {
  const { nowMs, deadlineMs, fetchedAtMs, maxPriceAgeSeconds } = input ?? {};
  const validTimes = timestamp(nowMs) && timestamp(deadlineMs) && timestamp(fetchedAtMs);
  const ageMs = validTimes ? nowMs - fetchedAtMs : null;
  const result = {
    ok: false, currentOk: false, code: 'PRICE_TIME_INVALID', intervalMinutes: null, intervals: [],
    currentPrice: null, fetchedAtMs: timestamp(fetchedAtMs) ? fetchedAtMs : null,
    ageMs, coverageEndMs: null,
  };
  const fail = code => ({ ...result, code });
  if (!validTimes || deadlineMs < nowMs || ageMs < 0 ||
      !finite(maxPriceAgeSeconds) || maxPriceAgeSeconds <= 0) return result;
  if (ageMs > maxPriceAgeSeconds * 1000) return fail('PRICE_STALE');
  if (!object(payload)) return fail('PRICE_MISSING');
  if (Object.hasOwn(payload, 'errors')) {
    if (!Array.isArray(payload.errors)) return fail('PRICE_GRAPHQL_ERROR');
    if (payload.errors.length > 0) {
      const unauthorized = payload.errors.some(error => error?.extensions?.code === 'UNAUTHENTICATED' ||
        (typeof error?.message === 'string' && error.message.trim().toLowerCase() === 'invalid token'));
      return fail(unauthorized ? 'PRICE_GRAPHQL_UNAUTHORIZED' : 'PRICE_GRAPHQL_ERROR');
    }
  }
  const homes = payload.data?.viewer?.homes;
  if (!Array.isArray(homes) || homes.length !== 1) return fail('PRICE_HOME_COUNT');
  const info = homes[0]?.currentSubscription?.priceInfo;
  if (!object(info) || !Array.isArray(info.today) || !Array.isArray(info.tomorrow)) {
    return fail('PRICE_MISSING');
  }
  const entries = [...info.today, ...info.tomorrow];
  if (entries.length === 0) return fail('PRICE_MISSING');
  const byStart = new Map();
  for (const entry of entries) {
    if (!object(entry)) return fail('PRICE_VALUE_INVALID');
    const startMs = parseStart(entry.startsAt);
    if (startMs === null) return fail('PRICE_TIMESTAMP_INVALID');
    if (!finite(entry.total)) return fail('PRICE_VALUE_INVALID');
    if (byStart.has(startMs) && byStart.get(startMs) !== entry.total) {
      return fail('PRICE_DUPLICATE_CONFLICT');
    }
    byStart.set(startMs, entry.total);
  }
  const starts = [...byStart.keys()].sort((a, b) => a - b);
  if (starts.length < 2) return fail('PRICE_CADENCE_INVALID');
  const differences = starts.slice(1).map((start, index) => start - starts[index]);
  const quarter = 15 * MINUTE_MS;
  const hour = 60 * MINUTE_MS;
  if (differences.includes(quarter) && differences.includes(hour)) return fail('PRICE_CADENCE_MIXED');
  const cadence = differences.includes(quarter) ? quarter : differences.includes(hour) ? hour : null;
  if (cadence === null) return fail('PRICE_CADENCE_INVALID');
  if (differences.some(delta => delta < cadence)) return fail('PRICE_OVERLAP');
  if (differences.some(delta => delta !== cadence)) return fail('PRICE_GAP');
  const intervals = starts.map((startMs, index) => ({
    startMs, endMs: starts[index + 1] ?? startMs + cadence,
    totalEurPerKwh: byStart.get(startMs),
  }));
  const current = intervals.find(slot => slot.startMs <= nowMs && nowMs < slot.endMs);
  if (!current) return fail('PRICE_NOW_NOT_COVERED');
  const coverageEndMs = intervals.at(-1).endMs;
  const ok = coverageEndMs >= deadlineMs;
  return {
    ok, currentOk: true, code: ok ? 'OK' : 'PRICE_HORIZON_INCOMPLETE',
    intervalMinutes: cadence / MINUTE_MS, intervals,
    currentPrice: current.totalEurPerKwh, fetchedAtMs, ageMs, coverageEndMs,
  };
}
