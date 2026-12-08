import test from 'node:test';
import assert from 'node:assert/strict';
import { buildVrmGridRequest, normalizeVrmGridForecast } from '../src/ess-shadow/vrm-grid-forecast.mjs';

const CURRENT_START = Date.UTC(2026, 10, 15, 18);
const NEXT_START = Date.UTC(2026, 10, 15, 18, 15);
const REQUEST_END = Date.UTC(2026, 10, 16, 18);
const NOW = Date.UTC(2026, 10, 15, 18, 4);
const OPTIONS = { nowMs: NOW, fetchedAtMs: NOW, requestEndMs: REQUEST_END };

const body = grid => ({ success: true, records: { vrm_to_grid_fc: grid }, totals: {} });

test('requests the complete current quarter and the rest of a bounded day from VRM only', () => {
  const request = buildVrmGridRequest({ siteId: '12345', token: 'example-token', nowMs: NOW });
  const url = new URL(request.url);
  assert.equal(url.origin, 'https://vrmapi.victronenergy.com');
  assert.equal(url.pathname, '/v2/installations/12345/stats');
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    type: 'dynamic_ess', interval: '15mins', start: '1794765600', end: '1794852000',
  });
  assert.equal(request.method, 'GET');
  assert.equal(request.headers['X-Authorization'], 'Token example-token');
  assert.equal(request.headers.Accept, 'application/json');
  assert.equal(request.followRedirects, false);
  assert.equal(request.rejectUnauthorized, true);
  assert.equal(request.requestTimeout, 10_000);
  assert.equal(request.requestEndMs, REQUEST_END);
  assert.equal('payload' in request, false);
});

test('rejects invalid site IDs, unsafe headers and invalid clocks', () => {
  const valid = { siteId: 12345, token: 'example-token', nowMs: NOW };
  for (const override of [
    { siteId: '../12345' }, { siteId: '12345?x=1' }, { siteId: '0' }, { siteId: '9007199254740993' },
    { token: '' }, { token: 'test\nheader: injected' }, { token: 'Token already-prefixed' },
    { nowMs: 'known' }, { nowMs: Number.MAX_SAFE_INTEGER },
  ]) assert.equal(buildVrmGridRequest({ ...valid, ...override }), null);
});

test('converts signed site grid energy to average import power, retaining observed zero and gaps', () => {
  const laterStart = Date.UTC(2026, 10, 15, 18, 45);
  assert.deepEqual(normalizeVrmGridForecast(body([
    [NEXT_START, 1000], [CURRENT_START, -500, -600, -450], [laterStart, 0], [CURRENT_START, -500],
  ]), OPTIONS), {
    fetchedAtMs: NOW, expiresAtMs: Date.UTC(2026, 10, 15, 18, 14),
    slots: [
      { startMs: CURRENT_START, endMs: NEXT_START, importKw: 2 },
      { startMs: NEXT_START, endMs: Date.UTC(2026, 10, 15, 18, 30), importKw: 0 },
      { startMs: laterStart, endMs: Date.UTC(2026, 10, 15, 19), importKw: 0 },
    ],
  });
});

test('discards elapsed, unsupported, implausible and out-of-range samples', () => {
  assert.deepEqual(normalizeVrmGridForecast(body([
    [CURRENT_START - 900_000, -100], [CURRENT_START + 1, -100], [CURRENT_START / 1000, -100],
    [CURRENT_START, '-500'], [NEXT_START, -250], [NEXT_START + 900_000, -1e7],
    [NEXT_START + 1_800_000, Infinity], [REQUEST_END, -100], ['bad'], null,
  ]), OPTIONS)?.slots, [{ startMs: NEXT_START, endMs: Date.UTC(2026, 10, 15, 18, 30), importKw: 1 }]);
});

test('rejects conflicting data even when both export readings would render as zero import', () => {
  assert.equal(normalizeVrmGridForecast(body([[NEXT_START, 500], [NEXT_START, 1000]]), OPTIONS), null);
});

test('never substitutes other energy series, stale responses or a failed response for the grid forecast', () => {
  const good = body([[NEXT_START, -250]]);
  assert.equal(normalizeVrmGridForecast({ success: true, records: { vrm_to_battery_fc: [[NEXT_START, 250]] } }, OPTIONS), null);
  assert.equal(normalizeVrmGridForecast({ ...good, success: false }, OPTIONS), null);
  assert.equal(normalizeVrmGridForecast(body(false), OPTIONS), null);
  assert.equal(normalizeVrmGridForecast(good, { ...OPTIONS, fetchedAtMs: NOW - 600_000 }), null);
  assert.equal(normalizeVrmGridForecast(good, { ...OPTIONS, fetchedAtMs: NOW + 1 }), null);
});
