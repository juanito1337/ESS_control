const RECORD_KEYS = ['schemaVersion', 'sequence', 'windowId', 'deadlineMs',
  'deliveredKwh', 'lastSessionEnergyKwh', 'connected', 'updatedAtMs'];
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const energy = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const timestamp = value => Number.isSafeInteger(value) && value >= 0;
const identity = value => typeof value === 'string' && value.length > 0;
const zero = value => value === 0 ? 0 : value;

function validRecord(record) {
  return object(record) && Object.keys(record).length === RECORD_KEYS.length &&
    RECORD_KEYS.every(key => Object.hasOwn(record, key)) &&
    record.schemaVersion === 1 && Number.isSafeInteger(record.sequence) && record.sequence >= 1 &&
    identity(record.windowId) && timestamp(record.deadlineMs) && timestamp(record.updatedAtMs) &&
    record.updatedAtMs < record.deadlineMs && typeof record.connected === 'boolean' &&
    energy(record.deliveredKwh) && energy(record.lastSessionEnergyKwh);
}

function validObservation(observation) {
  return object(observation) && identity(observation.windowId) &&
    timestamp(observation.windowStartMs) && timestamp(observation.deadlineMs) &&
    timestamp(observation.observedAtMs) && observation.windowStartMs <= observation.observedAtMs &&
    observation.observedAtMs < observation.deadlineMs && typeof observation.connected === 'boolean' &&
    energy(observation.sessionEnergyKwh) && energy(observation.sessionTimeSeconds) &&
    Number.isFinite(observation.observedAtMs - observation.sessionTimeSeconds * 1000);
}

function canonicalRecord(record) {
  return Object.fromEntries(RECORD_KEYS.map(key => [key,
    key === 'deliveredKwh' || key === 'lastSessionEnergyKwh' ? zero(record[key]) : record[key]]));
}

/** First boot can count the meter only when its session belongs to this window. */
export function createSessionRecord(observation) {
  if (!validObservation(observation)) return { ok: false, code: 'SESSION_OBSERVATION_INVALID' };
  const sessionStartMs = observation.observedAtMs - observation.sessionTimeSeconds * 1000;
  if (observation.connected && sessionStartMs < observation.windowStartMs && observation.sessionEnergyKwh > 0) {
    return { ok: false, code: 'SESSION_BASELINE_AMBIGUOUS' };
  }
  return {
    ok: true, code: 'SESSION_CREATED',
    record: {
      schemaVersion: 1, sequence: 1, windowId: observation.windowId, deadlineMs: observation.deadlineMs,
      deliveredKwh: observation.connected ? zero(observation.sessionEnergyKwh) : 0,
      lastSessionEnergyKwh: zero(observation.sessionEnergyKwh), connected: observation.connected,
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
  if (!rollover && previous.connected && observation.connected &&
      observation.sessionEnergyKwh < previous.lastSessionEnergyKwh) {
    return fail('SESSION_ENERGY_REGRESSION');
  }
  const deliveredKwh = rollover ? 0 : zero(previous.deliveredKwh +
    Math.max(0, observation.sessionEnergyKwh - previous.lastSessionEnergyKwh));
  if (!energy(deliveredKwh)) return fail('SESSION_ENERGY_INVALID');
  const changed = rollover || observation.connected !== previous.connected ||
    observation.sessionEnergyKwh !== previous.lastSessionEnergyKwh || deliveredKwh !== previous.deliveredKwh;
  if (!changed) return { ok: true, code: 'SESSION_UNCHANGED', record: canonicalRecord(previous), changed: false };
  if (previous.sequence === Number.MAX_SAFE_INTEGER) return fail('SESSION_SEQUENCE_OVERFLOW');
  return {
    ok: true, code: 'SESSION_ADVANCED', changed: true,
    record: {
      schemaVersion: 1, sequence: previous.sequence + 1,
      windowId: observation.windowId, deadlineMs: observation.deadlineMs, deliveredKwh,
      lastSessionEnergyKwh: zero(observation.sessionEnergyKwh), connected: observation.connected,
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
