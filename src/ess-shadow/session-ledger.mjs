// Pre-deployment schema v2 is intentionally incompatible with v1: an old meter
// without session identity cannot be safely migrated. Decode it as invalid.
const RECORD_KEYS = ['schemaVersion', 'sequence', 'windowId', 'deadlineMs',
  'deliveredKwh', 'lastSessionEnergyKwh', 'lastSessionStartMs', 'disconnectedAtMs', 'connected', 'updatedAtMs'];
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const energy = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const timestamp = value => Number.isSafeInteger(value) && value >= 0;
const identity = value => typeof value === 'string' && value.length > 0;
const zero = value => value === 0 ? 0 : value;
// Session time is reported in seconds. Keep one fixed anchor; never accumulate drift.
const SESSION_CLOCK_SLOP_MS = 1000;
const finite = value => typeof value === 'number' && Number.isFinite(value);
const timeSampleAt = observation => observation.sessionTimeObservedAtMs ?? observation.observedAtMs;
const connectionAt = observation => observation.connectionObservedAtMs ?? observation.observedAtMs;
const sessionStart = observation => timeSampleAt(observation) - observation.sessionTimeSeconds * 1000;
const possibleEnergy = elapsedMs => 26 * (Math.max(0, elapsedMs) + 30_000) / 3_600_000 + 0.01 + 1e-12;

function validRecord(record) {
  return object(record) && Object.keys(record).length === RECORD_KEYS.length &&
    RECORD_KEYS.every(key => Object.hasOwn(record, key)) &&
    record.schemaVersion === 2 && Number.isSafeInteger(record.sequence) && record.sequence >= 1 &&
    identity(record.windowId) && timestamp(record.deadlineMs) && timestamp(record.updatedAtMs) &&
    record.updatedAtMs < record.deadlineMs && typeof record.connected === 'boolean' &&
    energy(record.deliveredKwh) && energy(record.lastSessionEnergyKwh) &&
    (record.lastSessionStartMs === null ? (!record.connected || record.lastSessionEnergyKwh === 0) :
      finite(record.lastSessionStartMs) && record.lastSessionStartMs <= record.updatedAtMs) &&
    (record.connected ? record.disconnectedAtMs === null :
      timestamp(record.disconnectedAtMs) && record.disconnectedAtMs <= record.updatedAtMs);
}

function validObservation(observation) {
  return object(observation) && identity(observation.windowId) &&
    timestamp(observation.windowStartMs) && timestamp(observation.deadlineMs) &&
    timestamp(observation.observedAtMs) && observation.windowStartMs <= observation.observedAtMs &&
    observation.observedAtMs < observation.deadlineMs && typeof observation.connected === 'boolean' &&
    energy(observation.sessionEnergyKwh) && energy(observation.sessionTimeSeconds) &&
    timestamp(timeSampleAt(observation)) && timeSampleAt(observation) <= observation.observedAtMs &&
    timestamp(connectionAt(observation)) && connectionAt(observation) <= observation.observedAtMs &&
    Number.isFinite(sessionStart(observation));
}

function canonicalRecord(record) {
  return Object.fromEntries(RECORD_KEYS.map(key => [key,
    key === 'deliveredKwh' || key === 'lastSessionEnergyKwh' ? zero(record[key]) : record[key]]));
}

/** First boot can count the meter only when its session belongs to this window. */
export function createSessionRecord(observation) {
  if (!validObservation(observation)) return { ok: false, code: 'SESSION_OBSERVATION_INVALID' };
  const sessionStartMs = sessionStart(observation);
  if (observation.connected && sessionStartMs < observation.windowStartMs && observation.sessionEnergyKwh > 0) {
    return { ok: false, code: 'SESSION_BASELINE_AMBIGUOUS' };
  }
  if (observation.connected && observation.sessionEnergyKwh > possibleEnergy(observation.observedAtMs - sessionStartMs)) {
    return { ok: false, code: 'SESSION_ENERGY_JUMP' };
  }
  return {
    ok: true, code: 'SESSION_CREATED',
    record: {
      schemaVersion: 2, sequence: 1, windowId: observation.windowId, deadlineMs: observation.deadlineMs,
      deliveredKwh: observation.connected ? zero(observation.sessionEnergyKwh) : 0,
      lastSessionEnergyKwh: zero(observation.sessionEnergyKwh), connected: observation.connected,
      lastSessionStartMs: observation.connected && observation.sessionEnergyKwh > 0 ? sessionStartMs : null,
      disconnectedAtMs: observation.connected ? null : connectionAt(observation),
      updatedAtMs: observation.observedAtMs,
    },
  };
}

/** Produce a candidate for persistence; this function never changes the prior record. */
export function advanceSessionRecord(previous, observation) {
  const fail = code => ({ ok: false, code, changed: false });
  if (!validRecord(previous)) return fail('SESSION_RECORD_INVALID');
  if (!validObservation(observation)) return fail('SESSION_OBSERVATION_INVALID');
  if (observation.observedAtMs < previous.updatedAtMs) return fail('SESSION_TIME_ROLLBACK');
  const rollover = observation.windowId !== previous.windowId;
  if ((!rollover && observation.deadlineMs !== previous.deadlineMs) ||
      (rollover && (observation.deadlineMs <= previous.deadlineMs || observation.windowStartMs < previous.deadlineMs))) {
    return fail('SESSION_WINDOW_INVALID');
  }
  if (previous.connected && observation.connected &&
      observation.sessionEnergyKwh < previous.lastSessionEnergyKwh) {
    return fail('SESSION_ENERGY_REGRESSION');
  }
  const startMs = sessionStart(observation);
  const reconnect = !previous.connected && observation.connected;
  const sameSession = previous.lastSessionStartMs !== null &&
    Math.abs(startMs - previous.lastSessionStartMs) <= SESSION_CLOCK_SLOP_MS;
  // A lower meter alone is never evidence of a new session. A reconnect must
  // start after the observed disconnect and outside both clock-precision bounds.
  if (reconnect && (startMs <= previous.disconnectedAtMs + SESSION_CLOCK_SLOP_MS ||
      (previous.lastSessionStartMs !== null && startMs <= previous.lastSessionStartMs + SESSION_CLOCK_SLOP_MS))) {
    return fail('SESSION_BASELINE_AMBIGUOUS');
  }
  const neutral = observation.accountingNeutral === true &&
    observation.sessionEnergyKwh === previous.lastSessionEnergyKwh;
  const firstIdentity = previous.connected && previous.lastSessionStartMs === null &&
    previous.lastSessionEnergyKwh === 0 && observation.sessionEnergyKwh > 0;
  if (previous.connected && observation.connected && !sameSession && !neutral && !firstIdentity) return fail('SESSION_BASELINE_AMBIGUOUS');
  if (!observation.connected &&
      observation.sessionEnergyKwh > previous.lastSessionEnergyKwh && !sameSession) return fail('SESSION_BOUNDARY_PENDING');
  const delta = reconnect ? observation.sessionEnergyKwh :
    Math.max(0, observation.sessionEnergyKwh - previous.lastSessionEnergyKwh);
  const newIdentity = reconnect || firstIdentity;
  const elapsedMs = newIdentity ? observation.observedAtMs - startMs : observation.observedAtMs - previous.updatedAtMs;
  if (delta > possibleEnergy(elapsedMs)) return fail('SESSION_ENERGY_JUMP');
  if (rollover && !newIdentity && delta > 0) return fail('SESSION_WINDOW_AMBIGUOUS');
  if (rollover && newIdentity && startMs < observation.windowStartMs && delta > 0) return fail('SESSION_WINDOW_AMBIGUOUS');
  const deliveredKwh = rollover ? (newIdentity ? zero(observation.sessionEnergyKwh) : 0) : zero(previous.deliveredKwh + delta);
  // Disconnected telemetry can already contain a new meter generation. Retain
  // the old identity/baseline until a connected observation proves the boundary.
  const lastSessionEnergyKwh = observation.connected || rollover ? zero(observation.sessionEnergyKwh) :
    Math.max(previous.lastSessionEnergyKwh, observation.sessionEnergyKwh);
  const lastSessionStartMs = reconnect || firstIdentity ?
    (observation.sessionEnergyKwh === 0 ? null : startMs) : previous.lastSessionStartMs;
  const disconnectedAtMs = observation.connected ? null :
    previous.connected ? connectionAt(observation) : previous.disconnectedAtMs;
  if (!energy(deliveredKwh)) return fail('SESSION_ENERGY_INVALID');
  const changed = rollover || observation.connected !== previous.connected ||
    lastSessionEnergyKwh !== previous.lastSessionEnergyKwh || deliveredKwh !== previous.deliveredKwh;
  if (!changed) return { ok: true, code: 'SESSION_UNCHANGED', record: canonicalRecord(previous), changed: false };
  if (previous.sequence === Number.MAX_SAFE_INTEGER) return fail('SESSION_SEQUENCE_OVERFLOW');
  return {
    ok: true, code: 'SESSION_ADVANCED', changed: true,
    record: {
      schemaVersion: 2, sequence: previous.sequence + 1,
      windowId: observation.windowId, deadlineMs: observation.deadlineMs, deliveredKwh,
      lastSessionEnergyKwh, lastSessionStartMs, disconnectedAtMs, connected: observation.connected,
      updatedAtMs: observation.observedAtMs,
    },
  };
}

/** Stable UTF-8 JSON payload for exact write/readback comparisons by the I/O layer. */
export function encodeSessionRecord(record) {
  if (!validRecord(record)) throw new TypeError('Invalid session record');
  return JSON.stringify(canonicalRecord(record));
}

function assertSlot(slot) {
  if (slot !== 'a' && slot !== 'b') throw new RangeError('Invalid session slot');
}

/** Missing files are distinct from files that exist but contain invalid state. */
export function decodeSessionSlot(raw, slot) {
  assertSlot(slot);
  if (raw === null) return { kind: 'none', slot, errors: [] };
  const invalid = () => ({ kind: 'invalid', slot, errors: [`SESSION_SLOT_${slot.toUpperCase()}_INVALID`] });
  if (typeof raw !== 'string') return invalid();
  let record;
  try { record = JSON.parse(raw); } catch { return invalid(); }
  if (!validRecord(record)) return invalid();
  return { kind: 'valid', slot, record: canonicalRecord(record), errors: [] };
}

/** Select decoded slots; equal sequence numbers may never describe different state. */
export function selectLatestSessionSlot(a, b) {
  const errors = [...a.errors, ...b.errors];
  if (a.kind === 'invalid' || b.kind === 'invalid') return { kind: 'invalid', errors };
  const valid = [a, b].filter(result => result.kind === 'valid');
  if (valid.length === 0) return { kind: errors.length ? 'invalid' : 'none', errors };
  if (valid.length === 2 && a.record.sequence === b.record.sequence &&
      encodeSessionRecord(a.record) !== encodeSessionRecord(b.record)) {
    return { kind: 'invalid', errors: [...errors, 'SESSION_SLOT_SEQUENCE_CONFLICT'] };
  }
  valid.sort((left, right) => right.record.sequence - left.record.sequence ||
    (left.slot === 'a' ? -1 : 1));
  return { kind: 'valid', record: valid[0].record, slot: valid[0].slot, errors };
}

export function nextSessionSlot(current) {
  if (current === null) return 'a';
  assertSlot(current);
  return current === 'a' ? 'b' : 'a';
}
