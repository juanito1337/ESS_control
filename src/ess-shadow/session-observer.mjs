// Provisional evidence is deliberately separate from the replaceable durable
// ledger. Call record on EVERY input, including while storage is busy. This
// bounded ordered queue preserves short disconnect/reconnect edges during I/O.
const KEYS = ['evStatus', 'evSessionEnergy', 'evSessionTime'];
const MAX_EVENTS = 128;
const close = (a, b) => Math.abs(a - b) <= 1000;
const copy = state => ({ ...state, events: [...state.events], samples: { ...state.samples } });

export function createSessionObserver() {
  return { events: [], samples: {}, serial: 0, usedEnergy: 0, usedTime: 0,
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
  const fresh = sample => sample && Number.isFinite(sample.value) && sample.value >= 0 &&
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
    state.samples[event.key] = event;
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
        // The edge alone proves disconnection, not an energy delta. Persist the
        // old meter unchanged before processing subsequent queued evidence.
        return offer({ ...window, observedAtMs: event.observedAtMs, connectionObservedAtMs: event.observedAtMs,
          connected: false, sessionEnergyKwh: record.lastSessionEnergyKwh,
          sessionTimeSeconds: state.lastTimer ?? 0, accountingNeutral: true });
      }
    }
    if (event.key === 'evSessionEnergy' && record && !record.connected &&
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
