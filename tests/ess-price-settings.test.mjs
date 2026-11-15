import assert from 'node:assert/strict';
import test from 'node:test';
import { handlePriceSettingsMessage, encodePriceSettingsSlot, selectPriceSettingsSlots,
  parsePriceSettingsCommand } from '../src/ess-shadow/price-settings.mjs';

const now = 1_800_000_000_000;
const fallbackDefaults = { evFallbackEnabled: false, evFallbackHours: 6, evFallbackTargetSoc: 50,
  evFallbackUsableCapacityKwh: 0 };
const defaults = { evMaxPriceEurPerKwh: 0.30, houseBatteryMaxPriceEurPerKwh: 0.30, ...fallbackDefaults };
const evTopic = 'ess_control/cerbo/settings/ev_max_price_ct_per_kwh/set';
const houseTopic = 'ess_control/cerbo/settings/house_battery_max_price_ct_per_kwh/set';
const fallbackTopic = field => `ess_control/cerbo/settings/ev_fallback_${field}/set`;

function fixture() {
  const contextValues = new Map();
  const flowValues = new Map();
  const context = { get: key => contextValues.get(key), set: (key, value) => contextValues.set(key, value) };
  const flow = { get: key => flowValues.get(key), set: (key, value) => flowValues.set(key, value) };
  const status = [];
  let timeMs = now;
  const send = message => handlePriceSettingsMessage(message, context, flow,
    { status: value => status.push(value) }, timeMs);
  const finish = write => {
    const read = send(write)[0];
    return send({ ...read, payload: Buffer.from(write.payload) });
  };
  const boot = (a = null, b = null, local = defaults, completeBootstrap = true) => {
    const reads = send({ topic: 'LOCAL_PRICE_DEFAULTS', defaults: local })[0];
    const first = send(a === null ? { ...reads[0], error: { code: 'ENOENT' } } :
      { ...reads[0], payload: Buffer.from(a) });
    let final = send(b === null ? { ...reads[1], error: { code: 'ENOENT' } } :
      { ...reads[1], payload: Buffer.from(b) });
    if (completeBootstrap) {
      for (let count = 0; count < 2 && final[1]; count++) final = finish(final[1]);
    }
    return { reads, first, final };
  };
  return { send, boot, finish, status, context, flow, time: value => { timeMs = value; },
    settings: () => flow.get('essShadowPriceSettings') };
}

test('first boot reads both slots, accepts local defaults only after both reads, and cannot feedback-loop', () => {
  const h = fixture();
  const { first, final: beginning } = h.boot(null, null, defaults, false);
  assert.equal(first[3], null);
  assert.equal(h.settings().ready, false);
  assert.equal(beginning[2], null);
  assert.equal(beginning[3], null);
  const firstVerified = h.finish(beginning[1]);
  assert.equal(h.settings().ready, false);
  assert.equal(firstVerified[2], null);
  assert.equal(firstVerified[3], null);
  const final = h.finish(firstVerified[1]);
  assert.deepEqual(h.settings(), { ready: true, ...defaults });
  const state = JSON.parse(final[2].payload);
  assert.deepEqual(state, { schema_version: 1, ready: true, ev_max_price_ct_per_kwh: 30,
    house_battery_max_price_ct_per_kwh: 30, ev_fallback_enabled: false, ev_fallback_hours: 6,
    ev_fallback_target_soc: 50, ev_fallback_usable_capacity_kwh: 0 });
  assert.equal(final[2].retain, true);
  assert.deepEqual(final[3], { topic: 'TICK' });
  assert.equal(h.send({ topic: 'LOCAL_PRICE_DEFAULTS', defaults })[3], null);
});

test('only exact finite scalar command topics and one-decimal cent values are accepted', () => {
  for (const payload of [30, '30.0', Buffer.from('29.9'), '-100', '200']) {
    assert.ok(parsePriceSettingsCommand({ topic: evTopic, payload }));
  }
  for (const payload of [true, null, {}, 'true', 'null', 'NaN', '30.01', '200.1', '-100.1',
    '', ' '.repeat(200), Buffer.from('false')]) {
    assert.equal(parsePriceSettingsCommand({ topic: evTopic, payload }), null);
  }
  assert.equal(parsePriceSettingsCommand({ topic: evTopic, payload: '30', retain: true }), null);
  assert.equal(parsePriceSettingsCommand({ topic: evTopic + '/extra', payload: '30' }), null);
});

test('fallback MQTT commands accept only their exact type, whole values and operating range', () => {
  const enabled = fallbackTopic('enabled');
  for (const payload of [false, 'true', Buffer.from('false')]) {
    const expected = payload === 'true';
    assert.deepEqual(parsePriceSettingsCommand({ topic: enabled, payload }),
      { key: 'evFallbackEnabled', value: expected });
  }
  for (const payload of ['ON', '1', 0, '"false"', null]) {
    assert.equal(parsePriceSettingsCommand({ topic: enabled, payload }), null);
  }
  for (const [name, key, min, max] of [
    ['hours', 'evFallbackHours', 1, 24],
    ['target_soc', 'evFallbackTargetSoc', 1, 100],
    ['usable_capacity_kwh', 'evFallbackUsableCapacityKwh', 0, 200],
  ]) {
    const topic = fallbackTopic(name);
    for (const value of [min, max]) {
      assert.deepEqual(parsePriceSettingsCommand({ topic, payload: `${value}` }), { key, value });
    }
    for (const payload of [min - 1, max + 1, min + 0.1, true, `"${min}"`]) {
      assert.equal(parsePriceSettingsCommand({ topic, payload }), null);
    }
    assert.equal(parsePriceSettingsCommand({ topic, payload: `${min}`, retain: true }), null);
  }
});

test('applies and acknowledges an MQTT price only after correlated closed-file readback', () => {
  const h = fixture(); h.boot();
  const out = h.send({ topic: evTopic, payload: '31.2' });
  assert.equal(h.settings().evMaxPriceEurPerKwh, 0.3);
  assert.equal(out[2], null);
  assert.equal(out[3], null);
  assert.match(out[1].filename, /price-settings-a\.json$/);
  const foreign = { ...out[1], priceSettingsIo: { ...out[1].priceSettingsIo, token: 'stale' } };
  assert.equal(h.send(foreign)[0], null);
  const accepted = h.finish(out[1]);
  assert.equal(h.settings().evMaxPriceEurPerKwh, 0.312);
  assert.equal(JSON.parse(accepted[2].payload).ev_max_price_ct_per_kwh, 31.2);
  assert.deepEqual(accepted[3], { topic: 'TICK' });
  assert.equal(h.send({ topic: evTopic, payload: '31.2' })[1], null);
});

test('serializes rapid updates without losing the other field or replaying a duplicate write', () => {
  const h = fixture(); h.boot();
  const first = h.send({ topic: evTopic, payload: '35' })[1];
  assert.equal(h.send({ topic: houseTopic, payload: '25' })[1], null);
  assert.equal(h.send({ topic: houseTopic, payload: '25' })[1], null);
  const second = h.finish(first)[1];
  assert.match(second.filename, /price-settings-b\.json$/);
  h.finish(second);
  assert.deepEqual(h.settings(), { ready: true, ...defaults,
    evMaxPriceEurPerKwh: 0.35, houseBatteryMaxPriceEurPerKwh: 0.25 });
});

test('v1 slots restore original caps with fallback off and next edits persist alongside the old slot', () => {
  const oldA = '{"schema_version":1,"sequence":1,"evMaxPriceEurPerKwh":0.34567,"houseBatteryMaxPriceEurPerKwh":null}\n';
  const oldB = '{"schema_version":1,"sequence":2,"evMaxPriceEurPerKwh":0.312,"houseBatteryMaxPriceEurPerKwh":0.281}\n';
  const h = fixture();
  const { final } = h.boot(oldA, oldB);
  assert.equal(final[1], null, 'loading legacy values does not rewrite the journal');
  assert.deepEqual(h.settings(), { ready: true, ...fallbackDefaults,
    evMaxPriceEurPerKwh: 0.312, houseBatteryMaxPriceEurPerKwh: 0.281 });
  const pending = h.send({ topic: fallbackTopic('enabled'), payload: 'true' });
  assert.equal(h.settings().evFallbackEnabled, false);
  assert.equal(pending[2], null);
  assert.equal(JSON.parse(pending[1].payload).schema_version, 2);
  const accepted = h.finish(pending[1]);
  assert.equal(JSON.parse(accepted[2].payload).ev_fallback_enabled, true);
  assert.equal(h.settings().evFallbackEnabled, true);
  const restarted = fixture();
  restarted.boot(pending[1].payload, oldB);
  assert.deepEqual(restarted.settings(), h.settings());
  assert.equal(selectPriceSettingsSlots(pending[1].payload, oldB + ' ').valid, false);
});

test('competing fallback and cap changes commit in order without dropping other fields', () => {
  const h = fixture(); h.boot();
  const enabled = h.send({ topic: fallbackTopic('enabled'), payload: 'true' })[1];
  assert.equal(h.send({ topic: fallbackTopic('hours'), payload: '8' })[1], null);
  assert.equal(h.send({ topic: fallbackTopic('target_soc'), payload: '65' })[1], null);
  assert.equal(h.send({ topic: fallbackTopic('usable_capacity_kwh'), payload: '78' })[1], null);
  assert.equal(h.send({ topic: evTopic, payload: '28.5' })[1], null);
  let pending = h.finish(enabled);
  while (pending[1]) pending = h.finish(pending[1]);
  assert.deepEqual(h.settings(), { ready: true, ...defaults, evMaxPriceEurPerKwh: 0.285,
    evFallbackEnabled: true, evFallbackHours: 8, evFallbackTargetSoc: 65, evFallbackUsableCapacityKwh: 78 });
});

test('restart loads saved values rather than local defaults, retaining fractional old local values', () => {
  const local = { ...defaults, evMaxPriceEurPerKwh: 0.34567, houseBatteryMaxPriceEurPerKwh: null };
  const first = encodePriceSettingsSlot(1, local);
  const secondValues = { ...local, houseBatteryMaxPriceEurPerKwh: 0.281 };
  const second = encodePriceSettingsSlot(2, secondValues);
  assert.deepEqual(selectPriceSettingsSlots(first, second), {
    valid: true, sequence: 2, slot: 'b', values: secondValues,
  });
  const h = fixture(); h.boot(first, second);
  assert.deepEqual(h.settings(), { ready: true, ...secondValues });
  assert.equal(h.send({ topic: 'LOCAL_PRICE_DEFAULTS', defaults })[3], null);
  assert.deepEqual(h.settings(), { ready: true, ...secondValues });
});

test('corruption and a lost non-bootstrap slot block configuration instead of using a stale value', () => {
  const a = encodePriceSettingsSlot(1, defaults);
  const b = encodePriceSettingsSlot(2, { ...defaults, evMaxPriceEurPerKwh: 0.2 });
  for (const [first, second] of [[a, '{'], [null, b], [a, null], [a, a]]) {
    const h = fixture(); h.boot(first, second);
    assert.equal(h.settings().ready, false);
    assert.equal(h.send({ topic: evTopic, payload: '40' })[1], null);
  }
});

test('disk errors, timeouts and byte mismatches cannot acknowledge pending prices or revive on late callbacks', () => {
  for (const failure of ['write-error', 'read-error', 'mismatch', 'timeout']) {
    const h = fixture(); h.boot();
    const write = h.send({ topic: evTopic, payload: '40' })[1];
    let out;
    if (failure === 'write-error') out = h.send({ ...write, error: { code: 'EIO' } });
    else {
      const read = h.send(write)[0];
      if (failure === 'read-error') out = h.send({ ...read, error: { code: 'EIO' } });
      else if (failure === 'mismatch') out = h.send({ ...read, payload: Buffer.from(write.payload + ' ') });
      else { h.time(now + 5001); out = h.send({ topic: 'TICK' }); }
    }
    assert.equal(h.settings().ready, false, failure);
    assert.equal(JSON.parse(out[2].payload).ready, false, failure);
    assert.equal(h.send(write)[1], null, failure);
    assert.equal(h.settings().evMaxPriceEurPerKwh, null, failure);
  }
});

test('periodic state is republished and invalid defaults cannot masquerade as a confirmed setting', () => {
  const h = fixture();
  h.boot(null, null, { ...defaults, evMaxPriceEurPerKwh: NaN });
  assert.equal(h.settings().ready, false);
  const ready = h.send({ topic: 'LOCAL_PRICE_DEFAULTS', defaults });
  assert.equal(h.settings().ready, false);
  const firstVerified = h.finish(ready[1]);
  assert.equal(h.settings().ready, false);
  assert.ok(h.finish(firstVerified[1])[3]);
  assert.equal(h.send({ topic: 'TICK' })[2], null);
  h.time(now + 30_000);
  assert.equal(h.send({ topic: 'TICK' })[2].topic, 'ess_control/cerbo/settings/state');
  h.time(now + 29_000);
  assert.equal(JSON.parse(h.send({ topic: 'TICK' })[2].payload).ready, false);
});

test('a new runtime waits for a prior native write before booting and ignores the old acknowledgement', () => {
  const h = fixture(); h.boot();
  const oldWrite = h.send({ topic: evTopic, payload: '45' })[1];
  h.context.set('priceSettingsRuntime', null);
  assert.equal(h.send({ topic: 'LOCAL_PRICE_DEFAULTS', defaults })[0], null);
  const reads = h.send(oldWrite)[0];
  assert.notEqual(reads[0].priceSettingsIo.token, oldWrite.priceSettingsIo.token);
  assert.equal(h.send({ ...oldWrite, error: { code: 'EIO' } })[2], null);
  assert.equal(h.settings().ready, false);
  h.send({ ...reads[0], payload: Buffer.from(oldWrite.payload) });
  h.send({ ...reads[1], payload: Buffer.from(encodePriceSettingsSlot(2, defaults)) });
  assert.deepEqual(h.settings(), { ready: true, ...defaults, evMaxPriceEurPerKwh: 0.45 });
});

test('loss of the last stricter acknowledged slot cannot restore the older higher cap', () => {
  const h = fixture(); h.boot();
  const higher = h.send({ topic: evTopic, payload: '35' })[1];
  h.finish(higher);
  const stricter = h.send({ topic: evTopic, payload: '20' })[1];
  h.finish(stricter);
  assert.equal(h.settings().evMaxPriceEurPerKwh, 0.2);
  const restarted = fixture();
  restarted.boot(higher.payload, null);
  assert.equal(restarted.settings().ready, false);
  assert.equal(restarted.settings().evMaxPriceEurPerKwh, null);
});
