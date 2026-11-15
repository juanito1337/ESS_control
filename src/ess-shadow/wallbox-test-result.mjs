export const WALLBOX_TEST_RESULT_KEY = 'essWallboxTestResult';

const phases = ['STOPPING', 'RECOVERY', 'IDLE'];
const reasons = ['VEHICLE_STOPPED', 'CHARGING_NOT_CONFIRMED', 'TEST_CURRENT_NOT_CONFIRMED',
  'WALLBOX_STATUS', 'VEHICLE_NOT_CONNECTED_AND_STOPPED', 'WALLBOX_NOT_MANUAL',
  'WALLBOX_TEST_LIMIT', 'GRID_LIMIT', 'BATTERY_BELOW_MIN_SOC', 'PRICE_UNAVAILABLE_OR_TOO_HIGH',
  'TELEMETRY_UNAVAILABLE', 'LIVE_DISABLED_OR_LIMITS_INVALID', 'IO_ERROR', 'CLOCK_CHANGED',
  'EXTERNAL_MODE', 'EXTERNAL_START', 'EXTERNAL_STOP', 'EXTERNAL_CURRENT', 'STOP_NOT_CONFIRMED',
  'JOURNAL_INVALID', 'PENDING_JOURNAL', 'JOURNAL_SAVE_NOT_CONFIRMED', 'JOURNAL_CLEAR_NOT_CONFIRMED',
  'RESTORE_LIMIT_CHANGED', 'RESTORE_NOT_CONFIRMED', 'IDLE_LOST_DURING_RESTORE',
  'MANUAL_STOP', 'TEST_DURATION_REACHED', 'RECOVERY_CONFIRMED'];

export function sanitizeWallboxTestResult(result, nowMs) {
  const { phase, reason, observed_at } = result ?? {};
  if (!Number.isSafeInteger(nowMs) || nowMs < 0 || !phases.includes(phase) || !reasons.includes(reason) ||
      typeof observed_at !== 'string') return null;
  const timestamp = Date.parse(observed_at);
  if (!Number.isFinite(timestamp) || timestamp > nowMs || new Date(timestamp).toISOString() !== observed_at) return null;
  return { phase, reason, observed_at };
}

export function wallboxTestResult(status, inputTopic, nowMs, previous) {
  if (!status || !Number.isSafeInteger(nowMs) || nowMs < 0 || !Number.isFinite(new Date(nowMs).getTime())) return null;
  const { phase, reason } = status;
  const followsStop = previous?.reason === reason && previous.phase === 'STOPPING';
  // Background connection messages and a normal boot must not replace the last test result.
  if (phase === 'IDLE' && inputTopic !== 'ARM' && !followsStop && reason !== 'RECOVERY_CONFIRMED') return null;
  const observed_at = followsStop ? previous.observed_at : new Date(nowMs).toISOString();
  return sanitizeWallboxTestResult({ phase, reason, observed_at }, nowMs);
}
