import test from 'node:test';
import assert from 'node:assert/strict';
import { createSessionRecord, advanceSessionRecord } from '../src/ess-shadow/session-ledger.mjs';
import * as api from '../src/ess-shadow/session-observer.mjs';
const window = { windowId: 'w', windowStartMs: 1000, deadlineMs: 10000000 };
const old = { schemaVersion: 2, sequence: 1, ...window, deliveredKwh: 4,
  lastSessionEnergyKwh: 4, lastSessionStartMs: 100000, disconnectedAtMs: 2000000,
  connected: false, updatedAtMs: 2000000 };
delete old.windowStartMs;
function rig(record = old, restart = false) {
  assert.equal(typeof api.createSessionObserver, 'function', 'pure observer is required');
  let state = api.createSessionObserver();
  let now = 2000000;
  const h = {
    get record() { return record; }, get state() { return state; },
    send(key, value, atMs = now) { now = atMs; state = api.recordSessionSample(state, { key, value, observedAtMs: atMs }); },
    pair(e, t, atMs) { this.send('evSessionEnergy', e, atMs); this.send('evSessionTime', t, atMs); },
    evaluate(commit = true, w = window) {
      const result = api.evaluateSessionObserver(state, record, w, now); state = result.state;
      if (result.observation && commit) {
        const next = record ? advanceSessionRecord(record, result.observation) : createSessionRecord(result.observation);
        assert.equal(next.ok, true, next.code); record = next.record;
      }
      return result;
    },
  };
  // Most reconnect cases start with an actual live disconnect. Restart cases
  // explicitly retain the disconnected durable record and discard live state.
  if (record && !record.connected && !restart) {
    const atMs = record.updatedAtMs;
    if (record.lastSessionStartMs === null) {
      record = null; h.send('evStatus', 1, atMs); h.pair(0, 0, atMs); h.evaluate();
    } else record = { ...record, connected: true, disconnectedAtMs: null };
    h.send('evStatus', 0, atMs); h.evaluate();
  }
  return h;
}
for (const order of ['SET', 'STE', 'EST', 'ETS', 'TSE', 'TES']) {
  test(`old4/new-time/new0.125 never doubles and confirms independently: ${order}`, () => {
    const h = rig();
    for (const key of order) {
      const [name, value] = { S: ['evStatus', 1], E: ['evSessionEnergy', 4], T: ['evSessionTime', 10] }[key];
      h.send(name, value, 2020000); h.evaluate();
      assert.equal(h.record.deliveredKwh, 4);
    }
    h.pair(0.125, 11, 2021000); assert.equal(h.evaluate().pending, true);
    for (let i = 0; i < 5; i++) assert.equal(h.evaluate().observation, undefined);
    h.pair(0.125, 12, 2022000); h.evaluate();
    assert.equal(h.record.deliveredKwh, 4.125);
    h.evaluate(); assert.equal(h.record.deliveredKwh, 4.125);
  });
}
test('equal and higher reconnect meters remain pending even with refreshed timestamps', () => {
  for (const e of [4, 5]) {
    const h = rig(); h.send('evStatus', 1, 2020000);
    for (let i = 0; i < 8; i++) { h.pair(e, 10 + i, 2020000 + i * 1000); assert.equal(h.evaluate().pending, true); }
    assert.equal(h.record.deliveredKwh, 4);
  }
});
test('waiting zero baseline and paused accepted meter stay neutral without invented identity', () => {
  const h = rig(null); h.send('evStatus', 1, 2020000); h.pair(0, 0, 2020000); h.evaluate();
  assert.equal(h.record.lastSessionStartMs, null);
  h.pair(0, 0, 2021000); assert.equal(h.evaluate().accountingNeutral, true);
  h.pair(0.125, 10, 2040000); assert.equal(h.evaluate().pending, true);
  h.pair(0.125, 11, 2041000); h.evaluate(); assert.equal(h.record.deliveredKwh, 0.125);
  const anchor = h.record.lastSessionStartMs;
  h.pair(0.125, 11, 2050000); assert.equal(h.evaluate().accountingNeutral, true);
  assert.equal(h.record.lastSessionStartMs, anchor);
});
test('a possible regression blocks immediately but only two independent pairs latch it', () => {
  const h = rig({ ...old, connected: true, disconnectedAtMs: null });
  h.send('evStatus', 1, 2020000); h.pair(4, 1920, 2020000); h.evaluate();
  h.pair(4, 1921, 2021000); h.evaluate();
  h.pair(3, 1922, 2022000); assert.equal(h.evaluate().pending, true);
  assert.equal(h.evaluate().fault, null);
  h.pair(3, 1923, 2023000); assert.equal(h.evaluate().fault, 'SESSION_ENERGY_REGRESSION');
});
test('ordered disconnect/reconnect survives an unrelated outstanding observation', () => {
  const h = rig({ ...old, connected: true, disconnectedAtMs: null });
  h.send('evStatus', 1, 2020000); h.pair(4, 1920, 2020000); h.evaluate();
  h.pair(4.1, 1921, 2021000); h.evaluate(false);
  h.send('evStatus', 0, 2022000); h.send('evStatus', 1, 2025000);
  h.evaluate(); h.evaluate(); assert.equal(h.record.connected, false);
  h.pair(0.125, 10, 2040000); h.evaluate(); h.pair(0.125, 11, 2041000); h.evaluate();
  assert.equal(h.record.deliveredKwh, 4.225);
});
test('unprocessed input evidence is bounded and overflow fails closed', () => {
  const h = rig(); for (let i = 0; i < 1000; i++) h.send('evStatus', i % 2, 2020000 + i);
  assert.ok(JSON.stringify(h.state).length < 30000);
  assert.equal(h.evaluate().fault, 'SESSION_EVIDENCE_OVERFLOW');
});

test('old time with new meter and repeated stale time cannot confirm a reconnect', () => {
  const h = rig(); h.send('evStatus', 1, 2020000);
  for (let i = 0; i < 6; i++) { h.pair(0.125, 1920, 2020000 + i * 2000); assert.equal(h.evaluate().pending, true); }
  assert.equal(h.record.deliveredKwh, 4);
  h.pair(0.125, 10, 2040000); h.evaluate(); h.pair(0.125, 11, 2041000); h.evaluate();
  assert.equal(h.record.deliveredKwh, 4.125);
});
test('reset before reconnect status remains provisional and later confirms without another status change', () => {
  const h = rig(); h.send('evStatus', 0, 2020000);
  h.pair(0.125, 10, 2020000); h.evaluate();
  h.send('evStatus', 1, 2021000); h.evaluate();
  h.pair(0.125, 12, 2022000); h.evaluate(); h.pair(0.125, 13, 2023000); h.evaluate();
  assert.equal(h.record.deliveredKwh, 4.125);
});
test('zero old baseline needs explicit zero; a preceding unattributed positive tail cannot be erased', () => {
  const h = rig({ ...old, deliveredKwh: 0, lastSessionEnergyKwh: 0, lastSessionStartMs: null });
  h.send('evStatus', 1, 2020000); h.pair(0.125, 10, 2020000); h.evaluate();
  h.pair(0.125, 11, 2021000); assert.equal(h.evaluate().pending, true);
  h.pair(0, 12, 2022000); h.evaluate(); h.pair(0, 13, 2023000);
  assert.equal(h.evaluate().pending, true); assert.equal(h.record.connected, false);
  const zero = rig({ ...old, deliveredKwh: 0, lastSessionEnergyKwh: 0, lastSessionStartMs: null });
  zero.send('evStatus', 1, 2020000); zero.pair(0, 10, 2020000); zero.evaluate();
  zero.pair(0, 11, 2021000); zero.evaluate();
  assert.equal(zero.record.connected, true); assert.equal(zero.record.deliveredKwh, 0);
});
test('neutrality cannot clear reconnect or restart ambiguity at an unchanged meter', () => {
  const h = rig({ ...old, connected: true, disconnectedAtMs: null });
  h.send('evStatus', 1, 2020000); h.pair(4, 0, 2020000); assert.equal(h.evaluate().accountingNeutral, false);
  h.pair(4, 0, 2022000); assert.equal(h.evaluate().pending, true);
  const zero = rig({ ...old, connected: true, disconnectedAtMs: null, lastSessionEnergyKwh: 0, lastSessionStartMs: null });
  zero.send('evStatus', 1, 2020000); zero.pair(0, 0, 2020000); zero.evaluate();
  zero.pair(0, 0, 2022000); assert.equal(zero.evaluate().pending, true);
});
test('mixed-generation tail stays unusable; confirmed old tail4.1 plus new0.125 totals4.225', () => {
  const h = rig(); h.send('evStatus', 0, 2020000);
  h.pair(4.1, 10, 2020000); assert.equal(h.evaluate().pending, true);
  h.pair(4.1, 11, 2021000); assert.equal(h.evaluate().pending, true);
  assert.equal(h.record.deliveredKwh, 4);
  h.pair(4.1, 1922, 2022000); h.evaluate(); h.pair(4.1, 1923, 2023000); h.evaluate();
  assert.equal(h.record.deliveredKwh, 4.1);
  h.send('evStatus', 1, 2024000); h.pair(0.125, 10, 2040000); h.evaluate();
  h.pair(0.125, 11, 2041000); h.evaluate(); assert.equal(h.record.deliveredKwh, 4.225);
});
test('a halted charging timer on positive delivery stays pending instead of manufacturing a new anchor', () => {
  const h = rig(null); h.send('evStatus', 1, 2020000); h.pair(0, 0, 2020000); h.evaluate();
  h.pair(0, 0, 2022000); assert.equal(h.evaluate().accountingNeutral, true);
  h.pair(0.1, 0, 2024000); h.evaluate(); h.pair(0.1, 0, 2026000);
  assert.equal(h.evaluate().pending, true); assert.equal(h.record.deliveredKwh, 0);
});
test('a continuous positive difference across a window is never silently rebased by later neutrality', () => {
  const h = rig({ ...old, connected: true, disconnectedAtMs: null, deadlineMs: 2010000 });
  const next = { windowId: 'next', windowStartMs: 2010000, deadlineMs: 10000000 };
  h.send('evStatus', 1, 2020000); h.pair(4.1, 1920, 2020000); h.evaluate(true, next);
  h.pair(4.1, 1921, 2021000);
  assert.equal(h.evaluate(true, next).reason, 'SESSION_WINDOW_AMBIGUOUS');
  h.pair(4, 1922, 2022000); h.evaluate(true, next); h.pair(4, 1923, 2023000);
  assert.equal(h.evaluate(true, next).reason, 'SESSION_WINDOW_AMBIGUOUS');
  assert.equal(h.record.windowId, 'w');
  const restarted = rig(h.record);
  restarted.send('evStatus', 1, 2024000); restarted.pair(4.1, 1924, 2024000); restarted.evaluate(true, next);
  restarted.pair(4.1, 1925, 2025000);
  assert.equal(restarted.evaluate(true, next).reason, 'SESSION_WINDOW_AMBIGUOUS');
  assert.equal(restarted.record.deliveredKwh, 4);
});
test('an ambiguous positive old tail seen after reconnect cannot disappear behind a clean new meter', () => {
  const h = rig(); h.send('evStatus', 1, 2020000);
  h.pair(4.1, 1920, 2020000); assert.equal(h.evaluate().pending, true);
  h.pair(0.125, 10, 2040000); h.evaluate(); h.pair(0.125, 11, 2041000);
  assert.equal(h.evaluate().pending, true);
  assert.equal(h.record.deliveredKwh, 4);
});
for (const evaluateTailImmediately of [true, false]) {
  test(`a reset witness cannot hide a later unpaired higher tail (immediate=${evaluateTailImmediately})`, () => {
    const h = rig(); h.send('evStatus', 1, 2020000);
    h.pair(0.125, 10, 2020000); assert.equal(h.evaluate().pending, true);
    h.send('evSessionEnergy', 4.1, 2021000);
    if (evaluateTailImmediately) h.evaluate();
    // No fresh timer accompanied4.1. Replacing the latest meter must not erase
    // evidence of potentially uncredited old-session delivery.
    h.pair(0.125, 12, 2022000);
    const result = h.evaluate();
    assert.equal(result.pending, true);
    assert.equal(result.observation, undefined);
    assert.equal(h.record.deliveredKwh, 4);
    assert.equal(h.evaluate().accountingNeutral, false);
    h.pair(0.125, 13, 2023000); assert.equal(h.evaluate().pending, true);
  });
}
test('two old-anchor tail pairs arriving after reconnect credit4.1 before new0.125', () => {
  const h = rig(); h.send('evStatus', 1, 2020000);
  h.pair(4.1, 1920, 2020000); h.evaluate(); h.pair(4.1, 1921, 2021000); h.evaluate();
  assert.equal(h.record.deliveredKwh, 4.1); assert.equal(h.record.connected, false);
  h.pair(0.125, 10, 2040000); h.evaluate(); h.pair(0.125, 11, 2041000); h.evaluate();
  assert.equal(h.record.deliveredKwh, 4.225);
});
test('first confirmed identity wholly inside a new window credits all3 from a known zero baseline', () => {
  const h = rig(null);
  const previous = { ...window, deadlineMs: 2010000 };
  h.send('evStatus', 1, 2000000); h.pair(0, 0, 2000000); h.evaluate(true, previous);
  const next = { windowId: 'next', windowStartMs: 2010000, deadlineMs: 10000000 };
  h.send('evStatus', 1, 2600000); h.pair(3, 500, 2600000); h.evaluate(true, next);
  h.pair(3, 501, 2601000); h.evaluate(true, next);
  assert.equal(h.record.deliveredKwh, 3); assert.equal(h.record.windowId, 'next');
});
test('restart cannot erase a seen but uncommitted positive tail from disconnected durable4', () => {
  const before = rig(); before.send('evStatus', 1, 2020000); before.pair(4.1, 1920, 2020000);
  assert.equal(before.evaluate().pending, true);
  const h = rig(before.record, true); h.send('evStatus', 1, 2040000);
  for (let i = 0; i < 4; i++) {
    h.pair(0.125, 10 + i, 2040000 + i * 1000);
    assert.equal(h.evaluate().reason, 'SESSION_RESTART_UNCERTAIN');
  }
  assert.equal(h.record.deliveredKwh, 4);
});
test('restart of connected unknown-zero identity cannot establish positive attribution from new pairs', () => {
  const h = rig({ ...old, connected: true, disconnectedAtMs: null, deliveredKwh: 0,
    lastSessionEnergyKwh: 0, lastSessionStartMs: null }, true);
  h.send('evStatus', 1, 2040000); h.pair(0.125, 10, 2040000); h.evaluate();
  h.pair(0.125, 11, 2041000); assert.equal(h.evaluate().reason, 'SESSION_RESTART_UNCERTAIN');
  assert.equal(h.record.deliveredKwh, 0);
});
