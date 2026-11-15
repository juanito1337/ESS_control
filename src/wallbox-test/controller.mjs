export const WALLBOX_SAMPLES = Object.freeze([
  'mode', 'startStop', 'status', 'setCurrent', 'maxCurrent', 'evCurrent', 'evPower',
  'gridPower', 'gridL1', 'gridL2', 'gridL3', 'soc', 'minSoc',
]);
export const WALLBOX_PHASE_POWER_SAMPLES = Object.freeze(['evL1Power', 'evL2Power', 'evL3Power']);

const TEST_CURRENT_A = 6;
const MAX_START_LOAD_W = TEST_CURRENT_A * 3 * 253;
const TELEMETRY_MAX_AGE_MS = 12_000;
const ARM_MS = 30_000;
const COMMAND_TIMEOUT_MS = 12_000;
const CHARGING_CONFIRMATION_TIMEOUT_MS = 20_000;
const STOP_TIMEOUT_MS = 27_000;
const QUIET_MS = 8_000;
const STOP_RETRY_MS = 5_000;
const TARIFF_STOP_MARGIN_MS = 5_000;
const CONNECTED_IDLE = [1, 6];
const STOPPED_STATUS = [0, 1, 3, 6];
const STARTUP_STATUS = [1, 2, 6, 21];

const finite = value => typeof value === 'number' && Number.isFinite(value);
const currentSetting = value => Number.isInteger(value) && value >= TEST_CURRENT_A && value <= 32;
const timestamp = value => Number.isSafeInteger(value) && value >= 0;
const activePhases = ['SETTING_CURRENT', 'STARTING', 'RUNNING'];

export function createWallboxState() {
  return { phase: 'BOOTING', reason: 'WAITING_FOR_JOURNAL', samples: {}, price: null, lastNowMs: null,
    phaseSinceMs: null, record: null, armUntilMs: null, slotEndMs: null, startedAtMs: null, runUntilMs: null,
    startSeen: false, quietSinceMs: null, stopSentAtMs: null, retriedStop: false,
    recoverAfterStop: false, testCurrentSeen: false, currentConflict: false, cancelReason: null, limitTrip: null };
}

function result(state, action = null) {
  return { state, action };
}

function change(state, phase, reason, nowMs) {
  return { ...state, phase, reason, phaseSinceMs: nowMs };
}

function idle(state, reason, nowMs) {
  return result({ ...createWallboxState(), samples: state.samples, price: state.price, lastNowMs: nowMs,
    limitTrip: state.limitTrip,
    phase: 'IDLE', reason, phaseSinceMs: nowMs });
}

function recovery(state, reason, nowMs) {
  return result(change(state, 'RECOVERY', reason, nowMs));
}

function clear(state, reason, nowMs) {
  return result(change(state, 'CLEARING', reason, nowMs), { kind: 'clear' });
}

function write(state, field, value) {
  return result(state, { kind: 'write', field, value });
}

function fresh(state, key, nowMs, afterMs = -1) {
  const sample = state.samples[key];
  if (!sample || sample.atMs <= afterMs || nowMs - sample.atMs > TELEMETRY_MAX_AGE_MS) return null;
  return sample.value;
}

function validSample(key, value) {
  if (!finite(value)) return false;
  if (key === 'mode') return [0, 1, 2].includes(value);
  if (key === 'startStop') return [0, 1].includes(value);
  if (key === 'status') return Number.isInteger(value) && value >= 0 && value <= 24;
  if (key === 'setCurrent') return currentSetting(value);
  if (key === 'maxCurrent' || key === 'evCurrent') return value >= 0 && value <= 100;
  if (key === 'evPower' || WALLBOX_PHASE_POWER_SAMPLES.includes(key)) return value >= 0 && value <= 100_000;
  if (key === 'soc' || key === 'minSoc') return value >= 0 && value <= 100;
  return Math.abs(value) <= (key === 'gridPower' ? 1_000_000 : 1000);
}

function observedIdle(state, nowMs, afterMs = -1) {
  const read = key => fresh(state, key, nowMs, afterMs);
  const current = read('evCurrent');
  const power = read('evPower');
  return read('mode') === 0 && read('startStop') === 0 && STOPPED_STATUS.includes(read('status')) &&
    current !== null && current <= 0.25 && power !== null && power <= 50;
}

function validConfig(config) {
  return config?.enabled === true && finite(config.gridLimitW) &&
    config.gridLimitW >= MAX_START_LOAD_W && config.gridLimitW <= 20_000 &&
    Array.isArray(config.phaseLimitsA) && config.phaseLimitsA.length === 3 &&
    [0, 1, 2].every(i => finite(config.phaseLimitsA[i]) && config.phaseLimitsA[i] >= TEST_CURRENT_A) &&
    Number.isInteger(config.durationSeconds) && config.durationSeconds >= 30 && config.durationSeconds <= 120;
}

function usablePrice(price, nowMs) {
  return finite(price?.eurPerKwh) && finite(price.maxEurPerKwh) && price.eurPerKwh <= price.maxEurPerKwh &&
    timestamp(price.endMs) && nowMs < price.endMs && timestamp(price.expiresMs) && nowMs < price.expiresMs;
}

function permission(state, config, nowMs, beforeStart) {
  if (!validConfig(config)) return 'LIVE_DISABLED_OR_LIMITS_INVALID';
  if (!usablePrice(state.price, nowMs) ||
      Math.min(state.price.endMs, state.slotEndMs ?? Infinity) - nowMs <= TARIFF_STOP_MARGIN_MS) {
    return 'PRICE_UNAVAILABLE_OR_TOO_HIGH';
  }
  if (!WALLBOX_SAMPLES.every(key => fresh(state, key, nowMs) !== null)) return 'TELEMETRY_UNAVAILABLE';
  const read = key => fresh(state, key, nowMs);
  if (read('mode') !== 0) return 'WALLBOX_NOT_MANUAL';
  if (read('soc') < read('minSoc')) return 'BATTERY_BELOW_MIN_SOC';
  const maxCurrent = read('maxCurrent');
  const setCurrent = read('setCurrent');
  const current = read('evCurrent');
  const power = read('evPower');
  let trigger = null;
  if (maxCurrent < setCurrent) trigger = 'MAX_CURRENT_BELOW_SETPOINT';
  else if (current > 6.5) trigger = 'CURRENT_ABOVE_TEST_LIMIT';
  if (trigger) {
    state.limitTrip = { at_ms: nowMs, trigger, max_current_a: maxCurrent, set_current_a: setCurrent,
      current_a: current, power_w: power };
    const phaseRead = key => state.samples[key]?.atMs > nowMs ? null : read(key);
    const [l1, l2, l3] = WALLBOX_PHASE_POWER_SAMPLES.map(phaseRead);
    if ([l1, l2, l3].some(value => value !== null)) {
      const sum = [l1, l2, l3].every(finite) ? l1 + l2 + l3 : null;
      state.limitTrip.phase_power_w = { l1, l2, l3, sum, delta_from_total: sum === null ? null : power - sum };
      const age = key => phaseRead(key) === null ? null : nowMs - state.samples[key].atMs;
      state.limitTrip.power_sample_age_ms = {
        total: age('evPower'), l1: age('evL1Power'), l2: age('evL2Power'), l3: age('evL3Power'),
      };
    }
    return 'WALLBOX_TEST_LIMIT';
  }
  if (beforeStart && (!CONNECTED_IDLE.includes(read('status')) || !observedIdle(state, nowMs))) {
    return 'VEHICLE_NOT_CONNECTED_AND_STOPPED';
  }
  const phaseMarginA = beforeStart ? TEST_CURRENT_A : 0;
  const powerMarginW = beforeStart ? MAX_START_LOAD_W : 0;
  if (Math.max(0, read('gridPower')) + powerMarginW > config.gridLimitW ||
      ['gridL1', 'gridL2', 'gridL3'].some((key, i) => Math.abs(read(key)) + phaseMarginA > config.phaseLimitsA[i])) {
    return 'GRID_LIMIT';
  }
  return null;
}

function beginCharging(state, config, nowMs) {
  return write({ ...change(state, 'STARTING', 'AWAITING_CHARGING', nowMs), startedAtMs: nowMs,
    runUntilMs: nowMs + config.durationSeconds * 1000, testCurrentSeen: true }, 'startStop', 1);
}

function cancelBeforeWrite(state, reason, nowMs) {
  if (!observedIdle(state, nowMs) || fresh(state, 'setCurrent', nowMs) !== state.record.baselineA) {
    return recovery(state, reason, nowMs);
  }
  return clear(state, reason, nowMs);
}

function beginStop(state, reason, nowMs, recoverAfterStop = false) {
  if ([1, 2].includes(state.samples.mode?.value)) return recovery(state, 'EXTERNAL_MODE', nowMs);
  const ownsStart = state.startedAtMs !== null;
  const stopped = { ...change(state, 'STOPPING', reason, nowMs), quietSinceMs: null,
    stopSentAtMs: ownsStart ? nowMs : null, recoverAfterStop: state.recoverAfterStop || recoverAfterStop };
  return ownsStart ? write(stopped, 'startStop', 0) : result(stopped);
}

function waitForStop(state, nowMs) {
  const { phaseSinceMs, stopSentAtMs, retriedStop, quietSinceMs } = state;
  if ([1, 2].includes(state.samples.mode?.value)) return recovery(state, 'EXTERNAL_MODE', nowMs);
  if (nowMs - phaseSinceMs >= STOP_TIMEOUT_MS) return recovery(state, 'STOP_NOT_CONFIRMED', nowMs);

  const lastCommandMs = stopSentAtMs ?? phaseSinceMs;
  if (fresh(state, 'startStop', nowMs, lastCommandMs) === 1) {
    if (stopSentAtMs === null) return recovery(state, 'EXTERNAL_START', nowMs);
    if (!retriedStop && nowMs - stopSentAtMs >= STOP_RETRY_MS) {
      return write({ ...state, stopSentAtMs: nowMs, retriedStop: true, quietSinceMs: null }, 'startStop', 0);
    }
  }

  if (!observedIdle(state, nowMs, lastCommandMs)) return result({ ...state, quietSinceMs: null });
  if (quietSinceMs === null) return result({ ...state, quietSinceMs: nowMs });
  if (nowMs - quietSinceMs < QUIET_MS) return result(state);

  const setCurrent = fresh(state, 'setCurrent', nowMs, lastCommandMs);
  if (setCurrent === null) return result(state);
  if (state.currentConflict) return recovery(state, 'EXTERNAL_CURRENT', nowMs);
  if (setCurrent === state.record.baselineA) {
    return state.recoverAfterStop ? recovery(state, state.reason, nowMs) : clear(state, state.reason, nowMs);
  }
  if (setCurrent !== TEST_CURRENT_A) return recovery(state, 'EXTERNAL_CURRENT', nowMs);
  const maxCurrent = fresh(state, 'maxCurrent', nowMs);
  if (maxCurrent === null) return result(state);
  if (state.record.baselineA > maxCurrent) return recovery(state, 'RESTORE_LIMIT_CHANGED', nowMs);
  return write({ ...change(state, 'RESTORING', state.reason, nowMs), startedAtMs: null },
    'setCurrent', state.record.baselineA);
}

function clockChanged(state, nowMs) {
  const reset = { ...state, samples: {}, price: null, lastNowMs: nowMs };
  if (state.phase === 'BOOTING') return result(reset);
  if (!state.record && state.phase !== 'RECOVERY') return idle(reset, 'CLOCK_CHANGED', nowMs);
  if (['STARTING', 'RUNNING', 'STOPPING'].includes(state.phase) && state.startedAtMs !== null) {
    if ([1, 2].includes(state.samples.mode?.value)) return recovery(reset, 'CLOCK_CHANGED', nowMs);
    return beginStop(reset, 'CLOCK_CHANGED', nowMs, true);
  }
  return recovery(reset, 'CLOCK_CHANGED', nowMs);
}

/** Pure transition. The adapter admits journal acknowledgements only after a correlated exact readback. */
export function transitionWallbox(previous, event, config, nowMs) {
  if (event?.type === 'SAMPLE' && WALLBOX_PHASE_POWER_SAMPLES.includes(event.key)) {
    if (!timestamp(nowMs) || (previous.lastNowMs !== null && nowMs < previous.lastNowMs)) return result(previous);
    const sample = { atMs: nowMs, value: validSample(event.key, event.value) ? event.value : null };
    return result({ ...previous, samples: { ...previous.samples, [event.key]: sample } });
  }
  if (!timestamp(nowMs)) return previous.lastNowMs === null ? result(previous) : clockChanged(previous, previous.lastNowMs);
  if (previous.lastNowMs !== null && nowMs < previous.lastNowMs) return clockChanged(previous, nowMs);
  let state = { ...previous, lastNowMs: nowMs };
  const type = event?.type;
  if (type === 'SAMPLE' && WALLBOX_SAMPLES.includes(event.key)) {
    state.samples = { ...state.samples, [event.key]: { atMs: nowMs,
      value: validSample(event.key, event.value) ? event.value : null } };
  } else if (type === 'PRICE') {
    state.price = usablePrice(event.price, nowMs) ? { ...event.price } : null;
  }

  if (state.phase === 'BOOTING') {
    if (type !== 'BOOT_RESULT') return result(state);
    if (event.valid !== true) return recovery(state, 'JOURNAL_INVALID', nowMs);
    if (event.record === null) return idle(state, 'NOT_ARMED', nowMs);
    if (event.record?.schema !== 1 || !currentSetting(event.record.baselineA)) {
      return recovery(state, 'JOURNAL_INVALID', nowMs);
    }
    return recovery({ ...state, record: { schema: 1, baselineA: event.record.baselineA } }, 'PENDING_JOURNAL', nowMs);
  }
  if (state.phase === 'RECOVERY') {
    if (type === 'ACK_RECOVERY' && state.record && observedIdle(state, nowMs, state.phaseSinceMs) &&
        fresh(state, 'setCurrent', nowMs, state.phaseSinceMs) === state.record.baselineA) {
      return clear(state, 'RECOVERY_CONFIRMED', nowMs);
    }
    return result(state);
  }
  if (state.phase === 'CLEARING') {
    if (type === 'JOURNAL_OK') return idle(state, state.reason, nowMs);
    if (type === 'IO_ERROR' || nowMs - state.phaseSinceMs >= COMMAND_TIMEOUT_MS) {
      return recovery(state, 'JOURNAL_CLEAR_NOT_CONFIRMED', nowMs);
    }
    return result(state);
  }
  if (type === 'IO_ERROR') {
    if (state.phase === 'STOPPING') {
      return waitForStop({ ...state, samples: {}, quietSinceMs: null, recoverAfterStop: true }, nowMs);
    }
    if (state.phase === 'RESTORING' || state.phase === 'SAVING') return recovery(state, 'IO_ERROR', nowMs);
    if (activePhases.includes(state.phase)) return beginStop(state, 'IO_ERROR', nowMs, true);
    return idle({ ...state, samples: {}, price: null }, 'IO_ERROR', nowMs);
  }
  if (state.phase === 'IDLE') {
    if (type !== 'ARM') return result(state);
    const block = permission(state, config, nowMs, true);
    if (block) return idle(state, block, nowMs);
    return result({ ...change(state, 'ARMED', 'AWAITING_MANUAL_START', nowMs),
      armUntilMs: nowMs + ARM_MS, limitTrip: null });
  }
  if (state.phase === 'ARMED') {
    if (type === 'STOP' || nowMs >= state.armUntilMs) return idle(state, 'DISARMED', nowMs);
    const block = permission(state, config, nowMs, true);
    if (block) return idle(state, block, nowMs);
    if (type !== 'START') return result(state);
    const record = { schema: 1, baselineA: fresh(state, 'setCurrent', nowMs) };
    return result({ ...change(state, 'SAVING', 'SAVING_BASELINE', nowMs), record,
      slotEndMs: state.price.endMs }, { kind: 'save', record });
  }
  if (state.phase === 'SAVING') {
    if (nowMs - state.phaseSinceMs >= COMMAND_TIMEOUT_MS) return recovery(state, 'JOURNAL_SAVE_NOT_CONFIRMED', nowMs);
    const changedCurrent = fresh(state, 'setCurrent', nowMs) !== state.record.baselineA;
    const block = state.cancelReason || (type === 'STOP' ? 'MANUAL_STOP' : permission(state, config, nowMs, true)) ||
      (changedCurrent ? 'EXTERNAL_CURRENT' : null);
    if (type !== 'JOURNAL_OK') return result({ ...state, cancelReason: block });
    if (block) return cancelBeforeWrite(state, block, nowMs);
    if (state.record.baselineA === TEST_CURRENT_A) return beginCharging(state, config, nowMs);
    return write(change(state, 'SETTING_CURRENT', 'AWAITING_TEST_CURRENT', nowMs), 'setCurrent', TEST_CURRENT_A);
  }
  if (state.phase === 'SETTING_CURRENT') {
    const setCurrent = fresh(state, 'setCurrent', nowMs, state.phaseSinceMs);
    if (setCurrent !== null && setCurrent !== TEST_CURRENT_A && setCurrent !== state.record.baselineA) {
      return recovery(state, 'EXTERNAL_CURRENT', nowMs);
    }
    if (setCurrent === TEST_CURRENT_A) state.testCurrentSeen = true;
    const block = type === 'STOP' ? 'MANUAL_STOP' : permission(state, config, nowMs, true);
    if (block) return beginStop(state, block, nowMs);
    if (nowMs - state.phaseSinceMs >= COMMAND_TIMEOUT_MS) {
      return beginStop(state, 'TEST_CURRENT_NOT_CONFIRMED', nowMs, true);
    }
    if (setCurrent === TEST_CURRENT_A) return beginCharging(state, config, nowMs);
    return result(state);
  }
  if (state.phase === 'STARTING' || state.phase === 'RUNNING') {
    const runState = state.phase === 'RUNNING';
    const read = key => fresh(state, key, nowMs, state.startedAtMs);
    const bit = read('startStop');
    const status = read('status');
    const setCurrent = fresh(state, 'setCurrent', nowMs);
    if ([1, 2].includes(state.samples.mode?.value)) return recovery(state, 'EXTERNAL_MODE', nowMs);
    if (state.startSeen && bit === 0) return recovery(state, 'EXTERNAL_STOP', nowMs);
    if (bit === 1) state.startSeen = true;
    if (setCurrent !== null && setCurrent !== TEST_CURRENT_A) {
      return beginStop({ ...state, currentConflict: true }, 'EXTERNAL_CURRENT', nowMs, true);
    }
    const block = type === 'STOP' ? 'MANUAL_STOP' : permission(state, config, nowMs, false);
    if (block || nowMs >= state.runUntilMs) {
      return beginStop(state, block || 'TEST_DURATION_REACHED', nowMs);
    }
    if (status === 0 || status === 3) return beginStop(state, 'VEHICLE_STOPPED', nowMs);
    if (status !== null && !STARTUP_STATUS.includes(status)) return beginStop(state, 'WALLBOX_STATUS', nowMs, true);
    if (runState) return result(state);
    if (nowMs - state.startedAtMs >= CHARGING_CONFIRMATION_TIMEOUT_MS) {
      return beginStop(state, 'CHARGING_NOT_CONFIRMED', nowMs, true);
    }
    if (bit === 1 && status === 2 && read('evCurrent') > 0.25 && read('evPower') > 50) {
      return result(change(state, 'RUNNING', 'CHARGING_CONFIRMED', nowMs));
    }
    return result(state);
  }
  if (state.phase === 'STOPPING') {
    if (type === 'SAMPLE' && event.key === 'setCurrent' && currentSetting(event.value)) {
      if (event.value === TEST_CURRENT_A) state.testCurrentSeen = true;
      else if (state.testCurrentSeen || event.value !== state.record.baselineA) state.currentConflict = true;
    }
    return waitForStop(state, nowMs);
  }
  if (state.phase === 'RESTORING') {
    if (!observedIdle(state, nowMs)) return recovery(state, 'IDLE_LOST_DURING_RESTORE', nowMs);
    const setCurrent = fresh(state, 'setCurrent', nowMs, state.phaseSinceMs);
    if (setCurrent === state.record.baselineA) {
      return state.recoverAfterStop ? recovery(state, state.reason, nowMs) : clear(state, state.reason, nowMs);
    }
    if (setCurrent !== null && setCurrent !== TEST_CURRENT_A) return recovery(state, 'EXTERNAL_CURRENT', nowMs);
    if (nowMs - state.phaseSinceMs >= COMMAND_TIMEOUT_MS) return recovery(state, 'RESTORE_NOT_CONFIRMED', nowMs);
  }
  return result(state);
}
