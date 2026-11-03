import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import vm from 'node:vm';
import { buildFlow, serializeFlow } from '../scripts/build-cerbo-test-flow.mjs';
import { validateConfig } from '../src/cerbo-test/config-journal.mjs';

const flow = buildFlow();
const byId = new Map(flow.map(node => [node.id, node]));
const NOW = Date.parse('2026-10-31T00:00:00Z');
const plain = value => value == null ? value : JSON.parse(JSON.stringify(value));
const emptyJournal = () => ({ ready: true, latestRecord: null, latestSlot: null });
const live = () => validateConfig({ TIBBER_TOKEN: 'test-local-secret',
  MAX_PRICE_EUR_PER_KWH: 0.3, ALLOW_LIVE_WRITES: true });
const prices = () => ({ data: { viewer: { homes: [{ id: 'home', currentSubscription: {
  priceInfo: { today: Array.from({ length: 24 }, (_, i) => ({
    total: i === 0 ? 0.1 : 0.2, startsAt: new Date(NOW + i * 3_600_000).toISOString(),
  })), tomorrow: [] },
} }] } } });

function harness() {
  const values = new Map();
  let now = NOW;
  const statuses = [];
  return {
    values, statuses,
    time(value) { now = value; },
    get runtime() { return values.get('cerbo'); },
    run(id, message = {}, field = 'func') {
      const node = byId.get(id);
      assert.ok(node?.type === 'function', `Missing executable Function ${id}`);
      const context = vm.createContext({ msg: plain(message),
        flow: { get: key => values.get(key), set: (key, value) => values.set(key, value) },
        node: { status: value => statuses.push(plain(value)) },
        Date: class extends Date { static now() { return now; } },
      });
      return plain(new vm.Script(`(function () {\n${node[field]}\n})()`).runInContext(context));
    },
  };
}
function configured() {
  const h = harness();
  h.run('local-config', { topic: 'TICK' });
  assert.ok(h.runtime, 'local configuration must initialize runtime state');
  return h;
}
function ready() {
  const h = configured();
  Object.assign(h.runtime, { config: live(), booted: true, started: true,
    journal: emptyJournal(), telemetry: { soc: { value: 55, observedAtMs: NOW },
      minSoc: { value: 20, observedAtMs: NOW } }, pricePayload: prices(), fetchedAtMs: NOW,
    prefix: '/data/home/nodered/.node-red/ess-cerbo-test-state' });
  h.run('controller', { event: { type: 'BOOT' } });
  return h;
}
function actions(output) { return output?.[0] ?? []; }
function armAndPrepare(h) {
  h.run('controller', { event: { type: 'ARM' } });
  h.time(NOW + 1);
  const output = h.run('controller', { event: { type: 'TICK' } });
  assert.equal(actions(output).length, 1);
  assert.equal(actions(output)[0].action.type, 'PERSIST_RECORD');
  return actions(output)[0];
}
function prepareWrite(h, action) {
  const routed = h.run('action-router', action);
  assert.ok(routed?.[0], 'persistence action must reach journal adapter');
  return h.run('journal-prepare', routed[0]);
}
function save(h, write, now = NOW + 2) {
  h.time(now);
  const verified = h.run('journal-verify', write);
  assert.equal(verified?.event?.type, 'JOURNAL_SAVED');
  return h.run('controller', verified);
}
function started() {
  const h = ready();
  const write = prepareWrite(h, armAndPrepare(h));
  const output = save(h, write);
  return { h, write, action: actions(output)[0] };
}

test('generated flow has exactly one allowed hardware writer', () => {
  const writers = flow.filter(node => node.type.startsWith('victron-output'));
  assert.equal(writers.length, 1);
  assert.equal(writers[0].type, 'victron-output-ess');
  assert.equal(writers[0].path, '/Settings/CGwacs/BatteryLife/MinimumSocLimit');
  assert.equal(Object.hasOwn(writers[0], 'initial'), false);
  for (const node of flow) {
    assert.notEqual(node.path, '/Settings/CGwacs/BatteryLife/State');
    assert.ok(!/AcPowerSetPoint|Hub4\/L1\/AcPowerSetpoint/i.test(node.path ?? ''));
  }
});

test('flow graph has stable IDs, valid wires and only Core or Victron nodes', () => {
  const allowed = new Set(['tab', 'comment', 'inject', 'function', 'http request',
    'file', 'file in', 'catch', 'status', 'debug', 'victron-input-system',
    'victron-input-ess', 'victron-output-ess']);
  assert.equal(byId.size, flow.length);
  for (const id of ['cerbo-test-tab', 'local-config', 'tibber-poll', 'tibber-request',
    'tibber-http', 'tibber-evaluator', 'soc-input', 'min-soc-input', 'boot', 'arm',
    'disarm', 'controller', 'journal-reader', 'journal-writer', 'journal-readback',
    'journal-verify', 'action-router', 'write-guard', 'ess-output', 'debug', 'catch', 'status']) {
    assert.ok(byId.has(id), `Missing logical node ${id}`);
  }
  for (const node of flow) {
    assert.ok(allowed.has(node.type), `Unexpected node type ${node.type}`);
    for (const target of (node.wires ?? []).flat()) assert.ok(byId.has(target));
  }
  assert.deepEqual(byId.get('ess-output').wires, []);
  const parents = id => flow.filter(n => (n.wires ?? []).flat().includes(id)).map(n => n.id);
  assert.deepEqual(parents('ess-output'), ['write-guard']);
  assert.deepEqual(parents('write-guard'), ['action-router']);
  assert.deepEqual(parents('action-router'), ['controller']);
  assert.deepEqual(parents('journal-writer').sort(), ['journal-collect', 'journal-prepare']);
  assert.deepEqual(parents('journal-readback'), ['journal-writer']);
  assert.deepEqual(parents('journal-verify'), ['journal-readback']);
  assert.deepEqual(byId.get('arm').once, false);
  assert.deepEqual(byId.get('disarm').once, false);
  for (const node of flow.filter(n => n.type.startsWith('victron-'))) assert.equal(node.service, '');
});

test('repository defaults cannot authorize a live write or a Tibber request', () => {
  const h = configured();
  assert.equal(h.runtime.config.config.tibberToken, '');
  assert.equal(h.runtime.config.config.tibberHomeId, '');
  assert.equal(h.runtime.config.config.maxPriceEurPerKwh, null);
  assert.equal(h.runtime.config.config.allowLiveWrites, false);
  assert.equal(h.runtime.config.liveReady, false);
  Object.assign(h.runtime, { booted: true, journal: emptyJournal() });
  assert.deepEqual(actions(h.run('controller', { event: { type: 'ARM' } })), []);
  assert.equal(h.run('tibber-request', {})?.[0], null);
  assert.equal(h.run('write-guard', { action: { type: 'WRITE_MIN_SOC', value: 60, reason: 'test_target' } }), null);
});

test('default startup journal stays inside the Venus Node-RED writable user directory', () => {
  const h = configured();
  const requests = h.run('journal-start', {})[0];
  assert.deepEqual(requests.map(request => request.filename), [
    '/data/home/nodered/.node-red/ess-cerbo-test-state-a.json',
    '/data/home/nodered/.node-red/ess-cerbo-test-state-b.json',
  ]);
  assert.equal(h.run('journal-collect', { ...requests[0], error: { code: 'ENOENT' } }), null);
  const probe = h.run('journal-collect', { ...requests[1], error: { code: 'ENOENT' } });
  assert.equal(probe[0].filename,
    '/data/home/nodered/.node-red/ess-cerbo-test-state-probe.json');
});

test('embedded Function code compiles and serializer is deterministic valid JSON', () => {
  for (const node of flow.filter(node => node.type === 'function')) {
    new vm.Script(`(function () {\n${node.func}\n})()`);
    assert.ok(!/^\s*(?:import\s|export\s)/m.test(node.func));
  }
  const first = serializeFlow(buildFlow());
  assert.equal(first, serializeFlow(buildFlow()));
  assert.ok(first.endsWith('\n') && !first.endsWith('\n\n'));
  assert.deepEqual(JSON.parse(first), flow);
  assert.ok(!first.includes('test-local-secret'));
});

test('legacy flow remains byte-identical', () => {
  const bytes = readFileSync(new URL('../flows.json', import.meta.url));
  assert.equal(createHash('sha256').update(bytes).digest('hex'),
    '90b617080d5f2f91d11c35a114f15eb2769e7dafdfb8f79511f363334d2762db');
});

test('file nodes overwrite complete UTF-8 records and preserve the readback envelope', () => {
  const writer = byId.get('journal-writer');
  assert.ok(writer);
  assert.equal(writer.overwriteFile, 'true');
  assert.equal(writer.appendNewline, false);
  assert.equal(writer.createDir, false);
  for (const id of ['journal-writer', 'journal-reader', 'journal-readback']) {
    assert.equal(byId.get(id).filename, 'filename');
    assert.equal(byId.get(id).filenameType, 'msg');
    assert.equal(byId.get(id).encoding, 'utf8');
  }
  for (const id of ['journal-reader', 'journal-readback']) {
    assert.equal(byId.get(id).format, 'utf8');
    assert.equal(byId.get(id).chunk, false);
    assert.equal(byId.get(id).sendError, true);
    assert.equal(byId.get(id).allProps, true);
  }
});

test('Tibber HTTP uses only the local token and never forwards inbound secrets', () => {
  const h = ready();
  const result = h.run('tibber-request', { headers: { Authorization: 'injected' }, payload: 'secret' });
  assert.equal(result[0].url, 'https://api.tibber.com/v1-beta/gql');
  assert.equal(result[0].method, 'POST');
  assert.equal(result[0].headers.Authorization, 'Bearer test-local-secret');
  assert.equal(result[0].followRedirects, false);
  assert.ok(JSON.parse(result[0].payload).query.includes('today { total startsAt }'));
  assert.ok(JSON.parse(result[0].payload).query.includes('tomorrow { total startsAt }'));
  assert.ok(!JSON.stringify(result[1]).includes('test-local-secret'));
  assert.equal(byId.get('tibber-http').type, 'http request');
});

test('HTTP and GraphQL errors emit sanitized IO_ERROR events and clear stale prices', () => {
  for (const response of [
    { statusCode: 401, payload: 'Bearer test-local-secret' },
    { statusCode: 200, payload: 'not-json test-local-secret' },
    { statusCode: 200, payload: JSON.stringify({ errors: [{ message: 'test-local-secret' }] }) },
  ]) {
    const h = ready();
    const request = h.run('tibber-request', {})[0];
    const output = h.run('tibber-evaluator', { ...request, ...response,
      headers: { Authorization: 'Bearer test-local-secret' } });
    assert.equal(output.event.type, 'IO_ERROR');
    assert.ok(!JSON.stringify(output).includes('test-local-secret'));
    assert.equal(h.runtime.pricePayload, null);
  }
});

test('valid HTTP prices are recalculated for the current interval and retain fetch age', () => {
  const h = ready();
  const request = h.run('tibber-request', {})[0];
  const event = h.run('tibber-evaluator', { ...request, statusCode: 200, payload: JSON.stringify(prices()),
    headers: { Authorization: 'Bearer test-local-secret' } });
  assert.equal(event.event.type, 'TICK');
  const output = h.run('controller', event);
  assert.equal(output[1].payload.currentPrice, 0.1);
  assert.ok(!JSON.stringify(output).includes('test-local-secret'));
  h.time(NOW + 3_600_001);
  const later = h.run('controller', { event: { type: 'TICK' } });
  assert.equal(later[1].payload.currentPrice, 0.2);
  assert.equal(later[1].payload.priceAgeMs, 3_600_001);
  assert.equal(later[1].payload.cheapNow, false);
});

test('controller waits for exact journal readback before generating a hardware action', () => {
  const h = ready();
  const action = armAndPrepare(h);
  const write = prepareWrite(h, action);
  assert.equal(write.filename, '/data/home/nodered/.node-red/ess-cerbo-test-state-a.json');
  assert.equal(JSON.parse(write.payload).status, 'restore_pending');
  assert.equal(JSON.parse(write.payload).baselineMinSoc, 20);
  assert.equal(JSON.parse(write.payload).restoreAttempts, 0);
  assert.equal(h.runtime.state.mode, 'PREPARING');
  const output = save(h, write);
  assert.deepEqual(actions(output)[0].action, { type: 'WRITE_MIN_SOC', value: 60, reason: 'test_target' });
  const routed = h.run('action-router', actions(output)[0]);
  assert.equal(routed[0], null);
  assert.deepEqual(h.run('write-guard', routed[1]), { payload: 60 });
  assert.equal(h.run('write-guard', routed[1]), null, 'authorization must be consumed once');
});

test('journal mismatch or read error cannot acknowledge a pending save', () => {
  for (const bad of ['{}', ' ', 'mismatch']) {
    const h = ready();
    const write = prepareWrite(h, armAndPrepare(h));
    const output = h.run('journal-verify', { ...write, payload: bad });
    assert.equal(output.event.type, 'IO_ERROR');
    assert.equal(h.runtime.journal.ready, false);
    assert.deepEqual(actions(h.run('controller', output)), []);
  }
  const h = ready();
  const write = prepareWrite(h, armAndPrepare(h));
  assert.equal(h.run('journal-verify', { ...write, error: { code: 'EIO' } }).event.type, 'IO_ERROR');
});

test('latest minimum-SoC telemetry is retained for durable restore authorization', () => {
  const { h, action } = started();
  h.run('write-guard', h.run('action-router', action)[1]);
  h.time(NOW + 3);
  h.run('controller', { event: { type: 'MIN_SOC_OBSERVED', value: 60 } });
  assert.deepEqual(plain(h.runtime.telemetry.minSoc), { value: 60, observedAtMs: NOW + 3 });
  const output = h.run('controller', { event: { type: 'DISARM' } });
  assert.equal(actions(output)[0].action.type, 'PERSIST_RECORD');
  assert.equal(actions(output)[0].action.record.restoreAttempts, 1);
  const write = prepareWrite(h, actions(output)[0]);
  assert.equal(write.filename, '/data/home/nodered/.node-red/ess-cerbo-test-state-b.json');
  const restored = save(h, write, NOW + 4);
  assert.deepEqual(actions(restored)[0].action, { type: 'WRITE_MIN_SOC', value: 20, reason: 'restore_baseline' });
  assert.deepEqual(h.run('write-guard', h.run('action-router', actions(restored)[0])[1]), { payload: 20 });
});

test('write guard rejects forged actions, malformed values and changed live authorization', () => {
  const h = ready();
  for (const value of [NaN, Infinity, -1, 101, 60.5, '60', 60]) {
    assert.equal(h.run('write-guard', { action: { type: 'WRITE_MIN_SOC', value, reason: 'test_target' }, ticket: 1 }), null);
  }
  const session = started();
  session.h.runtime.config = validateConfig({});
  assert.equal(session.h.run('write-guard', session.action), null);
});

test('startup only treats two explicit missing slots as empty after a verified storage probe', () => {
  const h = configured();
  const requests = h.run('journal-start', {})[0];
  assert.equal(requests.length, 2);
  assert.deepEqual(requests.map(r => r.filename), [
    '/data/home/nodered/.node-red/ess-cerbo-test-state-a.json',
    '/data/home/nodered/.node-red/ess-cerbo-test-state-b.json',
  ]);
  assert.equal(h.run('journal-collect', { ...requests[0], error: { code: 'ENOENT' } }), null);
  const probe = h.run('journal-collect', { ...requests[1], error: { code: 'ENOENT' } });
  assert.ok(probe[0]);
  assert.equal(probe[1], null);
  assert.equal(h.runtime.journal.ready, false);
  const boot = h.run('journal-verify', probe[0]);
  assert.equal(boot.event.type, 'BOOT');
  assert.deepEqual(plain(h.runtime.journal), emptyJournal());
  assert.deepEqual(actions(h.run('controller', boot)), []);
});

test('unreadable or invalid startup journals fail closed without overwriting either slot', () => {
  for (const failure of [{ error: { code: 'EACCES' } }, { payload: '{invalid' }]) {
    const h = configured();
    const requests = h.run('journal-start', {})[0];
    h.run('journal-collect', { ...requests[0], ...failure });
    const result = h.run('journal-collect', { ...requests[1], error: { code: 'ENOENT' } });
    assert.equal(result[0], null);
    assert.equal(result[1].event.type, 'BOOT');
    assert.equal(h.runtime.journal.ready, false);
    assert.deepEqual(actions(h.run('controller', result[1])), []);
    assert.equal(h.runtime.state.mode, 'FAULT');
  }
});

test('catch and failing status events are sanitized and feed IO_ERROR', () => {
  const h = ready();
  const request = h.run('tibber-request', {})[0];
  for (const msg of [
    { requestId: request.requestId,
      error: { message: 'test-local-secret', source: { id: 'tibber-http' } }, headers: { Authorization: 'secret' } },
    { status: { fill: 'red', text: 'test-local-secret', source: { id: 'ess-output' } } },
  ]) {
    const output = h.run('io-error', msg);
    assert.equal(output.event.type, 'IO_ERROR');
    assert.ok(!JSON.stringify(output).includes('secret'));
  }
  assert.equal(h.run('io-error', { status: { fill: 'green', text: 'connected' } }), null);
});

test('minimum-SoC observation timestamps survive adapter delivery delays', () => {
  const h = ready();
  h.time(NOW + 50_000);
  h.run('controller', { event: { type: 'MIN_SOC_OBSERVED', value: 20, observedAtMs: NOW } });
  assert.deepEqual(plain(h.runtime.telemetry.minSoc), { value: 20, observedAtMs: NOW });
  const routed = h.run('event-router', { event: { type: 'MIN_SOC', value: 30, observedAtMs: NOW + 1 } });
  assert.equal(routed[0].event.observedAtMs, NOW + 1);
});

test('first input after a config-only deploy triggers recovery before accepting ARM', () => {
  const h = configured();
  const result = h.run('event-router', { event: { type: 'ARM' } });
  assert.equal(result?.[0], null);
  assert.ok(result?.[1], 'boot must not depend on restarting the once-only inject');
  assert.equal(h.runtime.booted, false);
});

test('final guard rejects a changed journal destination after controller authorization', () => {
  const { h, action } = started();
  h.runtime.config.config.stateFilePrefix = '/data/another-journal';
  assert.equal(h.run('write-guard', action), null);
});

test('startup retains the valid pending slot and restores passively only after persisted attempt', () => {
  const record = { schemaVersion: 1, sequence: 7, status: 'restore_pending', sessionId: 'old-session',
    baselineMinSoc: 20, targetSoc: 60, startedAtMs: NOW - 100, deadlineMs: NOW + 899_900,
    restoreAttempts: 0 };
  const h = configured();
  h.runtime.telemetry.minSoc = { value: 60, observedAtMs: NOW };
  const reads = h.run('journal-start', {})[0];
  h.run('journal-collect', { ...reads[0], payload: JSON.stringify(record) });
  // Corrupt siblings now require manual recovery; a genuinely absent slot can recover.
  const probe = h.run('journal-collect', { ...reads[1], error: { code: 'ENOENT' } });
  const boot = h.run('journal-verify', probe[0]);
  assert.deepEqual(actions(h.run('controller', boot)), []);
  h.time(NOW + 5000);
  const result = h.run('controller', { event: { type: 'TICK' } });
  assert.equal(actions(result)[0].action.record.restoreAttempts, 1);
  const write = prepareWrite(h, actions(result)[0]);
  assert.equal(write.filename, '/data/home/nodered/.node-red/ess-cerbo-test-state-b.json');
  const saved = save(h, write, NOW + 5001);
  assert.equal(actions(saved)[0].action.reason, 'restore_baseline');
  assert.deepEqual(h.run('write-guard', h.run('action-router', actions(saved)[0])[1]), { payload: 20 });
  h.time(NOW + 5002);
  const confirmed = h.run('controller', { event: { type: 'MIN_SOC_OBSERVED', value: 20 } });
  assert.equal(actions(confirmed)[0].action.record.status, 'completed');
  const completeWrite = prepareWrite(h, actions(confirmed)[0]);
  assert.equal(completeWrite.filename,
    '/data/home/nodered/.node-red/ess-cerbo-test-state-a.json');
  save(h, completeWrite, NOW + 5003);
  assert.equal(h.runtime.state.mode, 'DISARMED');
  assert.equal(h.runtime.state.session, null);
});

test('generated boot baseline-only pending stays recoverable with live writes disabled', () => {
  const record = { schemaVersion: 1, sequence: 7, status: 'restore_pending', sessionId: 'old-session',
    baselineMinSoc: 20, targetSoc: 60, startedAtMs: NOW - 100, deadlineMs: NOW + 899_900,
    restoreAttempts: 0 };
  const h = configured();
  h.runtime.telemetry.minSoc = { value: 20, observedAtMs: NOW };
  const reads = h.run('journal-start', {})[0];
  h.run('journal-collect', { ...reads[0], payload: JSON.stringify(record) });
  const probe = h.run('journal-collect', { ...reads[1], error: { code: 'ENOENT' } });
  assert.deepEqual(actions(h.run('controller', h.run('journal-verify', probe[0]))), []);
  assert.equal(h.runtime.state.session.status, 'restore_pending');
  h.time(NOW + 5_000);
  assert.deepEqual(actions(h.run('controller', { event: { type: 'ARM' } })), []);
  assert.notEqual(h.runtime.state.mode, 'ARMED');
  assert.equal(h.run('write-guard', { ticket: 'forged', action: { type: 'WRITE_MIN_SOC', value: 60, reason: 'test_target' } }), null);
  const delayed = h.run('controller', { event: { type: 'MIN_SOC_OBSERVED', value: 60 } });
  const saved = save(h, prepareWrite(h, actions(delayed)[0]), NOW + 5_001);
  const ticket = actions(saved)[0];
  assert.deepEqual(h.run('write-guard', ticket), { payload: 20 });
  assert.equal(h.run('write-guard', ticket), null, 'restore ticket is one-use');
  h.time(NOW + 5_002);
  const restored = h.run('controller', { event: { type: 'MIN_SOC_OBSERVED', value: 20 } });
  save(h, prepareWrite(h, actions(restored)[0]), NOW + 5_003);
  assert.equal(h.runtime.state.session, null);
});

for (const status of ['completed', 'restore_pending']) {
  test(`generated ${status} journal with corrupt sibling blocks all authorization and preserves evidence`, () => {
    const record = { schemaVersion: 1, sequence: 7, status, sessionId: 'old-session',
      baselineMinSoc: 20, targetSoc: 60, startedAtMs: NOW - 100, deadlineMs: NOW + 899_900,
      restoreAttempts: 0 };
    const h = ready();
    h.runtime.booted = false;
    h.runtime.started = false;
    h.runtime.state = null;
    const reads = h.run('journal-start', {})[0];
    h.run('journal-collect', { ...reads[0], payload: JSON.stringify(record) });
    const collected = h.run('journal-collect', { ...reads[1], payload: '{torn newer record' });
    assert.equal(collected[0], null, 'do not probe or overwrite storage with a corrupt sibling');
    assert.equal(h.runtime.journal.ready, false);
    assert.deepEqual(plain(h.runtime.journal.latestRecord), record);
    assert.deepEqual(actions(h.run('controller', collected[1])), []);
    assert.equal(h.runtime.state.mode, 'FAULT');
    h.time(NOW + 5_000);
    for (const type of ['ARM', 'TICK', 'DISARM']) {
      assert.deepEqual(actions(h.run('controller', { event: { type } })), []);
    }
    assert.equal(h.run('write-guard', { action: { type: 'WRITE_MIN_SOC', value: 60, reason: 'test_target' } }), null);
    assert.deepEqual(plain(h.runtime.journal.latestRecord), record);
  });
}

test('journal writer failure preserves pending recovery evidence and blocks restore', () => {
  const { h, action } = started();
  h.run('write-guard', action);
  h.time(NOW + 3);
  h.run('controller', { event: { type: 'MIN_SOC_OBSERVED', value: 60 } });
  const restore = h.run('controller', { event: { type: 'DISARM' } });
  const write = prepareWrite(h, actions(restore)[0]);
  const failed = h.run('io-error', { ...write, error: { source: { id: 'journal-writer' }, message: 'secret' } });
  assert.equal(failed.event.type, 'IO_ERROR');
  assert.deepEqual(actions(h.run('controller', failed)), []);
  assert.equal(h.runtime.state.mode, 'FAULT');
  assert.equal(h.runtime.journal.latestRecord.status, 'restore_pending');
  assert.equal(h.runtime.journal.ready, false);
});

test('stale file callbacks from before a config redeploy cannot initialize a new journal', () => {
  const h = configured();
  const oldReads = h.run('journal-start', {})[0];
  h.run('local-config', {}, 'initialize');
  h.run('local-config', { topic: 'TICK' });
  const newReads = h.run('journal-start', {})[0];
  assert.notEqual(oldReads[0].bootId, newReads[0].bootId);
  assert.equal(h.run('journal-collect', { ...oldReads[0], error: { code: 'ENOENT' } }), null);
  assert.deepEqual(plain(h.runtime.bootReads), {});
});

test('HTTP responses from a previous configuration cannot refresh current prices', () => {
  const h = ready();
  const oldRequest = h.run('tibber-request', {})[0];
  h.run('local-config', {}, 'initialize');
  h.run('local-config', { topic: 'TICK' });
  h.runtime.config = live();
  h.runtime.config.config.tibberToken = 'other-local-secret';
  const currentRequest = h.run('tibber-request', {})[0];
  assert.equal(h.run('tibber-evaluator', { ...oldRequest, statusCode: 200,
    payload: JSON.stringify(prices()) }), null);
  assert.equal(h.runtime.pricePayload, null);
  assert.equal(h.run('tibber-evaluator', { ...currentRequest, statusCode: 200,
    payload: JSON.stringify(prices()) }).event.type, 'TICK');
});

test('the default startup graph verifies its probe and never reaches HTTP or hardware outputs', () => {
  const h = harness();
  h.run('local-config', {}, 'initialize');
  const files = new Map();
  const external = [];
  const debug = [];
  const queue = ['boot', 'tibber-poll', 'tick', 'arm'].map(id => ({
    id: 'local-config', message: { topic: byId.get(id).topic },
  }));
  let steps = 0;
  while (queue.length) {
    assert.ok(++steps < 100, 'generated graph must settle');
    const { id, message } = queue.shift();
    const node = byId.get(id);
    let output;
    if (node.type === 'function') output = h.run(id, message);
    else if (node.type === 'file') {
      files.set(message.filename, message.payload);
      output = message;
    } else if (node.type === 'file in') {
      output = files.has(message.filename) ? { ...message, payload: files.get(message.filename) }
        : { ...message, error: { code: 'ENOENT' } };
    } else if (node.type === 'debug') { debug.push(message); continue; }
    else { external.push({ id, message }); continue; }
    if (!output) continue;
    const ports = Array.isArray(output) ? output : [output];
    ports.forEach((port, i) => {
      for (const outgoing of Array.isArray(port) ? port : [port]) {
        if (outgoing) for (const target of node.wires[i]) queue.push({ id: target, message: outgoing });
      }
    });
  }
  assert.deepEqual(external, []);
  assert.deepEqual([...files.keys()],
    ['/data/home/nodered/.node-red/ess-cerbo-test-state-probe.json']);
  assert.equal(h.runtime.journal.ready, true);
  assert.equal(h.runtime.state.mode, 'DISARMED');
  assert.ok(debug.length > 0);
  assert.ok(debug.every(message => !Object.hasOwn(message, 'headers')));
});

for (const [name, mutate] of [
  ['unsupported schema version', record => ({ ...record, schemaVersion: 2 })],
  ['missing sequence', record => { const copy = { ...record }; delete copy.sequence; return copy; }],
  ['noninteger attempt count', record => ({ ...record, restoreAttempts: '1' })],
]) {
  test(`final guard rejects a matching malformed journal and session with a valid restore ticket: ${name}`, () => {
    const { h, action } = started();
    assert.deepEqual(h.run('write-guard', action), { payload: 60 });
    h.time(NOW + 3);
    h.run('controller', { event: { type: 'MIN_SOC_OBSERVED', value: 60 } });
    const restore = h.run('controller', { event: { type: 'DISARM' } });
    const write = prepareWrite(h, actions(restore)[0]);
    const saved = save(h, write, NOW + 4);
    const restoreTicket = h.run('action-router', actions(saved)[0])[1];
    assert.equal(restoreTicket.action.reason, 'restore_baseline');
    h.runtime.journal.latestRecord = mutate(h.runtime.journal.latestRecord);
    h.runtime.state.session = mutate(h.runtime.state.session);
    assert.deepEqual(plain(h.runtime.journal.latestRecord), plain(h.runtime.state.session));
    assert.equal(h.run('write-guard', restoreTicket), null);
  });
}

test('stale HTTP catch errors cannot clear newer prices or consume a newer pending request', () => {
  const h = ready();
  const oldRequest = h.run('tibber-request', {})[0];
  h.run('local-config', {}, 'initialize');
  h.run('local-config', { topic: 'TICK' });
  h.runtime.config = live();
  const currentRequest = h.run('tibber-request', {})[0];
  h.runtime.pricePayload = prices();
  h.runtime.fetchedAtMs = NOW;
  const output = h.run('io-error', { ...oldRequest,
    error: { source: { id: 'tibber-http' }, message: 'old timeout test-local-secret' } });
  assert.deepEqual(plain(h.runtime.pricePayload), prices());
  assert.equal(h.runtime.fetchedAtMs, NOW);
  assert.equal(h.runtime.httpPending.id, currentRequest.requestId);
  assert.equal(output, null);
});

test('uncorrelatable HTTP status notifications cannot mutate current prices or controller inputs', () => {
  const h = ready();
  const request = h.run('tibber-request', {})[0];
  const output = h.run('io-error', {
    status: { fill: 'red', text: 'timeout test-local-secret', source: { id: 'tibber-http' } },
  });
  assert.deepEqual(plain(h.runtime.pricePayload), prices());
  assert.equal(h.runtime.fetchedAtMs, NOW);
  assert.equal(h.runtime.httpPending.id, request.requestId);
  assert.equal(output, null);
});

test('current HTTP catch errors clear prices once and emit a sanitized IO_ERROR', () => {
  const h = ready();
  const request = h.run('tibber-request', {})[0];
  const failed = { ...request,
    error: { source: { id: 'tibber-http' }, message: 'current timeout test-local-secret' } };
  assert.deepEqual(h.run('io-error', failed), { event: { type: 'IO_ERROR', source: 'tibber' } });
  assert.equal(h.runtime.pricePayload, null);
  assert.equal(h.runtime.fetchedAtMs, null);
  assert.equal(h.runtime.httpPending, null);
  assert.equal(h.run('io-error', failed), null);
});


test('generated controller and guard restore after a one-hour rollback before the old clock catches up', () => {
  const { h, action } = started();
  assert.deepEqual(h.run('write-guard', action), { payload: 60 });
  const rollback = NOW - 3_600_000;
  h.time(rollback);
  assert.deepEqual(actions(h.run('controller', { event: { type: 'MIN_SOC_OBSERVED', value: 60 } })), []);
  assert.equal(h.runtime.state.mode, 'RESTORING');
  h.time(rollback + 4_999);
  assert.deepEqual(actions(h.run('controller', { event: { type: 'TICK' } })), []);
  h.time(rollback + 5_000);
  const requested = h.run('controller', { event: { type: 'TICK' } });
  assert.equal(actions(requested)[0]?.action.record.restoreAttempts, 1);
  const write = prepareWrite(h, actions(requested)[0]);
  const saved = save(h, write, rollback + 5_001);
  assert.deepEqual(h.run('write-guard', actions(saved)[0]), { payload: 20 });
  h.time(rollback + 5_002);
  const readback = h.run('controller', { event: { type: 'MIN_SOC_OBSERVED', value: 20 } });
  assert.equal(actions(readback)[0]?.action.record.status, 'completed');
  save(h, prepareWrite(h, actions(readback)[0]), rollback + 5_003);
  assert.equal(h.runtime.state.mode, 'DISARMED');
});

test('generated same-millisecond target after restore retains recovery until another restore and readback', () => {
  const { h, action } = started();
  assert.deepEqual(h.run('write-guard', action), { payload: 60 });
  h.time(NOW + 10);
  h.run('controller', { event: { type: 'MIN_SOC_OBSERVED', value: 60 } });
  const requested = h.run('controller', { event: { type: 'DISARM' } });
  const firstRestore = save(h, prepareWrite(h, actions(requested)[0]), NOW + 11);
  assert.deepEqual(h.run('write-guard', actions(firstRestore)[0]), { payload: 20 });
  h.run('controller', { event: { type: 'MIN_SOC_OBSERVED', value: 60 } });
  h.time(NOW + 12);
  const baseline = h.run('controller', { event: { type: 'MIN_SOC_OBSERVED', value: 20 } });
  assert.deepEqual(actions(baseline), [], 'do not write a completed record after the renewed target');
  assert.equal(h.runtime.state.session.status, 'restore_pending');
  h.time(NOW + 5_011);
  const delayed = h.run('controller', { event: { type: 'MIN_SOC_OBSERVED', value: 60 } });
  const secondRestore = save(h, prepareWrite(h, actions(delayed)[0]), NOW + 5_012);
  assert.deepEqual(h.run('write-guard', actions(secondRestore)[0]), { payload: 20 });
  assert.equal(h.run('write-guard', actions(secondRestore)[0]), null);
  h.time(NOW + 5_013);
  const readback = h.run('controller', { event: { type: 'MIN_SOC_OBSERVED', value: 20 } });
  save(h, prepareWrite(h, actions(readback)[0]), NOW + 5_014);
  assert.equal(h.runtime.state.session, null);
  assert.equal(h.runtime.state.latestRecord.restoreAttempts, 2);
});

for (const failure of ['http-catch', 'http-response', 'soc-input', 'min-soc-input']) {
  test(`generated ${failure} provenance preserves an in-flight restore acknowledgement`, () => {
    const { h, action } = started();
    h.run('write-guard', action);
    h.time(NOW + 3);
    h.run('controller', { event: { type: 'MIN_SOC_OBSERVED', value: 60 } });
    const restore = h.run('controller', { event: { type: 'DISARM' } });
    const write = prepareWrite(h, actions(restore)[0]);
    const pending = plain(h.runtime.state.pendingPersistence);
    let failed;
    if (failure.endsWith('-input')) {
      failed = h.run('io-error', { error: { source: { id: failure }, message: 'private input error' } });
    } else {
      const request = h.run('tibber-request', {})[0];
      failed = failure === 'http-catch'
        ? h.run('io-error', { ...request, error: { source: { id: 'tibber-http' }, message: 'private HTTP error' } })
        : h.run('tibber-evaluator', { ...request, statusCode: 500, payload: 'private HTTP response' });
    }
    assert.equal(failed.event.source, failure.endsWith('-input') ? failure : 'tibber');
    assert.ok(!JSON.stringify(failed).includes('private'));
    assert.deepEqual(actions(h.run('controller', failed)), []);
    assert.equal(h.runtime.state.mode, 'RESTORING');
    assert.deepEqual(plain(h.runtime.state.pendingPersistence), pending);
    let saved = save(h, write, NOW + 4);
    if (failure === 'min-soc-input') {
      assert.deepEqual(actions(saved), []);
      h.time(NOW + 5);
      saved = h.run('controller', { event: { type: 'MIN_SOC_OBSERVED', value: 60 } });
    }
    assert.deepEqual(h.run('write-guard', actions(saved)[0]), { payload: 20 });
  });
}

for (const fault of ['stale-id', 'old-generation', 'wrong-message-generation', 'wrong-filename', 'missing-identity', 'status']) {
  test(`journal writer ${fault} error cannot invalidate a current transaction`, () => {
    const h = ready();
    const write = prepareWrite(h, armAndPrepare(h));
    const message = { ...write, error: { source: { id: 'journal-writer' }, message: 'private disk error' } };
    if (fault === 'stale-id') message.ioId = '0:999';
    if (fault === 'old-generation') h.runtime.epoch += 1;
    if (fault === 'wrong-message-generation') message.ioGeneration += 1;
    if (fault === 'wrong-filename') message.filename = '/data/wrong-file.json';
    if (fault === 'missing-identity') delete message.ioId;
    if (fault === 'status') { delete message.error; message.status = { fill: 'red', source: { id: 'journal-writer' } }; }
    const before = plain(h.runtime);
    assert.equal(h.run('io-error', message), null);
    assert.deepEqual(plain(h.runtime), before);
    if (fault !== 'old-generation') {
      const saved = save(h, write);
      assert.deepEqual(h.run('write-guard', actions(saved)[0]), { payload: 60 });
    }
  });
}

test('matching writer failure carries exact journal provenance once and rejects its late readback', () => {
  const h = ready();
  const write = prepareWrite(h, armAndPrepare(h));
  const expected = plain(h.runtime.state.pendingPersistence);
  const message = { ...write, error: { source: { id: 'journal-writer' }, message: 'private disk error' } };
  const failed = h.run('io-error', message);
  assert.deepEqual(failed.event, { type: 'IO_ERROR', source: 'journal', record: expected.record, slot: expected.slot });
  assert.equal(h.runtime.journal.ready, false);
  assert.equal(h.runtime.io, null);
  assert.deepEqual(actions(h.run('controller', failed)), []);
  assert.equal(h.runtime.state.mode, 'FAULT');
  assert.equal(h.run('io-error', message), null);
  assert.equal(h.run('journal-verify', write), null);
});

test('matching readback failure carries exact journal provenance to the controller', () => {
  const h = ready();
  const write = prepareWrite(h, armAndPrepare(h));
  const expected = plain(h.runtime.state.pendingPersistence);
  const failed = h.run('journal-verify', { ...write, payload: 'invalid' });
  assert.deepEqual(failed.event, { type: 'IO_ERROR', source: 'journal', record: expected.record, slot: expected.slot });
  h.run('controller', failed);
  assert.equal(h.runtime.state.mode, 'FAULT');
});
