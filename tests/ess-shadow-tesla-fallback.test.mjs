import assert from 'node:assert/strict';
import test from 'node:test';
import { buildTeslaFallbackPreview, observeTeslaPlug, observeTeslaSocContinuity, readTeslaSoc } from '../src/ess-shadow/tesla-fallback.mjs';

const HOUR = 3_600_000;
const NOW = Date.parse('2026-11-14T21:30:00Z');
const SLOT = NOW - HOUR / 2;
const prices = [0.4, 0.34, 0.29, 0.35, 0.31, 0.39, 0.36];
const deadline = NOW + 6 * HOUR;
const snapshot = {
  nowMs: NOW, plug: { pluggedAtMs: NOW }, soc: { value: 20, observedAtMs: NOW },
  settings: { evFallbackEnabled: true, evFallbackHours: 6, evFallbackTargetSoc: 50,
    evFallbackUsableCapacityKwh: 60 },
  config: { evMaxPriceEurPerKwh: 0.30, maxPriceAgeSeconds: 600, maxTelemetryAgeSeconds: 30,
    evPhases: 3, evPhaseIndexes: [0, 1, 2], gridConnectionLimitKw: 12, gridReserveKw: 0,
    gridPhaseLimitA: [24,24,24], gridPhaseReserveA: [0,0,0] },
  telemetry: { ok: true, observedAtMs: NOW, evcs: { connected: true, state: 'CONNECTED', maxCurrentA: 16 } },
  tariff: { currentOk: true, ok: false, code: 'PRICE_HORIZON_INCOMPLETE', intervalMinutes: 60,
    fetchedAtMs: NOW, coverageEndMs: SLOT + prices.length * HOUR,
    intervals: prices.map((price, i) => ({ startMs: SLOT + i * HOUR, endMs: SLOT + (i + 1) * HOUR,
      totalEurPerKwh: price })) },
};

test('choose cheapest necessary slots, preferring under-cap prices; nothing controls the EV', () => {
  const plan = buildTeslaFallbackPreview(snapshot);
  assert.equal(plan.state, 'FALLBACK');
  assert.equal(plan.deadline, new Date(deadline).toISOString());
  assert.equal(plan.required_kwh, 20);
  assert.equal(plan.planned_kwh, 20);
  assert.equal(plan.missing_kwh, 0);
  assert.deepEqual(plan.cycles.map(c => [c.price_eur_per_kwh, c.above_wish_price]), [[0.29, false], [0.31, true]]);
  assert.equal(plan.above_cap_kwh, 9.65);
  assert.equal(plan.cycles[0].energy_kwh, 10.35);
  assert.ok(!Object.hasOwn(plan, 'actions'));
  const cheap = buildTeslaFallbackPreview({ ...snapshot, soc: { ...snapshot.soc, value: 40 } });
  assert.equal(cheap.state, 'BELOW_CAP');
  assert.ok(cheap.cycles.every(c => !c.above_wish_price));
});

test('clip the active price slot and keep a fixed deadline when time advances', () => {
  const slot = { ...snapshot.tariff.intervals[0], totalEurPerKwh: -0.12 };
  const plan = buildTeslaFallbackPreview({ ...snapshot, nowMs: NOW + 5000,
    tariff: { ...snapshot.tariff, intervals: [slot, ...snapshot.tariff.intervals.slice(1)] } });
  assert.equal(plan.deadline, new Date(deadline).toISOString());
  assert.equal(plan.cycles[0].start, new Date(NOW + 5000).toISOString());
  assert.equal(plan.cycles[0].end, new Date(SLOT + HOUR).toISOString());
});

test('preview a higher Tesla target after the wallbox reports charging finished', () => {
  const input = { ...snapshot, soc: { value: 60, observedAtMs: NOW, cableConnected: true },
    settings: { ...snapshot.settings, evFallbackTargetSoc: 70, evFallbackUsableCapacityKwh: 75 },
    telemetry: { ...snapshot.telemetry, evcs: { ...snapshot.telemetry.evcs, state: 'CHARGED' } } };
  const charged = buildTeslaFallbackPreview(input);
  assert.equal(charged.state, 'BELOW_CAP');
  assert.equal(charged.required_kwh, 8.333);
  assert.equal(charged.planned_kwh, 8.333);
  assert.equal(charged.cycles.length, 1);
  assert.equal(buildTeslaFallbackPreview({ ...input,
    telemetry: { ...input.telemetry, evcs: { ...input.telemetry.evcs, state: 'BLOCKED_OR_TRANSITIONAL' } },
  }).state, 'VEHICLE_UNAVAILABLE');
});

test('fail visibly without real, current post-plug SoC or complete horizon', () => {
  for (const extra of [{ soc: null }, { soc: { value: 30, observedAtMs: NOW - 1 } },
    { soc: { value: '30', observedAtMs: NOW } }, { soc: { value: 30, observedAtMs: NOW + 1 } }]) {
    const plan = buildTeslaFallbackPreview({ ...snapshot, ...extra });
    assert.equal(plan.state, 'WAITING_FOR_SOC');
    assert.deepEqual(plan.cycles, []);
  }
  const tariff = { ...snapshot.tariff, intervals: snapshot.tariff.intervals.slice(0, -1), coverageEndMs: deadline - HOUR / 2 };
  const incomplete = buildTeslaFallbackPreview({ ...snapshot, tariff });
  assert.equal(incomplete.state, 'PRICE_COVERAGE_INCOMPLETE');
  assert.deepEqual(incomplete.cycles, []);
  assert.equal(buildTeslaFallbackPreview({ ...snapshot, soc: { value: 50, observedAtMs: NOW }, tariff }).state, 'TARGET_REACHED');
});

test('the first Fleet poll can take ten minutes without moving the plug deadline', () => {
  const firstPollMs = NOW + 10 * 60_000;
  const waiting = { ...snapshot, soc: null, nowMs: firstPollMs - 1,
    telemetry: { ...snapshot.telemetry, observedAtMs: firstPollMs - 1 } };
  const pending = buildTeslaFallbackPreview(waiting);
  assert.equal(pending.state, 'WAITING_FOR_SOC');
  assert.equal(pending.awaiting_soc_until, new Date(firstPollMs).toISOString());
  assert.equal(pending.soc_observed_at, null);
  assert.equal(pending.deadline, new Date(deadline).toISOString());
  assert.deepEqual(pending.cycles, []);

  const atPoll = { ...waiting, nowMs: firstPollMs };
  assert.equal(buildTeslaFallbackPreview(atPoll).awaiting_soc_until, null);
  const report = { ...atPoll, tariff: { ...snapshot.tariff, fetchedAtMs: firstPollMs },
    settings: { ...snapshot.settings, evFallbackTargetSoc: 70, evFallbackUsableCapacityKwh: 75 } };
  const plan = buildTeslaFallbackPreview({ ...report, soc: { value: 59, observedAtMs: firstPollMs } });
  assert.equal(plan.soc_observed_at, new Date(firstPollMs).toISOString());
  assert.equal(plan.awaiting_soc_until, null);
  assert.equal(plan.deadline, pending.deadline);
  assert.equal(plan.required_kwh, 9.167);
});

test('publish the paired Tesla measurement independently of the charging plan', () => {
  const observedAtMs = NOW - 1;
  const soc = { value: 59, observedAtMs };
  const expected = { soc: 59, observed_at: new Date(observedAtMs).toISOString() };
  const disabled = buildTeslaFallbackPreview({ ...snapshot, soc, settings: { evFallbackEnabled: false } });
  assert.equal(disabled.state, 'DISABLED');
  assert.deepEqual(disabled.last_soc_report, expected);
  assert.equal(disabled.vehicle_soc, null);
  const noWindow = buildTeslaFallbackPreview({ ...snapshot, soc, plug: null });
  assert.equal(noWindow.state, 'PLUG_TIME_UNKNOWN');
  assert.deepEqual(noWindow.last_soc_report, expected);
  assert.equal(buildTeslaFallbackPreview({ ...snapshot, soc: { ...soc, observedAtMs: NOW + 1 } }).last_soc_report, null);
});

test('unavailable inputs, elapsed window and physical shortfalls have distinct outcomes', () => {
  assert.equal(buildTeslaFallbackPreview({ ...snapshot, plug: null }).state, 'PLUG_TIME_UNKNOWN');
  assert.equal(buildTeslaFallbackPreview({ ...snapshot, plug: { pluggedAtMs: NOW - 6 * HOUR } }).state, 'DEADLINE_PASSED');
  assert.equal(buildTeslaFallbackPreview({ ...snapshot, settings: { ...snapshot.settings, evFallbackUsableCapacityKwh: 0 } }).state, 'CAPACITY_REQUIRED');
  const partial = buildTeslaFallbackPreview({ ...snapshot, settings: { ...snapshot.settings, evFallbackHours: 1 } });
  assert.equal(partial.state, 'PARTIAL');
  assert.equal(partial.missing_kwh, 9.65);
  assert.equal(partial.cycles.at(-1).end, new Date(NOW + HOUR).toISOString());
});

test('plug tracking must see a fresh edge; uncertain continuity never resets the clock', () => {
  const at = (previous, value, offset) => observeTeslaPlug(previous, { value, observedAtMs: NOW + offset }, 30);
  const unknown = at(null, 1, 0);
  assert.equal(unknown.pluggedAtMs, null);
  const plugged = at(at(unknown, 0, 100), 1, 200);
  assert.equal(plugged.pluggedAtMs, NOW + 200);
  assert.equal(plugged.lastDisconnectedAtMs, NOW + 100);
  assert.equal(at(plugged, 2, 250).pluggedAtMs, NOW + 200);
  assert.equal(at(plugged, 0, 150).pluggedAtMs, NOW + 200);
  assert.equal(at(plugged, 2, 30_200).pluggedAtMs, null);
  assert.equal(at(at(plugged, 12, 250), 1, 300).pluggedAtMs, null);
  assert.equal(at(at(plugged, 0, 250), 1, 300).pluggedAtMs, NOW + 300);
});

test('strict Tesla MQTT data input rejects old, future, retained and malformed messages', () => {
  const topic = 'ess_control/cerbo/telemetry/tesla_soc';
  const payload = { schema_version: 1, soc: 35, observed_at: new Date(NOW).toISOString() };
  assert.deepEqual(readTeslaSoc({ topic, payload: JSON.stringify(payload) }, NOW), { value: 35, observedAtMs: NOW });
  for (const input of [{ retain: true }, { topic: topic + '/set' }, { payload: JSON.stringify({ ...payload, soc: '35' }) },
    { payload: JSON.stringify({ ...payload, key: 1 }) },
    { payload: JSON.stringify({ ...payload, observed_at: new Date(NOW + 1000).toISOString() }) },
    { payload: JSON.stringify({ ...payload, observed_at: new Date(NOW - 900000).toISOString() }) }]) {
    assert.equal(readTeslaSoc({ topic, payload: JSON.stringify(payload), ...input }, NOW), null);
  }
});

test('allow limited ordering skew only when the Fleet charge-state report proves a connected cable', () => {
  const payload = { schema_version: 1, soc: 20, cable_connected: true, observed_at: new Date(NOW - 40_000).toISOString() };
  const soc = readTeslaSoc({ topic: 'ess_control/cerbo/telemetry/tesla_soc', payload: JSON.stringify(payload) }, NOW);
  const input = { ...snapshot, plug: { ...snapshot.plug, lastDisconnectedAtMs: NOW - 41_000 } };
  assert.equal(soc.cableConnected, true);
  assert.equal(buildTeslaFallbackPreview({ ...input, soc }).state, 'FALLBACK');
  assert.equal(buildTeslaFallbackPreview({ ...input, soc: { ...soc, observedAtMs: NOW - 41_001 } }).state, 'WAITING_FOR_SOC');
  assert.equal(buildTeslaFallbackPreview({ ...input, soc: { ...soc, cableConnected: false } }).state, 'WAITING_FOR_SOC');
});

test('same parked vehicle can keep forecast past 15m; a charge or lost meter invalidates continuity', () => {
  const parked = { ...snapshot.telemetry, evcs: { ...snapshot.telemetry.evcs, sessionEnergyKwh: 2 } };
  const remembered = observeTeslaSocContinuity(snapshot.soc, parked);
  const later = { ...snapshot, nowMs: NOW + 900_000, tariff: { ...snapshot.tariff, fetchedAtMs: NOW + 890_000 },
    telemetry: { ...parked, observedAtMs: NOW + 900_000 } };
  assert.equal(buildTeslaFallbackPreview({ ...later, soc: remembered }).state, 'FALLBACK');
  const active = { ...parked, evcs: { ...parked.evcs, state: 'CHARGING' } };
  const changedMeter = { ...parked, evcs: { ...parked.evcs, sessionEnergyKwh: 0 } };
  for (const invalid of [active, changedMeter, null]) {
    const lost = observeTeslaSocContinuity(remembered, invalid);
    assert.equal(observeTeslaSocContinuity(lost, parked).continuityLost, true);
    assert.equal(buildTeslaFallbackPreview({ ...later, soc: lost }).state, 'WAITING_FOR_SOC');
    assert.equal(buildTeslaFallbackPreview({ ...snapshot, soc: lost }).state, 'WAITING_FOR_SOC');
  }
});
