import test from 'node:test';
import assert from 'node:assert/strict';
import { validateShadowConfig } from '../src/ess-shadow/config.mjs';
import { normalizeTelemetry } from '../src/ess-shadow/telemetry.mjs';
import { nextMobilityWindow } from '../src/ess-shadow/time-grid.mjs';
import { normalizeTariff } from '../src/ess-shadow/tariff.mjs';
import { createSessionRecord } from '../src/ess-shadow/session-ledger.mjs';
import { buildShadowPlan, computePlanId } from '../src/ess-shadow/planner.mjs';

const HOUR = 3_600_000;
const MINUTE = 60_000;
const NOW = Date.parse('2026-11-02T03:00:00Z');
const site = { evPhases: 3, evPhaseIndexes: [0, 1, 2], gridConnectionLimitKw: 20,
  gridReserveKw: 2, gridPhaseLimitA: [32, 32, 32], gridPhaseReserveA: [2, 2, 2] };

function scenario({ nowMs = NOW, prices = [0.25, 0.10, 0.35], minutes = 60,
  status = 1, maxCurrentA = 10, deliveredKwh = 0, config: overrides = {},
  observedAtMs = nowMs, fetchedAtMs = nowMs, priceStartMs } = {}) {
  const config = validateShadowConfig({ ...site, ...overrides }).config;
  const window = nextMobilityWindow(nowMs);
  // Positive delivered fixtures represent an hour of prior charging, not an
  // impossible instantaneous multi-kWh jump from a time-zero session.
  const sessionTimeSeconds = deliveredKwh > 0 ? 3600 : 0;
  const samples = Object.fromEntries(Object.entries({ soc: 65, minSoc: 20,
    evStatus: status, evMode: 0, evSetCurrent: Math.min(6, maxCurrentA),
    evMaxCurrent: maxCurrentA, evCurrent: 0, evPower: 0, evL1Power: 0,
    evL2Power: 0, evL3Power: 0, evSessionEnergy: deliveredKwh, evSessionTime: sessionTimeSeconds,
  }).map(([key, value]) => [key, { value, observedAtMs }]));
  const telemetry = normalizeTelemetry(samples, nowMs, config);
  const start = priceStartMs ?? Math.floor(nowMs / (minutes * MINUTE)) * minutes * MINUTE;
  const today = prices.map((total, index) => ({ total,
    startsAt: new Date(start + index * minutes * MINUTE).toISOString() }));
  const tariff = normalizeTariff({ data: { viewer: { homes: [
    { currentSubscription: { priceInfo: { today, tomorrow: [] } } },
  ] } } }, { nowMs, deadlineMs: window.deadlineMs, fetchedAtMs,
    maxPriceAgeSeconds: config.maxPriceAgeSeconds });
  const session = createSessionRecord({ ...window, observedAtMs: nowMs,
    connected: status !== 0, sessionEnergyKwh: deliveredKwh, sessionTimeSeconds }).record;
  return { nowMs, config, window, telemetry, tariff, session };
}

const baseScenario = scenario();
const tenKwhScenarioWithUnsortedPrices = scenario();
const configWithHeadroomKw = kw => ({ ...baseScenario.config,
  gridConnectionLimitKw: kw + 2 });
const configWithPhaseHeadroomA = limits => ({ ...baseScenario.config,
  gridPhaseLimitA: limits.map(limit => limit + 2) });
const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9,
  `${actual} != ${expected}`);

// Each case catches a wrong selection, boundary, energy balance or safety branch.
test('chooses cheapest qualifying slots but publishes them chronologically', () => {
  const plan = buildShadowPlan(tenKwhScenarioWithUnsortedPrices);
  assert.equal(plan.status, 'PLAN_VALID');
  assert.ok(plan.cycles.every(c => c.priceEurPerKwh <= 0.30));
  assert.ok(plan.cycles.every((c, i, a) => i === 0 || a[i - 1].startMs <= c.startMs));
  assert.ok(Math.abs(plan.plannedKwh - 10) < 1e-9);
  assert.deepEqual(plan.cycles.map(c => c.startMs), [NOW, NOW + HOUR]);
  close(plan.cycles[0].energyKwh, 3.1);
  close(plan.cycles[1].energyKwh, 6.9);
  close(plan.totalCostEur, 1.465);
  assert.equal(plan.nextStartMs, NOW);
  assert.equal(plan.nextEndMs, plan.cycles[0].endMs);
});

test('headroom below three-phase six ampere is infeasible', () => {
  const plan = buildShadowPlan({ ...baseScenario, config: configWithHeadroomKw(4.0) });
  assert.equal(plan.status, 'PLAN_INFEASIBLE');
  assert.deepEqual(plan.cycles, []);
  assert.equal(plan.missingKwh, 10);
});

test('one constrained phase caps a three-phase charging plan', () => {
  const plan = buildShadowPlan({ ...baseScenario,
    config: configWithPhaseHeadroomA([16, 5, 16]) });
  assert.equal(plan.status, 'PLAN_INFEASIBLE');
  assert.deepEqual(plan.cycles, []);
});

test('all plans keep ESS normal and assign no PV, battery or export energy', () => {
  for (const input of [baseScenario, scenario({ status: 0 }), scenario({ status: 3 }),
    scenario({ status: 8 }), scenario({ prices: [0.4, 0.4, 0.4] })]) {
    const plan = buildShadowPlan(input);
    assert.equal(plan.essAction, 'ESS_NORMAL');
    assert.equal(plan.plannedPvKwh, 0);
    assert.equal(plan.plannedBatteryKwh, 0);
    assert.equal(plan.plannedBatteryExportKwh, 0);
    assert.equal(plan.observerMode, 'NODE_RED_SHADOW');
    assert.equal(plan.controlOwner, 'EXTERNAL_OR_NONE');
    assert.equal(plan.planningQuality, 'PRICE_ONLY_CONSERVATIVE');
    assert.equal(plan.forecastQuality, 'unavailable');
    for (const cycle of plan.cycles) {
      assert.equal(cycle.evAction, 'EV_GRID_CHEAP');
      assert.equal(cycle.energySource, 'GRID_CHEAP');
      assert.equal(cycle.essAction, 'ESS_NORMAL');
      assert.equal(cycle.reason, 'CHEAPEST_BELOW_CAP');
    }
  }
});

test('the independently configured EV price cap changes selected slots', () => {
  const strict = buildShadowPlan(scenario({ config: { evMaxPriceEurPerKwh: 0.10 } }));
  assert.equal(strict.status, 'PLAN_PARTIAL');
  assert.deepEqual(strict.cycles.map(item => item.priceEurPerKwh), [0.10]);
  const negative = buildShadowPlan(scenario({ prices: [0, -0.01, 0.02],
    config: { evMaxPriceEurPerKwh: -0.01 } }));
  assert.deepEqual(negative.cycles.map(item => item.priceEurPerKwh), [-0.01]);
  assert.ok(validateShadowConfig({ ...site, evMaxPriceEurPerKwh: '0.30' }).errors.includes('EV_PRICE_LIMIT_INVALID'));
});

test('the literal price cap includes 0.30 and excludes 0.300001', () => {
  const plan = buildShadowPlan(scenario({ prices: [0.300001, 0.30, 0.4] }));
  assert.equal(plan.status, 'PLAN_PARTIAL');
  assert.equal(plan.cycles.length, 1);
  assert.equal(plan.cycles[0].startMs, NOW + HOUR);
  assert.equal(plan.cycles[0].priceEurPerKwh, 0.30);
  close(plan.plannedKwh, 6.9);
  close(plan.missingKwh, 3.1);
});

test('equal-price ties select the earliest start', () => {
  const plan = buildShadowPlan(scenario({ prices: [0.2, 0.2, 0.2], deliveredKwh: 9 }));
  assert.equal(plan.cycles.length, 1);
  assert.equal(plan.cycles[0].startMs, NOW);
  close(plan.cycles[0].energyKwh, 1);
});

test('only the last selected slot is shortened exactly to the remaining energy', () => {
  const plan = buildShadowPlan(baseScenario);
  assert.equal(plan.cycles[1].endMs, NOW + 2 * HOUR);
  close(plan.cycles[0].endMs, NOW + 3.1 / 6.9 * HOUR);
  assert.equal(plan.remainingKwh, 10);
  assert.equal(plan.missingKwh, 0);
  close(plan.plannedGridKwh, 10);
});

test('current partially elapsed slot starts at the next minute and never in the past', () => {
  const plan = buildShadowPlan(scenario({ nowMs: NOW + 20 * MINUTE + 1,
    prices: [0.1, 0.4, 0.4] }));
  assert.equal(plan.status, 'PLAN_PARTIAL');
  assert.equal(plan.cycles[0].startMs, NOW + 21 * MINUTE);
  assert.equal(plan.cycles[0].endMs, NOW + HOUR);
  close(plan.plannedKwh, 4.485);
});

test('ten-second ticks in the same planning minute preserve the plan ID', () => {
  const a = buildShadowPlan(scenario({ nowMs: NOW + 1 }));
  const b = buildShadowPlan(scenario({ nowMs: NOW + 10_001 }));
  assert.deepEqual(a.cycles, b.cycles);
  assert.equal(a.planId, b.planId);
  assert.notEqual(a.createdAtMs, b.createdAtMs);
});

test('quarter-hour tariffs retain slot boundaries and exact final energy', () => {
  const plan = buildShadowPlan(scenario({ minutes: 15, prices: Array(12).fill(0.2) }));
  assert.equal(plan.status, 'PLAN_VALID');
  assert.equal(plan.cycles.length, 6);
  assert.equal(plan.cycles[0].endMs, NOW + 15 * MINUTE);
  close(plan.cycles[0].energyKwh, 1.725);
  assert.equal(plan.cycles[5].startMs, NOW + 75 * MINUTE);
  close(plan.cycles[5].energyKwh, 1.375);
  close(plan.plannedKwh, 10);
});

test('previously delivered energy reduces the plan without double counting the EVCS meter', () => {
  const input = scenario({ deliveredKwh: 2.5 });
  input.session.deliveredKwh = 7.5; // Ledger includes energy from a previous connection.
  const plan = buildShadowPlan(input);
  assert.equal(plan.deliveredKwh, 7.5);
  assert.equal(plan.remainingKwh, 2.5);
  assert.equal(plan.plannedKwh, 2.5);
  assert.equal(plan.cycles.length, 1);
  assert.equal(plan.cycles[0].startMs, NOW + HOUR);
});

test('a satisfied or exceeded target needs no cycles even when the EVCS is charged', () => {
  for (const deliveredKwh of [10, 11]) {
    const plan = buildShadowPlan(scenario({ deliveredKwh, status: 3 }));
    assert.equal(plan.status, 'PLAN_VALID');
    assert.equal(plan.remainingKwh, 0);
    assert.equal(plan.plannedKwh, 0);
    assert.equal(plan.missingKwh, 0);
    assert.equal(plan.nextStartMs, null);
    assert.equal(plan.nextEndMs, null);
    assert.deepEqual(plan.cycles, []);
  }
});

test('no cheap slot is infeasible with the full deficit preserved', () => {
  const plan = buildShadowPlan(scenario({ prices: [0.4, 0.5, 0.6] }));
  assert.equal(plan.status, 'PLAN_INFEASIBLE');
  assert.equal(plan.plannedKwh, 0);
  assert.equal(plan.missingKwh, 10);
  assert.deepEqual(plan.cycles, []);
});

test('negative prices are eligible and yield negative costs', () => {
  const plan = buildShadowPlan(scenario({ prices: [-0.1, 0.2, 0.4], deliveredKwh: 9 }));
  assert.equal(plan.cycles[0].startMs, NOW);
  close(plan.totalCostEur, -0.1);
});

test('effective current floors EVCS, power and total grid limits', () => {
  for (const [options, currentA, powerKw] of [
    [{ maxCurrentA: 32 }, 15, 10.35],
    [{ maxCurrentA: 9.9 }, 9, 6.21],
    [{ config: { gridConnectionLimitKw: 8.5 } }, 9, 6.21],
    [{ config: { gridPhaseLimitA: [32, 10.9, 32] } }, 8, 5.52],
  ]) {
    const plan = buildShadowPlan(scenario(options));
    assert.ok(plan.cycles.length > 0);
    assert.ok(plan.cycles.every(c => c.currentA === currentA && c.powerKw === powerKw));
  }
});

test('single-phase charging uses only its occupied phase and remains capped at sixteen ampere', () => {
  const plan = buildShadowPlan(scenario({ maxCurrentA: 32, config: {
    evPhases: 1, evPhaseIndexes: [2], gridPhaseLimitA: [3, 3, 32],
  } }));
  assert.equal(plan.status, 'PLAN_PARTIAL');
  assert.ok(plan.cycles.every(c => c.currentA === 16 && c.powerKw === 3.68));
});

test('six ampere is allowed while an observed EVCS limit below six is infeasible', () => {
  const allowed = buildShadowPlan(scenario({ maxCurrentA: 6 }));
  assert.equal(allowed.status, 'PLAN_PARTIAL');
  assert.ok(allowed.cycles.every(c => c.currentA === 6));
  const denied = buildShadowPlan(scenario({ maxCurrentA: 5.99 }));
  assert.equal(denied.status, 'PLAN_INFEASIBLE');
  assert.deepEqual(denied.cycles, []);
});

test('stale required telemetry is invalid even when a previously normalized ok flag remains true', () => {
  for (const input of [scenario({ observedAtMs: NOW - 30_001 }),
    { ...baseScenario, nowMs: NOW + 30_001 }]) {
    const plan = buildShadowPlan(input);
    assert.equal(plan.status, 'PLAN_INVALID');
    assert.deepEqual(plan.cycles, []);
  }
});

test('incomplete or newly stale tariffs are invalid', () => {
  for (const input of [scenario({ prices: [0.1, 0.1] }),
    scenario({ fetchedAtMs: NOW - 600_001 }),
    { ...baseScenario, tariff: { ...baseScenario.tariff, fetchedAtMs: NOW - 600_001 } }]) {
    const plan = buildShadowPlan(input);
    assert.equal(plan.status, 'PLAN_INVALID');
    assert.deepEqual(plan.cycles, []);
  }
});

test('an absent EV leaves target and EV energy unknown while retaining ESS status', () => {
  const plan = buildShadowPlan(scenario({ status: 0 }));
  assert.equal(plan.status, 'PLAN_VALID');
  assert.equal(plan.evState, 'EV_ABSENT');
  for (const key of ['targetKwh', 'deliveredKwh', 'remainingKwh', 'plannedKwh',
    'missingKwh', 'plannedGridKwh']) assert.equal(plan[key], null, key);
  assert.equal(plan.essAction, 'ESS_NORMAL');
  assert.deepEqual(plan.cycles, []);
});

test('wrong mobility windows or ledger windows invalidate the plan', () => {
  for (const input of [
    { ...baseScenario, window: { ...baseScenario.window, windowId: 'wrong' } },
    { ...baseScenario, window: { ...baseScenario.window, deadlineMs: NOW + HOUR } },
    { ...baseScenario, session: { ...baseScenario.session, windowId: 'wrong' } },
    { ...baseScenario, session: { ...baseScenario.session, deadlineMs: NOW + HOUR } },
  ]) assert.equal(buildShadowPlan(input).status, 'PLAN_INVALID');
});

test('charged EV below target has no fictitious cycles', () => {
  const plan = buildShadowPlan(scenario({ status: 3, deliveredKwh: 4 }));
  assert.equal(plan.status, 'PLAN_INFEASIBLE');
  assert.equal(plan.reason, 'EV_NOT_ACCEPTING_CHARGE');
  assert.equal(plan.missingKwh, 6);
  assert.deepEqual(plan.cycles, []);
});

test('RFID waiting and phase-switch transitions cannot be scheduled below target', () => {
  for (const status of [5, 22, 23]) {
    const plan = buildShadowPlan(scenario({ status }));
    assert.equal(plan.status, 'PLAN_INFEASIBLE', status);
    assert.deepEqual(plan.cycles, []);
  }
});

test('electrical faults yield an invalid plan with no cycles', () => {
  const plan = buildShadowPlan(scenario({ status: 8 }));
  assert.equal(plan.status, 'PLAN_INVALID');
  assert.deepEqual(plan.cycles, []);
});

test('ready and charging states including CHARGING_LIMIT retain the observed current limit', () => {
  for (const status of [1, 2, 4, 6, 20]) {
    const plan = buildShadowPlan(scenario({ status, maxCurrentA: 7 }));
    assert.equal(plan.status, 'PLAN_PARTIAL', status);
    assert.ok(plan.cycles.every(c => c.currentA === 7));
  }
});

test('validUntilMs expires at required telemetry freshness', () => {
  const plan = buildShadowPlan(scenario({ observedAtMs: NOW - 20_000 }));
  assert.equal(plan.validUntilMs, NOW + 10_000);
});

test('validUntilMs expires at price snapshot freshness', () => {
  const plan = buildShadowPlan(scenario({ fetchedAtMs: NOW - 595_000 }));
  assert.equal(plan.validUntilMs, NOW + 5_000);
});

test('validUntilMs expires at the next tariff boundary', () => {
  const plan = buildShadowPlan(scenario({ nowMs: NOW + HOUR - 5_000 }));
  assert.equal(plan.validUntilMs, NOW + HOUR);
});

test('validUntilMs expires at the mobility deadline before a later tariff boundary', () => {
  // Shift a valid hourly grid by half an hour so departure clips the last slot.
  const input = scenario({ nowMs: NOW + 3 * HOUR - 5_000,
    priceStartMs: NOW + 2.5 * HOUR, prices: [0.2, 0.2] });
  const plan = buildShadowPlan(input);
  assert.notEqual(plan.status, 'PLAN_INVALID');
  assert.equal(plan.validUntilMs, NOW + 3 * HOUR);
  assert.deepEqual(plan.cycles, []); // Next planning minute is already departure.
});

test('cycles are clipped at departure when a tariff interval extends beyond it', () => {
  const input = scenario({ nowMs: NOW + 2.5 * HOUR, prices: [0.1, 0.1] });
  const plan = buildShadowPlan(input);
  assert.equal(plan.status, 'PLAN_PARTIAL');
  assert.equal(plan.cycles.length, 1);
  assert.equal(plan.cycles[0].endMs, NOW + 3 * HOUR);
  close(plan.plannedKwh, 3.45);
});

test('age-only metadata and object-key order do not alter deterministic plan IDs', () => {
  const plan = buildShadowPlan(baseScenario);
  const reversed = value => Array.isArray(value) ? value.map(reversed) :
    value !== null && typeof value === 'object' ? Object.fromEntries(
      Object.entries(value).reverse().map(([key, item]) => [key, reversed(item)])) : value;
  const changed = { ...reversed(plan), planId: 'ignored', createdAtMs: 1,
    validUntilMs: 2, telemetryAgeMs: 99, priceAgeMs: 123, unrelated: 'ignored' };
  assert.equal(computePlanId(changed), plan.planId);
  // The cheapest later slot alone meets this reduced target, so minute rounding is irrelevant.
  const reduced = scenario({ deliveredKwh: 9 });
  const a = buildShadowPlan(reduced);
  const b = buildShadowPlan({ ...reduced, nowMs: NOW + 10_000 });
  assert.equal(a.planId, b.planId);
});

test('every published semantic field participates in the plan ID', () => {
  const plan = buildShadowPlan(baseScenario);
  for (const key of ['schemaVersion', 'status', 'reason', 'evState', 'observerMode',
    'controlOwner', 'planningQuality', 'forecastQuality', 'windowId', 'deadlineMs',
    'targetKwh', 'deliveredKwh', 'remainingKwh', 'plannedKwh', 'missingKwh',
    'totalCostEur', 'nextStartMs', 'nextEndMs', 'plannedPvKwh', 'plannedGridKwh',
    'plannedBatteryKwh', 'plannedBatteryExportKwh', 'essAction', 'cycles']) {
    const changed = { ...plan, [key]: key === 'cycles' ? [] :
      typeof plan[key] === 'number' ? plan[key] + 1 : `${plan[key]}_changed` };
    assert.notEqual(computePlanId(changed), plan.planId, key);
  }
  assert.notEqual(computePlanId({ ...plan,
    cycles: plan.cycles.map(c => ({ ...c, currentA: 9 })) }), plan.planId);
});

test('malformed inputs and inconsistent ledger energy fail closed without mutation', () => {
  const before = structuredClone(baseScenario);
  for (const input of [null, {}, { ...baseScenario, nowMs: NaN },
    { ...baseScenario, config: {} }, { ...baseScenario, telemetry: null },
    { ...baseScenario, tariff: null }, { ...baseScenario, session: null },
    { ...baseScenario, session: { ...baseScenario.session, deliveredKwh: -1 } },
    { ...baseScenario, session: { ...baseScenario.session, lastSessionEnergyKwh: 1 } },
    { ...baseScenario, tariff: { ...baseScenario.tariff, intervals: [] } },
  ]) {
    const plan = buildShadowPlan(input);
    assert.equal(plan.status, 'PLAN_INVALID');
    assert.deepEqual(plan.cycles, []);
  }
  buildShadowPlan(baseScenario);
  assert.deepEqual(baseScenario, before);
});

test('an exactly covered quarter-hour target has no floating-point deficit or ghost cycle', () => {
  const plan = buildShadowPlan(scenario({ minutes: 15, deliveredKwh: 3.1,
    prices: [0.2, 0.2, 0.2, 0.2, ...Array(8).fill(0.4)] }));
  assert.equal(plan.status, 'PLAN_VALID');
  assert.equal(plan.cycles.length, 4);
  assert.equal(plan.missingKwh, 0);
  close(plan.plannedKwh, 6.9);
});

test('sparse tariff intervals return an invalid plan without throwing', () => {
  for (const missingIndex of [1, 0, 2]) {
    const input = scenario();
    delete input.tariff.intervals[missingIndex];
    const plan = buildShadowPlan(input);
    assert.equal(plan.status, 'PLAN_INVALID', `missing interval ${missingIndex}`);
    assert.deepEqual(plan.cycles, []);
  }
});

// Catch target subtraction residue creating a zero-duration positive-energy cycle.
test('target-scale floating residue is satisfied without a ghost charging cycle', () => {
  const plan = buildShadowPlan(scenario({ deliveredKwh: 9.999999999999998 }));
  assert.deepEqual(plan.cycles, []);
  assert.equal(plan.status, 'PLAN_VALID');
  assert.equal(plan.reason, 'EV_TARGET_SATISFIED');
  assert.equal(plan.remainingKwh, 0);
  assert.equal(plan.plannedKwh, 0);
  assert.equal(plan.missingKwh, 0);
  assert.equal(plan.totalCostEur, 0);
});

test('energy too small for a positive timestamp duration remains an unplanned deficit', () => {
  const plan = buildShadowPlan(scenario({ deliveredKwh: 10 - 1e-10 }));
  assert.ok(plan.remainingKwh > 0);
  assert.deepEqual(plan.cycles, []);
  assert.equal(plan.plannedKwh, 0);
  assert.equal(plan.missingKwh, plan.remainingKwh);
  assert.equal(plan.totalCostEur, 0);
});

test('small representable energy remains accounted at the exact price cap', () => {
  const plan = buildShadowPlan(scenario({ deliveredKwh: 9.999999,
    prices: [0.30 + Number.EPSILON, 0.30, 0.4] }));
  assert.equal(plan.cycles.length, 1);
  assert.equal(plan.cycles[0].startMs, NOW + HOUR);
  assert.ok(plan.cycles[0].endMs > plan.cycles[0].startMs);
  assert.equal(plan.cycles[0].energyKwh, plan.remainingKwh);
  assert.equal(plan.totalCostEur, plan.remainingKwh * 0.30);
  assert.equal(plan.missingKwh, 0);
});

test('disconnected meter reset retains absent EV display against the durable old baseline', () => {
  const input = scenario({ status: 0 });
  input.session.lastSessionEnergyKwh = 4;
  input.session.deliveredKwh = 4;
  const plan = buildShadowPlan(input);
  assert.equal(plan.status, 'PLAN_VALID');
  assert.equal(plan.reason, 'EV_ABSENT');
  assert.equal(plan.targetKwh, null);
  assert.equal(plan.deliveredKwh, null);
  assert.deepEqual(plan.cycles, []);
});
