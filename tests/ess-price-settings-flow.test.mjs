import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { buildEssShadowFlow } from '../scripts/build-ess-shadow-flow.mjs';

const nodes = buildEssShadowFlow();
const byId = new Map(nodes.map(node => [node.id, node]));

test('the passive graph exposes only the scoped price and fallback settings', () => {
  const inputs = nodes.filter(node => node.type === 'mqtt in' && node.topic.startsWith('ess_control/cerbo/settings/'));
  assert.deepEqual(inputs.map(node => node.topic).sort(), [
    'ess_control/cerbo/settings/ev_fallback_enabled/set',
    'ess_control/cerbo/settings/ev_fallback_hours/set',
    'ess_control/cerbo/settings/ev_fallback_target_soc/set',
    'ess_control/cerbo/settings/ev_fallback_usable_capacity_kwh/set',
    'ess_control/cerbo/settings/ev_max_price_ct_per_kwh/set',
    'ess_control/cerbo/settings/house_battery_max_price_ct_per_kwh/set',
  ]);
  assert.ok(inputs.every(node => JSON.stringify(node.wires) === JSON.stringify([['shadow-price-settings']])));
  assert.equal(nodes.some(node => node.type.startsWith('victron-output-')), false);
  const writer = byId.get('shadow-price-settings-write');
  assert.equal(writer.overwriteFile, 'true');
  assert.equal(writer.createDir, false);
  assert.equal(writer.appendNewline, false);
  assert.deepEqual(writer.wires, [['shadow-price-settings']]);
});

test('the normal local configuration consumes acknowledged settings and gates unknown settings', () => {
  const values = new Map();
  const run = id => new vm.Script(`(function () { ${byId.get(id).func} })()`).runInNewContext({
    msg: { topic: 'TICK' }, Buffer, Date, node: { status() {} },
    flow: { get: key => values.get(key), set: (key, value) => values.set(key, value) },
  });
  run('shadow-config');
  assert.equal(values.get('essShadow').config.errors.includes('EV_PRICE_LIMIT_INVALID'), true);
  assert.equal(values.get('essShadow').houseBatteryConfig.maxPriceEurPerKwh, null);
  assert.equal(values.get('essShadow').evFallbackConfig, null);
  const fallback = { evFallbackEnabled: true, evFallbackHours: 8, evFallbackTargetSoc: 53,
    evFallbackUsableCapacityKwh: 77 };
  values.set('essShadowPriceSettings', { ready: true, evMaxPriceEurPerKwh: 0.275,
    houseBatteryMaxPriceEurPerKwh: 0.315, ...fallback });
  run('shadow-config');
  assert.equal(values.get('essShadow').config.config.evMaxPriceEurPerKwh, 0.275);
  assert.equal(values.get('essShadow').houseBatteryConfig.maxPriceEurPerKwh, 0.315);
  assert.deepEqual({ ...values.get('essShadow').evFallbackConfig }, fallback);
  assert.equal(values.get('essShadowPriceDefaults').evMaxPriceEurPerKwh, 0.30);
  values.get('essShadow').lastStatusPublishedAtMs = Date.now();
  assert.equal(run('shadow-price-settings-refresh').topic, 'PLAN_TICK');
  assert.equal(values.get('essShadow').lastStatusPublishedAtMs, null);
});

test('the generated normal entry points apply HA values only after the closed-file readback', () => {
  const values = new Map();
  const contexts = new Map();
  const disk = new Map();
  const publications = [];
  let nowMs = Date.parse('2026-11-12T12:00:00.000Z');
  const run = (id, msg = {}) => {
    if (!contexts.has(id)) contexts.set(id, new Map());
    const store = contexts.get(id);
    return new vm.Script(`(function () { ${byId.get(id).func} })()`).runInNewContext({
      msg, Buffer, Date: class extends Date { static now() { return nowMs; } }, node: { status() {} },
      flow: { get: key => values.get(key), set: (key, value) => values.set(key, value) },
      context: { get: key => store.get(key), set: (key, value) => store.set(key, value) },
    });
  };
  const drain = first => {
    const queue = [first];
    let count = 0;
    while (queue.length) {
      assert.ok(++count < 100, 'settings-to-config feedback must settle');
      const output = queue.shift();
      if (!output) continue;
      for (const read of Array.isArray(output[0]) ? output[0] : output[0] ? [output[0]] : []) {
        queue.push(run('shadow-price-settings', disk.has(read.filename)
          ? { ...read, payload: disk.get(read.filename) } : { ...read, error: { code: 'ENOENT' } }));
      }
      if (output[1]) {
        disk.set(output[1].filename, Buffer.from(output[1].payload));
        queue.push(run('shadow-price-settings', output[1]));
      }
      if (output[2]) publications.push(JSON.parse(output[2].payload));
      if (output[3]) {
        run('shadow-price-settings-refresh', output[3]);
        run('shadow-config', { topic: 'PLAN_TICK' });
        queue.push(run('shadow-price-settings', run('shadow-price-settings-defaults')));
      }
    }
  };
  run('shadow-config', { topic: 'BOOT' });
  drain(run('shadow-price-settings', run('shadow-price-settings-defaults')));
  assert.equal(values.get('essShadow').config.config.evMaxPriceEurPerKwh, 0.30);
  const command = run('shadow-price-settings', {
    topic: 'ess_control/cerbo/settings/ev_max_price_ct_per_kwh/set', payload: '27.5', retain: false,
  });
  assert.ok(command[1], 'the HA change must persist first');
  assert.equal(values.get('essShadowPriceSettings').evMaxPriceEurPerKwh, 0.30);
  assert.equal(command[2], null, 'pending values must not be acknowledged');
  nowMs += 100;
  drain(command);
  assert.equal(values.get('essShadow').config.config.evMaxPriceEurPerKwh, 0.275);
  assert.equal(publications.at(-1).ev_max_price_ct_per_kwh, 27.5);
  drain(run('shadow-price-settings', {
    topic: 'ess_control/cerbo/settings/house_battery_max_price_ct_per_kwh/set', payload: '31.5', retain: false,
  }));
  assert.equal(values.get('essShadow').houseBatteryConfig.maxPriceEurPerKwh, 0.315);
  assert.equal(values.get('essShadow').config.config.evMaxPriceEurPerKwh, 0.275);
  const fallbackCommand = run('shadow-price-settings', {
    topic: 'ess_control/cerbo/settings/ev_fallback_enabled/set', payload: 'true', retain: false,
  });
  assert.ok(fallbackCommand[1]);
  assert.equal(values.get('essShadow').evFallbackConfig.evFallbackEnabled, false);
  drain(fallbackCommand);
  assert.equal(values.get('essShadow').evFallbackConfig.evFallbackEnabled, true);
  assert.equal(publications.at(-1).ev_fallback_enabled, true);
});
