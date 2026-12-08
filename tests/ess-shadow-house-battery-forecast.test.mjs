import assert from 'node:assert/strict';
import test from 'node:test';
import { buildHouseBatteryForecast } from '../src/ess-shadow/house-battery-forecast.mjs';

const NOW = Date.parse('2026-11-12T23:30:00.000Z');
const HOUR = 3_600_000;

const defaults = () => ({
  nowMs: NOW,
  houseBattery: {
    config: { targetMinSoc: 80, maxPriceEurPerKwh: 0.3 },
    soc: { value: 20, observedAtMs: NOW - 2_000 },
    maxTelemetryAgeSeconds: 30,
  },
  model: { capacityKwh: 10, maxChargeKw: 3, oneWayEfficiency: 0.8 },
  currentPrice: 0.29,
  priceHorizon: {
    start: '2026-11-13T00:00:00.000Z', interval_minutes: 60,
    prices: [0.2, 0.39, 0.1, 0.15, 0.39, 0.13],
    valid_until: '2026-11-12T23:40:00.000Z',
  },
});

const windowAt = (start, end) => ({ start: new Date(start).toISOString(), end: new Date(end).toISOString() });

test('allocates the cheapest tariff slots, then projects SoC in chronological order', () => {
  const forecast = buildHouseBatteryForecast(defaults());
  assert.equal(forecast.state, 'READY');
  assert.equal(forecast.observed_at, '2026-11-12T23:30:00.000Z');
  assert.equal(forecast.valid_until, '2026-11-12T23:30:28.000Z');
  assert.equal(forecast.start_soc, 20);
  assert.equal(forecast.target_soc, 80);
  assert.equal(forecast.max_price_eur_per_kwh, 0.3);
  assert.equal(forecast.capacity_kwh, 10);
  assert.equal(forecast.max_charge_kw, 3);
  assert.equal(forecast.required_kwh, 7.5);
  assert.equal(forecast.planned_kwh, 7.5);
  assert.equal(forecast.missing_kwh, 0);
  assert.equal(forecast.cost_eur, 0.915);
  assert.equal(forecast.target_at, '2026-11-13T06:00:00.000Z');
  assert.deepEqual(forecast.cycles, [
    { ...windowAt(NOW + 2.5 * HOUR, NOW + 3.5 * HOUR), soc_from: 20, soc_to: 44, energy_kwh: 3, price_eur_per_kwh: 0.1 },
    { ...windowAt(NOW + 3.5 * HOUR, NOW + 4 * HOUR), soc_from: 44, soc_to: 56, energy_kwh: 1.5, price_eur_per_kwh: 0.15 },
    { ...windowAt(NOW + 5.5 * HOUR, NOW + 6.5 * HOUR), soc_from: 56, soc_to: 80, energy_kwh: 3, price_eur_per_kwh: 0.13 },
  ]);
  assert.deepEqual(forecast.cheap_windows, [windowAt(NOW, NOW + 1.5 * HOUR),
    windowAt(NOW + 2.5 * HOUR, NOW + 4.5 * HOUR), windowAt(NOW + 5.5 * HOUR, NOW + 6.5 * HOUR)]);
  assert.deepEqual(JSON.parse(JSON.stringify(forecast)), forecast);
});

test('clips the active slot to now, includes the exact price cap and breaks ties chronologically', () => {
  const input = defaults();
  input.currentPrice = 0.3;
  input.priceHorizon.prices = [0.3, 0.3];
  input.houseBattery.soc.value = 74;
  const forecast = buildHouseBatteryForecast(input);
  assert.equal(forecast.state, 'READY');
  assert.equal(forecast.required_kwh, 0.75);
  assert.equal(forecast.target_at, '2026-11-12T23:45:00.000Z');
  assert.deepEqual(forecast.cycles, [{ ...windowAt(NOW, NOW + HOUR / 4),
    soc_from: 74, soc_to: 80, energy_kwh: 0.75, price_eur_per_kwh: 0.3 }]);
  assert.deepEqual(forecast.cheap_windows, [windowAt(NOW, NOW + 2.5 * HOUR)]);
});

test('reports missing AC energy when cheap time is too short and handles a negative tariff', () => {
  const input = defaults();
  input.currentPrice = -0.1;
  input.priceHorizon.prices = [];
  const forecast = buildHouseBatteryForecast(input);
  assert.equal(forecast.state, 'PARTIAL');
  assert.equal(forecast.required_kwh, 7.5);
  assert.equal(forecast.planned_kwh, 1.5);
  assert.equal(forecast.missing_kwh, 6);
  assert.equal(forecast.cycles[0].soc_to, 32);
  assert.equal(forecast.cost_eur, -0.15);
  assert.equal(forecast.target_at, null);
});

test('preserves tariff windows when the model or the SoC is unavailable', () => {
  const input = defaults();
  input.model = { ...input.model, oneWayEfficiency: 0.74 };
  let forecast = buildHouseBatteryForecast(input);
  assert.equal(forecast.state, 'MODEL_REQUIRED');
  assert.equal(forecast.cheap_windows.length, 3);
  assert.equal(forecast.required_kwh, null);
  assert.deepEqual(forecast.cycles, []);

  input.model.oneWayEfficiency = 0.75;
  input.houseBattery.soc.observedAtMs = NOW - 30_000;
  forecast = buildHouseBatteryForecast(input);
  assert.equal(forecast.state, 'INPUT_UNAVAILABLE');
  assert.equal(forecast.cheap_windows.length, 3);
  assert.equal(forecast.valid_until, input.priceHorizon.valid_until);
  assert.equal(forecast.start_soc, null);
  assert.deepEqual(forecast.cycles, []);

  input.houseBattery.soc.observedAtMs = NOW + 1;
  assert.equal(buildHouseBatteryForecast(input).start_soc, null);
});

test('shows all qualifying windows when target is met and no forecast when none qualify', () => {
  const input = defaults();
  input.houseBattery.soc.value = 83;
  input.model = undefined;
  let forecast = buildHouseBatteryForecast(input);
  assert.equal(forecast.state, 'TARGET_REACHED');
  assert.equal(forecast.required_kwh, 0);
  assert.equal(forecast.planned_kwh, 0);
  assert.equal(forecast.missing_kwh, 0);
  assert.equal(forecast.cost_eur, 0);
  assert.equal(forecast.cheap_windows.length, 3);
  assert.deepEqual(forecast.cycles, []);

  input.houseBattery.soc.value = 20;
  input.houseBattery.config.maxPriceEurPerKwh = 0.05;
  input.model = defaults().model;
  forecast = buildHouseBatteryForecast(input);
  assert.equal(forecast.state, 'NO_CHEAP_WINDOW');
  assert.equal(forecast.required_kwh, 7.5);
  assert.equal(forecast.planned_kwh, 0);
  assert.equal(forecast.missing_kwh, 7.5);
  assert.deepEqual(forecast.cheap_windows, []);
});

test('uses only validated tariff horizon and expires at the earliest freshness boundary', () => {
  const input = defaults();
  input.priceHorizon.valid_until = '2026-11-12T23:30:20.000Z';
  assert.equal(buildHouseBatteryForecast(input).valid_until, input.priceHorizon.valid_until);

  input.nowMs = Date.parse(input.priceHorizon.start) - 1_000;
  input.houseBattery.soc.observedAtMs = input.nowMs;
  input.priceHorizon.valid_until = '2026-11-13T00:01:00.000Z';
  assert.equal(buildHouseBatteryForecast(input).valid_until, input.priceHorizon.start);

  for (const horizon of [
    { ...input.priceHorizon, valid_until: new Date(input.nowMs).toISOString() },
    { ...input.priceHorizon, start: '2026-11-13T00:00:00' },
    { ...input.priceHorizon, prices: Array(50).fill(0.2) },
    { ...input.priceHorizon, prices: [NaN] },
    { ...input.priceHorizon, prices: Array(2) },
    { ...input.priceHorizon, interval_minutes: 40 },
  ]) {
    const forecast = buildHouseBatteryForecast({ ...input, priceHorizon: horizon });
    assert.equal(forecast.state, 'INPUT_UNAVAILABLE');
    assert.equal(forecast.valid_until, null);
    assert.deepEqual(forecast.cheap_windows, []);
  }
});

test('round-trips both repeated Berlin fall-back hours as distinct absolute instants', () => {
  const input = defaults();
  input.nowMs = Date.parse('2026-10-25T02:30:00+02:00');
  input.houseBattery.soc.observedAtMs = input.nowMs;
  input.priceHorizon = { start: '2026-10-25T02:00:00+01:00', interval_minutes: 60,
    prices: [0.29, 0.29], valid_until: '2026-10-25T02:50:00+02:00' };
  const forecast = buildHouseBatteryForecast(input);
  assert.equal(forecast.state, 'READY');
  assert.deepEqual(forecast.cycles.map(({ start, end }) => ({ start, end })), [
    { start: '2026-10-25T00:30:00.000Z', end: '2026-10-25T01:00:00.000Z' },
    { start: '2026-10-25T01:00:00.000Z', end: '2026-10-25T02:00:00.000Z' },
    { start: '2026-10-25T02:00:00.000Z', end: '2026-10-25T03:00:00.000Z' },
  ]);
  assert.equal(forecast.target_at, '2026-10-25T03:00:00.000Z');
});

test('projects an exact partial quarter-hour at unit efficiency', () => {
  const input = defaults();
  input.nowMs = Date.parse('2026-11-12T23:57:00Z');
  input.houseBattery.soc = { value: 77.5, observedAtMs: input.nowMs };
  input.currentPrice = 0.5;
  input.model.oneWayEfficiency = 1;
  input.priceHorizon = { ...input.priceHorizon, interval_minutes: 15, prices: [0.29, 0.31],
    valid_until: '2026-11-13T00:07:00.000Z' };
  const forecast = buildHouseBatteryForecast(input);
  assert.equal(forecast.state, 'READY');
  assert.equal(forecast.required_kwh, 0.25);
  assert.equal(forecast.target_at, '2026-11-13T00:05:00.000Z');
  assert.deepEqual(forecast.cheap_windows, [windowAt(input.nowMs + 180_000, input.nowMs + 1_080_000)]);
});
