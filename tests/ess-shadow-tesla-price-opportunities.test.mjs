import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeTariff } from '../src/ess-shadow/tariff.mjs';
import { buildTeslaPriceOpportunities, rememberTeslaTariff } from '../src/ess-shadow/tesla-price-opportunities.mjs';

const NOW = Date.parse('2026-11-29T12:00:00Z');
const QUARTER = 900_000;

function schedule(totals, intervalMinutes = 15, startMs = NOW, nowMs = startMs) {
  const cadence = intervalMinutes * 60_000;
  const body = { data: { viewer: { homes: [{ currentSubscription: { priceInfo: {
    today: totals.map((total, index) => ({
      total, startsAt: new Date(startMs + index * cadence).toISOString(),
    })),
    tomorrow: [],
  } } }] } } };
  return normalizeTariff(body, {
    nowMs, fetchedAtMs: nowMs, deadlineMs: startMs + totals.length * cadence,
    maxPriceAgeSeconds: 600,
  });
}

function project(tariff, overrides = {}) {
  return buildTeslaPriceOpportunities({
    nowMs: NOW, tariff, maxPriceEurPerKwh: 0.3, maxPriceAgeSeconds: 600, ...overrides,
  });
}

test('merges neighboring signed prices inclusively at the confirmed cap', () => {
  const tariff = schedule([0.3, -0.08, 0.300001, -0.123456789, 0, 0.38]);
  const before = structuredClone(tariff);
  assert.deepEqual(project(tariff), {
    schema_version: 1,
    state: 'READY',
    observed_at: '2026-11-29T12:00:00.000Z',
    fetched_at: '2026-11-29T12:00:00.000Z',
    valid_until: '2026-11-29T12:10:00.000Z',
    coverage_end: '2026-11-29T13:30:00.000Z',
    price_limit_eur_per_kwh: 0.3,
    windows: [{
      id: 'ts-1795953600000', start: '2026-11-29T12:00:00.000Z', end: '2026-11-29T12:30:00.000Z',
      min_price_eur_per_kwh: -0.08, max_price_eur_per_kwh: 0.3,
    }, {
      id: 'ts-1795956300000', start: '2026-11-29T12:45:00.000Z', end: '2026-11-29T13:15:00.000Z',
      min_price_eur_per_kwh: -0.123456789, max_price_eur_per_kwh: 0,
    }],
  });
  assert.deepEqual(tariff, before);
});

test('retains an ongoing merged start and discards windows at their end', () => {
  const prices = schedule([0.1, -0.2, 0.5, 0.3, 0.6]);
  const updatedTariff = (nowMs, currentPrice) => ({ ...prices, currentPrice, fetchedAtMs: nowMs });
  const at = (nowMs, currentPrice) => project(updatedTariff(nowMs, currentPrice), { nowMs }).windows;
  assert.deepEqual(at(NOW + QUARTER + 10_000, -0.2)[0], {
    id: 'ts-1795953600000', start: '2026-11-29T12:00:00.000Z', end: '2026-11-29T12:30:00.000Z',
    min_price_eur_per_kwh: -0.2, max_price_eur_per_kwh: 0.1,
  });
  assert.deepEqual(at(NOW + 2 * QUARTER, 0.5).map(window => window.id), ['ts-1795956300000']);
});

test('rechecks retained prices against the current cap after a tariff rollover', () => {
  const start = Date.parse('2026-11-29T21:00:00Z');
  const midnight = Date.parse('2026-11-29T23:00:00Z');
  const before = midnight - 15_000;
  const after = midnight + 15_000;
  const priorTariff = schedule([-0.32, 0.24, 0.12, 0.28], 60, start, before);
  const previousHistory = rememberTeslaTariff({ nowMs: before, tariff: priorTariff, maxPriceAgeSeconds: 600 });
  const currentTariff = schedule([0.12, 0.55], 60, midnight, after);
  const atCap = maxPriceEurPerKwh => project(currentTariff, {
    nowMs: after, maxPriceEurPerKwh, previousHistory,
  }).windows;
  assert.deepEqual(atCap(0.25), [{
    id: 'ts-1795986000000', start: '2026-11-29T21:00:00.000Z', end: '2026-11-30T00:00:00.000Z',
    min_price_eur_per_kwh: -0.32, max_price_eur_per_kwh: 0.24,
  }]);
  assert.deepEqual(atCap(0.15), [{
    id: 'ts-1795993200000', start: '2026-11-29T23:00:00.000Z', end: '2026-11-30T00:00:00.000Z',
    min_price_eur_per_kwh: 0.12, max_price_eur_per_kwh: 0.12,
  }]);
  assert.deepEqual(atCap(0.1), []);
  assert.equal(project(currentTariff, { nowMs: after + 600_000, previousHistory }).state, 'UNAVAILABLE');
});

test('discards prior continuity when the old and new tariff horizons do not overlap', () => {
  const midnight = Date.parse('2026-11-29T23:00:00Z');
  const hour = 3_600_000;
  const before = midnight - hour - 15_000;
  const after = midnight + 15_000;
  const currentTariff = schedule([0.12, 0.55], 60, midnight, after);
  for (const [label, rows] of [['adjacent', [0.15, -0.18, 0.12]], ['gap', [0.15, -0.18]]]) {
    const priorTariff = schedule(rows, 60, midnight - 3 * hour, before);
    const previousHistory = rememberTeslaTariff({ nowMs: before, tariff: priorTariff, maxPriceAgeSeconds: 600 });
    assert.ok(previousHistory?.intervals.length, label);
    const nextHistory = rememberTeslaTariff({
      nowMs: after, tariff: currentTariff, maxPriceAgeSeconds: 600, previousHistory,
    });
    assert.deepEqual(nextHistory.prefix, [], label);
    assert.deepEqual(project(currentTariff, { nowMs: after, previousHistory }).windows, [{
      id: 'ts-1795993200000', start: '2026-11-29T23:00:00.000Z', end: '2026-11-30T00:00:00.000Z',
      min_price_eur_per_kwh: 0.12, max_price_eur_per_kwh: 0.12,
    }], label);
  }
});

test('bounds retained past and fresh tariff rows through repeated midnight renewals', () => {
  const midnight = Date.parse('2026-11-29T23:00:00Z');
  const day = 24 * 3_600_000;
  let previousHistory = null;
  for (let i = 0; i < 7; i++) {
    const nowMs = midnight + i * day;
    const tariff = schedule(Array(192).fill(0.12), 15, nowMs);
    const result = project(tariff, { nowMs, previousHistory });
    previousHistory = rememberTeslaTariff({ nowMs, tariff, maxPriceAgeSeconds: 600, previousHistory });
    assert.equal(result.coverage_end, new Date(nowMs + 2 * day).toISOString());
    assert.equal(result.windows.length, 1);
    assert.ok(Date.parse(result.windows[0].start) >= nowMs - 50 * 3_600_000);
    assert.ok(previousHistory.prefix.length <= 200);
    assert.ok(previousHistory.intervals.length <= 200);
  }
  assert.equal(previousHistory.prefix.length, 200);
});

test('accepts an incomplete horizon and retains its original expiry on status ticks', () => {
  const tariff = { ...schedule([0.12, -0.03, 0.8]), ok: false, code: 'PRICE_HORIZON_INCOMPLETE' };
  const tick = project(tariff, { nowMs: NOW + 10_000, maxPriceAgeSeconds: 40 });
  assert.equal(tick.state, 'READY');
  assert.equal(tick.observed_at, '2026-11-29T12:00:10.000Z');
  assert.equal(tick.fetched_at, '2026-11-29T12:00:00.000Z');
  assert.equal(tick.valid_until, '2026-11-29T12:00:40.000Z');
  assert.equal(tick.coverage_end, '2026-11-29T12:45:00.000Z');
  assert.equal(tick.windows[0].end, '2026-11-29T12:30:00.000Z');
  assert.equal(project(tariff, { nowMs: NOW + 40_000, maxPriceAgeSeconds: 40 }).state, 'UNAVAILABLE');
});

test('expires by coverage even when the source age would allow longer', () => {
  const tariff = schedule([0.1, 0.3]);
  const nowMs = NOW + (2 * QUARTER) - 1000;
  const refreshed = { ...tariff, fetchedAtMs: nowMs, currentPrice: 0.3 };
  const result = project(refreshed, { nowMs });
  assert.equal(result.coverage_end, '2026-11-29T12:30:00.000Z');
  assert.equal(result.valid_until, result.coverage_end);
  assert.equal(project(refreshed, { nowMs: nowMs + 1000 }).state, 'UNAVAILABLE');
});

test('recomputes genuine windows when the signed price limit changes', () => {
  const tariff = schedule([0.3, -1, -1.03, 0.41]);
  assert.deepEqual(project(tariff, { maxPriceEurPerKwh: -1 }).windows, [{
    id: 'ts-1795954500000', start: '2026-11-29T12:15:00.000Z', end: '2026-11-29T12:45:00.000Z',
    min_price_eur_per_kwh: -1.03, max_price_eur_per_kwh: -1,
  }]);
  assert.deepEqual(project(tariff, { maxPriceEurPerKwh: 2 }).windows, [{
    id: 'ts-1795953600000', start: '2026-11-29T12:00:00.000Z', end: '2026-11-29T13:00:00.000Z',
    min_price_eur_per_kwh: -1.03, max_price_eur_per_kwh: 0.41,
  }]);
});

test('fresh prices wholly over the cap have an empty no-cheap-window state', () => {
  assert.deepEqual(project(schedule([0.31, 0.4])), {
    schema_version: 1,
    state: 'NO_CHEAP_WINDOW',
    observed_at: '2026-11-29T12:00:00.000Z',
    fetched_at: '2026-11-29T12:00:00.000Z',
    valid_until: '2026-11-29T12:10:00.000Z',
    coverage_end: '2026-11-29T12:30:00.000Z',
    price_limit_eur_per_kwh: 0.3,
    windows: [],
  });
});

test('merges hourly prices across the Berlin repeated hour using UTC instants', () => {
  const nowMs = Date.parse('2026-10-25T00:00:00Z');
  const result = project(schedule([0.15, -0.06, 0.8], 60, nowMs), { nowMs });
  assert.deepEqual(result.windows, [{
    id: 'ts-1792886400000', start: '2026-10-25T00:00:00.000Z', end: '2026-10-25T02:00:00.000Z',
    min_price_eur_per_kwh: -0.06, max_price_eur_per_kwh: 0.15,
  }]);
});

test('accepts 50 hours and 200 quarter-hour rows, rejects longer horizons', () => {
  const atBound = project(schedule(Array(200).fill(0.25)));
  assert.equal(atBound.state, 'READY');
  assert.equal(atBound.coverage_end, '2026-12-01T14:00:00.000Z');
  assert.equal(project(schedule(Array(201).fill(0.25))).state, 'UNAVAILABLE');
  assert.equal(project(schedule(Array(51).fill(0.25), 60)).state, 'UNAVAILABLE');
});

test('rejects malformed, gapped, stale or future tariffs without exposing partial windows', () => {
  const tariff = schedule([0.2, -0.1, 0.38]);
  const [, second, third] = tariff.intervals;
  const withSlots = intervals => ({ ...tariff, intervals });
  for (const [label, badTariff] of [
    ['no object', null],
    ['current coverage unavailable', { ...tariff, currentOk: false }],
    ['bad reason', { ...tariff, code: 'PRICE_GAP' }],
    ['fetch ahead of observed time', { ...tariff, fetchedAtMs: NOW + 1 }],
    ['fetch too old', { ...tariff, fetchedAtMs: NOW - 600_001 }],
    ['bad cadence', { ...tariff, intervalMinutes: 30 }],
    ['empty schedule', withSlots([])],
    ['missing current slot', withSlots([second, third])],
    ['coverage past last published slot', { ...tariff, coverageEndMs: tariff.coverageEndMs + QUARTER }],
    ['gap', withSlots([tariff.intervals[0], third])],
    ['overlap', withSlots([{ ...tariff.intervals[0], startMs: NOW + 1000, endMs: NOW + QUARTER + 1000 }, second, third])],
    ['missing slot', withSlots([tariff.intervals[0], , third])],
    ['slot price not finite', withSlots([tariff.intervals[0], { ...second, totalEurPerKwh: Infinity }, third])],
    ['slot price not numeric', withSlots([tariff.intervals[0], { ...second, totalEurPerKwh: '0' }, third])],
    ['bad end time', withSlots([tariff.intervals[0], { ...second, endMs: Infinity }, third])],
    ['fractional timestamps', withSlots([tariff.intervals[0], { ...second, endMs: second.endMs + 0.2 }, third])],
  ]) {
    assert.deepEqual(project(badTariff), {
      schema_version: 1, state: 'UNAVAILABLE', observed_at: '2026-11-29T12:00:00.000Z',
      fetched_at: null, valid_until: null, coverage_end: null, price_limit_eur_per_kwh: 0.3, windows: [],
    }, label);
  }
});

test('rejects missing and invalid limits and clocks without using hidden defaults', () => {
  const tariff = schedule([0.1, 0.2]);
  for (const price of [null, undefined, -1.01, 2.01, -Infinity, NaN, '0.3']) {
    const result = project(tariff, { maxPriceEurPerKwh: price });
    assert.equal(result.state, 'UNAVAILABLE');
    assert.equal(result.price_limit_eur_per_kwh, null);
    assert.deepEqual(result.windows, []);
  }
  for (const age of [null, undefined, 0, -1, Infinity, '600']) {
    assert.equal(project(tariff, { maxPriceAgeSeconds: age }).state, 'UNAVAILABLE');
  }
  const badClock = project(tariff, { nowMs: Infinity });
  assert.equal(badClock.state, 'UNAVAILABLE');
  assert.equal(badClock.observed_at, null);
});
