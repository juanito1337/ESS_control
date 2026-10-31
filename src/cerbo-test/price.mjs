const MINUTE_MS = 60_000;

function absoluteTimestamp(value) {
  if (typeof value !== 'string') return NaN;
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d+)?(Z|([+-])(\d{2}):(\d{2}))$/.exec(value);
  const timestamp = match ? Date.parse(value) : NaN;
  if (!Number.isFinite(timestamp)) return NaN;
  const offsetMinutes = match[2] === 'Z' ? 0 :
    (Number(match[4]) * 60 + Number(match[5])) * (match[3] === '+' ? 1 : -1);
  // Date.parse rolls dates such as February 30 forward; reject that normalization.
  const localTime = new Date(timestamp + offsetMinutes * MINUTE_MS).toISOString().slice(0, 19);
  return localTime === match[1] ? timestamp : NaN;
}

export function buildTibberRequest(config) {
  return {
    method: 'POST',
    url: 'https://api.tibber.com/v1-beta/gql',
    headers: { Authorization: `Bearer ${config.tibberToken}`, 'Content-Type': 'application/json' },
    body: { query: `{
      viewer {
        homes {
          id
          appNickname
          currentSubscription {
            priceInfo {
              today { total startsAt }
              tomorrow { total startsAt }
            }
          }
        }
      }
    }` },
  };
}

export function evaluateTibberPrices(payload, config, nowMs, fetchedAtMs) {
  const result = {
    ok: false, errors: [], homeId: null, intervalMinutes: null, horizonComplete: false,
    currentInterval: null, selectedIntervals: [], nextCheapInterval: null,
    cheapNow: false, currentPrice: null, fetchedAtMs,
  };
  // Diagnostics never interpolate API data, timestamps, home IDs or credentials.
  const fail = (code, message) => ({ ...result, errors: [{ code, message }] });
  if (!Number.isFinite(nowMs) || !Number.isFinite(fetchedAtMs)) {
    return fail('TIBBER_CLOCK_INVALID', 'Price evaluation requires finite clock timestamps');
  }
  if (payload?.errors != null && (!Array.isArray(payload.errors) || payload.errors.length > 0)) {
    return fail('TIBBER_GRAPHQL_ERROR', 'Tibber returned GraphQL errors');
  }
  const homes = payload?.data?.viewer?.homes;
  if (!Array.isArray(homes) || homes.length === 0) {
    return fail('TIBBER_HOME_MISSING', 'No Tibber home is available');
  }
  if (!config.tibberHomeId && homes.length !== 1) {
    return fail('TIBBER_HOME_AMBIGUOUS', 'An explicit Tibber home ID is required');
  }
  const matches = config.tibberHomeId
    ? homes.filter(home => home?.id === config.tibberHomeId) : homes;
  if (matches.length !== 1 || typeof matches[0]?.id !== 'string' || !matches[0].id.trim()) {
    return fail('TIBBER_HOME_MISSING', 'The selected Tibber home is unavailable or ambiguous');
  }
  result.homeId = matches[0].id;
  const priceInfo = matches[0].currentSubscription?.priceInfo;
  if (!Array.isArray(priceInfo?.today) ||
      (priceInfo.tomorrow != null && !Array.isArray(priceInfo.tomorrow))) {
    return fail('TIBBER_PRICES_MISSING', 'Tibber price arrays are unavailable');
  }
  const byStart = new Map();
  for (const entry of [...priceInfo.today, ...(priceInfo.tomorrow ?? [])]) {
    // Explicit offsets make interpretation independent of the host timezone and DST.
    const startMs = absoluteTimestamp(entry?.startsAt);
    if (!Number.isFinite(startMs) || typeof entry?.total !== 'number' || !Number.isFinite(entry.total)) {
      return fail('TIBBER_PRICE_INVALID', 'A Tibber price or timestamp is invalid');
    }
    if (byStart.has(startMs) && byStart.get(startMs) !== entry.total) {
      return fail('TIBBER_PRICE_CONFLICT', 'Duplicate Tibber intervals have conflicting prices');
    }
    byStart.set(startMs, entry.total);
  }
  const starts = [...byStart.keys()].sort((a, b) => a - b);
  if (starts.length < 2) {
    return fail('TIBBER_CADENCE_UNKNOWN', 'At least two distinct price timestamps are required');
  }
  const durationMs = starts[1] - starts[0];
  if (![15 * MINUTE_MS, 60 * MINUTE_MS].includes(durationMs) ||
      starts.some((start, i) => i > 0 && start - starts[i - 1] !== durationMs)) {
    return fail('TIBBER_CADENCE_INVALID', 'Price intervals contain gaps, overlaps or an unsupported cadence');
  }
  const intervals = starts.map(startMs => ({ startMs, endMs: startMs + durationMs, total: byStart.get(startMs) }));
  const horizonEndMs = nowMs + config.lookaheadHours * 60 * MINUTE_MS;
  result.intervalMinutes = durationMs / MINUTE_MS;
  result.currentInterval = intervals.find(i => i.startMs <= nowMs && nowMs < i.endMs) ?? null;
  result.currentPrice = result.currentInterval?.total ?? null;
  result.horizonComplete = starts[0] <= nowMs && intervals.at(-1).endMs >= horizonEndMs;
  const candidates = intervals.filter(i => i.endMs > nowMs && i.startMs < horizonEndMs)
    .sort((a, b) => a.total - b.total || a.startMs - b.startMs);
  // Select whole tariffs, but count only their future coverage inside the horizon.
  let coveredMs = 0;
  for (const interval of candidates) {
    if (coveredMs >= config.cheapWindowMinutes * MINUTE_MS) break;
    result.selectedIntervals.push(interval);
    coveredMs += Math.min(interval.endMs, horizonEndMs) - Math.max(interval.startMs, nowMs);
  }
  result.nextCheapInterval = [...result.selectedIntervals].sort((a, b) => a.startMs - b.startMs)[0] ?? null;
  result.cheapNow = result.currentInterval !== null &&
    result.selectedIntervals.includes(result.currentInterval) &&
    typeof config.maxPriceEurPerKwh === 'number' && Number.isFinite(config.maxPriceEurPerKwh) &&
    result.currentPrice <= config.maxPriceEurPerKwh;
  result.ok = true;
  return result;
}
