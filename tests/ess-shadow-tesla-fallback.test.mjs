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

const iso = value => new Date(value).toISOString();
const dessSlot = (start, end, trend) => ({
  start: iso(NOW + start * HOUR), end: iso(NOW + end * HOUR), target_soc: 60, trend,
});
const dessPlan = (...slots) => ({
  state: 'ACTIVE', observed_at: iso(NOW), target_soc: 60, slots, coverage_end: slots.at(-1)?.end ?? null,
});
const gridSlot = (start, end, importKw) => ({
  start: iso(NOW + start * HOUR), end: iso(NOW + end * HOUR), import_kw: importKw,
});
const gridImport = (...slots) => ({ observed_at: iso(NOW), valid_until: iso(NOW + 10_000), slots });

test('equal prices prefer a known non-increasing target, then an unknown one, then a rising target', () => {
  const prices = [0.4, 0.29, 0.29, 0.29, 0.35, 0.39, 0.36];
  const tariff = { ...snapshot.tariff, intervals: snapshot.tariff.intervals
    .map((slot, i) => ({ ...slot, totalEurPerKwh: prices[i] })) };
  const dynamicEss = dessPlan(dessSlot(0.5, 1.5, 'CHARGE'), dessSlot(1.5, 2.5, 'UNKNOWN'),
    dessSlot(2.5, 3.5, 'DISCHARGE'));
  const preview = buildTeslaFallbackPreview({ ...snapshot, tariff, dynamicEss,
    soc: { ...snapshot.soc, value: 40 } });
  assert.deepEqual(preview.cycles.map(c => c.start), [iso(NOW + 2.5 * HOUR)]);
  assert.equal(preview.dess_coordination, 'AVOIDED');
  assert.equal(preview.dess_overlap_kwh, 0);
  const larger = buildTeslaFallbackPreview({ ...snapshot, tariff, dynamicEss,
    soc: { ...snapshot.soc, value: 25 } });
  assert.deepEqual(larger.cycles.map(c => c.start), [iso(NOW + 1.5 * HOUR), iso(NOW + 2.5 * HOUR)]);
  assert.equal(larger.dess_coordination, 'UNAVAILABLE');
  assert.equal(larger.dess_overlap_kwh, null);
});

test('an increasing target never shifts Tesla to a higher tariff', () => {
  const dynamicEss = dessPlan(dessSlot(0, 1.5, 'HOLD'), dessSlot(1.5, 2.5, 'CHARGE'),
    dessSlot(2.5, 6, 'HOLD'));
  const plain = buildTeslaFallbackPreview(snapshot);
  const coordinated = buildTeslaFallbackPreview({ ...snapshot, dynamicEss });
  assert.deepEqual(coordinated.cycles, plain.cycles);
  assert.equal(coordinated.deadline, plain.deadline);
  assert.equal(coordinated.cost_eur, plain.cost_eur);
  assert.equal(coordinated.dess_coordination, 'OVERLAP');
  assert.equal(coordinated.dess_overlap_kwh, plain.cycles[0].energy_kwh);
});

test('overlap uses only actual selected time and counts adjacent rising intervals once', () => {
  const slots = [dessSlot(1.5, 1.8, 'HOLD'), dessSlot(1.8, 2, 'CHARGE'),
    dessSlot(2, 2.5, 'CHARGE')];
  const snapshotWithDynamic = { ...snapshot, dynamicEss: dessPlan(...slots), soc: { ...snapshot.soc, value: 41 } };
  const preview = buildTeslaFallbackPreview(snapshotWithDynamic);
  assert.equal(preview.cycles.length, 1);
  assert.equal(preview.planned_kwh, 6);
  assert.equal(preview.dess_coordination, 'OVERLAP');
  assert.equal(preview.dess_overlap_kwh, 2.895);
  const beforeRise = buildTeslaFallbackPreview({ ...snapshotWithDynamic, soc: { ...snapshot.soc, value: 47 } });
  assert.equal(beforeRise.dess_coordination, 'NONE');
  assert.equal(beforeRise.dess_overlap_kwh, 0);
  const invalid = buildTeslaFallbackPreview({ ...snapshotWithDynamic,
    dynamicEss: dessPlan(slots[0], slots[1], dessSlot(1.875, 2.5, 'CHARGE')) });
  assert.equal(invalid.dess_coordination, 'UNAVAILABLE');
  assert.equal(invalid.dess_overlap_kwh, null);
  assert.deepEqual(invalid.cycles, preview.cycles);
});

test('clean adjacent boundaries, unknown coverage, OFF, and legacy output remain distinct', () => {
  const short = { ...snapshot, soc: { ...snapshot.soc, value: 40 } };
  const legacy = buildTeslaFallbackPreview(short);
  assert.equal(Object.hasOwn(legacy, 'dess_coordination'), false);
  assert.equal(Object.hasOwn(legacy, 'dess_overlap_kwh'), false);
  const off = buildTeslaFallbackPreview({ ...short, dynamicEss: { state: 'OFF', slots: [] } });
  assert.equal(off.dess_coordination, 'NONE');
  assert.equal(off.dess_overlap_kwh, 0);
  assert.deepEqual(off.cycles, legacy.cycles);
  const future = buildTeslaFallbackPreview({ ...short, dynamicEss: { state: 'UNAVAILABLE', slots: [] } });
  assert.equal(future.dess_coordination, 'UNAVAILABLE');
  assert.equal(future.dess_overlap_kwh, null);
  const partial = buildTeslaFallbackPreview({ ...short,
    dynamicEss: dessPlan(dessSlot(1.5, 2, 'HOLD'), dessSlot(2.25, 2.5, 'DISCHARGE')) });
  assert.equal(partial.dess_coordination, 'UNAVAILABLE');
  assert.equal(partial.dess_overlap_kwh, null);
  const boundary = buildTeslaFallbackPreview({ ...short, dynamicEss: dessPlan(
    dessSlot(0.5, 1.5, 'CHARGE'), dessSlot(1.5, 2.5, 'HOLD')) });
  assert.equal(boundary.dess_coordination, 'NONE');
  assert.equal(boundary.dess_overlap_kwh, 0);
  const allHold = buildTeslaFallbackPreview({ ...short, dynamicEss: dessPlan(dessSlot(0, 6, 'HOLD')) });
  assert.equal(allHold.dess_coordination, 'NONE');
  assert.equal(allHold.dess_overlap_kwh, 0);
});

test('a covered VRM forecast reduces a whole tariff window to its worst subwindow headroom', () => {
  const preview = buildTeslaFallbackPreview({ ...snapshot, soc: { ...snapshot.soc, value: 40 },
    dynamicEss: { ...dessPlan(dessSlot(1.5, 2.5, 'CHARGE'), dessSlot(2.5, 6, 'HOLD')),
      grid_import: gridImport(gridSlot(1.5, 2, 7.5), gridSlot(2, 2.5, 3)) } });
  assert.equal(preview.deadline, iso(deadline));
  assert.equal(preview.valid_until, iso(NOW + 10_000));
  assert.equal(preview.vrm_budget_limited, true);
  assert.deepEqual(preview.cycles.map(c => [c.price_eur_per_kwh, c.power_kw, c.energy_kwh]),
    [[0.29, 4.14, 4.14], [0.31, 10.35, 2.526667]]);
  assert.equal(preview.dess_coordination, 'OVERLAP');
  assert.equal(preview.dess_overlap_kwh, 4.14);
  assert.equal(preview.planned_kwh, preview.required_kwh);
  assert.equal(preview.missing_kwh, 0);
});

test('forecast can rule out a cheap window but never adds the static reserve or credits export', () => {
  const short = { ...snapshot, soc: { ...snapshot.soc, value: 40 },
    config: { ...snapshot.config, gridReserveKw: 3 } };
  const dynamicEss = dessPlan(dessSlot(0, 6, 'HOLD'));
  const build = forecast => buildTeslaFallbackPreview({ ...short, dynamicEss: {
    ...dynamicEss, grid_import: gridImport(gridSlot(1.5, 2.5, forecast)),
  } });
  const shifted = build(9.1);
  assert.equal(shifted.vrm_budget_limited, true);
  assert.deepEqual(shifted.cycles.map(c => c.price_eur_per_kwh), [0.31]);
  for (const forecast of [3, 2, -20]) {
    const unchanged = build(forecast);
    assert.equal(unchanged.vrm_budget_limited, false);
    assert.equal(unchanged.cycles[0].price_eur_per_kwh, 0.29);
    assert.equal(unchanged.cycles[0].power_kw, 8.97);
  }
});

test('stale, gapped, inactive and conflicting VRM forecasts leave the static EV budget intact', () => {
  const short = { ...snapshot, soc: { ...snapshot.soc, value: 40 } };
  const dynamicEss = dessPlan(dessSlot(0, 6, 'HOLD'));
  const covered = gridImport(gridSlot(1.5, 2.5, 9.1));
  for (const preview of [
    { ...dynamicEss, grid_import: { ...covered, valid_until: iso(NOW) } },
    { ...dynamicEss, grid_import: { ...covered, observed_at: iso(NOW - 600_001) } },
    { ...dynamicEss, grid_import: gridImport(gridSlot(1.5, 1.9, 9.1), gridSlot(2, 2.5, 9.1)) },
    { ...dynamicEss, grid_import: gridImport(gridSlot(1.5, 2.1, 9.1), gridSlot(2, 2.5, 9.1)) },
    { ...dynamicEss, state: 'OFF', grid_import: covered },
  ]) {
    const result = buildTeslaFallbackPreview({ ...short, dynamicEss: preview });
    assert.equal(result.vrm_budget_limited, false);
    assert.equal(result.cycles.length, 1);
    assert.equal(result.cycles[0].price_eur_per_kwh, 0.29);
    assert.equal(result.cycles[0].power_kw, 10.35);
  }
});

test('forecast budgets apply to clipped intervals without relaxing a phase limit', () => {
  const tariff = { ...snapshot.tariff, intervals: snapshot.tariff.intervals
    .map((slot, i) => i === 0 ? { ...slot, totalEurPerKwh: 0.1 } : slot) };
  const dynamicEss = { ...dessPlan(dessSlot(0, 6, 'HOLD')),
    grid_import: gridImport(gridSlot(0, 0.5, 7.5)) };
  const input = { ...snapshot, tariff, dynamicEss, soc: { ...snapshot.soc, value: 40 },
    config: { ...snapshot.config, gridPhaseLimitA: [8, 20, 20], gridPhaseReserveA: [1, 0, 0] } };
  const preview = buildTeslaFallbackPreview(input);
  assert.equal(preview.vrm_budget_limited, true);
  assert.deepEqual(preview.cycles.map(c => [c.price_eur_per_kwh, c.power_kw]), [[0.1, 4.14], [0.29, 4.83]]);
  const constrained = buildTeslaFallbackPreview({ ...input,
    dynamicEss: { ...dynamicEss, grid_import: gridImport(gridSlot(0, 6, 9.1)) },
  });
  assert.equal(constrained.vrm_budget_limited, true);
  assert.equal(constrained.missing_kwh, constrained.required_kwh);
  assert.deepEqual(constrained.cycles, []);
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

const manualReplan = (extra = {}) => ({ phase: 'READY', reason: null, startedAtMs: NOW,
  expiresAtMs: NOW + 130_000, failedAtMs: null,
  soc: { value: 20, observedAtMs: NOW + 1000, cableConnected: true }, ...extra });
const manualSnapshot = () => ({ ...snapshot, nowMs: NOW + 1000, plug: { pluggedAtMs: null },
  telemetry: { ...snapshot.telemetry, observedAtMs: NOW + 1000 },
  replan: manualReplan() });

test('manual preview uses the explicit window and confirmed Tesla report without inventing a plug edge', () => {
  const input = manualSnapshot();
  const before = structuredClone(input);
  const preview = buildTeslaFallbackPreview(input);
  assert.equal(preview.state, 'FALLBACK');
  assert.equal(preview.plugged_at, null);
  assert.equal(preview.window_started_at, iso(NOW));
  assert.equal(preview.window_source, 'MANUAL');
  assert.equal(preview.deadline, iso(NOW + 6 * HOUR));
  assert.equal(preview.vehicle_soc, 20);
  assert.equal(preview.soc_observed_at, iso(NOW + 1000));
  assert.equal(preview.required_kwh, 20);
  assert.deepEqual(input, before);
  const physicallyPlugged = buildTeslaFallbackPreview({ ...input, plug: { pluggedAtMs: NOW - HOUR } });
  assert.equal(physicallyPlugged.plugged_at, iso(NOW - HOUR));
  assert.equal(physicallyPlugged.deadline, iso(NOW + 6 * HOUR));
  assert.equal(Object.hasOwn(buildTeslaFallbackPreview(snapshot), 'window_source'), false);
});

test('pending and failed refreshes suppress the former physical preview with explicit timing', () => {
  const pending = buildTeslaFallbackPreview({ ...snapshot, replan: manualReplan({ phase: 'PENDING', soc: null }) });
  assert.equal(pending.state, 'REFRESHING_SOC');
  assert.equal(pending.refresh_requested_at, iso(NOW));
  assert.equal(pending.refresh_expires_at, iso(NOW + 130_000));
  assert.equal(pending.refresh_reason, null);
  assert.deepEqual(pending.cycles, []);
  const failed = buildTeslaFallbackPreview({ ...snapshot, replan: manualReplan({
    phase: 'FAILED', reason: 'WAKE_UNAVAILABLE', failedAtMs: NOW }) });
  assert.equal(failed.state, 'REFRESH_FAILED');
  assert.equal(failed.refresh_reason, 'WAKE_UNAVAILABLE');
  assert.equal(failed.refresh_failed_at, iso(NOW));
  assert.deepEqual(failed.cycles, []);
  const limited = buildTeslaFallbackPreview({ ...snapshot,
    replan: manualReplan({ phase: 'FAILED', reason: 'FLEET_RATE_LIMITED' }) });
  assert.equal(limited.refresh_reason, 'FLEET_RATE_LIMITED');
});

test('manual planning never substitutes a cached or newer passive report for its correlated sample', () => {
  const input = manualSnapshot();
  const newerPassive = { value: 99, observedAtMs: NOW + 1001 };
  const preview = buildTeslaFallbackPreview({ ...input, nowMs: NOW + 1001, soc: newerPassive });
  assert.equal(preview.vehicle_soc, 20);
  assert.equal(preview.required_kwh, 20);
  assert.deepEqual(preview.last_soc_report, { soc: 20, observed_at: iso(NOW + 1000) });
  const confirmedLast = buildTeslaFallbackPreview(input);
  assert.deepEqual(confirmedLast.last_soc_report, { soc: 20, observed_at: iso(NOW + 1000) });
  const sameTime = buildTeslaFallbackPreview({ ...input, soc: { value: 99, observedAtMs: NOW + 1000 } });
  assert.deepEqual(sameTime.last_soc_report, { soc: 20, observed_at: iso(NOW + 1000) });
  const pending = buildTeslaFallbackPreview({ ...input, nowMs: NOW + 1001, soc: newerPassive,
    replan: manualReplan({ phase: 'PENDING', soc: null }) });
  assert.deepEqual(pending.last_soc_report, { soc: 99, observed_at: iso(NOW + 1001) });
  for (const soc of [null, { value: 20, observedAtMs: NOW, cableConnected: true },
    { value: 20, observedAtMs: NOW + 1000, cableConnected: false },
    { value: 20, observedAtMs: NOW + 1000, cableConnected: true, continuityLost: true }]) {
    const waiting = buildTeslaFallbackPreview({ ...input, replan: manualReplan({ soc }) });
    assert.equal(waiting.state, 'WAITING_FOR_SOC');
    assert.deepEqual(waiting.cycles, []);
  }
});

test('manual parked continuity retains the confirmed report and preserves the fixed requested deadline', () => {
  const input = manualSnapshot();
  const parked = { ...input.telemetry, evcs: { ...input.telemetry.evcs, sessionEnergyKwh: 2 } };
  const confirmed = observeTeslaSocContinuity(input.replan.soc, parked);
  const later = buildTeslaFallbackPreview({ ...input, nowMs: NOW + 900_000,
    telemetry: { ...parked, observedAtMs: NOW + 900_000 },
    tariff: { ...snapshot.tariff, fetchedAtMs: NOW + 900_000 },
    replan: manualReplan({ soc: confirmed }) });
  assert.equal(later.state, 'FALLBACK');
  assert.equal(later.deadline, iso(NOW + 6 * HOUR));
  assert.equal(later.soc_observed_at, iso(NOW + 1000));
  const changed = { ...parked, evcs: { ...parked.evcs, sessionEnergyKwh: 3 } };
  const lost = observeTeslaSocContinuity(confirmed, changed);
  assert.equal(buildTeslaFallbackPreview({ ...input, replan: manualReplan({ soc: lost }) }).state, 'WAITING_FOR_SOC');
  const refreshed = observeTeslaSocContinuity({ value: 20, observedAtMs: NOW + 900_000,
    cableConnected: true }, changed);
  const resumed = buildTeslaFallbackPreview({ ...input, nowMs: NOW + 900_000,
    telemetry: { ...changed, observedAtMs: NOW + 900_000 },
    tariff: { ...snapshot.tariff, fetchedAtMs: NOW + 900_000 }, replan: manualReplan({ soc: refreshed }) });
  assert.equal(resumed.state, 'FALLBACK');
  assert.equal(resumed.deadline, iso(NOW + 6 * HOUR));
  assert.equal(resumed.soc_observed_at, iso(NOW + 900_000));
});

test('a superseded manual window yields to the real new physical session and its passive report', () => {
  const nextPlug = NOW + 2000;
  const preview = buildTeslaFallbackPreview({ ...snapshot, nowMs: NOW + 3000,
    plug: { pluggedAtMs: nextPlug }, soc: { value: 20, observedAtMs: NOW + 3000 },
    telemetry: { ...snapshot.telemetry, observedAtMs: NOW + 3000 },
    replan: manualReplan({ phase: 'SUPERSEDED', soc: { value: 99, observedAtMs: NOW + 3000 } }) });
  assert.equal(preview.state, 'FALLBACK');
  assert.equal(preview.plugged_at, iso(nextPlug));
  assert.equal(preview.deadline, iso(nextPlug + 6 * HOUR));
  assert.equal(preview.vehicle_soc, 20);
  assert.deepEqual(preview.last_soc_report, { soc: 20, observed_at: iso(NOW + 3000) });
  assert.equal(Object.hasOwn(preview, 'window_source'), false);
  assert.equal(Object.hasOwn(preview, 'refresh_reason'), false);
});
