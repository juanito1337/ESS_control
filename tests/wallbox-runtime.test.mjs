import assert from 'node:assert/strict';
import test from 'node:test';
import { encodeWallboxSlot } from '../src/wallbox-test/sources.mjs';
import { handleWallboxMessage } from '../src/wallbox-test/runtime.mjs';

const now = Date.parse('2026-11-11T00:00:00.000Z');
const local = { enabled: true, gridLimitW: 20000, phaseLimitsA: [24, 24, 24], durationSeconds: 60 };
const values = { mode: 0, startStop: 0, status: 6, setCurrent: 16, maxCurrent: 16, evCurrent: 0,
  evPower: 0, gridPower: 2000, gridL1: 3, gridL2: 3, gridL3: 3, soc: 40, minSoc: 24 };
const iso = offset => new Date(now + offset).toISOString();

function makeHarness(config = local) {
  const map = new Map();
  const context = { get: key => map.get(key), set: (key, value) => map.set(key, value) };
  let status;
  const send = (msg, elapsed = 0) => handleWallboxMessage(msg, context, {
    status: value => { status = value.text; },
  }, config, now + elapsed) ?? [null, null, null, null, null];
  const boot = (pending = null) => {
    const [a, b] = send({ topic: 'TICK' })[0];
    send(pending ? { ...a, payload: Buffer.from(pending) } : { ...a, error: { code: 'ENOENT' } });
    send({ ...b, error: { code: 'ENOENT' } });
  };
  const prepare = () => {
    for (const [key, value] of Object.entries(values)) send({ topic: 'SAMPLE', key, value }, 1_000);
    send({ topic: 'ess_control/cerbo/status', payload: { schema_version: 1, control_owner: 'EXTERNAL_OR_NONE',
      observed_at: iso(1_000), tariff_reason: 'OK', current_price_eur_per_kwh: 0.25, price_age_s: 2,
      ev_max_price_eur_per_kwh: 0.3,
      price_horizon: { start: iso(3_600_000), interval_minutes: 60, valid_until: iso(600_000) },
    } }, 1_000);
  };
  return { send, boot, prepare, status: () => status };
}

test('the real adapter correlates saved bytes and emits only a numeric wallbox payload', () => {
  const { send, boot, prepare } = makeHarness();
  boot();
  prepare();
  assert.equal(send({ topic: 'ARM' }, 2_000)[3], null);
  const [, save, current, start] = send({ topic: 'START', payload: 1, path: '/Mode' }, 3_000);
  assert.equal(current, null);
  assert.equal(start, null);
  assert.match(save.filename, /ess-wallbox-test-a\.json$/);
  assert.equal(send({ ...save, filename: '/another/file' }, 3_010)[0], null);
  const read = send(save, 3_020)[0];
  assert.equal(read.filename, save.filename);
  assert.equal(send({ ...read, wallboxIo: { ...read.wallboxIo, token: 'old' }, payload: Buffer.from(save.payload) }, 3_030)[2], null);
  assert.deepEqual(send({ ...read, payload: Buffer.from(save.payload) }, 3_040).slice(2, 4), [{ payload: 6 }, null]);
  assert.equal(send({ ...read, payload: Buffer.from(save.payload) }, 3_050)[2], null);
  const afterReadback = send({ topic: 'SAMPLE', key: 'setCurrent', value: 6 }, 3_100);
  assert.deepEqual(afterReadback[3], { payload: 1 });
});

test('a pending journal boots locked and a truncated readback cannot energize the wallbox', () => {
  const pending = makeHarness();
  pending.boot(encodeWallboxSlot(1, { schema: 1, baselineA: 16 }));
  pending.prepare();
  assert.match(pending.status(), /RECOVERY/);
  assert.deepEqual(pending.send({ topic: 'START' }, 2_000).slice(1, 4), [null, null, null]);

  const h = makeHarness();
  h.boot();
  h.prepare();
  h.send({ topic: 'ARM' }, 2_000);
  const save = h.send({ topic: 'START' }, 3_000)[1];
  const read = h.send(save, 3_020)[0];
  assert.deepEqual(h.send({ ...read, payload: Buffer.from('{') }, 3_040).slice(1, 4), [null, null, null]);
  assert.deepEqual(h.send({ topic: 'START' }, 4_000).slice(1, 4), [null, null, null]);
});

const limitTrips = [
  { key: 'maxCurrent', value: 5, trigger: 'MAX_CURRENT_BELOW_SETPOINT', field: 'max_current_a' },
  { key: 'evCurrent', value: 6.7, trigger: 'CURRENT_ABOVE_TEST_LIMIT', field: 'current_a' },
];

function beginCharging(h) {
  const sample = (key, value, elapsed) => h.send({ topic: 'SAMPLE', key, value }, elapsed);
  h.boot();
  h.prepare();
  h.send({ topic: 'ARM' }, 2_000);
  const save = h.send({ topic: 'START' }, 3_000)[1];
  const read = h.send(save, 3_020)[0];
  assert.deepEqual(h.send({ ...read, payload: Buffer.from(save.payload) }, 3_040)[2], { payload: 6 });
  assert.deepEqual(sample('setCurrent', 6, 3_100)[3], { payload: 1 });
  sample('startStop', 1, 3_200);
  sample('status', 2, 3_250);
  sample('evCurrent', 6, 3_300);
  return sample;
}

function startCharging(h) {
  const sample = beginCharging(h);
  const running = sample('evPower', 4_110, 3_400)[4].payload;
  assert.equal(running.phase, 'RUNNING');
  return sample;
}

test('with grid headroom, 5108 W confirms charging at the reported 6 A without stopping the test', () => {
  const h = makeHarness();
  const sample = beginCharging(h);

  assert.deepEqual(sample('evPower', 50, 3_350).slice(2), [null, null, null]);
  assert.match(h.status(), /^STARTING:/);

  const [, , current, stop, debug] = sample('evPower', 5_108, 3_400);
  assert.equal(current, null);
  assert.equal(stop, null);
  assert.equal(debug?.payload.phase, 'RUNNING');
  assert.deepEqual(h.send({ topic: 'TICK' }, 3_500).slice(2), [null, null, null]);
  assert.match(h.status(), /^RUNNING:/);
});

for (const { key, value, trigger, field } of limitTrips) {
  test(`a running wallbox reports and preserves the measured ${trigger} trip`, () => {
    const h = makeHarness();
    const sample = startCharging(h);

    const [, , currentCommand, stopCommand, debug] = sample(key, value, 3_500);
    assert.equal(currentCommand, null);
    assert.deepEqual(stopCommand, { payload: 0 });
    assert.equal(debug.payload.phase, 'STOPPING');
    assert.equal(debug.payload.reason, 'WALLBOX_TEST_LIMIT');
    const trip = {
      at_ms: now + 3_500, trigger, max_current_a: 16, set_current_a: 6, current_a: 6, power_w: 4_110,
      [field]: value,
    };
    assert.deepEqual(debug.payload.limit_trip, trip);

    // Later stopped values must not overwrite the diagnostic from the trip.
    for (const [sampleKey, idleValue] of Object.entries({ ...values, setCurrent: 6 })) {
      sample(sampleKey, idleValue, 4_000);
    }
    const [, , restoreCommand, , restoring] = h.send({ topic: 'TICK' }, 12_000);
    assert.deepEqual(restoreCommand, { payload: 16 });
    assert.equal(restoring.payload.phase, 'RESTORING');
    assert.deepEqual(restoring.payload.limit_trip, trip);

    const clear = sample('setCurrent', 16, 12_100)[1];
    const clearedRead = h.send(clear, 12_120)[0];
    const idle = h.send({ ...clearedRead, payload: Buffer.from(clear.payload) }, 12_140)[4].payload;
    assert.equal(idle.phase, 'IDLE');
    assert.deepEqual(idle.limit_trip, trip);

    const armed = h.send({ topic: 'ARM' }, 12_150)[4].payload;
    assert.equal(armed.phase, 'ARMED');
    assert.equal(Object.hasOwn(armed, 'limit_trip'), false);
  });
}

test('a current-limit trip reports fresh phase powers and their difference from the total', () => {
  const sample = startCharging(makeHarness());
  for (const [key, power] of Object.entries({ evL1Power: 1000, evL2Power: 1100, evL3Power: 1200 })) {
    assert.deepEqual(sample(key, power, 3_450).slice(1, 4), [null, null, null]);
  }
  const [, , , stop, debug] = sample('evCurrent', 6.7, 3_500);
  assert.deepEqual(stop, { payload: 0 });
  assert.equal(debug.payload.reason, 'WALLBOX_TEST_LIMIT');
  assert.equal(debug.payload.limit_trip.trigger, 'CURRENT_ABOVE_TEST_LIMIT');
  assert.deepEqual(debug.payload.limit_trip.phase_power_w, {
    l1: 1000, l2: 1100, l3: 1200, sum: 3300, delta_from_total: 810,
  });
});

for (const freshPhase of [true, false]) {
  test(`a trip ${freshPhase ? 'reports only fresh' : 'omits fully stale'} optional phase powers`, () => {
    const sample = startCharging(makeHarness());
    sample('evL1Power', 1000, 3_450);
    // Refresh every mandatory input while we let the first phase sample expire.
    const charging = { ...values, setCurrent: 6, startStop: 1, status: 2, evCurrent: 6, evPower: 4110 };
    for (const [key, value] of Object.entries(charging)) {
      assert.deepEqual(sample(key, value, 12_000).slice(1, 4), [null, null, null]);
    }
    if (freshPhase) sample('evL2Power', 1100, 15_000);
    const [, , , stop, debug] = sample('evCurrent', 6.7, 15_500);
    assert.deepEqual(stop, { payload: 0 });
    assert.equal(debug.payload.reason, 'WALLBOX_TEST_LIMIT');
    if (freshPhase) {
      assert.deepEqual(debug.payload.limit_trip.phase_power_w, {
        l1: null, l2: 1100, l3: null, sum: null, delta_from_total: null,
      });
    } else {
      assert.equal(Object.hasOwn(debug.payload.limit_trip, 'phase_power_w'), false);
    }
  });
}
