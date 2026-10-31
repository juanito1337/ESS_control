import test from 'node:test';
import assert from 'node:assert/strict';
import { createInitialState, transition } from '../src/cerbo-test/controller.mjs';
import { validateConfig } from '../src/cerbo-test/config-journal.mjs';

const NOW = 1_000_000;
const liveConfig = overrides => validateConfig({
  TIBBER_TOKEN: 'local-test-token', MAX_PRICE_EUR_PER_KWH: 0.3,
  ALLOW_LIVE_WRITES: true, ...overrides,
});
const sample = (value, observedAtMs) => ({ value, observedAtMs });
function context(nowMs = NOW, overrides = {}) {
  return {
    config: liveConfig(),
    telemetry: { soc: sample(55, nowMs), minSoc: sample(20, nowMs) },
    price: {
      ok: true, errors: [], homeId: 'local-home', intervalMinutes: 60,
      horizonComplete: true, cheapNow: true, currentPrice: 0.2, fetchedAtMs: nowMs,
      currentInterval: { startMs: NOW, endMs: NOW + 3_600_000, total: 0.2 },
      selectedIntervals: [{ startMs: NOW, endMs: NOW + 3_600_000, total: 0.2 }],
      nextCheapInterval: { startMs: NOW, endMs: NOW + 3_600_000, total: 0.2 },
    },
    journal: { ready: true, latestRecord: null, latestSlot: null },
    ...overrides,
  };
}
const event = (type, nowMs = NOW, details = {}) => ({ type, nowMs, ...details });
const writes = result => result.actions.filter(action => action.type === 'WRITE_MIN_SOC');
const persist = result => result.actions.find(action => action.type === 'PERSIST_RECORD');
function armed(ctx = context()) {
  const result = transition(createInitialState(), event('ARM'), ctx);
  assert.equal(result.state.mode, 'ARMED');
  return result;
}
function prepared({ soc = 55, baseline = 20, config = liveConfig() } = {}) {
  const ctx = context(NOW, {
    config, telemetry: { soc: sample(soc, NOW), minSoc: sample(baseline, NOW) },
  });
  const result = transition(armed(ctx).state, event('TICK', NOW + 1), ctx);
  assert.equal(result.state.mode, 'PREPARING');
  return { result, ctx };
}
function save(state, action, nowMs, ctx) {
  return transition(state, event('JOURNAL_SAVED', nowMs, {
    record: structuredClone(action.record), slot: action.slot,
  }), { ...ctx, journal: { ready: true, latestRecord: action.record, latestSlot: action.slot } });
}
function started(options) {
  const { result, ctx } = prepared(options);
  const action = persist(result);
  assert.ok(action);
  const charging = save(result.state, action, NOW + 2, ctx);
  assert.equal(charging.state.mode, 'CHARGING_TEST');
  return { result: charging, ctx, pending: action };
}
function chargingContext(nowMs, overrides = {}) {
  return context(nowMs, {
    telemetry: { soc: sample(55, nowMs), minSoc: sample(60, nowMs) }, ...overrides,
  });
}
const pending = overrides => ({
  schemaVersion: 1, sequence: 7, status: 'restore_pending', sessionId: 'prior-session',
  baselineMinSoc: 20, targetSoc: 60, startedAtMs: NOW - 100,
  deadlineMs: NOW + 899_900, restoreAttempts: 0, ...overrides,
});
function recoveryContext(minSoc = 60, overrides = {}) {
  return chargingContext(NOW, {
    config: liveConfig({ ALLOW_LIVE_WRITES: false }),
    telemetry: { soc: sample(55, NOW), minSoc: sample(minSoc, NOW) },
    journal: { ready: true, latestRecord: pending(), latestSlot: 'a' }, ...overrides,
  });
}

test('default arm fails closed without live authorization', () => {
  const result = transition(createInitialState(), event('ARM'), context(NOW, { config: validateConfig({}) }));
  assert.equal(result.state.mode, 'DISARMED');
  assert.deepEqual(writes(result), []);
});

test('deploy without pending recovery stays passive', () => {
  const result = transition(createInitialState(), event('BOOT'), context());
  assert.equal(result.state.mode, 'DISARMED');
  assert.deepEqual(result.actions, []);
});

test('arm waits without writing until cheapNow', () => {
  const ctx = context();
  ctx.price.cheapNow = false;
  ctx.price.currentPrice = 0.5;
  const first = armed(ctx);
  const waiting = transition(first.state, event('TICK', NOW + 1), ctx);
  assert.equal(waiting.state.mode, 'ARMED');
  assert.deepEqual(waiting.actions, []);
});

test('persists restore-pending session before first hardware write', () => {
  const { result, ctx } = prepared();
  assert.deepEqual(result.actions.map(action => action.type), ['PERSIST_RECORD']);
  assert.deepEqual(persist(result), {
    type: 'PERSIST_RECORD', slot: 'a', record: {
      schemaVersion: 1, sequence: 1, status: 'restore_pending', sessionId: `cerbo-${NOW + 1}-1`,
      baselineMinSoc: 20, targetSoc: 60, startedAtMs: NOW + 1,
      deadlineMs: NOW + 900_001, restoreAttempts: 0,
    },
  });
  const saved = save(result.state, persist(result), NOW + 2, ctx);
  assert.deepEqual(saved.actions[0], { type: 'WRITE_MIN_SOC', value: 60, reason: 'test_target' });
});

test('fractional soc never requests more than five additional points', () => {
  const { result } = started({ soc: 55.7 });
  assert.equal(writes(result)[0].value, 60);
});

test('target honors a lower configured cap and a smaller increase', () => {
  assert.equal(writes(started({ soc: 55.7, config: liveConfig({ TEST_TARGET_SOC: 58.5 }) }).result)[0].value, 58);
  assert.equal(writes(started({ soc: 55.7, config: liveConfig({ MAX_SOC_INCREASE: 1 }) }).result)[0].value, 56);
  assert.equal(writes(started({ soc: 98.5, config: liveConfig({ TEST_TARGET_SOC: 100 }) }).result)[0].value, 100);
});

test('target already met or not above baseline never starts a session', () => {
  for (const [soc, baseline] of [[60, 20], [55, 60], [99.9, 100]]) {
    const ctx = context(NOW, { telemetry: { soc: sample(soc, NOW), minSoc: sample(baseline, NOW) } });
    const result = transition(armed(ctx).state, event('TICK', NOW + 1), ctx);
    assert.equal(result.state.mode, 'DISARMED');
    assert.deepEqual(result.actions, []);
  }
});

test('config errors and a missing readiness proof block arming', () => {
  for (const config of [liveConfig({ MAX_SOC_INCREASE: 6 }),
    { ...liveConfig(), liveReady: false }, { ...liveConfig(), errors: ['invalid'] }, liveConfig().config]) {
    const result = transition(createInitialState(), event('ARM'), context(NOW, { config }));
    assert.equal(result.state.mode, 'DISARMED');
    assert.deepEqual(writes(result), []);
  }
});

test('invalid telemetry and unavailable journal block arming', () => {
  for (const value of [NaN, Infinity, -1, 101, '55']) {
    const ctx = context();
    ctx.telemetry.soc.value = value;
    assert.equal(transition(createInitialState(), event('ARM'), ctx).state.mode, 'DISARMED');
  }
  for (const value of [NaN, Infinity, -1, 101, 20.5]) {
    const ctx = context();
    ctx.telemetry.minSoc.value = value;
    assert.equal(transition(createInitialState(), event('ARM'), ctx).state.mode, 'DISARMED');
  }
  assert.equal(transition(createInitialState(), event('ARM'), context(NOW, {
    journal: { ready: false, latestRecord: null, latestSlot: null },
  })).state.mode, 'DISARMED');
});

test('incomplete horizon and future or stale data block live arming', () => {
  for (const modify of [
    ctx => { ctx.price.horizonComplete = false; },
    ctx => { ctx.price.ok = false; },
    ctx => { ctx.price.fetchedAtMs = NOW + 1; },
    ctx => { ctx.price.fetchedAtMs = NOW - 600_001; },
    ctx => { ctx.telemetry.soc.observedAtMs = NOW + 1; },
    ctx => { ctx.telemetry.soc.observedAtMs = NOW - 60_001; },
    ctx => { ctx.telemetry.minSoc.observedAtMs = NOW + 1; },
  ]) {
    const ctx = context();
    modify(ctx);
    const result = transition(createInitialState(), event('ARM'), ctx);
    assert.equal(result.state.mode, 'DISARMED');
    assert.deepEqual(result.actions, []);
  }
});

test('maximum price independently blocks start even with cheapNow true', () => {
  const state = armed().state;
  const ctx = context();
  ctx.price.currentPrice = 0.31;
  const result = transition(state, event('TICK', NOW + 1), ctx);
  assert.equal(result.state.mode, 'ARMED');
  assert.deepEqual(result.actions, []);
});

test('arm expires at twelve hours without extending on repeated arm', () => {
  const first = armed().state;
  const later = transition(first, event('ARM', NOW + 1_000), context(NOW + 1_000));
  const expired = transition(later.state, event('TICK', NOW + 43_200_000), context(NOW + 43_200_000));
  assert.equal(expired.state.mode, 'DISARMED');
  assert.deepEqual(expired.actions, []);
});

test('journal save requires exact record and slot before target write', () => {
  for (const mutate of [
    e => { e.slot = 'b'; },
    e => { e.record.baselineMinSoc = 21; },
    e => { delete e.record; },
  ]) {
    const { result, ctx } = prepared();
    const action = persist(result);
    const saved = event('JOURNAL_SAVED', NOW + 2, { slot: action.slot, record: structuredClone(action.record) });
    mutate(saved);
    const rejected = transition(result.state, saved, ctx);
    assert.equal(rejected.state.mode, 'FAULT');
    assert.deepEqual(writes(rejected), []);
  }
});

test('journal-save error prevents first hardware write and retains pending evidence', () => {
  const { result, ctx } = prepared();
  const failed = transition(result.state, event('IO_ERROR', NOW + 2), ctx);
  assert.equal(failed.state.mode, 'FAULT');
  assert.deepEqual(writes(failed), []);
  assert.equal(failed.state.session.status, 'restore_pending');
});

test('disarm while preparing never lets a late journal save start charging', () => {
  const { result, ctx } = prepared();
  const disarmed = transition(result.state, event('DISARM', NOW + 2), ctx);
  assert.deepEqual(writes(disarmed), []);
  const saved = save(disarmed.state, persist(result), NOW + 3, ctx);
  assert.deepEqual(writes(saved), []);
  assert.equal(persist(saved).record.status, 'completed');
});

test('readiness and price are rechecked after pending persistence', () => {
  for (const modify of [
    ctx => { ctx.config = liveConfig({ ALLOW_LIVE_WRITES: false }); },
    ctx => { ctx.price.cheapNow = false; },
    ctx => { ctx.price.currentPrice = 0.31; },
    ctx => { ctx.price.horizonComplete = false; },
    ctx => { ctx.price.fetchedAtMs = NOW - 600_001; },
  ]) {
    const { result, ctx } = prepared();
    modify(ctx);
    const saved = save(result.state, persist(result), NOW + 2, ctx);
    assert.deepEqual(writes(saved), []);
    assert.equal(persist(saved).record.status, 'completed');
  }
});

test('fifteen-minute deadline and forward clock jumps restore immediately', () => {
  for (const nowMs of [NOW + 900_001, NOW + 9_000_000]) {
    const { result } = started();
    const stopped = transition(result.state, event('TICK', nowMs), chargingContext(nowMs));
    assert.equal(stopped.state.mode, 'RESTORING');
    assert.deepEqual(writes(stopped), [{ type: 'WRITE_MIN_SOC', value: 20, reason: 'restore_baseline' }]);
  }
});

test('configured shorter deadline is enforced', () => {
  const { result } = started({ config: liveConfig({ LIVE_TEST_MINUTES: 1 }) });
  const nowMs = NOW + 60_001;
  const ctx = chargingContext(nowMs, { config: liveConfig({ LIVE_TEST_MINUTES: 1 }) });
  assert.equal(writes(transition(result.state, event('TICK', nowMs), ctx))[0].reason, 'restore_baseline');
});

test('backward clock jump fails closed and cannot extend a charging session', () => {
  const { result } = started();
  const nowMs = NOW + 1;
  const stopped = transition(result.state, event('TICK', nowMs), chargingContext(nowMs));
  assert.equal(stopped.state.mode, 'RESTORING');
  assert.deepEqual(writes(stopped), [{ type: 'WRITE_MIN_SOC', value: 20, reason: 'restore_baseline' }]);
  assert.equal(stopped.state.session.deadlineMs, NOW + 900_001);
});

test('backward clock jump disarms a waiting arm', () => {
  const stopped = transition(armed().state, event('TICK', NOW - 1), context(NOW - 1));
  assert.equal(stopped.state.mode, 'DISARMED');
  assert.deepEqual(stopped.actions, []);
});

test('target reached, manual disarm, and io error each restore the baseline', () => {
  for (const type of ['TICK', 'DISARM', 'IO_ERROR']) {
    const { result } = started();
    const ctx = chargingContext(NOW + 10);
    if (type === 'TICK') ctx.telemetry.soc.value = 60;
    const stopped = transition(result.state, event(type, NOW + 10), ctx);
    assert.equal(stopped.state.mode, 'RESTORING');
    assert.deepEqual(writes(stopped), [{ type: 'WRITE_MIN_SOC', value: 20, reason: 'restore_baseline' }]);
  }
});

test('price and soc safety failures restore rather than continue charging', () => {
  for (const modify of [
    ctx => { ctx.price.cheapNow = false; },
    ctx => { ctx.price.currentPrice = 0.31; },
    ctx => { ctx.price.horizonComplete = false; },
    ctx => { ctx.price.ok = false; },
    ctx => { ctx.price.fetchedAtMs = NOW - 600_000; },
    ctx => { ctx.price.fetchedAtMs = NOW + 11; },
    ctx => { ctx.telemetry.soc.observedAtMs = NOW - 60_000; },
    ctx => { ctx.telemetry.soc.observedAtMs = NOW + 11; },
    ctx => { ctx.telemetry.soc.value = NaN; },
    ctx => { ctx.config = liveConfig({ ALLOW_LIVE_WRITES: false }); },
  ]) {
    const { result } = started();
    const ctx = chargingContext(NOW + 10);
    modify(ctx);
    const stopped = transition(result.state, event('TICK', NOW + 10), ctx);
    assert.equal(stopped.state.mode, 'RESTORING');
    assert.equal(writes(stopped)[0].reason, 'restore_baseline');
  }
});

test('fresh external baseline completes without another hardware write', () => {
  const { result } = started();
  const observed = transition(result.state, event('MIN_SOC_OBSERVED', NOW + 10, {
    value: 20, observedAtMs: NOW + 10,
  }), chargingContext(NOW + 10));
  assert.deepEqual(writes(observed), []);
  assert.equal(persist(observed).record.status, 'completed');
});

test('fresh external minimum soc conflict faults and never overwrites it', () => {
  const { result } = started();
  const conflict = transition(result.state, event('MIN_SOC_OBSERVED', NOW + 10, {
    value: 37, observedAtMs: NOW + 10,
  }), chargingContext(NOW + 10));
  assert.equal(conflict.state.mode, 'FAULT');
  assert.deepEqual(conflict.actions, []);
  assert.equal(conflict.state.session.status, 'restore_pending');
  for (const type of ['TICK', 'DISARM', 'ARM']) {
    assert.deepEqual(transition(conflict.state, event(type, NOW + 20), chargingContext(NOW + 20)).actions, []);
  }
});

test('stale minimum soc waits for fresh readback before restoration', () => {
  const { result } = started();
  const ctx = chargingContext(NOW + 10);
  ctx.telemetry.minSoc.observedAtMs = NOW - 60_000;
  const waiting = transition(result.state, event('DISARM', NOW + 10), ctx);
  assert.equal(waiting.state.mode, 'RESTORING');
  assert.deepEqual(writes(waiting), []);
  const fresh = transition(waiting.state, event('MIN_SOC_OBSERVED', NOW + 20, {
    value: 60, observedAtMs: NOW + 20,
  }), ctx);
  assert.equal(writes(fresh)[0].value, 20);
});

test('pre-write baseline sample cannot prematurely complete a test', () => {
  const { result, ctx } = started();
  const waiting = transition(result.state, event('TICK', NOW + 3), ctx);
  assert.equal(waiting.state.mode, 'CHARGING_TEST');
  assert.deepEqual(waiting.actions, []);
});

test('restore readback persists completed record before clearing session', () => {
  const { result } = started();
  const restoring = transition(result.state, event('DISARM', NOW + 10), chargingContext(NOW + 10));
  const readback = transition(restoring.state, event('MIN_SOC_OBSERVED', NOW + 11, {
    value: 20, observedAtMs: NOW + 11,
  }), chargingContext(NOW + 11));
  assert.deepEqual(writes(readback), []);
  const completed = persist(readback);
  assert.equal(completed.record.status, 'completed');
  assert.equal(completed.record.sequence, 2);
  assert.equal(completed.slot, 'b');
  assert.equal(readback.state.mode, 'RESTORING');
  const saved = save(readback.state, completed, NOW + 12, context(NOW + 12));
  assert.equal(saved.state.mode, 'DISARMED');
  assert.equal(saved.state.session, null);
  assert.deepEqual(saved.actions, []);
});

test('restore has at most three five-second retries and retains recovery evidence', () => {
  const { result } = started();
  let nowMs = NOW + 10;
  let current = transition(result.state, event('DISARM', nowMs), chargingContext(nowMs));
  let writeCount = writes(current).length;
  for (let retry = 1; retry <= 3; retry++) {
    const early = transition(current.state, event('TICK', nowMs + 4_999), chargingContext(nowMs + 4_999));
    assert.deepEqual(early.actions, []);
    nowMs += 5_000;
    const requested = transition(early.state, event('TICK', nowMs), chargingContext(nowMs));
    assert.deepEqual(writes(requested), []);
    assert.equal(persist(requested).record.restoreAttempts, retry + 1);
    current = save(requested.state, persist(requested), nowMs + 1, chargingContext(nowMs + 1));
    nowMs += 1;
    writeCount += writes(current).length;
  }
  assert.equal(writeCount, 4);
  const exhausted = transition(current.state, event('TICK', nowMs + 5_000), chargingContext(nowMs + 5_000));
  assert.equal(exhausted.state.mode, 'FAULT');
  assert.equal(exhausted.state.session.status, 'restore_pending');
  assert.deepEqual(exhausted.actions, []);
});

test('restore retry acknowledgement rechecks fresh external minimum soc', () => {
  const { result } = started();
  const restoring = transition(result.state, event('DISARM', NOW + 10), chargingContext(NOW + 10));
  const retry = transition(restoring.state, event('TICK', NOW + 5_010), chargingContext(NOW + 5_010));
  const ctx = chargingContext(NOW + 5_011);
  ctx.telemetry.minSoc.value = 37;
  const conflict = save(retry.state, persist(retry), NOW + 5_011, ctx);
  assert.equal(conflict.state.mode, 'FAULT');
  assert.deepEqual(writes(conflict), []);
});

test('boot recovery may restore a valid pending baseline while live flag is false', () => {
  const result = transition(createInitialState(), event('BOOT'), recoveryContext());
  assert.deepEqual(result.actions[0], { type: 'WRITE_MIN_SOC', value: 20, reason: 'restore_baseline' });
  assert.equal(result.state.mode, 'RESTORING');
});

test('boot pending already at baseline completes without writing', () => {
  const result = transition(createInitialState(), event('BOOT'), recoveryContext(20));
  assert.deepEqual(writes(result), []);
  assert.equal(persist(result).record.status, 'completed');
  assert.equal(persist(result).record.sequence, 8);
  assert.equal(persist(result).slot, 'b');
});

test('boot pending conflicts and stale or future readback never overwrite hardware', () => {
  const conflict = transition(createInitialState(), event('BOOT'), recoveryContext(37));
  assert.equal(conflict.state.mode, 'FAULT');
  assert.deepEqual(conflict.actions, []);
  for (const observedAtMs of [NOW - 60_001, NOW + 1]) {
    const ctx = recoveryContext();
    ctx.telemetry.minSoc.observedAtMs = observedAtMs;
    const waiting = transition(createInitialState(), event('BOOT'), ctx);
    assert.equal(waiting.state.mode, 'RESTORING');
    assert.deepEqual(writes(waiting), []);
  }
});

test('invalid journals fault without any hardware value', () => {
  for (const journal of [
    { ready: false, latestRecord: null, latestSlot: null },
    { ready: true, latestRecord: pending({ baselineMinSoc: NaN }), latestSlot: 'a' },
    { ready: true, latestRecord: pending(), latestSlot: 'invalid' },
    { ready: true, latestRecord: {}, latestSlot: 'a' },
  ]) {
    const result = transition(createInitialState(), event('BOOT'), context(NOW, { journal }));
    assert.equal(result.state.mode, 'FAULT');
    assert.deepEqual(writes(result), []);
  }
});

test('pending journal blocks new arming until boot recovery', () => {
  const result = transition(createInitialState(), event('ARM'), recoveryContext(60, { config: liveConfig() }));
  assert.equal(result.state.mode, 'DISARMED');
  assert.deepEqual(result.actions, []);
});

test('all hardware actions are bounded integer minimum-soc writes only', () => {
  const outputs = [started({ soc: 55.7 }).result,
    transition(createInitialState(), event('BOOT'), recoveryContext()),
    transition(createInitialState(), event('BOOT'), recoveryContext(20)),
  ];
  for (const result of outputs) {
    for (const action of result.actions) {
      assert.ok(['PERSIST_RECORD', 'WRITE_MIN_SOC', 'LOG'].includes(action.type));
      if (action.type === 'WRITE_MIN_SOC') {
        assert.deepEqual(Object.keys(action).sort(), ['reason', 'type', 'value']);
        assert.ok(Number.isFinite(action.value) && Number.isInteger(action.value));
        assert.ok(action.value >= 0 && action.value <= 100);
        assert.ok(['test_target', 'restore_baseline'].includes(action.reason));
      }
    }
  }
});

test('controller transitions are deterministic and do not mutate inputs', () => {
  const state = armed().state;
  const ctx = context();
  const tick = event('TICK', NOW + 1);
  const before = structuredClone({ state, ctx, tick });
  const first = transition(state, tick, ctx);
  assert.deepEqual(transition(state, tick, ctx), first);
  assert.deepEqual({ state, ctx, tick }, before);
  assert.equal(first.status.mode, first.state.mode);
  assert.equal(typeof first.status.reason, 'string');
  assert.equal(JSON.stringify(first.status).includes('local-test-token'), false);
});

test('tighter target or duration limits while saving prevent the target write', () => {
  for (const overrides of [
    { MAX_SOC_INCREASE: 1 }, { TEST_TARGET_SOC: 58 }, { LIVE_TEST_MINUTES: 1 },
  ]) {
    const { result, ctx } = prepared();
    ctx.config = liveConfig(overrides);
    const saved = save(result.state, persist(result), NOW + 2, ctx);
    assert.deepEqual(writes(saved), []);
    assert.equal(persist(saved).record.status, 'completed');
  }
});

test('fractional test duration is rounded down to a safe millisecond deadline', () => {
  const { result } = prepared({ config: liveConfig({ LIVE_TEST_MINUTES: 1.23456 }) });
  assert.equal(persist(result).record.deadlineMs, NOW + 74_074);
});

test('pending recovery rejects impossible target ordering and excessive duration', () => {
  for (const record of [pending({ baselineMinSoc: 80 }), pending({ baselineMinSoc: 60 }),
    pending({ deadlineMs: NOW + 1_000_000 })]) {
    const ctx = recoveryContext(60, { journal: { ready: true, latestRecord: record, latestSlot: 'a' } });
    const result = transition(createInitialState(), event('BOOT'), ctx);
    assert.equal(result.state.mode, 'FAULT');
    assert.deepEqual(result.actions, []);
  }
});

test('start uses the latest completed journal observed after arming', () => {
  const ctx = context(NOW, {
    journal: { ready: true, latestRecord: pending({ status: 'completed' }), latestSlot: 'a' },
  });
  const first = armed(ctx);
  ctx.journal = { ready: true, latestRecord: pending({ status: 'completed', sequence: 9 }), latestSlot: 'b' };
  const result = transition(first.state, event('TICK', NOW + 1), ctx);
  assert.equal(persist(result).record.sequence, 10);
  assert.equal(persist(result).slot, 'a');
});

test('equal journal sequence with changed data faults before any action', () => {
  const ctx = context(NOW, {
    journal: { ready: true, latestRecord: pending({ status: 'completed' }), latestSlot: 'a' },
  });
  const first = armed(ctx);
  ctx.journal.latestRecord = pending({ status: 'completed', baselineMinSoc: 21 });
  const result = transition(first.state, event('TICK', NOW + 1), ctx);
  assert.equal(result.state.mode, 'FAULT');
  assert.deepEqual(result.actions, []);
});

test('exhausted journal sequence faults during completion without throwing', () => {
  const ctx = recoveryContext(20, {
    journal: { ready: true, latestRecord: pending({ sequence: Number.MAX_SAFE_INTEGER }), latestSlot: 'a' },
  });
  const result = transition(createInitialState(), event('BOOT'), ctx);
  assert.equal(result.state.mode, 'FAULT');
  assert.deepEqual(result.actions, []);
  assert.equal(result.state.session.status, 'restore_pending');
});

test('expired current price interval cannot authorize a start', () => {
  const ctx = context();
  ctx.price.currentInterval.endMs = NOW + 1;
  const first = armed(ctx);
  const result = transition(first.state, event('TICK', NOW + 1), ctx);
  assert.equal(result.state.mode, 'DISARMED');
  assert.deepEqual(result.actions, []);
});

test('boot restoration supports a zero baseline with invalid live configuration', () => {
  const ctx = recoveryContext(60, {
    config: validateConfig({}),
    journal: { ready: false, latestRecord: pending({ baselineMinSoc: 0 }), latestSlot: 'a' },
  });
  const result = transition(createInitialState(), event('BOOT'), ctx);
  assert.deepEqual(writes(result), [{ type: 'WRITE_MIN_SOC', value: 0, reason: 'restore_baseline' }]);
});

test('tightening configured session limits during a test restores immediately', () => {
  for (const overrides of [
    { MAX_SOC_INCREASE: 1 }, { TEST_TARGET_SOC: 58 }, { LIVE_TEST_MINUTES: 1 },
  ]) {
    const { result } = started();
    const ctx = chargingContext(NOW + 10, { config: liveConfig(overrides) });
    const stopped = transition(result.state, event('TICK', NOW + 10), ctx);
    assert.deepEqual(writes(stopped), [{ type: 'WRITE_MIN_SOC', value: 20, reason: 'restore_baseline' }]);
  }
});

test('boot honors persisted restore attempt budget', () => {
  const ctx = recoveryContext(60, {
    journal: { ready: true, latestRecord: pending({ restoreAttempts: 3 }), latestSlot: 'a' },
  });
  const retry = transition(createInitialState(), event('BOOT'), ctx);
  assert.deepEqual(writes(retry), []);
  assert.equal(persist(retry).record.restoreAttempts, 4);
  const saved = save(retry.state, persist(retry), NOW + 1, ctx);
  assert.deepEqual(writes(saved), [{ type: 'WRITE_MIN_SOC', value: 20, reason: 'restore_baseline' }]);
  ctx.journal.latestRecord = pending({ restoreAttempts: 4 });
  const exhausted = transition(createInitialState(), event('BOOT'), ctx);
  assert.equal(exhausted.state.mode, 'FAULT');
  assert.deepEqual(exhausted.actions, []);
});
