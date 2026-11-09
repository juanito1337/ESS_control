import { advanceSessionRecord, createSessionRecord } from './session-ledger.mjs';

// Provisional evidence is deliberately separate from the replaceable durable
// ledger. Call record on EVERY input, including while storage is busy. This
// bounded ordered queue preserves short disconnect/reconnect edges during I/O.
const KEYS = ['evStatus', 'evSessionEnergy', 'evSessionTime'];
const MAX_EVENTS = 128;
const close = (a, b) => Math.abs(a - b) <= 1000;
const possibleEnergy = elapsedMs => 26 * (Math.max(0, elapsedMs) + 30000) / 3600000 + 0.01 + 1e-12;
const numeric = value => Number.isFinite(value) && value >= 0;
const copy = state => ({ ...state, events: [...state.events], samples: { ...state.samples },
  lastNumeric: { ...state.lastNumeric } });

function movementBaseline(state, key) {
  // Recovery can seed the latest samples without a movement history.
  const latest = state.samples[key]?.value;
  return state.lastNumeric[key] ?? (numeric(latest) ? latest : undefined);
}

function storeSample(state, event) {
  if (event.key !== 'evStatus') {
    state.lastNumeric[event.key] = numeric(event.value) ? event.value : movementBaseline(state, event.key);
  }
  state.samples[event.key] = event;
}

export function createSessionObserver() {
  return { events: [], samples: {}, lastNumeric: {}, serial: 0, usedEnergy: 0, usedTime: 0,
    connected: null, candidate: null, proposal: null, continuity: false,
    boundary: false, reset: false, lastTimer: null, tailPendingEnergy: null,
    initialized: false, restartUncertain: false, windowAmbiguous: false, fault: null };
}

/** Pure append; revisions belong to receipt events, never ticks/readbacks. */
export function recordSessionSample(state, event) {
  state = copy(state ?? createSessionObserver());
  if (!KEYS.includes(event.key) || state.fault) return state;
  if (state.events.length >= MAX_EVENTS) { state.fault = 'SESSION_EVIDENCE_OVERFLOW'; return state; }
  state.events.push({ key: event.key, value: event.value, observedAtMs: event.observedAtMs, revision: ++state.serial });
  return state;
}

/** Returns {state,pending,reason,fault,accountingNeutral,observation?}.
 * An observation is held until the caller supplies its committed record. The
 * caller MUST persist it with exact correlation before using its new balance.
 * accountingNeutral authorizes only the existing durable balance. No inferred
 * start is moved to follow a pause. Restart cannot inherit live continuity.
 */
export function evaluateSessionObserver(input, record, window, nowMs) {
  const state = copy(input ?? createSessionObserver());
  if (!state.initialized) {
    state.initialized = true;
    state.restartUncertain = !!record && (!record.connected || record.lastSessionStartMs === null);
  }
  const result = (extra = {}) => ({ state, pending: true, reason: 'SESSION_BOUNDARY_PENDING',
    fault: state.fault, accountingNeutral: false, ...extra });
  if (state.fault) return result({ reason: state.fault });
  if (state.restartUncertain) {
    // Schema 2 cannot say whether a positive final old meter was seen but not
    // committed before a crash. New-session pairs cannot reconstruct that sum.
    // No elapsed time, new window, or provisional baseline clears this gate.
    state.events = [];
    return result({ reason: 'SESSION_RESTART_UNCERTAIN' });
  }
  if (state.windowAmbiguous) return result({ reason: 'SESSION_WINDOW_AMBIGUOUS' });
  const offer = observation => {
    state.proposal = { sequence: record?.sequence ?? 0, observation };
    state.candidate = null;
    return result({ pending: false, reason: null, observation });
  };
  if (state.proposal) {
    if ((record?.sequence ?? 0) === state.proposal.sequence) return result({ pending: false, reason: null, observation: state.proposal.observation });
    const accepted = state.proposal.observation;
    state.continuity = true; state.boundary = false; state.reset = false;
    if (state.tailPendingEnergy !== null && record.lastSessionEnergyKwh >= state.tailPendingEnergy) state.tailPendingEnergy = null;
    state.lastTimer = accepted.sessionTimeSeconds;
    state.proposal = null;
  }
  const fresh = sample => sample && numeric(sample.value) &&
    Number.isSafeInteger(sample.observedAtMs) && sample.observedAtMs <= nowMs && nowMs - sample.observedAtMs <= 30000;
  const observation = () => {
    const e = state.samples.evSessionEnergy, t = state.samples.evSessionTime, s = state.samples.evStatus;
    return { ...window, observedAtMs: Math.max(e.observedAtMs, t.observedAtMs, s.observedAtMs),
      connectionObservedAtMs: s.observedAtMs, sessionTimeObservedAtMs: t.observedAtMs,
      sessionEnergyKwh: e.value, sessionTimeSeconds: t.value, connected: state.connected };
  };
  const neutral = () => record && state.continuity && !state.boundary && !state.candidate && state.tailPendingEnergy === null &&
    state.connected === record.connected && fresh(state.samples.evStatus) &&
    fresh(state.samples.evSessionEnergy) && fresh(state.samples.evSessionTime) &&
    state.samples.evSessionEnergy.value === record.lastSessionEnergyKwh &&
    state.samples.evSessionTime.value >= state.lastTimer;
  while (state.events.length) {
    const event = state.events.shift();
    const previousSample = state.samples[event.key];
    if (previousSample && event.observedAtMs < previousSample.observedAtMs) {
      state.fault = 'SESSION_TIME_ROLLBACK'; return result({ reason: state.fault, fault: state.fault });
    }
    const previousValue = movementBaseline(state, event.key);
    storeSample(state, event);
    if (event.key === 'evSessionTime' && record?.connected && state.connected &&
        Number.isFinite(event.value) && previousValue !== undefined && event.value < previousValue) {
      // A reset seen without a disconnect breaks the accepted identity even
      // when another timer replaces it before a fresh energy sample arrives.
      state.fault = 'SESSION_TIME_ROLLBACK';
      return result({ fault: state.fault, reason: state.fault });
    }
    if (event.key === 'evSessionEnergy' && record?.connected && state.connected &&
        record.lastSessionStartMs !== null && Number.isFinite(event.value)) {
      if (event.value - record.lastSessionEnergyKwh > possibleEnergy(event.observedAtMs - record.updatedAtMs)) {
        state.fault = 'SESSION_ENERGY_JUMP'; return result({ fault: state.fault, reason: state.fault });
      }
      // Inspect every meter, even one replaced before an independent timer.
      // Regression still requires two pairs to latch, but cannot remain neutral.
      if (event.value < (previousValue ?? record.lastSessionEnergyKwh)) {
        // A replacement may precede its delayed disconnect status. Preserve
        // the uncommitted high as uncertainty, not credit, across that edge.
        if (previousValue > record.lastSessionEnergyKwh) {
          state.tailPendingEnergy = Math.max(state.tailPendingEnergy ?? 0, previousValue);
        }
        state.continuity = false; state.boundary = true; state.candidate = null;
      }
    }
    if (event.key === 'evStatus') {
      if (!Number.isInteger(event.value) || event.value < 0 || event.value > 24 || (event.value >= 8 && event.value <= 19)) {
        state.continuity = false; state.boundary = true; state.candidate = null; continue;
      }
      const connected = event.value !== 0;
      const prior = state.connected ?? record?.connected;
      if (prior !== undefined && connected !== prior) {
        state.boundary = true; state.continuity = false; state.candidate = null;
        if (!connected) state.reset = false;
      }
      state.connected = connected;
      if (!connected && record?.connected) {
        const meter = movementBaseline(state, 'evSessionEnergy');
        if (meter > record.lastSessionEnergyKwh) {
          state.tailPendingEnergy = Math.max(state.tailPendingEnergy ?? 0, meter);
        }
        // The edge alone proves disconnection, not an energy delta. Persist the
        // old meter unchanged before processing subsequent queued evidence.
        return offer({ ...window, observedAtMs: event.observedAtMs, connectionObservedAtMs: event.observedAtMs,
          connected: false, sessionEnergyKwh: record.lastSessionEnergyKwh,
          sessionTimeSeconds: state.lastTimer ?? 0, accountingNeutral: true });
      }
    }
    if (event.key === 'evSessionEnergy' && record && !record.connected && fresh(event) &&
        (event.value === 0 || event.value < record.lastSessionEnergyKwh)) state.reset = true;
    // A reset witness does not attribute a later higher meter. Latch every
    // possible old tail before another energy message can replace it, even
    // when no fresh timer arrives alongside that meter.
    if (event.key === 'evSessionEnergy' && record && !record.connected &&
        event.value > record.lastSessionEnergyKwh) {
      state.tailPendingEnergy = Math.max(state.tailPendingEnergy ?? 0, event.value);
    }
    const e = state.samples.evSessionEnergy, t = state.samples.evSessionTime, s = state.samples.evStatus;
    if (![e, t, s].every(fresh) || state.connected === null) continue;
    if (e.revision <= state.usedEnergy || t.revision <= state.usedTime) continue;
    state.usedEnergy = e.revision; state.usedTime = t.revision;
    const obs = observation();
    if (obs.observedAtMs < window.windowStartMs || obs.observedAtMs >= window.deadlineMs) continue;
    const anchor = t.observedAtMs - t.value * 1000;
    const same = record?.lastSessionStartMs !== null && record && close(anchor, record.lastSessionStartMs);
    if (neutral()) {
      state.lastTimer = t.value;
      if (record.windowId !== window.windowId) return offer({ ...obs, accountingNeutral: true });
      continue;
    }
    // Explicit zero may establish a new ledger without claiming wall-clock identity.
    if (!record && e.value === 0) return offer(obs);
    let kind = 'initial';
    let eligible = true;
    if (record) {
      if (!record.connected && same && e.value > record.lastSessionEnergyKwh) {
        // Status can already describe the new connection while the final old
        // meter/time pair is still in flight. Credit it as old only after two
        // independent old-anchor pairs; never erase an unresolved positive tail.
        state.tailPendingEnergy = Math.max(state.tailPendingEnergy ?? 0, e.value);
        kind = 'tail'; eligible = e.value >= state.tailPendingEnergy;
      } else if (!record.connected && state.connected) {
        kind = 'reconnect';
        eligible = state.tailPendingEnergy === null && state.reset && anchor > record.disconnectedAtMs + 1000 &&
          (record.lastSessionStartMs === null || anchor > record.lastSessionStartMs + 1000);
      } else if (record.connected && state.connected) {
        kind = e.value < record.lastSessionEnergyKwh ? 'regression' : 'continuous';
        eligible = same || (record.lastSessionStartMs === null && e.value > 0 && !state.boundary);
      } else {
        kind = 'tail'; eligible = same && e.value >= record.lastSessionEnergyKwh &&
          (state.tailPendingEnergy === null || e.value >= state.tailPendingEnergy);
      }
    }
    if (!eligible) { state.candidate = null; state.boundary = true; continue; }
    // Ordinary continuous increments need no new identity once live continuity
    // was proved. Boundary/restart/regression/tail evidence always needs two pairs.
    const prior = state.candidate;
    const confirmed = prior && prior.kind === kind && close(prior.anchor, anchor) && e.value >= prior.energy;
    if (!confirmed && !(kind === 'continuous' && same && state.continuity && !state.boundary && e.value >= record.lastSessionEnergyKwh)) {
      state.candidate = { kind, anchor, energy: e.value }; continue;
    }
    if (kind === 'regression') { state.fault = 'SESSION_ENERGY_REGRESSION'; return result({ fault: state.fault, reason: state.fault }); }
    const newIdentity = kind === 'reconnect' ||
      (record?.lastSessionStartMs === null && record?.lastSessionEnergyKwh === 0 && e.value > 0);
    if (record && record.windowId !== window.windowId &&
        ((!newIdentity && e.value > record.lastSessionEnergyKwh) ||
         (newIdentity && anchor < window.windowStartMs && e.value > 0))) {
      state.windowAmbiguous = true;
      return result({ reason: 'SESSION_WINDOW_AMBIGUOUS' });
    }
    state.candidate = null; state.continuity = true; state.boundary = false; state.lastTimer = t.value;
    if (record && e.value === record.lastSessionEnergyKwh && state.connected === record.connected && record.windowId === window.windowId) continue;
    return offer(kind === 'tail' ? { ...obs, connected: false } : obs);
  }
  if (neutral() && record.windowId === window.windowId) return result({ pending: false, reason: null, accountingNeutral: true });
  return result();
}

/** Refresh ONLY an offer for which no real I/O has started. Never call this
 * against an issued request. The original durable sequence stays unchanged;
 * ordinary pairs are consumed, but the first incompatible event stays queued
 * for normal boundary/fault processing after the confirmed offer is flushed.
 */
export function refreshUnissuedSessionOffer(input, record, window, nowMs) {
  const evaluated = evaluateSessionObserver(input, record, window, nowMs);
  const state = evaluated.state;
  let obs = evaluated.observation;
  let confirmed = copy(state);
  const result = flushRequired => ({ ...evaluated, state: confirmed, observation: obs, flushRequired });
  if (!obs || evaluated.fault) return result(false);
  const candidate = record ? advanceSessionRecord(record, obs) : createSessionRecord(obs);
  if (!candidate.ok) {
    confirmed.proposal = null; confirmed.continuity = false; confirmed.boundary = true;
    if (!['SESSION_BASELINE_AMBIGUOUS', 'SESSION_BOUNDARY_PENDING', 'SESSION_WINDOW_AMBIGUOUS'].includes(candidate.code)) confirmed.fault = candidate.code;
    return { ...result(false), observation: undefined, pending: true, reason: candidate.code, fault: confirmed.fault };
  }
  const ordinary = record?.connected && record.lastSessionStartMs !== null && obs.connected &&
    record.windowId === window.windowId && obs.windowId === record.windowId &&
    obs.deadlineMs === record.deadlineMs && obs.sessionEnergyKwh > record.lastSessionEnergyKwh &&
    !obs.accountingNeutral && !state.boundary && !state.restartUncertain && !state.windowAmbiguous &&
    state.tailPendingEnergy === null && close(obs.sessionTimeObservedAtMs - obs.sessionTimeSeconds * 1000, record.lastSessionStartMs);
  if (!ordinary) return result(true);
  while (state.events.length) {
    const event = state.events[0];
    const previous = state.samples[event.key];
    if (!Number.isFinite(event.value) || event.value < 0 || !Number.isSafeInteger(event.observedAtMs) ||
        event.observedAtMs > nowMs || nowMs - event.observedAtMs > 30000 ||
        event.observedAtMs < window.windowStartMs || event.observedAtMs >= window.deadlineMs ||
        (previous && event.observedAtMs < previous.observedAtMs)) return result(true);
    if (event.key === 'evStatus' && (!Number.isInteger(event.value) || event.value === 0 ||
        event.value > 24 || (event.value >= 8 && event.value <= 19))) return result(true);
    if (event.key === 'evSessionEnergy' &&
        (event.value < Math.max(obs.sessionEnergyKwh, movementBaseline(state, event.key) ?? 0) ||
         event.value - record.lastSessionEnergyKwh > possibleEnergy(event.observedAtMs - record.updatedAtMs))) return result(true);
    if (event.key === 'evSessionTime' &&
        (event.value < (movementBaseline(state, event.key) ?? 0) || !close(event.observedAtMs - event.value * 1000, record.lastSessionStartMs))) return result(true);
    state.events.shift(); storeSample(state, event);
    const e = state.samples.evSessionEnergy, t = state.samples.evSessionTime, s = state.samples.evStatus;
    if (e.revision <= state.usedEnergy || t.revision <= state.usedTime) continue;
    if ([e, t, s].some(sample => nowMs - sample.observedAtMs > 30000)) return result(true);
    state.usedEnergy = e.revision; state.usedTime = t.revision;
    obs = { ...obs, observedAtMs: Math.max(e.observedAtMs, t.observedAtMs, s.observedAtMs),
      connectionObservedAtMs: s.observedAtMs, sessionTimeObservedAtMs: t.observedAtMs,
      sessionEnergyKwh: e.value, sessionTimeSeconds: t.value };
    state.proposal = { ...state.proposal, observation: obs };
    state.lastTimer = t.value;
    // Keep an unmatched trailing E/T event in the queue. In particular a
    // higher meter immediately before disconnect may be an unresolved tail.
    confirmed = copy(state);
  }
  return result(false);
}
