import assert from 'node:assert/strict';
import test from 'node:test';
import { advanceTeslaPreviewReplan, observeTeslaPreviewReplan,
  TESLA_PREVIEW_REQUEST_TOPIC, TESLA_PREVIEW_RESPONSE_TOPIC } from '../src/ess-shadow/tesla-preview-replan.mjs';

const NOW = Date.parse('2026-11-21T12:00:00.000Z');
const ID = '0123456789abcdef0123456789abcdef';
const OTHER_ID = '11111111111111111111111111111111';
const iso = value => new Date(value).toISOString();
const plug = (at = NOW, value = 1) => ({ value, observedAtMs: at });
const request = (extra = {}) => ({ topic: TESLA_PREVIEW_REQUEST_TOPIC,
  payload: JSON.stringify({ schema_version: 1, request_id: ID, requested_at: iso(NOW), ...extra }) });
const response = (extra = {}) => ({ topic: TESLA_PREVIEW_RESPONSE_TOPIC,
  payload: JSON.stringify({ schema_version: 1, request_id: ID, status: 'ok', soc: 59,
    observed_at: iso(NOW + 1000), cable_connected: true, ...extra }) });
const begin = () => advanceTeslaPreviewReplan(null, request(), NOW, plug());

test('explicit request starts a separate pending window without requiring a physical plug edge', () => {
  assert.equal(TESLA_PREVIEW_REQUEST_TOPIC, 'ess_control/cerbo/preview/tesla/replan');
  assert.equal(TESLA_PREVIEW_RESPONSE_TOPIC, 'ess_control/cerbo/preview/tesla/soc/response');
  const sample = plug();
  const before = structuredClone(sample);
  const state = advanceTeslaPreviewReplan(null, request(), NOW, sample);
  assert.equal(state.phase, 'PENDING');
  assert.equal(state.requestId, ID);
  assert.equal(state.startedAtMs, NOW);
  assert.equal(state.expiresAtMs, NOW + 130_000);
  assert.equal(state.plugObservedAtMs, NOW);
  assert.equal(state.soc, null);
  assert.deepEqual(sample, before);
  assert.equal(Object.hasOwn(state, 'pluggedAtMs'), false);
});

test('accept unchanged numeric SoC only with a strictly newer original Tesla timestamp', () => {
  const pending = begin();
  const before = structuredClone(pending);
  const ready = advanceTeslaPreviewReplan(pending, response(), NOW + 1000, plug(NOW + 1000));
  assert.equal(ready.phase, 'READY');
  assert.equal(ready.startedAtMs, NOW);
  assert.deepEqual(ready.soc, { value: 59, observedAtMs: NOW + 1000, cableConnected: true });
  assert.deepEqual(pending, before);
  for (const observed of [NOW - 1, NOW, NOW + 1001]) {
    assert.equal(advanceTeslaPreviewReplan(pending, response({ observed_at: iso(observed) }),
      NOW + 1000, plug(NOW + 1000)).phase, 'PENDING');
  }
});

test('reject retained, malformed, oversized, old, future and untyped requests', () => {
  for (const message of [
    { ...request(), retain: true }, { ...request(), topic: TESLA_PREVIEW_REQUEST_TOPIC + '/extra' },
    { ...request(), payload: '{' }, { ...request(), payload: ' '.repeat(513) },
    { ...request(), payload: { schema_version: 1, request_id: ID, requested_at: iso(NOW) } },
    request({ schema_version: true }), request({ request_id: ID.toUpperCase() }),
    request({ request_id: 'x' }), request({ requested_at: iso(NOW - 30_001) }),
    request({ requested_at: iso(NOW + 5001) }), request({ requested_at: '2026-11-21T12:00:00Z' }),
    request({ requested_at: '2026-02-30T12:00:00.000Z' }), request({ extra: 'ignored?' }),
  ]) assert.equal(advanceTeslaPreviewReplan(null, message, NOW, plug()), null);
  for (const requestedAt of [NOW - 30_000, NOW + 5000]) {
    const accepted = advanceTeslaPreviewReplan(null, request({ requested_at: iso(requestedAt) }), NOW, plug());
    assert.equal(accepted.phase, 'PENDING');
    assert.equal(accepted.startedAtMs, requestedAt);
  }
  assert.equal(advanceTeslaPreviewReplan(null, { ...request(), payload: Buffer.from(request().payload) },
    NOW, plug()).phase, 'PENDING');
});

test('fresh disconnected and uncertain wallbox evidence reject the requested window visibly', () => {
  const cases = [
    [plug(NOW, 0), 'VEHICLE_DISCONNECTED'], [null, 'VEHICLE_UNAVAILABLE'],
    [plug(NOW, 12), 'VEHICLE_UNAVAILABLE'], [plug(NOW - 30_000), 'VEHICLE_UNAVAILABLE'],
    [plug(NOW + 1), 'VEHICLE_UNAVAILABLE'],
  ];
  for (const [sample, reason] of cases) {
    const failed = advanceTeslaPreviewReplan(null, request(), NOW, sample);
    assert.equal(failed.phase, 'FAILED');
    assert.equal(failed.reason, reason);
    assert.equal(failed.failedAtMs, NOW);
  }
  for (const value of [1, 2, 7, 20, 24]) {
    assert.equal(advanceTeslaPreviewReplan(null, request(), NOW, plug(NOW, value)).phase, 'PENDING');
  }
});

test('duplicates, overlapping begins and mismatched responses cannot restart a window', () => {
  const pending = begin();
  const overlap = advanceTeslaPreviewReplan(pending,
    request({ request_id: OTHER_ID, requested_at: iso(NOW + 1) }), NOW + 1, plug(NOW + 1));
  assert.equal(overlap.requestId, ID);
  assert.equal(overlap.startedAtMs, NOW);
  assert.equal(overlap.phase, 'PENDING');
  const ready = advanceTeslaPreviewReplan(overlap, response(), NOW + 1000, plug(NOW + 1000));
  assert.equal(advanceTeslaPreviewReplan(ready, request(), NOW + 1000, plug(NOW + 1000)).phase, 'READY');
  assert.equal(advanceTeslaPreviewReplan(ready,
    request({ request_id: OTHER_ID, requested_at: iso(NOW + 1) }), NOW + 1000, plug(NOW + 1000)).phase, 'READY');
  assert.equal(advanceTeslaPreviewReplan(pending, response({ request_id: OTHER_ID }),
    NOW + 1000, plug(NOW + 1000)).phase, 'PENDING');
  const duplicate = advanceTeslaPreviewReplan(ready, response({ soc: 1 }), NOW + 1001, plug(NOW + 1001));
  assert.equal(duplicate.soc.value, 59);
  const fresh = advanceTeslaPreviewReplan(ready,
    request({ request_id: '22222222222222222222222222222222', requested_at: iso(NOW + 1001) }),
    NOW + 1001, plug(NOW + 1001));
  assert.equal(fresh.phase, 'PENDING');
  assert.equal(fresh.startedAtMs, NOW + 1001);
});

test('only fixed correlated errors terminate a pending request', () => {
  const pending = begin();
  for (const reason of ['FLEET_UNAVAILABLE', 'FLEET_RATE_LIMITED', 'WAKE_UNAVAILABLE', 'REFRESH_FAILED',
    'FRESH_SOC_TIMEOUT', 'VEHICLE_DISCONNECTED', 'MQTT_UNAVAILABLE']) {
    const message = { topic: TESLA_PREVIEW_RESPONSE_TOPIC,
      payload: JSON.stringify({ schema_version: 1, request_id: ID, status: 'error', reason }) };
    const failed = advanceTeslaPreviewReplan(pending, message, NOW + 1000, plug(NOW + 1000));
    assert.equal(failed.phase, 'FAILED');
    assert.equal(failed.reason, reason);
    assert.equal(failed.failedAtMs, NOW + 1000);
    assert.equal(advanceTeslaPreviewReplan(failed, response(), NOW + 1001, plug(NOW + 1001)).phase, 'FAILED');
  }
  for (const message of [
    { ...response(), retain: true }, response({ extra: 1 }), response({ soc: '59' }),
    response({ soc: Infinity }), response({ cable_connected: false }), response({ status: 'error', reason: 'secret' }),
    { topic: TESLA_PREVIEW_RESPONSE_TOPIC, payload: JSON.stringify({
      schema_version: 1, request_id: ID, status: 'error', reason: 'private exception text' }) },
  ]) assert.equal(advanceTeslaPreviewReplan(pending, message, NOW + 1000, plug(NOW + 1000)).phase, 'PENDING');
});

test('deadline expires once and a late response cannot revive the request', () => {
  let pending = begin();
  for (let at = NOW + 20_000; at < NOW + 130_000; at += 20_000) {
    pending = observeTeslaPreviewReplan(pending, at, plug(at));
    assert.equal(pending.phase, 'PENDING');
  }
  const failed = observeTeslaPreviewReplan(pending, NOW + 130_000, plug(NOW + 130_000));
  assert.equal(failed.phase, 'FAILED');
  assert.equal(failed.reason, 'FRESH_SOC_TIMEOUT');
  assert.equal(advanceTeslaPreviewReplan(failed, response({ observed_at: iso(NOW + 130_001) }),
    NOW + 130_001, plug(NOW + 130_001)).phase, 'FAILED');
  assert.equal(advanceTeslaPreviewReplan(null, response(), NOW + 1000, plug(NOW + 1000)), null);
});

test('disconnect, unknown status, missing observations and gaps irreversibly invalidate active windows', () => {
  const ready = advanceTeslaPreviewReplan(begin(), response(), NOW + 1000, plug(NOW + 1000));
  for (const original of [begin(), ready]) {
    for (const [at, sample, reason] of [
      [NOW + 2000, plug(NOW + 2000, 0), 'VEHICLE_DISCONNECTED'],
      [NOW + 2000, plug(NOW + 2000, 12), 'VEHICLE_UNAVAILABLE'],
      [NOW + 2000, null, 'VEHICLE_UNAVAILABLE'],
      [NOW + 31_000, plug(NOW + 31_000), 'VEHICLE_UNAVAILABLE'],
      [NOW + 31_000, plug(NOW + 1000), 'VEHICLE_UNAVAILABLE'],
    ]) {
      const failed = observeTeslaPreviewReplan(original, at, sample);
      assert.equal(failed.phase, 'FAILED');
      assert.equal(failed.reason, reason);
      assert.equal(observeTeslaPreviewReplan(failed, at + 1, plug(at + 1)).phase, 'FAILED');
    }
  }
  assert.equal(observeTeslaPreviewReplan(null, NOW, plug()), null);
});

test('continuous connected reports preserve the anchor and do not rewrite the Tesla measurement', () => {
  let ready = advanceTeslaPreviewReplan(begin(), response(), NOW + 1000, plug(NOW + 1000));
  const originalSoc = structuredClone(ready.soc);
  for (let at = NOW + 20_000; at < NOW + 180_000; at += 20_000) {
    ready = observeTeslaPreviewReplan(ready, at, plug(at, 2));
    assert.equal(ready.phase, 'READY');
    assert.equal(ready.startedAtMs, NOW);
    assert.deepEqual(ready.soc, originalSoc);
  }
  assert.equal(observeTeslaPreviewReplan(ready, NOW, plug()).phase, 'FAILED');
});

test('connection epoch rejects buffered requests from a previous boot or plug session', () => {
  const floor = NOW + 1000;
  assert.equal(advanceTeslaPreviewReplan(null, request(), floor, plug(floor), 30, floor), null);
  const fresh = advanceTeslaPreviewReplan(null, request({ requested_at: iso(floor) }),
    floor, plug(floor), 30, floor);
  assert.equal(fresh.phase, 'PENDING');
  assert.equal(fresh.startedAtMs, floor);
  assert.equal(Object.hasOwn(fresh, 'pluggedAtMs'), false);
  const pending = begin();
  const unchanged = advanceTeslaPreviewReplan(pending,
    request({ request_id: OTHER_ID, requested_at: iso(NOW + 500) }), floor, plug(floor), 30, floor);
  assert.equal(unchanged.requestId, ID);
  assert.equal(unchanged.latestRequestedAtMs, NOW);
});

test('a later physical session supersedes a failed manual window without reviving its replies', async () => {
  const { supersedeTeslaPreviewReplan } = await import('../src/ess-shadow/tesla-preview-replan.mjs');
  const ready = advanceTeslaPreviewReplan(begin(), response(), NOW + 1000, plug(NOW + 1000));
  const failed = observeTeslaPreviewReplan(ready, NOW + 2000, plug(NOW + 2000, 0));
  const physical = { connected: true, pluggedAtMs: NOW + 3000,
    lastDisconnectedAtMs: NOW + 2000, observedAtMs: NOW + 3000 };
  const before = structuredClone(failed);
  const superseded = supersedeTeslaPreviewReplan(failed, physical, NOW + 3000);
  assert.equal(superseded.phase, 'SUPERSEDED');
  assert.equal(superseded.startedAtMs, NOW);
  assert.deepEqual(superseded.seenRequestIds, [ID]);
  assert.deepEqual(failed, before);
  assert.equal(observeTeslaPreviewReplan(superseded, NOW + 3001, null).phase, 'SUPERSEDED');
  assert.equal(advanceTeslaPreviewReplan(superseded, response(), NOW + 3001, plug(NOW + 3001)).phase, 'SUPERSEDED');
  assert.equal(advanceTeslaPreviewReplan(superseded, request(), NOW + 3001, plug(NOW + 3001)).phase, 'SUPERSEDED');
  const fresh = advanceTeslaPreviewReplan(superseded,
    request({ request_id: OTHER_ID, requested_at: iso(NOW + 3001) }), NOW + 3001, plug(NOW + 3001));
  assert.equal(fresh.phase, 'PENDING');
  assert.equal(fresh.requestId, OTHER_ID);
  for (const invalid of [null, { ...physical, connected: false }, { ...physical, pluggedAtMs: NOW },
    { ...physical, observedAtMs: NOW + 3001 }, { ...physical, pluggedAtMs: NOW + 3001 },
    { ...physical, observedAtMs: NOW - 27_000 }]) {
    assert.equal(supersedeTeslaPreviewReplan(failed, invalid, NOW + 3000).phase, 'FAILED');
  }
  assert.equal(supersedeTeslaPreviewReplan(null, physical, NOW + 3000), null);
  assert.equal(supersedeTeslaPreviewReplan(ready, physical, NOW + 3000).phase, 'READY');
});
