import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { buildWallboxTestFlow, serializeWallboxTestFlow } from '../scripts/build-wallbox-test-flow.mjs';
import { wallboxTestResult } from '../src/ess-shadow/wallbox-test-result.mjs';

const load = () => {
  const nodes = buildWallboxTestFlow();
  return { nodes, byId: new Map(nodes.map(node => [node.id, node])) };
};
const controllerId = 'wallbox-test-controller';

test('the export starts disabled and only the controller can reach the two fixed wallbox outputs', () => {
  const { nodes, byId } = load();
  const tab = byId.get('wallbox-test-tab');
  assert.equal(tab.type, 'tab');
  assert.equal(tab.disabled, true);
  assert.equal(nodes.filter(node => node.type === 'tab').length, 1);
  assert.equal(byId.size, nodes.length, 'duplicate node IDs');
  for (const node of nodes) {
    for (const id of node.wires?.flat() ?? []) assert.ok(byId.has(id), `missing wire target ${id}`);
  }
  const controller = byId.get(controllerId);
  const local = JSON.parse(controller.func.match(/^const local = (.*);$/m)[1]);
  assert.deepEqual(local, { enabled: false, gridLimitW: 20000, phaseLimitsA: [null, null, null], durationSeconds: 60 });
  assert.doesNotThrow(() => new Function('msg', 'context', 'node', controller.func));
  assert.deepEqual(controller.wires, [['wallbox-test-read'], ['wallbox-test-write'],
    ['wallbox-test-set-current'], ['wallbox-test-start-stop'], ['wallbox-test-debug']]);
  const outputs = nodes.filter(node => node.type.startsWith('victron-output-'));
  assert.equal(outputs.length, 2);
  for (const [id, path] of [['wallbox-test-set-current', '/SetCurrent'], ['wallbox-test-start-stop', '/StartStop']]) {
    const output = byId.get(id);
    assert.equal(output.type, 'victron-output-evcharger');
    assert.equal(output.path, path);
    assert.equal(output.pathObj.path, path);
    assert.equal(output.pathObj.writable, true);
    assert.equal(output.service, '');
    assert.equal(Object.hasOwn(output, 'initial'), false);
    assert.deepEqual(nodes.filter(node => node.wires?.flat().includes(id)).map(node => node.id), [controllerId]);
  }
  assert.deepEqual(byId.get('wallbox-test-start-stop').pathObj.enum, { 0: 'Stop', 1: 'Start' });
});

test('MQTT accepts only static price telemetry and injects can only arm or start from the editor', () => {
  const { nodes, byId } = load();
  const mqttInputs = nodes.filter(node => node.type === 'mqtt in');
  assert.equal(mqttInputs.length, 1);
  const [mqtt] = mqttInputs;
  assert.equal(mqtt.inputs, 0);
  assert.equal(mqtt.topic, 'ess_control/cerbo/status');
  assert.deepEqual(mqtt.wires, [[controllerId]]);
  assert.equal(nodes.some(node => ['mqtt out', 'http in', 'link in'].includes(node.type)), false);
  const broker = byId.get(mqtt.broker);
  assert.equal(broker.broker, '');
  assert.equal(Object.hasOwn(broker, 'credentials'), false);
  for (const key of ['birthTopic', 'willTopic', 'closeTopic']) assert.equal(broker[key], '');
  const injects = nodes.filter(node => node.type === 'inject');
  assert.deepEqual(injects.map(node => node.topic).sort(), ['ACK_RECOVERY', 'ARM', 'START', 'STOP', 'TICK']);
  for (const inject of injects) {
    assert.deepEqual(inject.wires, [[controllerId]]);
    assert.equal(inject.crontab, '');
    assert.equal(inject.once, inject.topic === 'TICK');
    assert.equal(inject.repeat, inject.topic === 'TICK' ? '1' : '');
  }
});

test('generated controller reports an open journal without writing to the wallbox', () => {
  const { byId } = load();
  const controller = new Function('msg', 'context', 'node', 'global', 'Date', byId.get(controllerId).func);
  const contextValues = new Map();
  const shared = new Map();
  const context = { get: key => contextValues.get(key), set: (key, value) => contextValues.set(key, value) };
  const global = { get: key => shared.get(key), set: (key, value) => shared.set(key, value) };
  let now = Date.parse('2026-11-15T12:16:00.000Z');
  const send = msg => controller(msg, context, { status() {}, warn: assert.fail }, global,
    class extends Date { static now() { return now; } });
  const [left, right] = send({ topic: 'TICK' })[0];
  for (const request of [left, right]) send({ ...request, error: { code: 'ENOENT' } });
  assert.equal(shared.has('essWallboxTestResult'), false);
  assert.equal(shared.get('essWallboxTestActive').active, false);
  send({ topic: 'IO_ERROR' });
  assert.equal(shared.has('essWallboxTestResult'), false);
  assert.equal(shared.get('essWallboxTestActive').active, false);

  // A control phase can enter recovery after reboot with a test left in its journal.
  contextValues.clear();
  const [pending, missing] = send({ topic: 'TICK' })[0];
  send({ ...pending, payload: Buffer.from('{"schema":1,"sequence":1,"baselineA":16}\n') });
  const outputs = send({ ...missing, error: { code: 'ENOENT' } });
  assert.deepEqual(outputs.slice(2, 4), [null, null]);
  now += 1000;
  send({ topic: 'TICK' });
  assert.deepEqual(shared.get('essWallboxTestResult'), {
    phase: 'RECOVERY', reason: 'PENDING_JOURNAL', observed_at: '2026-11-15T12:16:00.000Z',
  });
});

test('the dashboard keeps the abort time after the wallbox is safely stopped', () => {
  const now = Date.parse('2026-11-15T12:16:00.000Z');
  const aborted = wallboxTestResult({ phase: 'STOPPING', reason: 'VEHICLE_STOPPED' }, 'SAMPLE', now);
  const idle = wallboxTestResult({ phase: 'IDLE', reason: 'VEHICLE_STOPPED' }, 'TICK', now + 8_000, aborted);
  assert.deepEqual(idle, { phase: 'IDLE', reason: 'VEHICLE_STOPPED', observed_at: '2026-11-15T12:16:00.000Z' });
  for (const reason of ['NOT_ARMED', 'IO_ERROR']) {
    assert.equal(wallboxTestResult({ phase: 'IDLE', reason }, 'IO_ERROR', now + 10_000, idle), null);
  }
});

test('samples get a fixed key and never preserve an input-provided topic or metadata', () => {
  const { nodes, byId } = load();
  const inputs = nodes.filter(node => node.type.startsWith('victron-input-'));
  assert.equal(inputs.length, 16);
  const sampleKeys = [];
  const gridMeasurements = [];
  for (const input of inputs) {
    assert.equal(input.service, '');
    assert.equal(input.onlyChanges, false);
    assert.equal(input.path, input.pathObj.path);
    const [[adapterId]] = input.wires;
    const adapter = byId.get(adapterId);
    const sample = new Function('msg', adapter.func)({ topic: 'START', key: 'startStop', payload: 42, injected: true });
    assert.deepEqual(sample, { topic: 'SAMPLE', key: sample.key, value: 42 });
    assert.deepEqual(adapter.wires, [[controllerId]]);
    sampleKeys.push(sample.key);
    if (input.type === 'victron-input-gridmeter') gridMeasurements.push(input.path);
  }
  assert.deepEqual(sampleKeys.sort(), ['evCurrent', 'evPower', 'gridL1', 'gridL2', 'gridL3', 'gridPower',
    'maxCurrent', 'minSoc', 'mode', 'setCurrent', 'soc', 'startStop', 'status',
    'evL1Power', 'evL2Power', 'evL3Power'].sort());
  assert.deepEqual(gridMeasurements.sort(), ['/Ac/L1/Current', '/Ac/L2/Current', '/Ac/L3/Current', '/Ac/Power']);
});

test('file results preserve correlation and disconnects trigger only an IO error', () => {
  const { byId } = load();
  const read = byId.get('wallbox-test-read');
  const write = byId.get('wallbox-test-write');
  for (const file of [read, write]) {
    assert.equal(file.filename, 'filename');
    assert.equal(file.filenameType, 'msg');
    assert.deepEqual(file.wires, [[controllerId]]);
  }
  assert.equal(read.format, '');
  assert.equal(read.sendError, true);
  assert.equal(read.chunk, false);
  assert.equal(read.allProps, true);
  assert.equal(write.overwriteFile, 'true');
  assert.equal(write.appendNewline, false);
  assert.equal(write.createDir, false);
  assert.deepEqual(byId.get('wallbox-test-file-read-catch').wires, [[]]);
  const statusAdapter = new Function('msg', byId.get('wallbox-test-status-adapter').func);
  for (const n of [1, 2, 3]) {
    const id = `wallbox-test-input-evL${n}Power`;
    assert.equal(byId.get(id).path, `/Ac/L${n}/Power`);
    assert.equal(byId.get('wallbox-test-catch').scope.includes(id), false);
    assert.equal(byId.get('wallbox-test-status').scope.includes(id), false);
  }
  for (const status of [{ fill: 'red', text: 'unavailable' }, { text: 'node-red:common.status.disconnected' },
    { text: 'nicht verbunden' }, { text: 'error' }]) {
    assert.deepEqual(statusAdapter({ status, topic: 'START' }), { topic: 'IO_ERROR' });
  }
  assert.equal(statusAdapter({ status: { fill: 'green', text: 'connected' } }), null);
  assert.equal(statusAdapter({ status: { fill: 'yellow', text: 'connecting' } }), null);
});

test('checked-in flow is generated byte-for-byte', () => {
  const { nodes } = load();
  assert.equal(readFileSync(new URL('../flows-wallbox-test.json', import.meta.url), 'utf8'), serializeWallboxTestFlow(nodes));
});
