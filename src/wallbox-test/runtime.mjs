import { createWallboxState, transitionWallbox, WALLBOX_SAMPLES, WALLBOX_PHASE_POWER_SAMPLES } from './controller.mjs';
import { encodeWallboxSlot, readShadowPrice, selectWallboxJournal, WALLBOX_PRICE_TOPIC } from './sources.mjs';

const WALLBOX_JOURNAL_PREFIX = '/data/home/nodered/.node-red/ess-wallbox-test';
const WALLBOX_IO_TIMEOUT_MS = 5_000;
const WALLBOX_LOCAL_EVENTS = ['TICK', 'ARM', 'START', 'STOP', 'ACK_RECOVERY', 'IO_ERROR'];

function wallboxFileMessage(io, stage, slot) {
  return { filename: `${WALLBOX_JOURNAL_PREFIX}-${slot}.json`, wallboxIo: { token: io.token, stage, slot } };
}

function nextWallboxIo(rt, nowMs, stage) {
  return { token: `${rt.generation}:${++rt.serial}`, startedAtMs: nowMs, stage };
}

function wallboxFileEvent(rt, message, outputs) {
  const io = rt.io;
  const envelope = message.wallboxIo;
  if (!io || io.failed || envelope?.token !== io.token || envelope.stage !== io.stage ||
      !['a', 'b'].includes(envelope.slot) ||
      message.filename !== wallboxFileMessage(io, io.stage, envelope.slot).filename) return null;

  if (io.stage === 'boot') {
    if (Object.hasOwn(io.slots, envelope.slot)) return null;
    io.slots[envelope.slot] = message.error?.code === 'ENOENT' ? null :
      !message.error && Buffer.isBuffer(message.payload) ? message.payload : undefined;
    if (Object.keys(io.slots).length < 2) return null;
    rt.io = null;
    rt.journal = selectWallboxJournal(io.slots.a, io.slots.b);
    return { type: 'BOOT_RESULT', valid: rt.journal.valid, record: rt.journal.record ?? null };
  }

  if (envelope.slot !== io.slot) return null;
  if (message.error) {
    io.failed = true;
    return { type: 'IO_ERROR' };
  }
  if (io.stage === 'write') {
    io.stage = 'readback';
    outputs[0] = wallboxFileMessage(io, io.stage, io.slot);
    return null;
  }
  if (!Buffer.isBuffer(message.payload) || !message.payload.equals(Buffer.from(io.bytes))) {
    io.failed = true;
    return { type: 'IO_ERROR' };
  }
  rt.io = null;
  rt.journal = { valid: true, record: io.record, sequence: io.sequence, slot: io.slot };
  return { type: 'JOURNAL_OK' };
}

function wallboxIncomingEvent(rt, message, outputs, nowMs) {
  if (message.topic === 'SAMPLE' && WALLBOX_PHASE_POWER_SAMPLES.includes(message.key)) {
    return { type: 'SAMPLE', key: message.key, value: message.value };
  }
  const io = rt.io;
  if (io && !io.failed && (nowMs < io.startedAtMs || nowMs - io.startedAtMs > WALLBOX_IO_TIMEOUT_MS)) {
    io.failed = true;
    return io.stage === 'boot' ? { type: 'BOOT_RESULT', valid: false, record: null } : { type: 'IO_ERROR' };
  }
  if (Object.hasOwn(message, 'wallboxIo')) return wallboxFileEvent(rt, message, outputs);
  if (!rt.journal?.valid && rt.state.phase === 'BOOTING') return null;
  if (message.error) return { type: 'IO_ERROR' };
  if (message.topic === WALLBOX_PRICE_TOPIC) {
    return { type: 'PRICE', price: readShadowPrice(message, nowMs) };
  }
  if (message.topic === 'SAMPLE' && WALLBOX_SAMPLES.includes(message.key)) {
    return { type: 'SAMPLE', key: message.key, value: message.value };
  }
  if (!WALLBOX_LOCAL_EVENTS.includes(message.topic)) return null;
  if (message.topic === 'ACK_RECOVERY' && (rt.io || !rt.journal?.valid)) return null;
  return { type: message.topic };
}

function wallboxRouteAction(rt, action, outputs, nowMs) {
  if (action.kind === 'write') {
    if (!rt.journal?.valid || !rt.journal.record) return false;
    if (action.field === 'setCurrent' && [6, rt.journal.record.baselineA].includes(action.value)) {
      outputs[2] = { payload: action.value };
      return true;
    }
    if (action.field === 'startStop' && [0, 1].includes(action.value)) {
      outputs[3] = { payload: action.value };
      return true;
    }
    return false;
  }

  if (rt.io || !rt.journal?.valid) return false;
  const saving = action.kind === 'save' && rt.journal.record === null;
  const clearing = action.kind === 'clear' && rt.journal.record !== null;
  if (!saving && !clearing) return false;
  const record = saving ? action.record : null;
  const sequence = rt.journal.sequence + 1;
  const slot = rt.journal.slot === 'a' ? 'b' : 'a';
  const bytes = encodeWallboxSlot(sequence, record);
  if (!bytes) return false;
  const io = { ...nextWallboxIo(rt, nowMs, 'write'), slot, sequence, record, bytes };
  rt.io = io;
  outputs[1] = { ...wallboxFileMessage(io, io.stage, slot), payload: bytes };
  return true;
}

export function handleWallboxMessage(message, context, node, config, nowMs) {
  const outputs = [null, null, null, null, null];
  let rt = context.get('wallboxRuntime');
  if (!rt) {
    const generation = (context.get('wallboxGeneration') || 0) + 1;
    context.set('wallboxGeneration', generation);
    rt = { generation, serial: 0, io: null, journal: null, state: createWallboxState(), lastStatus: null,
      lastLimitTrip: null };
    rt.io = { ...nextWallboxIo(rt, nowMs, 'boot'), slots: {} };
    outputs[0] = ['a', 'b'].map(slot => wallboxFileMessage(rt.io, 'boot', slot));
  } else {
    const event = wallboxIncomingEvent(rt, message, outputs, nowMs);
    if (event) {
      const result = transitionWallbox(rt.state, event, config, nowMs);
      rt.state = result.state;
      if (result.action && !wallboxRouteAction(rt, result.action, outputs, nowMs)) {
        const rejected = transitionWallbox(rt.state, { type: 'IO_ERROR' }, config, nowMs);
        rt.state = rejected.state;
        if (rejected.action?.kind === 'write' && rejected.action.field === 'startStop' &&
            rejected.action.value === 0) wallboxRouteAction(rt, rejected.action, outputs, nowMs);
      }
    }
  }

  const { phase, reason, limitTrip } = rt.state;
  const status = `${phase}: ${reason}`;
  if (status !== rt.lastStatus || limitTrip !== rt.lastLimitTrip) {
    const fill = phase === 'RECOVERY' ? 'red' : phase === 'RUNNING' ? 'green' : 'blue';
    node.status({ fill, shape: 'dot', text: status });
    const payload = { phase, reason, baseline_current_a: rt.state.record?.baselineA ?? null };
    if (limitTrip) {
      payload.limit_trip = { ...limitTrip };
      if (limitTrip.phase_power_w) {
        payload.limit_trip.phase_power_w = { ...limitTrip.phase_power_w };
        payload.limit_trip.power_sample_age_ms = { ...limitTrip.power_sample_age_ms };
      }
    }
    outputs[4] = { payload };
    rt.lastStatus = status;
    rt.lastLimitTrip = limitTrip;
  }
  context.set('wallboxRuntime', rt);
  return outputs;
}
