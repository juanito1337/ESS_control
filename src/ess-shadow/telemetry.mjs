import { validateShadowConfig } from './config.mjs';

export const EVCS_MODE = Object.freeze({ 0: 'MANUAL', 1: 'AUTO', 2: 'SCHEDULE' });
export const EVCS_STATUS = Object.freeze({
  0: 'DISCONNECTED', 1: 'CONNECTED', 2: 'CHARGING', 3: 'CHARGED',
  4: 'WAITING_FOR_SUN', 5: 'WAITING_FOR_RFID', 6: 'WAITING_FOR_START', 7: 'LOW_SOC',
  8: 'GROUND_TEST_ERROR', 9: 'WELDED_CONTACTS_ERROR', 10: 'CP_INPUT_SHORT',
  11: 'RESIDUAL_CURRENT', 12: 'UNDERVOLTAGE', 13: 'OVERVOLTAGE', 14: 'OVERHEATING',
  15: 'RESERVED', 16: 'RESERVED', 17: 'RESERVED', 18: 'RESERVED', 19: 'RESERVED',
  20: 'CHARGING_LIMIT', 21: 'START_CHARGING', 22: 'SWITCHING_TO_3_PHASE',
  23: 'SWITCHING_TO_1_PHASE', 24: 'STOP_CHARGING',
});

const SAMPLE_KEYS = ['soc', 'minSoc', 'evStatus', 'evMode', 'evSetCurrent', 'evMaxCurrent',
  'evCurrent', 'evPower', 'evL1Power', 'evL2Power', 'evL3Power', 'evSessionEnergy', 'evSessionTime'];
const finite = value => typeof value === 'number' && Number.isFinite(value);
const timestamp = value => Number.isSafeInteger(value) && value >= 0;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Victron power samples are W, energy is kWh, and session time is seconds. No implicit clock. */
export function normalizeTelemetry(samples, nowMs, config) {
  const errors = [];
  const error = code => { if (!errors.includes(code)) errors.push(code); };
  const validation = validateShadowConfig(config);
  if (!validation.ready) error('TELEMETRY_CONFIG_INVALID');
  const validNow = timestamp(nowMs);
  if (!validNow) error('TELEMETRY_TIME_INVALID');
  const values = {};
  const times = [];
  let completeTimes = true;
  for (const key of SAMPLE_KEYS) {
    const sample = object(samples) && Object.hasOwn(samples, key) ? samples[key] : null;
    if (!object(sample)) {
      error('TELEMETRY_MISSING');
      values[key] = null;
      completeTimes = false;
      continue;
    }
    if (!timestamp(sample.observedAtMs)) {
      error('TELEMETRY_TIME_INVALID');
      completeTimes = false;
    } else {
      times.push(sample.observedAtMs);
      if (validNow) {
        const ageMs = nowMs - sample.observedAtMs;
        if (ageMs < 0) error('TELEMETRY_TIME_INVALID');
        else if (ageMs > validation.config.maxTelemetryAgeSeconds * 1000) error('TELEMETRY_STALE');
      }
    }
    const value = sample.value;
    if (key === 'evStatus') {
      if (!Number.isInteger(value) || value < 0 || value > 24 || (value >= 8 && value <= 19)) {
        error('EV_STATUS_INVALID');
        values[key] = null;
      } else values[key] = value;
    } else if (key === 'evMode') {
      if (!Number.isInteger(value) || !Object.hasOwn(EVCS_MODE, value)) {
        error('EV_MODE_INVALID');
        values[key] = null;
      } else values[key] = value;
    } else if (!finite(value) || value < 0 ||
        ((key === 'soc' || key === 'minSoc') && value > 100)) {
      error('TELEMETRY_VALUE_INVALID');
      values[key] = null;
    } else values[key] = value;
  }
  if (values.evMaxCurrent !== null &&
      ((values.evSetCurrent !== null && values.evSetCurrent > values.evMaxCurrent) ||
       (values.evCurrent !== null && values.evCurrent > values.evMaxCurrent))) {
    error('TELEMETRY_VALUE_INVALID');
  }
  const status = values.evStatus;
  const state = status === null ? 'INVALID' :
    [5, 7, 21, 22, 23, 24].includes(status) ? 'BLOCKED_OR_TRANSITIONAL' : EVCS_STATUS[status];
  const observedAtMs = completeTimes ? Math.min(...times) : null;
  const kw = value => value === null ? null : value / 1000;
  return {
    ok: errors.length === 0, errors, observedAtMs,
    maxAgeMs: validNow && observedAtMs !== null ? nowMs - observedAtMs : null,
    system: { soc: values.soc, minSoc: values.minSoc },
    evcs: {
      state, connected: status !== null && status !== 0, charging: status === 2,
      mode: values.evMode === null ? null : EVCS_MODE[values.evMode],
      setCurrentA: values.evSetCurrent, maxCurrentA: values.evMaxCurrent,
      currentA: values.evCurrent, powerKw: kw(values.evPower),
      phasePowerKw: [kw(values.evL1Power), kw(values.evL2Power), kw(values.evL3Power)],
      sessionEnergyKwh: values.evSessionEnergy, sessionTimeSeconds: values.evSessionTime,
    },
  };
}
