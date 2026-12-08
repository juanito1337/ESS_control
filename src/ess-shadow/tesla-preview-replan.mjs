export const TESLA_PREVIEW_REQUEST_TOPIC = 'ess_control/cerbo/preview/tesla/replan';
export const TESLA_PREVIEW_RESPONSE_TOPIC = 'ess_control/cerbo/preview/tesla/soc/response';

const REQUEST_MAX_AGE_MS = 30_000;
const REQUEST_CLOCK_SKEW_MS = 5_000;
const RESPONSE_TIMEOUT_MS = 130_000;
const MAX_SEEN_REQUESTS = 64;
const RESPONSE_REASONS = ['FLEET_UNAVAILABLE', 'FLEET_RATE_LIMITED', 'WAKE_UNAVAILABLE', 'REFRESH_FAILED',
  'FRESH_SOC_TIMEOUT', 'VEHICLE_DISCONNECTED', 'MQTT_UNAVAILABLE'];
const timestamp = value => Number.isSafeInteger(value) && value >= 0 && Number.isFinite(new Date(value).getTime());
const requestId = value => typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);

function parseTime(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return null;
  const ms = Date.parse(value);
  return timestamp(ms) && new Date(ms).toISOString() === value ? ms : null;
}

function readPayload(message) {
  if (!message || message.retain === true) return null;
  let raw = message.payload;
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(raw)) {
    if (raw.length > 512) return null;
    raw = raw.toString('utf8');
  }
  if (typeof raw !== 'string' || raw.length > 512) return null;
  let value;
  try { value = JSON.parse(raw); } catch { return null; }
  return value && typeof value === 'object' && !Array.isArray(value) &&
    value.schema_version === 1 && requestId(value.request_id) ? value : null;
}

function plugFailure(sample, nowMs, maxAgeSeconds) {
  if (!timestamp(sample?.observedAtMs) || sample.observedAtMs > nowMs ||
      !Number.isFinite(maxAgeSeconds) || maxAgeSeconds <= 0 ||
      nowMs - sample.observedAtMs >= maxAgeSeconds * 1000) return 'VEHICLE_UNAVAILABLE';
  const status = sample.value;
  if (!Number.isInteger(status) || !((status >= 0 && status <= 7) || (status >= 20 && status <= 24))) {
    return 'VEHICLE_UNAVAILABLE';
  }
  return status === 0 ? 'VEHICLE_DISCONNECTED' : null;
}

const fail = (state, reason, nowMs) => ({ ...state, phase: 'FAILED', reason, failedAtMs: nowMs });

/** A proven later plug edge can restore automatic planning, never the former manual window. */
export function supersedeTeslaPreviewReplan(previous, physicalPlug, nowMs) {
  if (previous?.phase !== 'FAILED' || !timestamp(nowMs) || physicalPlug?.connected !== true ||
      !timestamp(physicalPlug.pluggedAtMs) || physicalPlug.pluggedAtMs <= previous.startedAtMs ||
      !timestamp(physicalPlug.observedAtMs) || physicalPlug.pluggedAtMs > physicalPlug.observedAtMs ||
      physicalPlug.observedAtMs > nowMs || nowMs - physicalPlug.observedAtMs >= 30_000) return previous ?? null;
  return { ...previous, phase: 'SUPERSEDED' };
}

/** Observe every status sample and tick; a broken connection never revives itself. */
export function observeTeslaPreviewReplan(previous, nowMs, plugSample, maxAgeSeconds = 30) {
  if (!previous || ['FAILED', 'SUPERSEDED'].includes(previous.phase)) return previous ?? null;
  if (!timestamp(nowMs) || nowMs < previous.lastNowMs) return fail(previous, 'VEHICLE_UNAVAILABLE', nowMs);
  if (previous.phase === 'PENDING' && nowMs >= previous.expiresAtMs) {
    return fail(previous, 'FRESH_SOC_TIMEOUT', nowMs);
  }
  const reason = plugFailure(plugSample, nowMs, maxAgeSeconds);
  if (reason) return fail(previous, reason, nowMs);
  if (plugSample.observedAtMs < previous.plugObservedAtMs ||
      plugSample.observedAtMs - previous.plugObservedAtMs >= maxAgeSeconds * 1000) {
    return fail(previous, 'VEHICLE_UNAVAILABLE', nowMs);
  }
  return { ...previous, lastNowMs: nowMs, plugObservedAtMs: plugSample.observedAtMs };
}

/** Fixed non-retained messages only; this reducer changes no plug, ledger or actuator state. */
export function advanceTeslaPreviewReplan(previous, message, nowMs, plugSample, maxAgeSeconds = 30, minStartedAtMs = 0) {
  let state = observeTeslaPreviewReplan(previous, nowMs, plugSample, maxAgeSeconds);
  if (!timestamp(nowMs) || ![TESLA_PREVIEW_REQUEST_TOPIC, TESLA_PREVIEW_RESPONSE_TOPIC].includes(message?.topic)) return state;
  const payload = readPayload(message);
  if (!payload) return state;
  if (message.topic === TESLA_PREVIEW_REQUEST_TOPIC) {
    if (Object.keys(payload).length !== 3) return state;
    const startedAtMs = parseTime(payload.requested_at);
    if (startedAtMs === null || !timestamp(minStartedAtMs) || startedAtMs < minStartedAtMs ||
        nowMs - startedAtMs > REQUEST_MAX_AGE_MS ||
        startedAtMs - nowMs > REQUEST_CLOCK_SKEW_MS ||
        state?.seenRequestIds.includes(payload.request_id) ||
        (state && startedAtMs <= state.latestRequestedAtMs)) return state;
    // Remember overlapping requests too, so QoS redelivery cannot start them later.
    const seenRequestIds = [...(state?.seenRequestIds ?? []), payload.request_id].slice(-MAX_SEEN_REQUESTS);
    if (state?.phase === 'PENDING') return { ...state, seenRequestIds, latestRequestedAtMs: startedAtMs };
    const next = { phase: 'PENDING', reason: null, requestId: payload.request_id,
      startedAtMs, expiresAtMs: startedAtMs + RESPONSE_TIMEOUT_MS, soc: state?.soc ?? null,
      plugObservedAtMs: plugSample?.observedAtMs ?? null, lastNowMs: nowMs,
      latestRequestedAtMs: startedAtMs, seenRequestIds, failedAtMs: null };
    const reason = plugFailure(plugSample, nowMs, maxAgeSeconds);
    return reason ? fail(next, reason, nowMs) : next;
  }
  if (state?.phase !== 'PENDING' || payload.request_id !== state.requestId) return state;
  if (payload.status === 'error') {
    return Object.keys(payload).length === 4 && RESPONSE_REASONS.includes(payload.reason)
      ? fail(state, payload.reason, nowMs) : state;
  }
  if (payload.status !== 'ok' || Object.keys(payload).length !== 6 || payload.cable_connected !== true ||
      typeof payload.soc !== 'number' || !Number.isFinite(payload.soc) || payload.soc < 0 || payload.soc > 100) return state;
  const observedAtMs = parseTime(payload.observed_at);
  if (observedAtMs === null || observedAtMs <= state.startedAtMs || observedAtMs > nowMs) return state;
  return { ...state, phase: 'READY', reason: null,
    soc: { value: payload.soc, observedAtMs, cableConnected: true } };
}
