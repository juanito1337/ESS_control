import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = new URL('../', import.meta.url);
const tab = 'cerbo-test-tab';
const minSocPath = '/Settings/CGwacs/BatteryLife/MinimumSocLimit';

// Only declaration-level ESM syntax is removed. Module bodies remain unchanged.
function embed(...names) {
  return names.map(name => readFileSync(new URL(`src/cerbo-test/${name}.mjs`, root), 'utf8')
    .replace(/^import\s+[\s\S]*?\sfrom\s+['"][^'"]+['"];\r?\n/gm, '')
    .replace(/^export (?=(?:const|let|function|class)\b)/gm, '')).join('\n');
}

const localConfig = `// EDIT ONLY THESE VALUES LOCALLY IN NODE-RED. Never commit/export a real token.
const local = {
  TIBBER_TOKEN: '',
  TIBBER_HOME_ID: '',
  ALLOW_LIVE_WRITES: false,
  MAX_PRICE_EUR_PER_KWH: null,
  TEST_TARGET_SOC: 60,
  MAX_SOC_INCREASE: 5,
  LIVE_TEST_MINUTES: 15,
  CHEAP_WINDOW_MINUTES: 60,
  LOOKAHEAD_HOURS: 12,
  MAX_SOC_AGE_SECONDS: 60,
  MAX_PRICE_AGE_SECONDS: 600,
  STATE_FILE_PREFIX: '/data/home/nodered/.node-red/ess-cerbo-test-state',
};
`;

const configAdapter = `
const rt = flow.get('cerbo') || {
  booted: false, started: false, state: null, serial: 0, action: null, usedTicket: null,
  epoch: flow.get('cerboGeneration') || 0,
  telemetry: {}, journal: { ready: false, latestRecord: null, latestSlot: null },
  pricePayload: null, fetchedAtMs: null, bootReads: null, io: null, prefix: null,
};
rt.config = validateConfig(local);
flow.set('cerbo', rt);
const type = msg.topic;
if (!['BOOT', 'ARM', 'DISARM', 'TICK', 'POLL', 'SOC', 'MIN_SOC'].includes(type)) return null;
return { event: { type, ...(['SOC', 'MIN_SOC'].includes(type)
  ? { value: msg.payload, observedAtMs: msg.observedAtMs } : {}) } };
`;

const eventAdapter = `
const rt = flow.get('cerbo');
if (!rt) return null;
const event = msg.event;
if (event?.type === 'BOOT') return [null, {}, null];
if (event?.type === 'SOC') {
  rt.telemetry.soc = { value: event.value, observedAtMs: event.observedAtMs ?? Date.now() };
  flow.set('cerbo', rt);
  return rt.booted ? [{ event: { type: 'TICK' } }, null, null] : rt.started ? null : [null, {}, null];
}
if (event?.type === 'MIN_SOC') {
  rt.telemetry.minSoc = { value: event.value, observedAtMs: event.observedAtMs ?? Date.now() };
  flow.set('cerbo', rt);
  return rt.booted ? [{ event: { type: 'MIN_SOC_OBSERVED', ...rt.telemetry.minSoc } }, null, null]
    : rt.started ? null : [null, {}, null];
}
// A modified-nodes deploy may restart only local-config, leaving the boot inject untouched.
if (!rt.started) return [null, {}, event?.type === 'POLL' ? {} : null];
if (event?.type === 'POLL') return [null, null, {}];
return rt.booted && ['ARM', 'DISARM', 'TICK'].includes(event?.type) ? [{ event }, null, null] : null;
`;

const requestAdapter = `
const rt = flow.get('cerbo');
const config = rt?.config?.config;
if (!config?.tibberToken) return [null, { payload: { reason: 'TIBBER_TOKEN_MISSING' } }];
const request = buildTibberRequest(config);
rt.httpPending = { id: rt.epoch + ':' + (++rt.serial), token: config.tibberToken,
  homeId: config.tibberHomeId, startedAtMs: Date.now() };
flow.set('cerbo', rt);
return [{ method: request.method, url: request.url, headers: request.headers,
  payload: JSON.stringify(request.body), requestTimeout: 10000, followRedirects: false,
  requestId: rt.httpPending.id }, null];
`;

const priceAdapter = `
const rt = flow.get('cerbo');
if (!rt) return null;
const pending = rt.httpPending;
if (!pending || msg.requestId !== pending.id || pending.token !== rt.config.config.tibberToken ||
    pending.homeId !== rt.config.config.tibberHomeId) return null;
rt.httpPending = null;
const nowMs = Date.now();
let payload;
try { payload = typeof msg.payload === 'string' ? JSON.parse(msg.payload) : msg.payload; } catch {}
const fetchedAtMs = pending.startedAtMs;
const evaluated = evaluateTibberPrices(payload, rt.config.config, nowMs, fetchedAtMs);
const ok = msg.statusCode === 200 && evaluated.ok;
rt.pricePayload = ok ? payload : null;
rt.fetchedAtMs = ok ? fetchedAtMs : null;
flow.set('cerbo', rt);
// Construct a fresh event: HTTP headers, response bodies and error text never reach Debug.
return { event: ok ? { type: 'TICK' } : { type: 'IO_ERROR', source: 'tibber' } };
`;

const startAdapter = `
const rt = flow.get('cerbo');
if (!rt || rt.started) return null;
rt.started = true;
rt.prefix = rt.config.config.stateFilePrefix;
rt.bootReads = {};
rt.bootId = rt.epoch + ':' + (++rt.serial);
flow.set('cerbo', rt);
return [['a', 'b'].map(slot => ({ filename: rt.prefix + '-' + slot + '.json',
  slot, bootId: rt.bootId }))];
`;

const collectAdapter = `
const rt = flow.get('cerbo');
if (!rt || rt.booted || !rt.bootReads || msg.bootId !== rt.bootId ||
    !['a', 'b'].includes(msg.slot) || msg.filename !== rt.prefix + '-' + msg.slot + '.json' ||
    rt.bootReads[msg.slot]) return null;
const missing = msg.error?.code === 'ENOENT';
const entry = decodeJournalSlot(missing ? null : msg.error ? '' : msg.payload, msg.slot);
rt.bootReads[msg.slot] = entry;
if (msg.error && !missing) rt.bootReadFailed = true;
if (!rt.bootReads.a || !rt.bootReads.b) { flow.set('cerbo', rt); return null; }
const selected = selectLatestJournal(rt.bootReads.a, rt.bootReads.b);
rt.journal = { ready: false, latestRecord: selected.record ?? null,
  latestSlot: selected.slot ?? null };
if (rt.bootReadFailed || selected.kind === 'invalid') {
  rt.booted = true;
  flow.set('cerbo', rt);
  return [null, { event: { type: 'BOOT' } }];
}
// A separate probe never destroys either recovery slot, including on a passive deploy.
rt.io = { id: rt.epoch + ':' + (++rt.serial), generation: rt.epoch, kind: 'probe', filename: rt.prefix + '-probe.json',
  bytes: '{"probe":"ess-cerbo-test-v1"}\\n' };
flow.set('cerbo', rt);
return [{ filename: rt.io.filename, payload: rt.io.bytes, ioId: rt.io.id, ioGeneration: rt.io.generation }, null];
`;

const controllerAdapter = `
const rt = flow.get('cerbo');
if (!rt || !rt.booted) return null;
const nowMs = Date.now();
const input = msg.event || {};
let event = { type: input.type, nowMs };
if (input.type === 'MIN_SOC_OBSERVED') {
  rt.telemetry.minSoc = { value: input.value, observedAtMs: input.observedAtMs ?? nowMs };
  event = { ...event, ...rt.telemetry.minSoc };
}
if (input.type === 'JOURNAL_SAVED') event = { ...event, record: input.record, slot: input.slot };
if (input.type === 'IO_ERROR') {
  event.source = ['journal', 'tibber', 'soc-input', 'min-soc-input', 'ess-output'].includes(input.source)
    ? input.source : 'unknown';
  if (event.source === 'journal') event = { ...event, record: input.record, slot: input.slot };
}
if (rt.prefix && rt.prefix !== rt.config.config.stateFilePrefix) rt.journal.ready = false;
const price = evaluateTibberPrices(rt.pricePayload, rt.config.config, nowMs, rt.fetchedAtMs);
const result = transition(rt.state || createInitialState(), event, {
  config: rt.config, journal: rt.journal, telemetry: rt.telemetry, price,
});
rt.state = result.state;
const messages = result.actions.map(action => {
  const message = { action, ticket: rt.epoch + ':' + (++rt.serial) };
  rt.action = message;
  return message;
});
flow.set('cerbo', rt);
node.status({ fill: result.state.mode === 'FAULT' ? 'red' : 'blue', shape: 'dot',
  text: result.state.mode + ': ' + result.state.reason });
return [messages, { payload: result.status }];
`;

const routerAdapter = `
const rt = flow.get('cerbo');
if (!rt || msg.ticket !== rt.action?.ticket || msg.ticket === rt.usedTicket ||
    JSON.stringify(msg.action) !== JSON.stringify(rt.action.action)) return null;
if (msg.action.type === 'PERSIST_RECORD') return [{ action: msg.action, ticket: msg.ticket }, null];
if (msg.action.type === 'WRITE_MIN_SOC') return [null, { action: msg.action, ticket: msg.ticket }];
return null;
`;

const persistAdapter = `
const rt = flow.get('cerbo');
const pending = rt?.state?.pendingPersistence;
const action = msg.action;
if (!rt || rt.io || !rt.journal.ready || !pending || action?.type !== 'PERSIST_RECORD' ||
    msg.ticket !== rt.action?.ticket || msg.ticket === rt.usedTicket ||
    JSON.stringify(action) !== JSON.stringify(rt.action.action) ||
    action.slot !== pending.slot || action.slot !== nextJournalSlot(rt.journal.latestSlot) ||
    JSON.stringify(action.record) !== JSON.stringify(pending.record)) return null;
const bytes = JSON.stringify(action.record) + '\\n';
if (decodeJournalSlot(bytes, action.slot).kind !== 'valid') return null;
rt.usedTicket = msg.ticket;
rt.io = { id: rt.epoch + ':' + (++rt.serial), generation: rt.epoch, kind: 'save', filename: rt.prefix + '-' + action.slot + '.json',
  bytes, record: action.record, slot: action.slot };
flow.set('cerbo', rt);
return { filename: rt.io.filename, payload: rt.io.bytes, ioId: rt.io.id, ioGeneration: rt.io.generation };
`;

const verifyAdapter = `
const rt = flow.get('cerbo');
const io = rt?.io;
if (!io || io.generation !== rt.epoch || msg.ioId !== io.id ||
    msg.ioGeneration !== io.generation || msg.filename !== io.filename) return null;
rt.io = null;
// Core file-in decodes UTF-8: verify correlated text, not unchanged raw bytes.
const exact = !msg.error && msg.payload === io.bytes &&
  (io.kind === 'probe' || decodeJournalSlot(msg.payload, io.slot).kind === 'valid');
if (!exact) {
  rt.journal.ready = false;
  const boot = !rt.booted;
  rt.booted = true;
  flow.set('cerbo', rt);
  return { event: boot ? { type: 'BOOT' }
    : { type: 'IO_ERROR', source: 'journal', record: io.record, slot: io.slot } };
}
rt.journal.ready = true;
if (io.kind === 'probe') {
  rt.booted = true;
  flow.set('cerbo', rt);
  return { event: { type: 'BOOT' } };
}
rt.journal.latestRecord = io.record;
rt.journal.latestSlot = io.slot;
flow.set('cerbo', rt);
return { event: { type: 'JOURNAL_SAVED', record: io.record, slot: io.slot } };
`;

const guardAdapter = `
const rt = flow.get('cerbo');
const action = msg.action;
const state = rt?.state;
const session = state?.session;
// Revalidate durable evidence independently, even when mutated session/context copies agree.
const journal = journalView(rt?.journal);
const record = journal.record;
if (!rt || !journal.valid || !journal.ready || !session || !record ||
    msg.ticket !== rt.action?.ticket || msg.ticket === rt.usedTicket ||
    JSON.stringify(action) !== JSON.stringify(rt.action.action) || action?.type !== 'WRITE_MIN_SOC' ||
    !['test_target', 'restore_baseline'].includes(action.reason) ||
    !Number.isInteger(action.value) || action.value < 0 || action.value > 100 ||
    record.status !== 'restore_pending' || state.pendingPersistence ||
    JSON.stringify(record) !== JSON.stringify(session)) return null;
// Consume even a denied authorization. A queued/replayed message must never write later.
rt.usedTicket = msg.ticket;
flow.set('cerbo', rt);
const nowMs = Date.now();
const config = configuration(rt.config);
const sample = rt.telemetry.minSoc;
if (rt.prefix !== config.config.stateFilePrefix ||
    !timestamp(nowMs) || nowMs < state.lastNowMs || !integerSoc(sample?.value) ||
    !fresh(ageMs(nowMs, sample?.observedAtMs), config.config.maxSocAgeSeconds)) return null;
if (action.reason === 'test_target') {
  const soc = rt.telemetry.soc;
  const price = evaluateTibberPrices(rt.pricePayload, config.config, nowMs, rt.fetchedAtMs);
  if (!config.authorized || state.mode !== 'CHARGING_TEST' || action.value !== session.targetSoc ||
      sample.value !== session.baselineMinSoc || !socValue(soc?.value) ||
      !fresh(ageMs(nowMs, soc?.observedAtMs), config.config.maxSocAgeSeconds) ||
      soc.value >= session.targetSoc || nowMs >= session.deadlineMs ||
      session.targetSoc > Math.floor(Math.min(config.config.testTargetSoc, state.startSoc + config.config.maxSocIncrease)) ||
      session.deadlineMs - session.startedAtMs > Math.floor(config.config.liveTestMinutes * 60000) ||
      !price.ok || !price.horizonComplete || !price.cheapNow ||
      !fresh(ageMs(nowMs, rt.fetchedAtMs), config.config.maxPriceAgeSeconds)) return null;
} else {
  if (state.mode !== 'RESTORING' || action.value !== session.baselineMinSoc ||
      sample.value !== session.targetSoc || record.restoreAttempts < 1 || record.restoreAttempts > 4 ||
      state.restoreWriteAtMs === null || nowMs < state.restoreWriteAtMs ||
      (state.recoveryNotBeforeMs !== null && nowMs < state.recoveryNotBeforeMs) ||
      (state.recoveryEpochStartedAtMs !== null && sample.observedAtMs < state.recoveryEpochStartedAtMs)) return null;
}
// The sole physical output receives only the integer value, never an input message.
return { payload: action.value };
`;

const errorAdapter = `
const rt = flow.get('cerbo');
if (!rt) return null;
if (msg.status && msg.status.fill !== 'red' &&
    !/disconnect|error|fail|offline|unavailable/i.test(String(msg.status.text || ''))) return null;
const source = msg.error?.source?.id || msg.status?.source?.id;
// These readers also emit error messages, handled once by their dedicated adapters.
if (msg.error && ['journal-reader', 'journal-readback'].includes(source)) return null;
if (source === 'tibber-http') {
  const pending = rt.httpPending;
  // HTTP status notifications have no reliable request identity. Only the current
  // request's catch error may invalidate its prices or reach the controller.
  if (!msg.error || !pending || msg.requestId !== pending.id ||
      pending.token !== rt.config.config.tibberToken ||
      pending.homeId !== rt.config.config.tibberHomeId) return null;
  rt.httpPending = null;
  rt.pricePayload = null;
  rt.fetchedAtMs = null;
}
if (source === 'soc-input') rt.telemetry.soc = null;
if (source === 'min-soc-input') rt.telemetry.minSoc = null;
if (source === 'journal-writer') {
  const io = rt.io;
  // Status has no operation identity; stale/uncorrelated catches are diagnostic only.
  if (!msg.error || !io || io.generation !== rt.epoch || msg.ioId !== io.id ||
      msg.ioGeneration !== io.generation || msg.filename !== io.filename) return null;
  rt.journal.ready = false;
  rt.io = null;
  const boot = !rt.booted && rt.started;
  if (boot) rt.booted = true;
  flow.set('cerbo', rt);
  return { event: boot ? { type: 'BOOT' }
    : { type: 'IO_ERROR', source: 'journal', record: io.record, slot: io.slot } };
}
flow.set('cerbo', rt);
return { event: { type: 'IO_ERROR', source: source === 'tibber-http' ? 'tibber'
  : ['soc-input', 'min-soc-input', 'ess-output'].includes(source) ? source : 'unknown' } };
`;

export function buildFlow() {
  const config = embed('config-journal');
  const price = embed('config-journal', 'price');
  const controller = embed('config-journal', 'price', 'controller');
  const nodes = [{ id: tab, type: 'tab', label: 'Cerbo ESS bounded test (PASSIVE)', disabled: false,
    info: 'Select local Victron services. Edit local-config locally. Only explicit ARM plus live authorization can start a test. Pending journal recovery may restore baseline after restart.' }];
  const add = (id, type, name, wires, properties = {}) => {
    const index = nodes.length;
    nodes.push({ id, type, z: tab, name, ...properties,
      x: 160 + (index % 4) * 280, y: 80 + Math.floor(index / 4) * 90, wires });
  };
  const fn = (id, name, source, wires, properties = {}) => add(id, 'function', name, wires, {
    func: source, outputs: wires.length, timeout: 0, noerr: 0, initialize: '', finalize: '', libs: [], ...properties,
  });
  const inject = (id, name, topic, once, repeat = '') => add(id, 'inject', name, [['local-config']], {
    props: [{ p: 'topic', vt: 'str' }], topic, repeat, crontab: '', once, onceDelay: '0.5',
  });
  inject('boot', 'BOOT / read recovery journal', 'BOOT', true);
  inject('arm', 'LIVE-TEST ARM (manual)', 'ARM', false);
  inject('disarm', 'DISARM / restore baseline', 'DISARM', false);
  inject('tick', 'Safety tick (2 seconds)', 'TICK', false, '2');
  inject('tibber-poll', 'Tibber poll (5 minutes)', 'POLL', true, '300');
  fn('local-config', 'LOCAL CONFIG — edit secrets only here', localConfig + config + configAdapter,
    [['event-router']], { initialize: "flow.set('cerboGeneration', (flow.get('cerboGeneration') || 0) + 1);\nflow.set('cerbo', null);" });
  fn('event-router', 'Inputs and boot gate', eventAdapter,
    [['controller'], ['journal-start'], ['tibber-request']]);
  fn('tibber-request', 'Build private Tibber GraphQL request', price + requestAdapter,
    [['tibber-http'], ['debug']]);
  add('tibber-http', 'http request', 'Tibber HTTPS', [['tibber-evaluator']], {
    method: 'use', ret: 'txt', paytoqs: 'ignore', url: '', tls: '', persist: false,
    proxy: '', insecureHTTPParser: false, authType: '', senderr: false, headers: [],
  });
  fn('tibber-evaluator', 'Evaluate prices / discard HTTP envelope', price + priceAdapter, [['controller']]);
  add('soc-input', 'victron-input-system', 'SELECT SERVICE: Battery SoC', [['soc-adapter']], {
    service: '', path: '/Dc/Battery/Soc', serviceObj: {},
    pathObj: { path: '/Dc/Battery/Soc', type: 'float', name: 'Battery State of Charge (%)' },
    onlyChanges: false,
  });
  add('min-soc-input', 'victron-input-ess', 'SELECT SERVICE: Minimum SoC', [['min-soc-adapter']], {
    service: '', path: minSocPath, serviceObj: {},
    pathObj: { path: minSocPath, type: 'integer', name: 'Minimum Discharge SOC (%)' }, onlyChanges: false,
  });
  fn('soc-adapter', 'SoC input envelope', "return { topic: 'SOC', payload: msg.payload, observedAtMs: Date.now() };", [['local-config']]);
  fn('min-soc-adapter', 'Minimum SoC input envelope', "return { topic: 'MIN_SOC', payload: msg.payload, observedAtMs: Date.now() };", [['local-config']]);
  fn('journal-start', 'Read both recovery slots once', startAdapter, [['journal-reader']]);
  const reader = { filename: 'filename', filenameType: 'msg', format: 'utf8', chunk: false,
    sendError: true, encoding: 'utf8', allProps: true };
  add('journal-reader', 'file in', 'Read journal slots', [['journal-collect']], reader);
  fn('journal-collect', 'Select latest journal / storage probe', config + collectAdapter,
    [['journal-writer'], ['controller']]);
  fn('controller', 'Fail-closed test controller', controller + controllerAdapter, [['action-router'], ['debug']]);
  fn('action-router', 'Only controller-issued actions', routerAdapter, [['journal-prepare'], ['write-guard']]);
  fn('journal-prepare', 'Prepare inactive slot transaction', config + persistAdapter, [['journal-writer']]);
  add('journal-writer', 'file', 'Overwrite one journal slot / probe', [['journal-readback']], {
    filename: 'filename', filenameType: 'msg', appendNewline: false, createDir: false,
    overwriteFile: 'true', encoding: 'utf8',
  });
  add('journal-readback', 'file in', 'Read UTF-8 text after file close', [['journal-verify']], reader);
  fn('journal-verify', 'Correlated UTF-8 text before JOURNAL_SAVED', config + verifyAdapter, [['controller']]);
  fn('write-guard', 'Final one-use integer write authorization', controller + guardAdapter, [['ess-output']]);
  add('ess-output', 'victron-output-ess', 'SELECT SERVICE: Minimum SoC ONLY', [], {
    service: '', path: minSocPath, serviceObj: {},
    pathObj: { path: minSocPath, type: 'integer', name: 'Minimum Discharge SOC (%)', writable: true },
    onlyChanges: false,
  });
  add('debug', 'debug', 'Sanitized controller status', [], {
    active: true, tosidebar: true, console: false, tostatus: false, complete: 'payload', targetType: 'msg',
    statusVal: '', statusType: 'auto',
  });
  add('catch', 'catch', 'Catch IO / adapter errors', [['io-error']], {
    scope: nodes.filter(n => ['function', 'file', 'file in', 'http request',
      'victron-input-system', 'victron-input-ess', 'victron-output-ess'].includes(n.type)).map(n => n.id),
    uncaught: false,
  });
  add('status', 'status', 'Watch IO connection failures', [['io-error']], {
    scope: ['tibber-http', 'soc-input', 'min-soc-input', 'ess-output', 'journal-writer'],
  });
  fn('io-error', 'Discard diagnostics / send IO_ERROR', errorAdapter, [['controller']]);
  add('instructions', 'comment', 'PASSIVE DEFAULTS • select services • local config • ARM manually', [], {
    info: 'Core nodes + Victron only. No startup output value. Full deploy starts by reading both /data recovery slots and verifies a separate probe. Never delete a pending recovery journal. Debug contains only sanitized status. No battery-life mode or grid power setpoint is controlled.',
  });
  return nodes;
}

export function serializeFlow(nodes) {
  return `${JSON.stringify(nodes, null, 2)}\n`;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  writeFileSync(fileURLToPath(new URL('flows-cerbo-test.json', root)), serializeFlow(buildFlow()), 'utf8');
}
