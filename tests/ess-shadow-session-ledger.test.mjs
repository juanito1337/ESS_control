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
  schemaVersion: 2, sequence: 1, windowId: '2026-11-03@07:00[Europe/Berlin]',
  deadlineMs: 100_000_000, deliveredKwh: 0, lastSessionEnergyKwh: 0,
  lastSessionStartMs: 2_000_000, disconnectedAtMs: null,
  connected: true, updatedAtMs: 2_000_000, ...overrides,
});

// Each assertion below catches lost/double-counted energy, unsafe acceptance, or
// a journal choice that would restart from stale or conflicting durable state.
test('replug in the same mobility window preserves delivered energy', () => {
  const initial = createSessionRecord(observation()).record;
  const afterFour = advanceSessionRecord(initial, observation({ sessionEnergyKwh: 4, observedAtMs: 2_600_000, sessionTimeSeconds: 600 })).record;
  const unplugged = advanceSessionRecord(afterFour, observation({ connected: false, sessionEnergyKwh: 4, observedAtMs: 2_600_000, sessionTimeSeconds: 600 })).record;
  const replugged = advanceSessionRecord(unplugged, observation({ observedAtMs: 2_605_000 })).record;
  assert.equal(replugged.deliveredKwh, 4);
  assert.equal(replugged.lastSessionEnergyKwh, 0);
  assert.equal(advanceSessionRecord(replugged, observation({ sessionEnergyKwh: 0.25,
    observedAtMs: 2_615_000, sessionTimeSeconds: 10 })).record.deliveredKwh, 4.25);
});

test('first boot counts energy from a session starting inside the window', () => {
  const result = createSessionRecord(observation({ sessionEnergyKwh: 3.5, sessionTimeSeconds: 500 }));
  assert.equal(result.code, 'SESSION_CREATED');
  assert.deepEqual(result.record, record({ deliveredKwh: 3.5, lastSessionEnergyKwh: 3.5,
    lastSessionStartMs: 1_500_000 }));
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
  const first = createSessionRecord(observation({ sessionEnergyKwh: 3.5, sessionTimeSeconds: 500 })).record;
  const rollover = observation({ windowId: 'next', windowStartMs: 100_000_000,
    deadlineMs: 200_000_000, observedAtMs: 101_000_000, sessionEnergyKwh: 3.5, sessionTimeSeconds: 99_500 });
  const result = advanceSessionRecord(first, rollover);
  assert.equal(result.code, 'SESSION_ADVANCED');
  assert.equal(result.changed, true);
  assert.equal(result.record.deliveredKwh, 0);
  assert.equal(result.record.lastSessionEnergyKwh, 3.5);
  assert.equal(result.record.sequence, 2);
  assert.equal(advanceSessionRecord(result.record, { ...rollover, sessionEnergyKwh: 3.75,
    observedAtMs: 101_010_000, sessionTimeSeconds: 99_510 }).record.deliveredKwh, 0.25);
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
  const replugged = advanceSessionRecord(unplugged, observation({ sessionEnergyKwh: 0.125,
    observedAtMs: 2_005_000 })).record;
  assert.equal(replugged.deliveredKwh, 4.125);
});

test('each persisted change increments sequence once and timestamp-only observations do not write', () => {
  const previous = record({ sequence: 4 });
  const unchanged = advanceSessionRecord(previous, observation({ observedAtMs: 2_001_000, sessionTimeSeconds: 1 }));
  assert.equal(unchanged.code, 'SESSION_UNCHANGED');
  assert.equal(unchanged.changed, false);
  assert.deepEqual(unchanged.record, previous);
  const changed = advanceSessionRecord(previous, observation({ connected: false, sessionEnergyKwh: 1.2345,
    observedAtMs: 2_200_000, sessionTimeSeconds: 200 }));
  assert.equal(changed.record.sequence, 5);
  assert.equal(changed.record.updatedAtMs, 2_200_000);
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
  for (const previous of [null, {}, record({ sequence: 0 }), record({ schemaVersion: 1 }),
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

test('one corrupt slot blocks the surviving possibly stale record', () => {
  const selected = selectLatestSessionSlot(decodeSessionSlot('{truncated', 'a'), decodeSessionSlot(encodeSessionRecord(record()), 'b'));
  assert.equal(selected.kind, 'invalid');
  assert.equal(selected.record, undefined);
  assert.ok(selected.errors.length > 0);
});

test('rollover counts a proven wholly new-window session and rejects unknown splits', () => {
  const before = record({ deliveredKwh: 4, lastSessionEnergyKwh: 4,
    connected: false, disconnectedAtMs: 99_000_000, updatedAtMs: 99_000_000 });
  const input = observation({ windowId: 'next', windowStartMs: 100_000_000,
    deadlineMs: 200_000_000, observedAtMs: 102_000_000, sessionEnergyKwh: 3, sessionTimeSeconds: 1000 });
  assert.equal(advanceSessionRecord(before, input).record.deliveredKwh, 3);
  const continuous = { ...before, connected: true, disconnectedAtMs: null };
  assert.equal(advanceSessionRecord(continuous, { ...input, sessionEnergyKwh: 5,
    sessionTimeSeconds: 100000 }).code, 'SESSION_WINDOW_AMBIGUOUS');
});
test('confirmed disconnected tail is credited before the next session', () => {
  const disconnected = record({ deliveredKwh: 4, lastSessionEnergyKwh: 4,
    connected: false, disconnectedAtMs: 2_100_000, updatedAtMs: 2_100_000 });
  const tail = advanceSessionRecord(disconnected, observation({ connected: false,
    sessionEnergyKwh: 4.1, sessionTimeSeconds: 120, observedAtMs: 2_120_000 })).record;
  assert.equal(tail.deliveredKwh, 4.1);
  const next = advanceSessionRecord(tail, observation({ sessionEnergyKwh: 0.125,
    sessionTimeSeconds: 20, observedAtMs: 2_200_000 })).record;
  assert.equal(next.deliveredKwh, 4.225);
});
test('physical jump guard rejects 4 to 1000 in ten seconds with generous bounded tolerance', () => {
  const before = record({ deliveredKwh: 4, lastSessionEnergyKwh: 4 });
  const input = observation({ sessionEnergyKwh: 1000, sessionTimeSeconds: 10, observedAtMs: 2_010_000 });
  assert.equal(advanceSessionRecord(before, input).code, 'SESSION_ENERGY_JUMP');
  assert.equal(advanceSessionRecord(before, { ...input, sessionEnergyKwh: 4.29 }).ok, true);
  assert.equal(advanceSessionRecord(before, { ...input, sessionEnergyKwh: 4.30 }).ok, false);
  assert.equal(advanceSessionRecord(before, observation({ sessionEnergyKwh: 4.01 })).ok, true);
});
test('initial positive meter must fit the physical bound too', () => {
  assert.equal(createSessionRecord(observation({ sessionEnergyKwh: 1000, sessionTimeSeconds: 10 })).code, 'SESSION_ENERGY_JUMP');
  const zero = createSessionRecord(observation()).record;
  assert.equal(advanceSessionRecord(zero, observation({ observedAtMs: 5_600_000,
    sessionEnergyKwh: 10, sessionTimeSeconds: 10 })).code, 'SESSION_ENERGY_JUMP');
});
test('confirmed zero reconnect preserves explicitly unknown identity instead of inventing an anchor', () => {
  const before = record({ connected: false, disconnectedAtMs: 2000000 });
  const next = advanceSessionRecord(before, observation({ observedAtMs: 2020000, sessionTimeSeconds: 10 })).record;
  assert.equal(next.lastSessionStartMs, null);
  assert.equal(decodeSessionSlot(encodeSessionRecord(next), 'a').kind, 'valid');
});
test('a positive disconnected delta with a mixed time identity is never credited', () => {
  const before = record({ lastSessionEnergyKwh: 4, deliveredKwh: 4 });
  const result = advanceSessionRecord(before, observation({ connected: false,
    sessionEnergyKwh: 4.1, observedAtMs: 2100000, sessionTimeSeconds: 10 }));
  assert.equal(result.code, 'SESSION_BOUNDARY_PENDING');
});
test('rollover cannot rebase a regressed continuous meter', () => {
  const before = record({ lastSessionEnergyKwh: 4, deliveredKwh: 4 });
  const result = advanceSessionRecord(before, observation({ windowId: 'next', windowStartMs: 100000000,
    deadlineMs: 200000000, observedAtMs: 101000000, sessionEnergyKwh: 1, sessionTimeSeconds: 99000 }));
  assert.equal(result.code, 'SESSION_ENERGY_REGRESSION');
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
  for (const value of [null, [], record({ schemaVersion: 1 }), record({ sequence: 1.5 }),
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

// Catch counting only the delta from the previous connection's meter.
test('independently confirmed nonzero reconnect counts from zero on a roundtripped record', () => {
  const first = createSessionRecord(observation({ sessionEnergyKwh: 4, sessionTimeSeconds: 600 })).record;
  const disconnected = advanceSessionRecord(first, observation({ connected: false,
    sessionEnergyKwh: 4, sessionTimeSeconds: 600, observedAtMs: 2_100_000 })).record;
  const restored = decodeSessionSlot(encodeSessionRecord(disconnected), 'a').record;
  const result = advanceSessionRecord(restored, observation({ sessionEnergyKwh: 0.125,
    sessionTimeSeconds: 120, observedAtMs: 2_400_000 }));
  assert.equal(result.ok, true);
  assert.equal(result.record.deliveredKwh, 4.125);
  assert.equal(result.record.lastSessionEnergyKwh, 0.125);
});

test('reconnect with a session predating the disconnect stays ambiguous after restart', () => {
  const first = createSessionRecord(observation({ sessionEnergyKwh: 4, sessionTimeSeconds: 600 })).record;
  const disconnected = advanceSessionRecord(first, observation({ connected: false,
    sessionEnergyKwh: 4, sessionTimeSeconds: 600, observedAtMs: 2_100_000 })).record;
  const restored = decodeSessionSlot(encodeSessionRecord(disconnected), 'b').record;
  for (const sessionEnergyKwh of [0.125, 4, 4.125]) {
    const result = advanceSessionRecord(restored, observation({ sessionEnergyKwh,
      sessionTimeSeconds: 900, observedAtMs: 2_400_000 }));
    assert.equal(result.ok, false);
    assert.equal(result.code, 'SESSION_BASELINE_AMBIGUOUS');
    assert.equal(result.record, undefined);
  }
});

test('connected restart accepts continuation but rejects an unobserved session boundary', () => {
  const first = createSessionRecord(observation({ sessionEnergyKwh: 4, sessionTimeSeconds: 600 })).record;
  const restored = decodeSessionSlot(encodeSessionRecord(first), 'a').record;
  const continued = advanceSessionRecord(restored, observation({ sessionEnergyKwh: 4.125,
    sessionTimeSeconds: 1000, observedAtMs: 2_400_000 }));
  assert.equal(continued.record.deliveredKwh, 4.125);
  const ambiguous = advanceSessionRecord(restored, observation({ sessionEnergyKwh: 4.125,
    sessionTimeSeconds: 120, observedAtMs: 2_400_000 }));
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.code, 'SESSION_BASELINE_AMBIGUOUS');
});

test('reconnect whose inferred start overlaps the disconnect clock precision is ambiguous', () => {
  const first = createSessionRecord(observation({ sessionEnergyKwh: 4, sessionTimeSeconds: 600 })).record;
  const disconnected = advanceSessionRecord(first, observation({ connected: false,
    sessionEnergyKwh: 4, sessionTimeSeconds: 600, observedAtMs: 2_100_000 })).record;
  for (const observedAtMs of [2_220_000, 2_220_500, 2_221_000]) {
    const result = advanceSessionRecord(disconnected, observation({ sessionEnergyKwh: 0.125,
      sessionTimeSeconds: 120, observedAtMs }));
    assert.equal(result.ok, false);
    assert.equal(result.code, 'SESSION_BASELINE_AMBIGUOUS');
  }
});

test('schema v2 preserves session identity and rejects identity-free v1 records', () => {
  const first = createSessionRecord(observation({ sessionEnergyKwh: 4, sessionTimeSeconds: 600 })).record;
  const disconnected = advanceSessionRecord(first, observation({ connected: false,
    sessionEnergyKwh: 4, sessionTimeSeconds: 600, observedAtMs: 2_100_000 })).record;
  const restored = decodeSessionSlot(encodeSessionRecord(disconnected), 'a').record;
  assert.equal(restored.schemaVersion, 2);
  assert.equal(restored.lastSessionStartMs, 1_400_000);
  assert.equal(restored.disconnectedAtMs, 2_100_000);
  const { lastSessionStartMs, disconnectedAtMs, ...legacy } = restored;
  legacy.schemaVersion = 1;
  assert.equal(decodeSessionSlot(JSON.stringify(legacy), 'b').kind, 'invalid');
  assert.throws(() => encodeSessionRecord({ ...restored, lastSessionStartMs: NaN }));
  for (const invalid of [{ ...restored, lastSessionStartMs: 'invalid' },
    { ...restored, disconnectedAtMs: null }, { ...first, lastSessionStartMs: null },
    { ...restored, disconnectedAtMs: restored.updatedAtMs + 1 }]) {
    assert.equal(decodeSessionSlot(JSON.stringify(invalid), 'b').kind, 'invalid');
  }
});
