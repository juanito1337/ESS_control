import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTibberRequest, evaluateTibberPrices } from '../src/cerbo-test/price.mjs';

const nowMs = Date.parse('2026-10-31T00:00:00Z');
const config = { tibberToken: 'local-test-token', tibberHomeId: '', maxPriceEurPerKwh: 0.3,
  cheapWindowMinutes: 60, lookaheadHours: 4 };
const points = (prices, minutes = 60, start = nowMs) => prices.map((total, i) => ({
  total, startsAt: new Date(start + i * minutes * 60_000).toISOString(),
}));
const home = (today, tomorrow = [], id = 'home-1') => ({ id, appNickname: 'Test home',
  currentSubscription: { priceInfo: { today, tomorrow } } });
const payload = (today, tomorrow = []) => ({ data: { viewer: { homes: [home(today, tomorrow)] } } });
const hourlyPayload = payload(points([0.3, 0.1, 0.2, 0.4]));
const quarterHourPayload = payload(points([0.3, 0.1, 0.2, 0.4, 0.3, 0.1, 0.2, 0.4,
  0.3, 0.1, 0.2, 0.4, 0.3, 0.1, 0.2, 0.4], 15));
const evaluate = (input = hourlyPayload, overrides = {}, time = nowMs) =>
  evaluateTibberPrices(input, { ...config, ...overrides }, time, nowMs);
const assertRejected = result => {
  assert.equal(result.ok, false);
  assert.equal(result.cheapNow, false);
  assert.equal(result.horizonComplete, false);
  assert.deepEqual(result.selectedIntervals, []);
  assert.ok(result.errors.length > 0);
  for (const error of result.errors) {
    assert.equal(typeof error.code, 'string');
    assert.equal(typeof error.message, 'string');
  }
};

test('builds a Tibber request with credentials only in the authorization header', () => {
  const result = buildTibberRequest(config);
  assert.equal(result.method, 'POST');
  assert.equal(result.url, 'https://api.tibber.com/v1-beta/gql');
  assert.equal(result.headers.Authorization, 'Bearer local-test-token');
  assert.equal(result.headers['Content-Type'], 'application/json');
  assert.equal(typeof result.body.query, 'string');
  for (const field of ['id', 'appNickname', 'today', 'tomorrow', 'total', 'startsAt']) {
    assert.match(result.body.query, new RegExp(`\\b${field}\\b`));
  }
  assert.equal(JSON.stringify(result.body).includes(config.tibberToken), false);
});

test('selects sixty cheapest minutes from hourly prices', () => {
  const result = evaluate();
  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, []);
  assert.equal(result.homeId, 'home-1');
  assert.equal(result.intervalMinutes, 60);
  assert.equal(result.horizonComplete, true);
  assert.deepEqual(result.selectedIntervals, [{ startMs: nowMs + 3_600_000,
    endMs: nowMs + 7_200_000, total: 0.1 }]);
  assert.deepEqual(result.nextCheapInterval, result.selectedIntervals[0]);
  assert.deepEqual(result.currentInterval, { startMs: nowMs, endMs: nowMs + 3_600_000, total: 0.3 });
  assert.equal(result.currentPrice, 0.3);
  assert.equal(result.fetchedAtMs, nowMs);
  assert.equal(result.cheapNow, false);
});

test('selects four quarter-hour intervals for sixty minutes', () => {
  const result = evaluate(quarterHourPayload);
  assert.equal(result.ok, true);
  assert.equal(result.intervalMinutes, 15);
  assert.equal(result.selectedIntervals.length, 4);
  assert.deepEqual(result.selectedIntervals.map(i => i.startMs),
    [nowMs + 900_000, nowMs + 4_500_000, nowMs + 8_100_000, nowMs + 11_700_000]);
});

test('requires an explicit home id when Tibber returns multiple homes', () => {
  const input = { data: { viewer: { homes: [home(points([0.1, 0.2])), home(points([0.4, 0.3]), [], 'home-2')] } } };
  assertRejected(evaluate(input));
  const result = evaluate(input, { tibberHomeId: 'home-2', lookaheadHours: 2 });
  assert.equal(result.ok, true);
  assert.equal(result.homeId, 'home-2');
  assert.equal(result.currentPrice, 0.4);
});

test('rejects an absent or unmatched configured home', () => {
  for (const input of [null, {}, { data: { viewer: { homes: [] } } },
    { data: { viewer: { homes: [home(points([0.1, 0.2]), [], '')] } } }]) assertRejected(evaluate(input));
  assertRejected(evaluate(hourlyPayload, { tibberHomeId: 'missing-home' }));
});

for (const [label, start, count] of [
  ['23-hour spring day', '2026-03-29T00:00:00+01:00', 23],
  ['25-hour autumn day', '2026-10-25T00:00:00+02:00', 25],
]) test(`handles a ${label} using absolute instants`, () => {
  const startMs = Date.parse(start);
  const rows = points(Array.from({ length: count }, (_, i) => i / 100), 60, startMs);
  // The repeated autumn local hour has distinct explicit offsets.
  if (count === 25) {
    rows[2].startsAt = '2026-10-25T02:00:00+02:00';
    rows[3].startsAt = '2026-10-25T02:00:00+01:00';
  }
  const result = evaluateTibberPrices(payload(rows), { ...config, lookaheadHours: count,
    cheapWindowMinutes: count * 60 }, startMs, startMs);
  assert.equal(result.ok, true);
  assert.equal(result.horizonComplete, true);
  assert.equal(result.intervalMinutes, 60);
  assert.equal(result.selectedIntervals.length, count);
  assert.equal(result.selectedIntervals.at(-1).endMs, startMs + count * 3_600_000);
});

test('keeps missing tomorrow usable for dry-run while exposing an incomplete horizon', () => {
  const input = payload(points([0.1, 0.2]));
  delete input.data.viewer.homes[0].currentSubscription.priceInfo.tomorrow;
  const result = evaluate(input);
  assert.equal(result.ok, true);
  assert.equal(result.horizonComplete, false);
  assert.equal(result.cheapNow, true);
  assert.equal(result.selectedIntervals.length, 1);
});

test('merges today and tomorrow to cover the configured horizon', () => {
  const rows = points([0.4, 0.3, 0.2, 0.1]);
  const result = evaluate(payload(rows.slice(0, 2), rows.slice(2)));
  assert.equal(result.ok, true);
  assert.equal(result.horizonComplete, true);
  assert.equal(result.selectedIntervals[0].startMs, nowMs + 10_800_000);
});

test('deduplicates equal intervals and sorts without mutating the payload or config', () => {
  const rows = points([0.3, 0.1, 0.2, 0.4]);
  const input = payload([rows[3], rows[1], rows[0]], [rows[2], { ...rows[1] }]);
  const before = structuredClone(input);
  const cfg = Object.freeze({ ...config });
  const result = evaluateTibberPrices(input, cfg, nowMs, nowMs);
  assert.equal(result.ok, true);
  assert.equal(result.horizonComplete, true);
  assert.equal(result.selectedIntervals.length, 1);
  assert.deepEqual(input, before);
});

test('rejects conflicting duplicate prices', () => {
  const rows = points([0.1, 0.2, 0.3, 0.4]);
  assertRejected(evaluate(payload(rows, [{ ...rows[0], total: 0.2 }])));
});

test('rejects a gap in the price cadence', () => {
  const rows = points([0.1, 0.2, 0.3, 0.4]);
  assertRejected(evaluate(payload([rows[0], rows[1], rows[3]])));
});

test('rejects an overlapping or unsupported interval cadence', () => {
  const rows = points([0.1, 0.2, 0.3]);
  assertRejected(evaluate(payload([...rows, { total: 0.2, startsAt: new Date(nowMs + 300_000).toISOString() }])));
  assertRejected(evaluate(payload(points([0.1, 0.2, 0.3], 30))));
});

test('rejects strings and non-finite or missing prices without coercion', () => {
  for (const total of ['0.1', 'NaN', NaN, Infinity, -Infinity, null, undefined]) {
    const rows = points([0.1, 0.2]);
    rows[0].total = total;
    assertRejected(evaluate(payload(rows)));
  }
});

test('rejects invalid timestamps, missing price arrays and an uninferrable single interval', () => {
  for (const startsAt of ['invalid', '2026-10-31T00:00:00', null, 1793404800000]) {
    assertRejected(evaluate(payload([{ total: 0.1, startsAt }, ...points([0.2], 60, nowMs + 3_600_000)])));
  }
  assertRejected(evaluate(payload(points([0.1]))));
  assertRejected(evaluate(payload([])));
  assertRejected(evaluate(payload(null)));
});

test('rejects GraphQL errors even when data accompanies an HTTP-200-shaped response', () => {
  assertRejected(evaluate({ ...hourlyPayload, errors: [{ message: 'Forbidden' }] }));
});

test('returns only sanitized structured error data', () => {
  const secret = config.tibberToken;
  for (const input of [
    { errors: [{ message: `Authorization: Bearer ${secret}`, extensions: { secret } }] },
    payload([{ total: secret, startsAt: secret }]),
  ]) {
    const result = evaluate(input);
    assertRejected(result);
    assert.equal(JSON.stringify(result.errors).includes(secret), false);
    assert.equal(JSON.stringify(result.errors).includes('Authorization'), false);
  }
});

test('accepts a selected current price exactly at the maximum and blocks prices above it', () => {
  const input = payload(points([0.3, 0.4, 0.5, 0.6]));
  assert.equal(evaluate(input).cheapNow, true);
  assert.equal(evaluate(input, { maxPriceEurPerKwh: 0.299 }).cheapNow, false);
  assert.equal(evaluate(input, { maxPriceEurPerKwh: null }).cheapNow, false);
  assert.equal(evaluate(input, { maxPriceEurPerKwh: NaN }).cheapNow, false);
});

test('allows negative prices and uses start time to break equal-price ties', () => {
  const result = evaluate(payload(points([-0.1, -0.1, 0.1, 0.2])));
  assert.equal(result.selectedIntervals[0].startMs, nowMs);
  assert.equal(result.cheapNow, true);
});

test('uses half-open boundaries and excludes past and out-of-horizon intervals', () => {
  const result = evaluate(payload(points([-0.5, 0.2, 0.1, -0.6])),
    { lookaheadHours: 2 }, nowMs + 3_600_000);
  assert.equal(result.currentInterval.startMs, nowMs + 3_600_000);
  assert.equal(result.currentPrice, 0.2);
  assert.equal(result.selectedIntervals[0].startMs, nowMs + 7_200_000);
  assert.equal(result.horizonComplete, true);
});

test('reports no current interval and incomplete horizon outside coverage', () => {
  const result = evaluate(hourlyPayload, {}, nowMs - 3_600_000);
  assert.equal(result.ok, true);
  assert.equal(result.horizonComplete, false);
  assert.equal(result.currentInterval, null);
  assert.equal(result.currentPrice, null);
  assert.equal(result.cheapNow, false);
});

test('returns no next cheap interval when coverage has ended', () => {
  const result = evaluate(hourlyPayload, {}, nowMs + 14_400_000);
  assert.equal(result.ok, true);
  assert.equal(result.horizonComplete, false);
  assert.deepEqual(result.selectedIntervals, []);
  assert.equal(result.nextCheapInterval, null);
  assert.equal(result.currentInterval, null);
});

test('selects enough whole intervals for a nonmultiple cheap duration', () => {
  const result = evaluate(quarterHourPayload, { cheapWindowMinutes: 20 });
  assert.equal(result.selectedIntervals.length, 2);
  assert.equal(result.selectedIntervals[0].total, 0.1);
});

test('rejects calendar dates silently rolled forward by Date.parse', () => {
  assertRejected(evaluate(payload([
    { total: 0.1, startsAt: '2026-02-30T00:00:00Z' },
    { total: 0.2, startsAt: '2026-02-30T01:00:00Z' },
  ])));
});

test('rejects invalid evaluation and fetch clocks with structured errors', () => {
  for (const invalid of [NaN, Infinity, '2026-10-31']) {
    assertRejected(evaluateTibberPrices(hourlyPayload, config, invalid, nowMs));
    assertRejected(evaluateTibberPrices(hourlyPayload, config, nowMs, invalid));
  }
});


test('partially elapsed current hourly interval contributes only its future minute', () => {
  const result = evaluate(payload(points([0.1, 0.2, 0.2, 0.4, 0.5])), {}, nowMs + 59 * 60_000);
  assert.equal(result.horizonComplete, true);
  assert.deepEqual(result.selectedIntervals, [
    { startMs: nowMs, endMs: nowMs + 3_600_000, total: 0.1 },
    { startMs: nowMs + 3_600_000, endMs: nowMs + 7_200_000, total: 0.2 },
  ]);
  assert.equal(result.cheapNow, true);
});

test('last partly overlapping interval contributes only minutes inside the lookahead horizon', () => {
  const result = evaluate(payload(points([0.3, 0.2, 0.1, 0.4, -1])),
    { lookaheadHours: 2 }, nowMs + 10 * 60_000);
  assert.equal(result.horizonComplete, true);
  assert.deepEqual(result.selectedIntervals, [
    { startMs: nowMs + 7_200_000, endMs: nowMs + 10_800_000, total: 0.1 },
    { startMs: nowMs + 3_600_000, endMs: nowMs + 7_200_000, total: 0.2 },
  ]);
});
