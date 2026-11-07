import test from 'node:test';
import assert from 'node:assert/strict';
import { nextMobilityWindow } from '../src/ess-shadow/time-grid.mjs';
import { buildTibberGraphqlBody, normalizeTariff } from '../src/ess-shadow/tariff.mjs';

const HOUR = 3_600_000;
const NOW = Date.parse('2026-11-02T00:30:00Z');
const input = { nowMs: NOW, deadlineMs: Date.parse('2026-11-02T03:00:00Z'),
  fetchedAtMs: NOW - 1000, maxPriceAgeSeconds: 600 };
function prices(start, count, minutes = 60) {
  return Array.from({ length: count }, (_, index) => ({
    startsAt: new Date(Date.parse(start) + index * minutes * 60_000).toISOString(), total: 0.2,
  }));
}
function payload(today, tomorrow = []) {
  return { data: { viewer: { homes: [{ currentSubscription: { priceInfo: { today, tomorrow } } }] } } };
}
const normalPrices = prices('2026-11-02T00:00:00Z', 4);
const hourly25HourPayload = payload(prices('2026-10-25T00:00:00+02:00', 25));
const hourlyInput = { ...input, nowMs: Date.parse('2026-10-25T02:30:00+02:00'),
  fetchedAtMs: Date.parse('2026-10-25T02:30:00+02:00'),
  deadlineMs: Date.parse('2026-10-26T00:00:00+01:00') };
const quarterHour92SlotPayload = payload(prices('2026-03-29T00:00:00+01:00', 92, 15));
const quarterInput = { ...input, nowMs: Date.parse('2026-03-29T01:05:00+01:00'),
  fetchedAtMs: Date.parse('2026-03-29T01:05:00+01:00'),
  deadlineMs: Date.parse('2026-03-30T00:00:00+02:00') };

// Catch UTC-calendar arithmetic, including a <= boundary and weekend errors.
test('Friday evening maps to Monday 07:00 after the autumn DST change', () => {
  const result = nextMobilityWindow(Date.parse('2026-10-30T18:00:00+01:00'));
  assert.equal(result.windowId, '2026-11-02@07:00[Europe/Berlin]');
  assert.equal(result.windowStartMs, Date.parse('2026-10-30T06:00:00Z'));
  assert.equal(result.deadlineMs, Date.parse('2026-11-02T06:00:00Z'));
});

test('exactly at a weekday deadline starts the next mobility window', () => {
  const result = nextMobilityWindow(Date.parse('2026-11-02T06:00:00Z'));
  assert.equal(result.windowId, '2026-11-03@07:00[Europe/Berlin]');
  assert.equal(result.windowStartMs, Date.parse('2026-11-02T06:00:00Z'));
  assert.equal(result.deadlineMs, Date.parse('2026-11-03T06:00:00Z'));
});

test('before 07:00 uses today with the immediately previous weekday as start', () => {
  const result = nextMobilityWindow(Date.parse('2026-11-02T05:59:59.999Z'), 'Europe/Berlin');
  assert.deepEqual(result, { windowId: '2026-11-02@07:00[Europe/Berlin]',
    windowStartMs: Date.parse('2026-10-30T06:00:00Z'), deadlineMs: Date.parse('2026-11-02T06:00:00Z') });
});

test('Friday before departure remains Friday while Saturday and Sunday select Monday', () => {
  for (const [now, deadline, start] of [
    ['2026-10-30T05:59:00Z', '2026-10-30T06:00:00Z', '2026-10-29T06:00:00Z'],
    ['2026-10-31T12:00:00Z', '2026-11-02T06:00:00Z', '2026-10-30T06:00:00Z'],
    ['2026-11-01T05:00:00Z', '2026-11-02T06:00:00Z', '2026-10-30T06:00:00Z'],
  ]) {
    const result = nextMobilityWindow(Date.parse(now));
    assert.equal(result.deadlineMs, Date.parse(deadline), now);
    assert.equal(result.windowStartMs, Date.parse(start), now);
  }
});

test('spring and autumn weekends derive 07:00 from the Berlin offset on each date', () => {
  for (const [now, id, start, deadline] of [
    ['2026-03-27T18:00:00+01:00', '2026-03-30@07:00[Europe/Berlin]',
      '2026-03-27T06:00:00Z', '2026-03-30T05:00:00Z'],
    ['2026-03-29T01:30:00Z', '2026-03-30@07:00[Europe/Berlin]',
      '2026-03-27T06:00:00Z', '2026-03-30T05:00:00Z'],
    ['2026-10-23T18:00:00+02:00', '2026-10-26@07:00[Europe/Berlin]',
      '2026-10-23T05:00:00Z', '2026-10-26T06:00:00Z'],
  ]) {
    assert.deepEqual(nextMobilityWindow(Date.parse(now)), { windowId: id,
      windowStartMs: Date.parse(start), deadlineMs: Date.parse(deadline) });
  }
});

test('invalid mobility instants and timezones are rejected', () => {
  for (const now of [NaN, Infinity, '2026-11-02', null]) {
    assert.throws(() => nextMobilityWindow(now), RangeError);
  }
  assert.throws(() => nextMobilityWindow(NOW, 'invalid/timezone'), RangeError);
});

test('mobility windows reject overrides of the fixed Europe/Berlin timezone', () => {
  for (const timezone of ['UTC', 'America/New_York', 'Europe/Paris', null]) {
    assert.throws(() => nextMobilityWindow(NOW, timezone), RangeError, String(timezone));
  }
  const expected = { windowId: '2026-11-02@07:00[Europe/Berlin]',
    windowStartMs: Date.parse('2026-10-30T06:00:00Z'),
    deadlineMs: Date.parse('2026-11-02T06:00:00Z') };
  assert.deepEqual(nextMobilityWindow(NOW), expected);
  assert.deepEqual(nextMobilityWindow(NOW, 'Europe/Berlin'), expected);
});

// Catch query schema drift and accidental inclusion of identifiers or credentials.
test('Tibber query requests only the two price lists without credentials or home selection', () => {
  assert.deepEqual(buildTibberGraphqlBody(), { query:
    '{ viewer { homes { currentSubscription { priceInfo { today { total startsAt } tomorrow { total startsAt } } } } } }' });
});

test('hourly and quarter-hour prices preserve absolute DST intervals', () => {
  assert.equal(normalizeTariff(hourly25HourPayload, hourlyInput).intervalMinutes, 60);
  assert.equal(normalizeTariff(quarterHour92SlotPayload, quarterInput).intervalMinutes, 15);
  const autumn = normalizeTariff(hourly25HourPayload, hourlyInput);
  assert.equal(autumn.ok, true);
  assert.equal(autumn.intervals.length, 25);
  assert.equal(autumn.coverageEndMs, Date.parse('2026-10-25T23:00:00Z'));
  assert.deepEqual(autumn.intervals.slice(2, 4), [
    { startMs: Date.parse('2026-10-25T00:00:00Z'), endMs: Date.parse('2026-10-25T01:00:00Z'), totalEurPerKwh: 0.2 },
    { startMs: Date.parse('2026-10-25T01:00:00Z'), endMs: Date.parse('2026-10-25T02:00:00Z'), totalEurPerKwh: 0.2 },
  ]);
  const spring = normalizeTariff(quarterHour92SlotPayload, quarterInput);
  assert.equal(spring.ok, true);
  assert.equal(spring.intervals.length, 92);
  assert.equal(spring.coverageEndMs, Date.parse('2026-03-29T22:00:00Z'));
  assert.ok(spring.intervals.every(slot => slot.endMs - slot.startMs === 900_000));
});

test('23-hour hourly and 25-hour quarter-hour local days are valid too', () => {
  assert.equal(normalizeTariff(payload(prices('2026-03-29T00:00:00+01:00', 23)), quarterInput).ok, true);
  const result = normalizeTariff(payload(prices('2026-10-25T00:00:00+02:00', 100, 15)), hourlyInput);
  assert.equal(result.ok, true);
  assert.equal(result.intervals.length, 100);
});

test('a gap or horizon ending before departure is invalid', () => {
  const gappedPayload = payload([normalPrices[0], normalPrices[1],
    { startsAt: '2026-11-02T03:00:00Z', total: 0.2 }]);
  const shortPayload = payload(normalPrices.slice(0, 2));
  assert.equal(normalizeTariff(gappedPayload, input).code, 'PRICE_GAP');
  assert.equal(normalizeTariff(shortPayload, input).code, 'PRICE_HORIZON_INCOMPLETE');
});

// Catch discarding validated current readings solely because Monday is not covered.
test('Saturday current readings survive a validated horizon shorter than Monday departure', () => {
  const nowMs = Date.parse('2026-11-07T13:04:38.259Z');
  const result = normalizeTariff(payload(prices('2026-11-06T23:00:00Z', 24),
    prices('2026-11-07T23:00:00Z', 24)), {
    nowMs, fetchedAtMs: nowMs - 1000, maxPriceAgeSeconds: 600,
    deadlineMs: Date.parse('2026-11-09T06:00:00Z'),
  });
  assert.equal(result.ok, false);
  assert.equal(result.currentOk, true);
  assert.equal(result.code, 'PRICE_HORIZON_INCOMPLETE');
  assert.equal(result.currentPrice, 0.2);
  assert.equal(result.ageMs, 1000);
  assert.equal(result.fetchedAtMs, nowMs - 1000);
  assert.equal(result.coverageEndMs, Date.parse('2026-11-08T23:00:00Z'));
  assert.equal(result.intervals.length, 48);
});

test('invalid tariffs suppress current readings while valid zero and negative prices remain visible', () => {
  const cases = [
    [null, {}, 'PRICE_MISSING'],
    [{ ...payload(normalPrices), errors: [{ message: 'secret' }] }, {}, 'PRICE_GRAPHQL_ERROR'],
    [{ data: { viewer: { homes: [] } } }, {}, 'PRICE_HOME_COUNT'],
    [payload([{ ...normalPrices[0], total: NaN }, normalPrices[1]]), {}, 'PRICE_VALUE_INVALID'],
    [payload([normalPrices[0], normalPrices[1], normalPrices[3]]), {}, 'PRICE_GAP'],
    [payload([normalPrices[0], { startsAt: '2026-11-02T00:15:00Z', total: 0.2 },
      { startsAt: '2026-11-02T01:15:00Z', total: 0.2 }]), {}, 'PRICE_CADENCE_MIXED'],
    [payload(normalPrices), { fetchedAtMs: NOW + 1 }, 'PRICE_TIME_INVALID'],
    [payload(normalPrices), { fetchedAtMs: NOW - 600_001 }, 'PRICE_STALE'],
  ];
  for (const [data, changed, code] of cases) {
    const result = normalizeTariff(data, { ...input, ...changed });
    assert.equal(result.code, code);
    assert.equal(result.currentOk, false, code);
    assert.equal(result.currentPrice, null, code);
    assert.deepEqual(result.intervals, [], code);
  }
  for (const total of [0, -0.05]) {
    const result = normalizeTariff(payload(normalPrices.map(slot => ({ ...slot, total }))), input);
    assert.equal(result.currentOk, true);
    assert.equal(result.currentPrice, total);
  }
});

test('normalized snapshot preserves negative prices and infers the final end exactly at departure', () => {
  const entries = normalPrices.slice(0, 3).map((slot, index) => ({ ...slot, total: index === 0 ? -0.05 : 0.2 }));
  assert.deepEqual(normalizeTariff(payload(entries.slice(0, 2), entries.slice(2)), input), {
    ok: true, currentOk: true, code: 'OK', intervalMinutes: 60,
    intervals: [
      { startMs: Date.parse('2026-11-02T00:00:00Z'), endMs: Date.parse('2026-11-02T01:00:00Z'), totalEurPerKwh: -0.05 },
      { startMs: Date.parse('2026-11-02T01:00:00Z'), endMs: Date.parse('2026-11-02T02:00:00Z'), totalEurPerKwh: 0.2 },
      { startMs: Date.parse('2026-11-02T02:00:00Z'), endMs: Date.parse('2026-11-02T03:00:00Z'), totalEurPerKwh: 0.2 },
    ], currentPrice: -0.05, fetchedAtMs: NOW - 1000, ageMs: 1000,
    coverageEndMs: Date.parse('2026-11-02T03:00:00Z'),
  });
});

test('identical absolute duplicates are accepted once and inputs remain unchanged', () => {
  const data = payload([...normalPrices].reverse(), [
    { startsAt: '2026-11-02T01:00:00+01:00', total: 0.2 },
  ]);
  const before = structuredClone(data);
  const result = normalizeTariff(data, input);
  assert.equal(result.ok, true);
  assert.equal(result.intervals.length, 4);
  assert.equal(result.intervals[0].startMs, Date.parse('2026-11-02T00:00:00Z'));
  assert.deepEqual(data, before);
});

test('conflicting duplicate prices invalidate the tariff', () => {
  assert.equal(normalizeTariff(payload(normalPrices, [{ ...normalPrices[0], total: 0.3 }]), input).code,
    'PRICE_DUPLICATE_CONFLICT');
});

test('overlapping starts and mixed quarter-hour/hourly cadence are invalid', () => {
  const overlap = payload([...normalPrices, { startsAt: '2026-11-02T01:30:00Z', total: 0.2 }]);
  assert.equal(normalizeTariff(overlap, input).code, 'PRICE_OVERLAP');
  const mixed = payload([
    { startsAt: '2026-11-02T00:00:00Z', total: 0.2 },
    { startsAt: '2026-11-02T00:15:00Z', total: 0.2 },
    { startsAt: '2026-11-02T01:15:00Z', total: 0.2 },
  ]);
  assert.equal(normalizeTariff(mixed, input).code, 'PRICE_CADENCE_MIXED');
  assert.equal(normalizeTariff(payload(prices('2026-11-02T00:00:00Z', 4, 30)), input).code,
    'PRICE_CADENCE_INVALID');
  assert.equal(normalizeTariff(payload([normalPrices[0]]), input).code, 'PRICE_CADENCE_INVALID');
});

test('only one home without GraphQL errors may provide prices', () => {
  const data = payload(normalPrices);
  data.data.viewer.homes.push(structuredClone(data.data.viewer.homes[0]));
  assert.equal(normalizeTariff(data, input).code, 'PRICE_HOME_COUNT');
  assert.equal(normalizeTariff(payload(normalPrices), input).ok, true);
  assert.equal(normalizeTariff({ ...payload(normalPrices), errors: [{ message: 'secret' }] }, input).code,
    'PRICE_GRAPHQL_ERROR');
  assert.equal(normalizeTariff({ ...payload(normalPrices), errors: [] }, input).ok, true);
});

test('fetch age respects the configured boundary and rejects future fetches', () => {
  const data = payload(normalPrices);
  assert.equal(normalizeTariff(data, { ...input, fetchedAtMs: NOW - 600_000 }).ok, true);
  assert.equal(normalizeTariff(data, { ...input, fetchedAtMs: NOW - 600_001 }).code, 'PRICE_STALE');
  assert.equal(normalizeTariff(data, { ...input, maxPriceAgeSeconds: 0.5 }).code, 'PRICE_STALE');
  assert.equal(normalizeTariff(data, { ...input, fetchedAtMs: NOW + 1 }).code, 'PRICE_TIME_INVALID');
});

test('price boundaries are half-open and now must be covered', () => {
  const data = payload(normalPrices.map((slot, index) => ({ ...slot, total: 0.1 * index })));
  assert.equal(normalizeTariff(data, { ...input, nowMs: NOW + HOUR / 2,
    fetchedAtMs: NOW + HOUR / 2 }).currentPrice, 0.1);
  for (const nowMs of [Date.parse('2026-11-01T23:59:59.999Z'), Date.parse('2026-11-02T04:00:00Z')]) {
    assert.equal(normalizeTariff(data, { ...input, nowMs, fetchedAtMs: nowMs, deadlineMs: nowMs + HOUR }).code,
      'PRICE_NOW_NOT_COVERED');
  }
});

test('malformed or ambiguous timestamps and non-finite prices fail closed', () => {
  for (const startsAt of ['invalid', '2026-11-02T00:00:00', '2026-02-30T00:00:00Z', null, NOW]) {
    assert.equal(normalizeTariff(payload([{ startsAt, total: 0.2 }, normalPrices[1]]), input).code,
      'PRICE_TIMESTAMP_INVALID', String(startsAt));
  }
  for (const total of [NaN, Infinity, -Infinity, '0.2', null]) {
    assert.equal(normalizeTariff(payload([{ ...normalPrices[0], total }, normalPrices[1]]), input).code,
      'PRICE_VALUE_INVALID', String(total));
  }
});

test('missing price structure or invalid input metadata never yield a usable tariff', () => {
  for (const data of [null, {}, { data: {} }, { data: { viewer: { homes: [] } } }]) {
    assert.equal(normalizeTariff(data, input).ok, false);
  }
  for (const today of [null, {}, []]) assert.equal(normalizeTariff(payload(today), input).code, 'PRICE_MISSING');
  for (const changed of [{ nowMs: NaN }, { deadlineMs: Infinity }, { fetchedAtMs: null },
    { maxPriceAgeSeconds: 0 }, { maxPriceAgeSeconds: '600' }, { deadlineMs: NOW - 1 }]) {
    assert.equal(normalizeTariff(payload(normalPrices), { ...input, ...changed }).code, 'PRICE_TIME_INVALID');
  }
});

test('queries and snapshots never reflect home identifiers or credentials', () => {
  const secret = 'private-identifier-or-credential';
  const data = payload(normalPrices);
  data.data.viewer.homes[0].id = secret;
  data.authorization = secret;
  data.errors = [{ message: secret }];
  const rejected = normalizeTariff(data, input);
  assert.equal(rejected.ok, false);
  assert.equal(JSON.stringify(rejected).includes(secret), false);
  delete data.errors;
  const accepted = normalizeTariff(data, input);
  assert.equal(accepted.ok, true);
  assert.equal(JSON.stringify(accepted).includes(secret), false);
  assert.equal(JSON.stringify(buildTibberGraphqlBody()).includes(secret), false);
});
