export const PRICE_SETTINGS_STATE_TOPIC = 'ess_control/cerbo/settings/state';
export const PRICE_SETTINGS_COMMAND_TOPICS = Object.freeze({
  'ess_control/cerbo/settings/ev_max_price_ct_per_kwh/set': 'evMaxPriceEurPerKwh',
  'ess_control/cerbo/settings/house_battery_max_price_ct_per_kwh/set': 'houseBatteryMaxPriceEurPerKwh',
  'ess_control/cerbo/settings/ev_fallback_enabled/set': 'evFallbackEnabled',
  'ess_control/cerbo/settings/ev_fallback_hours/set': 'evFallbackHours',
  'ess_control/cerbo/settings/ev_fallback_target_soc/set': 'evFallbackTargetSoc',
  'ess_control/cerbo/settings/ev_fallback_usable_capacity_kwh/set': 'evFallbackUsableCapacityKwh',
});
export const EV_FALLBACK_DEFAULTS = Object.freeze({
  evFallbackEnabled: false, evFallbackHours: 6, evFallbackTargetSoc: 50, evFallbackUsableCapacityKwh: 0,
});

const FILE_PREFIX = '/data/home/nodered/.node-red/ess-shadow-price-settings';
const IO_TIMEOUT_MS = 5_000;
const REPUBLISH_MS = 30_000;
const MAX_QUEUED_PATCHES = 16;
const WRITE_FENCE_KEY = 'essShadowPriceSettingsFence';
const finite = value => typeof value === 'number' && Number.isFinite(value);
const validPrice = value => finite(value) && value >= -1 && value <= 2;
const stamp = value => Number.isSafeInteger(value) && value >= 0;
const integerIn = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
const validPriceCaps = values => values !== null && typeof values === 'object' &&
  validPrice(values.evMaxPriceEurPerKwh) &&
  (values.houseBatteryMaxPriceEurPerKwh === null || validPrice(values.houseBatteryMaxPriceEurPerKwh));
const copyPriceCaps = values => ({ evMaxPriceEurPerKwh: values.evMaxPriceEurPerKwh,
  houseBatteryMaxPriceEurPerKwh: values.houseBatteryMaxPriceEurPerKwh });
const validValues = values => validPriceCaps(values) && typeof values.evFallbackEnabled === 'boolean' &&
  integerIn(values.evFallbackHours, 1, 24) && integerIn(values.evFallbackTargetSoc, 1, 100) &&
  integerIn(values.evFallbackUsableCapacityKwh, 0, 200);
const copyValues = values => ({ ...copyPriceCaps(values), evFallbackEnabled: values.evFallbackEnabled,
  evFallbackHours: values.evFallbackHours, evFallbackTargetSoc: values.evFallbackTargetSoc,
  evFallbackUsableCapacityKwh: values.evFallbackUsableCapacityKwh });
export const EMPTY_PRICE_SETTINGS = Object.freeze({ ready: false, evMaxPriceEurPerKwh: null,
  houseBatteryMaxPriceEurPerKwh: null, evFallbackEnabled: null, evFallbackHours: null,
  evFallbackTargetSoc: null, evFallbackUsableCapacityKwh: null });

/** Commands are explicit, typed scalars, independent of display/EV plan availability. */
export function parsePriceSettingsCommand(message) {
  if (!message || message.retain === true || !Object.hasOwn(PRICE_SETTINGS_COMMAND_TOPICS, message.topic)) return null;
  let value = message.payload;
  if (Buffer.isBuffer(value)) {
    if (value.length > 128) return null;
    value = value.toString('utf8');
  }
  if (typeof value === 'string') {
    if (value.length > 128) return null;
    try { value = JSON.parse(value); } catch { return null; }
  }
  const key = PRICE_SETTINGS_COMMAND_TOPICS[message.topic];
  switch (key) {
    case 'evFallbackEnabled': return typeof value === 'boolean' ? { key, value } : null;
    case 'evFallbackHours': return integerIn(value, 1, 24) ? { key, value } : null;
    case 'evFallbackTargetSoc': return integerIn(value, 1, 100) ? { key, value } : null;
    case 'evFallbackUsableCapacityKwh': return integerIn(value, 0, 200) ? { key, value } : null;
  }
  if (!finite(value) || value < -100 || value > 200 ||
      Math.abs(value * 10 - Math.round(value * 10)) > 1e-9) return null;
  return { key, value: Math.round(value * 10) / 1000 };
}

export function encodePriceSettingsSlot(sequence, values) {
  if (!Number.isSafeInteger(sequence) || sequence < 1 || !validValues(values)) return null;
  return `${JSON.stringify({ schema_version: 2, sequence, ...copyValues(values) })}\n`;
}

function decodeSlot(raw, slot) {
  if (raw === null) return { missing: true };
  if (Buffer.isBuffer(raw)) raw = raw.toString('utf8');
  if (typeof raw !== 'string' || raw.length > 512) return null;
  try {
    const record = JSON.parse(raw);
    if (!record || !Number.isSafeInteger(record.sequence) || record.sequence < 1 ||
        record.sequence % 2 !== (slot === 'a' ? 1 : 0)) return null;
    const { schema_version: version, sequence } = record;
    if (version === 1 && validPriceCaps(record)) {
      // Existing slots retain their exact original canonical encoding.
      const old = { schema_version: 1, sequence, ...copyPriceCaps(record) };
      if (raw !== `${JSON.stringify(old)}\n`) return null;
      return { version, sequence, slot, values: { ...copyPriceCaps(record), ...EV_FALLBACK_DEFAULTS } };
    }
    if (version !== 2 || raw !== encodePriceSettingsSlot(sequence, record)) return null;
    return { version, sequence, slot, values: copyValues(record) };
  } catch { return null; }
}

/** A bad or missing successor can contain a stricter setting; never silently revert it. */
export function selectPriceSettingsSlots(a, b) {
  const slots = [decodeSlot(a, 'a'), decodeSlot(b, 'b')];
  if (slots.includes(null)) return { valid: false };
  const records = slots.filter(slot => !slot.missing).sort((left, right) => left.sequence - right.sequence);
  if (records.length === 0) return { valid: true, sequence: 0, slot: null, values: null };
  if (records.length !== 2) return { valid: false };
  const [older, newer] = records;
  if (newer.sequence !== older.sequence + 1 || newer.version < older.version) return { valid: false };
  return { valid: true, sequence: newer.sequence, slot: newer.slot, values: newer.values };
}

function fileMessage(io, stage, slot) {
  return { filename: `${FILE_PREFIX}-${slot}.json`, priceSettingsIo: { token: io.token, stage, slot } };
}

function ioRequest(rt, stage, nowMs) {
  return { token: `${rt.generation}:${++rt.serial}`, stage, startedAtMs: nowMs };
}

function settleWriteFence(message, flow) {
  const fence = flow.get(WRITE_FENCE_KEY);
  const envelope = message.priceSettingsIo;
  if (!fence || envelope?.stage !== 'write' || envelope.token !== fence.token ||
      envelope.slot !== fence.slot || message.filename !== fence.filename) return false;
  flow.set(WRITE_FENCE_KEY, null);
  return true;
}

function project(rt, flow, outputs) {
  const next = rt.ready ? { ready: true, ...copyValues(rt.values) } : { ...EMPTY_PRICE_SETTINGS };
  if (JSON.stringify(flow.get('essShadowPriceSettings')) === JSON.stringify(next)) return;
  flow.set('essShadowPriceSettings', next);
  outputs[3] = { topic: 'TICK' };
}

function stateMessage(rt, outputs, nowMs) {
  // Convert only the display copy; persisted and planner values retain their precision.
  const ct = value => value === null ? null : Number((value * 100).toPrecision(15));
  const values = rt.ready ? rt.values : EMPTY_PRICE_SETTINGS;
  outputs[2] = { topic: PRICE_SETTINGS_STATE_TOPIC, qos: 1, retain: true,
    payload: JSON.stringify({ schema_version: 1, ready: rt.ready,
      ev_max_price_ct_per_kwh: ct(values.evMaxPriceEurPerKwh),
      house_battery_max_price_ct_per_kwh: ct(values.houseBatteryMaxPriceEurPerKwh),
      ev_fallback_enabled: values.evFallbackEnabled,
      ev_fallback_hours: values.evFallbackHours,
      ev_fallback_target_soc: values.evFallbackTargetSoc,
      ev_fallback_usable_capacity_kwh: values.evFallbackUsableCapacityKwh }) };
  rt.lastPublishedMs = nowMs;
}

function fault(rt, flow, outputs, nowMs, code) {
  rt.locked = true;
  rt.ready = false;
  rt.queue = [];
  rt.code = code;
  project(rt, flow, outputs);
  stateMessage(rt, outputs, nowMs);
}

function accept(rt, values, flow, outputs, nowMs) {
  rt.values = copyValues(values);
  rt.ready = true;
  rt.code = 'PRICE_SETTINGS_READY';
  project(rt, flow, outputs);
  stateMessage(rt, outputs, nowMs);
}

function writeValues(rt, values, outputs, nowMs, bootstrapStep = 0) {
  const sequence = rt.sequence + 1;
  const bytes = encodePriceSettingsSlot(sequence, values);
  if (!bytes) return false;
  const slot = rt.slot === 'a' ? 'b' : 'a';
  rt.io = { ...ioRequest(rt, 'write', nowMs), slot, values, sequence, bytes, bootstrapStep };
  outputs[1] = { ...fileMessage(rt.io, 'write', slot), payload: bytes };
  rt.code = 'PRICE_SETTINGS_SAVING';
  return true;
}

function startWrite(rt, patch, outputs, nowMs) {
  return writeValues(rt, { ...rt.values, [patch.key]: patch.value }, outputs, nowMs);
}

function bootstrap(rt, outputs, nowMs) {
  return writeValues(rt, copyValues(rt.defaults), outputs, nowMs, 1);
}

function processQueue(rt, outputs, nowMs) {
  while (rt.queue.length > 0) {
    const patch = rt.queue.shift();
    if (rt.values[patch.key] !== patch.value) return startWrite(rt, patch, outputs, nowMs);
  }
  return true;
}

function fileResult(rt, message, flow, outputs, nowMs) {
  const io = rt.io;
  const envelope = message.priceSettingsIo;
  if (!io || envelope?.token !== io.token || envelope.stage !== io.stage ||
      !['a', 'b'].includes(envelope.slot) ||
      message.filename !== fileMessage(io, io.stage, envelope.slot).filename) return;

  if (io.stage === 'boot') {
    if (Object.hasOwn(io.slots, envelope.slot)) return;
    io.slots[envelope.slot] = message.error?.code === 'ENOENT' ? null :
      !message.error && Buffer.isBuffer(message.payload) ? message.payload : undefined;
    if (Object.keys(io.slots).length !== 2) return;
    const selected = selectPriceSettingsSlots(io.slots.a, io.slots.b);
    rt.io = null;
    if (!selected.valid) return fault(rt, flow, outputs, nowMs, 'PRICE_SETTINGS_STORAGE_INVALID');
    rt.loaded = true;
    rt.sequence = selected.sequence;
    rt.slot = selected.slot;
    if (selected.values) return accept(rt, selected.values, flow, outputs, nowMs);
    if (validValues(rt.defaults)) {
      if (!bootstrap(rt, outputs, nowMs)) fault(rt, flow, outputs, nowMs, 'PRICE_SETTINGS_STORAGE_INVALID');
      return;
    }
    rt.code = 'PRICE_SETTINGS_DEFAULTS_INVALID';
    return stateMessage(rt, outputs, nowMs);
  }

  if (envelope.slot !== io.slot) return;
  if (message.error) return fault(rt, flow, outputs, nowMs, 'PRICE_SETTINGS_IO_ERROR');
  if (io.stage === 'write') {
    io.stage = 'readback';
    outputs[0] = fileMessage(io, 'readback', io.slot);
    return;
  }
  if (!Buffer.isBuffer(message.payload) || !message.payload.equals(Buffer.from(io.bytes))) {
    return fault(rt, flow, outputs, nowMs, 'PRICE_SETTINGS_READBACK_INVALID');
  }
  rt.io = null;
  rt.sequence = io.sequence;
  rt.slot = io.slot;
  if (io.bootstrapStep === 1) {
    if (!writeValues(rt, io.values, outputs, nowMs, 2)) {
      fault(rt, flow, outputs, nowMs, 'PRICE_SETTINGS_STORAGE_INVALID');
    }
    return;
  }
  accept(rt, io.values, flow, outputs, nowMs);
  if (!processQueue(rt, outputs, nowMs)) fault(rt, flow, outputs, nowMs, 'PRICE_SETTINGS_STORAGE_INVALID');
}

function updateDefaults(rt, message, flow, outputs, nowMs) {
  rt.defaults = validValues(message.defaults) ? copyValues(message.defaults) : null;
  rt.defaultsReceived = true;
  if (!rt.loaded && !rt.io) {
    if (flow.get(WRITE_FENCE_KEY)) {
      rt.code = 'PRICE_SETTINGS_WAITING_FOR_PRIOR_WRITE';
      return;
    }
    rt.io = { ...ioRequest(rt, 'boot', nowMs), slots: {} };
    outputs[0] = ['a', 'b'].map(slot => fileMessage(rt.io, 'boot', slot));
  } else if (rt.loaded && rt.sequence === 0 && !rt.io) {
    if (rt.defaults) {
      if (!rt.ready || JSON.stringify(rt.values) !== JSON.stringify(rt.defaults)) {
        if (!bootstrap(rt, outputs, nowMs)) fault(rt, flow, outputs, nowMs, 'PRICE_SETTINGS_STORAGE_INVALID');
      }
    } else if (rt.ready) {
      rt.ready = false;
      rt.code = 'PRICE_SETTINGS_DEFAULTS_INVALID';
      project(rt, flow, outputs);
      stateMessage(rt, outputs, nowMs);
    }
  }
}

function command(rt, message, flow, outputs, nowMs) {
  const patch = parsePriceSettingsCommand(message);
  if (!patch || !rt.ready) {
    rt.code = patch ? 'PRICE_SETTINGS_NOT_READY' : 'PRICE_SETTINGS_COMMAND_INVALID';
    stateMessage(rt, outputs, nowMs);
    return;
  }
  const effective = { ...(rt.io?.values ?? rt.values) };
  for (const queued of rt.queue) effective[queued.key] = queued.value;
  if (effective[patch.key] === patch.value) {
    stateMessage(rt, outputs, nowMs);
    return;
  }
  if (rt.io) {
    if (rt.queue.length < MAX_QUEUED_PATCHES) rt.queue.push(patch);
    else {
      rt.code = 'PRICE_SETTINGS_QUEUE_FULL';
      stateMessage(rt, outputs, nowMs);
    }
  } else if (!startWrite(rt, patch, outputs, nowMs)) {
    fault(rt, flow, outputs, nowMs, 'PRICE_SETTINGS_STORAGE_INVALID');
  }
}

/** Five fixed outputs, with every MQTT acknowledgement projected from committed values. */
export function handlePriceSettingsMessage(message, context, flow, node, nowMs) {
  const outputs = [null, null, null, null, null];
  let rt = context.get('priceSettingsRuntime');
  if (!rt) {
    const generation = (context.get('priceSettingsGeneration') || 0) + 1;
    context.set('priceSettingsGeneration', generation);
    rt = { generation, serial: 0, ready: false, locked: false, loaded: false,
      values: null, defaults: null, defaultsReceived: false, sequence: 0, slot: null, queue: [], io: null,
      lastNowMs: null, lastPublishedMs: null, lastStatus: null, code: 'PRICE_SETTINGS_LOADING' };
    // A defaults-to-settings feedback route must never schedule another tick at startup.
    flow.set('essShadowPriceSettings', { ...EMPTY_PRICE_SETTINGS });
  }

  const priorWriteSettled = settleWriteFence(message, flow);
  if (!stamp(nowMs) || (rt.lastNowMs !== null && nowMs < rt.lastNowMs)) {
    fault(rt, flow, outputs, nowMs, 'PRICE_SETTINGS_CLOCK_INVALID');
  } else if (rt.io && !rt.locked && nowMs - rt.io.startedAtMs > IO_TIMEOUT_MS) {
    fault(rt, flow, outputs, nowMs, 'PRICE_SETTINGS_IO_TIMEOUT');
  } else if (!rt.locked) {
    if (Object.hasOwn(message, 'priceSettingsIo')) fileResult(rt, message, flow, outputs, nowMs);
    else if (message.topic === 'IO_ERROR' || message.error) fault(rt, flow, outputs, nowMs, 'PRICE_SETTINGS_IO_ERROR');
    else if (message.topic === 'LOCAL_PRICE_DEFAULTS') updateDefaults(rt, message, flow, outputs, nowMs);
    else if (Object.hasOwn(PRICE_SETTINGS_COMMAND_TOPICS, message.topic)) command(rt, message, flow, outputs, nowMs);
  }
  if (priorWriteSettled && !rt.locked && !rt.loaded && !rt.io && rt.defaultsReceived) {
    updateDefaults(rt, { defaults: rt.defaults }, flow, outputs, nowMs);
  }
  if (outputs[1]) {
    if (flow.get(WRITE_FENCE_KEY)) {
      outputs[1] = null;
      fault(rt, flow, outputs, nowMs, 'PRICE_SETTINGS_WRITE_CONFLICT');
    } else {
      flow.set(WRITE_FENCE_KEY, { token: outputs[1].priceSettingsIo.token,
        slot: outputs[1].priceSettingsIo.slot, filename: outputs[1].filename });
    }
  }
  rt.lastNowMs = nowMs;
  if (message.topic === 'TICK' && (rt.lastPublishedMs === null || nowMs - rt.lastPublishedMs >= REPUBLISH_MS)) {
    stateMessage(rt, outputs, nowMs);
  }
  if (rt.code !== rt.lastStatus) {
    node.status({ fill: rt.locked ? 'red' : rt.ready ? 'green' : 'blue', shape: 'dot', text: rt.code });
    outputs[4] = { payload: { code: rt.code } };
    rt.lastStatus = rt.code;
  }
  context.set('priceSettingsRuntime', rt);
  return outputs;
}
