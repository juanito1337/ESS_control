import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createSessionRecord, advanceSessionRecord, encodeSessionRecord,
  decodeSessionSlot, selectLatestSessionSlot, nextSessionSlot,
} from '../src/ess-shadow/session-ledger.mjs';

const observation = (overrides = {}) => ({
  windowId: '2026-11-03@07:00[Europe/Berlin]',
  windowStartMs: 1_000_000, deadlineMs: 100_000_000,
  connected: true, sessionEnergyKwh: 0, sessionTimeSeconds: 0,
  observedAtMs: 2_000_000, ...overrides,
});
const record = (overrides = {}) => ({
  schemaVersion: 1, sequence: 1, windowId: '2026-11-03@07:00[Europe/Berlin]',
  deadlineMs: 100_000_000, deliveredKwh: 0, lastSessionEnergyKwh: 0,
  connected: true, updatedAtMs: 2_000_000, ...overrides,
});

// Each assertion below catches lost/double-counted energy, unsafe acceptance, or
// a journal choice that would restart from stale or conflicting durable state.
test('replug in the same mobility window preserves delivered energy', () => {
  const initial = createSessionRecord(observation()).record;
  const afterFour = advanceSessionRecord(initial, observation({ sessionEnergyKwh: 4 })).record;
  const unplugged = advanceSessionRecord(afterFour, observation({ connected: false, sessionEnergyKwh: 4 })).record;
  const replugged = advanceSessionRecord(unplugged, observation()).record;
  assert.equal(replugged.deliveredKwh, 4);
  assert.equal(replugged.lastSessionEnergyKwh, 0);
  assert.equal(advanceSessionRecord(replugged, observation({ sessionEnergyKwh: 0.25 })).record.deliveredKwh, 4.25);
});

test('first boot counts energy from a session starting inside the window', () => {
  const result = createSessionRecord(observation({ sessionEnergyKwh: 3.5, sessionTimeSeconds: 500 }));
  assert.equal(result.code, 'SESSION_CREATED');
  assert.deepEqual(result.record, record({ deliveredKwh: 3.5, lastSessionEnergyKwh: 3.5 }));
});

test('first boot fails closed when session energy spans the window boundary', () => {
  const result = createSessionRecord(observation({ sessionEnergyKwh: 3.5, sessionTimeSeconds: 86_400 }));
  assert.equal(result.ok, false);
  assert.equal(result.code, 'SESSION_BASELINE_AMBIGUOUS');
  assert.equal(result.record, undefined);
});

test('first boot accepts a session starting exactly on the window boundary', () => {
  assert.equal(createSessionRecord(observation({ sessionEnergyKwh: 3.5, sessionTimeSeconds: 1000 })).record.deliveredKwh, 3.5);
});

test('first boot accepts zero-energy pre-window and disconnected baselines', () => {
  assert.equal(createSessionRecord(observation({ sessionTimeSeconds: 86_400 })).record.deliveredKwh, 0);
  assert.equal(createSessionRecord(observation({ connected: false, sessionEnergyKwh: 7 })).record.deliveredKwh, 0);
});

test('a new deadline while still connected resets delivered energy and preserves the meter baseline', () => {
  const first = createSessionRecord(observation({ sessionEnergyKwh: 3.5 })).record;
  const rollover = observation({ windowId: 'next', windowStartMs: 100_000_000,
    deadlineMs: 200_000_000, observedAtMs: 101_000_000, sessionEnergyKwh: 3.5, sessionTimeSeconds: 99_000 });
  const result = advanceSessionRecord(first, rollover);
  assert.equal(result.code, 'SESSION_ADVANCED');
  assert.equal(result.changed, true);
  assert.equal(result.record.deliveredKwh, 0);
  assert.equal(result.record.lastSessionEnergyKwh, 3.5);
  assert.equal(result.record.sequence, 2);
  assert.equal(advanceSessionRecord(result.record, { ...rollover, sessionEnergyKwh: 3.75 }).record.deliveredKwh, 0.25);
});

test('energy regression while still connected fails closed', () => {
  const result = advanceSessionRecord(record({ deliveredKwh: 5, lastSessionEnergyKwh: 5 }), observation({ sessionEnergyKwh: 1 }));
  assert.equal(result.ok, false);
  assert.equal(result.code, 'SESSION_ENERGY_REGRESSION');
  assert.equal(result.record, undefined);
  assert.equal(result.changed, false);
});

test('disconnect energy reset preserves total and subsequent positive delta is counted', () => {
  const unplugged = advanceSessionRecord(record({ deliveredKwh: 4, lastSessionEnergyKwh: 4 }), observation({ connected: false })).record;
  assert.equal(unplugged.deliveredKwh, 4);
  const replugged = advanceSessionRecord(unplugged, observation({ sessionEnergyKwh: 0.125 })).record;
  assert.equal(replugged.deliveredKwh, 4.125);
});

test('each persisted change increments sequence once and timestamp-only observations do not write', () => {
  const previous = record({ sequence: 4 });
  const unchanged = advanceSessionRecord(previous, observation({ observedAtMs: 2_001_000, sessionTimeSeconds: 1 }));
  assert.equal(unchanged.code, 'SESSION_UNCHANGED');
  assert.equal(unchanged.changed, false);
  assert.deepEqual(unchanged.record, previous);
  const changed = advanceSessionRecord(previous, observation({ connected: false, sessionEnergyKwh: 1.2345, observedAtMs: 2_002_000 }));
  assert.equal(changed.record.sequence, 5);
  assert.equal(changed.record.updatedAtMs, 2_002_000);
  assert.equal(changed.record.deliveredKwh, 1.2345);
  assert.deepEqual(previous, record({ sequence: 4 }));
});

test('negative, nonnumeric, and nonfinite observation values fail closed', () => {
  for (const field of ['sessionEnergyKwh', 'sessionTimeSeconds']) {
    for (const value of [-1, NaN, Infinity, '1', null]) {
      const input = observation({ [field]: value });
      assert.equal(createSessionRecord(input).ok, false, `${field} ${value}`);
      assert.equal(advanceSessionRecord(record(), input).ok, false, `${field} ${value}`);
    }
  }
});

test('malformed observation identity, connection, and time values fail closed', () => {
  for (const input of [null, {}, observation({ windowId: '' }), observation({ connected: 1 }),
    observation({ windowStartMs: 3_000_000 }), observation({ deadlineMs: 2_000_000 }),
    observation({ observedAtMs: NaN }), observation({ observedAtMs: -1 }),
    observation({ observedAtMs: 2_000_000.5 })]) {
    assert.equal(createSessionRecord(input).ok, false);
    assert.equal(advanceSessionRecord(record(), input).ok, false);
  }
});

test('timestamp rollback fails closed without mutating the durable record', () => {
  const previous = record();
  const result = advanceSessionRecord(previous, observation({ observedAtMs: 1_999_999 }));
  assert.equal(result.ok, false);
  assert.equal(result.code, 'SESSION_TIME_ROLLBACK');
  assert.deepEqual(previous, record());
});

test('inconsistent or backward window transitions fail closed', () => {
  assert.equal(advanceSessionRecord(record(), observation({ deadlineMs: 100_000_001 })).ok, false);
  assert.equal(advanceSessionRecord(record(), observation({ windowId: 'older', deadlineMs: 99_000_000 })).ok, false);
});

test('invalid durable records, sequence overflow, and energy overflow fail closed', () => {
  for (const previous of [null, {}, record({ sequence: 0 }), record({ schemaVersion: 2 }),
    record({ deliveredKwh: -1 }), record({ lastSessionEnergyKwh: NaN })]) {
    assert.equal(advanceSessionRecord(previous, observation()).ok, false);
    assert.throws(() => encodeSessionRecord(previous));
  }
  assert.equal(advanceSessionRecord(record({ sequence: Number.MAX_SAFE_INTEGER }), observation({ sessionEnergyKwh: 1 })).ok, false);
  assert.equal(advanceSessionRecord(record({ deliveredKwh: Number.MAX_VALUE }), observation({ sessionEnergyKwh: Number.MAX_VALUE })).ok, false);
});

test('negative zero is normalized while fractional energy is preserved', () => {
  const zero = createSessionRecord(observation({ sessionEnergyKwh: -0 })).record;
  assert.equal(Object.is(zero.deliveredKwh, -0), false);
  assert.equal(Object.is(zero.lastSessionEnergyKwh, -0), false);
  assert.equal(advanceSessionRecord(zero, observation({ sessionEnergyKwh: 0.00125 })).record.deliveredKwh, 0.00125);
});

test('restart from either valid slot keeps the same window total', () => {
  const a = decodeSessionSlot(encodeSessionRecord(record({ sequence: 4, deliveredKwh: 5 })), 'a');
  const b = decodeSessionSlot(encodeSessionRecord(record({ sequence: 5, deliveredKwh: 6.25 })), 'b');
  for (const selected of [selectLatestSessionSlot(a, b), selectLatestSessionSlot(b, a)]) {
    assert.equal(selected.kind, 'valid');
    assert.equal(selected.slot, 'b');
    assert.equal(selected.record.sequence, 5);
    assert.equal(selected.record.deliveredKwh, 6.25);
  }
  assert.equal(selectLatestSessionSlot(b, decodeSessionSlot(null, 'a')).record.deliveredKwh, 6.25);
});

test('one corrupt slot plus one valid slot selects the valid record and reports corruption', () => {
  const selected = selectLatestSessionSlot(decodeSessionSlot('{truncated', 'a'), decodeSessionSlot(encodeSessionRecord(record()), 'b'));
  assert.equal(selected.kind, 'valid');
  assert.equal(selected.slot, 'b');
  assert.ok(selected.errors.length > 0);
});

test('two corrupt slots fail closed while two missing slots allow first boot', () => {
  const corrupt = selectLatestSessionSlot(decodeSessionSlot('', 'a'), decodeSessionSlot('{}', 'b'));
  assert.equal(corrupt.kind, 'invalid');
  assert.equal(corrupt.record, undefined);
  assert.equal(corrupt.errors.length, 2);
  assert.equal(selectLatestSessionSlot(decodeSessionSlot(null, 'a'), decodeSessionSlot(null, 'b')).kind, 'none');
  assert.equal(selectLatestSessionSlot(decodeSessionSlot(null, 'a'), decodeSessionSlot('{}', 'b')).kind, 'invalid');
});

test('equal-sequence disagreement fails closed but identical records choose deterministically', () => {
  const a = decodeSessionSlot(encodeSessionRecord(record()), 'a');
  const disagreement = selectLatestSessionSlot(a, decodeSessionSlot(encodeSessionRecord(record({ deliveredKwh: 1 })), 'b'));
  assert.equal(disagreement.kind, 'invalid');
  assert.equal(disagreement.record, undefined);
  const b = decodeSessionSlot(encodeSessionRecord(record()), 'b');
  assert.equal(selectLatestSessionSlot(a, b).slot, 'a');
  assert.equal(selectLatestSessionSlot(b, a).slot, 'a');
});

test('encoded records survive exact UTF-8 roundtrip and property-order differences', () => {
  const original = record({ windowId: 'Mobilität ⚡ 東京', deliveredKwh: 6.25125 });
  const encoded = encodeSessionRecord(original);
  const decoded = decodeSessionSlot(Buffer.from(encoded, 'utf8').toString('utf8'), 'a');
  assert.equal(decoded.kind, 'valid');
  assert.deepEqual(decoded.record, original);
  assert.equal(encodeSessionRecord(decoded.record), encoded);
  assert.equal(encodeSessionRecord(Object.fromEntries(Object.entries(original).reverse())), encoded);
});

test('slots reject structurally corrupt or unsupported records', () => {
  for (const value of [null, [], record({ schemaVersion: 2 }), record({ sequence: 1.5 }),
    record({ sequence: Number.MAX_SAFE_INTEGER + 1 }), record({ connected: 'true' }),
    record({ deadlineMs: 0 }), record({ updatedAtMs: -1 }), record({ windowId: '' }),
    record({ deliveredKwh: -1 }), record({ lastSessionEnergyKwh: null }), { ...record(), extra: true }]) {
    assert.equal(decodeSessionSlot(JSON.stringify(value), 'a').kind, 'invalid');
  }
  assert.equal(decodeSessionSlot(42, 'a').kind, 'invalid');
  assert.throws(() => decodeSessionSlot(null, 'c'));
});

test('slot choice alternates and invalid slot identities are rejected', () => {
  assert.equal(nextSessionSlot(null), 'a');
  assert.equal(nextSessionSlot('a'), 'b');
  assert.equal(nextSessionSlot('b'), 'a');
  assert.throws(() => nextSessionSlot('c'));
});
