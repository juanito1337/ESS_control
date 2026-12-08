import { AUTO_SAMPLES, createTeslaAutoState, transitionTeslaAuto } from './controller.mjs';
import { validAutoConfig } from './planner.mjs';
import { AUTO_COMMAND_TOPIC, AUTO_SNAPSHOT_FAULT_KEY, AUTO_UNPLUG_KEY, AUTO_STATUS_TOPIC, AUTO_WRITER_KEY,
  autoShortTestActive, autoSnapshotFresh, readAutoCommand, sameAutoAuthorization } from './sources.mjs';
import { encodeWallboxSlot, selectWallboxJournal } from '../wallbox-test/sources.mjs';

const RUNTIME_KEY = 'teslaAutoRuntime';
const FILE_PREFIX = '/data/home/nodered/.node-red/ess-tesla-auto';
const IO_MS = 5_000;
const TICKET_MS = 1_000;
const STATUS_MS = 10_000;
const MAX_IDS = 128;
const slots = ['a', 'b'];
const filePath = slot => `${FILE_PREFIX}-${slot}.json`;
const fileRequest = (io, slot) => ({
  filename: filePath(slot),
  autoIo: { token: io.token, stage: io.stage, slot },
});
const owns = (rt, writer) => writer?.active === true &&
  writer.ownerId === rt.ownerId && writer.generation === rt.generation;

export function initializeTeslaAutoRuntime(context, node, nowMs, shared) {
  const rt = { ownerId: node.id, bootAtMs: nowMs, serial: 0, generation: null, state: createTeslaAutoState(nowMs),
    io: null, journal: null, snapshot: undefined, snapshotFault: shared.get(AUTO_SNAPSHOT_FAULT_KEY) ?? 0,
    unplugAt: shared.get(AUTO_UNPLUG_KEY) ?? null, statusAtMs: null, statusSignature: null };
  // A locally redeployed Function immediately fences messages its prior
  // instance queued, while independently retaining any in-flight file write.
  const writer = shared.get(AUTO_WRITER_KEY);
  if (writer?.active === true && writer.ownerId === rt.ownerId) {
    shared.set(AUTO_WRITER_KEY, { ...writer, active: false, ticket: null, ticketFailed: false });
  }
  context.set(RUNTIME_KEY, rt);
  return rt;
}

export function finalizeTeslaAutoRuntime(context, shared) {
  const rt = context.get(RUNTIME_KEY);
  const writer = shared.get(AUTO_WRITER_KEY);
  if (rt && owns(rt, writer)) {
    shared.set(AUTO_WRITER_KEY, { ...writer, active: false, ticket: null, ticketFailed: false });
  }
}

function acquire(rt, shared) {
  const old = shared.get(AUTO_WRITER_KEY);
  if (owns(rt, old)) return old;
  if (typeof rt.ownerId !== 'string' || rt.ownerId.length === 0 || old?.active === true ||
      (old?.generation ?? 0) >= Number.MAX_SAFE_INTEGER || rt.generation !== null ||
      (autoShortTestActive(shared) && !old?.pendingFile && !old?.pendingRecord)) return null;
  const writer = { ownerId: rt.ownerId, generation: (old?.generation ?? 0) + 1, active: true,
    journalFloor: old?.journalFloor ?? 0, pendingFile: old?.pendingFile ?? null,
    pendingRecord: old?.pendingRecord === true, watermark: old?.watermark ?? null, ids: old?.ids ?? [],
    ticket: null, ticketFailed: false };
  rt.generation = writer.generation;
  shared.set(AUTO_WRITER_KEY, writer);
  return writer;
}

function startIo(rt, stage, nowMs) {
  return { token: `${rt.generation}:${++rt.serial}`, startedAtMs: nowMs, stage };
}

function matchesFile(message, token, stage, slot) {
  const envelope = message.autoIo;
  return slots.includes(slot) && envelope?.token === token && envelope.stage === stage &&
    envelope.slot === slot && message.filename === filePath(slot);
}

function fileResult(rt, writer, message, outputs) {
  const io = rt.io;
  const slot = message.autoIo?.slot;
  const pending = writer.pendingFile;
  // An old callback may establish that the physical writer closed. Its
  // metadata never confirms a new generation's transaction or releases a write.
  const closed = pending && matchesFile(message, pending.token, 'write', pending.slot);
  if (closed) {
    writer.pendingFile = null;
    if (pending.saving) writer.pendingRecord = true;
  }
  if (!io || io.failed || !matchesFile(message, io.token, io.stage, slot)) return null;
  if (io.stage === 'boot') {
    if (Object.hasOwn(io.slots, slot)) return null;
    io.slots[slot] = message.error?.code === 'ENOENT' ? null :
      !message.error && Buffer.isBuffer(message.payload) ? message.payload : undefined;
    if (Object.keys(io.slots).length !== 2) return null;
    const journal = selectWallboxJournal(io.slots.a, io.slots.b);
    rt.journal = journal.valid && journal.sequence >= writer.journalFloor ? journal : { valid: false };
    if (rt.journal.valid) {
      writer.journalFloor = rt.journal.sequence;
    }
    writer.pendingRecord = !rt.journal.valid || rt.journal.record !== null;
    rt.io = null;
    return { type: 'BOOT_RESULT', valid: rt.journal.valid, record: rt.journal.record ?? null };
  }
  if (slot !== io.slot || (io.stage === 'write' && !closed)) return null;
  if (message.error || (io.stage === 'readback' &&
      (!Buffer.isBuffer(message.payload) || !message.payload.equals(Buffer.from(io.bytes))))) {
    io.failed = true;
    return { type: 'IO_ERROR' };
  }
  if (io.stage === 'write') {
    if (io.record) writer.pendingRecord = true;
    io.stage = 'readback';
    outputs[0] = fileRequest(io, slot);
    return null;
  }
  rt.io = null;
  rt.journal = { valid: true, record: io.record, sequence: io.sequence, slot };
  writer.journalFloor = io.sequence;
  writer.pendingRecord = io.record !== null;
  return { type: 'JOURNAL_OK' };
}

function startBoot(rt, writer, outputs, nowMs) {
  if (rt.io || rt.journal || writer.pendingFile) return;
  rt.io = { ...startIo(rt, 'boot', nowMs), slots: {} };
  outputs[0] = slots.map(slot => fileRequest(rt.io, slot));
}

function actionOutput(rt, writer, action, config, outputs, nowMs) {
  if (!rt.journal?.valid) return false;
  if (action.kind === 'write') {
    const current = action.field === 'setCurrent';
    const startStop = action.field === 'startStop';
    const restore = current && rt.state.phase === 'RESTORING' && action.value === rt.journal.record?.baselineA;
    const activation = current ? !restore : action.value === 1;
    if (!rt.journal.record || writer.ticket || (!current && !startStop) ||
        (current && !restore && (!Number.isInteger(action.value) || action.value < 6 ||
          action.value > config.maxCurrentA || action.value > 16)) ||
        (startStop && ![0, 1].includes(action.value)) ||
        (activation && (!validAutoConfig(config) || !autoSnapshotFresh(rt.snapshot, nowMs) ||
          rt.snapshot.settings?.enabled !== true || rt.snapshot.plug?.connected !== true))) return false;
    const token = `${rt.generation}:${++rt.serial}`;
    let validUntilMs = nowMs + TICKET_MS;
    if (activation || restore) {
      const evidence = restore ? ['mode','startStop','status','setCurrent','maxCurrent','evCurrent','evPower'] : AUTO_SAMPLES;
      validUntilMs = Math.min(validUntilMs,...evidence.map(key => rt.state.samples[key].atMs + 12000));
      if (activation) validUntilMs = Math.min(validUntilMs,rt.state.plan.nextEndMs,rt.state.plan.deadlineMs);
    }
    writer.ticket = { validUntilMs, unplugAt: rt.unplugAt, token, field: action.field, value: action.value, issuedAtMs: nowMs,
      snapshot: rt.snapshot, snapshotFault: rt.snapshotFault, activation };
    outputs[current ? 2 : 3] = { payload: action.value, autoTicket: { token, ownerId: rt.ownerId,
      generation: rt.generation } };
    return true;
  }

  if (rt.io || writer.pendingFile) return false;
  const saving = action.kind === 'save' && rt.journal.record === null;
  const clearing = action.kind === 'clear' && rt.journal.record !== null;
  if (!saving && !clearing) return false;
  const record = saving ? action.record : null;
  const sequence = rt.journal.sequence + 1;
  const slot = rt.journal.slot === 'a' ? 'b' : 'a';
  const bytes = encodeWallboxSlot(sequence, record);
  if (!bytes) return false;
  rt.io = { ...startIo(rt, 'write', nowMs), slot, sequence, record, bytes };
  writer.pendingFile = { token: rt.io.token, slot, saving };
  outputs[1] = { ...fileRequest(rt.io, slot), payload: bytes };
  return true;
}

/** The hardware adapter receives a freshly reconstructed numeric-only message. */
export function consumeTeslaAutoWrite(message, field, nowMs, snapshot, shared) {
  const writer = shared.get(AUTO_WRITER_KEY);
  const ticket = writer?.ticket;
  const proof = message?.autoTicket;
  if (writer?.active !== true || !ticket || proof?.ownerId !== writer.ownerId || proof.generation !== writer.generation ||
      proof.token !== ticket.token || field !== ticket.field || ticket.value !== message.payload) return null;
  writer.ticket = null;
  if (ticket.activation && ticket.unplugAt !== (shared.get(AUTO_UNPLUG_KEY) ?? null)) {
    // A pre-fence current change provably never reached the hardware.
    if (ticket.field === 'setCurrent') writer.unsentCurrent = ticket.value;
    // The controller will receive the latched physical edge and perform an orderly stop.
    shared.set(AUTO_WRITER_KEY,writer);
    return null;
  }
  if (nowMs < ticket.issuedAtMs || nowMs >= ticket.validUntilMs ||
      (ticket.activation && (!sameAutoAuthorization(ticket.snapshot, snapshot, nowMs) ||
        ticket.snapshotFault !== (shared.get(AUTO_SNAPSHOT_FAULT_KEY) ?? 0) || autoShortTestActive(shared)))) {
    writer.ticketFailed = true;
    shared.set(AUTO_WRITER_KEY, writer);
    return null;
  }
  shared.set(AUTO_WRITER_KEY, writer);
  return { payload: ticket.value };
}

function sampleEvent(message) {
  if (message.topic !== 'SAMPLE' || !AUTO_SAMPLES.includes(message.key)) return null;
  return { type: 'SAMPLE', key: message.key, value: Number.isFinite(message.value) ? message.value : null };
}

function readCommand(rt, writer, message, nowMs) {
  const parsed = readAutoCommand(message, nowMs, rt.bootAtMs, writer.watermark);
  if (!parsed) return null;
  writer.ids = writer.ids.filter(entry => entry.until >= nowMs);
  if (writer.ids.some(entry => entry.id === parsed.requestId)) return null;
  // On a saturated replay window fail closed on ENABLE. A stop takes priority
  // and advances the timestamp fence without evicting any live identifiers.
  if (writer.ids.length >= MAX_IDS && parsed.action === 'ENABLE') return null;
  if (writer.ids.length < MAX_IDS) writer.ids.push({ id: parsed.requestId, until: parsed.requestedAtMs + 30_000 });
  writer.watermark = parsed.requestedAtMs;
  return { type: 'COMMAND', action: parsed.action };
}

function dispatch(rt, writer, event, config, outputs, nowMs) {
  const { state, action } = transitionTeslaAuto(rt.state, event, config, nowMs);
  rt.state = state;
  if (!action) return false;
  if (actionOutput(rt, writer, action, config, outputs, nowMs)) return true;
  const failed = transitionTeslaAuto(rt.state, { type: 'IO_ERROR' }, config, nowMs);
  rt.state = failed.state;
  if (failed.action?.kind === 'write' && failed.action.field === 'startStop' && failed.action.value === 0) {
    return actionOutput(rt, writer, failed.action, config, outputs, nowMs);
  }
  return false;
}

function sendStatus(rt, node, config, shared, nowMs, override, outputs) {
  const blockers = [];
  if (config?.enabled !== true) blockers.push('LOCAL_DISABLED');
  if (config?.commissioningConfirmed !== true) blockers.push('COMMISSIONING_UNCONFIRMED');
  if (config?.independentStopConfirmed !== true) blockers.push('INDEPENDENT_STOP_UNCONFIRMED');
  if (config?.testControllerDisabled !== true) blockers.push('SHORT_TEST_NOT_DISABLED');
  if (!validAutoConfig({ ...config, enabled: true, commissioningConfirmed: true,
    independentStopConfirmed: true, testControllerDisabled: true })) blockers.push('LIMITS_INVALID');
  if (autoShortTestActive(shared)) blockers.push('SHORT_TEST_ACTIVE');
  if (override && !blockers.includes(override)) blockers.push(override);
  const signature = JSON.stringify([rt.state.phase, rt.state.reason, rt.state.enabled, blockers]);
  if (rt.statusSignature === signature && nowMs >= rt.statusAtMs && nowMs - rt.statusAtMs < STATUS_MS) return;
  rt.statusSignature = signature;
  rt.statusAtMs = nowMs;
  const { plan, samples, record } = rt.state;
  const phase = override ? 'RECOVERY' : rt.state.phase;
  const reason = override ?? rt.state.reason;
  const fill = phase === 'RECOVERY' ? 'red' : phase === 'RUNNING' ? 'green' : 'blue';
  node.status({ fill, shape: 'dot', text: `${phase}: ${reason}` });
  const iso = value => Number.isFinite(value) && value >= 0 && value <= 8640000000000000
    ? new Date(value).toISOString() : null;
  const number = value => Number.isFinite(value) ? value : null;
  const fresh = key => {
    const sample = samples?.[key];
    return sample && sample.atMs <= nowMs && nowMs - sample.atMs < 12_000 ? number(sample.value) : null;
  };
  const power = fresh('evPower');
  const current = fresh('evCurrent');
  const stayStopped = ['IDLE', 'RESTORING', 'CLEARING', 'RECOVERY'].includes(phase) &&
    [0, 1, 3, 6].includes(fresh('status')) && fresh('mode') === 0 && fresh('startStop') === 0 &&
    power !== null && power >= 0 && power <= 50 && current !== null && current >= 0 && current <= 0.25;
  const usableSnapshot = autoSnapshotFresh(rt.snapshot, nowMs);
  const interval = usableSnapshot ? rt.snapshot.tariff.intervals.find(slot => slot.startMs <= nowMs && nowMs < slot.endMs) : null;
  // A 24 h window can intersect at most 97 published quarter-hour intervals.
  const executable = rt.state.enabled && !override && !rt.state.needsRecovery && !rt.state.manualConflict;
  const cycles = (executable ? plan?.cycles ?? [] : []).slice(0,97).map(slot => ({
    start: iso(slot.startMs), end: iso(slot.endMs), energy_kwh: slot.energyKwh,
    price_eur_per_kwh: slot.priceEurPerKwh, cost_eur: slot.energyKwh * slot.priceEurPerKwh,
    above_wish_kwh: slot.aboveWishPrice ? slot.energyKwh : 0,
  }));
  const freshSoc = usableSnapshot ? rt.snapshot.soc : null;
  outputs[4] = { topic: AUTO_STATUS_TOPIC, qos: 1, retain: false, payload: {
    schema_version: 1, observed_at: iso(nowMs), phase, reason, cycles,
    enabled: !override && rt.state.enabled === true, commissioning_ready: blockers.length === 0,
    commissioning_blockers: blockers, baseline_current_a: number(record?.baselineA),
    stopped: stayStopped ? true : fresh('status') === 2 ? false : null,
    real_soc_pct: number(plan?.realSoc ?? freshSoc?.value),
    real_soc_observed_at: iso(plan?.socObservedAtMs ?? freshSoc?.observedAtMs),
    estimated_soc_pct: number(plan?.estimatedSoc), actual_power_w: power,
    planned_power_w: number(plan?.plannedPowerW), delivered_kwh: number(plan?.actualEnergyKwh),
    remaining_kwh: number(plan?.remainingKwh), planned_energy_kwh: number(plan?.plannedKwh),
    partial_energy_kwh: number(plan?.missingKwh), next_start: iso(plan?.nextStartMs), next_end: iso(plan?.nextEndMs),
    current_interval_start: iso(interval?.startMs), current_interval_end: iso(interval?.endMs),
    above_wish: plan?.aboveWishKwh > 0, current_price_eur_per_kwh: number(interval?.totalEurPerKwh),
    wish_price_eur_per_kwh: usableSnapshot ? number(rt.snapshot.settings?.wishPrice) : null,
    deadline: iso(plan?.deadlineMs), target_soc_pct: number(plan?.targetSoc ?? rt.snapshot?.settings?.targetSoc),
    planned_cost_eur: number(plan?.plannedCostEur), next_price_eur_per_kwh: number(plan?.nextPriceEurPerKwh),
    plug_connected: usableSnapshot ? rt.snapshot.plug.connected : null,
    tariff_fetched_at: usableSnapshot ? iso(rt.snapshot.tariff.fetchedAtMs) : null,
  } };
}

export function handleTeslaAutoMessage(message, context, node, config, nowMs, snapshot, shared) {
  const outputs = [null, null, null, null, null];
  const rt = context.get(RUNTIME_KEY) ?? initializeTeslaAutoRuntime(context, node, nowMs, shared);
  const writer = acquire(rt, shared);
  if (!writer) {
    if (shared.get(AUTO_WRITER_KEY)?.active === true) {
      // A duplicate has a local diagnostic only. The owning Function is
      // authoritative for the shared MQTT status and confirmed switch.
      node.status({ fill: 'red', shape: 'dot', text: 'RECOVERY: WRITER_CONFLICT' });
    } else {
      sendStatus(rt, node, config, shared, nowMs, autoShortTestActive(shared) ? 'SHORT_TEST_ACTIVE' : 'WRITER_CONFLICT', outputs);
    }
    context.set(RUNTIME_KEY, rt);
    return outputs;
  }
  const effective = autoShortTestActive(shared) ? { ...config, enabled: false } : config;
  const io = rt.io;
  let event = null;
  if (io && !io.failed && (nowMs < io.startedAtMs || nowMs - io.startedAtMs >= IO_MS)) {
    io.failed = true;
    if (io.stage === 'boot') {
      rt.journal = { valid: false };
      writer.pendingRecord = true;
    }
    event = io.stage === 'boot' ? { type: 'BOOT_RESULT', valid: false, record: null } : { type: 'IO_ERROR' };
  }
  const file = Object.hasOwn(message, 'autoIo');
  if (file) {
    const result = fileResult(rt, writer, message, outputs);
    event ??= result;
  } else if (!rt.journal) {
    startBoot(rt, writer, outputs, nowMs);
  }

  if (!file && rt.journal && !event) {
    if (message.topic === AUTO_COMMAND_TOPIC) event = readCommand(rt, writer, message, nowMs);
    else if (message.topic === 'ACK_RECOVERY' && rt.journal.valid && !writer.pendingFile && !rt.io) {
      event = { type: 'ACK_RECOVERY', emptyJournal: rt.journal.record === null && !writer.pendingRecord &&
        !writer.ticket && !writer.ticketFailed && autoSnapshotFresh(snapshot,nowMs) };
    } else if (message.topic === 'TICK' || message.topic === 'IO_ERROR') event = { type: message.topic };
    else event = sampleEvent(message);
  }

  const unplugAt = shared.get(AUTO_UNPLUG_KEY) ?? null;
  const unplugEdge = unplugAt !== rt.unplugAt && Number.isSafeInteger(unplugAt) && unplugAt <= nowMs;
  rt.unplugAt = unplugAt;
  const knownUnplug = unplugEdge || (event?.type === 'SAMPLE' && event.key === 'status' && event.value === 0) ||
    (autoSnapshotFresh(snapshot,nowMs) && snapshot.plug.connected === false);
  const faultSerial = shared.get(AUTO_SNAPSHOT_FAULT_KEY) ?? 0;
  const snapshotFault = faultSerial !== rt.snapshotFault;
  rt.snapshotFault = faultSerial;
  const nextSnapshot = !snapshotFault && autoSnapshotFresh(snapshot, nowMs) ? snapshot : null;
  const snapshotChanged = rt.snapshot !== nextSnapshot;
  rt.snapshot = nextSnapshot;
  const safetyCommand = event?.type === 'COMMAND' && event.action !== 'ENABLE';
  const ticket = writer.ticket;
  const modeTakeover = event?.type === 'SAMPLE' && event.key === 'mode' && [1, 2].includes(event.value);
  const manualStop = event?.type === 'SAMPLE' && event.key === 'startStop' && event.value === 0 &&
    rt.state.samples?.startStop?.value === 1;
  if (ticket) {
    // The ticket must have reached its final adapter before a subsequent
    // event can be accepted as readback from that command.
    const changedSample = event?.type === 'SAMPLE' && rt.state.samples?.[event.key]?.value !== event.value;
    const riskyChange = changedSample && (ticket.activation || ticket.field === 'setCurrent' || modeTakeover);
    const invalid = nowMs < ticket.issuedAtMs || nowMs >= ticket.validUntilMs ||
      (ticket.activation && (!sameAutoAuthorization(ticket.snapshot, nextSnapshot, nowMs) ||
        !validAutoConfig(effective)));
    if (invalid || riskyChange || ((safetyCommand || event?.type === 'IO_ERROR') && ticket.field === 'setCurrent') ||
        ((safetyCommand || knownUnplug || event?.type === 'IO_ERROR') && ticket.activation)) {
      writer.ticket = null;
      if (knownUnplug && ticket.activation && ticket.field === 'setCurrent') writer.unsentCurrent = ticket.value;
      if (!safetyCommand && event?.type !== 'IO_ERROR' && !modeTakeover && !manualStop &&
          !(knownUnplug && ticket.activation)) writer.ticketFailed = true;
    } else if (!safetyCommand && event?.type !== 'IO_ERROR') {
      event = null;
    }
  }

  if ((writer.ticketFailed || (snapshotFault && rt.state.record)) &&
      !safetyCommand && !modeTakeover && !manualStop && !['BOOT_RESULT', 'JOURNAL_OK'].includes(event?.type)) {
    event = { type: 'IO_ERROR' };
  }
  writer.ticketFailed = false;
  // One transition sees both fresh source evidence and any direct telemetry,
  // stop command or journal result. No snapshot-only action can hide one of them.
  if (!event && (snapshotChanged || unplugEdge) && !writer.ticket && rt.journal) event = { type: 'SNAPSHOT' };
  if (event) {
    dispatch(rt, writer, { ...event, unplugAt: unplugEdge ? unplugAt : null, unsentCurrent: writer.unsentCurrent,
      snapshot: rt.snapshot }, effective, outputs, nowMs);
    writer.unsentCurrent = null;
  }

  const waitingOnOldFile = writer.pendingFile && (!rt.io || rt.io.failed);
  sendStatus(rt, node, config, shared, nowMs, waitingOnOldFile ? 'JOURNAL_WRITE_UNKNOWN' : null, outputs);
  shared.set(AUTO_WRITER_KEY, writer);
  context.set(RUNTIME_KEY, rt);
  return outputs;
}
