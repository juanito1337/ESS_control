import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { buildEssShadowFlow, serializeEssShadowFlow } from '../scripts/build-ess-shadow-flow.mjs';
import { validateShadowConfig } from '../src/ess-shadow/config.mjs';

// Test the shipping artifact as well as the builder; a stale or unsafe export must fail.
const bytes = readFileSync(new URL('../flows-ess-shadow.json', import.meta.url), 'utf8');
const flow = JSON.parse(bytes);
const byId = new Map(flow.map(node => [node.id, node]));
const NOW = Date.parse('2026-11-01T22:00:00Z');
const DEADLINE = Date.parse('2026-11-02T06:00:00Z');
const PREFIX = '/data/home/nodered/.node-red/ess-shadow-session';
const plain = value => value == null ? value : JSON.parse(JSON.stringify(value));
const cloneEnvelope = value => Buffer.isBuffer(value) ? Buffer.from(value) : Array.isArray(value)
  ? value.map(cloneEnvelope) : value && typeof value === 'object'
    ? Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, cloneEnvelope(entry)])) : value;
// Model only the Core file-in boundary: its iconv-lite UTF-8 decoder strips a BOM.
// Binary file-in returns the original bytes, with no text normalization.
const filePayload = (id, bytes) => byId.get(id).format === 'utf8'
  ? bytes.toString('utf8').replace(/^\uFEFF/, '') : Buffer.from(bytes);
const readback = write => ({ ...write,
  payload: filePayload('shadow-ledger-readback', Buffer.from(write.payload, 'utf8')) });
const validConfig = () => validateShadowConfig({ evPhases: 3, evPhaseIndexes: [0, 1, 2],
  gridConnectionLimitKw: 22, gridReserveKw: 3,
  gridPhaseLimitA: [32, 32, 32], gridPhaseReserveA: [5, 5, 5] });
const record = (overrides = {}) => ({ schemaVersion: 1, sequence: 7,
  windowId: '2026-11-02@07:00[Europe/Berlin]', deadlineMs: DEADLINE,
  deliveredKwh: 2, lastSessionEnergyKwh: 2, connected: true, updatedAtMs: NOW - 1000, ...overrides });
const priceBody = () => ({ data: { viewer: { homes: [{ currentSubscription: { priceInfo: {
  today: Array.from({ length: 9 }, (_, i) => ({ total: 0.2,
    startsAt: new Date(NOW + i * 3_600_000).toISOString() })), tomorrow: [],
} } }] } } });

function harness() {
  const values = new Map();
  let now = NOW;
  return {
    get runtime() { return values.get('essShadow'); },
    time(value) { now = value; },
    run(id, message = {}, field = 'func') {
      const node = byId.get(id);
      assert.equal(node?.type, 'function', `Missing executable ${id}`);
      return plain(new vm.Script(`(function () {\n${node[field]}\n})()`).runInNewContext({
        msg: cloneEnvelope(message), Buffer,
        flow: { get: key => values.get(key), set: (key, value) => values.set(key, value) },
        Date: class extends Date { static now() { return now; } },
        node: { status() {} },
      }));
    },
  };
}
function configured() {
  const h = harness();
  h.run('shadow-config', {}, 'initialize');
  h.run('shadow-config', { topic: 'BOOT' });
  h.runtime.config = validConfig();
  return h;
}
function boot(h, a = JSON.stringify(record()), b = null) {
  const requests = h.run('shadow-ledger-start')[0];
  const response = (request, payload) => payload === null
    ? { ...request, error: { code: 'ENOENT' } }
    : { ...request, payload: filePayload('shadow-ledger-read', Buffer.from(payload, 'utf8')) };
  assert.equal(h.run('shadow-ledger-collect', response(requests[0], a)), null);
  return h.run('shadow-ledger-collect', response(requests[1], b));
}
function samples(h, energy = 2) {
  const values = { soc: 55, minSoc: 20, evStatus: 1, evMode: 0, evSetCurrent: 6,
    evMaxCurrent: 16, evCurrent: 0, evPower: 0, evL1Power: 0, evL2Power: 0,
    evL3Power: 0, evSessionEnergy: energy, evSessionTime: 1800 };
  for (const [key, value] of Object.entries(values)) {
    h.run('shadow-router', { event: { type: 'SAMPLE', key, value, observedAtMs: NOW } });
  }
}
function prices(h) {
  const request = h.run('shadow-tibber-request');
  return h.run('shadow-tibber-response', { ...request, statusCode: 200, payload: priceBody() });
}
function ready() {
  const h = configured();
  boot(h);
  samples(h);
  prices(h);
  return h;
}
function publish(h, result) {
  return (result?.[1] ?? []).flatMap(intent => (h.run('shadow-publish', intent) ?? []).flat().filter(Boolean));
}
const payloads = messages => messages.filter(m => m.topic).map(m => ({ ...m,
  payload: typeof m.payload === 'string' && m.payload.startsWith('{') ? JSON.parse(m.payload) : m.payload }));

test('shadow flow has no hardware writer, mqtt input or command topic', () => {
  assert.equal(flow.filter(n => n.type.startsWith('victron-output-')).length, 0);
  assert.equal(flow.filter(n => n.type === 'mqtt in').length, 0);
  assert.equal(flow.some(n => /command|\/set|\/start|\/stop/i.test(n.topic ?? '')), false);
  assert.ok(flow.every(n => !Object.hasOwn(n, 'initial')));
});

test('all real services and credentials are blank in the generated artifact', () => {
  assert.ok(flow.filter(n => n.type.startsWith('victron-input-')).every(n => n.service === ''));
  assert.equal(/Bearer |Authorization|com\.victronenergy|serialNumber|deviceSerial/i.test(bytes), false);
  for (const node of flow) {
    assert.ok(!node.credentials || Object.values(node.credentials).every(value => value === ''));
    for (const field of ['password', 'user', 'username', 'token']) {
      assert.ok(!Object.hasOwn(node, field) || node[field] === '');
    }
  }
});

test('the import graph has one tab, stable unique IDs, valid wires and Core/Victron-only types', () => {
  assert.deepEqual(flow.filter(n => n.type === 'tab').map(n => n.label), ['Cerbo ESS + EV shadow (READ ONLY)']);
  assert.equal(byId.size, flow.length);
  assert.deepEqual(buildEssShadowFlow().map(n => n.id), flow.map(n => n.id));
  const allowed = new Set(['tab', 'comment', 'inject', 'function', 'file', 'file in',
    'http request', 'catch', 'status', 'debug', 'mqtt out', 'mqtt-broker',
    'victron-input-system', 'victron-input-ess', 'victron-input-evcharger']);
  for (const node of flow) {
    assert.ok(allowed.has(node.type), node.type);
    for (const target of (node.wires ?? []).flat()) assert.ok(byId.has(target), target);
    if (node.type === 'mqtt out') assert.deepEqual(node.wires, []);
  }
});

test('all thirteen inputs select only the required read paths', () => {
  const inputPaths = flow.filter(n => n.type.startsWith('victron-input-')).map(n => [n.type, n.path]);
  assert.deepEqual(inputPaths, [
    ['victron-input-system', '/Dc/Battery/Soc'],
    ['victron-input-ess', '/Settings/CGwacs/BatteryLife/MinimumSocLimit'],
    ...['/Status', '/Mode', '/SetCurrent', '/MaxCurrent', '/Current', '/Ac/Power',
      '/Ac/L1/Power', '/Ac/L2/Power', '/Ac/L3/Power', '/Session/Energy', '/Session/Time']
      .map(path => ['victron-input-evcharger', path]),
  ]);
  assert.ok(flow.filter(n => n.type.startsWith('victron-input-')).every(n =>
    Object.keys(n.serviceObj).length === 0 && n.onlyChanges === false));
});

test('HTTP credentials stay in Node-RED storage and the endpoint cannot be overridden', () => {
  const http = byId.get('shadow-tibber-http');
  assert.equal(http.url, 'https://api.tibber.com/v1-beta/gql');
  assert.equal(http.method, 'POST');
  assert.equal(http.authType, 'bearer');
  assert.deepEqual(http.headers, []);
  const h = configured();
  const request = h.run('shadow-tibber-request', { url: 'https://evil.invalid', headers: { secret: 'secret' } });
  assert.deepEqual(Object.keys(request).sort(), ['followRedirects', 'generation', 'payload', 'requestId', 'requestTimeout']);
  assert.ok(request.payload.query.includes('today { total startsAt }'));
  assert.equal(request.followRedirects, false);
});

test('blank publish-only broker uses retained offline LWT without premature online birth', () => {
  const broker = byId.get('shadow-mqtt-broker');
  assert.equal(broker.broker, '');
  assert.equal(broker.port, '1883');
  assert.equal(broker.birthTopic, '');
  assert.equal(broker.willTopic, 'ess_control/cerbo/availability');
  assert.equal(broker.willPayload, 'offline');
  assert.equal(broker.willQos, '1');
  assert.equal(broker.willRetain, 'true');
  assert.equal(broker.closePayload, 'offline');
  assert.equal(broker.closeRetain, 'true');
  for (const node of flow.filter(n => n.type === 'mqtt out')) {
    assert.equal(node.broker, broker.id);
    assert.equal(node.qos, '1');
    assert.equal(node.topic, '');
  }
  assert.equal(byId.get('shadow-mqtt-runtime').retain, 'false');
  assert.equal(byId.get('shadow-mqtt-retained').retain, 'true');
});

test('boot and periodic publication injects have the required schedules', () => {
  assert.equal(byId.get('shadow-boot').once, true);
  assert.equal(byId.get('shadow-boot').onceDelay, '0.5');
  assert.equal(byId.get('shadow-tick').repeat, '10');
  assert.equal(byId.get('shadow-plan-tick').repeat, '60');
  assert.equal(byId.get('shadow-tibber-poll').repeat, '300');
});

test('file overwrite closes before the only readback path and never appends a newline', () => {
  const parents = id => flow.filter(n => (n.wires ?? []).flat().includes(id)).map(n => n.id);
  const writer = byId.get('shadow-ledger-write');
  assert.equal(writer.overwriteFile, 'true');
  assert.equal(writer.appendNewline, false);
  assert.equal(writer.createDir, false);
  assert.deepEqual(parents('shadow-ledger-readback'), ['shadow-ledger-write']);
  assert.deepEqual(parents('shadow-ledger-verify'), ['shadow-ledger-readback']);
  assert.equal(byId.get('shadow-ledger-readback').allProps, true);
});

test('every Function compiles and the complete shipping JSON serializes deterministically', () => {
  for (const node of flow.filter(n => n.type === 'function')) {
    for (const field of ['func', 'initialize', 'finalize']) {
      assert.doesNotThrow(() => new vm.Script(`(function () {\n${node[field]}\n})`), `${node.id}.${field}`);
    }
  }
  assert.equal(serializeEssShadowFlow(buildEssShadowFlow()), bytes);
  assert.equal(serializeEssShadowFlow(buildEssShadowFlow()), serializeEssShadowFlow(buildEssShadowFlow()));
});

test('no plan, status, discovery or online availability precedes both ledger boot reads', () => {
  const h = configured();
  const requests = h.run('shadow-ledger-start')[0];
  assert.deepEqual(requests.map(r => r.filename), [`${PREFIX}-a.json`, `${PREFIX}-b.json`]);
  assert.equal(h.run('shadow-planner', { event: { type: 'TICK' } }), null);
  assert.equal(h.run('shadow-publish', { kind: 'BOOT' }), null);
  assert.equal(h.run('shadow-ledger-collect', { ...requests[0],
    payload: filePayload('shadow-ledger-read', Buffer.from(JSON.stringify(record()), 'utf8')) }), null);
  assert.equal(h.runtime.booted, false);
  assert.equal(h.run('shadow-planner', { event: { type: 'PLAN_TICK' } }), null);
  const done = h.run('shadow-ledger-collect', { ...requests[1], error: { code: 'ENOENT' } });
  assert.equal(h.runtime.booted, true);
  const outgoing = payloads(publish(h, h.run('shadow-planner', done)));
  assert.ok(outgoing.some(m => m.topic === 'ess_control/cerbo/availability' && m.payload === 'online' && m.retain));
  assert.equal(outgoing.filter(m => m.topic.startsWith('homeassistant/')).length, 11);
  assert.equal(payloads(publish(h, h.run('shadow-planner', done))).filter(m => m.topic.startsWith('homeassistant/')).length, 0);
});

test('a valid ledger survives one corrupt slot and the highest sequence wins', () => {
  for (const [a, b, slot, sequence] of [
    ['{torn', JSON.stringify(record()), 'b', 7],
    [JSON.stringify(record()), '{torn', 'a', 7],
    [JSON.stringify(record()), JSON.stringify(record({ sequence: 9 })), 'b', 9],
  ]) {
    const h = configured();
    boot(h, a, b);
    assert.equal(h.runtime.ledger.ready, true);
    assert.equal(h.runtime.ledger.slot, slot);
    assert.equal(h.runtime.ledger.record.sequence, sequence);
  }
});

test('two corrupt slots publish only sanitized PLAN_INVALID with SESSION_LEDGER_INVALID', () => {
  const h = configured();
  const event = boot(h, '{secret-body', '{secret-error');
  const outgoing = payloads(publish(h, h.run('shadow-planner', event)));
  assert.deepEqual(outgoing.map(m => m.topic), ['ess_control/cerbo/plan']);
  assert.equal(outgoing[0].payload.status, 'PLAN_INVALID');
  assert.equal(outgoing[0].payload.reason, 'SESSION_LEDGER_INVALID');
  assert.equal(JSON.stringify(outgoing).includes('secret'), false);
  assert.equal(h.runtime.io, null);
});

test('unreadable storage fails closed even when the other slot is valid', () => {
  const h = configured();
  const requests = h.run('shadow-ledger-start')[0];
  h.run('shadow-ledger-collect', { ...requests[0], error: { code: 'EACCES', message: 'secret' } });
  h.run('shadow-ledger-collect', { ...requests[1],
    payload: filePayload('shadow-ledger-read', Buffer.from(JSON.stringify(record()), 'utf8')) });
  assert.equal(h.runtime.ledger.ready, false);
});

test('a changed record becomes current only after byte-exact inactive-slot readback', () => {
  const h = ready();
  samples(h, 3);
  const result = h.run('shadow-planner', { event: { type: 'TICK' } });
  const write = result[0];
  assert.equal(write.filename, `${PREFIX}-b.json`);
  assert.equal(JSON.parse(write.payload).deliveredKwh, 3);
  assert.equal(h.runtime.ledger.record.deliveredKwh, 2);
  assert.equal(h.runtime.ledger.slot, 'a');
  assert.equal(h.run('shadow-ledger-verify', { ...readback(write), requestId: 'wrong' }), null);
  assert.equal(h.runtime.ledger.record.deliveredKwh, 2);
  const saved = h.run('shadow-ledger-verify', readback(write));
  assert.equal(h.runtime.ledger.record.deliveredKwh, 3);
  assert.equal(h.runtime.ledger.slot, 'b');
  assert.equal(h.runtime.io, null);
  assert.equal(h.run('shadow-ledger-verify', readback(write)), null);
  const plan = payloads(publish(h, h.run('shadow-planner', saved))).find(m => m.topic.endsWith('/plan'));
  assert.equal(plan.payload.delivered_kwh, 3);
  assert.equal(plan.payload.status, 'PLAN_VALID');
});

test('readback mismatch never acknowledges or overwrites the last accepted record', () => {
  const h = ready();
  samples(h, 3);
  const write = h.run('shadow-planner', { event: { type: 'TICK' } })[0];
  const failed = h.run('shadow-ledger-verify', readback({ ...write, payload: `${write.payload}\n` }));
  assert.equal(h.runtime.ledger.ready, false);
  assert.equal(h.runtime.ledger.record.deliveredKwh, 2);
  assert.equal(h.runtime.io, null);
  const output = payloads(publish(h, h.run('shadow-planner', failed)));
  assert.equal(output[0].payload.reason, 'SESSION_LEDGER_INVALID');
});

test('new ledgers persist their first observation and serialize concurrent changes', () => {
  const h = configured();
  boot(h, null, null);
  samples(h);
  prices(h);
  const first = h.run('shadow-planner', { event: { type: 'TICK' } })[0];
  assert.equal(first.filename, `${PREFIX}-a.json`);
  assert.equal(h.runtime.ledger.record, null);
  samples(h, 3);
  assert.equal(h.run('shadow-planner', { event: { type: 'TICK' } })[0], null);
  h.run('shadow-ledger-verify', readback(first));
  const next = h.run('shadow-planner', { event: { type: 'LEDGER_SAVED' } })[0];
  assert.equal(next.filename, `${PREFIX}-b.json`);
  assert.equal(JSON.parse(next.payload).deliveredKwh, 3);
});

test('late HTTP responses with wrong request or generation cannot refresh tariffs', () => {
  const h = ready();
  const request = h.run('shadow-tibber-request');
  const before = plain(h.runtime.tariff);
  for (const change of [{ requestId: 'wrong' }, { generation: request.generation - 1 }]) {
    assert.equal(h.run('shadow-tibber-response', { ...request, ...change, statusCode: 200, payload: priceBody() }), null);
    assert.deepEqual(plain(h.runtime.tariff), before);
  }
  assert.ok(h.run('shadow-tibber-response', { ...request, statusCode: 200, payload: priceBody() }));
  assert.equal(h.run('shadow-tibber-response', { ...request, statusCode: 500, payload: 'secret' }), null);
});

test('configuration generations reject stale boot, write and HTTP callbacks', () => {
  const h = configured();
  const oldReads = h.run('shadow-ledger-start')[0];
  const oldRequest = h.run('shadow-tibber-request');
  h.run('shadow-config', {}, 'initialize');
  h.run('shadow-config', { topic: 'TICK' });
  const current = h.run('shadow-ledger-start')[0];
  assert.notEqual(current[0].generation, oldReads[0].generation);
  assert.equal(h.run('shadow-ledger-collect', { ...oldReads[0],
    payload: filePayload('shadow-ledger-read', Buffer.from(JSON.stringify(record()), 'utf8')) }), null);
  assert.equal(h.run('shadow-tibber-response', { ...oldRequest, statusCode: 200, payload: priceBody() }), null);
  assert.equal(h.runtime.booted, false);
  assert.deepEqual(plain(h.runtime.bootReads), {});
});

test('hostile HTTP bodies, Catch errors and status text cannot reach Debug or MQTT', () => {
  const h = ready();
  const request = h.run('shadow-tibber-request');
  const event = h.run('shadow-tibber-response', { ...request, statusCode: 500,
    payload: 'test-secret-body', headers: { secret: 'test-secret-header' } });
  const events = [event,
    h.run('shadow-io-error', { error: { source: { id: 'shadow-input-soc' }, message: 'test-secret-error' } }),
    h.run('shadow-io-error', { status: { fill: 'red', source: { id: 'shadow-input-minSoc' }, text: 'test-secret-status' } }),
  ];
  for (const safe of events) {
    assert.ok(safe);
    assert.equal(JSON.stringify(safe).includes('test-secret'), false);
    const output = publish(h, h.run('shadow-planner', safe));
    assert.equal(JSON.stringify(output).includes('test-secret'), false);
    assert.ok(output.every(m => !Object.hasOwn(m, 'error') && !Object.hasOwn(m, 'headers')));
  }
  assert.equal(h.run('shadow-io-error', { status: { fill: 'red', source: { id: 'shadow-tibber-http' }, text: 'test-secret' } }), null);
});

test('only matching file and HTTP Catch failures can invalidate a current transaction', () => {
  const h = ready();
  samples(h, 3);
  const write = h.run('shadow-planner', { event: { type: 'TICK' } })[0];
  const request = h.run('shadow-tibber-request');
  for (const change of [{ requestId: 'old' }, { generation: write.generation - 1 }, { filename: '/tmp/other' }]) {
    assert.equal(h.run('shadow-io-error', { ...write, ...change,
      error: { source: { id: 'shadow-ledger-write' }, message: 'secret' } }), null);
    assert.ok(h.runtime.io);
  }
  assert.equal(h.run('shadow-io-error', { ...request, requestId: 'old',
    error: { source: { id: 'shadow-tibber-http' }, message: 'secret' } }), null);
  const failed = h.run('shadow-io-error', { ...write,
    error: { source: { id: 'shadow-ledger-write' }, message: 'secret' } });
  assert.equal(JSON.stringify(failed).includes('secret'), false);
  assert.equal(h.runtime.io, null);
  assert.equal(h.runtime.ledger.ready, false);
  assert.equal(h.run('shadow-ledger-verify', readback(write)), null);
});

test('publish guard permits only Task-5 topics with exact retention and expiry policy', () => {
  const h = ready();
  const outgoing = payloads(publish(h, h.run('shadow-planner', { event: { type: 'BOOT' } })));
  const discovery = outgoing.filter(m => m.topic.startsWith('homeassistant/'));
  assert.equal(discovery.length, 11);
  for (const message of outgoing) {
    assert.equal(message.qos, 1);
    assert.equal(message.retain, message.topic.startsWith('homeassistant/') || message.topic.endsWith('/availability'));
    assert.ok(!/command|\/set|\/start|\/stop/i.test(message.topic));
  }
  assert.equal(discovery.find(m => m.topic.includes('future_cycles')).payload.expire_after, 180);
  assert.ok(discovery.filter(m => !m.topic.includes('future_cycles')).every(m => m.payload.expire_after === 30));
  const status = outgoing.find(m => m.topic.endsWith('/status')).payload;
  const plan = outgoing.find(m => m.topic.endsWith('/plan')).payload;
  assert.equal(status.plan_status, 'PLAN_VALID');
  assert.equal(plan.target_kwh, 10);
  assert.equal(plan.control_owner, 'EXTERNAL_OR_NONE');
  assert.equal(plan.cycles[0].energy_source, 'GRID_CHEAP');
  assert.deepEqual(outgoing.filter(m => !m.topic.startsWith('homeassistant/')).map(m => m.topic).sort(),
    ['ess_control/cerbo/availability', 'ess_control/cerbo/event', 'ess_control/cerbo/event',
      'ess_control/cerbo/plan', 'ess_control/cerbo/status']);
  assert.equal(h.run('shadow-publish', { kind: 'ess_control/cerbo/command', payload: 'secret' }), null);
});

test('changed plans publish immediately and unchanged plans republish on the 60-second path', () => {
  const h = ready();
  const first = payloads(publish(h, h.run('shadow-planner', { event: { type: 'TICK' } })));
  assert.equal(first.filter(m => m.topic.endsWith('/plan')).length, 1);
  const next = payloads(publish(h, h.run('shadow-planner', { event: { type: 'TICK' } })));
  assert.equal(next.filter(m => m.topic.endsWith('/plan')).length, 0);
  assert.equal(next.filter(m => m.topic.endsWith('/status')).length, 1);
  const periodic = payloads(publish(h, h.run('shadow-planner', { event: { type: 'PLAN_TICK' } })));
  assert.equal(periodic.filter(m => m.topic.endsWith('/plan')).length, 1);
  h.runtime.tariff.intervals[0].totalEurPerKwh = 0.25;
  const changed = payloads(publish(h, h.run('shadow-planner', { event: { type: 'TICK' } })));
  assert.equal(changed.filter(m => m.topic.endsWith('/plan')).length, 1);
  assert.notEqual(changed.find(m => m.topic.endsWith('/plan')).payload.plan_id,
    first.find(m => m.topic.endsWith('/plan')).payload.plan_id);
});

test('window rollover waits for coherent sample timestamps without poisoning the ledger', () => {
  const h = ready();
  h.time(DEADLINE + 1000);
  for (const sample of Object.values(h.runtime.samples)) sample.observedAtMs = DEADLINE - 1000;
  const waiting = h.run('shadow-planner', { event: { type: 'TICK' } });
  assert.equal(h.runtime.ledger.ready, true);
  assert.equal(waiting[0], null);
  for (const sample of Object.values(h.runtime.samples)) sample.observedAtMs = DEADLINE + 1000;
  const write = h.run('shadow-planner', { event: { type: 'TICK' } })[0];
  assert.equal(JSON.parse(write.payload).windowId, '2026-11-03@07:00[Europe/Berlin]');
  assert.equal(JSON.parse(write.payload).deliveredKwh, 0);
  assert.equal(h.runtime.ledger.record.windowId, '2026-11-02@07:00[Europe/Berlin]');
  h.run('shadow-ledger-verify', readback(write));
  assert.equal(h.runtime.ledger.record.windowId, '2026-11-03@07:00[Europe/Berlin]');
});

test('expired prices preserve the planner PRICE_STALE code and disappear from status readings', () => {
  const h = ready();
  h.time(NOW + 600_001);
  for (const sample of Object.values(h.runtime.samples)) sample.observedAtMs = NOW + 600_001;
  const output = payloads(publish(h, h.run('shadow-planner', { event: { type: 'TICK' } })));
  assert.equal(output.find(m => m.topic.endsWith('/plan')).payload.reason, 'PRICE_STALE');
  assert.equal(output.find(m => m.topic.endsWith('/status')).payload.current_price_eur_per_kwh, null);
});

test('a latched ledger failure cannot leave a usable cycle or schedule in an invalid plan', () => {
  const h = ready();
  samples(h, 3);
  const write = h.run('shadow-planner', { event: { type: 'TICK' } })[0];
  h.run('shadow-ledger-verify', readback({ ...write, payload: 'mismatch' }));
  samples(h, 2);
  const output = payloads(publish(h, h.run('shadow-planner', { event: { type: 'TICK' } })));
  const plan = output[0].payload;
  assert.equal(plan.reason, 'SESSION_LEDGER_INVALID');
  assert.deepEqual(plan.cycles, []);
  assert.equal(plan.planned_kwh, null);
  assert.equal(plan.next_start, null);
  assert.equal(plan.next_end, null);
});

test('BOM-prefixed readback bytes cannot acknowledge a session record', () => {
  const h = ready();
  samples(h, 3);
  const write = h.run('shadow-planner', { event: { type: 'TICK' } })[0];
  const bomBytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(write.payload, 'utf8')]);
  const failed = h.run('shadow-ledger-verify', { ...write,
    payload: filePayload('shadow-ledger-readback', bomBytes) });
  assert.equal(h.runtime.ledger.ready, false);
  assert.equal(h.runtime.ledger.record.deliveredKwh, 2);
  assert.equal(h.runtime.ledger.slot, 'a');
  assert.equal(failed.event.type, 'TICK');
});

test('boot file reads preserve BOM bytes and reject BOM-prefixed records', () => {
  const h = configured();
  boot(h, `\uFEFF${JSON.stringify(record())}`, null);
  assert.equal(h.runtime.ledger.ready, false);
  assert.equal(h.runtime.ledger.record, null);
});
