import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildStatusPayload, buildPlanPayload, buildEventPayload,
  runtimePublishPolicy, buildAvailabilityMessage, buildDiscoveryMessages,
} from '../src/ess-shadow/mqtt-payload.mjs';

const NOW = Date.parse('2026-11-01T12:00:00Z');
const cycle = {
  startMs: NOW, endMs: NOW + 900_000.125, priceEurPerKwh: 0.123456789,
  currentA: 10, powerKw: 6.9, energyKwh: 1.725123456, costEur: 0.212978201,
  evAction: 'EV_GRID_CHEAP', energySource: 'GRID_CHEAP', essAction: 'ESS_NORMAL',
  reason: 'CHEAPEST_BELOW_CAP',
};
const plan = {
  schemaVersion: 1, planId: 'fnv1a-1234abcd', createdAtMs: NOW,
  validUntilMs: NOW + 30_000, status: 'PLAN_VALID', reason: 'CHEAPEST_BELOW_CAP',
  evState: 'CHARGING', observerMode: 'NODE_RED_SHADOW', controlOwner: 'EXTERNAL_OR_NONE',
  planningQuality: 'PRICE_ONLY_CONSERVATIVE', forecastQuality: 'unavailable',
  windowId: '2026-11-02@07:00[Europe/Berlin]', deadlineMs: NOW + 64_800_000,
  targetKwh: 10, deliveredKwh: 8.274876544, remainingKwh: 1.725123456,
  plannedKwh: 1.725123456, missingKwh: 0, totalCostEur: 0.212978201,
  nextStartMs: NOW, nextEndMs: cycle.endMs, plannedPvKwh: 0,
  plannedGridKwh: 1.725123456, plannedBatteryKwh: 0, plannedBatteryExportKwh: 0,
  essAction: 'ESS_NORMAL', cycles: [cycle],
};
const telemetry = {
  ok: true, errors: [], observedAtMs: NOW - 1250, maxAgeMs: 1250,
  system: { soc: 74.123456, minSoc: 20 },
  evcs: { state: 'CHARGING', connected: true, charging: true, mode: 'MANUAL',
    setCurrentA: 10, maxCurrentA: 16, currentA: 10.123456, powerKw: 6.9123456,
    phasePowerKw: [2.3, 2.3, 2.3], sessionEnergyKwh: 8.274876544, sessionTimeSeconds: 600 },
};
const tariff = { ok: true, currentOk: true, code: 'OK', intervalMinutes: 15, intervals: [
  { startMs: NOW, endMs: NOW + 900_000, totalEurPerKwh: 0.123456789 }],
  currentPrice: 0.123456789, fetchedAtMs: NOW - 2500, ageMs: 2500,
  coverageEndMs: NOW + 900_000 };
const input = { nowMs: NOW, plan, telemetry, tariff };
const forbidden = ['Bearer ', 'token-value', 'home-id', 'com.victronenergy', 'serial-number'];

function priceSchedule(intervalMinutes, totals) {
  const cadence = intervalMinutes * 60_000;
  return { ...tariff, intervalMinutes, intervals: totals.map((totalEurPerKwh, i) => ({
    startMs: NOW + (i - 1) * cadence, endMs: NOW + i * cadence, totalEurPerKwh,
  })), coverageEndMs: NOW + (totals.length - 1) * cadence };
}

const houseInput = {
  config: { targetMinSoc: 80, maxPriceEurPerKwh: 0 },
  soc: { value: 56.4, observedAtMs: NOW - 5000 },
  minSoc: { value: 24, observedAtMs: NOW - 1000 },
  maxTelemetryAgeSeconds: 30,
};

test('Tesla price windows use the confirmed status limit while unplugged or unobserved', () => {
  const statusInput = { ...input, maxPriceAgeSeconds: 90, evMaxPriceEurPerKwh: -0.03,
    plan: { status: 'PLAN_INVALID', reason: 'SESSION_LEDGER_INVALID' },
    tariff: { ...priceSchedule(15, [0.4, 0.35, -0.03, -0.12, 0.5]),
      currentPrice: 0.35, ok: false, code: 'PRICE_HORIZON_INCOMPLETE' } };
  const disconnected = { ...telemetry, evcs: {
    ...telemetry.evcs, connected: false, state: 'DISCONNECTED',
  } };
  for (const [snapshot, connected] of [[disconnected, false], [null, null]]) {
    const status = buildStatusPayload({ ...statusInput, telemetry: snapshot });
    assert.equal(status.ev_connected, connected);
    assert.equal(status.plan_status, 'PLAN_INVALID');
    assert.equal(status.availability, 'offline');
    assert.equal(status.ev_fallback_preview, undefined);
    assert.deepEqual(status.ev_price_opportunities, {
      schema_version: 1, state: 'READY', observed_at: '2026-11-01T12:00:00.000Z',
      fetched_at: '2026-11-01T11:59:57.500Z', valid_until: '2026-11-01T12:01:27.500Z',
      coverage_end: '2026-11-01T13:00:00.000Z', price_limit_eur_per_kwh: -0.03,
      windows: [{
        id: 'ts-1793535300000', start: '2026-11-01T12:15:00.000Z', end: '2026-11-01T12:45:00.000Z',
        min_price_eur_per_kwh: -0.12, max_price_eur_per_kwh: -0.03,
      }],
    });
  }
  assert.equal(buildStatusPayload({ ...statusInput, evMaxPriceEurPerKwh: -0.13 })
    .ev_price_opportunities.state, 'NO_CHEAP_WINDOW');
});

test('house proposal uses independently fresh SoC and first contiguous published cheap window', () => {
  const status = buildStatusPayload({ ...input, telemetry: null, maxPriceAgeSeconds: 90,
    evMaxPriceEurPerKwh: 0.21, houseBattery: houseInput,
    plan: { ...plan, status: 'PLAN_INVALID', reason: 'SESSION_RESTART_UNCERTAIN' },
    tariff: { ...priceSchedule(15, [0.3, 0.15, -0.08, 0, 0.1, -0.2]),
      currentPrice: 0.15, ok: false, code: 'PRICE_HORIZON_INCOMPLETE' } });
  assert.equal(status.ev_max_price_eur_per_kwh, 0.21);
  assert.deepEqual(status.house_battery_preview, {
    state: 'PLANNED', battery_soc: 56.4, baseline_min_soc: 24, target_min_soc: 80,
    max_price_eur_per_kwh: 0, start: '2026-11-01T12:15:00.000Z',
    end: '2026-11-01T12:45:00.000Z', valid_until: '2026-11-01T12:00:25.000Z',
  });
});

test('house proposal has explicit no-action reasons and expires at source boundaries', () => {
  const project = (overrides = {}, house = houseInput) => buildStatusPayload({
    ...input, maxPriceAgeSeconds: 90,
    tariff: { ...priceSchedule(15, [0.12, 0, -0.01]), currentPrice: 0 },
    ...overrides, houseBattery: house,
  }).house_battery_preview;
  assert.equal(project().start, '2026-11-01T12:00:00.000Z');
  assert.equal(project().end, '2026-11-01T12:30:00.000Z');
  assert.equal(project({}, { ...houseInput, config: { ...houseInput.config, maxPriceEurPerKwh: null } }).state, 'CONFIG_REQUIRED');
  assert.equal(project({}, { ...houseInput, config: { ...houseInput.config, targetMinSoc: '80' } }).state, 'CONFIG_INVALID');
  assert.equal(project({}, { ...houseInput, soc: { value: 80, observedAtMs: NOW } }).state, 'TARGET_ALREADY_MET');
  assert.equal(project({}, { ...houseInput, minSoc: { value: 80, observedAtMs: NOW } }).state, 'MIN_SOC_ALREADY_AT_TARGET');
  for (const observedAtMs of [NOW - 30_000, NOW + 1]) {
    assert.equal(project({}, { ...houseInput, soc: { value: 55, observedAtMs } }).state, 'BATTERY_DATA_UNAVAILABLE');
  }
  assert.equal(project({ tariff: { ...tariff, currentOk: false } }).state, 'TARIFF_UNAVAILABLE');
  assert.equal(project({}, { ...houseInput, config: { ...houseInput.config, maxPriceEurPerKwh: -0.02 } }).state, 'NO_CHEAP_WINDOW');
  const almostBoundary = NOW + 900_000 - 1000;
  const near = project({ nowMs: almostBoundary, tariff: {
    ...priceSchedule(15, [0.12, 0, -0.01]), currentPrice: 0, fetchedAtMs: almostBoundary - 1000,
  } }, { ...houseInput, soc: { value: 55, observedAtMs: almostBoundary },
    minSoc: { value: 24, observedAtMs: almostBoundary } });
  assert.equal(near.valid_until, '2026-11-01T12:15:00.000Z');
});

test('horizon starts at the current interval end and preserves all signed prices when planning is invalid', () => {
  const status = buildStatusPayload({ ...input, nowMs: NOW + 1, maxPriceAgeSeconds: 90,
    plan: { ...plan, status: 'PLAN_INVALID' },
    tariff: { ...priceSchedule(15, [0.12, 0.123456789, -0.06, 0, 0.83]),
      ok: false, code: 'PRICE_HORIZON_INCOMPLETE' } });
  assert.equal(status.availability, 'offline');
  assert.deepEqual(status.price_horizon, { start: '2026-11-01T12:15:00.000Z', interval_minutes: 15,
    prices: [-0.06, 0, 0.83], valid_until: '2026-11-01T12:01:27.500Z' });
});

test('the final current slot yields a valid empty hourly horizon that expires at coverage end', () => {
  const end = NOW + 3_600_000;
  const status = buildStatusPayload({ ...input, nowMs: end - 5000, maxPriceAgeSeconds: 90,
    tariff: { ...priceSchedule(60, [0.12, 0.23]), currentPrice: 0.23, fetchedAtMs: end - 5000 } });
  assert.deepEqual(status.price_horizon, { start: '2026-11-01T13:00:00.000Z', interval_minutes: 60,
    prices: [], valid_until: '2026-11-01T13:00:00.000Z' });
});

test('horizon fails closed for malformed intervals, coverage, cadence and source freshness', () => {
  const schedule = priceSchedule(15, [0.12, 0.23, 0.34, 0.45]);
  const future = schedule.intervals[2];
  for (const [name, badTariff] of [
    ['missing tariff', null], ['invalid reason', { ...schedule, code: 'PRICE_GAP' }],
    ['stale source', { ...schedule, fetchedAtMs: NOW - 90_000 }],
    ['invalid cadence', { ...schedule, intervalMinutes: 30 }],
    ['invalid coverage', { ...schedule, coverageEndMs: schedule.coverageEndMs + 1 }],
    ['invalid coverage type', { ...schedule, coverageEndMs: { valueOf: null, toString: null } }],
    ['current interval absent', { ...schedule, intervals: [future, schedule.intervals[3]] }],
    ...[
      ['gap', { ...future, startMs: future.startMs + 1 }],
      ['overlap', { ...future, startMs: future.startMs - 1 }],
      ['wrong end', { ...future, endMs: future.endMs - 1 }],
      ['nonfinite price', { ...future, totalEurPerKwh: Infinity }],
      ['nonnumeric price', { ...future, totalEurPerKwh: '0.34' }],
      ['missing slot', undefined],
    ].map(([label, slot]) => [label, { ...schedule, intervals: schedule.intervals.with(2, slot) }]),
  ]) {
    assert.equal(buildStatusPayload({ ...input, maxPriceAgeSeconds: 90, tariff: badTariff }).price_horizon,
      null, name);
  }
});

test('horizon rejects excess slots rather than truncating a published schedule', () => {
  for (const [cadence, limit] of [[15, 196], [60, 49]]) {
    const project = count => buildStatusPayload({ ...input, maxPriceAgeSeconds: 90,
      tariff: priceSchedule(cadence, Array(count + 2).fill(0.23)) }).price_horizon;
    assert.equal(project(limit)?.prices.length, limit);
    assert.equal(project(limit + 1), null);
  }
});

// Catch coupling useful price diagnostics to session/planning eligibility or leaking errors.
test('current tariff diagnostics remain visible under restart uncertainty with sanitized reasons', () => {
  const status = buildStatusPayload({ ...input,
    plan: { ...plan, status: 'PLAN_INVALID', reason: 'SESSION_RESTART_UNCERTAIN', cycles: [] },
    tariff: { ...tariff, ok: false, currentOk: true, code: 'PRICE_HORIZON_INCOMPLETE' } });
  assert.equal(status.reason, 'SESSION_RESTART_UNCERTAIN');
  assert.equal(status.plan_status, 'PLAN_INVALID');
  assert.equal(status.availability, 'offline');
  assert.equal(status.current_price_eur_per_kwh, 0.123457);
  assert.equal(status.price_age_s, 2.5);
  assert.equal(status.tariff_reason, 'PRICE_HORIZON_INCOMPLETE');
  for (const code of ['token-value', 'toString', 'constructor', {}, null]) {
    const hostile = buildStatusPayload({ ...input,
      tariff: { ...tariff, ok: false, currentOk: false, code, error: 'token-value' } });
    assert.equal(hostile.tariff_reason, 'PRICE_INVALID');
    assert.equal(hostile.current_price_eur_per_kwh, null);
    assert.equal(JSON.stringify(hostile).includes('token-value'), false);
  }
});

// Each assertion protects a wire contract: leaked fields/values, unsafe topics,
// missing expiry, lost cycles, precision mutation, or invalid data shown as valid.
test('discovery exposes display entities and no command surface', () => {
  const messages = buildDiscoveryMessages();
  assert.equal(messages.length, 11);
  assert.ok(messages.every(m => m.qos === 1 && m.retain === true));
  const entities = [
    ['binary_sensor', 'ev_connected', 'ev_connected'],
    ['sensor', 'plan_status', 'plan_status'], ['sensor', 'ev_power', 'ev_power_kw'],
    ['sensor', 'ev_session_energy', 'ev_session_energy_kwh'], ['sensor', 'battery_soc', 'battery_soc'],
    ['sensor', 'min_soc', 'min_soc'], ['sensor', 'current_price', 'current_price_eur_per_kwh'],
    ['sensor', 'next_start', 'next_start'], ['sensor', 'next_end', 'next_end'],
    ['sensor', 'missing_kwh', 'missing_kwh'], ['sensor', 'future_cycles', 'status'],
  ];
  assert.deepEqual(messages.map(m => m.topic), entities.map(([type, name]) =>
    `homeassistant/${type}/ess_control_cerbo_${name}/config`));
  for (const [index, [, name, field]] of entities.entries()) {
    const config = messages[index].payload;
    assert.equal(config.unique_id, `ess_control_cerbo_${name}`);
    assert.equal(config.state_topic, name === 'future_cycles' ? 'ess_control/cerbo/plan' : 'ess_control/cerbo/status');
    assert.equal(config.value_template, name === 'ev_connected'
      ? "{{ 'ON' if value_json.ev_connected == true else 'OFF' if value_json.ev_connected == false else 'None' }}" : `{{ value_json.${field} }}`);
    if (name !== 'ev_connected') assert.equal(config.availability_topic, 'ess_control/cerbo/availability');
  }
  assert.equal(messages[0].payload.payload_on, 'ON');
  assert.equal(messages[0].payload.payload_off, 'OFF');
  assert.equal(messages[10].payload.json_attributes_topic, 'ess_control/cerbo/plan');
  assert.equal(JSON.stringify(messages).includes('command_topic'), false);
  const topics = messages.flatMap(m => [m.topic, m.payload.state_topic,
    m.payload.availability_topic, m.payload.json_attributes_topic].filter(Boolean));
  assert.ok(topics.every(topic => !/command|\/set|\/start|\/stop|subscription/i.test(topic)));
  assert.throws(() => buildDiscoveryMessages('token-value/command'), /prefix/i);
});

test('all existing discovery entities belong to one named software device', () => {
  const messages = buildDiscoveryMessages();
  assert.equal(messages.length, 11);
  for (const message of messages) assert.deepEqual(message.payload.device, {
    identifiers: ['ess_control_cerbo_shadow'], name: 'Cerbo ESS + EV Shadow',
    manufacturer: 'ESS_control', model: 'Passive ESS/EV planner',
  });
});

test('unknown EV state uses documented combined availability rather than mapping null to OFF', () => {
  const config = buildDiscoveryMessages()[0].payload;
  assert.equal(config.availability_topic, undefined);
  assert.equal(config.availability_mode, 'all');
  assert.deepEqual(config.availability, [
    { topic: 'ess_control/cerbo/availability' },
    { topic: 'ess_control/cerbo/status', value_template: '{{ value_json.telemetry_availability }}' },
  ]);
  for (const snapshot of [null, { ...telemetry, ok: false }, { ...telemetry, observedAtMs: NOW - 30001 }]) {
    const status = buildStatusPayload({ ...input, telemetry: snapshot });
    assert.equal(status.ev_connected, null);
    assert.equal(status.telemetry_availability, 'offline');
  }
  const disconnected = buildStatusPayload({ ...input, tariff: null, telemetry: { ...telemetry,
    evcs: { ...telemetry.evcs, connected: false, state: 'DISCONNECTED' } } });
  assert.equal(disconnected.ev_connected, false);
  assert.equal(disconnected.telemetry_availability, 'online');
});

test('status and plan recursively exclude secrets and service identifiers', () => {
  const secret = forbidden.join(' ');
  const hostilePlan = { ...plan, secret, planId: secret, windowId: secret,
    reason: secret, status: secret, evState: secret, controlOwner: secret,
    observerMode: secret, planningQuality: secret, forecastQuality: secret, essAction: secret,
    targetKwh: { token: secret }, cycles: [{ ...cycle, secret, evAction: secret,
      energySource: secret, essAction: secret, reason: secret, powerKw: { secret } }] };
  const hostileInput = { ...input, plan: hostilePlan, secret,
    telemetry: { ...telemetry, errors: [new Error(secret)], secret,
      evcs: { ...telemetry.evcs, mode: secret, state: secret, secret } },
    tariff: { ...tariff, secret, currentPrice: { secret } } };
  const hostileStatus = buildStatusPayload(hostileInput);
  assert.equal(hostileStatus.plan_id, null);
  assert.equal(buildStatusPayload({ ...input, plan: null }).plan_id, null);
  const json = JSON.stringify([hostileStatus, buildPlanPayload(hostilePlan)]);
  for (const word of forbidden) assert.equal(json.includes(word), false, word);
  assert.deepEqual(Object.keys(buildStatusPayload(input)).sort(), [
    'schema_version', 'plan_id', 'observed_at', 'availability', 'telemetry_availability', 'control_owner', 'plan_status', 'reason', 'tariff_reason',
    'ev_connected', 'ev_state', 'ev_mode', 'ev_power_kw', 'ev_current_a', 'ev_session_energy_kwh',
    'battery_soc', 'min_soc', 'current_price_eur_per_kwh', 'next_start', 'next_end',
    'target_kwh', 'missing_kwh', 'telemetry_age_s', 'price_age_s', 'price_horizon',
    'ev_max_price_eur_per_kwh', 'ev_price_opportunities', 'house_battery_preview',
  ].sort());
});

test('status and plan are non-retained and eligible for sixty-second republish', () => {
  assert.deepEqual(runtimePublishPolicy(), { statusEverySeconds: 10, planEverySeconds: 60,
    statusRetain: false, planRetain: false, eventRetain: false });
});

test('availability is retained and display entities expire after missed publishes', () => {
  assert.deepEqual(buildAvailabilityMessage(true), {
    topic: 'ess_control/cerbo/availability', payload: 'online', qos: 1, retain: true });
  assert.deepEqual(buildAvailabilityMessage(false), {
    topic: 'ess_control/cerbo/availability', payload: 'offline', qos: 1, retain: true });
  assert.throws(() => buildAvailabilityMessage('online'), /boolean/i);
  const configs = buildDiscoveryMessages().map(message => message.payload);
  assert.deepEqual(configs.map(config => config.expire_after), [30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 180]);
  assert.ok(configs.every(config => config.payload_available === 'online' && config.payload_not_available === 'offline'));
});

test('status projects typed telemetry with ISO times and independently derived ages', () => {
  assert.deepEqual(buildStatusPayload({ ...input,
    telemetry: { ...telemetry, maxAgeMs: 999999 }, tariff: { ...tariff, ageMs: 999999 } }), {
    schema_version: 1, plan_id: 'fnv1a-1234abcd', observed_at: '2026-11-01T12:00:00.000Z', availability: 'online', telemetry_availability: 'online',
    control_owner: 'EXTERNAL_OR_NONE', plan_status: 'PLAN_VALID', reason: 'CHEAPEST_BELOW_CAP', tariff_reason: 'OK',
    ev_connected: true, ev_state: 'CHARGING', ev_mode: 'MANUAL', ev_power_kw: 6.912,
    ev_current_a: 10.123, ev_session_energy_kwh: 8.275, battery_soc: 74.123, min_soc: 20,
    current_price_eur_per_kwh: 0.123457, next_start: '2026-11-01T12:00:00.000Z',
    next_end: '2026-11-01T12:15:00.000Z', target_kwh: 10, missing_kwh: 0,
    telemetry_age_s: 1.25, price_age_s: 2.5, price_horizon: null, ev_max_price_eur_per_kwh: null,
    ev_price_opportunities: {
      schema_version: 1, state: 'UNAVAILABLE', observed_at: '2026-11-01T12:00:00.000Z',
      fetched_at: null, valid_until: null, coverage_end: null, price_limit_eur_per_kwh: null, windows: [],
    },
    house_battery_preview: { state: 'CONFIG_REQUIRED', battery_soc: null, baseline_min_soc: null,
      target_min_soc: null, max_price_eur_per_kwh: null, start: null, end: null, valid_until: null },
  });
});

test('absent EV leaves EV display numbers null while preserving battery and tariff readings', () => {
  const status = buildStatusPayload({ ...input, telemetry: { ...telemetry,
    evcs: { ...telemetry.evcs, connected: false, state: 'DISCONNECTED' } } });
  assert.equal(status.ev_connected, false);
  assert.equal(status.ev_state, 'EV_ABSENT');
  for (const key of ['ev_mode', 'ev_power_kw', 'ev_current_a', 'ev_session_energy_kwh']) assert.equal(status[key], null);
  assert.equal(status.battery_soc, 74.123);
  assert.equal(status.current_price_eur_per_kwh, 0.123457);
});

test('missing or invalid snapshots cannot expose stale or malformed display numbers', () => {
  for (const invalid of [null, { ...telemetry, ok: false },
    { ...telemetry, observedAtMs: NOW + 1 },
    { ...telemetry, system: { soc: Infinity, minSoc: 20 } },
    { ...telemetry, evcs: { ...telemetry.evcs, powerKw: 'token-value' } }]) {
    const status = buildStatusPayload({ ...input, telemetry: invalid });
    for (const key of ['ev_connected', 'ev_mode', 'ev_power_kw', 'ev_current_a',
      'ev_session_energy_kwh', 'battery_soc', 'min_soc', 'telemetry_age_s']) assert.equal(status[key], null, key);
    assert.equal(status.availability, 'offline');
  }
  for (const invalid of [null, { ...tariff, ok: false, currentOk: false }, { ...tariff, fetchedAtMs: NOW + 1 },
    { ...tariff, currentPrice: NaN }]) {
    const status = buildStatusPayload({ ...input, tariff: invalid });
    assert.equal(status.current_price_eur_per_kwh, null);
    assert.equal(status.price_age_s, null);
    assert.equal(status.availability, 'offline');
  }
  assert.equal(buildStatusPayload({ ...input, nowMs: Infinity }).observed_at, null);
  assert.equal(buildStatusPayload({ ...input, plan: { ...plan, status: 'PLAN_INVALID' } }).availability, 'offline');
});

test('plan projects every scalar and cycle through snake_case display fields', () => {
  assert.deepEqual(buildPlanPayload(plan), {
    schema_version: 1, plan_id: 'fnv1a-1234abcd', created_at: '2026-11-01T12:00:00.000Z',
    valid_until: '2026-11-01T12:00:30.000Z', status: 'PLAN_VALID', reason: 'CHEAPEST_BELOW_CAP',
    ev_state: 'CHARGING', observer_mode: 'NODE_RED_SHADOW', control_owner: 'EXTERNAL_OR_NONE',
    planning_quality: 'PRICE_ONLY_CONSERVATIVE', forecast_quality: 'unavailable',
    window_id: '2026-11-02@07:00[Europe/Berlin]', deadline: '2026-11-02T06:00:00.000Z',
    target_kwh: 10, delivered_kwh: 8.275, remaining_kwh: 1.725, planned_kwh: 1.725,
    missing_kwh: 0, total_cost_eur: 0.213, next_start: '2026-11-01T12:00:00.000Z',
    next_end: '2026-11-01T12:15:00.000Z', planned_pv_kwh: 0, planned_grid_kwh: 1.725,
    planned_battery_kwh: 0, planned_battery_export_kwh: 0, ess_action: 'ESS_NORMAL',
    cycles: [{ start: '2026-11-01T12:00:00.000Z', end: '2026-11-01T12:15:00.000Z',
      price_eur_per_kwh: 0.123457, current_a: 10, power_kw: 6.9, energy_kwh: 1.725,
      cost_eur: 0.213, ev_action: 'EV_GRID_CHEAP', energy_source: 'GRID_CHEAP',
      ess_action: 'ESS_NORMAL', reason: 'CHEAPEST_BELOW_CAP' }],
  });
});

test('presentation rounding never changes planning inputs and preserves negative prices', () => {
  const before = structuredClone(input);
  buildStatusPayload(input);
  buildPlanPayload(plan);
  assert.deepEqual(input, before);
  assert.equal(buildStatusPayload({ ...input, tariff: { ...tariff, currentPrice: -0.123456789 } }).current_price_eur_per_kwh, -0.123457);
  assert.equal(plan.cycles[0].endMs, NOW + 900_000.125);
  assert.equal(buildPlanPayload({ ...plan, targetKwh: NaN }).target_kwh, null);
});

test('plan preserves all cycles up to 144 and rejects oversized lists instead of hiding cycles', () => {
  const cycles = Array.from({ length: 144 }, (_, i) => ({ ...cycle,
    startMs: NOW + i * 900_000, endMs: NOW + (i + 1) * 900_000 }));
  const payload = buildPlanPayload({ ...plan, cycles });
  assert.equal(payload.cycles.length, 144);
  assert.equal(payload.cycles[143].start, '2026-11-02T23:45:00.000Z');
  assert.throws(() => buildPlanPayload({ ...plan, cycles: [...cycles, cycle] }), /cycles/i);
  assert.deepEqual(buildPlanPayload(null).cycles, []);
});

test('events allow only fixed codes and bounded plan identifiers with ISO timestamps', () => {
  for (const code of ['STARTUP', 'PLAN_CHANGED', 'PLAN_INVALID', 'TELEMETRY_INVALID',
    'TELEMETRY_STALE', 'PRICE_INVALID', 'PRICE_STALE', 'SESSION_LEDGER_INVALID']) {
    assert.deepEqual(buildEventPayload({ code, atMs: NOW, planId: plan.planId,
      message: 'Bearer token-value', error: new Error('serial-number') }), {
      schema_version: 1, code, at: '2026-11-01T12:00:00.000Z', plan_id: 'fnv1a-1234abcd',
    });
  }
  assert.deepEqual(buildEventPayload({ code: 'STARTUP', atMs: NOW }), {
    schema_version: 1, code: 'STARTUP', at: '2026-11-01T12:00:00.000Z', plan_id: null });
  assert.equal(buildEventPayload({ code: 'STARTUP', atMs: NOW, planId: 'home-id' }).plan_id, null);
  for (const code of ['Bearer token-value', 'toString', 'constructor', null, {}]) {
    assert.throws(() => buildEventPayload({ code, atMs: NOW }), /event code/i);
  }
  for (const atMs of [NaN, -1, 'token-value', 9e15]) {
    assert.throws(() => buildEventPayload({ code: 'STARTUP', atMs }), /time/i);
  }
});
