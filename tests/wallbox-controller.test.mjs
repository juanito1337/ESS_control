import assert from 'node:assert/strict';
import test from 'node:test';

import { createWallboxState, transitionWallbox } from '../src/wallbox-test/controller.mjs';

const config = { enabled: true, gridLimitW: 20_000, phaseLimitsA: [35, 35, 35], durationSeconds: 60 };
const base = 1_800_000_000_000;
const record = { schema: 1, baselineA: 16 };
const price = { eurPerKwh: 0.25, maxEurPerKwh: 0.30, endMs: base + 110_000, expiresMs: base + 120_000 };
const idle = { mode: 0, startStop: 0, status: 6, setCurrent: 16, maxCurrent: 32, evCurrent: 0,
  evPower: 0, gridPower: 2000, gridL1: 3, gridL2: 5, gridL3: 4, soc: 26, minSoc: 24 };

function fixture(initialConfig = config) {
  let state = createWallboxState();
  const advance = (type, ms, details = {}) => {
    const result = transitionWallbox(state, { type, ...details }, initialConfig, base + ms);
    state = result.state;
    return result.action;
  };
  const sample = (values, ms) => Object.entries(values)
    .map(([key, value]) => advance('SAMPLE', ms, { key, value })).filter(Boolean);
  const ready = (values = idle, currentPrice = price) => {
    assert.equal(advance('BOOT_RESULT', 1, { valid: true, record: null }), null);
    assert.deepEqual(sample(values, 20), []);
    assert.equal(advance('PRICE', 30, { price: currentPrice }), null);
  };
  return { advance, sample, ready, state: () => state };
}

const command = (field, value) => ({ kind: 'write', field, value });

function startTest(f, currentPrice = price) {
  f.ready(idle, currentPrice);
  assert.equal(f.advance('ARM', 40), null);
  assert.deepEqual(f.advance('START', 50), { kind: 'save', record });
  assert.deepEqual(f.advance('JOURNAL_OK', 100), command('setCurrent', 6));
  assert.deepEqual(f.sample({ setCurrent: 6 }, 200), [command('startStop', 1)]);
}

function confirmCharging(f) {
  assert.deepEqual(f.sample({ startStop: 1, status: 2, evCurrent: 6, evPower: 4110 }, 300), []);
  assert.equal(f.state().phase, 'RUNNING');
}

test('plug-in, boot, ticks and START alone cannot write; a pending journal cannot start', () => {
  const f = fixture();
  f.ready();
  assert.equal(f.advance('START', 50), null);
  assert.equal(f.advance('TICK', 60), null);
  assert.equal(f.advance('ARM', 70), null);
  assert.deepEqual(f.advance('START', 80), { kind: 'save', record });
  assert.equal(f.advance('TICK', 90), null);
  assert.equal(f.advance('START', 95), null);
  assert.equal(f.state().phase, 'SAVING');
});

test('persists the baseline, waits for set-current and start readback, then stops and restores', () => {
  const f = fixture();
  startTest(f);
  confirmCharging(f);
  assert.deepEqual(f.advance('STOP', 400), command('startStop', 0));
  assert.deepEqual(f.sample({ startStop: 0, status: 24, evCurrent: 0, evPower: 0 }, 500), []);
  assert.equal(f.advance('TICK', 8500), null, 'never restore while the station reports stopping');
  assert.deepEqual(f.sample({ ...idle, setCurrent: 6 }, 8700), []);
  assert.deepEqual(f.sample({ ...idle, setCurrent: 6 }, 13000), []);
  assert.deepEqual(f.advance('TICK', 16700), command('setCurrent', 16));
  assert.deepEqual(f.sample({ setCurrent: 16 }, 17000), [{ kind: 'clear' }]);
  assert.equal(f.advance('JOURNAL_OK', 17100), null);
  assert.equal(f.state().phase, 'IDLE');
});

test('charging feedback can confirm startup after 12 seconds with fresh telemetry', () => {
  const f = fixture();
  startTest(f);
  const pending = { ...idle, setCurrent: 6, startStop: 1, status: 21 };
  assert.deepEqual(f.sample(pending, 6_200), []);
  assert.deepEqual(f.sample(pending, 12_199), []);
  assert.deepEqual(f.sample({ status: 2, evCurrent: 6, evPower: 4_110 }, 15_200), []);
  assert.equal(f.state().phase, 'RUNNING');
});

test('unconfirmed charging emits a stop at 20 seconds despite fresh telemetry', () => {
  const f = fixture();
  startTest(f);
  const pending = { ...idle, setCurrent: 6, startStop: 1, status: 21 };
  for (const at of [6_200, 12_199, 18_200]) assert.deepEqual(f.sample(pending, at), []);
  assert.equal(f.advance('TICK', 20_199), null);
  assert.equal(f.state().phase, 'STARTING');
  assert.deepEqual(f.advance('TICK', 20_200), command('startStop', 0));
  assert.equal(f.state().phase, 'STOPPING');
  assert.equal(f.state().reason, 'CHARGING_NOT_CONFIRMED');
});

test('waiting for the 6 A setpoint readback still times out at 12 seconds', () => {
  const f = fixture();
  f.ready();
  assert.equal(f.advance('ARM', 40), null);
  assert.deepEqual(f.advance('START', 50), { kind: 'save', record });
  assert.deepEqual(f.advance('JOURNAL_OK', 100), command('setCurrent', 6));
  assert.deepEqual(f.sample(idle, 6_100), []);
  assert.equal(f.advance('TICK', 12_099), null);
  assert.equal(f.state().phase, 'SETTING_CURRENT');
  assert.equal(f.advance('TICK', 12_100), null);
  assert.equal(f.state().phase, 'STOPPING');
  assert.equal(f.state().reason, 'TEST_CURRENT_NOT_CONFIRMED');
});

test('headroom is checked on each phase and export is not credited for start', () => {
  const f = fixture();
  f.ready({ ...idle, gridPower: -18_000, gridL2: -30 });
  assert.equal(f.advance('ARM', 40), null);
  assert.equal(f.state().phase, 'IDLE');
  assert.equal(f.advance('START', 50), null);
});

test('price becoming unavailable while the journal is written prevents all hardware writes', () => {
  const f = fixture();
  f.ready();
  assert.equal(f.advance('ARM', 40), null);
  assert.deepEqual(f.advance('START', 50), { kind: 'save', record });
  assert.equal(f.advance('PRICE', 60, { price: null }), null);
  assert.deepEqual(f.advance('JOURNAL_OK', 100), { kind: 'clear' });
});

test('an external setpoint change while saving cancels the prepared start even after it returns', () => {
  const f = fixture();
  f.ready();
  assert.equal(f.advance('ARM', 40), null);
  assert.deepEqual(f.advance('START', 50), { kind: 'save', record });
  assert.deepEqual(f.sample({ setCurrent: 18 }, 60), []);
  assert.deepEqual(f.sample({ setCurrent: 16 }, 70), []);
  assert.deepEqual(f.advance('JOURNAL_OK', 100), { kind: 'clear' });
  assert.equal(f.state().reason, 'EXTERNAL_CURRENT');
});

test('price cutoff, stale measured input and live grid overload issue a stop', async t => {
  await t.test('price cutoff', () => {
    const f = fixture();
    startTest(f);
    confirmCharging(f);
    assert.equal(f.advance('PRICE', 310, { price: { ...price, endMs: base + 5400 } }), null);
    assert.deepEqual(f.advance('TICK', 400), command('startStop', 0));
  });
  await t.test('stale measured input', () => {
    const f = fixture();
    startTest(f);
    confirmCharging(f);
    assert.deepEqual(f.advance('TICK', 12_301), command('startStop', 0));
  });
  await t.test('live grid overload', () => {
    const f = fixture();
    startTest(f);
    confirmCharging(f);
    assert.deepEqual(f.sample({ gridPower: 20_001 }, 400), [command('startStop', 0)]);
  });
});

test('an external current change can stop a test but is never overwritten', () => {
  const f = fixture();
  startTest(f);
  confirmCharging(f);
  assert.deepEqual(f.sample({ setCurrent: 11 }, 500), [command('startStop', 0)]);
  assert.deepEqual(f.sample({ ...idle, setCurrent: 11 }, 1000), []);
  assert.equal(f.advance('TICK', 9000), null);
  assert.equal(f.state().phase, 'RECOVERY');
});

test('a STOP before charge acknowledgement requires a quiet interval and handles a late start', () => {
  const f = fixture();
  startTest(f);
  assert.deepEqual(f.advance('STOP', 210), command('startStop', 0));
  assert.deepEqual(f.sample({ ...idle, setCurrent: 6 }, 300), []);
  assert.equal(f.advance('TICK', 7000), null);
  assert.deepEqual(f.sample({ startStop: 1 }, 7100), [command('startStop', 0)]);
  assert.deepEqual(f.sample({ status: 21, evCurrent: 1, evPower: 100 }, 7200), []);
  assert.equal(f.advance('TICK', 9000), null);
  assert.deepEqual(f.sample({ ...idle, setCurrent: 6 }, 9900), []);
  assert.deepEqual(f.sample({ ...idle, setCurrent: 6 }, 15000), []);
  assert.deepEqual(f.advance('TICK', 17900), command('setCurrent', 16));
});

test('boot recovery never starts charging and needs observed idle and original setpoint before clear', () => {
  const f = fixture({ ...config, enabled: false });
  assert.equal(f.advance('BOOT_RESULT', 1, { valid: true, record }), null);
  assert.equal(f.state().phase, 'RECOVERY');
  assert.deepEqual(f.sample({ ...idle, setCurrent: 6 }, 20), []);
  assert.equal(f.advance('ACK_RECOVERY', 25), null);
  assert.equal(f.advance('START', 30), null);
  assert.deepEqual(f.sample({ setCurrent: 16 }, 50), []);
  assert.deepEqual(f.advance('ACK_RECOVERY', 60), { kind: 'clear' });
});

test('a fresh cheaper slot cannot extend a run into the stop margin of its original tariff window', () => {
  const f = fixture();
  startTest(f, { ...price, endMs: base + 5400 });
  confirmCharging(f);
  assert.deepEqual(f.advance('PRICE', 400, { price: { ...price, eurPerKwh: 0.20 } }), command('startStop', 0));
});

test('a connection error invalidates observed idle before restoration', () => {
  const f = fixture();
  startTest(f);
  confirmCharging(f);
  assert.deepEqual(f.advance('STOP', 400), command('startStop', 0));
  assert.deepEqual(f.sample({ ...idle, setCurrent: 6 }, 1000), []);
  assert.equal(f.advance('IO_ERROR', 9000), null);
  assert.deepEqual(f.sample({ ...idle, setCurrent: 6 }, 9200), []);
  assert.equal(f.advance('TICK', 17000), null);
  assert.deepEqual(f.advance('TICK', 17200), command('setCurrent', 16));
});

test('observing an external setpoint change during stopping prevents overwriting it', () => {
  const f = fixture();
  startTest(f);
  confirmCharging(f);
  assert.deepEqual(f.advance('STOP', 400), command('startStop', 0));
  assert.deepEqual(f.sample({ ...idle, setCurrent: 11 }, 1000), []);
  assert.deepEqual(f.sample({ setCurrent: 6 }, 2000), []);
  assert.equal(f.advance('TICK', 9000), null);
  assert.equal(f.state().phase, 'RECOVERY');
});

test('a backwards clock cannot bypass the initial journal check', () => {
  const f = fixture();
  assert.equal(f.advance('TICK', 20), null);
  assert.equal(f.advance('TICK', 10), null);
  assert.equal(f.state().phase, 'BOOTING');
  assert.equal(f.advance('BOOT_RESULT', 30, { valid: true, record }), null);
  assert.equal(f.state().phase, 'RECOVERY');
});
