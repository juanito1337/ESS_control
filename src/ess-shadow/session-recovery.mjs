import { validateShadowConfig } from './config.mjs';
import { normalizeTelemetry } from './telemetry.mjs';
import { nextMobilityWindow } from './time-grid.mjs';
import { encodeSessionRecord, decodeSessionSlot, selectLatestSessionSlot, nextSessionSlot } from './session-ledger.mjs';
import { createSessionObserver } from './session-observer.mjs';

const RECOVERY_KEYS = ['soc', 'minSoc', 'evStatus', 'evMode', 'evSetCurrent', 'evMaxCurrent',
  'evCurrent', 'evPower', 'evL1Power', 'evL2Power', 'evL3Power', 'evSessionEnergy', 'evSessionTime'];
const RECOVERY_BOUNDARY_KEYS = ['evStatus', 'evSessionEnergy', 'evSessionTime',
  'evCurrent', 'evPower', 'evL1Power', 'evL2Power', 'evL3Power'];
const RECOVERY_OBSERVER_KEYS = ['evStatus', 'evSessionEnergy', 'evSessionTime'];
const RECOVERY_FACT_KEYS = ['enabled', 'windowId', 'sourceSequence', 'deliveredKwh', 'operatorReference',
  'evidenceReference', 'backupReference', 'attemptId', 'confirmCompleteHistory', 'confirmBackupSaved'];
const recoveryInteger = value => Number.isSafeInteger(value) && value >= 0;
const recoveryObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
// Only bounded, owned state reaches this copier. Do not clone arbitrary input envelopes.
function copyRecovery(value) {
  if (Buffer.isBuffer(value)) return Buffer.from(value);
  if (Array.isArray(value)) return value.map(copyRecovery);
  if (recoveryObject(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, copyRecovery(v)]));
  return value;
}
const recoverySame = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const recoveryReceipt = sample => ({ value: sample.value, observedAtMs: sample.observedAtMs, revision: sample.revision });
const recoveryWindow = window => ({ windowId: window.windowId, windowStartMs: window.windowStartMs, deadlineMs: window.deadlineMs });

export function createRecoveryState() {
  return { phase: 'IDLE', reason: null, counter: 0, ticket: null };
}

function recoveryFail(state, reason) {
  // In particular, never remove an issued ticket: a late exact ledger readback
  // must still report what was committed, even after every activation guard failed.
  if (state.phase !== 'FAILED') { state.phase = 'FAILED'; state.reason = reason; }
  return state;
}

function recoveryFacts(event) {
  if (!recoveryObject(event) || Object.keys(event).some(k => k !== 'type' && !RECOVERY_FACT_KEYS.includes(k)) ||
      !RECOVERY_FACT_KEYS.every(k => Object.hasOwn(event, k))) return null;
  const facts = Object.fromEntries(RECOVERY_FACT_KEYS.map(k => [k, event[k]]));
  if (facts.enabled !== true || facts.confirmCompleteHistory !== true || facts.confirmBackupSaved !== true ||
      typeof facts.windowId !== 'string' || facts.windowId.length > 128 ||
      !recoveryInteger(facts.sourceSequence) || facts.sourceSequence < 1 ||
      typeof facts.deliveredKwh !== 'number' || !Number.isFinite(facts.deliveredKwh) || facts.deliveredKwh < 0 ||
      typeof facts.attemptId !== 'string' || !/^[0-9a-f]{32}$/.test(facts.attemptId)) return null;
  for (const k of ['operatorReference', 'evidenceReference', 'backupReference']) {
    if (typeof facts[k] !== 'string' || facts[k].length > 128 || !facts[k].trim() || /[\x00-\x1f\x7f]/.test(facts[k])) return null;
  }
  return facts;
}

function recoveryContextError(context, facts) {
  if (!recoveryObject(context) || !recoveryInteger(context.nowMs) || !recoveryInteger(context.generation) ||
      !recoveryInteger(context.inputFaultSerial)) return 'RECOVERY_CONTEXT_INVALID';
  if (context.sessionReason !== 'SESSION_RESTART_UNCERTAIN' || context.observerFault) return 'RECOVERY_REASON_UNSUPPORTED';
  if (context.ordinaryIoPending !== false || context.ordinaryProposalPending !== false) return 'RECOVERY_ORDINARY_BUSY';
  const validation = validateShadowConfig(context.config);
  if (!validation.ready || context.prefix !== validation.config.sessionFilePrefix || context.prefix.length > 4096 ||
      typeof context.configFingerprint !== 'string' || !context.configFingerprint || context.configFingerprint.length > 1024) return 'RECOVERY_CONFIG_INVALID';
  let expected;
  try { expected = nextMobilityWindow(context.nowMs); } catch { return 'RECOVERY_WINDOW_INVALID'; }
  if (!recoveryObject(context.window) || !recoverySame(recoveryWindow(context.window), expected) ||
      facts.windowId !== expected.windowId) return 'RECOVERY_WINDOW_INVALID';
  const ledger = context.ledger;
  if (!ledger?.ready || !['a', 'b'].includes(ledger.slot)) return 'RECOVERY_SOURCE_INVALID';
  let raw;
  try { raw = encodeSessionRecord(ledger.record); } catch { return 'RECOVERY_SOURCE_INVALID'; }
  if (Buffer.byteLength(raw) > 16384 || ledger.record.sequence === Number.MAX_SAFE_INTEGER ||
      ledger.record.sequence !== facts.sourceSequence || ledger.record.updatedAtMs > context.nowMs) return 'RECOVERY_SOURCE_INVALID';
  const sourceWindow = nextMobilityWindow(ledger.record.updatedAtMs);
  if (ledger.record.windowId !== sourceWindow.windowId || ledger.record.deadlineMs !== sourceWindow.deadlineMs ||
      (sourceWindow.windowId !== expected.windowId && sourceWindow.deadlineMs > expected.windowStartMs)) return 'RECOVERY_SOURCE_INVALID';
  if (facts.deliveredKwh > 26 * (context.nowMs - expected.windowStartMs) / 3600000 + 0.01 ||
      (ledger.record.windowId === expected.windowId && facts.deliveredKwh < ledger.record.deliveredKwh)) return 'RECOVERY_TOTAL_INVALID';
  return null;
}

function recoverySamplesError(samples, context) {
  if (!normalizeTelemetry(samples, context.nowMs, context.config).ok) return 'RECOVERY_TELEMETRY_INVALID';
  if (RECOVERY_KEYS.some(key => !recoveryInteger(samples[key]?.revision) || samples[key].revision === 0 ||
      context.nowMs - samples[key].observedAtMs > 30000)) return 'RECOVERY_TELEMETRY_INVALID';
  if (samples.evStatus.value !== 0 || ['evCurrent', 'evPower', 'evL1Power', 'evL2Power', 'evL3Power']
    .some(key => samples[key].value !== 0)) return 'RECOVERY_NOT_QUIESCENT';
  return null;
}

function recoveryGuard(state, context, event) {
  const error = recoveryContextError(context, state.facts);
  if (error) return error;
  if (context.nowMs < state.lastNowMs) return 'RECOVERY_TIME_ROLLBACK';
  if (context.nowMs >= state.expiresAtMs) return 'RECOVERY_EXPIRED';
  if (context.generation !== state.generation || context.inputFaultSerial !== state.inputFaultSerial ||
      context.configFingerprint !== state.configFingerprint || context.prefix !== state.prefix ||
      !recoverySame(validateShadowConfig(context.config).config, state.config) ||
      !recoverySame(recoveryWindow(context.window), state.window) || context.ledger.slot !== state.source.slot ||
      encodeSessionRecord(context.ledger.record) !== state.source.bytes) return 'RECOVERY_CONTEXT_CHANGED';
  const samples = {};
  for (const key of RECOVERY_KEYS) {
    const sample = context.samples?.[key], prior = state.samples[key];
    // The context is a latest-value view, not receipt history. Accept either
    // router order for this event, but never silently adopt an unrecorded input.
    if (!sample || !recoverySame(recoveryReceipt(sample), prior) &&
        !(event.type === 'SAMPLE' && event.key === key && recoverySame(recoveryReceipt(sample), recoveryReceipt(event)))) return 'RECOVERY_RECEIPT_INVALID';
    samples[key] = copyRecovery(prior);
  }
  if (event.type === 'SAMPLE') {
    if (!RECOVERY_KEYS.includes(event.key) || !recoveryInteger(event.revision) || event.revision <= state.serial ||
        !recoveryInteger(event.observedAtMs) || event.observedAtMs < state.samples[event.key].observedAtMs) return 'RECOVERY_RECEIPT_INVALID';
    samples[event.key] = recoveryReceipt(event);
  }
  const telemetryError = recoverySamplesError(samples, context);
  if (telemetryError) return telemetryError;
  if (RECOVERY_BOUNDARY_KEYS.some(key => samples[key].value !== state.pinned[key])) return 'RECOVERY_BOUNDARY_CHANGED';
  if (state.proof && RECOVERY_OBSERVER_KEYS.some(key => context.nowMs - state.proof.samples[key].observedAtMs > 30000)) return 'RECOVERY_PROOF_STALE';
  state.lastNowMs = context.nowMs;
  state.samples = samples;
  state.serial = Math.max(state.serial, ...RECOVERY_KEYS.map(key => samples[key].revision));
  return null;
}

function recoveryEffect(state, purpose, type, filename, bytes) {
  return { type, purpose, filename, requestId: `recovery:${state.generation}:${state.counter}:${state.facts.attemptId}:${purpose}`,
    generation: state.generation, ...(bytes ? { bytes: Buffer.from(bytes) } : {}) };
}

function recoveryProof(state) {
  const e = state.samples.evSessionEnergy, t = state.samples.evSessionTime, s = state.samples.evStatus;
  let independentPair = false;
  if (e.revision > state.usedEnergy && t.revision > state.usedTime &&
      e.observedAtMs > (state.lastPair?.evSessionEnergy.observedAtMs ?? state.startedAtMs) &&
      t.observedAtMs > (state.lastPair?.evSessionTime.observedAtMs ?? state.startedAtMs)) {
    state.usedEnergy = e.revision; state.usedTime = t.revision;
    independentPair = state.firstPair !== null;
    state.lastPair = { evSessionEnergy: copyRecovery(e), evSessionTime: copyRecovery(t) };
    if (!state.firstPair) state.firstPair = { evSessionEnergy: copyRecovery(e), evSessionTime: copyRecovery(t) };
  }
  if (!independentPair || s.revision <= state.startSerial || s.observedAtMs <= state.startedAtMs) return [];
  state.proof = { firstPair: state.firstPair, samples: Object.fromEntries(RECOVERY_OBSERVER_KEYS.map(key =>
    [key, copyRecovery(state.samples[key])])), cutoverMs: Math.max(s.observedAtMs, e.observedAtMs, t.observedAtMs),
  revisionWatermark: state.serial, telemetry: copyRecovery(state.samples) };
  state.phase = 'READ_SOURCE';
  state.probes = [recoveryEffect(state, 'SOURCE_A', 'READ_FILE', state.prefix + '-a.json'),
    recoveryEffect(state, 'SOURCE_B', 'READ_FILE', state.prefix + '-b.json'),
    recoveryEffect(state, 'AUDIT_ABSENT', 'READ_FILE', state.auditPath)];
  return copyRecovery(state.probes);
}

function recoveryReady(state) {
  const a = decodeSessionSlot(state.raw.a === null ? null : Buffer.from(state.raw.a, 'base64').toString('utf8'), 'a');
  const b = decodeSessionSlot(state.raw.b === null ? null : Buffer.from(state.raw.b, 'base64').toString('utf8'), 'b');
  const selected = selectLatestSessionSlot(a, b);
  if (selected.kind !== 'valid' || selected.slot !== state.source.slot || encodeSessionRecord(selected.record) !== state.source.bytes) {
    recoveryFail(state, 'RECOVERY_SOURCE_MISMATCH'); return;
  }
  const proof = state.proof.samples;
  const record = { schemaVersion: 2, sequence: selected.record.sequence + 1, windowId: state.window.windowId,
    deadlineMs: state.window.deadlineMs, deliveredKwh: state.facts.deliveredKwh,
    lastSessionEnergyKwh: proof.evSessionEnergy.value, lastSessionStartMs: null,
    disconnectedAtMs: proof.evStatus.observedAtMs, connected: false, updatedAtMs: state.proof.cutoverMs };
  state.candidate = { record, slot: nextSessionSlot(selected.slot), bytes: encodeSessionRecord(record) };
  const envelope = { version: 1, status: 'INTENDED', facts: state.facts, generation: state.generation,
    configFingerprint: state.configFingerprint, config: state.config, inputFaultSerial: state.inputFaultSerial,
    startedAtMs: state.startedAtMs, expiresAtMs: state.expiresAtMs, window: state.window,
    source: { record: selected.record, slot: selected.slot, raw: state.raw }, candidate: state.candidate,
    auditPath: state.auditPath, ledgerPath: state.prefix + '-' + state.candidate.slot + '.json',
    correlation: { auditRequestId: recoveryEffect(state, 'AUDIT', 'WRITE_FILE', state.auditPath).requestId,
      ledgerRequestId: recoveryEffect(state, 'LEDGER', 'WRITE_FILE', state.prefix + '-' + state.candidate.slot + '.json').requestId },
    sessionReason: 'SESSION_RESTART_UNCERTAIN', proof: state.proof };
  state.auditBytes = Buffer.from(JSON.stringify(envelope), 'utf8');
  if (state.auditBytes.length > 131072) { recoveryFail(state, 'RECOVERY_AUDIT_TOO_LARGE'); return; }
  state.phase = 'READY';
}

/** Pure transaction; WRITE_FILE results MUST be the closed-file binary readback.
 * An effect does not authorize alternate paths, retries, or ordinary ledger I/O.
 * State except phase/reason is private; keep the whole state across issued writes.
 */
export function transitionRecovery(input, event, context) {
  let state = copyRecovery(input ?? createRecoveryState());
  let effects = [], committed = null, activated = false;
  const result = () => ({ state, effects, committed, activated });
  if (!recoveryObject(event)) return result();
  if (event.type === 'PREVIEW') {
    if (state.ticket || state.phase === 'ACTIVE') return result();
    const counter = state.counter + 1;
    state = { ...createRecoveryState(), counter };
    const facts = recoveryFacts(event);
    const error = !facts ? 'RECOVERY_FACTS_INVALID' : recoveryContextError(context, facts) || recoverySamplesError(context.samples, context);
    if (error || !recoveryInteger(counter)) { recoveryFail(state, error || 'RECOVERY_SEQUENCE_OVERFLOW'); return result(); }
    const samples = Object.fromEntries(RECOVERY_KEYS.map(key => [key, recoveryReceipt(context.samples[key])]));
    const serial = Math.max(...RECOVERY_KEYS.map(key => samples[key].revision));
    Object.assign(state, { phase: 'COLLECTING', facts, samples, serial, startSerial: serial,
      startedAtMs: context.nowMs, lastNowMs: context.nowMs, expiresAtMs: context.nowMs + 60000,
      generation: context.generation, inputFaultSerial: context.inputFaultSerial,
      configFingerprint: context.configFingerprint, config: validateShadowConfig(context.config).config,
      window: recoveryWindow(context.window), prefix: context.prefix,
      source: { slot: context.ledger.slot, bytes: encodeSessionRecord(context.ledger.record) },
      pinned: Object.fromEntries(RECOVERY_BOUNDARY_KEYS.map(key => [key, samples[key].value])),
      usedEnergy: serial, usedTime: serial, firstPair: null, lastPair: null, proof: null,
      queue: [], raw: {}, probes: [], auditPath: context.prefix + '-recovery-' + facts.attemptId + '.json' });
    return result();
  }
  if (state.phase === 'IDLE' || state.phase === 'ACTIVE') return result();
  if (state.phase !== 'FAILED') {
    const error = recoveryGuard(state, context, event);
    if (error) recoveryFail(state, error);
  }
  if (event.type === 'FILE_RESULT') {
    const matches = ticket => event.purpose === ticket.purpose && event.requestId === ticket.requestId &&
      event.generation === ticket.generation && event.filename === ticket.filename;
    if (state.ticket && matches(state.ticket)) {
      const ticket = state.ticket;
      if (event.errorCode || !Buffer.isBuffer(event.payload) || !event.payload.equals(ticket.bytes)) {
        recoveryFail(state, 'RECOVERY_WRITE_UNVERIFIED'); return result();
      }
      state.ticket = null;
      if (ticket.purpose === 'LEDGER') {
        committed = { record: copyRecovery(state.candidate.record), slot: state.candidate.slot };
        if (state.phase !== 'FAILED') { state.phase = 'ACTIVE'; activated = true; }
      } else if (state.phase !== 'FAILED') {
        state.phase = 'WRITE_LEDGER';
        state.ticket = recoveryEffect(state, 'LEDGER', 'WRITE_FILE', state.prefix + '-' + state.candidate.slot + '.json', state.candidate.bytes);
        effects = [copyRecovery(state.ticket)];
      }
      return result();
    }
    if (state.phase !== 'READ_SOURCE') return result();
    const index = state.probes.findIndex(matches);
    if (index === -1) return result();
    const probe = state.probes.splice(index, 1)[0];
    if (probe.purpose === 'AUDIT_ABSENT') {
      if (event.errorCode !== 'ENOENT' || event.payload !== undefined && event.payload !== null) recoveryFail(state, 'RECOVERY_AUDIT_NOT_ABSENT');
    } else {
      const slot = probe.purpose === 'SOURCE_A' ? 'a' : 'b';
      if (event.errorCode === 'ENOENT' && (event.payload === undefined || event.payload === null)) state.raw[slot] = null;
      else if (event.errorCode || !Buffer.isBuffer(event.payload) || event.payload.length > 16384) recoveryFail(state, 'RECOVERY_SOURCE_UNREADABLE');
      else state.raw[slot] = event.payload.toString('base64');
    }
    if (state.phase !== 'FAILED' && state.probes.length === 0) recoveryReady(state);
    return result();
  }
  if (state.phase === 'FAILED') return result();
  if (event.type === 'SAMPLE') {
    if (state.proof && RECOVERY_OBSERVER_KEYS.includes(event.key)) {
      if (state.queue.length >= 128) recoveryFail(state, 'RECOVERY_EVIDENCE_OVERFLOW');
      else state.queue.push(recoveryReceiptWithKey(event));
    } else if (state.phase === 'COLLECTING' && ['evSessionEnergy', 'evSessionTime'].includes(event.key)) effects = recoveryProof(state);
  } else if (event.type === 'APPLY' && state.phase === 'READY') {
    const facts = recoveryFacts(event);
    if (!facts || !recoverySame(facts, state.facts)) recoveryFail(state, 'RECOVERY_FACTS_CHANGED');
    else {
      state.phase = 'WRITE_AUDIT'; state.ticket = recoveryEffect(state, 'AUDIT', 'WRITE_FILE', state.auditPath, state.auditBytes);
      effects = [copyRecovery(state.ticket)];
    }
  }
  return result();
}

function recoveryReceiptWithKey(event) { return { key: event.key, ...recoveryReceipt(event) }; }

/** Runtime-only seed. Durable records/audits must never call this at startup.
 * Frozen proof revisions are consumed; later captured events remain ordered for
 * evaluateSessionObserver to replay, with serial above every captured receipt.
 */
export function seedRecoveredObserver(recoveryState) {
  if (recoveryState?.phase !== 'ACTIVE') return null;
  return { ...createSessionObserver(), initialized: true, restartUncertain: false,
    continuity: true, connected: false, lastTimer: recoveryState.proof.samples.evSessionTime.value,
    samples: copyRecovery(recoveryState.proof.samples), events: copyRecovery(recoveryState.queue),
    usedEnergy: recoveryState.proof.samples.evSessionEnergy.revision,
    usedTime: recoveryState.proof.samples.evSessionTime.revision, serial: recoveryState.serial };
}
