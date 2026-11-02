import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_CONFIG, validateConfig, redactSecrets, createPendingRecord,
  createCompletedRecord, decodeJournalSlot, selectLatestJournal, nextJournalSlot,
} from '../src/cerbo-test/config-journal.mjs';

const otherwiseValidLiveConfig = {
  ALLOW_LIVE_WRITES: true, TIBBER_TOKEN: 'local-test-token', MAX_PRICE_EUR_PER_KWH: 0.25,
};
const pending = {
  schemaVersion: 1, sequence: 1, status: 'restore_pending', sessionId: 'session-one',
  baselineMinSoc: 20, targetSoc: 60, startedAtMs: 1000, deadlineMs: 901000,
  restoreAttempts: 0,
};
const slot = (record, name) => decodeJournalSlot(JSON.stringify(record), name);

test('defaults are passive and incomplete for live mode', () => {
  const result = validateConfig({});
  assert.equal(result.config.allowLiveWrites, false);
  assert.equal(result.liveReady, false);
  assert.match(result.errors.join(' '), /MAX_PRICE_EUR_PER_KWH/);
  assert.deepEqual(result.config, {
    tibberToken: '', tibberHomeId: '', allowLiveWrites: false, maxPriceEurPerKwh: null,
    testTargetSoc: 60, maxSocIncrease: 5, liveTestMinutes: 15, cheapWindowMinutes: 60,
    lookaheadHours: 12, maxSocAgeSeconds: 60, maxPriceAgeSeconds: 600,
    stateFilePrefix: '/data/home/nodered/.node-red/ess-cerbo-test-state',
  });
  assert.equal(Object.isFrozen(DEFAULT_CONFIG), true);
  result.config.testTargetSoc = 30;
  assert.equal(validateConfig({}).config.testTargetSoc, 60);
});

test('hard safety limits reject rather than clamp unsafe values', () => {
  const soc = validateConfig({ ...otherwiseValidLiveConfig, MAX_SOC_INCREASE: 6 });
  const time = validateConfig({ ...otherwiseValidLiveConfig, LIVE_TEST_MINUTES: 16 });
  assert.match(soc.errors.join(' '), /MAX_SOC_INCREASE/);
  assert.match(time.errors.join(' '), /LIVE_TEST_MINUTES/);
  assert.equal(soc.liveReady, false);
  assert.equal(time.liveReady, false);
});

test('complete configuration normalizes strings without requiring a home id', () => {
  const result = validateConfig({ ...otherwiseValidLiveConfig, TIBBER_TOKEN: '  local-test-token  ',
    MAX_PRICE_EUR_PER_KWH: -0.02, MAX_SOC_INCREASE: 1, LIVE_TEST_MINUTES: 1,
    TEST_TARGET_SOC: 100, STATE_FILE_PREFIX: '/data/tests/session' });
  assert.equal(result.liveReady, true);
  assert.deepEqual(result.errors, []);
  assert.equal(result.config.tibberToken, 'local-test-token');
  assert.equal(result.config.tibberHomeId, '');
  assert.equal(result.config.maxPriceEurPerKwh, -0.02);
  assert.equal(result.config.maxSocIncrease, 1);
  assert.equal(result.config.liveTestMinutes, 1);
  assert.equal(result.config.stateFilePrefix, '/data/tests/session');
});

test('only an exact boolean true permits live readiness', () => {
  for (const value of [false, 'true', 'false', 1, null, {}, []]) {
    assert.equal(validateConfig({ ...otherwiseValidLiveConfig, ALLOW_LIVE_WRITES: value }).liveReady,
      false);
  }
});

test('invalid numerical config values block live mode without echoing values', () => {
  const invalid = {
    MAX_PRICE_EUR_PER_KWH: [null, '', '0.2', NaN, Infinity],
    TEST_TARGET_SOC: [-1, 101, NaN, Infinity, '60'],
    MAX_SOC_INCREASE: [0, 6, NaN, '5'], LIVE_TEST_MINUTES: [0, 16, Infinity, '15'],
    CHEAP_WINDOW_MINUTES: [0, -1, Infinity, '60'], LOOKAHEAD_HOURS: [0, -1, NaN, '12'],
    MAX_SOC_AGE_SECONDS: [0, -1, Infinity, '60'], MAX_PRICE_AGE_SECONDS: [0, -1, NaN, '600'],
  };
  for (const [key, values] of Object.entries(invalid)) {
    for (const value of values) {
      const result = validateConfig({ ...otherwiseValidLiveConfig, [key]: value });
      assert.equal(result.liveReady, false, key);
      assert.ok(result.errors.some(error => error.includes(key)), key);
    }
  }
  assert.equal(validateConfig({ ...otherwiseValidLiveConfig, CHEAP_WINDOW_MINUTES: 721 }).liveReady,
    false);
});

test('positive finite fractional limits and zero price are supported', () => {
  assert.equal(validateConfig({ ...otherwiseValidLiveConfig, MAX_PRICE_EUR_PER_KWH: 0,
    MAX_SOC_INCREASE: 1.5, LIVE_TEST_MINUTES: 1.5, CHEAP_WINDOW_MINUTES: 15,
    LOOKAHEAD_HOURS: 0.25, MAX_SOC_AGE_SECONDS: 0.5, MAX_PRICE_AGE_SECONDS: 0.5,
    TEST_TARGET_SOC: 0 }).liveReady, true);
});

test('missing or placeholder secrets block live without leaking rejected values', () => {
  for (const token of ['', '   ', '<TIBBER_TOKEN>', 'YOUR_TIBBER_TOKEN', 'CHANGE_ME', 42]) {
    const result = validateConfig({ ...otherwiseValidLiveConfig, TIBBER_TOKEN: token });
    assert.equal(result.liveReady, false);
    assert.match(result.errors.join(' '), /TIBBER_TOKEN/);
    if (typeof token === 'string' && token.trim() && token !== '<TIBBER_TOKEN>') {
      assert.equal(result.errors.join(' ').includes(token), false);
    }
  }
  assert.equal(validateConfig({ ...otherwiseValidLiveConfig, TIBBER_HOME_ID: '<HOME_ID>' }).liveReady,
    false);
});

test('journal prefix must stay inside data and name a prefix rather than a slot', () => {
  for (const value of ['relative', '/tmp/state', '/data', '/data/../tmp/state',
    '/data/a/../../state', '/data/state-a.json', '/data/state-b.json', '/data/state/',
    '/data/state\nsecret', '', null]) {
    const result = validateConfig({ ...otherwiseValidLiveConfig, STATE_FILE_PREFIX: value });
    assert.equal(result.liveReady, false);
    assert.match(result.errors.join(' '), /STATE_FILE_PREFIX/);
  }
});

test('malformed configuration inputs fail closed', () => {
  for (const raw of [null, [], 'secret-value', 7]) {
    const result = validateConfig(raw);
    assert.equal(result.liveReady, false);
    assert.ok(result.errors.length > 0);
    assert.equal(result.errors.join(' ').includes('secret-value'), false);
  }
});

test('redacts tokens literally and Authorization header values recursively', () => {
  const result = redactSecrets({ token: 'a.b+$secret', headers: {
    Authorization: 'Bearer unknown-sensitive-value', authorization: 'Basic another-value',
  }, message: 'token=a.b+$secret', nested: [{ AUTHORIZATION: 'another-secret' }] }, ['a.b+$secret', '']);
  for (const secret of ['a.b+$secret', 'unknown-sensitive-value', 'another-value', 'another-secret']) {
    assert.equal(result.includes(secret), false);
  }
  assert.ok(result.includes('[REDACTED]'));
  assert.equal(redactSecrets('Authorization: Bearer other-secret\nmessage', []),
    'Authorization: [REDACTED]\nmessage');
  assert.equal(redactSecrets('authorization=Basic other-secret', []),
    'authorization=[REDACTED]');
});

test('redaction handles cycles and unserializable values without leaking', () => {
  const value = { secret: 'cycle-secret' };
  value.self = value;
  assert.equal(redactSecrets(value, ['cycle-secret']).includes('cycle-secret'), false);
  assert.equal(typeof redactSecrets(undefined, []), 'string');
  assert.equal(typeof redactSecrets(1n, []), 'string');
});

test('redacts structured secrets before JSON escaping can conceal their bytes', () => {
  assert.equal(redactSecrets({ token: 'quoted"\\token\nvalue' }, ['quoted"\\token\nvalue']),
    '{"token":"[REDACTED]"}');
});

test('redacts escaped Authorization values in serialized diagnostics', () => {
  assert.equal(redactSecrets('{"Authorization":"Bearer quoted\\"tail-secret"}', [])
    .includes('tail-secret'), false);
});

test('redacts Authorization JSON text inside object diagnostic messages', () => {
  const result = redactSecrets({ message: '{"Authorization":"Bearer private-header-value"}' }, []);
  assert.equal(result.includes('private-header-value'), false);
  assert.ok(result.includes('[REDACTED]'));
});

test('redacts Authorization JSON text inside serialized object diagnostic messages', () => {
  const diagnostic = JSON.stringify({ message: '{"Authorization":"Bearer private-header-value"}' });
  const result = redactSecrets(diagnostic, []);
  assert.equal(result.includes('private-header-value'), false);
  assert.ok(result.includes('[REDACTED]'));
});

test('redacts secret object keys in serialized diagnostics', () => {
  assert.equal(redactSecrets({ 'quoted"secret': 1 }, ['quoted"secret']),
    '{"[REDACTED]":1}');
});

test('an explicitly null restore attempt count is invalid rather than defaulted', () => {
  assert.throws(() => createPendingRecord({ ...pending, restoreAttempts: null }));
});

test('pending records are canonical and completed records preserve the recovery baseline', () => {
  const record = createPendingRecord({ sequence: 1, sessionId: 'session-one', baselineMinSoc: 20,
    targetSoc: 60, startedAtMs: 1000, deadlineMs: 901000 });
  assert.deepEqual(record, { schemaVersion: 1, sequence: 1, status: 'restore_pending',
    sessionId: 'session-one', baselineMinSoc: 20, targetSoc: 60, startedAtMs: 1000,
    deadlineMs: 901000, restoreAttempts: 0 });
  const completed = createCompletedRecord(record, 2);
  assert.deepEqual(completed, { schemaVersion: 1, sequence: 2, status: 'completed',
    sessionId: 'session-one', baselineMinSoc: 20, targetSoc: 60, startedAtMs: 1000,
    deadlineMs: 901000, restoreAttempts: 0 });
  assert.equal(record.status, 'restore_pending');
  assert.throws(() => createCompletedRecord(record, 1));
  assert.throws(() => createCompletedRecord(record, 0));
});

test('invalid journal bounds cannot be constructed or decoded', () => {
  const bad = [
    { schemaVersion: 2 }, { status: 'charging' }, { sessionId: '' }, { sessionId: '  ' },
    { sequence: -1 }, { sequence: 1.5 }, { sequence: Number.MAX_SAFE_INTEGER + 1 },
    { baselineMinSoc: -1 }, { baselineMinSoc: 101 }, { baselineMinSoc: 20.5 },
    { targetSoc: 101 }, { targetSoc: 59.5 }, { startedAtMs: -1 }, { startedAtMs: 1.5 },
    { deadlineMs: 1000 }, { deadlineMs: 999 }, { deadlineMs: Infinity },
    { restoreAttempts: -1 }, { restoreAttempts: 0.5 }, { targetSoc: '60' },
  ];
  for (const change of bad) {
    const record = { ...pending, ...change };
    assert.equal(slot(record, 'a').kind, 'invalid');
    assert.throws(() => createCompletedRecord(record, 3));
    if (!('schemaVersion' in change) && !('status' in change)) {
      assert.throws(() => createPendingRecord(record));
    }
  }
  assert.throws(() => createPendingRecord(null));
  assert.throws(() => createCompletedRecord(null, 2));
});

test('missing journal slots are distinct from malformed or incomplete data', () => {
  assert.deepEqual(selectLatestJournal(decodeJournalSlot(null, 'a'), decodeJournalSlot(null, 'b')),
    { kind: 'none', errors: [] });
  for (const raw of ['', 'null', '[]', '{}', '{broken secret-value', '42']) {
    const decoded = decodeJournalSlot(raw, 'a');
    assert.equal(decoded.kind, 'invalid');
    assert.equal(decoded.errors.join(' ').includes('secret-value'), false);
    assert.equal(selectLatestJournal(decoded, decodeJournalSlot(null, 'b')).kind, 'invalid');
  }
  const selected = selectLatestJournal(decodeJournalSlot(null, 'a'), slot(pending, 'b'));
  assert.equal(selected.kind, 'valid');
  assert.equal(selected.slot, 'b');
});

test('one corrupt journal slot preserves surviving evidence but cannot authorize operation', () => {
  const corruptA = decodeJournalSlot('{truncated', 'a');
  const validBSequence2 = slot({ ...pending, sequence: 2 }, 'b');
  const selected = selectLatestJournal(corruptA, validBSequence2);
  assert.equal(selected.kind, 'invalid');
  assert.equal(selected.record.sequence, 2);
  assert.equal(selected.slot, 'b');
});

test('two corrupt slots fail closed', () => {
  const corruptA = decodeJournalSlot('{truncated', 'a');
  const corruptB = decodeJournalSlot('{}', 'b');
  assert.equal(selectLatestJournal(corruptA, corruptB).kind, 'invalid');
});

test('highest sequence wins regardless of slot order or pending versus completed status', () => {
  const a = slot({ ...pending, sequence: 3, status: 'completed' }, 'a');
  const b = slot({ ...pending, sequence: 2 }, 'b');
  assert.equal(selectLatestJournal(a, b).record.status, 'completed');
  assert.equal(selectLatestJournal(a, b).slot, 'a');
  const newerPending = slot({ ...pending, sequence: 4 }, 'b');
  assert.equal(selectLatestJournal(a, newerPending).record.status, 'restore_pending');
  assert.equal(selectLatestJournal(a, newerPending).record.sequence, 4);
});

test('equal-sequence disagreement fails closed while identical records choose a deterministically', () => {
  const a = slot(pending, 'a');
  assert.equal(selectLatestJournal(a, slot({ ...pending, baselineMinSoc: 21 }, 'b')).kind,
    'invalid');
  assert.equal(selectLatestJournal(a, slot({ ...pending, status: 'completed' }, 'b')).kind,
    'invalid');
  assert.equal(selectLatestJournal(a, slot(pending, 'b')).slot, 'a');
  const reordered = Object.fromEntries(Object.entries(pending).reverse());
  assert.equal(selectLatestJournal(a, slot(reordered, 'b')).kind, 'valid');
});

test('slot alternation is deterministic and rejects unknown slot names', () => {
  assert.equal(nextJournalSlot(null), 'a');
  assert.equal(nextJournalSlot('a'), 'b');
  assert.equal(nextJournalSlot('b'), 'a');
  assert.throws(() => nextJournalSlot('c'));
  assert.throws(() => decodeJournalSlot(null, 'c'));
});
