import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const script = fileURLToPath(new URL('../scripts/copy-shadow-services.mjs', import.meta.url));
const artifact = fileURLToPath(new URL('../flows-ess-shadow.json', import.meta.url));
const build = JSON.parse(readFileSync(artifact, 'utf8'));
const hasLocalBinding = node => ['victron-input-system', 'victron-input-ess', 'victron-input-evcharger'].includes(node.type);
const inputs = nodes => nodes.filter(hasLocalBinding);
const privateMarker = 'synthetic-sensitive-contents';

function fixture() {
  const tab = build.find(node => node.type === 'tab');
  const services = { system: 'system/0', ess: 'settings', evcharger: 'evcharger/40' };
  const nodes = inputs(build).map((node, index) => {
    const service = 'com.victronenergy.' + services[node.type.slice('victron-input-'.length)];
    return {
      ...node, id: 'remapped-input-' + index, z: 'remapped-tab', wires: [['old-wiring']],
      service, serviceObj: { service, name: 'Configured device', password: privateMarker },
      pathObj: { ...node.pathObj, name: 'Configured measurement', token: privateMarker },
      onlyChanges: true, credentials: { password: privateMarker },
    };
  });
  return [{ ...tab, id: 'remapped-tab' }, ...nodes,
    { id: 'old-http', z: 'remapped-tab', type: 'http request', credentials: { token: privateMarker } }];
}

function transfer(t, source) {
  const directory = mkdtempSync(join(tmpdir(), 'ess-copy-services-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const sourcePath = join(directory, 'existing.json');
  const targetPath = join(directory, 'prepared.json');
  writeFileSync(sourcePath, JSON.stringify(source));
  const run = () => spawnSync(process.execPath, [script, sourcePath, targetPath], { encoding: 'utf8' });
  return { run, targetPath };
}

test('transfer copies remapped services and safe metadata into the clean passive graph', t => {
  const source = fixture();
  const { run, targetPath } = transfer(t, { rev: 'fixture', flows: source });
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  const raw = readFileSync(targetPath, 'utf8');
  assert.doesNotMatch(raw, /synthetic-sensitive-contents|old-wiring|remapped-input/);
  assert.equal(statSync(targetPath).mode & 0o777, 0o600);
  const prepared = JSON.parse(raw);
  assert.deepEqual(prepared.filter(node => !hasLocalBinding(node)),
    build.filter(node => !hasLocalBinding(node)));
  for (const [index, node] of inputs(prepared).entries()) {
    const current = inputs(source)[index];
    assert.equal(node.service, current.service);
    assert.equal(node.serviceObj.name, 'Configured device');
    assert.equal(node.pathObj.name, 'Configured measurement');
    assert.equal(node.path, current.path);
    assert.equal(node.onlyChanges, false);
  }
  const collision = run();
  assert.equal(collision.status, 1);
  assert.equal(readFileSync(targetPath, 'utf8'), raw);
});

test('transfer rejects missing, duplicate, mixed or inconsistent bindings without output', t => {
  for (const corrupt of [
    nodes => { inputs(nodes)[0].service = ''; },
    nodes => { delete inputs(nodes)[0].serviceObj; },
    nodes => { inputs(nodes)[0].serviceObj.service = 'com.victronenergy.system/42'; },
    nodes => { nodes.push({ ...nodes[0], label: 'Unrelated duplicate ID' }); },
    nodes => { nodes[0].id = ''; for (const input of inputs(nodes)) input.z = ''; },
    nodes => { nodes.push({ ...inputs(nodes)[0], id: 'duplicate' }); },
    nodes => { const ev = nodes.find(node => node.type === 'victron-input-evcharger');
      ev.service = ev.serviceObj.service = 'com.victronenergy.evcharger/41'; },
    nodes => { inputs(nodes)[0].pathObj.path = '/different'; },
    nodes => { nodes.push({ ...nodes[0], id: 'second-shadow-tab' }); },
  ]) {
    const nodes = fixture();
    corrupt(nodes);
    const { run, targetPath } = transfer(t, nodes);
    const result = run();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /^Zuordnung:/);
    assert.doesNotMatch(result.stderr, /synthetic-sensitive-contents|remapped-input|\/[0-9]{2}/);
    assert.throws(() => readFileSync(targetPath), { code: 'ENOENT' });
  }
});
