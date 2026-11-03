import {
  validateConfig, createPendingRecord, createCompletedRecord, decodeJournalSlot, selectLatestJournal, nextJournalSlot,
} from './config-journal.mjs';

const ARM_DURATION_MS = 12 * 60 * 60_000;
const RESTORE_RETRY_MS = 5_000;
const MAX_RESTORE_WRITES = 4; // One initial write and at most three retries.
const EVENTS = new Set(['BOOT', 'ARM', 'TICK', 'JOURNAL_SAVED', 'MIN_SOC_OBSERVED', 'DISARM', 'IO_ERROR']);
const CONFIG_KEYS = {
  TIBBER_TOKEN: 'tibberToken', TIBBER_HOME_ID: 'tibberHomeId', ALLOW_LIVE_WRITES: 'allowLiveWrites',
  MAX_PRICE_EUR_PER_KWH: 'maxPriceEurPerKwh', TEST_TARGET_SOC: 'testTargetSoc',
  MAX_SOC_INCREASE: 'maxSocIncrease', LIVE_TEST_MINUTES: 'liveTestMinutes',
  CHEAP_WINDOW_MINUTES: 'cheapWindowMinutes', LOOKAHEAD_HOURS: 'lookaheadHours',
  MAX_SOC_AGE_SECONDS: 'maxSocAgeSeconds', MAX_PRICE_AGE_SECONDS: 'maxPriceAgeSeconds',
  STATE_FILE_PREFIX: 'stateFilePrefix',
};
const finite = value => typeof value === 'number' && Number.isFinite(value);
const timestamp = value => Number.isSafeInteger(value) && value >= 0;
const socValue = value => finite(value) && value >= 0 && value <= 100;
const integerSoc = value => socValue(value) && Number.isInteger(value);
const sameRecord = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const ageMs = (nowMs, observedAtMs) => finite(nowMs) && finite(observedAtMs) ? nowMs - observedAtMs : null;
const fresh = (age, seconds) => age !== null && age >= 0 && age <= seconds * 1_000;

function configuration(envelope) {
  // Reuse the config validator even if a caller mutated the normalized values.
  const raw = Object.fromEntries(Object.entries(CONFIG_KEYS)
    .map(([key, field]) => [key, envelope?.config?.[field]]));
  const validation = validateConfig(raw);
  return {
    config: validation.config,
    authorized: envelope?.liveReady === true && Array.isArray(envelope?.errors) &&
      envelope.errors.length === 0 && validation.liveReady,
  };
}

function journalView(journal) {
  const ready = journal?.ready === true;
  if (journal?.latestRecord === null && journal?.latestSlot === null) {
    return { valid: true, ready, record: null, slot: null };
  }
  if (!['a', 'b'].includes(journal?.latestSlot)) return { valid: false, ready };
  try {
    const decoded = decodeJournalSlot(JSON.stringify(journal.latestRecord), journal.latestSlot);
    if (decoded.kind === 'valid') return { valid: true, ready, record: decoded.record, slot: decoded.slot };
  } catch {
    // Malformed/cyclic context is an input failure, never a diagnostic payload.
  }
  return { valid: false, ready };
}

/** All timestamps come from events. The state contains no IO handles or secrets. */
export function createInitialState() {
  return {
    mode: 'DISARMED', reason: 'NOT_ARMED', lastNowMs: null, armExpiresAtMs: null,
    session: null, startSoc: null, latestRecord: null, latestSlot: null, pendingPersistence: null,
    abortReason: null, testWriteIssued: false, testWriteAtMs: null, targetObservedAtMs: null,
    restoreFollowsTarget: false,
    restoreAttempts: 0, lastRestoreWriteAtMs: null, restoreWriteAtMs: null,
    restoreWritePending: false, recoveryNotBeforeMs: null, recoveryEpochStartedAtMs: null,
  };
}

/**
 * context.config is the complete validateConfig result, not just its config field.
 * JOURNAL_SAVED: {type, nowMs, record, slot}; exact, validated readback is required.
 * IO_ERROR: {type, nowMs, source}; journal failures also require exact {record, slot}.
 * MIN_SOC_OBSERVED: {type, nowMs, value, observedAtMs}; overrides the context sample.
 * Journal ready=false represents unavailable/invalid storage; null record+slot is empty.
 * PERSIST_RECORD is {type, record, slot}; WRITE_MIN_SOC is {type, value, reason} only.
 */
export function transition(state, event, context) {
  // Newly introduced confirmation fields also default safely for existing callers.
  const next = { ...createInitialState(), ...state };
  const actions = [];
  const nowMs = event?.nowMs;
  const validTime = timestamp(nowMs);
  const backwards = validTime && state.lastNowMs !== null && nowMs < state.lastNowMs;
  if (validTime) next.lastNowMs = nowMs;
  if (backwards && next.session && state.mode !== 'FAULT') {
    // Old wall timestamps cannot order new readbacks or delay recovery until the
    // old clock catches up. Revoke charging and start a conservative recovery epoch.
    next.recoveryEpochStartedAtMs = nowMs;
    next.recoveryNotBeforeMs = nowMs + RESTORE_RETRY_MS;
    next.testWriteAtMs = null;
    next.targetObservedAtMs = null;
    next.restoreFollowsTarget = false;
    next.restoreWriteAtMs = null;
    next.lastRestoreWriteAtMs = null;
    next.abortReason = 'CLOCK_INVALID';
    if (next.testWriteIssued) next.mode = 'RESTORING';
  }
  const clockFault = !validTime || backwards;
  const knownEvent = EVENTS.has(event?.type);
  const { config, authorized } = configuration(context?.config);
  const journal = journalView(context?.journal);
  const soc = context?.telemetry?.soc;
  const minSoc = event?.type === 'MIN_SOC_OBSERVED'
    ? { value: event.value, observedAtMs: event.observedAtMs } : context?.telemetry?.minSoc;
  const price = context?.price;
  const socAge = ageMs(nowMs, soc?.observedAtMs);
  const minSocAge = ageMs(nowMs, minSoc?.observedAtMs);
  const priceAge = ageMs(nowMs, price?.fetchedAtMs);
  const socFresh = validTime && socValue(soc?.value) && fresh(socAge, config.maxSocAgeSeconds);
  const minTimeFresh = validTime && fresh(minSocAge, config.maxSocAgeSeconds) &&
    (next.recoveryEpochStartedAtMs === null || minSoc?.observedAtMs >= next.recoveryEpochStartedAtMs);
  const minFresh = minTimeFresh && integerSoc(minSoc?.value);
  const priceValid = validTime && price?.ok === true && price.horizonComplete === true &&
    Array.isArray(price.errors) && price.errors.length === 0 && finite(price.currentPrice) &&
    fresh(priceAge, config.maxPriceAgeSeconds) &&
    finite(price.currentInterval?.startMs) && finite(price.currentInterval?.endMs) &&
    price.currentInterval.startMs <= nowMs && nowMs < price.currentInterval.endMs;
  const cheap = priceValid && price.cheapNow === true && price.currentPrice <= config.maxPriceEurPerKwh;

  const finish = () => ({
    state: next, actions,
    status: {
      mode: next.mode, reason: next.reason, nowMs: validTime ? nowMs : null,
      soc: socValue(soc?.value) ? soc.value : null,
      minSoc: socValue(minSoc?.value) ? minSoc.value : null,
      socAgeMs: socAge, minSocAgeMs: minSocAge, priceAgeMs: priceAge,
      currentPrice: finite(price?.currentPrice) ? price.currentPrice : null,
      cheapNow: cheap, armExpiresAtMs: next.armExpiresAtMs,
      baselineMinSoc: next.session?.baselineMinSoc ?? null,
      targetSoc: next.session?.targetSoc ?? null, deadlineMs: next.session?.deadlineMs ?? null,
      restoreAttempts: next.restoreAttempts,
      // Copy only known numeric price fields into public diagnostics.
      nextCheapInterval: finite(price?.nextCheapInterval?.startMs) && finite(price?.nextCheapInterval?.endMs)
        ? { startMs: price.nextCheapInterval.startMs, endMs: price.nextCheapInterval.endMs } : null,
    },
  });
  const fault = reason => {
    next.mode = 'FAULT';
    next.reason = reason;
    next.pendingPersistence = null;
    next.restoreWritePending = false;
  };
  const disarm = reason => {
    next.mode = 'DISARMED';
    next.reason = reason;
    next.armExpiresAtMs = null;
  };
  const write = (value, reason) => {
    if (!integerSoc(value)) {
      fault('WRITE_VALUE_INVALID');
      return;
    }
    actions.push({ type: 'WRITE_MIN_SOC', value, reason });
  };
  const requestPersistence = (record, kind) => {
    const slot = nextJournalSlot(next.latestSlot);
    next.pendingPersistence = { record, slot, kind };
    actions.push({ type: 'PERSIST_RECORD', record: { ...record }, slot });
  };
  const syncJournalHistory = () => {
    if (!journal.record) return true;
    if (!next.latestRecord) {
      next.latestRecord = journal.record;
      next.latestSlot = journal.slot;
      return true;
    }
    const selected = selectLatestJournal(
      { kind: 'valid', record: next.latestRecord, slot: next.latestSlot, errors: [] },
      { kind: 'valid', record: journal.record, slot: journal.slot, errors: [] },
    );
    if (selected.kind !== 'valid') {
      fault('JOURNAL_HISTORY_CONFLICT');
      return false;
    }
    next.latestRecord = selected.record;
    next.latestSlot = selected.slot;
    return true;
  };
  const preflight = allowSession => {
    if (clockFault) return 'CLOCK_INVALID';
    if (!authorized) return 'LIVE_NOT_AUTHORIZED';
    if (!socFresh) return 'SOC_UNAVAILABLE';
    if (!minFresh) return 'MIN_SOC_UNAVAILABLE';
    if (!priceValid) return 'PRICE_UNAVAILABLE';
    if (!journal.valid || !journal.ready) return 'JOURNAL_UNAVAILABLE';
    if (journal.record?.status === 'restore_pending' &&
        (!allowSession || journal.record.sessionId !== next.session?.sessionId)) return 'RECOVERY_REQUIRED';
    return null;
  };
  const conflict = () => minTimeFresh && finite(minSoc?.value) &&
    minSoc.value !== next.session.baselineMinSoc && minSoc.value !== next.session.targetSoc;
  const observeTarget = () => {
    if (next.testWriteIssued && minFresh &&
        minSoc.value === next.session.targetSoc &&
        (event?.type === 'MIN_SOC_OBSERVED' || next.targetObservedAtMs === null ||
          minSoc.observedAtMs > next.targetObservedAtMs) &&
        (next.testWriteAtMs === null || minSoc.observedAtMs > next.testWriteAtMs)) {
      // Event processing establishes order even when receipt timestamps tie.
      // Every target event revokes an earlier restore; context samples only do
      // so when newly observed, rather than on every safety tick/readback.
      next.targetObservedAtMs = Math.max(next.targetObservedAtMs ?? 0, minSoc.observedAtMs);
      next.restoreFollowsTarget = false;
    }
  };
  const baselineObserved = () => minFresh && minSoc.value === next.session.baselineMinSoc &&
    (next.recoveryEpochStartedAtMs === null || minSoc.observedAtMs > next.recoveryEpochStartedAtMs) &&
    // A receipt timestamp cannot prove cancellation of an issued target. After
    // restart its outcome is unknown too, so require the full recovery sequence.
    (!next.testWriteIssued || (next.targetObservedAtMs !== null && next.restoreWriteAtMs !== null &&
      next.restoreFollowsTarget === true)) &&
    (next.restoreWriteAtMs === null || minSoc.observedAtMs > next.restoreWriteAtMs);
  const sessionLimitsFit = () =>
    next.session.targetSoc <= Math.floor(Math.min(config.testTargetSoc, next.startSoc + config.maxSocIncrease)) &&
    next.session.deadlineMs - next.session.startedAtMs <= Math.floor(config.liveTestMinutes * 60_000);
  const complete = reason => {
    next.mode = 'RESTORING';
    next.reason = reason;
    if (next.pendingPersistence) return;
    if (!journal.valid || !journal.ready) {
      next.reason = 'JOURNAL_UNAVAILABLE';
      return;
    }
    if (!Number.isSafeInteger(next.session.sequence + 1)) {
      fault('JOURNAL_SEQUENCE_EXHAUSTED');
      return;
    }
    requestPersistence(createCompletedRecord(next.session, next.session.sequence + 1), 'complete');
  };
  const issueRestore = () => {
    next.restoreWritePending = false;
    next.lastRestoreWriteAtMs = next.lastNowMs;
    next.restoreWriteAtMs = nowMs;
    next.restoreFollowsTarget = next.targetObservedAtMs !== null;
    write(next.session.baselineMinSoc, 'restore_baseline');
  };
  const restore = reason => {
    next.mode = 'RESTORING';
    next.reason = reason;
    observeTarget();
    if (conflict()) {
      fault('EXTERNAL_MIN_SOC_CONFLICT');
      return;
    }
    if (!journal.valid || !journal.ready) {
      fault('MANUAL_RECOVERY_JOURNAL_UNAVAILABLE');
      return;
    }
    if (baselineObserved()) {
      complete('BASELINE_CONFIRMED');
      return;
    }
    if (!minFresh) {
      next.reason = 'MIN_SOC_UNAVAILABLE';
      return;
    }
    if (next.pendingPersistence) return;
    if (!next.testWriteIssued) {
      if (minSoc.value !== next.session.baselineMinSoc) fault('EXTERNAL_MIN_SOC_CONFLICT');
      return;
    }
    if (minSoc.value !== next.session.targetSoc) return; // Await a new baseline readback.
    if (clockFault) {
      next.reason = 'CLOCK_INVALID';
      return;
    }
    if (!next.restoreWritePending && next.restoreAttempts >= MAX_RESTORE_WRITES &&
        next.lastRestoreWriteAtMs === null) {
      fault('RESTORE_RETRIES_EXHAUSTED');
      return;
    }
    if (next.recoveryNotBeforeMs !== null && nowMs < next.recoveryNotBeforeMs) {
      next.reason = 'RECOVERY_RETRY_WAIT';
      return;
    }
    if (next.lastRestoreWriteAtMs !== null &&
        next.lastNowMs - next.lastRestoreWriteAtMs < RESTORE_RETRY_MS) return;
    if (next.restoreWritePending) {
      issueRestore();
      return;
    }
    if (next.restoreAttempts >= MAX_RESTORE_WRITES) {
      fault('RESTORE_RETRIES_EXHAUSTED');
      return;
    }
    if (!Number.isSafeInteger(next.session.sequence + 1)) {
      fault('JOURNAL_SEQUENCE_EXHAUSTED');
      return;
    }
    // Every baseline-write authorization survives restart, including the initial attempt.
    const record = createPendingRecord({ ...next.session,
      sequence: next.session.sequence + 1, restoreAttempts: next.restoreAttempts + 1,
    });
    requestPersistence(record, 'restore');
  };

  // A conflict or exhausted recovery remains latched for this controller instance.
  if (state.mode === 'FAULT') return finish();

  if (event?.type === 'BOOT' && !next.session) {
    if (!validTime || !journal.valid || (!journal.ready && journal.record?.status !== 'restore_pending')) {
      fault(!validTime ? 'CLOCK_INVALID' : 'JOURNAL_UNAVAILABLE');
      return finish();
    }
    next.latestRecord = journal.record;
    next.latestSlot = journal.slot;
    if (journal.record?.status === 'restore_pending') {
      next.session = journal.record;
      if (journal.record.targetSoc <= journal.record.baselineMinSoc ||
          journal.record.deadlineMs - journal.record.startedAtMs > 15 * 60_000 ||
          journal.record.restoreAttempts > MAX_RESTORE_WRITES) {
        fault('SESSION_INVALID');
        return finish();
      }
      next.restoreAttempts = journal.record.restoreAttempts;
      next.testWriteIssued = true; // After restart, a saved pending record may already have written.
      next.recoveryNotBeforeMs = nowMs + RESTORE_RETRY_MS;
      if (!timestamp(next.recoveryNotBeforeMs)) {
        fault('CLOCK_INVALID');
        return finish();
      }
      restore('BOOT_RECOVERY');
    } else {
      disarm('NOT_ARMED');
    }
    return finish();
  }

  if (next.session) {
    observeTarget();
    if (conflict()) {
      fault('EXTERNAL_MIN_SOC_CONFLICT');
      return finish();
    }
    if (event?.type === 'IO_ERROR') {
      if (event.source === 'journal') {
        const pending = next.pendingPersistence;
        // Only the adapter's correlated operation may invalidate persistence.
        if (pending && event.slot === pending.slot && sameRecord(event.record, pending.record)) fault('IO_ERROR');
      } else if (!next.testWriteIssued && next.pendingPersistence) {
        next.abortReason = 'IO_ERROR';
        next.reason = 'IO_ERROR';
      } else restore('IO_ERROR');
      return finish();
    }
    if (event?.type === 'JOURNAL_SAVED' && next.pendingPersistence) {
      const pending = next.pendingPersistence;
      const saved = journalView({ ready: true, latestRecord: event.record, latestSlot: event.slot });
      if (!saved.valid || saved.slot !== pending.slot || !sameRecord(saved.record, pending.record)) {
        fault('JOURNAL_MISMATCH');
        return finish();
      }
      next.latestRecord = saved.record;
      next.latestSlot = saved.slot;
      next.pendingPersistence = null;
      if (pending.kind === 'complete') {
        // The completion file is already durable. Reopen recovery at a higher sequence
        // if its baseline observation became stale or changed while persistence ran.
        if (clockFault || !baselineObserved()) {
          next.mode = 'RESTORING';
          next.reason = 'COMPLETION_BASELINE_UNCONFIRMED';
          if (!journal.valid || !journal.ready) {
            fault('MANUAL_RECOVERY_JOURNAL_UNAVAILABLE');
            return finish();
          }
          if (!Number.isSafeInteger(saved.record.sequence + 1)) {
            fault('JOURNAL_SEQUENCE_EXHAUSTED');
            return finish();
          }
          next.session = createPendingRecord({ ...next.session, sequence: saved.record.sequence + 1 });
          next.restoreWriteAtMs = null;
          next.restoreFollowsTarget = false;
          next.recoveryNotBeforeMs = next.lastNowMs + RESTORE_RETRY_MS;
          if (!timestamp(next.recoveryNotBeforeMs)) {
            fault('CLOCK_INVALID');
            return finish();
          }
          requestPersistence(next.session, 'reopen');
          return finish();
        }
        next.session = null;
        next.startSoc = null;
        next.testWriteIssued = false;
        next.testWriteAtMs = null;
        next.targetObservedAtMs = null;
        next.restoreFollowsTarget = false;
        next.restoreWriteAtMs = null;
        next.restoreWritePending = false;
        next.recoveryNotBeforeMs = null;
        next.recoveryEpochStartedAtMs = null;
        next.abortReason = null;
        disarm('SESSION_COMPLETED');
        return finish();
      }
      next.session = saved.record;
      next.restoreAttempts = saved.record.restoreAttempts;
      if (pending.kind === 'restore') {
        next.restoreWritePending = true;
        restore('RESTORE_RETRY');
        return finish();
      }
      if (pending.kind === 'reopen') {
        restore('COMPLETION_BASELINE_UNCONFIRMED');
        return finish();
      }
      const block = next.abortReason || preflight(true) ||
        (nowMs >= next.session.deadlineMs ? 'TEST_TIMEOUT' : null) ||
        (!cheap ? 'PRICE_NOT_CHEAP' : null) ||
        (!sessionLimitsFit() ? 'SESSION_LIMITS_CHANGED' : null) ||
        (soc.value >= next.session.targetSoc ? 'TARGET_ALREADY_MET' : null);
      if (block) {
        restore(block);
      } else if (minSoc.value !== next.session.baselineMinSoc) {
        fault('EXTERNAL_MIN_SOC_CONFLICT');
      } else {
        next.mode = 'CHARGING_TEST';
        next.reason = 'TEST_RUNNING';
        next.testWriteIssued = true;
        next.testWriteAtMs = nowMs;
        next.targetObservedAtMs = null;
        next.restoreFollowsTarget = false;
        write(next.session.targetSoc, 'test_target');
      }
      return finish();
    }
    if (next.mode === 'PREPARING') {
      if (event?.type === 'DISARM' || clockFault || !knownEvent || preflight(true) || !cheap ||
          nowMs >= next.session.deadlineMs) {
        next.abortReason = event?.type === 'DISARM' ? 'MANUAL_DISARM' : 'PREPARATION_ABORTED';
        next.reason = next.abortReason;
      }
      return finish();
    }
    if (next.mode === 'RESTORING') {
      restore(next.reason);
      return finish();
    }
    if (baselineObserved()) {
      complete('BASELINE_CONFIRMED');
      return finish();
    }
    if (minFresh && minSoc.value === next.session.baselineMinSoc && next.testWriteIssued &&
        (next.testWriteAtMs === null || minSoc.observedAtMs > next.testWriteAtMs)) {
      restore(next.targetObservedAtMs === null ? 'TARGET_APPLICATION_UNCONFIRMED' : 'RESTORE_UNCONFIRMED');
      return finish();
    }
    const stop = event?.type === 'DISARM' ? 'MANUAL_DISARM' :
      clockFault ? 'CLOCK_INVALID' : !knownEvent || event?.type === 'BOOT' ? 'EVENT_INVALID' :
      nowMs >= next.session.deadlineMs ? 'TEST_TIMEOUT' :
      preflight(true) || (!cheap ? 'PRICE_NOT_CHEAP' : null) ||
      (!sessionLimitsFit() ? 'SESSION_LIMITS_CHANGED' : null) ||
      (soc.value >= next.session.targetSoc ? 'TARGET_REACHED' : null);
    if (stop) restore(stop);
    return finish();
  }

  if (event?.type === 'DISARM') {
    disarm('MANUAL_DISARM');
    return finish();
  }
  if (next.mode === 'ARMED') {
    if (clockFault || nowMs >= next.armExpiresAtMs) {
      disarm(clockFault ? 'CLOCK_INVALID' : 'ARM_EXPIRED');
      return finish();
    }
    const block = preflight(false);
    if (block || event?.type === 'IO_ERROR' || !knownEvent) {
      disarm(block || 'IO_ERROR');
      return finish();
    }
    if (event?.type === 'TICK' && cheap) {
      const targetSoc = Math.floor(Math.min(config.testTargetSoc, soc.value + config.maxSocIncrease));
      if (!integerSoc(targetSoc) || targetSoc <= soc.value || targetSoc <= minSoc.value) {
        disarm('TARGET_ALREADY_MET');
        return finish();
      }
      if (!syncJournalHistory()) return finish();
      const sequence = (next.latestRecord?.sequence ?? 0) + 1;
      const deadlineMs = nowMs + Math.floor(config.liveTestMinutes * 60_000);
      if (!timestamp(deadlineMs) || !Number.isSafeInteger(sequence)) {
        disarm('CLOCK_INVALID');
        return finish();
      }
      next.session = createPendingRecord({
        sequence, sessionId: `cerbo-${nowMs}-${sequence}`, baselineMinSoc: minSoc.value,
        targetSoc, startedAtMs: nowMs, deadlineMs,
      });
      next.startSoc = soc.value;
      next.mode = 'PREPARING';
      next.reason = 'PENDING_JOURNAL_CONFIRMATION';
      next.abortReason = null;
      next.restoreAttempts = 0;
      next.lastRestoreWriteAtMs = null;
      next.restoreWriteAtMs = null;
      next.targetObservedAtMs = null;
      next.restoreFollowsTarget = false;
      next.recoveryNotBeforeMs = null;
      next.recoveryEpochStartedAtMs = null;
      requestPersistence(next.session, 'start');
    } else {
      next.reason = 'WAITING_FOR_CHEAP_PRICE';
    }
    return finish();
  }
  if (event?.type === 'ARM') {
    const block = preflight(false);
    if (block) {
      disarm(block);
    } else if (!timestamp(nowMs + ARM_DURATION_MS)) {
      disarm('CLOCK_INVALID');
    } else {
      if (!syncJournalHistory()) return finish();
      next.mode = 'ARMED';
      next.reason = 'WAITING_FOR_CHEAP_PRICE';
      next.armExpiresAtMs = nowMs + ARM_DURATION_MS;
    }
  }
  return finish();
}
