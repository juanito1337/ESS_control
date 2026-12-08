import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import test from 'node:test';
import { buildScopedStatusAdapter } from '../scripts/ess-shadow-status-adapters.mjs';

function evaluator(source, globals) {
  return runInContext('(function(msg) {\n' + source + '\n})', createContext(globals));
}

const now = Date.parse('2026-11-22T10:00:00.000Z');
class Clock extends Date { static now() { return now; } }
const clean = value => JSON.parse(JSON.stringify(value));
const autoFlow = () => import('../scripts/build-tesla-auto-flow.mjs');

test('generated automatic flow is deterministic, default-disabled, and has only fixed fenced EVCS outputs', async () => {
  const { buildTeslaAutoFlow, serializeTeslaAutoFlow } = await autoFlow();
  const nodes = buildTeslaAutoFlow();
  assert.equal(readFileSync(new URL('../flows-tesla-auto.json', import.meta.url), 'utf8'), serializeTeslaAutoFlow(nodes));
  const byId = Object.fromEntries(nodes.map(node => [node.id, node]));
  assert.equal(byId['tesla-auto-tab'].disabled, true);
  const targets = nodes.filter(node => node.type.startsWith('victron-output-'));
  assert.deepEqual(targets.map(node => node.path).sort(), ['/SetCurrent', '/StartStop']);
  for (const target of targets) {
    assert.equal(target.service, '');
    assert.ok(!Object.hasOwn(target, 'initial'));
    const upstream = nodes.filter(node => node.wires?.flat().includes(target.id));
    assert.equal(upstream.length, 1);
    assert.match(upstream[0].id, /fence/);
  }
  assert.deepEqual(nodes.filter(node => ['http request', 'exec', 'link in', 'link out'].includes(node.type)), []);
  const mqtt = byId['tesla-auto-command'];
  assert.equal(mqtt.rap, true); assert.equal(mqtt.rh, 2);
  assert.equal(byId[mqtt.broker].protocolVersion, '5');
  assert.ok(byId['tesla-auto-catch'].scope.includes('tesla-auto-set-current'));
  assert.ok(byId['tesla-auto-status-monitor'].scope.includes('tesla-auto-input-evSessionEnergy'));
});

test('generated Functions discard command and sample metadata and fence default-disabled output in a VM', async () => {
  const { buildTeslaAutoFlow } = await autoFlow();
  const nodes = Object.fromEntries(buildTeslaAutoFlow().map(node => [node.id, node]));
  const globals = { global: new Map(), context: new Map(), node: { id: 'vm-controller', status() {} }, Date: Clock, Buffer };
  const evaluate = id => evaluator(nodes['tesla-auto-' + id].func, globals);
  assert.deepEqual(clean(evaluate('sample-mode')({ payload: 0, topic: 'ACK_RECOVERY', key: 'status', filename: '/tmp/a' })),
    { topic: 'SAMPLE', key: 'mode', value: 0 });
  assert.equal(evaluate('command-adapter')({ topic: 'ACK_RECOVERY' }), null);
  const controller = evaluate('controller');
  const first = controller({ topic: 'TICK' });
  assert.equal(first[0].length, 2);
  for (const request of first[0]) controller({ ...request, error: { code: 'ENOENT' } });
  assert.equal(controller({ topic: 'TICK' })[2], null);
  assert.equal(evaluate('fence-set-current')({ payload: 16 }), null);
  assert.equal(evaluate('fence-start-stop')({ payload: 1 }), null);
});

test('shadow scoped telemetry disconnect invalidates Tesla snapshot before planner runs', () => {
  const global = new Map([['essTeslaAutoSnapshot', { schema: 1 }]]);
  const flow = new Map([['essShadow', { samples: { evStatus: { value: 1 } }, teslaPlug: { connected: true } }]]);
  const run = evaluator(buildScopedStatusAdapter('telemetry', 'evStatus'), { global, flow, Date: Clock });
  assert.equal(run({ status: { fill: 'green', text: 'connected' } }), null);
  assert.deepEqual(global.get('essTeslaAutoSnapshot'), { schema: 1 });
  assert.equal(run({ status: { fill: 'yellow', text: 'disconnected' } }).event.type, 'TELEMETRY_INVALID');
  assert.equal(global.get('essTeslaAutoSnapshot'), null);
});

test('generated short test advertises arming and the auto writer blocks a real short-test setup', async () => {
  const { buildWallboxTestFlow } = await import('../scripts/build-wallbox-test-flow.mjs');
  const controller = buildWallboxTestFlow().find(node => node.id === 'wallbox-test-controller');
  const source = controller.func
    .replace('"enabled":false', '"enabled":true').replace('[null,null,null]', '[25,25,25]');
  for (const guard of [null, { active: true }, { active: false, pendingRecord: true }]) {
    const global = new Map([['essTeslaAutoWriter', guard]]);
    const run = evaluator(source, { global, context: new Map(), node: { id: 'short-test', status() {} }, Date: Clock, Buffer });
    const [reads] = run({ topic: 'TICK' });
    for (const file of reads) run({ ...file, error: { code: 'ENOENT' } });
    for (const [key, value] of Object.entries({ mode: 0, startStop: 0, status: 1, setCurrent: 7, maxCurrent: 16,
      evCurrent: 0, evPower: 0, gridPower: 0, gridL1: 0, gridL2: 0, gridL3: 0, soc: 85, minSoc: 60 })) {
      run({ topic: 'SAMPLE', key, value });
    }
    run({ topic: 'ess_control/cerbo/status', payload: {
      schema_version: 1, control_owner: 'EXTERNAL_OR_NONE', tariff_reason: 'OK',
      observed_at: new Date(now).toISOString(), current_price_eur_per_kwh: 0.2, ev_max_price_eur_per_kwh: 0.3,
      price_age_s: 0, price_horizon: {
        start: new Date(now + 900_000).toISOString(), valid_until: new Date(now + 600_000).toISOString(),
        interval_minutes: 15,
      },
    } });
    run({ topic: 'ARM' });
    assert.equal(global.get('essWallboxTestActive').active, guard === null);
    const start = run({ topic: 'START' });
    assert.equal(Boolean(start[1]), guard === null);
    assert.deepEqual(clean(start.slice(2, 4)), [null, null]);
  }
});

test('exported Function initializes, follows the journal wires, starts through its real fence and finalizes', async()=>{
  const exported=JSON.parse(readFileSync(new URL('../flows-tesla-auto.json',import.meta.url),'utf8'));
  const nodes=Object.fromEntries(exported.map(n=>[n.id,n]));
  const control=nodes['tesla-auto-controller'];
  let at=now;
  class MovingClock extends Date {static now() {return at;}}
  const shared=new Map();
  const ctx=new Map();
  const globals={global:shared,context:ctx,node:{id:control.id,status(){}},Date:MovingClock,Buffer};
  // Substitute the four commissioned gates and phase limits only in this private VM.
  const configured=control.func.replace(/("(?:enabled|commissioningConfirmed|independentStopConfirmed|testControllerDisabled)": )false/g,'$1true')
    .replace(/"phaseLimitsA": \[[^\]]+\]/,'"phaseLimitsA": [25,25,25]');
  const run=evaluator(configured,globals);
  const through=(source,port,msg)=>{
    const [target]=source.wires[port];
    return target===control.id ? run(msg) : evaluator(nodes[target].func,globals)(msg);
  };
  evaluator(control.initialize,globals)({});
  assert.ok(ctx.get('teslaAutoRuntime'));
  const reads=run({topic:'TICK'})[0];
  at++;
  for (const request of reads) through(nodes[control.wires[0][0]],0,{...request,error:{code:'ENOENT'}});
  shared.set('essTeslaAutoSnapshot',{schema:1,observedAtMs:now,settings:{enabled:true,targetSoc:70,capacityKwh:65,hours:1,wishPrice:0.3},
    plug:{connected:true,pluggedAtMs:now},soc:{value:40,cableConnected:true,observedAtMs:now,parkedBaselineKwh:0},
    tariff:{fetchedAtMs:now,intervalMinutes:60,coverageEndMs:now+7200000,intervals:[0,1].map(i=>({
      startMs:now+i*3600000,endMs:now+(i+1)*3600000,totalEurPerKwh:0.2}))}});
  at++;
  for (const [key,value] of Object.entries({mode:0,startStop:0,status:1,setCurrent:14,maxCurrent:16,
    evCurrent:0,evPower:0,gridPower:1000,gridL1:2,gridL2:2,gridL3:2,evSessionEnergy:0})) {
    const input=nodes['tesla-auto-input-'+key];
    const sample=through(input,0,{payload:value});
    through(nodes[input.wires[0][0]],0,sample);
  }
  at++;
  const input=nodes['tesla-auto-command'];
  const mqtt=through(input,0,{topic:input.topic,retain:false,payload:JSON.stringify({schema_version:1,
    requested_at:new Date(at).toISOString(),request_id:'a'.repeat(32),action:'ENABLE'})});
  const file=through(nodes[input.wires[0][0]],0,mqtt)[1];
  assert.equal(file.payload,'{"schema":1,"sequence":1,"baselineA":14}\n');
  at++;
  const read=through(nodes[control.wires[1][0]],0,file)[0];
  at++;
  const start=through(nodes[control.wires[0][0]],0,{...read,payload:Buffer.from(file.payload)})[3];
  assert.deepEqual(clean(through(control,3,start)),{payload:1});
  assert.equal(through(control,3,start),null);
  evaluator(control.finalize,globals)({});
  assert.equal(shared.get('essTeslaAutoWriter').active,false);
  assert.equal(shared.get('essTeslaAutoWriter').pendingRecord,true);
});

test('generated shadow router publishes a physical unplug immediately with its own edge marker', async()=>{
  const {buildEssShadowFlow}=await import('../scripts/build-ess-shadow-flow.mjs');
  const nodes=Object.fromEntries(buildEssShadowFlow().map(n=>[n.id,n]));
  const global=new Map(),flow=new Map();
  const globals={global,flow,node:{status(){}},Date:Clock,Buffer};
  evaluator(nodes['shadow-config'].initialize,globals)({});
  evaluator(nodes['shadow-config'].func,globals)({topic:'BOOT'});
  const route=evaluator(nodes['shadow-router'].func,globals);
  const sample=(value,at)=>route({event:{type:'SAMPLE',key:'evStatus',value,observedAtMs:at}});
  sample(1,now-1);
  global.set('essTeslaAutoSnapshot',{schema:1,plug:{connected:true,pluggedAtMs:now-1000}});
  const faults=global.get('essTeslaAutoSnapshotFault');
  sample(0,now);
  assert.equal(global.get('essTeslaAutoSnapshotFault'),faults);
  assert.equal(global.get('essTeslaAutoUnplugAt'),now);
  assert.equal(global.get('essTeslaAutoSnapshot').plug.connected,false);
  sample(0,now+1);
  assert.equal(global.get('essTeslaAutoUnplugAt'),now);
  sample(null,now+2);
  assert.equal(global.get('essTeslaAutoSnapshot'),null);
  assert.ok(global.get('essTeslaAutoSnapshotFault')>0);
});
