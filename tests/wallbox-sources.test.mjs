import assert from 'node:assert/strict';
import test from 'node:test';
import { buildStatusPayload } from '../src/ess-shadow/mqtt-payload.mjs';
import { readShadowPrice, encodeWallboxSlot, selectWallboxJournal } from '../src/wallbox-test/sources.mjs';

const startMs = Date.parse('2026-11-10T22:00:00.000Z');
const nowMs = startMs + 3_595_000;
const snapshot = buildStatusPayload({ nowMs, maxPriceAgeSeconds: 600, evMaxPriceEurPerKwh: 0.3,
  tariff: { currentOk: true, code: 'PRICE_HORIZON_INCOMPLETE', intervalMinutes: 60,
    currentPrice: 0.25, fetchedAtMs: nowMs - 60_000, coverageEndMs: startMs + 7_200_000,
    intervals: [0.25, 0.45].map((totalEurPerKwh, i) => ({
      startMs: startMs + i * 3_600_000, endMs: startMs + (i + 1) * 3_600_000, totalEurPerKwh,
    })) },
});
const mqtt = { topic: 'ess_control/cerbo/status', retain: false, payload: JSON.stringify(snapshot) };

test('accepts the fresh current price of a blocked Shadow plan, but it expires at the slot boundary', () => {
  assert.equal(snapshot.plan_status, 'PLAN_INVALID');
  assert.deepEqual(readShadowPrice(mqtt, nowMs), {
    eurPerKwh: 0.25, maxEurPerKwh: 0.3, endMs: startMs + 3_600_000, expiresMs: startMs + 3_600_000,
  });
  assert.equal(readShadowPrice(mqtt, startMs + 3_600_000), null);
  assert.equal(readShadowPrice({ ...mqtt, retain: true }, nowMs), null);
  assert.equal(readShadowPrice({ ...mqtt, topic: 'ess_control/cerbo/start' }, nowMs), null);
});

test('rejects stale reports, invalid caps and mismatched price horizons', () => {
  for (const patch of [{ ev_max_price_eur_per_kwh: null }, { observed_at: '2026-11-10T22:50:00.000Z' },
    { tariff_reason: 'PRICE_GRAPHQL_UNAUTHORIZED' }, { price_age_s: null }, { current_price_eur_per_kwh: 0.3 },
    { price_horizon: { ...snapshot.price_horizon, start: '2026-11-11T00:00:00.000Z' } }]) {
    assert.equal(readShadowPrice({ ...mqtt, payload: { ...snapshot, ...patch } }, nowMs), null);
  }
});

test('journal preserves a pending baseline and fails closed on corrupt or missing generations', () => {
  const baseline = { schema: 1, baselineA: 16 };
  const pending = encodeWallboxSlot(1, baseline);
  const cleared = encodeWallboxSlot(2, null);
  assert.deepEqual(selectWallboxJournal(null, null), { valid: true, record: null, sequence: 0, slot: null });
  assert.deepEqual(selectWallboxJournal(pending, null), { valid: true, record: baseline, sequence: 1, slot: 'a' });
  assert.deepEqual(selectWallboxJournal(pending, cleared), { valid: true, record: null, sequence: 2, slot: 'b' });
  for (const [a, b] of [[pending, '{'], [null, cleared], [pending, pending], [undefined, null]]) {
    assert.equal(selectWallboxJournal(a, b).valid, false);
  }
});
