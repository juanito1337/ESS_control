import test from 'node:test';
import assert from 'node:assert/strict';
import { PRODUCT_RULES, DEFAULT_LOCAL_CONFIG, validateShadowConfig } from '../src/ess-shadow/config.mjs';
import { EVCS_MODE, EVCS_STATUS, normalizeTelemetry } from '../src/ess-shadow/telemetry.mjs';

const NOW = 1_800_000_000_000;
const localConfig = {
  evPhases: 3, evPhaseIndexes: [0, 1, 2], gridConnectionLimitKw: 20,
  gridReserveKw: 2, gridPhaseLimitA: [32, 32, 32], gridPhaseReserveA: [2, 2, 2],
};
const validConfig = { ...DEFAULT_LOCAL_CONFIG, ...localConfig };
function disconnectedSamples(observedAtMs = NOW) {
  return Object.fromEntries(Object.entries({
    soc: 65, minSoc: 20, evStatus: 0, evMode: 0, evSetCurrent: 6,
    evMaxCurrent: 16, evCurrent: 0, evPower: 0, evL1Power: 0, evL2Power: 0,
    evL3Power: 0, evSessionEnergy: 0, evSessionTime: 0,
  }).map(([key, value]) => [key, { value, observedAtMs }]));
}
function changedSample(key, value) {
  return { ...disconnectedSamples(), [key]: { value, observedAtMs: NOW } };
}

// These cases catch accidental readiness, unsafe bounds, secret reflection and aliasing.
test('default local configuration is incomplete but never contains credentials', () => {
  const result = validateShadowConfig({});
  assert.equal(result.ready, false);
  assert.deepEqual(result.errors, ['EV_PHASES_REQUIRED', 'EV_PHASE_INDEXES_REQUIRED',
    'GRID_LIMIT_REQUIRED', 'GRID_RESERVE_REQUIRED',
    'GRID_PHASE_LIMIT_REQUIRED', 'GRID_PHASE_RESERVE_REQUIRED']);
  assert.equal(/token|password|authorization/i.test(JSON.stringify(result.config)), false);
});

test('product rules and defaults are immutable safety boundaries', () => {
  assert.deepEqual(PRODUCT_RULES, {
    timezone: 'Europe/Berlin', targetKwh: 10, departureHour: 7, departureMinute: 0,
    departureWeekdays: [1, 2, 3, 4, 5], maxPriceEurPerKwh: 0.30,
    minCurrentA: 6, maxCurrentA: 16, maxPowerKw: 11, nominalVoltageV: 230,
  });
  assert.throws(() => { PRODUCT_RULES.departureWeekdays.push(6); }, TypeError);
  assert.throws(() => { PRODUCT_RULES.maxCurrentA = 32; }, TypeError);
  assert.equal(DEFAULT_LOCAL_CONFIG.sessionFilePrefix, '/data/home/nodered/.node-red/ess-shadow-session');
  assert.equal(DEFAULT_LOCAL_CONFIG.mqttTopicPrefix, 'ess_control/cerbo');
});

test('one- and three-phase sites accept explicit safe limits without input aliases', () => {
  for (const phases of [[2], [0, 1, 2]]) {
    const raw = { ...localConfig, evPhases: phases.length, evPhaseIndexes: phases,
      maxTelemetryAgeSeconds: 10, maxPriceAgeSeconds: 60 };
    const result = validateShadowConfig(raw);
    assert.equal(result.ready, true);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.config.evPhaseIndexes, phases);
    assert.notEqual(result.config.evPhaseIndexes, phases);
    assert.notEqual(result.config.gridPhaseLimitA, raw.gridPhaseLimitA);
    assert.equal(result.config.maxTelemetryAgeSeconds, 10);
  }
});

test('invalid site limits fail closed with fixed codes', () => {
  const cases = [
    ['evPhases', 2, 'EV_PHASES_INVALID'],
    ['evPhaseIndexes', [0, 0, 2], 'EV_PHASE_INDEXES_INVALID'],
    ['evPhaseIndexes', [0, 1, 3], 'EV_PHASE_INDEXES_INVALID'],
    ['evPhaseIndexes', [0], 'EV_PHASE_INDEXES_INVALID'],
    ['gridConnectionLimitKw', 0, 'GRID_LIMIT_INVALID'],
    ['gridConnectionLimitKw', Infinity, 'GRID_LIMIT_INVALID'],
    ['gridReserveKw', -1, 'GRID_RESERVE_INVALID'],
    ['gridReserveKw', 20, 'GRID_RESERVE_INVALID'],
    ['gridPhaseLimitA', [32, 32], 'GRID_PHASE_LIMIT_INVALID'],
    ['gridPhaseLimitA', [32, NaN, 32], 'GRID_PHASE_LIMIT_INVALID'],
    ['gridPhaseLimitA', [32, 0, 32], 'GRID_PHASE_LIMIT_INVALID'],
    ['gridPhaseReserveA', [0, 32, 0], 'GRID_PHASE_RESERVE_INVALID'],
    ['gridPhaseReserveA', [0, -1, 0], 'GRID_PHASE_RESERVE_INVALID'],
    ['gridPhaseReserveA', '2,2,2', 'GRID_PHASE_RESERVE_INVALID'],
    ['maxTelemetryAgeSeconds', 31, 'TELEMETRY_AGE_INVALID'],
    ['maxTelemetryAgeSeconds', 0, 'TELEMETRY_AGE_INVALID'],
    ['maxPriceAgeSeconds', 601, 'PRICE_AGE_INVALID'],
    ['maxPriceAgeSeconds', NaN, 'PRICE_AGE_INVALID'],
  ];
  for (const [key, value, error] of cases) {
    const result = validateShadowConfig({ ...localConfig, [key]: value });
    assert.equal(result.ready, false, key);
    assert.ok(result.errors.includes(error), `${key}: ${result.errors}`);
  }
});

test('only canonical session prefixes in the Node-RED directory are allowed', () => {
  for (const sessionFilePrefix of ['/tmp/session', '/data/session',
    '/data/home/nodered/.node-red/../session', '/data/home/nodered/.node-red/',
    '/data/home/nodered/.node-red//session', '/data/home/nodered/.node-red/session\n']) {
    assert.deepEqual(validateShadowConfig({ ...localConfig, sessionFilePrefix }).errors, ['SESSION_PREFIX_INVALID']);
  }
  assert.equal(validateShadowConfig({ ...localConfig,
    sessionFilePrefix: '/data/home/nodered/.node-red/custom-session' }).ready, true);
});

test('unknown keys, product overrides and credentials are rejected without reflection', () => {
  const secret = 'do-not-reflect-this-secret';
  for (const key of ['token', 'password', 'Authorization', 'credentials', 'unknown',
    'maxCurrentA', 'maxPowerKw', 'maxPriceEurPerKwh']) {
    const result = validateShadowConfig({ ...localConfig, [key]: secret });
    assert.equal(result.ready, false);
    assert.deepEqual(result.errors, ['CONFIG_KEY_NOT_ALLOWED']);
    assert.equal(JSON.stringify(result).includes(secret), false);
    assert.equal(Object.hasOwn(result.config, key), false);
  }
  assert.deepEqual(validateShadowConfig({ ...localConfig, mqttTopicPrefix: secret }).errors, ['MQTT_PREFIX_INVALID']);
  assert.deepEqual(validateShadowConfig(null).errors.slice(0, 1), ['CONFIG_INVALID']);
});

// These tests catch stale acceptance, unit mistakes, unrecognized states and unsafe numeric values.
test('fresh disconnected EVCS telemetry is valid and never implies a start', () => {
  const snapshot = normalizeTelemetry(disconnectedSamples(), NOW, validConfig);
  assert.deepEqual(snapshot, {
    ok: true, errors: [], observedAtMs: NOW, maxAgeMs: 0,
    system: { soc: 65, minSoc: 20 }, evcs: {
      state: 'DISCONNECTED', connected: false, charging: false, mode: 'MANUAL',
      setCurrentA: 6, maxCurrentA: 16, currentA: 0, powerKw: 0,
      phasePowerKw: [0, 0, 0], sessionEnergyKwh: 0, sessionTimeSeconds: 0,
    },
  });
});

test('watts become kW while energy remains kWh and time remains seconds', () => {
  const samples = disconnectedSamples();
  for (const [key, value] of Object.entries({ evStatus: 2, evMode: 1, evCurrent: 10,
    evPower: 6900, evL1Power: 2300, evL2Power: 2300, evL3Power: 2300,
    evSessionEnergy: 3.45, evSessionTime: 1800 })) samples[key].value = value;
  samples.soc.observedAtMs = NOW - 1234;
  const snapshot = normalizeTelemetry(samples, NOW, validConfig);
  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.observedAtMs, NOW - 1234);
  assert.equal(snapshot.maxAgeMs, 1234);
  assert.equal(snapshot.evcs.powerKw, 6.9);
  assert.deepEqual(snapshot.evcs.phasePowerKw, [2.3, 2.3, 2.3]);
  assert.equal(snapshot.evcs.sessionEnergyKwh, 3.45);
  assert.equal(snapshot.evcs.sessionTimeSeconds, 1800);
  assert.equal(snapshot.evcs.mode, 'AUTO');
  assert.equal(snapshot.evcs.charging, true);
  assert.equal(snapshot.evcs.connected, true);
});

test('stale or future-dated required samples fail closed', () => {
  const staleSamples = disconnectedSamples(NOW - 30_001);
  const futureSamples = disconnectedSamples(NOW + 1);
  assert.deepEqual(normalizeTelemetry(staleSamples, NOW, validConfig).errors, ['TELEMETRY_STALE']);
  assert.deepEqual(normalizeTelemetry(futureSamples, NOW, validConfig).errors, ['TELEMETRY_TIME_INVALID']);
  assert.equal(normalizeTelemetry(disconnectedSamples(NOW - 30_000), NOW, validConfig).ok, true);
  assert.deepEqual(normalizeTelemetry(disconnectedSamples(NOW - 10_001), NOW,
    { ...validConfig, maxTelemetryAgeSeconds: 10 }).errors, ['TELEMETRY_STALE']);
});

test('every required sample must be present and carry a valid timestamp', () => {
  for (const key of Object.keys(disconnectedSamples())) {
    const missing = disconnectedSamples();
    delete missing[key];
    assert.equal(normalizeTelemetry(missing, NOW, validConfig).ok, false, key);
    const invalid = disconnectedSamples();
    invalid[key].observedAtMs = NaN;
    assert.deepEqual(normalizeTelemetry(invalid, NOW, validConfig).errors, ['TELEMETRY_TIME_INVALID'], key);
    const stale = disconnectedSamples();
    stale[key].observedAtMs -= 30_001;
    assert.deepEqual(normalizeTelemetry(stale, NOW, validConfig).errors, ['TELEMETRY_STALE'], key);
  }
  assert.deepEqual(normalizeTelemetry(disconnectedSamples(), Infinity, validConfig).errors, ['TELEMETRY_TIME_INVALID']);
  assert.equal(normalizeTelemetry(null, NOW, validConfig).ok, false);
});

test('non-finite required values cannot escape into normalized output', () => {
  for (const key of Object.keys(disconnectedSamples())) {
    for (const value of [NaN, Infinity, -Infinity, '0', null]) {
      const snapshot = normalizeTelemetry(changedSample(key, value), NOW, validConfig);
      assert.equal(snapshot.ok, false, key);
      assert.ok(snapshot.errors.length > 0, key);
      assert.equal(JSON.stringify(snapshot).includes('Infinity'), false);
    }
  }
});

test('negative energy, duration, current or power and out-of-range SoC fail closed', () => {
  for (const [key, value] of [['soc', -1], ['soc', 101], ['minSoc', -1], ['minSoc', 101],
    ['evSetCurrent', -1], ['evMaxCurrent', -1], ['evCurrent', -1], ['evPower', -1],
    ['evL1Power', -1], ['evL2Power', -1], ['evL3Power', -1],
    ['evSessionEnergy', -1], ['evSessionTime', -1]]) {
    assert.deepEqual(normalizeTelemetry(changedSample(key, value), NOW, validConfig).errors,
      ['TELEMETRY_VALUE_INVALID'], key);
  }
});

test('requested and measured currents cannot exceed the observed EVCS maximum', () => {
  for (const key of ['evSetCurrent', 'evCurrent']) {
    assert.deepEqual(normalizeTelemetry(changedSample(key, 17), NOW, validConfig).errors,
      ['TELEMETRY_VALUE_INVALID']);
  }
});

test('known ready, charged and blocked states have explicit planning semantics', () => {
  for (const [status, state] of [[1, 'CONNECTED'], [2, 'CHARGING'], [3, 'CHARGED'],
    [4, 'WAITING_FOR_SUN'], [6, 'WAITING_FOR_START'], [20, 'CHARGING_LIMIT'],
    [5, 'BLOCKED_OR_TRANSITIONAL'], [7, 'BLOCKED_OR_TRANSITIONAL'],
    [21, 'BLOCKED_OR_TRANSITIONAL'], [22, 'BLOCKED_OR_TRANSITIONAL'],
    [23, 'BLOCKED_OR_TRANSITIONAL'], [24, 'BLOCKED_OR_TRANSITIONAL']]) {
    const snapshot = normalizeTelemetry(changedSample('evStatus', status), NOW, validConfig);
    assert.equal(snapshot.ok, true, status);
    assert.equal(snapshot.evcs.state, state, status);
    assert.equal(snapshot.evcs.connected, true, status);
    assert.equal(snapshot.evcs.charging, status === 2, status);
  }
});

test('fault, reserved, unknown and non-integer EVCS statuses cannot be planned', () => {
  for (const status of [8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, -1, 25, 999, 1.5]) {
    const snapshot = normalizeTelemetry(changedSample('evStatus', status), NOW, validConfig);
    assert.deepEqual(snapshot.errors, ['EV_STATUS_INVALID'], status);
    assert.equal(snapshot.ok, false);
    assert.equal(snapshot.evcs.state, 'INVALID');
    assert.equal(snapshot.evcs.connected, false);
  }
});

test('only the three installed EVCS modes normalize', () => {
  for (const [mode, expected] of [[0, 'MANUAL'], [1, 'AUTO'], [2, 'SCHEDULE']]) {
    assert.equal(normalizeTelemetry(changedSample('evMode', mode), NOW, validConfig).evcs.mode, expected);
  }
  for (const mode of [-1, 3, 0.5, 'AUTO']) {
    assert.deepEqual(normalizeTelemetry(changedSample('evMode', mode), NOW, validConfig).errors, ['EV_MODE_INVALID']);
  }
  assert.equal(EVCS_MODE[2], 'SCHEDULE');
  assert.equal(EVCS_STATUS[8], 'GROUND_TEST_ERROR');
  assert.equal(EVCS_STATUS[15], 'RESERVED');
  assert.equal(EVCS_STATUS[24], 'STOP_CHARGING');
  assert.ok(Object.isFrozen(EVCS_MODE));
  assert.ok(Object.isFrozen(EVCS_STATUS));
});

test('telemetry rejects incomplete configuration and never reflects supplied secrets', () => {
  assert.deepEqual(normalizeTelemetry(disconnectedSamples(), NOW,
    DEFAULT_LOCAL_CONFIG).errors, ['TELEMETRY_CONFIG_INVALID']);
  const secret = 'sample-secret-not-for-output';
  const samples = changedSample('soc', secret);
  samples.authorization = { value: secret, observedAtMs: NOW };
  samples.evStatus.value = secret;
  const before = structuredClone(samples);
  const snapshot = normalizeTelemetry(samples, NOW, validConfig);
  assert.equal(JSON.stringify(snapshot).includes(secret), false);
  assert.deepEqual(samples, before);
  assert.deepEqual(snapshot.errors, ['TELEMETRY_VALUE_INVALID', 'EV_STATUS_INVALID']);
});
