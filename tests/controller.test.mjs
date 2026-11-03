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
function confirmRestore(result, nowMs, ctx = chargingContext(nowMs)) {
  assert.deepEqual(writes(result), []);
  assert.equal(persist(result).record.status, 'restore_pending');
  return save(result.state, persist(result), nowMs, ctx);
}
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
  const failed = transition(result.state, event('IO_ERROR', NOW + 2, {
    source: 'journal', record: persist(result).record, slot: persist(result).slot,
  }), ctx);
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

test('fifteen-minute deadline and forward clock jumps immediately request durable restore', () => {
  for (const nowMs of [NOW + 900_001, NOW + 9_000_000]) {
    const { result } = started();
    const stopped = transition(result.state, event('TICK', nowMs), chargingContext(nowMs));
    assert.equal(stopped.state.mode, 'RESTORING');
    assert.deepEqual(writes(confirmRestore(stopped, nowMs + 1)), [{ type: 'WRITE_MIN_SOC', value: 20, reason: 'restore_baseline' }]);
  }
});

test('configured shorter deadline is enforced', () => {
  const { result } = started({ config: liveConfig({ LIVE_TEST_MINUTES: 1 }) });
  const nowMs = NOW + 60_001;
  const ctx = chargingContext(nowMs, { config: liveConfig({ LIVE_TEST_MINUTES: 1 }) });
  const requested = transition(result.state, event('TICK', nowMs), ctx);
  assert.equal(writes(confirmRestore(requested, nowMs + 1))[0].reason, 'restore_baseline');
});

test('backward clock jump fails closed and cannot extend a charging session', () => {
  const { result } = started();
  const nowMs = NOW + 1;
  const stopped = transition(result.state, event('TICK', nowMs), chargingContext(nowMs));
  assert.equal(stopped.state.mode, 'RESTORING');
  assert.deepEqual(stopped.actions, []);
  const requested = transition(stopped.state, event('TICK', nowMs + 5_000), chargingContext(nowMs + 5_000));
  assert.deepEqual(writes(confirmRestore(requested, nowMs + 5_001)), [{ type: 'WRITE_MIN_SOC', value: 20, reason: 'restore_baseline' }]);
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
    assert.deepEqual(writes(confirmRestore(stopped, NOW + 11)), [{ type: 'WRITE_MIN_SOC', value: 20, reason: 'restore_baseline' }]);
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
    assert.equal(writes(confirmRestore(stopped, NOW + 11))[0].reason, 'restore_baseline');
  }
});

test('fresh external baseline alone retains pending recovery without another hardware write', () => {
  const { result } = started();
  const observed = transition(result.state, event('MIN_SOC_OBSERVED', NOW + 10, {
    value: 20, observedAtMs: NOW + 10,
  }), chargingContext(NOW + 10));
  assert.deepEqual(writes(observed), []);
  // A receipt newer than target authorization does not prove target cancellation.
  assert.deepEqual(observed.actions, []);
  assert.equal(observed.state.mode, 'RESTORING');
  assert.equal(observed.state.session.status, 'restore_pending');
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
  assert.equal(writes(confirmRestore(fresh, NOW + 21))[0].value, 20);
});

test('pre-write baseline sample cannot prematurely complete a test', () => {
  const { result, ctx } = started();
  const waiting = transition(result.state, event('TICK', NOW + 3), ctx);
  assert.equal(waiting.state.mode, 'CHARGING_TEST');
  assert.deepEqual(waiting.actions, []);
});

test('later baseline receipt cannot cancel an issued target and delayed target still restores', () => {
  const { result } = started();
  assert.deepEqual(writes(result), [{ type: 'WRITE_MIN_SOC', value: 60, reason: 'test_target' }]);
  const baseline = transition(result.state, event('MIN_SOC_OBSERVED', NOW + 10, {
    value: 20, observedAtMs: NOW + 10,
  }), context(NOW + 10));
  assert.deepEqual(baseline.actions, [], 'baseline receipt is not target cancellation');
  assert.equal(baseline.state.session.status, 'restore_pending');
  const waiting = transition(baseline.state, event('ARM', NOW + 20), context(NOW + 20));
  assert.deepEqual(waiting.actions, []);
  assert.notEqual(waiting.state.mode, 'ARMED');
  const delayed = transition(waiting.state, event('MIN_SOC_OBSERVED', NOW + 30, {
    value: 60, observedAtMs: NOW + 30,
  }), chargingContext(NOW + 30));
  assert.equal(delayed.state.mode, 'RESTORING');
  const restored = confirmRestore(delayed, NOW + 31);
  assert.deepEqual(writes(restored), [{ type: 'WRITE_MIN_SOC', value: 20, reason: 'restore_baseline' }]);
  const readback = transition(restored.state, event('MIN_SOC_OBSERVED', NOW + 32, {
    value: 20, observedAtMs: NOW + 32,
  }), context(NOW + 32));
  const completed = save(readback.state, persist(readback), NOW + 33, context(NOW + 33));
  assert.equal(completed.state.session, null);
  assert.equal(completed.state.latestRecord.status, 'completed');
});

test('target observation without a subsequent restore write cannot complete from baseline', () => {
  const { result } = started();
  const applied = transition(result.state, event('MIN_SOC_OBSERVED', NOW + 10, {
    value: 60, observedAtMs: NOW + 10,
  }), chargingContext(NOW + 10));
  assert.deepEqual(applied.actions, []);
  const baseline = transition(applied.state, event('MIN_SOC_OBSERVED', NOW + 11, {
    value: 20, observedAtMs: NOW + 11,
  }), context(NOW + 11));
  assert.deepEqual(baseline.actions, []);
  assert.equal(baseline.state.session.status, 'restore_pending');
});

test('restore readback persists completed record before clearing session', () => {
  const { result } = started();
  const requested = transition(result.state, event('DISARM', NOW + 10), chargingContext(NOW + 10));
  const restoring = confirmRestore(requested, NOW + 11);
  const readback = transition(restoring.state, event('MIN_SOC_OBSERVED', NOW + 12, {
    value: 20, observedAtMs: NOW + 12,
  }), context(NOW + 12));
  assert.deepEqual(writes(readback), []);
  const completed = persist(readback);
  assert.equal(completed.record.status, 'completed');
  assert.equal(completed.record.sequence, 3);
  assert.equal(completed.slot, 'a');
  assert.equal(readback.state.mode, 'RESTORING');
  const saved = save(readback.state, completed, NOW + 13, context(NOW + 13));
  assert.equal(saved.state.mode, 'DISARMED');
  assert.equal(saved.state.session, null);
  assert.deepEqual(saved.actions, []);
});

test('restore has at most three five-second retries and retains recovery evidence', () => {
  const { result } = started();
  let nowMs = NOW + 11;
  const initial = transition(result.state, event('DISARM', NOW + 10), chargingContext(NOW + 10));
  let current = confirmRestore(initial, nowMs);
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
  const requested = transition(result.state, event('DISARM', NOW + 10), chargingContext(NOW + 10));
  const restoring = confirmRestore(requested, NOW + 11);
  const retry = transition(restoring.state, event('TICK', NOW + 5_011), chargingContext(NOW + 5_011));
  const ctx = chargingContext(NOW + 5_012);
  ctx.telemetry.minSoc.value = 37;
  const conflict = save(retry.state, persist(retry), NOW + 5_012, ctx);
  assert.equal(conflict.state.mode, 'FAULT');
  assert.deepEqual(writes(conflict), []);
});

test('boot recovery may restore a valid pending baseline while live flag is false', () => {
  const ctx = recoveryContext();
  const booted = transition(createInitialState(), event('BOOT'), ctx);
  assert.deepEqual(booted.actions, []);
  assert.equal(booted.state.mode, 'RESTORING');
  const requested = transition(booted.state, event('TICK', NOW + 5_000), {
    ...chargingContext(NOW + 5_000), config: ctx.config, journal: ctx.journal,
  });
  const result = confirmRestore(requested, NOW + 5_001, {
    ...chargingContext(NOW + 5_001), config: ctx.config,
  });
  assert.deepEqual(result.actions[0], { type: 'WRITE_MIN_SOC', value: 20, reason: 'restore_baseline' });
});

test('boot pending already at baseline retains unknown target outcome without writing', () => {
  const result = transition(createInitialState(), event('BOOT'), recoveryContext(20));
  assert.deepEqual(writes(result), []);
  // Boot cannot reconstruct whether the durable target was ever applied.
  assert.deepEqual(result.actions, []);
  assert.equal(result.state.session.status, 'restore_pending');
  assert.equal(result.state.session.sequence, 7);
  assert.equal(result.state.latestSlot, 'a');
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
  // Only an aborted session with no issued target may complete from baseline alone.
  const ctx = context(NOW, {
    journal: { ready: true, latestRecord: pending({ status: 'completed',
      sequence: Number.MAX_SAFE_INTEGER - 1 }), latestSlot: 'a' },
  });
  const preparation = transition(armed(ctx).state, event('TICK', NOW + 1), ctx);
  const aborted = transition(preparation.state, event('DISARM', NOW + 2), ctx);
  const result = save(aborted.state, persist(preparation), NOW + 3, ctx);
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
    journal: { ready: true, latestRecord: pending({ baselineMinSoc: 0 }), latestSlot: 'a' },
  });
  const booted = transition(createInitialState(), event('BOOT'), ctx);
  assert.deepEqual(booted.actions, []);
  const requested = transition(booted.state, event('TICK', NOW + 5_000), {
    ...chargingContext(NOW + 5_000), config: ctx.config, journal: ctx.journal,
  });
  const result = confirmRestore(requested, NOW + 5_001, {
    ...chargingContext(NOW + 5_001), config: ctx.config,
  });
  assert.deepEqual(writes(result), [{ type: 'WRITE_MIN_SOC', value: 0, reason: 'restore_baseline' }]);
});

test('tightening configured session limits during a test restores immediately', () => {
  for (const overrides of [
    { MAX_SOC_INCREASE: 1 }, { TEST_TARGET_SOC: 58 }, { LIVE_TEST_MINUTES: 1 },
  ]) {
    const { result } = started();
    const ctx = chargingContext(NOW + 10, { config: liveConfig(overrides) });
    const stopped = transition(result.state, event('TICK', NOW + 10), ctx);
    assert.deepEqual(writes(confirmRestore(stopped, NOW + 11)), [{ type: 'WRITE_MIN_SOC', value: 20, reason: 'restore_baseline' }]);
  }
});

test('boot honors persisted restore attempt budget', () => {
  const ctx = recoveryContext(60, {
    journal: { ready: true, latestRecord: pending({ restoreAttempts: 3 }), latestSlot: 'a' },
  });
  const booted = transition(createInitialState(), event('BOOT'), ctx);
  assert.deepEqual(booted.actions, []);
  const retry = transition(booted.state, event('TICK', NOW + 5_000), {
    ...chargingContext(NOW + 5_000), journal: ctx.journal,
  });
  assert.deepEqual(writes(retry), []);
  assert.equal(persist(retry).record.restoreAttempts, 4);
  const saved = save(retry.state, persist(retry), NOW + 5_001, chargingContext(NOW + 5_001));
  assert.deepEqual(writes(saved), [{ type: 'WRITE_MIN_SOC', value: 20, reason: 'restore_baseline' }]);
  ctx.journal.latestRecord = pending({ restoreAttempts: 4 });
  const exhausted = transition(createInitialState(), event('BOOT'), ctx);
  assert.equal(exhausted.state.mode, 'FAULT');
  assert.deepEqual(exhausted.actions, []);
});

test('completion acknowledgement reopens durable recovery when target returns before acknowledgement', () => {
  const { result } = started();
  // Completion now requires observed application followed by a restore write.
  const requested = transition(result.state, event('DISARM', NOW + 3), chargingContext(NOW + 3));
  const restoring = confirmRestore(requested, NOW + 4);
  const baseline = transition(restoring.state, event('MIN_SOC_OBSERVED', NOW + 10, {
    value: 20, observedAtMs: NOW + 10,
  }), context(NOW + 10));
  const completion = persist(baseline);
  assert.equal(completion.record.status, 'completed');
  const returned = transition(baseline.state, event('MIN_SOC_OBSERVED', NOW + 11, {
    value: 60, observedAtMs: NOW + 11,
  }), chargingContext(NOW + 11));
  const acknowledged = save(returned.state, completion, NOW + 12, chargingContext(NOW + 12));
  assert.equal(acknowledged.state.mode, 'RESTORING');
  assert.equal(acknowledged.state.session.status, 'restore_pending');
  assert.deepEqual(writes(acknowledged), []);
  const reopened = persist(acknowledged);
  assert.equal(reopened.record.status, 'restore_pending');
  assert.equal(reopened.record.sequence, 4);
  assert.equal(reopened.record.restoreAttempts, 1);
  const pendingSaved = save(acknowledged.state, reopened, NOW + 13, chargingContext(NOW + 13));
  assert.deepEqual(writes(pendingSaved), []);
  const attempt = transition(pendingSaved.state, event('TICK', NOW + 5_012), chargingContext(NOW + 5_012));
  assert.equal(persist(attempt).record.restoreAttempts, 2);
  const restored = save(attempt.state, persist(attempt), NOW + 5_013, chargingContext(NOW + 5_013));
  assert.deepEqual(writes(restored), [{ type: 'WRITE_MIN_SOC', value: 20, reason: 'restore_baseline' }]);
});

test('every baseline restore requires a confirmed incremented pending attempt', () => {
  const { result } = started();
  const requested = transition(result.state, event('DISARM', NOW + 10), chargingContext(NOW + 10));
  assert.deepEqual(writes(requested), []);
  assert.equal(persist(requested).record.status, 'restore_pending');
  assert.equal(persist(requested).record.restoreAttempts, 1);
  const confirmed = save(requested.state, persist(requested), NOW + 11, chargingContext(NOW + 11));
  assert.deepEqual(writes(confirmed), [{ type: 'WRITE_MIN_SOC', value: 20, reason: 'restore_baseline' }]);
});

test('unavailable storage requires manual recovery without any baseline write', () => {
  const ctx = recoveryContext(60, {
    journal: { ready: false, latestRecord: pending(), latestSlot: 'a' },
  });
  const booted = transition(createInitialState(), event('BOOT'), ctx);
  assert.equal(booted.state.mode, 'FAULT');
  assert.equal(booted.state.session.status, 'restore_pending');
  assert.deepEqual(booted.actions, []);
  const later = transition(booted.state, event('TICK', NOW + 6_000), {
    ...chargingContext(NOW + 6_000), journal: { ...ctx.journal, ready: true },
  });
  assert.equal(later.state.mode, 'FAULT');
  assert.deepEqual(later.actions, []);
});

test('restore authorization count is bounded across repeated restarts', () => {
  let durable = pending();
  let slot = 'a';
  let nowMs = NOW;
  const issuedAt = [];
  for (let attempt = 1; attempt <= 4; attempt++) {
    const ctx = chargingContext(nowMs, {
      config: liveConfig({ ALLOW_LIVE_WRITES: false }),
      journal: { ready: true, latestRecord: durable, latestSlot: slot },
    });
    const booted = transition(createInitialState(), event('BOOT', nowMs), ctx);
    assert.deepEqual(booted.actions, []);
    const early = transition(booted.state, event('TICK', nowMs + 4_999), {
      ...chargingContext(nowMs + 4_999), journal: ctx.journal,
    });
    assert.deepEqual(early.actions, []);
    const requested = transition(early.state, event('TICK', nowMs + 5_000), {
      ...chargingContext(nowMs + 5_000), journal: ctx.journal,
    });
    assert.deepEqual(writes(requested), []);
    const action = persist(requested);
    assert.equal(action.record.restoreAttempts, attempt);
    const confirmed = save(requested.state, action, nowMs + 5_001, chargingContext(nowMs + 5_001));
    assert.equal(writes(confirmed).length, 1);
    issuedAt.push(nowMs + 5_001);
    durable = action.record;
    slot = action.slot;
    nowMs += 5_003; // Restart just two milliseconds after the last baseline write.
  }
  const exhausted = transition(createInitialState(), event('BOOT', nowMs), chargingContext(nowMs, {
    journal: { ready: true, latestRecord: durable, latestSlot: slot },
  }));
  assert.equal(exhausted.state.mode, 'FAULT');
  assert.deepEqual(exhausted.actions, []);
  assert.deepEqual(issuedAt, [NOW + 5_001, NOW + 10_004, NOW + 15_007, NOW + 20_010]);
});

test('two-millisecond restart cannot bypass the five-second restore interval', () => {
  // The durable first attempt was confirmed and written at NOW; restart at NOW+2.
  const journal = { ready: true, latestRecord: pending({ restoreAttempts: 1 }), latestSlot: 'a' };
  const booted = transition(createInitialState(), event('BOOT', NOW + 2), chargingContext(NOW + 2, { journal }));
  assert.deepEqual(booted.actions, []);
  const tooSoon = transition(booted.state, event('TICK', NOW + 5_001), chargingContext(NOW + 5_001, { journal }));
  assert.deepEqual(tooSoon.actions, []);
  const retry = transition(tooSoon.state, event('TICK', NOW + 5_002), chargingContext(NOW + 5_002, { journal }));
  assert.deepEqual(writes(retry), []);
  assert.equal(persist(retry).record.restoreAttempts, 2);
  const confirmed = save(retry.state, persist(retry), NOW + 5_003, chargingContext(NOW + 5_003));
  assert.equal(writes(confirmed).length, 1);
});

test('completion acknowledgement requires baseline readback to remain fresh', () => {
  const { result } = started();
  const requested = transition(result.state, event('DISARM', NOW + 3), chargingContext(NOW + 3));
  const restoring = confirmRestore(requested, NOW + 4);
  const readback = transition(restoring.state, event('MIN_SOC_OBSERVED', NOW + 10, {
    value: 20, observedAtMs: NOW + 10,
  }), context(NOW + 10));
  const ctx = context(NOW + 60_011);
  ctx.telemetry.minSoc = sample(20, NOW + 10);
  const acknowledged = save(readback.state, persist(readback), NOW + 60_011, ctx);
  assert.equal(acknowledged.state.mode, 'RESTORING');
  assert.equal(acknowledged.state.session.status, 'restore_pending');
  assert.equal(persist(acknowledged).record.status, 'restore_pending');
  assert.deepEqual(writes(acknowledged), []);
});

test('crash after attempt persistence conservatively consumes that authorization', () => {
  const { result } = started();
  const requested = transition(result.state, event('DISARM', NOW + 10), chargingContext(NOW + 10));
  const durable = persist(requested);
  assert.equal(durable.record.restoreAttempts, 1);
  assert.deepEqual(writes(requested), []);
  // The record reached disk, but the process crashed before receiving JOURNAL_SAVED.
  const journal = { ready: true, latestRecord: durable.record, latestSlot: durable.slot };
  const booted = transition(createInitialState(), event('BOOT', NOW + 11), chargingContext(NOW + 11, { journal }));
  assert.deepEqual(booted.actions, []);
  const nextAttempt = transition(booted.state, event('TICK', NOW + 5_011), chargingContext(NOW + 5_011, { journal }));
  assert.equal(persist(nextAttempt).record.restoreAttempts, 2);
  assert.deepEqual(writes(nextAttempt), []);
  const confirmed = confirmRestore(nextAttempt, NOW + 5_012);
  assert.equal(writes(confirmed).length, 1);
});

test('storage loss before or after restore authorization never permits a baseline write', () => {
  const { result } = started();
  const ctx = chargingContext(NOW + 10, {
    journal: { ready: false, latestRecord: pending(), latestSlot: 'a' },
  });
  const unavailable = transition(result.state, event('DISARM', NOW + 10), ctx);
  assert.equal(unavailable.state.mode, 'FAULT');
  assert.equal(unavailable.state.session.status, 'restore_pending');
  assert.deepEqual(unavailable.actions, []);

  const requested = transition(result.state, event('DISARM', NOW + 10), chargingContext(NOW + 10));
  const action = persist(requested);
  const acknowledged = transition(requested.state, event('JOURNAL_SAVED', NOW + 11, {
    record: action.record, slot: action.slot,
  }), chargingContext(NOW + 11, {
    journal: { ready: false, latestRecord: action.record, latestSlot: action.slot },
  }));
  assert.equal(acknowledged.state.mode, 'FAULT');
  assert.equal(acknowledged.state.session.restoreAttempts, 1);
  assert.deepEqual(acknowledged.actions, []);
});

test('completion race after a baseline write retains its durable attempt budget', () => {
  const { result } = started();
  const firstAttempt = transition(result.state, event('DISARM', NOW + 10), chargingContext(NOW + 10));
  const firstWrite = confirmRestore(firstAttempt, NOW + 11);
  assert.equal(writes(firstWrite)[0].value, 20);
  const baseline = transition(firstWrite.state, event('MIN_SOC_OBSERVED', NOW + 12, {
    value: 20, observedAtMs: NOW + 12,
  }), context(NOW + 12));
  const completion = persist(baseline);
  assert.equal(completion.record.sequence, 3);
  const targetReturned = transition(baseline.state, event('MIN_SOC_OBSERVED', NOW + 13, {
    value: 60, observedAtMs: NOW + 13,
  }), chargingContext(NOW + 13));
  const completionSaved = save(targetReturned.state, completion, NOW + 14, chargingContext(NOW + 14));
  assert.equal(completionSaved.state.mode, 'RESTORING');
  assert.equal(completionSaved.state.session.restoreAttempts, 1);
  const reopened = persist(completionSaved);
  assert.equal(reopened.record.status, 'restore_pending');
  assert.equal(reopened.record.sequence, 4);
  assert.deepEqual(writes(completionSaved), []);
  const pendingSaved = save(completionSaved.state, reopened, NOW + 15, chargingContext(NOW + 15));
  const requested = transition(pendingSaved.state, event('TICK', NOW + 5_014), chargingContext(NOW + 5_014));
  assert.equal(persist(requested).record.restoreAttempts, 2);
  const secondWrite = confirmRestore(requested, NOW + 5_015);
  assert.equal(writes(secondWrite)[0].value, 20);
  const restored = transition(secondWrite.state, event('MIN_SOC_OBSERVED', NOW + 5_016, {
    value: 20, observedAtMs: NOW + 5_016,
  }), context(NOW + 5_016));
  const final = save(restored.state, persist(restored), NOW + 5_017, context(NOW + 5_017));
  assert.equal(final.state.mode, 'DISARMED');
  assert.equal(final.state.session, null);
  assert.equal(final.state.latestRecord.restoreAttempts, 2);
});

test('target then baseline during completion persistence cannot hide renewed recovery duty', () => {
  const { result } = started();
  const requested = transition(result.state, event('DISARM', NOW + 10), chargingContext(NOW + 10));
  const restoring = confirmRestore(requested, NOW + 11);
  const baseline = transition(restoring.state, event('MIN_SOC_OBSERVED', NOW + 12, {
    value: 20, observedAtMs: NOW + 12,
  }), context(NOW + 12));
  const completion = persist(baseline);
  const returned = transition(baseline.state, event('MIN_SOC_OBSERVED', NOW + 13, {
    value: 60, observedAtMs: NOW + 13,
  }), chargingContext(NOW + 13));
  const baselineAgain = transition(returned.state, event('MIN_SOC_OBSERVED', NOW + 14, {
    value: 20, observedAtMs: NOW + 14,
  }), context(NOW + 14));
  const saved = save(baselineAgain.state, completion, NOW + 15, context(NOW + 15));
  assert.equal(saved.state.mode, 'RESTORING');
  assert.equal(saved.state.session.status, 'restore_pending');
  assert.equal(persist(saved).record.status, 'restore_pending');
  assert.equal(persist(saved).record.restoreAttempts, 1);
  assert.deepEqual(writes(saved), []);
});

for (const observedAtMs of [NOW + 10, NOW + 11]) {
  test(`target event processed after restore in the same millisecond retains recovery (${observedAtMs})`, () => {
    const { result } = started();
    const requested = transition(result.state, event('DISARM', NOW + 10), chargingContext(NOW + 10));
    const restoring = confirmRestore(requested, NOW + 11, chargingContext(NOW + 10));
    assert.deepEqual(writes(restoring), [{ type: 'WRITE_MIN_SOC', value: 20, reason: 'restore_baseline' }]);
    const returned = transition(restoring.state, event('MIN_SOC_OBSERVED', NOW + 11, {
      value: 60, observedAtMs,
    }), chargingContext(NOW + 11));
    const baseline = transition(returned.state, event('MIN_SOC_OBSERVED', NOW + 12, {
      value: 20, observedAtMs: NOW + 12,
    }), context(NOW + 12));
    assert.deepEqual(baseline.actions, [], 'a later-processed target needs another restore, even when timestamps tie');
    assert.equal(baseline.state.mode, 'RESTORING');
    assert.equal(baseline.state.session.status, 'restore_pending');
    assert.equal(baseline.state.session.restoreAttempts, 1);
    const delayed = transition(baseline.state, event('MIN_SOC_OBSERVED', NOW + 5_011, {
      value: 60, observedAtMs: NOW + 5_011,
    }), chargingContext(NOW + 5_011));
    const secondRestore = confirmRestore(delayed, NOW + 5_012);
    assert.equal(secondRestore.state.session.restoreAttempts, 2);
    const readback = transition(secondRestore.state, event('MIN_SOC_OBSERVED', NOW + 5_013, {
      value: 20, observedAtMs: NOW + 5_013,
    }), context(NOW + 5_013));
    const completed = save(readback.state, persist(readback), NOW + 5_014, context(NOW + 5_014));
    assert.equal(completed.state.session, null);
    assert.equal(completed.state.latestRecord.restoreAttempts, 2);
  });
}


function startedAtLaterClock() {
  const time = NOW + 7_200_000;
  const ctx = context(time);
  ctx.price.currentInterval = { startMs: time, endMs: time + 3_600_000, total: 0.2 };
  const arm = transition(createInitialState(), event('ARM', time), ctx);
  const preparation = transition(arm.state, event('TICK', time + 1), ctx);
  const result = save(preparation.state, persist(preparation), time + 2, ctx);
  assert.equal(result.state.mode, 'CHARGING_TEST');
  return { result, rollback: time - 3_600_000 };
}

test('one-hour rollback establishes a five-second recovery epoch and completes from new readback', () => {
  const { result, rollback } = startedAtLaterClock();
  const stopped = transition(result.state, event('TICK', rollback), chargingContext(rollback));
  assert.equal(stopped.state.mode, 'RESTORING');
  assert.deepEqual(stopped.actions, []);
  const early = transition(stopped.state, event('TICK', rollback + 4_999), chargingContext(rollback + 4_999));
  assert.deepEqual(early.actions, []);
  const requested = transition(early.state, event('TICK', rollback + 5_000), chargingContext(rollback + 5_000));
  assert.equal(persist(requested)?.record.restoreAttempts, 1);
  const restored = confirmRestore(requested, rollback + 5_001);
  assert.deepEqual(writes(restored), [{ type: 'WRITE_MIN_SOC', value: 20, reason: 'restore_baseline' }]);
  const readback = transition(restored.state, event('MIN_SOC_OBSERVED', rollback + 5_002, {
    value: 20, observedAtMs: rollback + 5_002,
  }), context(rollback + 5_002));
  assert.equal(persist(readback)?.record.status, 'completed');
  const completed = save(readback.state, persist(readback), rollback + 5_003, context(rollback + 5_003));
  assert.equal(completed.state.mode, 'DISARMED');
  assert.equal(completed.state.session, null);
});

test('rollback rejects baseline observations from before its new recovery epoch', () => {
  const { result, rollback } = startedAtLaterClock();
  const stale = transition(result.state, event('MIN_SOC_OBSERVED', rollback, {
    value: 20, observedAtMs: rollback - 1,
  }), context(rollback));
  assert.equal(stale.state.mode, 'RESTORING');
  assert.deepEqual(stale.actions, []);
  const fresh = transition(stale.state, event('MIN_SOC_OBSERVED', rollback + 1, {
    value: 20, observedAtMs: rollback + 1,
  }), context(rollback + 1));
  // Fresh baseline in a new clock epoch still proves neither application nor restore.
  assert.deepEqual(fresh.actions, []);
  assert.equal(fresh.state.session.status, 'restore_pending');
  assert.deepEqual(writes(fresh), []);
});

test('rollback during restore persistence preserves the exact acknowledgement and waits five seconds', () => {
  const { result, rollback } = startedAtLaterClock();
  const requested = transition(result.state, event('DISARM', result.state.lastNowMs + 1),
    chargingContext(result.state.lastNowMs + 1));
  const acknowledged = save(requested.state, persist(requested), rollback, chargingContext(rollback));
  assert.equal(acknowledged.state.mode, 'RESTORING');
  assert.deepEqual(acknowledged.actions, []);
  const early = transition(acknowledged.state, event('TICK', rollback + 4_999), chargingContext(rollback + 4_999));
  assert.deepEqual(early.actions, []);
  const restored = transition(early.state, event('TICK', rollback + 5_000), chargingContext(rollback + 5_000));
  assert.deepEqual(writes(restored), [{ type: 'WRITE_MIN_SOC', value: 20, reason: 'restore_baseline' }]);
  assert.equal(restored.state.restoreAttempts, 1);
});

for (const source of ['tibber', 'soc-input', 'unknown']) {
  test(`unrelated ${source} error preserves pending restore and its exact journal acknowledgement`, () => {
    const { result } = started();
    const requested = transition(result.state, event('DISARM', NOW + 10), chargingContext(NOW + 10));
    const interrupted = transition(requested.state, event('IO_ERROR', NOW + 11, { source }), chargingContext(NOW + 11));
    assert.equal(interrupted.state.mode, 'RESTORING');
    assert.deepEqual(interrupted.state.pendingPersistence, requested.state.pendingPersistence);
    assert.deepEqual(interrupted.actions, []);
    const restored = save(interrupted.state, persist(requested), NOW + 12, chargingContext(NOW + 12));
    assert.deepEqual(writes(restored), [{ type: 'WRITE_MIN_SOC', value: 20, reason: 'restore_baseline' }]);
  });
}

test('only the matching journal failure can fault a pending restore transaction', () => {
  const { result } = started();
  const requested = transition(result.state, event('DISARM', NOW + 10), chargingContext(NOW + 10));
  const action = persist(requested);
  for (const details of [
    { source: 'journal' },
    { source: 'journal', record: action.record, slot: 'a' },
    { source: 'journal', record: { ...action.record, sequence: 99 }, slot: action.slot },
  ]) {
    const ignored = transition(requested.state, event('IO_ERROR', NOW + 11, details), chargingContext(NOW + 11));
    assert.equal(ignored.state.mode, 'RESTORING');
    assert.deepEqual(ignored.state.pendingPersistence, requested.state.pendingPersistence);
  }
  const failed = transition(requested.state, event('IO_ERROR', NOW + 11, {
    source: 'journal', record: action.record, slot: action.slot,
  }), chargingContext(NOW + 11));
  assert.equal(failed.state.mode, 'FAULT');
  assert.deepEqual(writes(save(failed.state, action, NOW + 12, chargingContext(NOW + 12))), []);
});

test('unrelated IO error during initial persistence revokes charging but preserves durable completion', () => {
  const { result, ctx } = prepared();
  const interrupted = transition(result.state, event('IO_ERROR', NOW + 2, { source: 'tibber' }), ctx);
  assert.deepEqual(interrupted.state.pendingPersistence, result.state.pendingPersistence);
  const saved = save(interrupted.state, persist(result), NOW + 3, ctx);
  assert.deepEqual(writes(saved), []);
  assert.equal(persist(saved)?.record.status, 'completed');
});


test('rollback requires minimum-SoC telemetry from the new epoch before persisting a restore attempt', () => {
  const { result, rollback } = startedAtLaterClock();
  const ctx = chargingContext(rollback);
  ctx.telemetry.minSoc.observedAtMs = rollback - 1;
  const stopped = transition(result.state, event('TICK', rollback), ctx);
  const waiting = transition(stopped.state, event('TICK', rollback + 5_000), ctx);
  assert.deepEqual(waiting.actions, []);
  const requested = transition(waiting.state, event('MIN_SOC_OBSERVED', rollback + 5_001, {
    value: 60, observedAtMs: rollback + 5_001,
  }), chargingContext(rollback + 5_001));
  assert.equal(persist(requested)?.record.restoreAttempts, 1);
});

test('repeated clock rollbacks preserve the durable four-attempt restore budget', () => {
  let { result, rollback } = startedAtLaterClock();
  for (let attempt = 1; attempt <= 4; attempt++) {
    const stopped = transition(result.state, event('TICK', rollback), chargingContext(rollback));
    assert.deepEqual(stopped.actions, []);
    const early = transition(stopped.state, event('TICK', rollback + 4_999), chargingContext(rollback + 4_999));
    assert.deepEqual(early.actions, []);
    const requested = transition(early.state, event('TICK', rollback + 5_000), chargingContext(rollback + 5_000));
    assert.equal(persist(requested)?.record.restoreAttempts, attempt);
    result = confirmRestore(requested, rollback + 5_001);
    assert.equal(writes(result).length, 1);
    rollback -= 60_000;
  }
  const stopped = transition(result.state, event('TICK', rollback), chargingContext(rollback));
  assert.deepEqual(stopped.actions, []);
  const exhausted = transition(stopped.state, event('TICK', rollback + 5_000), chargingContext(rollback + 5_000));
  assert.equal(exhausted.state.mode, 'FAULT');
  assert.equal(exhausted.state.session.restoreAttempts, 4);
  assert.deepEqual(exhausted.actions, []);
});

test('clock rollback cannot clear a latched external minimum-SoC conflict', () => {
  const { result, rollback } = startedAtLaterClock();
  const conflicted = transition(result.state, event('MIN_SOC_OBSERVED', result.state.lastNowMs + 1, {
    value: 42, observedAtMs: result.state.lastNowMs + 1,
  }), chargingContext(result.state.lastNowMs + 1));
  assert.equal(conflicted.state.mode, 'FAULT');
  const stopped = transition(conflicted.state, event('TICK', rollback), chargingContext(rollback));
  assert.equal(stopped.state.mode, 'FAULT');
  assert.equal(stopped.state.reason, 'EXTERNAL_MIN_SOC_CONFLICT');
  const later = transition(stopped.state, event('TICK', rollback + 5_000), chargingContext(rollback + 5_000));
  assert.equal(later.state.mode, 'FAULT');
  assert.deepEqual(later.actions, []);
});
