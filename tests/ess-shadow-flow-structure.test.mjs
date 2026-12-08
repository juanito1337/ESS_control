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
const record = (overrides = {}) => ({ schemaVersion: 2, sequence: 7,
  windowId: '2026-11-02@07:00[Europe/Berlin]', deadlineMs: DEADLINE,
  deliveredKwh: 2, lastSessionEnergyKwh: 2, lastSessionStartMs: NOW - 1_800_000,
  disconnectedAtMs: null, connected: true, updatedAtMs: NOW - 300_000, ...overrides });
const priceBody = () => ({ data: { viewer: { homes: [{ currentSubscription: { priceInfo: {
  today: Array.from({ length: 9 }, (_, i) => ({ total: 0.2,
    startsAt: new Date(NOW + i * 3_600_000).toISOString() })), tomorrow: [],
} } }] } } });

// Importers remap graph references, never arbitrary JavaScript strings.
function importGraph(remapped, source) {
  const ids = new Map(source.map((node, index) => [node.id, remapped ? `import-${index}` : node.id]));
  const nodes = structuredClone(source).map(node => ({ ...node, id: ids.get(node.id),
    ...(node.z && { z: ids.get(node.z) }),
    ...(node.broker && { broker: ids.get(node.broker) }),
    ...(node.wires && { wires: node.wires.map(output => output.map(id => ids.get(id))) }),
    ...(node.scope && { scope: node.scope.map(id => ids.get(id)) }),
  }));
  assert.equal(new Set(ids.values()).size, source.length);
  for (const node of source.filter(n => n.type === 'function')) {
    assert.equal(nodes.find(n => n.id === ids.get(node.id)).func, node.func);
  }
  return { nodes, ids };
}
function harness(remapped = false, source = flow) {
  const { nodes, ids } = importGraph(remapped, source);
  const graph = new Map(nodes.map(node => [node.id, node]));
  // These tests isolate the existing observer. Settings disk/ack behavior is
  // exercised by ess-price-settings tests and the generated integration tests.
  const values = new Map([['essShadowPriceSettings', {
    ready: true, evMaxPriceEurPerKwh: 0.30, houseBatteryMaxPriceEurPerKwh: null,
  }]]);
  const shared = new Map();
  const processVariables = new Map();
  let now = NOW;
  return {
    nodes,
    get runtime() { return values.get('essShadow'); },
    setWallboxTestResult(value) { shared.set('essWallboxTestResult', value); },
    setProcessVariable(name, value) { processVariables.set(name, value); },
    time(value) { now = value; },
    // Model Core's scoped delivery, then execute the generated wired adapter.
    // The envelope's source is the actual emitting graph node, after import.
    core(message) {
      const kind = message.error ? 'catch' : 'status';
      const field = kind === 'catch' ? 'error' : 'status';
      const original = message[field]?.source?.id;
      const sourceId = ids.get(original) ?? original;
      const source = graph.get(sourceId);
      const envelope = cloneEnvelope(message);
      envelope[field] = { ...envelope[field], source: {
        name: source?.name ?? 'foreign', type: source?.type ?? 'unknown',
        ...envelope[field]?.source, id: sourceId,
      } };
      const ingresses = nodes.filter(n => n.type === kind && n.scope?.includes(sourceId));
      const results = ingresses.flatMap(ingress => ingress.wires.flat().map(id => this.run(id, envelope)))
        .filter(result => result !== null);
      assert.ok(results.length <= 1, 'one source must not dispatch into multiple roles');
      return results[0] ?? null;
    },
    run(id, message = {}, field = 'func') {
      const node = graph.get(ids.get(id) ?? id);
      assert.equal(node?.type, 'function', `Missing executable ${id}`);
      return plain(new vm.Script(`(function () {\n${node[field]}\n})()`).runInNewContext({
        msg: cloneEnvelope(message), Buffer,
        flow: { get: key => values.get(key), set: (key, value) => values.set(key, value) },
        global: { get: key => shared.get(key) },
        env: { get: key => processVariables.get(key) },
        Date: class extends Date { static now() { return now; } },
        node: { status() {} },
      }));
    },
  };
}
function configured(h = harness()) {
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
function samples(h, energy = 2, atMs = NOW, timer = 1800 + (atMs - NOW) / 1000) {
  h.time(atMs);
  const values = { soc: 55, minSoc: 20, evStatus: 1, evMode: 0, evSetCurrent: 6,
    evMaxCurrent: 16, evCurrent: 0, evPower: 0, evL1Power: 0, evL2Power: 0,
    evL3Power: 0, evSessionEnergy: energy, evSessionTime: timer };
  for (const [key, value] of Object.entries(values)) {
    h.run('shadow-router', { event: { type: 'SAMPLE', key, value, observedAtMs: atMs } });
  }
}
function refreshSamples(h, atMs) {
  h.time(atMs);
  for (const [key, sample] of Object.entries(h.runtime.samples)) {
    const value = key === 'evSessionTime' ? (atMs - (NOW - 1_800_000)) / 1000 : sample.value;
    h.run('shadow-router', { event: { type: 'SAMPLE', key, value, observedAtMs: atMs } });
  }
}
function prices(h) {
  const request = h.run('shadow-tibber-request');
  return h.run('shadow-tibber-response', { ...request, statusCode: 200, payload: priceBody() });
}
function ready(h = configured()) {
  boot(h);
  samples(h);
  samples(h);
  prices(h);
  return h;
}
function publish(h, result) {
  return (result?.[1] ?? []).flatMap(intent => (h.run('shadow-publish', intent) ?? []).flat().filter(Boolean));
}
const payloads = messages => messages.filter(m => m.topic).map(m => ({ ...m,
  payload: typeof m.payload === 'string' && m.payload.startsWith('{') ? JSON.parse(m.payload) : m.payload }));

// Breaks caught: literal source-ID dispatch after import, mixed-role scopes,
// payload-selected authority, lost correlation, and lost pre-init broker state.
for (const remapped of [false, true]) {
  const label = remapped ? 'remapped import' : 'original import';
  const fresh = () => ready(configured(harness(remapped)));
  const brokerStatus = (h, fill, source = 'shadow-mqtt-runtime') => h.core({
    role: 'http', key: 'soc', payload: { role: 'ledger', key: 'minSoc' },
    status: { source: { id: source, name: 'shadow-tibber-http', type: 'http request' }, fill, text: 'secret upstream text' },
  });
  for (const fill of ['red', 'green']) test(`${label}: broker ${fill} before init survives boot and deduplicates`, () => {
    const h = harness(remapped);
    assert.equal(brokerStatus(h, fill), null);
    configured(h);
    const booted = boot(h); samples(h); samples(h); prices(h);
    const output = payloads(publish(h, h.run('shadow-planner', booted)));
    assert.equal(h.runtime.brokerConnected, fill === 'green');
    assert.equal(output.filter(m => m.topic.startsWith('homeassistant/')).length, fill === 'green' ? 11 : 0);
    if (fill === 'red') {
      const connected = brokerStatus(h, 'green');
      assert.deepEqual(connected, { event: { type: 'BROKER_CONNECTED' } });
      assert.equal(payloads(publish(h, h.run('shadow-planner', connected)))
        .filter(m => m.topic.startsWith('homeassistant/')).length, 11);
    }
    assert.equal(brokerStatus(h, 'green', 'shadow-mqtt-retained'), null);
    assert.equal(brokerStatus(h, 'red'), null);
    assert.equal(h.runtime.brokerConnected, false);
    assert.deepEqual(publish(h, h.run('shadow-planner', { event: { type: 'TICK' } })), []);
    const reconnected = brokerStatus(h, 'green', 'shadow-mqtt-retained');
    assert.deepEqual(reconnected, { event: { type: 'BROKER_CONNECTED' } });
    const again = payloads(publish(h, h.run('shadow-planner', reconnected)));
    assert.equal(again.filter(m => m.topic.startsWith('homeassistant/')).length, 11);
    assert.equal(JSON.stringify(again).includes('secret'), false);
    assert.equal(brokerStatus(h, 'green'), null);
  });
  for (const timing of ['before-config', 'before-reads', 'between-reads']) {
    test(`${label}: early green waits for both invalid boot reads (${timing})`, () => {
      const h = harness(remapped);
      if (timing === 'before-config') assert.equal(brokerStatus(h, 'green'), null);
      configured(h);
      if (timing === 'before-reads') assert.deepEqual(publish(h, h.run('shadow-planner', brokerStatus(h, 'green'))), []);
      const requests = h.run('shadow-ledger-start')[0];
      assert.equal(h.run('shadow-publish', { kind: 'CONNECTED' }), null);
      assert.equal(h.run('shadow-ledger-collect', { ...requests[0], payload: Buffer.from('{corrupt') }), null);
      if (timing === 'between-reads') assert.deepEqual(publish(h, h.run('shadow-planner', brokerStatus(h, 'green'))), []);
      assert.equal(h.run('shadow-publish', { kind: 'CONNECTED' }), null);
      const booted = h.run('shadow-ledger-collect', { ...requests[1], error: { code: 'ENOENT' } });
      const output = payloads(publish(h, h.run('shadow-planner', booted)));
      assert.equal(output.filter(m => m.topic.startsWith('homeassistant/')).length, 11);
      assert.equal(h.runtime.view.plan.status, 'PLAN_INVALID');
      assert.equal(brokerStatus(h, 'green', 'shadow-mqtt-retained'), null);
    });
  }
  test(`${label}: early outage cancels the pending broker announcement`, () => {
    const h = harness(remapped);
    brokerStatus(h, 'green'); brokerStatus(h, 'red'); configured(h);
    assert.deepEqual(publish(h, h.run('shadow-planner', boot(h, '{corrupt', null))), []);
    assert.equal(payloads(publish(h, h.run('shadow-planner', brokerStatus(h, 'green'))))
      .filter(m => m.topic.startsWith('homeassistant/')).length, 11);
  });
  test(`${label}: only correlated HTTP catch erases the pending price`, () => {
    const h = fresh();
    const request = h.run('shadow-tibber-request');
    const before = plain(h.runtime.tariff);
    const error = { source: { id: 'shadow-tibber-http', name: 'shadow-mqtt-runtime', type: 'mqtt out' }, message: 'secret' };
    for (const change of [{ requestId: 'old' }, { generation: request.generation - 1 }]) {
      assert.equal(h.core({ ...request, ...change, error }), null);
      assert.ok(h.runtime.httpPending);
      assert.deepEqual(plain(h.runtime.tariff), before);
    }
    assert.equal(h.core({ ...request, status: { source: { id: 'shadow-tibber-http' }, fill: 'red' } }), null);
    assert.deepEqual(h.core({ ...request, role: 'broker', key: 'soc', error }), { event: { type: 'PRICE_INVALID' } });
    assert.equal(h.runtime.httpPending, null);
    assert.equal(h.runtime.tariff.code, 'PRICE_TRANSPORT_ERROR');
    assert.equal(h.runtime.tariff.currentOk, false);
    assert.ok(h.runtime.samples.soc);
    assert.equal(h.runtime.brokerConnected, null);
    assert.equal(h.run('shadow-tibber-response', { ...request, statusCode: 200, payload: priceBody() }), null);
    assert.equal(h.core({ ...request, error }), null);
  });
  test(`${label}: only correlated ledger catch invalidates the issued write`, () => {
    const h = fresh(); samples(h, 3);
    const write = h.run('shadow-planner', { event: { type: 'TICK' } })[0];
    const error = { source: { id: 'shadow-ledger-write', name: 'shadow-tibber-http', type: 'http request' }, message: 'secret' };
    const frozen = plain(h.runtime.io);
    for (const change of [{ requestId: 'old' }, { generation: write.generation - 1 }, { filename: '/tmp/wrong' }]) {
      assert.equal(h.core({ ...write, ...change, error }), null);
      assert.deepEqual(plain(h.runtime.io), frozen);
      assert.equal(h.runtime.ledger.ready, true);
    }
    assert.deepEqual(h.core({ ...write, error, role: 'http', key: 'soc' }), { event: { type: 'TICK' } });
    assert.equal(h.runtime.io, null);
    assert.equal(h.runtime.ledger.ready, false);
    assert.equal(h.run('shadow-ledger-verify', readback(write)), null);
    assert.ok(h.runtime.samples.soc);
  });
  for (const kind of ['status', 'error']) test(`${label}: all thirteen ${kind} envelopes invalidate only their scoped telemetry key`, () => {
    const h = fresh();
    const keys = ['soc', 'minSoc', 'evStatus', 'evMode', 'evSetCurrent', 'evMaxCurrent', 'evCurrent',
      'evPower', 'evL1Power', 'evL2Power', 'evL3Power', 'evSessionEnergy', 'evSessionTime'];
    for (const key of keys) {
      samples(h);
      assert.equal(h.core({ status: { source: { id: `shadow-input-${key}` }, fill: 'green' } }), null);
      const untouched = plain(h.runtime.samples);
      delete untouched[key];
      const envelope = { role: 'broker', key: key === 'soc' ? 'minSoc' : 'soc',
        payload: { role: 'http', key: 'evStatus' },
        [kind]: { source: { id: `shadow-input-${key}`, name: 'shadow-mqtt-runtime', type: 'mqtt out' },
          fill: 'red', message: 'secret', text: 'secret' } };
      assert.deepEqual(h.core(envelope), { event: { type: 'TELEMETRY_INVALID' } });
      assert.deepEqual(plain(h.runtime.samples), untouched);
      assert.equal(h.runtime.brokerConnected, null);
      assert.equal(h.runtime.tariff.code, 'OK');
    }
  });
  test(`${label}: foreign sources and ordinary file-in errors never enter a scoped role`, () => {
    const h = fresh();
    const before = plain(h.runtime);
    for (const id of ['foreign-source', 'shadow-ledger-read', 'shadow-ledger-readback', 'shadow-config']) {
      for (const kind of ['status', 'error']) {
        assert.equal(h.core({ role: 'broker', key: 'soc',
          [kind]: { source: { id }, fill: 'green', message: 'secret' } }), null);
      }
    }
    assert.deepEqual(plain(h.runtime), before);
  });
  test(`${label}: each reducer has only Core ingress from its own role`, () => {
    const h = harness(remapped);
    const graph = new Map(h.nodes.map(n => [n.id, n]));
    for (const ingress of h.nodes.filter(n => ['catch', 'status'].includes(n.type))) {
      assert.ok(ingress.scope?.length);
      const targets = ingress.wires.flat();
      if (targets.length === 0) continue;
      const scoped = ingress.scope.map(id => graph.get(id));
      const roles = new Set(scoped.map(n => n.type === 'mqtt out' ? 'broker' : n.type === 'http request' ? 'http' : n.id));
      assert.equal(roles.size, 1, 'one Core scope cannot grant multiple roles');
      for (const target of targets) {
        const parents = h.nodes.filter(n => n.wires?.flat().includes(target));
        assert.ok(parents.every(n => ['catch', 'status'].includes(n.type)), 'reducer is reachable only from scoped Core nodes');
        assert.deepEqual(new Set(parents.flatMap(n => n.scope)), new Set(ingress.scope));
      }
    }
  });
}

test('shadow flow has no hardware writer and accepts only fixed settings, telemetry and preview inputs', () => {
  assert.equal(flow.filter(n => n.type.startsWith('victron-output-')).length, 0);
  const settingsTopics = [
    'ess_control/cerbo/settings/ev_max_price_ct_per_kwh/set',
    'ess_control/cerbo/settings/house_battery_max_price_ct_per_kwh/set',
    'ess_control/cerbo/settings/ev_fallback_enabled/set',
    'ess_control/cerbo/settings/ev_fallback_hours/set',
    'ess_control/cerbo/settings/ev_fallback_target_soc/set',
    'ess_control/cerbo/settings/ev_fallback_usable_capacity_kwh/set',
  ];
  const socTopic = 'ess_control/cerbo/telemetry/tesla_soc';
  const previewTopics = ['ess_control/cerbo/preview/tesla/replan',
    'ess_control/cerbo/preview/tesla/soc/response'];
  assert.equal(byId.get('shadow-mqtt-broker').protocolVersion, '5',
    'retain-as-published requires MQTT 5, including messages sent after subscription');
  assert.deepEqual(flow.filter(n => n.type === 'mqtt in').map(n => n.topic), [socTopic, ...previewTopics, ...settingsTopics]);
  assert.deepEqual(flow.find(n => n.topic === socTopic).wires, [['shadow-tesla-soc']]);
  for (const topic of previewTopics) {
    const input = flow.find(n => n.topic === topic);
    assert.deepEqual(input.wires, [['shadow-tesla-preview-replan']]);
    assert.equal(input.rap, true, 'retained flag must survive delivery to validation');
    assert.equal(input.rh, 2, 'old retained commands must not be replayed on subscription');
  }
  assert.ok(flow.filter(n => /command|\/set|\/start|\/stop/i.test(n.topic ?? ''))
    .every(n => settingsTopics.includes(n.topic)));
  assert.ok(flow.every(n => !Object.hasOwn(n, 'initial')));
});

for (const remapped of [false, true]) test(`explicit preview refresh works after a connected restart (${remapped ? 'remapped' : 'original'})`, () => {
  const h = ready(configured(harness(remapped)));
  h.runtime.evFallbackConfig = { evFallbackEnabled: true, evFallbackHours: 6,
    evFallbackTargetSoc: 70, evFallbackUsableCapacityKwh: 75 };
  h.runtime.teslaSoc = { value: 44, observedAtMs: NOW - 1000, cableConnected: true };
  const physical = plain(h.runtime.teslaPlug);
  const ledger = plain(h.runtime.ledger.record);
  assert.equal(physical.pluggedAtMs, null);
  const requestId = '0123456789abcdef0123456789abcdef';
  const begin = { topic: 'ess_control/cerbo/preview/tesla/replan', retain: false,
    payload: JSON.stringify({ schema_version: 1, request_id: requestId,
      requested_at: new Date(NOW).toISOString() }) };
  const accepted = h.run('shadow-tesla-preview-replan', begin);
  let status = payloads(publish(h, h.run('shadow-planner', accepted)))
    .find(m => m.topic === 'ess_control/cerbo/status').payload;
  assert.equal(status.ev_fallback_preview.state, 'REFRESHING_SOC');
  assert.deepEqual(plain(h.runtime.teslaPlug), physical);
  h.time(NOW + 2000); refreshSamples(h, NOW + 2000);
  const response = { topic: 'ess_control/cerbo/preview/tesla/soc/response', retain: false,
    payload: JSON.stringify({ schema_version: 1, request_id: requestId, status: 'ok',
      soc: 45, observed_at: new Date(NOW + 1000).toISOString(), cable_connected: true }) };
  const updated = h.run('shadow-tesla-preview-replan', response);
  status = payloads(publish(h, h.run('shadow-planner', updated)))
    .find(m => m.topic === 'ess_control/cerbo/status').payload;
  assert.equal(status.ev_fallback_preview.state, 'BELOW_CAP');
  assert.equal(status.ev_fallback_preview.vehicle_soc, 45);
  assert.equal(status.ev_fallback_preview.soc_observed_at, new Date(NOW + 1000).toISOString());
  assert.equal(status.ev_fallback_preview.window_source, 'MANUAL');
  assert.equal(status.ev_fallback_preview.window_started_at, new Date(NOW).toISOString());
  assert.equal(status.ev_fallback_preview.plugged_at, null);
  assert.equal(status.ev_fallback_preview.deadline, new Date(NOW + 6 * 3_600_000).toISOString());
  assert.ok(status.ev_fallback_preview.cycles.length > 0);
  assert.equal(h.runtime.teslaSoc.value, 44, 'one-shot response does not rewrite the passive measurement');
  assert.deepEqual(plain(h.runtime.ledger.record), ledger, 'manual preview does not rewrite confirmed charging history');
  assert.equal(h.run('shadow-tesla-preview-replan', response), null, 'duplicate reply does not restart the window');
  const passive = h.run('shadow-tesla-soc', { topic: 'ess_control/cerbo/telemetry/tesla_soc',
    payload: JSON.stringify({ schema_version: 1, soc: 90, observed_at: new Date(NOW + 1500).toISOString(), cable_connected: true }) });
  h.runtime.lastStatusPublishedAtMs = null;
  status = payloads(publish(h, h.run('shadow-planner', passive)))
    .find(m => m.topic === 'ess_control/cerbo/status').payload;
  assert.equal(status.ev_fallback_preview.vehicle_soc, 45, 'uncorrelated passive source cannot replace the confirmed vehicle sample');
  assert.equal(status.ev_fallback_preview.last_soc_report.soc, 45);
  h.time(NOW + 2100);
  h.run('shadow-router', { event: { type: 'SAMPLE', key: 'evStatus', value: 0, observedAtMs: NOW + 2100 } });
  h.time(NOW + 2200);
  h.run('shadow-router', { event: { type: 'SAMPLE', key: 'evStatus', value: 6, observedAtMs: NOW + 2200 } });
  h.time(NOW + 2200);
  status = payloads(publish(h, h.run('shadow-planner', { event: { type: 'TICK' } })))
    .find(m => m.topic === 'ess_control/cerbo/status').payload;
  assert.equal(status.ev_fallback_preview.state, 'WAITING_FOR_SOC');
  assert.equal(status.ev_fallback_preview.window_source, undefined);
  assert.equal(status.ev_fallback_preview.cycles.length, 0, 'a new physical session cannot use the old explicit sample');
  assert.equal(h.run('shadow-tesla-preview-replan', response), null);
  h.time(NOW + 2300);
  const freshSoc = h.run('shadow-tesla-soc', { topic: 'ess_control/cerbo/telemetry/tesla_soc',
    payload: JSON.stringify({ schema_version: 1, soc: 45, observed_at: new Date(NOW + 2300).toISOString(), cable_connected: true }) });
  h.runtime.lastStatusPublishedAtMs = null;
  status = payloads(publish(h, h.run('shadow-planner', freshSoc)))
    .find(m => m.topic === 'ess_control/cerbo/status').payload;
  assert.equal(status.ev_fallback_preview.state, 'BELOW_CAP', 'new physical sessions still support automatic preview');
  assert.equal(status.ev_fallback_preview.plugged_at, new Date(NOW + 2200).toISOString());
  assert.equal(status.ev_fallback_preview.window_source, undefined);
  h.run('shadow-config', {}, 'initialize');
  assert.equal(h.run('shadow-tesla-preview-replan', response), null, 'pre-deploy reply cannot recreate a cleared request');
});

test('buffered replan requests cannot cross boot or connection epochs', () => {
  const request = requestedAtMs => ({ topic: 'ess_control/cerbo/preview/tesla/replan', retain: false,
    payload: JSON.stringify({ schema_version: 1, request_id: 'fedcba9876543210fedcba9876543210',
      requested_at: new Date(requestedAtMs).toISOString() }) });
  for (const breakKind of ['boot', 'disconnect', 'gap', 'inputFault']) {
    const h = ready(configured());
    let oldClick = NOW - 1000;
    if (breakKind === 'disconnect') {
      h.time(NOW + 500);
      h.run('shadow-router', { event: { type: 'SAMPLE', key: 'evStatus', value: 0, observedAtMs: NOW + 500 } });
      h.time(NOW + 1000);
      h.run('shadow-router', { event: { type: 'SAMPLE', key: 'evStatus', value: 6, observedAtMs: NOW + 1000 } });
    } else if (breakKind === 'gap') {
      oldClick = NOW + 30_000;
      h.time(NOW + 31_000);
      h.run('shadow-router', { event: { type: 'SAMPLE', key: 'evStatus', value: 6, observedAtMs: NOW + 31_000 } });
    } else if (breakKind === 'inputFault') {
      h.time(NOW + 500);
      h.core({ error: { source: { id: 'shadow-input-evStatus' }, message: 'test failure' } });
      h.time(NOW + 1000);
      h.run('shadow-router', { event: { type: 'SAMPLE', key: 'evStatus', value: 6, observedAtMs: NOW + 1000 } });
    }
    assert.equal(h.run('shadow-tesla-preview-replan', request(oldClick)), null, breakKind);
    assert.equal(h.runtime.teslaPreviewReplan ?? null, null, breakKind);
  }
});

for (const phase of ['PENDING', 'READY']) test(`evStatus input fault immediately invalidates an active ${phase} manual preview`, () => {
  const h = ready(configured());
  const requestId = '00112233445566778899aabbccddeeff';
  h.run('shadow-tesla-preview-replan', { topic: 'ess_control/cerbo/preview/tesla/replan',
    payload: JSON.stringify({ schema_version: 1, request_id: requestId, requested_at: new Date(NOW).toISOString() }) });
  const response = { topic: 'ess_control/cerbo/preview/tesla/soc/response',
    payload: JSON.stringify({ schema_version: 1, request_id: requestId, status: 'ok',
      soc: 45, observed_at: new Date(NOW + 1).toISOString(), cable_connected: true }) };
  if (phase === 'READY') { h.time(NOW + 1000); h.run('shadow-tesla-preview-replan', response); }
  assert.equal(h.runtime.teslaPreviewReplan.phase, phase);
  h.time(NOW + 2000);
  const delayedTick = h.core({ error: { source: { id: 'shadow-input-evStatus' }, message: 'test input fault' } });
  assert.equal(h.runtime.teslaPreviewReplan.phase, 'FAILED', 'fault invalidation cannot wait for a later planner tick');
  h.time(NOW + 3000);
  h.run('shadow-router', { event: { type: 'SAMPLE', key: 'evStatus', value: 6, observedAtMs: NOW + 3000 } });
  h.run('shadow-planner', delayedTick);
  assert.equal(h.run('shadow-tesla-preview-replan', response), null);
  assert.equal(h.runtime.teslaPreviewReplan.phase, 'FAILED', 'a restored sample cannot hide the observed input break');
});

test('generated Shadow flow observes a plug, ingests fresh SoC and publishes a separate fallback preview', () => {
  const h = configured();
  boot(h);
  h.runtime.evFallbackConfig = { evFallbackEnabled: true, evFallbackHours: 6,
    evFallbackTargetSoc: 50, evFallbackUsableCapacityKwh: 60 };
  h.run('shadow-router', { event: { type: 'SAMPLE', key: 'evStatus', value: 0, observedAtMs: NOW - 500 } });
  samples(h);
  const request = h.run('shadow-tibber-request');
  const body = priceBody();
  body.data.viewer.homes[0].currentSubscription.priceInfo.today
    .forEach((slot, i) => { slot.total = [0.52, 0.38, 0.30, 0.51, 0.31, 0.35, 0.48][i % 7]; });
  h.run('shadow-tibber-response', { ...request, statusCode: 200, payload: body });
  const topic = 'ess_control/cerbo/telemetry/tesla_soc';
  const payload = JSON.stringify({ schema_version: 1, soc: 20, observed_at: new Date(NOW).toISOString() });
  assert.equal(h.run('shadow-tesla-soc', { topic, payload, retain: true }), null);
  const trigger = h.run('shadow-tesla-soc', { topic, payload });
  const observedAt = new Date(NOW - 2_000).toISOString();
  h.setWallboxTestResult({ phase: 'IDLE', reason: 'VEHICLE_STOPPED', observed_at: observedAt, diagnostic: 'private' });
  const output = payloads(publish(h, h.run('shadow-planner', trigger)));
  const status = output.find(m => m.topic.endsWith('/status')).payload;
  assert.deepEqual(status.wallbox_test_result, { phase: 'IDLE', reason: 'VEHICLE_STOPPED', observed_at: observedAt });
  const preview = status.ev_fallback_preview;
  assert.equal(preview.state, 'FALLBACK');
  assert.deepEqual(preview.cycles.map(c => c.price_eur_per_kwh), [0.3, 0.31]);
  assert.equal(preview.target_soc, 50);
  assert.equal(preview.soc_observed_at, new Date(NOW).toISOString());
  assert.deepEqual(preview.last_soc_report, { soc: 20, observed_at: new Date(NOW).toISOString() });
  assert.equal(preview.deadline, new Date(NOW + 6 * 3_600_000).toISOString());
  assert.ok(!Object.hasOwn(preview, 'actions'));
});

test('generated Shadow publisher reports Tesla price windows on the existing status topic when unplugged', () => {
  const h = configured(harness(false, buildEssShadowFlow()));
  boot(h, '{broken', null);
  samples(h, 0, NOW, 0);
  h.run('shadow-router', { event: { type: 'SAMPLE', key: 'evStatus', value: 0, observedAtMs: NOW } });
  const request = h.run('shadow-tibber-request');
  const body = priceBody();
  const info = body.data.viewer.homes[0].currentSubscription.priceInfo;
  info.today = [{ startsAt: '2026-11-01T22:00:00Z', total: 0.45 }];
  info.tomorrow = [
    { startsAt: '2026-11-01T23:00:00Z', total: 0.3 },
    { startsAt: '2026-11-02T00:00:00Z', total: -0.06 },
    { startsAt: '2026-11-02T01:00:00Z', total: 0.42 },
  ];
  const event = h.run('shadow-tibber-response', { ...request, statusCode: 200, payload: body });
  const outgoing = payloads(publish(h, h.run('shadow-planner', event)));
  assert.deepEqual(outgoing.map(message => message.topic), ['ess_control/cerbo/status', 'ess_control/cerbo/plan']);
  const status = outgoing[0].payload;
  assert.equal(status.availability, 'offline');
  assert.equal(status.ev_connected, false);
  assert.equal(status.plan_status, 'PLAN_INVALID');
  assert.deepEqual(outgoing[1].payload.cycles, []);
  assert.deepEqual(status.ev_price_opportunities, {
    schema_version: 1, state: 'READY', observed_at: '2026-11-01T22:00:00.000Z',
    fetched_at: '2026-11-01T22:00:00.000Z', valid_until: '2026-11-01T22:10:00.000Z',
    coverage_end: '2026-11-02T02:00:00.000Z', price_limit_eur_per_kwh: 0.3,
    windows: [{
      id: 'ts-1793574000000', start: '2026-11-01T23:00:00.000Z', end: '2026-11-02T01:00:00.000Z',
      min_price_eur_per_kwh: -0.06, max_price_eur_per_kwh: 0.3,
    }],
  });
});

for (const outage of [false, true]) test(`generated Shadow publisher retains the ongoing Tesla window across a midnight tariff refresh (${outage ? 'after failed poll' : 'healthy poll'})`, () => {
  const h = configured(harness(false, buildEssShadowFlow()));
  h.time(Date.parse('2026-11-29T22:59:45Z'));
  boot(h, '{broken', null);
  const projectStatus = event => {
    const output = payloads(publish(h, h.run('shadow-planner', event)));
    return output.find(message => message.topic === 'ess_control/cerbo/status').payload.ev_price_opportunities;
  };
  const fetchStatus = (now, today, tomorrow) => {
    h.time(Date.parse(now));
    const request = h.run('shadow-tibber-request');
    const body = priceBody();
    const info = body.data.viewer.homes[0].currentSubscription.priceInfo;
    info.today = today.map(([startsAt, total]) => ({ startsAt, total }));
    info.tomorrow = tomorrow.map(([startsAt, total]) => ({ startsAt, total }));
    const event = h.run('shadow-tibber-response', { ...request, statusCode: 200, payload: body });
    return projectStatus(event);
  };
  const before = fetchStatus('2026-11-29T22:59:45Z', [
    ['2026-11-29T21:00:00Z', 0.45], ['2026-11-29T22:00:00Z', -0.08],
  ], [
    ['2026-11-29T23:00:00Z', 0.18], ['2026-11-30T00:00:00Z', 0.28],
    ['2026-11-30T01:00:00Z', 0.2], ['2026-11-30T02:00:00Z', 0.4],
  ]);
  const refreshedPrices = [
    ['2026-11-29T23:00:00Z', 0.2], ['2026-11-30T00:00:00Z', 0.55],
    ['2026-11-30T01:00:00Z', 0.17], ['2026-11-30T02:00:00Z', 0.4],
  ];
  if (outage) {
    h.time(Date.parse('2026-11-29T23:00:00Z'));
    const request = h.run('shadow-tibber-request');
    const event = h.run('shadow-tibber-response', { ...request, statusCode: 500 });
    assert.deepEqual(projectStatus(event), {
      schema_version: 1, state: 'UNAVAILABLE', observed_at: '2026-11-29T23:00:00.000Z',
      fetched_at: null, valid_until: null, coverage_end: null, price_limit_eur_per_kwh: 0.3, windows: [],
    });
  }
  const after = fetchStatus('2026-11-29T23:00:15Z', refreshedPrices, []);
  const repeated = fetchStatus('2026-11-29T23:05:15Z', refreshedPrices, []);
  assert.equal(before.windows[0].start, '2026-11-29T22:00:00.000Z');
  for (const result of [after, repeated]) {
    assert.deepEqual(result.windows[0], {
      id: before.windows[0].id, start: '2026-11-29T22:00:00.000Z', end: '2026-11-30T00:00:00.000Z',
      min_price_eur_per_kwh: -0.08, max_price_eur_per_kwh: 0.2,
    });
    assert.equal(result.windows[1].start, '2026-11-30T01:00:00.000Z');
    assert.equal(result.windows[1].max_price_eur_per_kwh, 0.17);
  }
  assert.equal(after.fetched_at, '2026-11-29T23:00:15.000Z');
  assert.equal(after.valid_until, '2026-11-29T23:10:15.000Z');
  assert.equal(after.coverage_end, '2026-11-30T03:00:00.000Z');
});

test('project the fixed read-only Venus Dynamic ESS schedule through the generated Shadow flow', () => {
  const h = ready(configured(harness(true)));
  const HOUR = 3_600_000;
  const iso = ms => new Date(ms).toISOString();
  const send = (key, payload) => {
    const node = byId.get('shadow-dess-input-' + key);
    assert.equal(node?.type, 'victron-input-custom');
    assert.deepEqual(node.wires, [['shadow-dess-collect']]);
    h.run('shadow-dess-collect', { topic: node.name, payload, _private: 'source envelope' });
  };
  const row = (index, startMs, target, legacy) => {
    send(index + '-start', startMs / 1000);
    send(index + '-duration', 3600);
    send(index + '-target', target);
    send(index + '-legacy', legacy);
  };
  const project = () => {
    h.runtime.lastStatusPublishedAtMs = null;
    h.run('shadow-planner', { event: { type: 'TICK' } });
    const [runtime] = h.run('shadow-publish', { kind: 'STATUS' });
    return JSON.parse(runtime.find(msg => msg.topic.endsWith('/status')).payload).dynamic_ess;
  };
  send('mode', 1);
  send('active', 1);
  send('target', 60.5);
  row(13, NOW, 60.5, 60);
  row(14, NOW + HOUR, 0, 70);
  row(46, NOW + 3 * HOUR, 80, 80);
  h.time(NOW + 3000);
  assert.deepEqual(project(), {
    state: 'ACTIVE', observed_at: iso(NOW), target_soc: 60.5,
    slots: [
      { start: iso(NOW), end: iso(NOW + HOUR), target_soc: 60.5, trend: 'CHARGE' },
      { start: iso(NOW + HOUR), end: iso(NOW + 2 * HOUR), target_soc: 70, trend: 'CHARGE' },
    ],
    coverage_end: iso(NOW + 2 * HOUR),
  });
  row(40, NOW + HOUR / 2, 90, 90);
  assert.deepEqual(project().slots, [], 'a partial update clears the snapshot temporarily');
  h.time(NOW + 6000);
  assert.deepEqual(project().slots, [], 'overlapping rows cannot prove a schedule');
  send('mode', 0);
  assert.equal(project().state, 'OFF');
  h.time(NOW + 130_000);
  assert.equal(project().state, 'UNAVAILABLE');
});

test('project signed measured grid and battery power only when all needed readings are fresh', () => {
  const h = ready();
  const write = (key, payload) => h.run('shadow-dess-collect', { topic: 'DESS ' + key, payload });
  const status = () => {
    h.runtime.lastStatusPublishedAtMs = null;
    h.run('shadow-planner', { event: { type: 'TICK' } });
    const [runtime] = h.run('shadow-publish', { kind: 'STATUS' });
    return JSON.parse(runtime.find(msg => msg.topic.endsWith('/status')).payload).power_now;
  };
  write('battery-power', -3000);
  write('grid-phases', 3);
  write('grid-l1', 1000);
  write('grid-l2', -200);
  assert.deepEqual(status(), { observed_at: new Date(NOW).toISOString(), grid_kw: null, battery_kw: -3 });
  write('grid-l3', 400);
  assert.equal(status().grid_kw, 1.2);
  h.time(NOW + 31_000);
  assert.equal(status(), undefined);
});

test('the generated flow replans all cheap house windows using configured Victron charge values', () => {
  const h = ready();
  const HOUR = 3_600_000;
  const iso = ms => new Date(ms).toISOString();
  const inputs = { 'battery-capacity': 20, 'battery-charge-limit': 5, 'system-efficiency': 80 };
  for (const [key, payload] of Object.entries(inputs)) {
    const input = byId.get('shadow-dess-input-' + key);
    assert.equal(input?.type, 'victron-input-custom');
    h.run('shadow-dess-collect', { topic: input.name, payload });
  }
  const request = h.run('shadow-tibber-request');
  const body = priceBody();
  const info = body.data.viewer.homes[0].currentSubscription.priceInfo;
  info.today = [0.41, 0.29, 0.40, 0.25, 0.50, 0.33, 0.45, 0.50, 0.49]
    .map((total, index) => ({ total, startsAt: iso(NOW + index * HOUR) }));
  h.run('shadow-tibber-response', { ...request, statusCode: 200, payload: body });
  const forecast = cap => {
    h.runtime.houseBatteryConfig.maxPriceEurPerKwh = cap;
    h.runtime.lastStatusPublishedAtMs = null;
    const messages = payloads(publish(h, h.run('shadow-planner', { event: { type: 'PLAN_TICK' } })));
    return messages.find(msg => msg.topic.endsWith('/status')).payload.house_battery_forecast;
  };
  const first = forecast(0.26);
  assert.equal(first.state, 'PARTIAL');
  assert.equal(first.capacity_kwh, 20);
  assert.equal(first.max_charge_kw, 5);
  assert.deepEqual(first.cheap_windows.map(window => window.start), [iso(NOW + 3 * HOUR)]);
  const second = forecast(0.34);
  assert.equal(second.state, 'READY');
  assert.deepEqual(second.cheap_windows.map(window => window.start), [iso(NOW + HOUR), iso(NOW + 3 * HOUR), iso(NOW + 5 * HOUR)]);
  assert.equal(second.cycles.length, 2);
  assert.equal(second.cycles.at(-1).soc_to, 80);
  assert.ok(second.target_at);
  samples(h, 2);
  h.runtime.samples.soc.value = 70;
  const updated = forecast(0.34);
  assert.ok(updated.required_kwh < second.required_kwh);
  assert.equal(updated.cheap_windows.length, second.cheap_windows.length);
  refreshSamples(h, NOW + 29_000);
  const aboutToExpire = forecast(0.34);
  assert.equal(aboutToExpire.valid_until, iso(NOW + 30_000));
  assert.ok(Date.parse(aboutToExpire.tariff_valid_until) > NOW + 30_000);
  refreshSamples(h, NOW + 30_000);
  const expiredModel = forecast(0.34);
  assert.equal(expiredModel.state, 'MODEL_REQUIRED');
  assert.equal(expiredModel.cheap_windows.length, 3);
  assert.deepEqual(expiredModel.cycles, []);
});

test('only a correlated optional VRM read adds a sanitized whole-site import forecast', () => {
  const h = ready();
  assert.equal(h.run('shadow-vrm-request'), null);
  h.setProcessVariable('ESS_VRM_SITE_ID', '12345');
  h.setProcessVariable('ESS_VRM_ACCESS_TOKEN', 'synthetic-access-token');
  for (const [name, payload] of [['mode', 1], ['active', 1], ['target', 60]]) {
    h.run('shadow-dess-collect', { topic: 'DESS ' + name, payload });
  }
  const request = h.run('shadow-vrm-request', { url: 'https://invalid.example' });
  assert.match(request.url, /^https:\/\/vrmapi\.victronenergy\.com\/v2\/installations\/12345\/stats\?/);
  assert.equal(request.followRedirects, false);
  const status = () => {
    h.runtime.lastStatusPublishedAtMs = null;
    h.run('shadow-planner', { event: { type: 'TICK' } });
    const [runtime] = h.run('shadow-publish', { kind: 'STATUS' });
    return JSON.parse(runtime.find(msg => msg.topic.endsWith('/status')).payload);
  };
  const payload = JSON.stringify({ success: true, records: { vrm_to_grid_fc: [[NOW, -2000]], raw: 'private' } });
  assert.equal(h.run('shadow-vrm-response', { ...request, requestId: 'obsolete', statusCode: 200, payload }), null);
  assert.equal(status().dynamic_ess.grid_import, undefined);
  h.run('shadow-vrm-response', { ...request, statusCode: 200, payload });
  const resolved = status();
  assert.deepEqual(resolved.dynamic_ess.grid_import.slots, [{
    start: new Date(NOW).toISOString(), end: new Date(NOW + 900_000).toISOString(), import_kw: 8,
  }]);
  assert.doesNotMatch(JSON.stringify(resolved), /private|synthetic-access-token/);
  const retry = h.run('shadow-vrm-request');
  h.run('shadow-vrm-response', { requestId: retry.requestId, generation: retry.generation, statusCode: 403 });
  assert.equal(status().dynamic_ess.grid_import, undefined);
});

test('all installation-specific services and credentials are blank', () => {
  const ordinary = flow.filter(n => n.type.startsWith('victron-input-') && n.type !== 'victron-input-custom');
  assert.ok(ordinary.every(n => n.service === ''));
  assert.equal(/Bearer |serialNumber|deviceSerial/i.test(bytes), false);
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
    'http request', 'catch', 'status', 'debug', 'mqtt out', 'mqtt in', 'mqtt-broker', 'group', 'victron-input-custom',
    'victron-input-system', 'victron-input-ess', 'victron-input-evcharger']);
  for (const node of flow) {
    assert.ok(allowed.has(node.type), node.type);
    for (const target of (node.wires ?? []).flat()) assert.ok(byId.has(target), target);
    if (node.type === 'mqtt out') assert.deepEqual(node.wires, []);
  }
});

test('all thirteen inputs select only the required read paths', () => {
  const ordinary = flow.filter(n => n.type.startsWith('victron-input-') && n.type !== 'victron-input-custom');
  const inputPaths = ordinary.map(n => [n.type, n.path]);
  assert.deepEqual(inputPaths, [
    ['victron-input-system', '/Dc/Battery/Soc'],
    ['victron-input-ess', '/Settings/CGwacs/BatteryLife/MinimumSocLimit'],
    ...['/Status', '/Mode', '/SetCurrent', '/MaxCurrent', '/Current', '/Ac/Power',
      '/Ac/L1/Power', '/Ac/L2/Power', '/Ac/L3/Power', '/Session/Energy', '/Session/Time']
      .map(path => ['victron-input-evcharger', path]),
  ]);
  assert.ok(ordinary.every(n => Object.keys(n.serviceObj).length === 0 && n.onlyChanges === false));
  const dess = flow.filter(n => n.type === 'victron-input-custom');
  assert.equal(dess.length, 203);
  assert.equal(new Set(dess.map(n => n.path)).size, dess.length);
  for (const node of dess) {
    const path = node.path;
    assert.match(path, /^\/(?:Settings\/DynamicEss\/(?:Mode|BatteryCapacity|BatteryChargeLimit|SystemEfficiency|Schedule\/\d+\/(?:Start|Duration|TargetSoc|Soc))|DynamicEss\/(?:Active|TargetSoc)|Dc\/Battery\/Power|Ac\/Grid\/(?:NumberOfPhases|L[1-3]\/Power))$/);
    assert.equal(node.service, 'com.victronenergy.' + (path.startsWith('/Settings/') ? 'settings' : 'system'));
    assert.equal(node.onlyChanges, false);
    assert.equal(node.g, 'shadow-dess-inputs');
    assert.deepEqual(node.wires, [['shadow-dess-collect']]);
  }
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

test('File In catches consume only duplicate native errors and retain correlated output', () => {
  const targets = {
    'shadow-ledger-read': 'shadow-ledger-collect',
    'shadow-ledger-readback': 'shadow-ledger-verify',
    'shadow-recovery-read': 'shadow-recovery-result',
    'shadow-recovery-readback': 'shadow-recovery-result',
    'shadow-price-settings-read': 'shadow-price-settings',
  };
  const catcher = byId.get('shadow-catch-file-read');
  assert.equal(catcher?.type, 'catch');
  assert.equal(catcher.uncaught, false);
  assert.deepEqual(new Set(catcher.scope), new Set(Object.keys(targets)));
  assert.equal(catcher.wires.flat().length, 0);
  for (const [source, target] of Object.entries(targets)) {
    const reader = byId.get(source);
    assert.equal(reader.sendError, true);
    assert.equal(reader.allProps, true);
    assert.deepEqual(reader.wires, [[target]]);
    assert.deepEqual(flow.filter(n => n.type === 'catch' && n.scope?.includes(source)).map(n => n.id), [catcher.id]);
  }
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

test('corrupt sibling blocks usable balance; two valid slots select the highest sequence', () => {
  for (const [a, b, slot, sequence] of [
    ['{torn', JSON.stringify(record()), 'b', 7],
    [JSON.stringify(record()), '{torn', 'a', 7],
    [JSON.stringify(record()), JSON.stringify(record({ sequence: 9 })), 'b', 9],
  ]) {
    const h = configured();
    boot(h, a, b);
    const corrupt = a === '{torn' || b === '{torn';
    assert.equal(h.runtime.ledger.ready, !corrupt);
    assert.equal(h.runtime.ledger.slot, corrupt ? null : slot);
    assert.equal(h.runtime.ledger.record?.sequence, corrupt ? undefined : sequence);
  }
});

test('two corrupt slots publish only sanitized status and an invalid plan', () => {
  const h = configured();
  const event = boot(h, '{secret-body', '{secret-error');
  const outgoing = payloads(publish(h, h.run('shadow-planner', event)));
  assert.deepEqual(outgoing.map(m => m.topic), ['ess_control/cerbo/status', 'ess_control/cerbo/plan']);
  assert.equal(outgoing[0].payload.availability, 'offline');
  assert.equal(outgoing[1].payload.status, 'PLAN_INVALID');
  assert.equal(outgoing[1].payload.reason, 'SESSION_LEDGER_INVALID');
  assert.equal(JSON.stringify(outgoing).includes('secret'), false);
  assert.equal(h.runtime.io, null);
});

test('corrupt boot status exposes good prices on cadence while the ledger remains blocked', () => {
  const h = configured();
  const broker = fill => h.core({ status: { source: { id: 'shadow-mqtt-runtime' }, fill } });
  const tick = { event: { type: 'TICK' } };
  const requests = h.run('shadow-ledger-start')[0];
  samples(h); prices(h);
  assert.equal(h.run('shadow-ledger-collect', { ...requests[0], payload: Buffer.from('{secret') }), null);
  assert.deepEqual(publish(h, h.run('shadow-planner', broker('green'))), []);
  assert.equal(h.run('shadow-publish', { kind: 'STATUS' }), null);
  const event = h.run('shadow-ledger-collect', { ...requests[1], error: { code: 'ENOENT' } });
  const outgoing = payloads(publish(h, h.run('shadow-planner', event)));
  const status = outgoing.find(m => m.topic.endsWith('/status'));
  const plan = outgoing.find(m => m.topic.endsWith('/plan')).payload;
  assert.ok(status);
  assert.equal(status.retain, false);
  assert.equal(status.payload.schema_version, 1);
  assert.match(status.payload.plan_id, /^fnv1a-[0-9a-f]{8}$/);
  assert.equal(status.payload.plan_id, plan.plan_id);
  assert.equal(status.payload.availability, 'offline');
  assert.equal(status.payload.plan_status, 'PLAN_INVALID');
  assert.equal(status.payload.reason, 'SESSION_LEDGER_INVALID');
  assert.equal(status.payload.tariff_reason, 'OK');
  assert.equal(status.payload.current_price_eur_per_kwh, 0.2);
  assert.equal(plan.status, 'PLAN_INVALID');
  assert.equal(plan.reason, 'SESSION_LEDGER_INVALID');
  assert.equal(plan.valid_until, null);
  assert.deepEqual(plan.cycles, []);
  assert.equal(JSON.stringify(outgoing).includes('secret'), false);
  h.time(NOW + 9999);
  assert.deepEqual(publish(h, h.run('shadow-planner', tick)), []);
  h.time(NOW + 10000);
  assert.deepEqual(publish(h, h.run('shadow-planner', tick)).map(m => m.topic), ['ess_control/cerbo/status']);
  assert.equal(broker('red'), null);
  h.time(NOW + 20000);
  assert.deepEqual(publish(h, h.run('shadow-planner', tick)), []);
});

test('unreadable storage fails closed even when the other slot is valid', () => {
  const h = configured();
  const requests = h.run('shadow-ledger-start')[0];
  h.run('shadow-ledger-collect', { ...requests[0], error: { code: 'EACCES', message: 'secret' } });
  const event = h.run('shadow-ledger-collect', { ...requests[1],
    payload: filePayload('shadow-ledger-read', Buffer.from(JSON.stringify(record()), 'utf8')) });
  assert.equal(h.runtime.ledger.ready, false);
  const output = payloads(publish(h, h.run('shadow-planner', event)));
  assert.equal(output.find(m => m.topic.endsWith('/status'))?.payload.reason, 'SESSION_LEDGER_INVALID');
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
  samples(h);
  prices(h);
  const first = h.run('shadow-planner', { event: { type: 'TICK' } })[0];
  assert.equal(first.filename, `${PREFIX}-a.json`);
  assert.equal(h.runtime.ledger.record, null);
  samples(h, 3, NOW + 150_000);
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

test('Saturday price is published with age and tariff reason while restart uncertainty blocks the plan', () => {
  const h = configured();
  const now = Date.parse('2026-11-07T13:04:38.259Z');
  assert.deepEqual(plain(h.runtime.houseBatteryConfig), { targetMinSoc: 80, maxPriceEurPerKwh: null });
  h.runtime.houseBatteryConfig.maxPriceEurPerKwh = 0.2;
  h.time(now);
  boot(h, JSON.stringify(record({ connected: false, lastSessionStartMs: null,
    disconnectedAtMs: NOW - 300_000 })));
  samples(h, 4.54, now, 0);
  const request = h.run('shadow-tibber-request');
  const body = priceBody();
  const info = body.data.viewer.homes[0].currentSubscription.priceInfo;
  info.today = Array.from({ length: 24 }, (_, i) => ({ total: 0.2,
    startsAt: new Date(Date.parse('2026-11-06T23:00:00Z') + i * 3_600_000).toISOString() }));
  info.tomorrow = Array.from({ length: 24 }, (_, i) => ({ total: 0.21,
    startsAt: new Date(Date.parse('2026-11-07T23:00:00Z') + i * 3_600_000).toISOString() }));
  const event = h.run('shadow-tibber-response', { ...request, statusCode: 200, payload: body });
  h.time(now + 1000);
  const output = payloads(publish(h, h.run('shadow-planner', event)));
  const status = output.find(m => m.topic.endsWith('/status')).payload;
  const plan = output.find(m => m.topic.endsWith('/plan')).payload;
  assert.equal(status.reason, 'SESSION_RESTART_UNCERTAIN');
  assert.equal(status.tariff_reason, 'PRICE_HORIZON_INCOMPLETE');
  assert.equal(status.current_price_eur_per_kwh, 0.2);
  assert.equal(status.price_age_s, 1);
  assert.equal(status.ev_max_price_eur_per_kwh, 0.3);
  assert.deepEqual(status.house_battery_preview, {
    state: 'PLANNED', battery_soc: 55, baseline_min_soc: 20, target_min_soc: 80,
    max_price_eur_per_kwh: 0.2, start: '2026-11-07T13:00:00.000Z',
    end: '2026-11-07T23:00:00.000Z', valid_until: '2026-11-07T13:05:08.259Z',
  });
  assert.deepEqual(status.price_horizon, { start: '2026-11-07T14:00:00.000Z', interval_minutes: 60,
    prices: [...Array(9).fill(0.2), ...Array(24).fill(0.21)], valid_until: '2026-11-07T13:14:38.259Z' });
  assert.equal(plan.status, 'PLAN_INVALID');
  assert.deepEqual(plan.cycles, []);
  assert.equal(h.runtime.tariff.ok, false);
  h.time(now + 10_000);
  h.run('shadow-planner', { event: { type: 'TICK' } });
  assert.equal(h.runtime.view.tariff.ok, false);
  assert.equal(h.runtime.view.tariff.currentOk, true);
  assert.equal(h.runtime.view.tariff.code, 'PRICE_HORIZON_INCOMPLETE');
});

test('status publishes the today-only horizon with the original fetch and configured expiry', () => {
  const h = configured();
  h.runtime.config.config.maxPriceAgeSeconds = 40;
  const start = Date.parse('2026-11-01T22:15:00Z');
  const body = priceBody();
  body.data.viewer.homes[0].currentSubscription.priceInfo.today = [0.2, -0.1, 0, 0.89].map((total, i) => ({
    total, startsAt: new Date(start + (i - 1) * 900_000).toISOString(),
  }));
  boot(h); samples(h);
  const request = h.run('shadow-tibber-request');
  h.time(NOW + 5000);
  const event = h.run('shadow-tibber-response', { ...request, statusCode: 200, payload: body });
  const statusAt = (time, trigger) => {
    h.time(time);
    const output = payloads(publish(h, h.run('shadow-planner', trigger)));
    return output.find(m => m.topic.endsWith('/status')).payload;
  };
  const fresh = statusAt(NOW + 10_000, event);
  assert.equal(fresh.tariff_reason, 'PRICE_HORIZON_INCOMPLETE');
  assert.deepEqual(fresh.price_horizon, { start: '2026-11-01T22:15:00.000Z', interval_minutes: 15,
    prices: [-0.1, 0, 0.89], valid_until: '2026-11-01T22:00:40.000Z' });
  const expired = statusAt(NOW + 40_001, { event: { type: 'TICK' } });
  assert.equal(expired.tariff_reason, 'PRICE_STALE');
  assert.equal(expired.price_horizon, null);
});

test('price ticks advance intervals, expire freshness and detect uncovered now without reviving incomplete plans', () => {
  const h = ready();
  const boundary = NOW + 3_600_000;
  h.time(boundary - 1000);
  const request = h.run('shadow-tibber-request');
  const body = priceBody();
  body.data.viewer.homes[0].currentSubscription.priceInfo.today[1].total = 0;
  h.run('shadow-tibber-response', { ...request, statusCode: 200, payload: body });
  h.run('shadow-planner', { event: { type: 'TICK' } });
  assert.equal(h.runtime.view.tariff.currentPrice, 0.2);
  h.time(boundary);
  h.run('shadow-planner', { event: { type: 'TICK' } });
  assert.equal(h.runtime.view.tariff.currentPrice, 0);
  assert.equal(h.runtime.view.tariff.currentOk, true);
  assert.equal(h.runtime.view.tariff.ageMs, 1000);
  h.time(boundary + 599_001);
  h.run('shadow-planner', { event: { type: 'TICK' } });
  assert.equal(h.runtime.view.tariff.currentOk, false);
  assert.equal(h.runtime.view.tariff.code, 'PRICE_STALE');
  h.time(NOW + 9 * 3_600_000);
  h.run('shadow-planner', { event: { type: 'TICK' } });
  assert.equal(h.runtime.view.tariff.currentOk, false);
  assert.equal(h.runtime.view.tariff.currentPrice, null);
  // Fresh data with no current interval must fail independently of its fetch age.
  h.time(NOW + 8 * 3_600_000 + 3599_000);
  prices(h);
  h.time(NOW + 9 * 3_600_000);
  h.run('shadow-planner', { event: { type: 'TICK' } });
  assert.equal(h.runtime.view.tariff.code, 'PRICE_NOW_NOT_COVERED');
});

for (const [name, envelope, code] of [
  ['unauthorized', { statusCode: 401, payload: 'secret' }, 'PRICE_HTTP_UNAUTHORIZED'],
  ['forbidden', { statusCode: 403, payload: 'secret' }, 'PRICE_HTTP_UNAUTHORIZED'],
  ['GraphQL invalid token', { statusCode: 200, payload: { ...priceBody(), errors: [
    { message: ' \tInVaLiD ToKeN\n ', extensions: { private: 'secret' } },
  ] } }, 'PRICE_GRAPHQL_UNAUTHORIZED'],
  ['GraphQL unauthenticated code', { statusCode: 200, payload: { errors: [
    { message: 'secret', extensions: { code: 'UNAUTHENTICATED', private: 'secret' } },
  ] } }, 'PRICE_GRAPHQL_UNAUTHORIZED'],
  ['GraphQL near match', { statusCode: 200, payload: { errors: [
    { message: 'invalid token secret', extensions: { code: 'unauthenticated' } },
  ] } }, 'PRICE_GRAPHQL_ERROR'],
  ['HTTP error', { statusCode: 503, payload: 'secret' }, 'PRICE_HTTP_ERROR'],
  ['bad JSON', { statusCode: 200, payload: '{secret' }, 'PRICE_JSON_INVALID'],
  ['response transport', { statusCode: 200, error: { message: 'secret' }, payload: priceBody() }, 'PRICE_TRANSPORT_ERROR'],
  ['transport', { error: { source: { id: 'shadow-tibber-http' }, message: 'secret' } }, 'PRICE_TRANSPORT_ERROR'],
]) test(`${name} erases old price data and retains only its fixed reason`, () => {
  const h = ready();
  const request = h.run('shadow-tibber-request');
  const receive = envelope => name === 'transport' ? h.core(envelope) : h.run('shadow-tibber-response', envelope);
  const before = plain(h.runtime.tariff);
  for (const change of [{ requestId: 'old' }, { generation: request.generation - 1 }]) {
    assert.equal(receive({ ...request, ...change, ...envelope }), null);
    assert.deepEqual(plain(h.runtime.tariff), before);
  }
  const event = receive({ ...request, ...envelope });
  assert.equal(h.runtime.tariff?.code, code);
  assert.equal(h.runtime.tariff?.currentOk, false);
  assert.equal(h.runtime.tariff?.currentPrice, null);
  assert.deepEqual(plain(h.runtime.tariff?.intervals), []);
  const output = payloads(publish(h, h.run('shadow-planner', event)));
  const status = output.find(m => m.topic.endsWith('/status')).payload;
  assert.equal(status.tariff_reason, code);
  assert.equal(status.current_price_eur_per_kwh, null);
  assert.equal(status.price_horizon, null);
  assert.equal(h.runtime.view.tariff.code, code);
  assert.equal(JSON.stringify(h.runtime.tariff).includes('secret'), false);
  assert.equal(JSON.stringify(output).toLowerCase().includes('invalid token'), false);
  assert.equal(JSON.stringify(output).includes('secret'), false);
  const failed = plain(h.runtime.tariff);
  assert.equal(h.run('shadow-tibber-response', { ...request, statusCode: 200, payload: priceBody() }), null);
  assert.deepEqual(plain(h.runtime.tariff), failed);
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
    h.core({ error: { source: { id: 'shadow-input-soc' }, message: 'test-secret-error' } }),
    h.core({ status: { fill: 'red', source: { id: 'shadow-input-minSoc' }, text: 'test-secret-status' } }),
  ];
  for (const safe of events) {
    assert.ok(safe);
    assert.equal(JSON.stringify(safe).includes('test-secret'), false);
    const output = publish(h, h.run('shadow-planner', safe));
    assert.equal(JSON.stringify(output).includes('test-secret'), false);
    assert.ok(output.every(m => !Object.hasOwn(m, 'error') && !Object.hasOwn(m, 'headers')));
  }
  assert.equal(h.core({ status: { fill: 'red', source: { id: 'shadow-tibber-http' }, text: 'test-secret' } }), null);
});

test('only matching file and HTTP Catch failures can invalidate a current transaction', () => {
  const h = ready();
  samples(h, 3);
  const write = h.run('shadow-planner', { event: { type: 'TICK' } })[0];
  const request = h.run('shadow-tibber-request');
  for (const change of [{ requestId: 'old' }, { generation: write.generation - 1 }, { filename: '/tmp/other' }]) {
    assert.equal(h.core({ ...write, ...change,
      error: { source: { id: 'shadow-ledger-write' }, message: 'secret' } }), null);
    assert.ok(h.runtime.io);
  }
  assert.equal(h.core({ ...request, requestId: 'old',
    error: { source: { id: 'shadow-tibber-http' }, message: 'secret' } }), null);
  const failed = h.core({ ...write,
    error: { source: { id: 'shadow-ledger-write' }, message: 'secret' } });
  assert.equal(JSON.stringify(failed).includes('secret'), false);
  assert.equal(h.runtime.io, null);
  assert.equal(h.runtime.ledger.ready, false);
  assert.equal(h.run('shadow-ledger-verify', readback(write)), null);
});

test('an invalid EV price limit blocks EV planning but preserves house preview and observation', () => {
  const h = ready();
  h.runtime.config = validateShadowConfig({ ...h.runtime.config.config, evMaxPriceEurPerKwh: '0.30' });
  h.runtime.houseBatteryConfig.maxPriceEurPerKwh = 0.2;
  const outgoing = payloads(publish(h, h.run('shadow-planner', { event: { type: 'BOOT' } })));
  const status = outgoing.find(message => message.topic.endsWith('/status')).payload;
  const plan = outgoing.find(message => message.topic.endsWith('/plan')).payload;
  assert.equal(status.ev_max_price_eur_per_kwh, null);
  assert.equal(status.telemetry_availability, 'online');
  assert.equal(status.house_battery_preview.state, 'PLANNED');
  assert.equal(plan.status, 'PLAN_INVALID');
  assert.equal(plan.reason, 'CONFIG_INVALID');
  assert.deepEqual(plan.cycles, []);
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
  assert.equal(next.filter(m => m.topic.endsWith('/status')).length, 0);
  const periodic = payloads(publish(h, h.run('shadow-planner', { event: { type: 'PLAN_TICK' } })));
  assert.equal(periodic.filter(m => m.topic.endsWith('/plan')).length, 1);
  h.runtime.tariff.intervals[0].totalEurPerKwh = 0.25;
  const changed = payloads(publish(h, h.run('shadow-planner', { event: { type: 'TICK' } })));
  assert.equal(changed.filter(m => m.topic.endsWith('/plan')).length, 1);
  assert.notEqual(changed.find(m => m.topic.endsWith('/plan')).payload.plan_id,
    first.find(m => m.topic.endsWith('/plan')).payload.plan_id);
});

test('broker reconnect republishes eleven definitions once across shared-output green statuses', () => {
  const h = ready(); publish(h, h.run('shadow-planner', { event: { type: 'BOOT' } }));
  const status = (source, fill) => h.core({ payload: 'secret', headers: { secret: true },
    status: { source: { id: source }, fill, text: 'secret' } });
  for (let connection = 0; connection < 2; connection++) {
    if (connection) status('shadow-mqtt-runtime', 'red');
    const connected = status('shadow-mqtt-retained', 'green');
    assert.deepEqual(connected, { event: { type: 'BROKER_CONNECTED' } });
    const messages = payloads(publish(h, h.run('shadow-planner', connected)));
    assert.equal(messages.filter(m => m.topic.startsWith('homeassistant/')).length, 11);
    assert.ok(messages.some(m => m.topic.endsWith('/availability') && m.payload === 'online'));
    assert.equal(JSON.stringify(messages).includes('secret'), false);
    for (let repeat = 0; repeat < 20; repeat++) {
      assert.equal(status(repeat % 2 ? 'shadow-mqtt-runtime' : 'shadow-mqtt-retained', 'green'), null);
    }
  }
});
for (const earlyFill of ['red', 'green']) {
  test(`broker ${earlyFill} before runtime creation survives configuration initialization`, () => {
    const h = harness();
    const status = fill => h.core({ status: {
      source: { id: 'shadow-mqtt-runtime' }, fill, text: 'secret' } });
    assert.equal(status(earlyFill), null);
    h.run('shadow-config', {}, 'initialize');
    h.run('shadow-config', { topic: 'BOOT' }); h.runtime.config = validConfig();
    const booted = boot(h); samples(h); samples(h); prices(h);
    const initial = publish(h, h.run('shadow-planner', booted));
    const during = [];
    for (let second = 10; second <= 120; second += 10) {
      refreshSamples(h, NOW + second * 1000);
      during.push(...publish(h, h.run('shadow-planner', { event: { type: 'TICK' } })));
    }
    if (earlyFill === 'red') {
      assert.equal(initial.length + during.length, 0);
      const restored = payloads(publish(h, h.run('shadow-planner', status('green'))));
      assert.equal(restored.filter(m => m.topic.startsWith('homeassistant/')).length, 11);
    } else {
      assert.equal(initial.filter(m => m.topic?.startsWith('homeassistant/')).length, 11);
      assert.equal(during.filter(m => m.topic?.startsWith('homeassistant/')).length, 0);
    }
    assert.equal(status('green'), null, 'duplicate shared-broker status is not a reconnect');
    assert.equal(h.core({ status: {
      source: { id: 'shadow-mqtt-retained' }, fill: 'green' } }), null);
  });
}
for (const timing of ['before-config', 'before-reads', 'between-reads']) {
  test(`early green announces after corrupt boot (${timing})`, () => {
    const h = harness();
    const status = fill => h.core({ status: {
      source: { id: 'shadow-mqtt-runtime' }, fill } });
    if (timing === 'before-config') assert.equal(status('green'), null);
    h.run('shadow-config', {}, 'initialize');
    h.run('shadow-config', { topic: 'BOOT' }); h.runtime.config = validConfig();
    if (timing === 'before-reads') assert.deepEqual(publish(h, h.run('shadow-planner', status('green'))), []);
    const requests = h.run('shadow-ledger-start')[0];
    assert.equal(h.run('shadow-publish', { kind: 'CONNECTED' }), null);
    assert.equal(h.run('shadow-ledger-collect', { ...requests[0], payload: Buffer.from('{corrupt') }), null);
    if (timing === 'between-reads') assert.deepEqual(publish(h, h.run('shadow-planner', status('green'))), []);
    assert.equal(h.run('shadow-publish', { kind: 'CONNECTED' }), null);
    const booted = h.run('shadow-ledger-collect', { ...requests[1], error: { code: 'ENOENT' } });
    const output = payloads(publish(h, h.run('shadow-planner', booted)));
    assert.equal(output.filter(m => m.topic.startsWith('homeassistant/')).length, 11);
    assert.ok(output.some(m => m.topic === 'ess_control/cerbo/availability' && m.payload === 'online' && m.retain));
    assert.equal(h.runtime.view.plan.status, 'PLAN_INVALID');
    for (let i = 0; i < 3; i++) {
      assert.equal(status('green'), null);
      assert.equal(publish(h, h.run('shadow-planner', { event: { type: 'TICK' } })).length, 0);
    }
  });
}
test('early green followed by outage cancels announcement until a fresh connection', () => {
  const h = harness();
  const status = fill => h.core({ status: { source: { id: 'shadow-mqtt-runtime' }, fill } });
  status('green'); status('red');
  h.run('shadow-config', {}, 'initialize'); h.run('shadow-config', { topic: 'BOOT' });
  h.runtime.config = validConfig();
  assert.deepEqual(publish(h, h.run('shadow-planner', boot(h, '{corrupt', null))), []);
  const output = payloads(publish(h, h.run('shadow-planner', status('green'))));
  assert.equal(output.filter(m => m.topic.startsWith('homeassistant/')).length, 11);
});
test('shipping observer keeps an unpaired timer reset after flushing frozen ordinary energy', () => {
  const h = ready(); samples(h, 2.01, NOW + 1000);
  settle(h, h.run('shadow-planner', { event: { type: 'TICK' } }));
  samples(h, 2.02, NOW + 2000);
  assert.equal(h.run('shadow-planner', { event: { type: 'TICK' } })[0], null);
  const flush = sampleAndPlan(h, 'evSessionTime', 0, NOW + 3000);
  assert.equal(JSON.parse(flush[0].payload).deliveredKwh, 2.02);
  sampleAndPlan(h, 'evSessionTime', 1804, NOW + 4000);
  sampleAndPlan(h, 'evSessionEnergy', 2.03, NOW + 4000);
  settle(h, h.run('shadow-planner', h.run('shadow-ledger-verify', readback(flush[0]))));
  for (let second = 5; second <= 15; second++) {
    samples(h, 2.03, NOW + second * 1000);
    const next = h.run('shadow-planner', { event: { type: 'TICK' } });
    assert.equal(next[0], null);
    assert.equal(h.runtime.view.plan.status, 'PLAN_INVALID');
    assert.equal(h.runtime.ledger.record.deliveredKwh, 2.02);
  }
});
test('broker connection restores discovery even when storage is invalid', () => {
  const h = configured(); const booted = boot(h, '{corrupt', null);
  publish(h, h.run('shadow-planner', booted));
  const connected = h.core({ status: { source: { id: 'shadow-mqtt-runtime' }, fill: 'green' } });
  const output = payloads(publish(h, h.run('shadow-planner', connected)));
  assert.equal(output.filter(m => m.topic.startsWith('homeassistant/')).length, 11);
  assert.equal(h.runtime.view.plan.status, 'PLAN_INVALID');
});
test('unchanged invalid storage state does not emit a plan on every input', () => {
  const h = configured(); const booted = boot(h, '{corrupt', null);
  const output = [...publish(h, h.run('shadow-planner', booted))];
  for (let i = 0; i < 13; i++) output.push(...publish(h, h.run('shadow-planner', { event: { type: 'TICK' } })));
  assert.equal(output.filter(m => m.topic?.endsWith('/plan')).length, 1);
});
test('stale and future-dated telemetry publish unknown connection with unavailable telemetry', () => {
  for (const clock of [NOW + 30001, NOW - 1]) {
    const h = ready(); publish(h, h.run('shadow-planner', { event: { type: 'TICK' } }));
    h.time(clock);
    const output = payloads(publish(h, h.run('shadow-planner', { event: { type: 'TICK' } })));
    const status = output.find(m => m.topic.endsWith('/status')).payload;
    assert.equal(status.ev_connected, null);
    assert.equal(status.telemetry_availability, 'offline');
    assert.equal(h.runtime.view.plan.status, 'PLAN_INVALID');
    assert.equal(h.run('shadow-planner', { event: { type: 'TICK' } })[0], null);
  }
});
test('stalled IO retains its immutable candidate and bounds evidence with an explicit fault', () => {
  const h = ready(); samples(h, 2.01, NOW + 1000);
  const write = h.run('shadow-planner', { event: { type: 'TICK' } })[0];
  const frozen = plain(h.runtime.io);
  for (let i = 0; i < 200; i++) sampleAndPlan(h, 'evStatus', i % 2, NOW + 2000 + i);
  assert.deepEqual(plain(h.runtime.io), frozen);
  assert.ok(h.runtime.observer.events.length <= 128);
  assert.equal(h.runtime.observer.fault, 'SESSION_EVIDENCE_OVERFLOW');
  const result = h.run('shadow-planner', h.run('shadow-ledger-verify', readback(write)));
  assert.equal(result[0], null);
  assert.equal(h.runtime.ledger.record.deliveredKwh, 2.01);
  assert.equal(h.runtime.view.plan.status, 'PLAN_INVALID');
});
test('known broker outage emits no queued publications and reconnect publishes the current plan', () => {
  const h = ready(); publish(h, h.run('shadow-planner', { event: { type: 'BOOT' } }));
  h.core({ status: { source: { id: 'shadow-mqtt-runtime' }, fill: 'red' } });
  const messages = [];
  for (let second = 10; second <= 120; second += 10) {
    refreshSamples(h, NOW + second * 1000);
    messages.push(...publish(h, h.run('shadow-planner', { event: { type: 'TICK' } })));
  }
  assert.equal(messages.length, 0);
  const connected = h.core({ status: { source: { id: 'shadow-mqtt-runtime' }, fill: 'green' } });
  const restored = payloads(publish(h, h.run('shadow-planner', connected)));
  assert.equal(restored.filter(m => m.topic.startsWith('homeassistant/')).length, 11);
  assert.equal(restored.filter(m => m.topic.endsWith('/plan')).length, 1);
  assert.equal(restored.find(m => m.topic.endsWith('/plan')).payload.created_at, new Date(NOW + 120000).toISOString());
});
test('thirteen unchanged samples emit one status per ten seconds without invalid plan churn', () => {
  const h = ready();
  h.runtime.tariff.intervals[0].totalEurPerKwh = 0.4; // Keep the semantic future schedule unchanged.
  const first = payloads(publish(h, h.run('shadow-planner', { event: { type: 'TICK' } })));
  assert.equal(first.filter(m => m.topic.endsWith('/status')).length, 1);
  const messages = [];
  for (const [key, sample] of Object.entries(h.runtime.samples)) {
    messages.push(...payloads(publish(h, sampleAndPlan(h, key, sample.value, NOW + 1000))));
  }
  assert.equal(messages.filter(m => m.topic.endsWith('/status')).length, 0);
  assert.equal(messages.filter(m => m.topic.endsWith('/plan')).length, 0);
  refreshSamples(h, NOW + 10000);
  assert.equal(payloads(publish(h, h.run('shadow-planner', { event: { type: 'TICK' } })))
    .filter(m => m.topic.endsWith('/status')).length, 1);
});
test('status allows one immediate invalid transition and reports recovery at next interval', () => {
  const h = ready(); publish(h, h.run('shadow-planner', { event: { type: 'TICK' } }));
  h.time(NOW + 1000);
  const failed = h.core({ error: { source: { id: 'shadow-input-evStatus' } } });
  const invalid = payloads(publish(h, h.run('shadow-planner', failed)));
  assert.equal(invalid.filter(m => m.topic.endsWith('/status')).length, 1);
  assert.equal(invalid.find(m => m.topic.endsWith('/status')).payload.ev_connected, null);
  assert.equal(payloads(publish(h, h.run('shadow-planner', failed))).filter(m => m.topic.endsWith('/status')).length, 0);
  samples(h, 2, NOW + 2000);
  assert.equal(payloads(publish(h, h.run('shadow-planner', { event: { type: 'TICK' } })))
    .filter(m => m.topic.endsWith('/status')).length, 0);
  refreshSamples(h, NOW + 11000);
  const recovered = payloads(publish(h, h.run('shadow-planner', { event: { type: 'TICK' } })));
  assert.equal(recovered.find(m => m.topic.endsWith('/status')).payload.ev_connected, true);
});
test('ordinary changed-energy burst writes latest candidate once per ten seconds', () => {
  const h = ready(); settle(h, h.run('shadow-planner', { event: { type: 'TICK' } }));
  let writes = 0;
  for (let second = 1; second <= 21; second++) {
    samples(h, 2 + second / 100, NOW + second * 1000);
    const output = h.run('shadow-planner', { event: { type: 'TICK' } });
    if (output[0]) {
      writes++;
      assert.equal(JSON.parse(output[0].payload).lastSessionEnergyKwh, 2 + second / 100);
      settle(h, h.run('shadow-planner', h.run('shadow-ledger-verify', readback(output[0]))));
    } else assert.equal(h.runtime.view.plan.status, 'PLAN_INVALID', 'uncommitted energy is unusable');
  }
  assert.equal(writes, 3);
  assert.equal(h.runtime.ledger.record.deliveredKwh, 2.21);
});
test('waiting ordinary offer flushes promptly before connection boundary persistence', () => {
  const h = ready(); samples(h, 2.01, NOW + 1000);
  settle(h, h.run('shadow-planner', { event: { type: 'TICK' } }));
  samples(h, 2.02, NOW + 2000);
  assert.equal(h.run('shadow-planner', { event: { type: 'TICK' } })[0], null);
  const flush = sampleAndPlan(h, 'evStatus', 0, NOW + 3000);
  assert.equal(JSON.parse(flush[0].payload).deliveredKwh, 2.02);
  const disconnect = h.run('shadow-planner', h.run('shadow-ledger-verify', readback(flush[0])));
  assert.equal(JSON.parse(disconnect[0].payload).connected, false);
  settle(h, disconnect);
  assert.equal(h.runtime.ledger.record.deliveredKwh, 2.02);
});
test('pending IO freezes request bytes while later ordinary samples coalesce after exact readback', () => {
  const h = ready(); samples(h, 2.01, NOW + 1000);
  const write = h.run('shadow-planner', { event: { type: 'TICK' } })[0];
  const io = plain(h.runtime.io);
  h.core({ status: { source: { id: 'shadow-mqtt-runtime' }, fill: 'red' } });
  for (let second = 2; second <= 12; second++) {
    samples(h, 2 + second / 100, NOW + second * 1000);
    assert.equal(h.run('shadow-planner', { event: { type: 'TICK' } })[0], null);
    assert.deepEqual(plain(h.runtime.io), io);
  }
  const latest = h.run('shadow-planner', h.run('shadow-ledger-verify', readback(write)))[0];
  assert.equal(JSON.parse(latest.payload).deliveredKwh, 2.12);
  assert.equal(h.runtime.ledger.record.deliveredKwh, 2.01);
});

test('window rollover waits for coherent sample timestamps without poisoning the ledger', () => {
  const h = ready();
  settle(h, h.run('shadow-planner', { event: { type: 'TICK' } }));
  refreshSamples(h, DEADLINE - 1000);
  h.time(DEADLINE + 1000);
  const waiting = h.run('shadow-planner', { event: { type: 'TICK' } });
  assert.equal(h.runtime.ledger.ready, true);
  assert.equal(waiting[0], null);
  refreshSamples(h, DEADLINE + 1000);
  const write = h.run('shadow-planner', { event: { type: 'TICK' } })[0];
  assert.equal(JSON.parse(write.payload).windowId, '2026-11-03@07:00[Europe/Berlin]');
  assert.equal(JSON.parse(write.payload).deliveredKwh, 0);
  assert.equal(h.runtime.ledger.record.windowId, '2026-11-02@07:00[Europe/Berlin]');
  h.run('shadow-ledger-verify', readback(write));
  assert.equal(h.runtime.ledger.record.windowId, '2026-11-03@07:00[Europe/Berlin]');
});

test('expired prices preserve the planner PRICE_STALE code and disappear from status readings', () => {
  const h = ready();
  settle(h, h.run('shadow-planner', { event: { type: 'TICK' } }));
  refreshSamples(h, NOW + 600_001);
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
  const status = output.find(m => m.topic.endsWith('/status')).payload;
  const plan = output.find(m => m.topic.endsWith('/plan')).payload;
  assert.equal(status.availability, 'offline');
  assert.equal(status.reason, 'SESSION_LEDGER_INVALID');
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

function settle(h, result) {
  for (let i = 0; result?.[0] && i < 5; i++) {
    result = h.run('shadow-planner', h.run('shadow-ledger-verify', readback(result[0])));
  }
  assert.equal(result?.[0], null, 'ledger must settle without a write loop');
  return result;
}
function sampleAndPlan(h, key, value, atMs) {
  h.time(atMs);
  const routed = h.run('shadow-router', { event: { type: 'SAMPLE', key, value, observedAtMs: atMs } });
  return h.run('shadow-planner', routed[0]);
}
function disconnectedFour() {
  const h = configured();
  boot(h, JSON.stringify(record({ deliveredKwh: 4, lastSessionEnergyKwh: 4 })));
  samples(h, 4);
  prices(h);
  settle(h, h.run('shadow-planner', { event: { type: 'TICK' } }));
  for (const [key, value] of [['evStatus', 0], ['evSessionEnergy', 4], ['evSessionTime', 1801]]) {
    settle(h, sampleAndPlan(h, key, value, NOW + 1000));
  }
  assert.equal(h.runtime.ledger.record.connected, false);
  assert.equal(h.runtime.ledger.record.deliveredKwh, 4);
  return h;
}

// Refreshing the old meter cannot prove its attribution to a new time generation.
for (const order of ['SET', 'STE', 'EST', 'ETS', 'TSE', 'TES']) {
  test(`shipping observer never persists eight for old4/new-time/new0.125: ${order}`, () => {
    const h = disconnectedFour();
    for (const key of order) {
      const [name, value] = { S: ['evStatus', 1], E: ['evSessionEnergy', 4], T: ['evSessionTime', 1] }[key];
      const out = sampleAndPlan(h, name, value, NOW + 5000);
      assert.notEqual(out[0] && JSON.parse(out[0].payload).deliveredKwh, 8);
      settle(h, out); assert.equal(h.runtime.ledger.record.deliveredKwh, 4);
    }
    settle(h, sampleAndPlan(h, 'evSessionEnergy', 0.125, NOW + 6000));
    settle(h, sampleAndPlan(h, 'evSessionTime', 2, NOW + 6000));
    assert.equal(h.runtime.ledger.record.deliveredKwh, 4);
    settle(h, sampleAndPlan(h, 'evSessionEnergy', 0.125, NOW + 7000));
    settle(h, sampleAndPlan(h, 'evSessionTime', 3, NOW + 7000));
    assert.equal(h.runtime.ledger.record.deliveredKwh, 4.125);
  });
}

// Catch premature acceptance of a cached meter and loss of a pending cohort at readback.
for (const order of ['status-first', 'meter-time-first']) {
  test(`replug ${order} waits for a coherent session and converges without latching invalid`, () => {
    const h = disconnectedFour();
    const entries = order === 'status-first'
      ? [['evStatus', 1], ['evSessionEnergy', 0.125], ['evSessionTime', 1]]
      : [['evSessionEnergy', 0.125], ['evSessionTime', 1], ['evStatus', 1]];
    for (const [index, [key, value]] of entries.entries()) {
      settle(h, sampleAndPlan(h, key, value, NOW + 5000));
      assert.equal(h.runtime.ledger.ready, true);
      if (index < 2) assert.equal(h.runtime.ledger.record.connected, false);
    }
    // A status edge is not an independent second meter/time observation.
    for (let second = 6; second <= 7; second++) {
      settle(h, sampleAndPlan(h, 'evSessionEnergy', 0.125, NOW + second * 1000));
      settle(h, sampleAndPlan(h, 'evSessionTime', second - 4, NOW + second * 1000));
    }
    assert.equal(h.runtime.ledger.record.connected, true);
    assert.equal(h.runtime.ledger.record.lastSessionEnergyKwh, 0.125);
    assert.equal(h.runtime.ledger.record.deliveredKwh, 4.125);
    assert.equal(h.runtime.view.plan.status, 'PLAN_VALID');
  });
}

test('replug cohort arriving during disconnect persistence survives exact readback', () => {
  const h = ready();
  settle(h, h.run('shadow-planner', { event: { type: 'TICK' } }));
  let pending;
  for (const [key, value] of [['evStatus', 0], ['evSessionEnergy', 2], ['evSessionTime', 1801]]) {
    const result = sampleAndPlan(h, key, value, NOW + 1000);
    if (result[0]) pending = result[0];
  }
  assert.ok(pending);
  sampleAndPlan(h, 'evStatus', 1, NOW + 5000);
  h.run('shadow-ledger-verify', readback(pending));
  settle(h, h.run('shadow-planner', { event: { type: 'LEDGER_SAVED' } }));
  assert.equal(h.runtime.ledger.record.connected, false);
  settle(h, sampleAndPlan(h, 'evSessionEnergy', 0.125, NOW + 5000));
  settle(h, sampleAndPlan(h, 'evSessionTime', 0, NOW + 5000));
  settle(h, sampleAndPlan(h, 'evSessionEnergy', 0.125, NOW + 6000));
  settle(h, sampleAndPlan(h, 'evSessionTime', 1, NOW + 6000));
  assert.equal(h.runtime.ledger.ready, true);
  assert.equal(h.runtime.ledger.record.connected, true);
  assert.equal(h.runtime.ledger.record.deliveredKwh, 2.125);
});

test('a coherent meter regression in one continuously connected session fails closed', () => {
  const h = ready();
  settle(h, h.run('shadow-planner', { event: { type: 'TICK' } }));
  for (const [key, value] of [['evSessionEnergy', 1], ['evSessionTime', 1805], ['evStatus', 1]]) {
    settle(h, sampleAndPlan(h, key, value, NOW + 5000));
  }
  assert.equal(h.runtime.ledger.ready, true);
  assert.equal(h.runtime.view.plan.status, 'PLAN_INVALID');
  settle(h, sampleAndPlan(h, 'evSessionEnergy', 1, NOW + 6000));
  settle(h, sampleAndPlan(h, 'evSessionTime', 1806, NOW + 6000));
  assert.equal(h.runtime.ledger.ready, false);
  assert.equal(h.runtime.ledger.record.deliveredKwh, 2);
  assert.equal(h.runtime.view.plan.reason, 'SESSION_LEDGER_INVALID');
  assert.deepEqual(plain(h.runtime.view.plan.cycles), []);
});

test('a refreshed old session on reconnect remains provisional until reset evidence arrives', () => {
  const h = disconnectedFour();
  for (const [key, value] of [['evStatus', 1], ['evSessionEnergy', 4], ['evSessionTime', 1805]]) {
    settle(h, sampleAndPlan(h, key, value, NOW + 5000));
  }
  assert.equal(h.runtime.ledger.ready, true);
  assert.equal(h.runtime.ledger.record.connected, false);
  assert.equal(h.runtime.view.plan.reason, 'SESSION_BOUNDARY_PENDING');
  settle(h, sampleAndPlan(h, 'evSessionEnergy', 0.125, NOW + 6000));
  settle(h, sampleAndPlan(h, 'evSessionTime', 1, NOW + 6000));
  settle(h, sampleAndPlan(h, 'evSessionEnergy', 0.125, NOW + 7000));
  settle(h, sampleAndPlan(h, 'evSessionTime', 2, NOW + 7000));
  assert.equal(h.runtime.ledger.ready, true);
  assert.equal(h.runtime.ledger.record.connected, true);
  assert.equal(h.runtime.ledger.record.deliveredKwh, 4.125);
});

test('a null meter cannot authorize writing the old four kWh as a new session', () => {
  const h = disconnectedFour();
  const atMs = NOW + 600_000; // Enough time to deliver 4 kWh since the new anchor at NOW + 5s.
  refreshSamples(h, atMs);
  prices(h);
  const valid = h.runtime.config;
  const invalid = h.run('shadow-config', { topic: 'SAMPLE', key: 'evSessionEnergy',
    value: 'invalid', observedAtMs: atMs });
  assert.equal(invalid.event.value, null);
  h.runtime.config = valid;
  sampleAndPlan(h, 'evStatus', 1, atMs);
  h.run('shadow-router', invalid);
  sampleAndPlan(h, 'evSessionTime', 595, atMs);
  for (const offset of [1, 2]) {
    assert.equal(sampleAndPlan(h, 'evSessionEnergy', 4, atMs + offset * 1000)[0], null);
    assert.equal(sampleAndPlan(h, 'evSessionTime', 595 + offset, atMs + offset * 1000)[0], null);
    assert.equal(h.runtime.ledger.record.deliveredKwh, 4);
    assert.equal(h.runtime.view.plan.reason, 'SESSION_BOUNDARY_PENDING');
  }
  for (const offset of [3, 4]) {
    settle(h, sampleAndPlan(h, 'evSessionEnergy', 0, atMs + offset * 1000));
    settle(h, sampleAndPlan(h, 'evSessionTime', 595 + offset, atMs + offset * 1000));
  }
  assert.equal(h.runtime.ledger.record.connected, true);
  assert.equal(h.runtime.ledger.record.deliveredKwh, 4);
});

test('a null meter between an unpaired high and reset preserves the unsettled tail', () => {
  const h = configured();
  boot(h, JSON.stringify(record({ deliveredKwh: 4, lastSessionEnergyKwh: 4 })));
  samples(h, 4); samples(h, 4); prices(h);
  settle(h, h.run('shadow-planner', { event: { type: 'TICK' } }));
  for (const [key, value, second] of [
    ['evSessionEnergy', 4.1, 3], ['evSessionEnergy', null, 4], ['evSessionEnergy', 0, 5],
    ['evStatus', 0, 6], ['evStatus', 1, 7],
  ]) settle(h, sampleAndPlan(h, key, value, NOW + second * 1000));
  for (const second of [20, 21]) {
    assert.equal(sampleAndPlan(h, 'evSessionEnergy', 0.125, NOW + second * 1000)[0], null);
    assert.equal(sampleAndPlan(h, 'evSessionTime', second - 10, NOW + second * 1000)[0], null);
    assert.equal(h.runtime.ledger.record.deliveredKwh, 4);
    assert.equal(h.runtime.view.plan.reason, 'SESSION_BOUNDARY_PENDING');
  }
  assert.equal(h.runtime.observer.tailPendingEnergy, 4.1);
});

test('a null timer between connected samples cannot hide a timer rollback', () => {
  const h = ready();
  settle(h, h.run('shadow-planner', { event: { type: 'TICK' } }));
  for (const [value, second] of [[1802, 2], [null, 3], [1801, 4]]) {
    assert.equal(sampleAndPlan(h, 'evSessionTime', value, NOW + second * 1000)[0], null);
  }
  assert.equal(h.runtime.observer.fault, 'SESSION_TIME_ROLLBACK');
  assert.equal(h.runtime.ledger.ready, false);
  assert.equal(h.runtime.view.plan.reason, 'SESSION_LEDGER_INVALID');
});

test('restart during a pending reconnect preserves total but cannot prove missing old tails', () => {
  const before = disconnectedFour();
  settle(before, sampleAndPlan(before, 'evStatus', 1, NOW + 5000));
  const h = configured();
  boot(h, JSON.stringify(plain(before.runtime.ledger.record)));
  samples(h, 4);
  refreshSamples(h, NOW + 125_000);
  prices(h);
  settle(h, h.run('shadow-planner', { event: { type: 'TICK' } }));
  assert.equal(h.runtime.ledger.ready, true);
  assert.equal(h.runtime.ledger.record.connected, false);
  assert.equal(h.runtime.view.plan.reason, 'SESSION_RESTART_UNCERTAIN');
  settle(h, sampleAndPlan(h, 'evSessionEnergy', 0.125, NOW + 125_000));
  settle(h, sampleAndPlan(h, 'evSessionTime', 120, NOW + 125_000));
  settle(h, sampleAndPlan(h, 'evSessionEnergy', 0.125, NOW + 126_000));
  settle(h, sampleAndPlan(h, 'evSessionTime', 121, NOW + 126_000));
  assert.equal(h.runtime.ledger.ready, true);
  assert.equal(h.runtime.ledger.record.deliveredKwh, 4);
  assert.equal(h.runtime.view.plan.reason, 'SESSION_RESTART_UNCERTAIN');
});

test('zero-energy/time-zero waiting permits a future plan with explicitly unknown identity', () => {
  const h = configured(); boot(h, null, null); samples(h, 0, NOW, 0); prices(h);
  settle(h, h.run('shadow-planner', { event: { type: 'TICK' } }));
  assert.equal(h.runtime.ledger.record.lastSessionStartMs, null);
  settle(h, sampleAndPlan(h, 'evSessionEnergy', 0, NOW + 5000));
  settle(h, sampleAndPlan(h, 'evSessionTime', 0, NOW + 5000));
  assert.equal(h.runtime.view.plan.status, 'PLAN_VALID');
  assert.ok(h.runtime.view.plan.cycles.length > 0);
  assert.equal(h.runtime.ledger.record.lastSessionStartMs, null);
});
test('disconnect/reconnect during connected energy I/O survives stale and duplicate callbacks', () => {
  const h = ready(); settle(h, h.run('shadow-planner', { event: { type: 'TICK' } }));
  samples(h, 3); const write = h.run('shadow-planner', { event: { type: 'TICK' } })[0];
  sampleAndPlan(h, 'evStatus', 0, NOW + 1000);
  sampleAndPlan(h, 'evStatus', 1, NOW + 5000);
  assert.equal(h.run('shadow-ledger-verify', { ...readback(write), requestId: 'stale' }), null);
  settle(h, h.run('shadow-planner', h.run('shadow-ledger-verify', readback(write))));
  assert.equal(h.run('shadow-ledger-verify', readback(write)), null);
  assert.equal(h.runtime.ledger.record.connected, false);
  for (const second of [6, 7]) {
    settle(h, sampleAndPlan(h, 'evSessionEnergy', 0.125, NOW + second * 1000));
    settle(h, sampleAndPlan(h, 'evSessionTime', second - 4, NOW + second * 1000));
  }
  assert.equal(h.runtime.ledger.record.deliveredKwh, 3.125);
});

for (const mode of ['immediate', 'pending-io', 'coalesced']) {
  test(`shipping connected high replaced before disconnect stays unresolved (${mode})`, () => {
    const h = configured(); boot(h, JSON.stringify(record({ deliveredKwh: 4, lastSessionEnergyKwh: 4 })));
    samples(h, 4); samples(h, 4); prices(h);
    settle(h, h.run('shadow-planner', { event: { type: 'TICK' } }));
    let write;
    if (mode !== 'immediate') {
      samples(h, 4.01, NOW + 1000);
      const first = h.run('shadow-planner', { event: { type: 'TICK' } });
      if (mode === 'pending-io') write = first[0];
      else {
        settle(h, first); samples(h, 4.02, NOW + 2000);
        assert.equal(h.run('shadow-planner', { event: { type: 'TICK' } })[0], null);
      }
    }
    for (const [key, value, second] of [
      ['evSessionEnergy', 4.1, 3], ['evSessionEnergy', 0, 4], ['evStatus', 0, 5], ['evStatus', 1, 6],
    ]) {
      const out = sampleAndPlan(h, key, value, NOW + second * 1000);
      if (mode === 'immediate') settle(h, out);
      else if (out[0]) { assert.equal(write, undefined); write = out[0]; }
    }
    if (write) settle(h, h.run('shadow-planner', h.run('shadow-ledger-verify', readback(write))));
    const committed = mode === 'coalesced' ? 4.02 : mode === 'pending-io' ? 4.01 : 4;
    assert.equal(h.runtime.ledger.record.deliveredKwh, committed);
    for (const second of [20, 21, 22]) {
      settle(h, sampleAndPlan(h, 'evSessionEnergy', 0.125, NOW + second * 1000));
      settle(h, sampleAndPlan(h, 'evSessionTime', second - 10, NOW + second * 1000));
      assert.equal(h.runtime.view.plan.status, 'PLAN_INVALID');
      assert.equal(h.runtime.view.plan.reason, 'SESSION_BOUNDARY_PENDING');
      assert.equal(h.runtime.ledger.record.deliveredKwh, committed);
    }
    assert.equal(h.runtime.observer.tailPendingEnergy, 4.1);
    for (const second of [23, 24]) {
      settle(h, sampleAndPlan(h, 'evSessionEnergy', 4.1, NOW + second * 1000));
      settle(h, sampleAndPlan(h, 'evSessionTime', 1800 + second, NOW + second * 1000));
    }
    assert.equal(h.runtime.ledger.record.deliveredKwh, 4.1);
    for (const second of [25, 26]) {
      settle(h, sampleAndPlan(h, 'evSessionEnergy', 0.125, NOW + second * 1000));
      settle(h, sampleAndPlan(h, 'evSessionTime', second - 10, NOW + second * 1000));
    }
    assert.equal(h.runtime.ledger.record.deliveredKwh, 4.225);
    assert.equal(h.runtime.view.plan.status, 'PLAN_VALID');
  });
}
test('shipping observer preserves unresolved tail after status reconnect instead of publishing4.125', () => {
  const h = disconnectedFour();
  settle(h, sampleAndPlan(h, 'evStatus', 1, NOW + 5000));
  settle(h, sampleAndPlan(h, 'evSessionEnergy', 4.1, NOW + 6000));
  settle(h, sampleAndPlan(h, 'evSessionTime', 1806, NOW + 6000));
  for (const second of [7, 8]) {
    settle(h, sampleAndPlan(h, 'evSessionEnergy', 0.125, NOW + second * 1000));
    settle(h, sampleAndPlan(h, 'evSessionTime', second - 4, NOW + second * 1000));
  }
  assert.equal(h.runtime.ledger.record.deliveredKwh, 4);
  assert.equal(h.runtime.view.plan.reason, 'SESSION_BOUNDARY_PENDING');
  const restarted = configured(); boot(restarted, JSON.stringify(h.runtime.ledger.record));
  samples(restarted, 0.125, NOW + 10_000, 6); samples(restarted, 0.125, NOW + 11_000, 7); prices(restarted);
  settle(restarted, restarted.run('shadow-planner', { event: { type: 'TICK' } }));
  assert.equal(restarted.runtime.ledger.record.deliveredKwh, 4);
  assert.equal(restarted.runtime.view.plan.reason, 'SESSION_RESTART_UNCERTAIN');
});

test('shipping observer confirms delayed old tail after reconnect and then totals4.225', () => {
  const h = disconnectedFour();
  settle(h, sampleAndPlan(h, 'evStatus', 1, NOW + 5000));
  for (const second of [6, 7]) {
    settle(h, sampleAndPlan(h, 'evSessionEnergy', 4.1, NOW + second * 1000));
    settle(h, sampleAndPlan(h, 'evSessionTime', 1800 + second, NOW + second * 1000));
  }
  assert.equal(h.runtime.ledger.record.deliveredKwh, 4.1);
  for (const second of [8, 9]) {
    settle(h, sampleAndPlan(h, 'evSessionEnergy', 0.125, NOW + second * 1000));
    settle(h, sampleAndPlan(h, 'evSessionTime', second - 4, NOW + second * 1000));
  }
  assert.equal(h.runtime.ledger.record.deliveredKwh, 4.225);
});

test('shipping reset witness cannot erase a later unpaired4.1 before new0.125 confirmation', () => {
  const h = disconnectedFour();
  settle(h, sampleAndPlan(h, 'evStatus', 1, NOW + 5000));
  settle(h, sampleAndPlan(h, 'evSessionEnergy', 0.125, NOW + 5000));
  settle(h, sampleAndPlan(h, 'evSessionTime', 1, NOW + 5000));
  settle(h, sampleAndPlan(h, 'evSessionEnergy', 4.1, NOW + 6000));
  settle(h, sampleAndPlan(h, 'evSessionEnergy', 0.125, NOW + 7000));
  settle(h, sampleAndPlan(h, 'evSessionTime', 3, NOW + 7000));
  assert.equal(h.runtime.ledger.record.deliveredKwh, 4);
  assert.equal(h.runtime.view.plan.reason, 'SESSION_BOUNDARY_PENDING');
  settle(h, h.run('shadow-planner', { event: { type: 'TICK' } }));
  assert.equal(h.runtime.view.plan.status, 'PLAN_INVALID');
  assert.equal(h.runtime.ledger.record.deliveredKwh, 4);
});

// Catch an unchanged semantic ID hiding a newly extended validity deadline.
test('unchanged plans renew before the previously published validity deadline', () => {
  const h = ready();
  h.runtime.tariff.intervals[0].totalEurPerKwh = 0.4; // All charging stays in a future slot.
  const first = payloads(publish(h, h.run('shadow-planner', { event: { type: 'TICK' } })))
    .find(m => m.topic.endsWith('/plan')).payload;
  let consumer = first;
  let publishedAtMs = NOW;
  let renewals = 0;
  for (let seconds = 10; seconds <= 120; seconds += 10) {
    const nowMs = NOW + seconds * 1000;
    refreshSamples(h, nowMs);
    const output = payloads(publish(h, h.run('shadow-planner', { event: { type: 'TICK' } })));
    const replacement = output.find(m => m.topic.endsWith('/plan'))?.payload;
    if (replacement) {
      assert.equal(replacement.plan_id, first.plan_id);
      assert.ok(nowMs < Date.parse(consumer.valid_until), 'renew before the consumer deadline');
      assert.ok(nowMs - publishedAtMs <= 60_000);
      consumer = replacement;
      publishedAtMs = nowMs;
      renewals++;
    }
    assert.ok(Date.parse(consumer.valid_until) > nowMs, 'consumer must still have an unexpired plan');
  }
  assert.ok(renewals >= 4);
});
test('an unextendable validity deadline cannot cause a renewal publication burst', () => {
  const h = ready(); h.runtime.tariff.intervals[0].totalEurPerKwh = 0.4;
  const first = payloads(publish(h, h.run('shadow-planner', { event: { type: 'TICK' } })))
    .find(m => m.topic.endsWith('/plan')).payload;
  h.time(NOW + 20001);
  const burst = [];
  for (let i = 0; i < 13; i++) burst.push(...payloads(publish(h,
    h.run('shadow-planner', { event: { type: 'TICK' } }))));
  assert.equal(burst.filter(m => m.topic.endsWith('/plan')).length, 0);
  assert.equal(h.runtime.lastPlanValidUntilMs, Date.parse(first.valid_until));
  refreshSamples(h, NOW + 21000);
  const extended = payloads(publish(h, h.run('shadow-planner', { event: { type: 'TICK' } })))
    .find(m => m.topic.endsWith('/plan')).payload;
  assert.ok(Date.parse(extended.valid_until) > Date.parse(first.valid_until));
  assert.ok(NOW + 21000 < Date.parse(first.valid_until));
});
