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
    refresh(w = window) {
      assert.equal(typeof api.refreshUnissuedSessionOffer, 'function', 'observer must own offer coalescing');
      const result = api.refreshUnissuedSessionOffer(state, record, w, now); state = result.state;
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

function ordinaryOffer() {
  const h = rig({ ...old, connected: true, disconnectedAtMs: null });
  h.send('evStatus', 1, 2020000); h.pair(4, 1920, 2020000); h.evaluate();
  h.pair(4, 1921, 2021000); h.evaluate();
  h.pair(4.1, 1922, 2022000); h.evaluate(false);
  return h;
}
test('unissued ordinary offers coalesce independent pairs against their original durable sequence', () => {
  const h = ordinaryOffer(); const sequence = h.record.sequence;
  for (let i = 1; i <= 100; i++) {
    h.pair((4100 + i) / 1000, 1922 + i / 100, 2022000 + i * 10);
    const result = h.refresh();
    assert.equal(result.flushRequired, false);
    assert.equal(result.observation.sessionEnergyKwh, (4100 + i) / 1000);
    assert.equal(h.record.sequence, sequence);
    assert.equal(h.record.deliveredKwh, 4);
  }
  h.evaluate(); assert.equal(h.record.deliveredKwh, 4.2);
  assert.equal(h.record.sequence, sequence + 1);
});
test('unissued refresh flushes ordinary energy before preserving a disconnect edge', () => {
  const h = ordinaryOffer(); h.send('evStatus', 0, 2023000); h.send('evStatus', 1, 2024000);
  assert.equal(h.refresh().flushRequired, true);
  h.evaluate(); assert.equal(h.record.deliveredKwh, 4.1);
  h.evaluate(); assert.equal(h.record.connected, false);
  h.evaluate(); assert.equal(h.record.connected, false);
});
test('unissued refresh cannot replace an old-window offer with a new-window observation', () => {
  const h = ordinaryOffer();
  assert.equal(h.refresh({ windowId: 'next', windowStartMs: 2022500, deadlineMs: 20000000 }).flushRequired, true);
  h.evaluate(); assert.equal(h.record.windowId, 'w');
});
test('intermediate unpaired spike survives coalescing and fails closed after confirmed offer flush', () => {
  const h = ordinaryOffer();
  h.send('evSessionEnergy', 10, 2023000); h.pair(4.2, 1924, 2024000);
  assert.equal(h.refresh().flushRequired, true);
  h.evaluate(); assert.equal(h.record.deliveredKwh, 4.1);
  assert.equal(h.evaluate().fault, 'SESSION_ENERGY_JUMP');
});
test('intermediate unpaired regression cannot vanish behind a replacing healthy pair', () => {
  const h = ordinaryOffer();
  h.send('evSessionEnergy', 3, 2023000); h.pair(4.2, 1924, 2024000);
  assert.equal(h.refresh().flushRequired, true);
  h.evaluate(); assert.equal(h.record.deliveredKwh, 4.1);
  assert.equal(h.evaluate().pending, true);
  assert.equal(h.record.deliveredKwh, 4.1);
});
test('unpaired timer reset cannot vanish after ordinary offer flush', () => {
  const h = ordinaryOffer();
  h.send('evSessionTime', 0, 2023000);
  h.send('evSessionTime', 1924, 2024000);
  h.send('evSessionEnergy', 4.2, 2024000);
  assert.equal(h.refresh().flushRequired, true);
  h.evaluate(); assert.equal(h.record.deliveredKwh, 4.1);
  const after = h.evaluate();
  assert.equal(after.pending, true);
  assert.equal(after.observation, undefined);
  for (let second = 5; second <= 8; second++) {
    h.pair(4.2, 1920 + second, 2020000 + second * 1000);
    assert.equal(h.evaluate().pending, true);
    assert.equal(h.record.deliveredKwh, 4.1);
  }
});
test('refresh validates initial physical bounds before offering any IO candidate', () => {
  const h = rig(null); h.send('evStatus', 1, 2020000);
  h.pair(10, 10, 2020000); h.evaluate(false);
  h.pair(10, 11, 2021000);
  const result = h.refresh();
  assert.equal(result.fault, 'SESSION_ENERGY_JUMP');
  assert.equal(result.observation, undefined);
});
test('observer alone rejects ambiguous offers and retains independent evidence for retry', () => {
  const h = rig(null); h.send('evStatus', 1, 2020000);
  h.pair(0.1, 2100, 2020000); h.evaluate(false);
  h.pair(0.1, 2101, 2021000);
  const rejected = h.refresh();
  assert.equal(rejected.pending, true);
  assert.equal(rejected.reason, 'SESSION_BASELINE_AMBIGUOUS');
  assert.equal(rejected.observation, undefined);
  h.pair(0.1, 10, 2022000); assert.equal(h.refresh().pending, true);
  h.pair(0.1, 11, 2023000); assert.equal(h.refresh().observation.sessionEnergyKwh, 0.1);
});
test('unpaired higher meter before disconnect remains unresolved after offer flush and reconnect', () => {
  const h = ordinaryOffer();
  h.send('evSessionEnergy', 4.2, 2023000);
  assert.equal(h.refresh().observation.sessionEnergyKwh, 4.1, 'no independently refreshed timer');
  h.send('evStatus', 0, 2024000); h.send('evStatus', 1, 2025000);
  assert.equal(h.refresh().flushRequired, true);
  h.evaluate(); h.evaluate(); h.evaluate();
  h.send('evStatus', 1, 2040000);
  h.pair(0.125, 10, 2040000); h.evaluate();
  h.pair(0.125, 11, 2041000);
  assert.equal(h.evaluate().pending, true);
  assert.equal(h.record.deliveredKwh, 4.1);
});
for (const mode of ['immediate', 'queued', 'coalesced']) {
  test(`connected high replaced before disconnect stays unresolved (${mode})`, () => {
    const h = rig({ ...old, connected: true, disconnectedAtMs: null });
    h.send('evStatus', 1, 2020000); h.pair(4, 1920, 2020000); h.evaluate();
    h.pair(4, 1921, 2021000); h.evaluate();
    if (mode === 'coalesced') { h.pair(4.01, 1922, 2022000); h.evaluate(false); }
    for (const [key, value, atMs] of [
      ['evSessionEnergy', 4.1, 2023000], ['evSessionEnergy', 0, 2024000],
      ['evStatus', 0, 2025000], ['evStatus', 1, 2026000],
    ]) {
      h.send(key, value, atMs);
      if (mode === 'immediate') h.evaluate();
      if (mode === 'coalesced') h.refresh();
    }
    for (let i = 0; i < 4; i++) h.evaluate();
    const committed = mode === 'coalesced' ? 4.01 : 4;
    assert.equal(h.record.deliveredKwh, committed, 'unpaired high is not creditable');
    for (let i = 0; i < 3; i++) {
      h.pair(0.125, 10 + i, 2040000 + i * 1000);
      assert.equal(h.evaluate().pending, true, 'new pairs cannot erase old delivery uncertainty');
      assert.equal(h.record.deliveredKwh, committed);
    }
    assert.equal(h.state.tailPendingEnergy, 4.1);
    h.pair(4.1, 1943, 2043000); h.evaluate();
    assert.equal(h.record.deliveredKwh, committed, 'one old-anchor pair is insufficient');
    h.pair(4.1, 1944, 2044000); h.evaluate();
    assert.equal(h.record.deliveredKwh, 4.1);
    h.pair(0.125, 15, 2045000); h.evaluate();
    h.pair(0.125, 16, 2046000); h.evaluate();
    assert.equal(h.record.deliveredKwh, 4.225);
  });
}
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
