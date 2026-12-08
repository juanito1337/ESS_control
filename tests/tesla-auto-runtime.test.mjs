import assert from 'node:assert/strict';
import test from 'node:test';
import { encodeWallboxSlot } from '../src/wallbox-test/sources.mjs';

const now = Date.parse('2026-11-22T10:00:00.000Z');
const commandTopic = 'ess_control/cerbo/tesla_auto/command';
const snapshotFixture = (at = now) => ({
  booted: true,
  evFallbackConfig: { evFallbackEnabled: true, evFallbackTargetSoc: 75,
    evFallbackHours: 1, evFallbackUsableCapacityKwh: 65, token: 'hide' },
  config: { config: { evMaxPriceEurPerKwh: 0.35 } },
  teslaSoc: { value: 40, observedAtMs: at - 1_000, cableConnected: true, stationary:true, baselineKwh:0, secret: 'hide' },
  teslaPlug: { connected: true, observedAtMs: at - 100, pluggedAtMs: at - 5_000 },
  tariff: { code: 'OK', currentOk: true, fetchedAtMs: at - 100, intervalMinutes: 60,
    coverageEndMs: now + 7_200_000, intervals: [0, 1].map(n => ({
      startMs: now + n * 3_600_000, endMs: now + (n + 1) * 3_600_000, totalEurPerKwh: 0.2, secret: 'hide',
    })) },
});
const command = (at, id = 'a'.repeat(32), action = 'ENABLE') => ({
  topic: commandTopic, retain: false,
  payload: JSON.stringify({ schema_version: 1, action, requested_at: new Date(at).toISOString(), request_id: id }),
});
const config = { enabled: true, commissioningConfirmed: true, independentStopConfirmed: true, testControllerDisabled: true,
  gridLimitW: 12000, phaseLimitsA: [25, 25, 25], maxCurrentA: 16, maxPowerW: 11000 };
const map = () => new Map();
const sampleValues = { mode: 0, startStop: 0, status: 1, setCurrent: 7, maxCurrent: 16,
  evCurrent: 0, evPower: 0, gridPower: 0, gridL1: 0, gridL2: 0, gridL3: 0, evSessionEnergy: 0 };

async function rig(options = {}) {
  const { makeAutoSnapshot } = await import('../src/tesla-auto/sources.mjs');
  const { handleTeslaAutoMessage, consumeTeslaAutoWrite, initializeTeslaAutoRuntime } =
    await import('../src/tesla-auto/runtime.mjs');
  const shared = options.shared ?? map();
  const context = options.context ?? map();
  let nodeStatus;
  const node = { id: options.id ?? 'node-first', status(value) { nodeStatus = value; } };
  const snapshot = options.snapshot ?? makeAutoSnapshot(snapshotFixture(), now);
  let lastStatus;
  function send(message, at = now, input = snapshot) {
    const output = handleTeslaAutoMessage(message, context, node, options.config ?? config, at, input, shared);
    if (output[4]) lastStatus = output[4].payload;
    return output;
  }
  const filesMissing = (reads, at = now + 1) =>
    reads.map(read => send({ ...read, error: { code: 'ENOENT' } }, at));
  const initialize = (at = now) => initializeTeslaAutoRuntime(context, node, at, shared);
  const boot = () => filesMissing(send({ topic: 'TICK' })[0]);
  const samples = (at = now + 2) => Object.entries(sampleValues).forEach(([key, value]) => send({ topic: 'SAMPLE', key, value }, at));
  return { send, boot, initialize, samples, filesMissing, context, shared, snapshot,
    status: () => lastStatus, nodeStatus: () => nodeStatus,
    final: (envelope, field, at = now + 4, input = snapshot) =>
      consumeTeslaAutoWrite(envelope, field, at, input, shared),
  };
}

test('MQTT enable accepts exact fresh UTF-8 command with canonical UTC and rejects metadata and replay variants', async () => {
  const { readAutoCommand } = await import('../src/tesla-auto/sources.mjs');
  const ok = command(now - 1);
  assert.deepEqual(readAutoCommand({ ...ok, payload: Buffer.from(ok.payload) }, now, now - 20_000, null),
    { action: 'ENABLE', requestedAtMs: now - 1, requestId: 'a'.repeat(32) });
  for (const candidate of [{ ...ok, retain: true }, { ...ok, topic: 'ENABLE' }, command(now + 5_001),
    command(now - 40_001), { ...ok, payload: ok.payload + ' '.repeat(512) }, { ...ok, payload: JSON.parse(ok.payload) },
    { ...ok, payload: ok.payload.replace('.999Z', 'Z') }, command(now, 'A'.repeat(32)),
    { ...ok, payload: ok.payload.replace('"action":', '"payload":"extra","action":') },
    { ...ok, payload: ok.payload.replace('"action":', '"action":"STOP","action":') }]) {
    assert.equal(readAutoCommand(candidate, now, now - 100_000, null), null);
  }
  assert.equal(readAutoCommand(ok, now, now - 1, null), null);
  assert.equal(readAutoCommand(ok, now, now - 2, now - 1), null);
});

test('shadow snapshot is exact allowlist and faults or expires without reusing stale data', async () => {
  const { makeAutoSnapshot } = await import('../src/tesla-auto/sources.mjs');
  const source = snapshotFixture();
  assert.deepEqual(makeAutoSnapshot(source, now), {
    schema: 1, observedAtMs: now, settings: { enabled: true, targetSoc: 75, hours: 1, capacityKwh: 65, wishPrice: 0.35 },
    soc: { value: 40, observedAtMs: now - 1_000, cableConnected: true, parkedBaselineKwh:0 },
    plug: { connected: true, pluggedAtMs: now - 5_000 },
    tariff: { fetchedAtMs: now - 100, intervalMinutes: 60, coverageEndMs: now + 7_200_000,
      intervals: [{ startMs: now, endMs: now + 3_600_000, totalEurPerKwh: 0.2 },
        { startMs: now + 3_600_000, endMs: now + 7_200_000, totalEurPerKwh: 0.2 }] },
  });
  assert.equal(makeAutoSnapshot({ ...source, tariff: { ...source.tariff, fetchedAtMs: now + 1 } }, now), null);
  assert.equal(makeAutoSnapshot({ ...source, teslaPlug: { ...source.teslaPlug, observedAtMs: now - 30_001 } }, now), null);
  assert.equal(makeAutoSnapshot({ ...source, teslaSoc: { ...source.teslaSoc, observedAtMs: now + 1 } }, now), null);
});

test('runtime disables by default, publishes nonretained heartbeat, and rejects simultaneous writer', async () => {
  const first = await rig({ config: { ...config, enabled: false } });
  const second = await rig({ shared: first.shared, id: 'node-second' });
  first.boot(); first.samples();
  const blocked = first.send(command(now + 3), now + 3);
  assert.deepEqual(blocked.slice(0, 4), [null, null, null, null]);
  assert.equal(first.status().enabled, false);
  assert.ok(first.status().commissioning_blockers.includes('LOCAL_DISABLED'));
  const heartbeat = first.send({ topic: 'TICK' }, now + 10_100)[4];
  assert.equal(heartbeat.retain, false);
  assert.equal(heartbeat.qos, 1);
  assert.equal(heartbeat.topic, 'ess_control/cerbo/tesla_auto/status');
  assert.equal(second.send({ topic: 'TICK' })[0], null);
  assert.equal(second.status(), undefined, 'denied copy must not overwrite the owner’s MQTT status');
  assert.equal(second.nodeStatus().text, 'RECOVERY: WRITER_CONFLICT');
});

test('boot corruption or pending record cannot enqueue wallbox writes', async () => {
  for (const good of [true, false]) {
    const h = await rig();
    const [a, b] = h.send({ topic: 'TICK' })[0];
    h.send({ ...a, payload: Buffer.from(encodeWallboxSlot(1, { schema: 1, baselineA: 7 }) + (good ? '' : ' ')) }, now + 1);
    h.send({ ...b, error: { code: 'ENOENT' } }, now + 1);
    h.samples();
    assert.equal(h.status().phase, 'RECOVERY');
    assert.deepEqual(h.send(command(now + 3), now + 3).slice(0, 4), [null, null, null, null]);
    assert.equal(h.status().baseline_current_a, good ? 7 : null);
  }
});

test('runtime binds save/write/readback and spends its final ticket exactly once', async () => {
  const h = await rig(); h.boot(); h.samples();
  const [reads, file, current, start] = h.send(command(now + 3), now + 3);
  assert.equal(reads, null);
  assert.equal(current, null);
  assert.equal(start, null);
  assert.equal(file.filename, '/data/home/nodered/.node-red/ess-tesla-auto-a.json');
  assert.equal(file.payload, '{"schema":1,"sequence":1,"baselineA":7}\n');
  assert.equal(h.send({ ...file, filename: '/tmp/forged.json' }, now + 4)[0], null);
  const read = h.send(file, now + 4)[0];
  const write = h.send({ ...read, payload: Buffer.from(file.payload) }, now + 5)[2];
  assert.equal(h.final({ ...write, payload: 9 }, 'setCurrent', now + 5), null);
  assert.deepEqual(h.final(write, 'setCurrent', now + 5), { payload: 14 });
  assert.equal(h.final(write, 'setCurrent', now + 6), null);
});

test('retesting an enable id after STOP or a newer timestamp stays disabled', async () => {
  const h = await rig(); h.boot(); h.samples();
  h.send(command(now + 3), now + 3, null);
  h.send(command(now + 4, 'b'.repeat(32), 'STOP'), now + 4, null);
  assert.deepEqual(h.send(command(now + 5), now + 5).slice(1, 4), [null, null, null]);
  assert.equal(h.status().enabled, false);
});

test('unknown file write stays locked across timeout, context reinitialization, and stale callback', async () => {
  const h = await rig(); h.boot(); h.samples();
  const file = h.send(command(now + 3), now + 3)[1];
  h.send({ topic: 'TICK' }, now + 6_000);
  assert.equal(h.status().phase, 'RECOVERY');
  h.initialize(now + 6_100);
  assert.equal(h.send({ topic: 'TICK' }, now + 6_100)[0], null);
  const forged = { ...file, filename: '/tmp/forged.json' };
  assert.deepEqual(h.send(forged, now + 6_101).slice(0, 4), [null, null, null, null]);
  assert.equal(h.status().reason, 'JOURNAL_WRITE_UNKNOWN');
  assert.deepEqual(h.send(file, now + 6_102).slice(1, 4), [null, null, null]);
  const [a, b] = h.send({ topic: 'TICK' }, now + 6_103)[0];
  h.send({ ...a, payload: Buffer.from(file.payload) }, now + 6_104);
  h.send({ ...b, error: { code: 'ENOENT' } }, now + 6_104);
  assert.equal(h.status().phase, 'RECOVERY');
  assert.equal(h.status().baseline_current_a, 7);
});

test('non-exact readback and old tickets after deployment cannot reach hardware', async () => {
  for (const scenario of ['readback', 'deploy', 'expired', 'snapshot']) {
    const h = await rig(); h.boot(); h.samples();
    const file = h.send(command(now + 3), now + 3)[1];
    const read = h.send(file, now + 4)[0];
    const output = h.send({ ...read, payload: Buffer.from(file.payload + (scenario === 'readback' ? ' ' : '')) }, now + 5);
    if (scenario === 'readback') {
      assert.deepEqual(output.slice(2, 4), [null, null]);
      assert.equal(h.status().phase, 'RECOVERY');
    } else {
      assert.ok(output[2]);
      if (scenario === 'deploy') h.initialize(now + 6);
      assert.equal(h.final(output[2], 'setCurrent', scenario === 'expired' ? now + 3000 : now + 6,
        scenario === 'snapshot' ? null : h.snapshot), null);
    }
  }
});

test('a manual mode change queued before the start fence cancels it without commanding the wallbox', async () => {
  const h = await rig(); h.boot(); h.samples();
  const file = h.send(command(now + 3), now + 3)[1];
  const read = h.send(file, now + 4)[0];
  const [,, current] = h.send({ ...read, payload: Buffer.from(file.payload) }, now + 5);
  assert.deepEqual(h.final(current, 'setCurrent', now + 5), { payload: 14 });
  const start = h.send({ topic: 'SAMPLE', key: 'setCurrent', value: 14 }, now + 6)[3];
  assert.ok(start);
  const reply = h.send({ topic: 'SAMPLE', key: 'mode', value: 1 }, now + 7);
  assert.deepEqual(reply.slice(2, 4), [null, null]);
  assert.equal(h.status().reason, 'EXTERNAL_MODE');
  assert.equal(h.final(start, 'startStop', now + 7), null);
});

test('journal callback uses the latest snapshot with exact readback, without reviving an old start', async () => {
  const h = await rig(); h.boot(); h.samples();
  const file = h.send(command(now + 3), now + 3)[1];
  const read = h.send(file, now + 4)[0];
  const invalidated = h.send({ ...read, payload: Buffer.from(file.payload) }, now + 5, null);
  assert.deepEqual(invalidated.slice(2, 4), [null, null]);
  assert.equal(invalidated[1].filename, '/data/home/nodered/.node-red/ess-tesla-auto-b.json');
  assert.equal(invalidated[1].payload, '{"schema":1,"sequence":2,"baselineA":null}\n');
});

test('stale armed-test activity blocks the automatic writer until explicitly cleared', async () => {
  const h = await rig();
  h.shared.set('essWallboxTestActive', { nodeId: 'short', active: true, observedAtMs: now - 86_400_000 });
  assert.equal(h.send({ topic: 'TICK' })[0], null);
  assert.equal(h.status().reason, 'SHORT_TEST_ACTIVE');
  h.shared.set('essWallboxTestActive', { nodeId: 'short', active: false, observedAtMs: now + 1 });
  assert.equal(h.send({ topic: 'TICK' }, now + 1)[0].length, 2);
});

test('a fresh equivalent shadow projection remains authorized but a fault epoch revokes it', async () => {
  for (const faulted of [false, true]) {
    const h = await rig(); h.boot(); h.samples();
    const file = h.send(command(now + 3), now + 3)[1];
    const read = h.send(file, now + 4)[0];
    const [,, current] = h.send({ ...read, payload: Buffer.from(file.payload) }, now + 5);
    const refreshed = structuredClone(h.snapshot);
    refreshed.observedAtMs = now + 6;
    if (faulted) h.shared.set('essTeslaAutoSnapshotFault', 1);
    assert.deepEqual(h.final(current, 'setCurrent', now + 6, refreshed), faulted ? null : { payload: 14 });
  }
});

test('a recovered shadow sample cannot hide an intervening fault from an already authorized start', async () => {
  const h = await rig(); h.boot(); h.samples();
  const file = h.send(command(now + 3), now + 3)[1];
  const read = h.send(file, now + 4)[0];
  const current = h.send({ ...read, payload: Buffer.from(file.payload) }, now + 5)[2];
  assert.ok(h.final(current, 'setCurrent', now + 5));
  const start = h.send({ topic: 'SAMPLE', key: 'setCurrent', value: 14 }, now + 6)[3];
  assert.deepEqual(h.final(start, 'startStop', now + 6), { payload: 1 });
  h.shared.set('essTeslaAutoSnapshotFault', 1);
  const stop = h.send({ topic: 'TICK' }, now + 7)[3];
  assert.deepEqual(h.final(stop, 'startStop', now + 7), { payload: 0 });
});

test('an accepted future-dated command cannot replay over controller reinitialization', async () => {
  const h = await rig(); h.boot(); h.samples();
  const replay = command(now + 4_000);
  h.send(replay, now + 3, null);
  assert.equal(h.status().enabled, true);
  h.initialize(now + 4);
  h.filesMissing(h.send({ topic: 'TICK' }, now + 5)[0], now + 6);
  h.samples(now + 7);
  const repeated = h.send(replay, now + 8);
  assert.deepEqual(repeated.slice(1, 4), [null, null, null]);
  assert.equal(h.status().enabled, false);
});

test('stopping the Function preserves a verified pending journal for the other controller interlock', async () => {
  const h = await rig();
  const { finalizeTeslaAutoRuntime } = await import('../src/tesla-auto/runtime.mjs');
  const [a, b] = h.send({ topic: 'TICK' })[0];
  h.send({ ...a, payload: Buffer.from(encodeWallboxSlot(1, { schema: 1, baselineA: 7 })) }, now + 1);
  h.send({ ...b, error: { code: 'ENOENT' } }, now + 1);
  finalizeTeslaAutoRuntime(h.context, h.shared);
  const guard = h.shared.get('essTeslaAutoWriter');
  assert.equal(guard.active, false);
  assert.equal(guard.pendingRecord, true);
});

async function queuedStart(h, at = now + 3, snapshot = h.snapshot) {
  h.boot(); h.samples();
  h.send({ topic:'SAMPLE', key:'setCurrent', value:14 }, now + 3, snapshot);
  const file = h.send(command(at), at, snapshot)[1];
  const read = h.send(file, at+1, snapshot)[0];
  return h.send({...read, payload:Buffer.from(file.payload)}, at+2, snapshot)[3];
}

test('scoped IO error revokes queued start before issuing a consumable protective stop', async () => {
  const h = await rig();
  const start = await queuedStart(h);
  const stop = h.send({topic:'IO_ERROR'},now+6)[3];
  assert.equal(h.final(start,'startStop',now+7),null);
  assert.deepEqual(h.final(stop,'startStop',now+7),{payload:0});
});

test('final activation expires with direct evidence even inside its one-second ticket lifetime', async () => {
  const h = await rig();
  const start = await queuedStart(h, now+11995);
  assert.ok(start);
  assert.equal(h.final(start,'startStop',now+12200),null);
});

test('final activation expires at the last millisecond of the executable tariff interval', async () => {
  const h = await rig();
  const s = structuredClone(h.snapshot);
  const boundary = now+100;
  s.tariff.intervals = [-1,0,1].map(i=>({startMs:boundary+i*3600000,endMs:boundary+(i+1)*3600000,
    totalEurPerKwh: i===0 ? 1 : 0.1}));
  s.tariff.coverageEndMs = boundary+7200000;
  s.settings.targetSoc = 41;
  const start = await queuedStart(h,now+4,s);
  assert.ok(start);
  assert.equal(h.final(start,'startStop',boundary,s),null);
});

test('local idle ACK requires a verified empty journal and every stopped sample after the last fault', async () => {
  const h = await rig(); h.boot(); h.samples();
  h.send({topic:'IO_ERROR'},now+3);
  h.send({topic:'ACK_RECOVERY'},now+4);
  assert.equal(h.status().phase,'RECOVERY');
  h.samples(now+5);
  h.send({topic:'IO_ERROR'},now+6);
  h.send({topic:'ACK_RECOVERY'},now+7);
  assert.equal(h.status().phase,'RECOVERY');
  h.samples(now+8);
  assert.deepEqual(h.send({topic:'ACK_RECOVERY'},now+9).slice(0,4),[null,null,null,null]);
  assert.equal(h.status().phase,'IDLE');
  assert.equal(h.status().enabled,false);
  assert.ok(h.send(command(now+10),now+10)[1]);
});

test('new session rejects lost, unproven or meter-mismatched parked Fleet anchors', async () => {
  const {makeAutoSnapshot} = await import('../src/tesla-auto/sources.mjs');
  for (const old of [{baselineKwh:0,stationary:true,continuityLost:true},
                     {baselineKwh:0,stationary:true}, {baselineKwh:1.5,stationary:false}, {}]) {
    const source = snapshotFixture();
    source.teslaSoc = {value:40, observedAtMs:now-1000,cableConnected:true,...old};
    const s = makeAutoSnapshot(source,now);
    const h = await rig(); h.boot(); h.samples();
    h.send({topic:'SAMPLE',key:'evSessionEnergy',value:1.5},now+3,s);
    assert.equal(h.send(command(now+4),now+4,s)[1],null);
    assert.equal(h.status().reason,'WAITING_FOR_SOC');
  }
});

test('MQTT lists the disjoint intervals, energy, signed costs and above-wish share from the executing plan', async () => {
  const h = await rig(); h.boot(); h.samples();
  const s = structuredClone(h.snapshot);
  s.settings = {...s.settings, hours:3, targetSoc:62};
  s.tariff.intervals = [0.1,1,0.4,1].map((price,i)=>({startMs:now+i*3600000,endMs:now+(i+1)*3600000,totalEurPerKwh:price}));
  s.tariff.coverageEndMs = now+4*3600000;
  h.send(command(now+3),now+3,s);
  const cycles = h.status().cycles;
  const plan = h.context.get('teslaAutoRuntime').state.plan;
  assert.equal(cycles.length,2);
  assert.ok(cycles[0].end < cycles[1].start);
  for (const [i,cycle] of plan.cycles.entries()) assert.deepEqual(cycles[i],{
    start:new Date(cycle.startMs).toISOString(), end:new Date(cycle.endMs).toISOString(),
    energy_kwh:cycle.energyKwh, price_eur_per_kwh:cycle.priceEurPerKwh, cost_eur:cycle.energyKwh*cycle.priceEurPerKwh,
    above_wish_kwh:cycle.aboveWishPrice ? cycle.energyKwh : 0,
  });
});

test('a lost physical plug edge cancels a queued activation without turning it into an IO error', async () => {
  const h = await rig();
  const start = await queuedStart(h);
  h.shared.set('essTeslaAutoUnplugAt',now+6);
  assert.equal(h.final(start,'startStop',now+6),null);
  const stop=h.send({topic:'TICK'},now+7)[3];
  assert.deepEqual(h.final(stop,'startStop',now+7),{payload:0});
  assert.equal(h.status().reason,'WAITING_FOR_PLUG');
});

test('a queued baseline restore expires with its own quiet and baseline evidence', async () => {
  const h=await rig(); h.boot(); h.samples();
  const file=h.send(command(now+3),now+3)[1];
  const read=h.send(file,now+4)[0];
  const current=h.send({...read,payload:Buffer.from(file.payload)},now+5)[2];
  assert.ok(h.final(current,'setCurrent',now+5));
  const start=h.send({topic:'SAMPLE',key:'setCurrent',value:14},now+6)[3];
  assert.ok(h.final(start,'startStop',now+6));
  const stop=h.send(command(now+7,'b'.repeat(32),'STOP'),now+7)[3];
  assert.ok(h.final(stop,'startStop',now+7));
  const sample=(key,value,ms)=>h.send({topic:'SAMPLE',key,value},now+ms);
  for(const [key,value] of Object.entries({...sampleValues,setCurrent:14})) {
    if(key!=='evPower') sample(key,value,8);
  }
  sample('evPower',0,3900);
  const restore=h.send({topic:'TICK'},now+11950)[2];
  assert.ok(restore);
  assert.equal(h.final(restore,'setCurrent',now+12008),null);
});

test('unplug before the initial current fence can clear the confirmed untouched baseline', async () => {
  for (const consumerFirst of [false,true]) {
    const h=await rig(); h.boot(); h.samples();
    const file=h.send(command(now+3),now+3)[1];
    const read=h.send(file,now+4)[0];
    const current=h.send({...read,payload:Buffer.from(file.payload)},now+5)[2];
    const unplugged=structuredClone(h.snapshot);
    unplugged.plug={connected:false,pluggedAtMs:null};
    h.shared.set('essTeslaAutoUnplugAt',now+6);
    if (consumerFirst) assert.equal(h.final(current,'setCurrent',now+6,unplugged),null);
    h.send({topic:'TICK'},now+6,unplugged);
    if (!consumerFirst) assert.equal(h.final(current,'setCurrent',now+6,unplugged),null);
    for(const [key,value] of Object.entries({...sampleValues,status:0}))
      h.send({topic:'SAMPLE',key,value},now+7,unplugged);
    const output=h.send({topic:'TICK'},now+8008,unplugged);
    assert.deepEqual(output.slice(2,4),[null,null]);
    assert.ok(output[1],'only the journal clear is necessary after the proved unsent setup');
  }
});

test('authorizing session deadline expires at the final output even inside a longer tariff interval', async()=>{
  const h=await rig(); h.boot(); h.samples();
  h.send({topic:'SAMPLE',key:'gridPower',value:12000},now+3);
  h.send(command(now+4),now+4);
  assert.equal(h.status().reason,'GRID_LIMIT');
  const at=now+3600000-100;
  const s=structuredClone(h.snapshot);
  s.observedAtMs=at;
  s.tariff.fetchedAtMs=at;
  for (const slot of s.tariff.intervals) { slot.startMs+=60_000; slot.endMs+=60_000; }
  s.tariff.coverageEndMs+=60_000;
  let file;
  for(const [key,value] of Object.entries({...sampleValues,setCurrent:14})) {
    const out=h.send({topic:'SAMPLE',key,value},at,s);
    file ||= out[1];
  }
  assert.ok(file);
  const read=h.send(file,at+1,s)[0];
  const start=h.send({...read,payload:Buffer.from(file.payload)},at+2,s)[3];
  assert.ok(start);
  assert.equal(h.final(start,'startStop',now+3600004,s),null);
});

test('explicit enable while already connected can anchor the newest correlated parked Fleet refresh', async () => {
  const {makeAutoSnapshot}=await import('../src/tesla-auto/sources.mjs');
  const fixture=snapshotFixture();
  fixture.teslaPlug.pluggedAtMs=null;
  fixture.teslaSoc={value:5,cableConnected:true,observedAtMs:now-2000,continuityLost:true};
  fixture.teslaPreviewReplan={phase:'READY',startedAtMs:now-1500,soc:{
    value:43,observedAtMs:now-500,cableConnected:true,baselineKwh:0,stationary:true}};
  const s=makeAutoSnapshot(fixture,now);
  const h=await rig({snapshot:s}); h.boot(); h.samples();
  assert.ok(h.send(command(now+3),now+3,s)[1]);
  assert.equal(h.status().real_soc_pct,43);
  assert.equal(h.status().real_soc_observed_at,new Date(now-500).toISOString());
  fixture.teslaPreviewReplan.soc.continuityLost=true;
  assert.equal(makeAutoSnapshot(fixture,now).soc.parkedBaselineKwh,null);
  fixture.teslaPreviewReplan.phase='FAILED';
  assert.equal(makeAutoSnapshot(fixture,now).soc.parkedBaselineKwh,null);
});

test('disabled status does not advertise previously planned intervals as executable',async()=>{
  const h=await rig(); h.boot(); h.samples();
  h.send(command(now+3),now+3);
  assert.ok(h.status().cycles.length);
  h.send(command(now+4,'b'.repeat(32),'DISABLE'),now+4);
  assert.deepEqual(h.status().cycles,[]);
});
