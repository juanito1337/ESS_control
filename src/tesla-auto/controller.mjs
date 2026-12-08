import { autoBudgetA, planAutoSlots, validAutoConfig } from './planner.mjs';

export const AUTO_SAMPLES = Object.freeze(['mode','startStop','status','setCurrent','maxCurrent','evCurrent',
  'evPower','gridPower','gridL1','gridL2','gridL3','evSessionEnergy']);
const METER_STEP_KWH = 0.1;
const METER_STALL_MARGIN_KWH = 0.15;
const LOAD_SETTLE_MS = 1500;
const EV_NOISE_W = 30;
const EV_NOISE_A = 0.1;
const LOAD_SAMPLES = ['evCurrent','evPower','gridPower','gridL1','gridL2','gridL3'];
const time = value => Number.isSafeInteger(value) && value >= 0;
const integer = (value, low, high) => Number.isInteger(value) && value >= low && value <= high;
const bounded = (value, low, high) => Number.isFinite(value) && value >= low && value <= high;
const baseline = value => integer(value, 6, 32);
const freshTime = (at, now, age) => time(at) && at <= now && now - at < age;

export function createTeslaAutoState(nowMs = 0) {
  return { phase: 'BOOTING', reason: 'WAITING_FOR_JOURNAL', enabled: false, samples: {}, record: null,
    plan: null, snapshot: null, snapshotAt: null, enabledAt: null, lastMs: nowMs, since: nowMs, session: null, windowMs: null,
    connected: null, plugAt: null, unplugAt: null, loadChangedMs: null, loadReferenceW: null, loadReferenceA: null, latch: null, manualConflict: false, lastStoppedMs: null,
    desiredA: null, previousA: null, settleUntilMs: 0, startedMs: null, startSeen: false, cancel: null,
    unplugAfterStopUntil: null, quietMs: null, stopBitSeen: false, stopRetry: false, lastStopMs: null, needsRecovery: false };
}

function validSample(key, value) {
  if (key === 'mode') return integer(value,0,2);
  if (key === 'startStop') return integer(value,0,1);
  if (key === 'status') return integer(value,0,7) || integer(value,20,24);
  if (key === 'setCurrent') return baseline(value);
  if (key === 'maxCurrent' || key === 'evCurrent') return bounded(value,0,100);
  if (key === 'evPower') return bounded(value,0,100000);
  if (key === 'evSessionEnergy') return bounded(value,0,1000000);
  return bounded(value, key === 'gridPower' ? -1000000 : -1000, key === 'gridPower' ? 1000000 : 1000);
}
function read(state, key, after = -1) {
  const sample = state.samples[key];
  return sample?.atMs > after && freshTime(sample.atMs,state.lastMs,12000) ? sample.value : null;
}
function stopped(state, after = -1) {
  const current = read(state,'evCurrent',after);
  const power = read(state,'evPower',after);
  return read(state,'mode',after) === 0 && read(state,'startStop',after) === 0 &&
    [0,1,3,6].includes(read(state,'status',after)) && current !== null && current <= 0.25 &&
    power !== null && power <= 50;
}
function ready(state) { return stopped(state) && [1,6].includes(read(state,'status')); }
function change(state, phase, reason) {
  Object.assign(state,{phase,reason,since:state.lastMs});
}
function result(state, action = null) { return {state,action}; }
function write(state, field, value) { return result(state,{kind:'write',field,value}); }
function recover(state, reason) {
  state.enabled = false;
  change(state,'RECOVERY',reason);
  return result(state);
}
function manual(state, reason) {
  state.manualConflict = true;
  state.latch = reason;
  return recover(state,reason);
}
function clear(state, reason) {
  change(state,'CLEARING',reason);
  return result(state,{kind:'clear'});
}

function validSettings(settings) {
  return settings?.enabled === true && integer(settings.targetSoc,1,100) && integer(settings.hours,1,24) &&
    integer(settings.capacityKwh,1,200) && bounded(settings.wishPrice,-1,2);
}
function validConnection(snapshot, now) {
  return snapshot?.schema === 1 && freshTime(snapshot.observedAtMs,now,30000) &&
    typeof snapshot.plug?.connected === 'boolean' &&
    (snapshot.plug.pluggedAtMs === null || time(snapshot.plug.pluggedAtMs) && snapshot.plug.pluggedAtMs <= snapshot.observedAtMs);
}
function observeConnection(state) {
  const source = state.snapshot;
  if (!validConnection(source,state.lastMs)) return;
  const { connected, pluggedAtMs } = source.plug;
  const newEdge = connected && time(pluggedAtMs) && (state.unplugAt === null || pluggedAtMs >= state.unplugAt) &&
    (state.connected === false || state.connected === true && state.plugAt !== pluggedAtMs ||
      state.connected === null && state.enabled && pluggedAtMs >= state.enabledAt);
  // Do not let a projection from before a direct disconnect recreate the old window.
  if (connected && state.unplugAt !== null &&
      (pluggedAtMs === null ? state.connected === false : pluggedAtMs < state.unplugAt)) return;
  if (!connected || newEdge) {
    state.windowMs = newEdge ? pluggedAtMs : null;
    state.session = null;
    state.plan = null;
    state.latch = null;
    state.manualConflict = false;
  }
  if (state.connected && connected && state.plugAt !== null && pluggedAtMs === null) {
    state.latch = 'PLUG_CONTINUITY_LOST';
    // Remember the known edge so a replay of it cannot clear this connection's latch.
    return;
  }
  state.connected = connected;
  state.plugAt = pluggedAtMs;
}

function checkMeter(state, energy) {
  const session = state.session;
  const sampleTime = state.samples.evSessionEnergy.atMs;
  const delta = energy - session.lastEnergy;
  // Carry one meter digit of burst allowance. Repeated jumps cannot accumulate it.
  const allowance = session.allowanceKwh + (sampleTime - session.energyAtMs) * 12 / 3600000;
  if (energy === null || delta < 0 || delta > allowance + 1e-9) {
    state.latch = 'ENERGY_METER_FAULT';
    state.needsRecovery = true;
    return false;
  }
  if (sampleTime > session.energyAtMs) {
    const watts = ['RUNNING','ADJUSTING'].includes(state.phase) && read(state,'startStop') === 1 &&
      read(state,'status') === 2 && read(state,'evCurrent') > 0.25 ? read(state,'evPower') : 0;
    const elapsed = sampleTime - session.energyAtMs;
    // Compare only adjacent fresh confirmations, using half the smaller reported load.
    // This watchdog is independent of the measured energy used to estimate SoC.
    const sustained = watts > 50 && session.lastMeterLoadW > 50 && elapsed < 12000;
    session.unmeteredKwh = sustained ? Math.max(0,session.unmeteredKwh +
      Math.min(watts,session.lastMeterLoadW) * 0.5 * elapsed / 3600000000 - delta) : 0;
    session.lastMeterLoadW = watts;
    if (session.unmeteredKwh > METER_STALL_MARGIN_KWH) {
      state.latch = 'ENERGY_METER_STALLED';
      state.needsRecovery = true;
      return false;
    }
  }
  session.allowanceKwh = Math.min(METER_STEP_KWH, Math.max(0, allowance - delta));
  session.lastEnergy = energy;
  session.energyAtMs = sampleTime;
  return true;
}

function observeEnergy(state, source, settings, energy) {
  const session = state.session;
  if (!checkMeter(state,energy)) return false;
  const projected = session.referenceSoc + (energy - session.referenceEnergy) * 90 / settings.capacityKwh;
  session.estimatedSoc = Math.min(100, Math.max(session.estimatedSoc, projected));
  if (source.soc.observedAtMs > session.socObservedAtMs) {
    session.realSoc = source.soc.value;
    session.socObservedAtMs = source.soc.observedAtMs;
    session.referenceSoc = Math.max(session.estimatedSoc,session.realSoc);
    session.referenceEnergy = energy;
    session.estimatedSoc = session.referenceSoc;
  }
  return true;
}

function evaluate(state, config) {
  const now = state.lastMs;
  const source = state.snapshot;
  state.plan = null;
  if (!validAutoConfig(config)) return 'LIVE_DISABLED_OR_LIMITS_INVALID';
  if (!validConnection(source,now)) return 'SNAPSHOT_UNAVAILABLE';
  if (!validSettings(source.settings)) return 'SETTINGS_INVALID';
  if (!source.plug.connected || state.windowMs === null) return 'WAITING_FOR_PLUG';
  if (state.latch && state.latch !== 'TARGET_REACHED') return state.latch;
  const soc = source.soc;
  if (!bounded(soc?.value,0,100) || !time(soc.observedAtMs) || soc.observedAtMs > source.observedAtMs ||
      soc.cableConnected !== true || (state.plugAt !== null && soc.observedAtMs < state.plugAt)) return 'WAITING_FOR_SOC';
  if (!AUTO_SAMPLES.every(key => read(state,key) !== null)) return 'TELEMETRY_UNAVAILABLE';
  if (read(state,'mode') !== 0) return 'EXTERNAL_MODE';
  const { settings } = source;
  const energy = read(state,'evSessionEnergy');
  if (!state.session) {
    if (!freshTime(soc.observedAtMs,now,900000) || !bounded(soc.parkedBaselineKwh,0,1000000) ||
        Math.abs(energy - soc.parkedBaselineKwh) > 0.01) return 'WAITING_FOR_SOC';
    if (!ready(state)) return 'VEHICLE_NOT_CONNECTED_AND_STOPPED';
    state.session = { firstEnergy: energy,
      lastEnergy: energy, energyAtMs: state.samples.evSessionEnergy.atMs, allowanceKwh: METER_STEP_KWH, lastMeterLoadW: 0, unmeteredKwh: 0,
      realSoc: soc.value, socObservedAtMs: soc.observedAtMs, estimatedSoc: soc.value,
      referenceSoc: soc.value, referenceEnergy: energy };
  }
  if (!observeEnergy(state,source,settings,energy)) return state.latch;
  const session = state.session;
  session.deadlineMs = state.windowMs + settings.hours * 3600000;
  const remainingKwh = Math.max(0,(settings.targetSoc - session.estimatedSoc) / 100 * settings.capacityKwh / 0.9);
  const values = Object.fromEntries(AUTO_SAMPLES.map(key => [key,read(state,key)]));
  let amps = autoBudgetA(config, values, state.startedMs === null ? 0 : state.desiredA);
  if (state.startedMs !== null && amps > state.desiredA) {
    // Only grow after every site and EV channel has observed the settled load.
    // Reductions and hard-limit stops still use the newest reading immediately.
    const settledAt = state.loadChangedMs + LOAD_SETTLE_MS;
    if (read(state,'setCurrent') !== state.desiredA || values.evCurrent > state.desiredA + 0.25 ||
        !LOAD_SAMPLES.every(key => state.samples[key].atMs >= settledAt)) {
      amps = state.desiredA;
    } else {
      // Any value inside the settled band could have coincided with the site sample.
      const stableLoad = { minPowerW: Math.max(0,state.loadReferenceW - EV_NOISE_W),
        minCurrentA: Math.max(0,state.loadReferenceA - EV_NOISE_A), maxCurrentA: state.loadReferenceA + EV_NOISE_A };
      amps = Math.max(state.desiredA,autoBudgetA(config,values,state.desiredA,stableLoad));
    }
  }
  if (remainingKwh <= 1e-9) state.latch = 'TARGET_REACHED';
  const executable = state.latch === 'TARGET_REACHED' ? 0 : remainingKwh;
  const slots = planAutoSlots(source.tariff,now,session.deadlineMs,executable,amps,settings.wishPrice);
  if (state.latch) slots.missingKwh = remainingKwh;
  state.plan = { ...slots, realSoc: session.realSoc, socObservedAtMs: session.socObservedAtMs,
    estimatedSoc: session.estimatedSoc, socSource: session.estimatedSoc > session.realSoc ? 'ESTIMATE' : 'FLEET',
    actualEnergyKwh: energy - session.firstEnergy, actualPowerW: values.evPower,
    targetSoc: settings.targetSoc, deadlineMs: session.deadlineMs, remainingKwh };
  if (state.latch) return state.latch;
  if (now >= session.deadlineMs) return 'DEADLINE_PASSED';
  return slots.reason;
}

function resetLoadReference(state) {
  state.loadChangedMs = state.lastMs;
  state.loadReferenceA = read(state,'evCurrent');
  state.loadReferenceW = read(state,'evPower');
}
function start(state) {
  state.startedMs = state.lastMs;
  resetLoadReference(state);
  state.startSeen = false;
  change(state,'STARTING','AWAITING_CHARGING');
  return write(state,'startStop',1);
}
function setCurrent(state, phase, target) {
  resetLoadReference(state);
  state.previousA = read(state,'setCurrent');
  state.desiredA = target;
  state.settleUntilMs = phase === 'ADJUSTING' && target < state.previousA ? state.lastMs + 12000 : 0;
  change(state,phase,'AWAITING_CURRENT');
  return write(state,'setCurrent',target);
}
function beginStop(state, reason, needsRecovery = false) {
  if ([1,2].includes(state.samples.mode?.value)) return manual(state,'EXTERNAL_MODE');
  state.needsRecovery = needsRecovery || state.manualConflict || ['ENERGY_METER_FAULT','ENERGY_METER_STALLED'].includes(reason);
  change(state,'STOPPING',reason);
  state.quietMs = null;
  state.stopRetry = false;
  state.stopBitSeen = false;
  state.lastStopMs = state.lastMs;
  return state.startedMs !== null ? write(state,'startStop',0) : result(state);
}
function waitStop(state, event) {
  if ([1,2].includes(state.samples.mode?.value)) return manual(state,'EXTERNAL_MODE');
  if (state.lastMs - state.since >= 27000) return recover(state,'STOP_NOT_CONFIRMED');
  const bit = read(state,'startStop',state.lastStopMs);
  if (bit === 0) state.stopBitSeen = true;
  if (bit === 1 && (state.stopBitSeen || state.startedMs === null)) return manual(state,'EXTERNAL_START');
  if (event.type === 'SAMPLE' && event.key === 'setCurrent' && baseline(event.value) &&
      event.value !== state.desiredA) {
    state.manualConflict = true;
    state.latch = 'EXTERNAL_CURRENT';
  }
  if (state.startedMs !== null && !state.stopRetry && bit !== 0 && state.lastMs - state.lastStopMs >= 5000) {
    state.stopRetry = true;
    state.lastStopMs = state.lastMs;
    return write(state,'startStop',0);
  }
  if (!stopped(state,state.lastStopMs)) {
    state.quietMs = null;
    return result(state);
  }
  state.quietMs ??= state.lastMs;
  if (state.lastMs - state.quietMs < 8000) return result(state);
  state.lastStoppedMs = state.lastMs;
  state.startedMs = null;
  if (state.manualConflict || state.needsRecovery) return recover(state,state.latch || state.reason);
  const observed = read(state,'setCurrent',state.lastStopMs);
  if (observed === null) return result(state);
  if (observed !== state.desiredA) return manual(state,'EXTERNAL_CURRENT');
  if (observed === state.record.baselineA) return clear(state,state.reason);
  const max = read(state,'maxCurrent',state.lastStopMs);
  if (max === null) return result(state);
  if (max < state.record.baselineA) return recover(state,'RESTORE_LIMIT_CHANGED');
  change(state,'RESTORING',state.reason);
  return write(state,'setCurrent',state.record.baselineA);
}

function saved(state, event, block) {
  if (state.lastMs - state.since >= 12000) return recover(state,'JOURNAL_SAVE_NOT_CONFIRMED');
  const current = read(state,'setCurrent');
  if (current !== null && current !== state.record.baselineA) {
    state.manualConflict = true;
    state.latch = 'EXTERNAL_CURRENT';
  }
  if ([1,2].includes(read(state,'mode')) || read(state,'startStop') === 1) {
    state.manualConflict = true;
    state.latch = read(state,'startStop') === 1 ? 'EXTERNAL_START' : 'EXTERNAL_MODE';
  }
  state.cancel ||= state.latch || block || (!ready(state) && 'VEHICLE_NOT_CONNECTED_AND_STOPPED');
  if (event.type !== 'JOURNAL_OK') return result(state);
  if (state.manualConflict) return manual(state,state.latch);
  if (state.cancel) {
    if ((ready(state) || (state.connected === false && stopped(state))) &&
        current === state.record.baselineA) return clear(state,state.cancel);
    return recover(state,state.cancel);
  }
  state.desiredA = state.plan.currentA;
  return state.desiredA === current ? start(state) : setCurrent(state,'SETTING_CURRENT',state.desiredA);
}

function active(state, block) {
  const beforeStart = state.phase === 'SETTING_CURRENT';
  const adjusting = state.phase === 'ADJUSTING';
  const waitingCurrent = beforeStart || adjusting;
  const current = read(state,'setCurrent');
  const bit = read(state,'startStop',state.startedMs ?? -1);
  const status = read(state,'status',state.startedMs ?? -1);
  if ([1,2].includes(state.samples.mode?.value)) return manual(state,'EXTERNAL_MODE');
  if (beforeStart && bit === 1) return manual(state,'EXTERNAL_START');
  if (!beforeStart && state.startSeen && bit === 0) {
    // A disconnect may deliver its stopped bit first. A genuine manual stop
    // stays latched unless a matching physical unplug follows with fresh proof.
    state.unplugAfterStopUntil = state.enabled ? state.lastMs + 12000 : null;
    return manual(state,'EXTERNAL_STOP');
  }
  if (bit === 1) state.startSeen = true;
  if (current !== null && current !== state.desiredA && !(waitingCurrent && current === state.previousA)) {
    state.manualConflict = true;
    state.latch = 'EXTERNAL_CURRENT';
    return beforeStart ? manual(state,state.latch) : beginStop(state,state.latch,true);
  }
  const settling = state.lastMs < state.settleUntilMs;
  if (!beforeStart && read(state,'evCurrent') > Math.max(state.desiredA,settling ? state.previousA : 0) + 0.5) {
    return beginStop(state,'CURRENT_ABOVE_SETPOINT',true);
  }
  if (block) return beginStop(state,block);
  if (beforeStart && !ready(state)) return beginStop(state,'VEHICLE_NOT_CONNECTED_AND_STOPPED',true);
  if (!beforeStart && (state.phase === 'STARTING' ? status !== null && ![1,2,6,21].includes(status) :
      status !== 2)) return beginStop(state,'WALLBOX_STATUS',true);
  if (waitingCurrent) {
    if (state.lastMs - state.since >= 12000) return beginStop(state,'CURRENT_NOT_CONFIRMED',true);
    if (state.plan.currentA < state.desiredA && read(state,'setCurrent',state.since) !== state.desiredA) {
      return beginStop(state,'GRID_LIMIT');
    }
    if (read(state,'setCurrent',state.since) !== state.desiredA) return result(state);
    if (state.plan.currentA < state.desiredA) return setCurrent(state,state.phase,state.plan.currentA);
    if (beforeStart) return start(state);
    change(state,'RUNNING','CHARGING_CONFIRMED');
    return result(state);
  }
  if (state.phase === 'STARTING') {
    if (state.lastMs - state.since >= 20000) return beginStop(state,'CHARGING_NOT_CONFIRMED',true);
    if (state.plan.currentA < state.desiredA) return beginStop(state,'GRID_LIMIT');
    if (bit === 1 && status === 2 && read(state,'evCurrent',state.startedMs) > 0.25 &&
        read(state,'evPower',state.startedMs) > 50) change(state,'RUNNING','CHARGING_CONFIRMED');
    return result(state);
  }
  // Asynchronous power and current samples can temporarily exaggerate available headroom after a reduction.
  if (settling && state.plan.currentA > state.desiredA) return result(state);
  if (state.plan.currentA !== state.desiredA) return setCurrent(state,'ADJUSTING',state.plan.currentA);
  return result(state);
}

function clockFault(previous, now) {
  const state = { ...previous, lastMs: time(now) ? now : previous.lastMs, samples: {}, plan: null, snapshot: null,
    enabled: false, latch: 'CLOCK_CHANGED', session: null, windowMs: null };
  if (state.phase === 'BOOTING') return result(state);
  if (state.startedMs !== null && ['STARTING','RUNNING','ADJUSTING'].includes(state.phase) &&
      previous.samples.mode?.value === 0) return beginStop(state,'CLOCK_CHANGED',true);
  return recover(state,'CLOCK_CHANGED');
}

/** Pure transition. Runtime alone supplies correlated exact journal acknowledgements and receive times. */
export function transitionTeslaAuto(previous,event,config,nowMs) {
  if (!time(nowMs) || nowMs < previous.lastMs) return clockFault(previous,nowMs);
  const state = { ...previous, lastMs: nowMs, session: previous.session && {...previous.session} };
  const type = event?.type;
  // Runtime may bundle a source refresh with its direct sample, command or IO acknowledgement.
  // Apply both before deciding on any action so new observations cannot be lost.
  if (type === 'SNAPSHOT' || event && Object.hasOwn(event,'snapshot')) {
    const snapshot = event.snapshot;
    state.snapshot = validConnection(snapshot,nowMs) && (state.snapshotAt === null || snapshot.observedAtMs >= state.snapshotAt) &&
      !(snapshot.soc?.observedAtMs > snapshot.observedAtMs) && !(snapshot.tariff?.fetchedAtMs > snapshot.observedAtMs)
      ? snapshot : null;
    if (state.snapshot) state.snapshotAt = state.snapshot.observedAtMs;
    observeConnection(state);
  }
  if (type === 'SAMPLE' && AUTO_SAMPLES.includes(event.key)) {
    const value = validSample(event.key,event.value) ? event.value : null;
    if (state.startedMs !== null && value !== null && ['evCurrent','evPower'].includes(event.key)) {
      const current = event.key === 'evCurrent';
      const reference = current ? 'loadReferenceA' : 'loadReferenceW';
      const noise = current ? EV_NOISE_A : EV_NOISE_W;
      // Compare to the fixed band center, so successive small steps cannot hide a ramp.
      if (state[reference] === null || Math.abs(value - state[reference]) > noise) {
        state[reference] = value;
        state.loadChangedMs = nowMs;
      }
    }
    state.samples = {...state.samples,[event.key]:{value,atMs:nowMs}};
    if (event.key === 'evSessionEnergy' && state.session) checkMeter(state,value);
  }
  const directUnplug = type === 'SAMPLE' && event.key === 'status' && event.value === 0;
  if (time(event?.unplugAt) || directUnplug) {
    state.unplugAt = Math.max(state.unplugAt ?? 0,event.unplugAt ?? nowMs);
    state.connected = false;
    state.plugAt = null;
    state.windowMs = null;
    state.session = null;
    state.plan = null;
    if (!state.needsRecovery && !state.manualConflict) state.latch = null;
  }
  if (state.phase === 'BOOTING') {
    if (type !== 'BOOT_RESULT') return result(state);
    if (event.valid !== true) return recover(state,'JOURNAL_INVALID');
    if (event.record === null) {
      change(state,'IDLE','DISABLED');
      return result(state);
    }
    if (event.record?.schema !== 1 || !baseline(event.record.baselineA) || Object.keys(event.record).length !== 2) {
      return recover(state,'JOURNAL_INVALID');
    }
    state.record = {schema:1,baselineA:event.record.baselineA};
    return recover(state,'PENDING_JOURNAL');
  }
  if (state.phase === 'RECOVERY') {
    if (type === 'IO_ERROR' || (type === 'COMMAND' && event.action !== 'ENABLE') ||
        (type === 'SAMPLE' && ((event.key === 'mode' && event.value !== 0) ||
          (event.key === 'setCurrent' && event.value !== state.desiredA) ||
          (event.key === 'startStop' && event.value !== 0)))) state.unplugAfterStopUntil = null;
    if (state.reason === 'EXTERNAL_STOP' && state.unplugAfterStopUntil > nowMs && state.connected === false &&
        read(state,'mode') === 0 && read(state,'startStop') === 0 &&
        read(state,'setCurrent') === state.desiredA && state.record && validAutoConfig(config)) {
      state.unplugAfterStopUntil = null;
      state.enabled = true;
      state.manualConflict = false;
      state.latch = null;
      return beginStop(state,'WAITING_FOR_PLUG');
    }
    if (type === 'IO_ERROR') {
      state.since = nowMs;
      return result(state);
    }
    if (type === 'ACK_RECOVERY' && event.emptyJournal === true && !state.record &&
        state.reason === 'IO_ERROR' && stopped(state,state.since) &&
        AUTO_SAMPLES.every(key => read(state,key,state.since) !== null)) {
      change(state,'IDLE','DISABLED');
      state.session = null;
      state.windowMs = null;
      return result(state);
    }
    if (type === 'ACK_RECOVERY' && state.record && stopped(state,state.since) &&
        read(state,'setCurrent',state.since) === state.record.baselineA) return clear(state,'RECOVERY_CONFIRMED');
    return result(state);
  }

  const command = type === 'COMMAND' ? event.action : null;
  if (command === 'STOP' || command === 'DISABLE' || !validAutoConfig(config)) state.enabled = false;
  if (command === 'ENABLE' && state.phase === 'IDLE' && validAutoConfig(config) && !state.manualConflict &&
      !['ENERGY_METER_FAULT','ENERGY_METER_STALLED','PLUG_CONTINUITY_LOST'].includes(state.latch)) {
    if (!state.enabled || state.latch === 'TARGET_REACHED' || state.reason === 'DEADLINE_PASSED') {
      if (validConnection(state.snapshot,nowMs) && state.connected) {
        state.session = null;
        state.windowMs = nowMs;
      }
      state.latch = null;
      state.enabled = true;
      state.enabledAt = nowMs;
    }
  }
  if (type === 'IO_ERROR') {
    if (state.phase === 'STOPPING') {
      state.needsRecovery = true;
      state.quietMs = null;
      state.samples = {};
      return result(state);
    }
    if (['STARTING','RUNNING','ADJUSTING'].includes(state.phase)) return beginStop(state,'IO_ERROR',true);
    return recover(state,'IO_ERROR');
  }

  let block = evaluate(state,config);
  if ((time(event?.unplugAt) || directUnplug || state.connected === false) &&
      ['STARTING','ADJUSTING','RUNNING','SETTING_CURRENT'].includes(state.phase)) {
    if (event.unsentCurrent === state.desiredA && baseline(state.previousA)) state.desiredA = state.previousA;
    return beginStop(state,'WAITING_FOR_PLUG');
  }
  if (!state.enabled) block = !validAutoConfig(config) ? 'LIVE_DISABLED_OR_LIMITS_INVALID' : 'DISABLED';
  if (state.phase === 'CLEARING') {
    if (nowMs - state.since >= 12000) return recover(state,'JOURNAL_CLEAR_NOT_CONFIRMED');
    if (type === 'JOURNAL_OK') {
      state.record = null;
      state.startedMs = null;
      state.desiredA = null;
      change(state,'IDLE',state.latch || block || 'WAITING_FOR_SLOT');
    }
    return result(state);
  }
  if (state.phase === 'RESTORING') {
    if (!stopped(state) || (read(state,'maxCurrent') ?? 0) < state.record.baselineA) return recover(state,'RESTORE_UNSAFE');
    if (nowMs - state.since >= 12000) return recover(state,'RESTORE_NOT_CONFIRMED');
    const observed = read(state,'setCurrent',state.since);
    if (observed === state.record.baselineA) return clear(state,state.reason);
    if (observed !== null && observed !== state.desiredA) return manual(state,'EXTERNAL_CURRENT');
    return result(state);
  }
  if (state.phase === 'STOPPING') return waitStop(state,event);
  if (state.phase === 'SAVING') return saved(state,event,block);
  if (state.phase !== 'IDLE') return active(state,block);
  if (!block && read(state,'setCurrent') > read(state,'maxCurrent')) block = 'RESTORE_LIMIT_CHANGED';
  if (!block && !ready(state)) block = 'VEHICLE_NOT_CONNECTED_AND_STOPPED';
  if (!block && state.lastStoppedMs !== null && nowMs - state.lastStoppedMs < 30000) block = 'COOLDOWN';
  if (block) {
    state.reason = state.latch || block;
    return result(state);
  }
  state.record = {schema:1,baselineA:read(state,'setCurrent')};
  state.cancel = null;
  state.needsRecovery = false;
  change(state,'SAVING','SAVING_BASELINE');
  return result(state,{kind:'save',record:{...state.record}});
}
