import test from 'node:test';
import assert from 'node:assert/strict';
import { createTeslaAutoState, transitionTeslaAuto } from '../src/tesla-auto/controller.mjs';

const start = 3_600_000;
const cfg = { enabled: true, commissioningConfirmed: true, independentStopConfirmed: true, testControllerDisabled: true,
  gridLimitW: 12000, phaseLimitsA: [25,25,25], maxCurrentA: 10, maxPowerW: 11000 };
const idle = { mode:0, startStop:0, status:1, setCurrent:16, maxCurrent:16, evCurrent:0, evPower:0,
  gridPower:1000, gridL1:2, gridL2:2, gridL3:2, evSessionEnergy:2 };
function snapshot(now, settings = {}, soc = { value: 50, observedAtMs: start, cableConnected:true }) {
  return { schema:1, observedAtMs:now, settings:{ enabled:true, targetSoc:70, capacityKwh:50, wishPrice:0.2, hours:1, ...settings },
    plug:{ connected:true, pluggedAtMs:start }, soc:{parkedBaselineKwh:2,...soc}, tariff:{ fetchedAtMs:now, intervalMinutes:60,
      coverageEndMs:start * 3, intervals:[1,2].map(i => ({startMs:start*i,endMs:start*(i+1),totalEurPerKwh:0.5})) }};
}
const write = (field, value) => ({kind:'write', field, value});
function fixture(record = null, config = cfg) {
  let state = createTeslaAutoState(start);
  const actions = [];
  function send(type, fields = {}, time = start) {
    const result = transitionTeslaAuto(state, {type, ...fields}, config, time);
    state = result.state;
    if (result.action) actions.push(result.action);
    return result.action;
  }
  const samples = (values, time) => Object.entries(values).forEach(([key,value]) => send('SAMPLE', {key,value}, time));
  send('BOOT_RESULT', {valid:true,record});
  const prepare = () => { samples(idle, start); send('SNAPSHOT',{snapshot:snapshot(start)}); };
  function enable() {
    prepare();
    return send('COMMAND',{action:'ENABLE'});
  }
  function run() {
    assert.deepEqual(enable(), {kind:'save',record:{schema:1,baselineA:16}});
    assert.deepEqual(send('JOURNAL_OK',{},start+1), write('setCurrent',10));
    assert.equal(send('SAMPLE',{key:'setCurrent',value:10},start+1), null);
    assert.deepEqual(send('SAMPLE',{key:'setCurrent',value:10},start+2), write('startStop',1));
    samples({startStop:1,status:2,evCurrent:10,evPower:6900},start+3);
    assert.equal(state.phase,'RUNNING');
  }
  return { send, samples, prepare, enable, run, actions, get state() {return state;} };
}

test('boot is disabled, and incomplete local commissioning cannot authorize ENABLE', () => {
  const f = fixture(); f.prepare();
  assert.equal(f.state.enabled,false); assert.deepEqual(f.actions,[]);
  const g = fixture(null,{...cfg,independentStopConfirmed:false});
  assert.equal(g.enable(),null); assert.equal(g.state.enabled,false);
});

test('verified journal and strictly newer current/start readback precede ongoing charging beyond 120 seconds', () => {
  const f = fixture(); f.run();
  for (let step=1; step<=26; step++) {
    const time = start + step*5000;
    f.samples({...idle, setCurrent:10, startStop:1,status:2,evCurrent:10,evPower:6900,
      evSessionEnergy:2 + step*0.009},time);
    f.send('SNAPSHOT',{snapshot:snapshot(time)},time);
  }
  assert.equal(f.state.phase,'RUNNING');
  assert.equal(f.state.plan.realSoc,50); assert.equal(f.state.plan.socObservedAtMs,start);
  assert.equal(f.state.plan.socSource,'ESTIMATE'); assert.ok(f.state.plan.estimatedSoc>50.4);
  assert.ok(Math.abs(f.state.plan.actualEnergyKwh-0.234)<1e-9);
  const time = start+130001;
  f.send('SNAPSHOT',{snapshot:snapshot(time,{}, {value:49,observedAtMs:time,cableConnected:true})},time);
  assert.equal(f.state.plan.realSoc,49); assert.ok(f.state.plan.estimatedSoc>50.4);
  assert.equal(f.state.plan.socObservedAtMs,time); assert.equal(f.actions.length,3);
});

test('target updates stop charging and completion stays latched across price and target changes', () => {
  const f = fixture(); f.run();
  const at = start+10;
  assert.deepEqual(f.send('SNAPSHOT',{snapshot:snapshot(at,{targetSoc:50})},at),write('startStop',0));
  f.samples({...idle,setCurrent:10},at+1);
  f.send('TICK',{},at+8002);
  assert.deepEqual(f.actions.at(-1),write('setCurrent',16));
  assert.deepEqual(f.send('SAMPLE',{key:'setCurrent',value:16},at+8003),{kind:'clear'});
  f.send('JOURNAL_OK',{},at+8004);
  f.samples(idle,at+8005); f.send('SNAPSHOT',{snapshot:snapshot(at+8005,{targetSoc:90})},at+8005);
  assert.equal(f.state.reason,'TARGET_REACHED'); assert.equal(f.actions.length,6);
});

test('grid headroom changes request lower charging current with confirmation; below 6 A stops', () => {
  const f = fixture(); f.run();
  // 10 A on all phases, plus a newly measured house load on L3.
  f.samples({gridL3:23},start+50);
  assert.deepEqual(f.actions.at(-1),write('setCurrent',9));
  f.samples({setCurrent:9},start+51);
  assert.equal(f.state.phase,'RUNNING');
  assert.deepEqual(f.send('SAMPLE',{key:'gridL3',value:32},start+52),write('startStop',0));
});

test('external stop latches and meter reset/implausible jump stop owned runs', () => {
  const f = fixture(); f.run();
  f.send('SAMPLE',{key:'startStop',value:0},start+4);
  assert.equal(f.state.phase,'RECOVERY'); assert.equal(f.state.reason,'EXTERNAL_STOP');
  f.send('COMMAND',{action:'ENABLE'},start+5); assert.equal(f.actions.length,3);
  for (const value of [0,3]) {
    const g=fixture(); g.run();
    assert.deepEqual(g.send('SAMPLE',{key:'evSessionEnergy',value},start+50),write('startStop',0));
    assert.equal(g.state.reason,'ENERGY_METER_FAULT');
  }
});

test('future snapshot, expired snapshots and mandatory sample outages stop an owned run', () => {
  for (const kind of ['future','stale','samples','tariff','mode','soc']) {
    const f=fixture(); f.run();
    let action;
    if (kind === 'samples') action=f.send('TICK',{},start+12004);
    else {
      const at=start+4, source=snapshot(at);
      if (kind === 'future') source.observedAtMs++;
      if (kind === 'stale') source.observedAtMs-=30001;
      if (kind === 'tariff') source.tariff.fetchedAtMs-=600001;
      if (kind === 'soc') source.soc.observedAtMs=at+1;
      if (kind === 'mode') { f.samples({mode:1},at); assert.equal(f.state.phase,'RECOVERY'); continue; }
      action=f.send('SNAPSHOT',{snapshot:source},at);
    }
    assert.deepEqual(action,write('startStop',0),kind);
  }
});

test('boot recovery never writes; local acknowledgement needs post-boot stopped baseline', () => {
  const f=fixture({schema:1,baselineA:16});
  f.prepare();
  assert.equal(f.send('ACK_RECOVERY'),null);
  f.samples({...idle,setCurrent:10},start+100);
  assert.equal(f.send('ACK_RECOVERY',{},start+100),null);
  f.samples({setCurrent:16},start+101);
  assert.deepEqual(f.send('ACK_RECOVERY',{},start+101),{kind:'clear'});
  f.send('JOURNAL_OK',{},start+102);
  assert.equal(f.state.enabled,false); assert.equal(f.state.record,null);
});

test('unacknowledged save times out and conflicting current while saving prevents charging', () => {
  const f=fixture(); f.enable(); f.send('TICK',{},start+12001);
  assert.equal(f.state.phase,'RECOVERY'); assert.equal(f.actions.length,1);
  const g=fixture(); g.enable(); g.samples({setCurrent:12},start+1); g.send('JOURNAL_OK',{},start+2);
  assert.equal(g.state.phase,'RECOVERY'); assert.equal(g.actions.length,1);
});

test('an invalid future snapshot never becomes authorized merely by waiting', () => {
  const f=fixture();
  f.samples(idle,start);
  f.send('SNAPSHOT',{snapshot:snapshot(start+1)});
  assert.equal(f.send('COMMAND',{action:'ENABLE'},start+2),null);
  assert.equal(f.actions.length,0);
});

test('an observed meter reset during a source outage remains a connection fault after prices return', () => {
  const f=fixture();
  const pricey = snapshot(start);
  pricey.settings.targetSoc=51;
  pricey.settings.hours=2;
  pricey.tariff.intervals[1].totalEurPerKwh=-0.1;
  f.samples(idle,start); f.send('SNAPSHOT',{snapshot:pricey});
  f.send('COMMAND',{action:'ENABLE'}); assert.equal(f.state.reason,'WAITING_FOR_SLOT');
  f.send('SNAPSHOT',{snapshot:null},start+1);
  f.samples({evSessionEnergy:0},start+2); f.samples({evSessionEnergy:2},start+3);
  const restored = snapshot(start+4);
  f.send('SNAPSHOT',{snapshot:restored},start+4);
  assert.equal(f.state.reason,'ENERGY_METER_FAULT'); assert.equal(f.actions.length,0);
});

test('retry stop once, then retain uncertain journal on timeout; unknown IO while running also stops', () => {
  const f=fixture(); f.run();
  assert.deepEqual(f.send('IO_ERROR',{},start+10),write('startStop',0));
  assert.deepEqual(f.send('TICK',{},start+5011),write('startStop',0));
  f.send('TICK',{},start+10011); f.send('TICK',{},start+27010);
  assert.equal(f.state.phase,'RECOVERY'); assert.equal(f.actions.length,5);
  assert.deepEqual(f.state.record,{schema:1,baselineA:16});
});

test('a confirmed new plug edge can establish a new window after target completion', () => {
  const f = fixture();
  f.samples(idle,start); f.send('SNAPSHOT',{snapshot:snapshot(start,{targetSoc:50})});
  f.send('COMMAND',{action:'ENABLE'}); assert.equal(f.state.reason,'TARGET_REACHED');
  const detached = snapshot(start+1); detached.plug={connected:false,pluggedAtMs:null};
  f.send('SNAPSHOT',{snapshot:detached},start+1);
  const attached = snapshot(start+2,{}, {value:40,observedAtMs:start+2,cableConnected:true});
  attached.plug.pluggedAtMs=start+2;
  assert.deepEqual(f.send('SNAPSHOT',{snapshot:attached},start+2),{kind:'save',record:{schema:1,baselineA:16}});
  assert.equal(f.state.plan.deadlineMs,start*2+2);
});

test('confirmed charging reaches the target solely from observed wallbox energy', () => {
  const f=fixture();
  f.run();
  f.send('SNAPSHOT',{snapshot:snapshot(start+4,{targetSoc:51,capacityKwh:1})},start+4);
  f.samples({evSessionEnergy:2.012},start+6000);
  assert.deepEqual(f.actions.at(-1),write('startStop',0)); assert.equal(f.state.reason,'TARGET_REACHED');
  assert.equal(f.state.plan.realSoc,50); assert.equal(f.state.plan.socObservedAtMs,start);
});

test('a charged status and explicit manual current change stop owned charging without overwriting the new current', () => {
  const f=fixture(); f.run(); f.samples({setCurrent:12},start+4);
  assert.deepEqual(f.actions.at(-1),write('startStop',0));
  f.samples({...idle,setCurrent:12},start+5); f.send('TICK',{},start+8006);
  assert.equal(f.state.phase,'RECOVERY'); assert.equal(f.actions.length,4);
  const g=fixture(); g.run(); g.samples({status:3},start+4);
  assert.deepEqual(g.actions.at(-1),write('startStop',0));
});

test('changing window hours updates its deadline relative to the session start', () => {
  const f=fixture(); f.run();
  const time=start+400;
  const source=snapshot(time,{hours:2});
  f.send('SNAPSHOT',{snapshot:source},time);
  assert.equal(f.state.plan.deadlineMs,3*start);
});

test('a real overcurrent on the owned setpoint stops charging even below the site cap', () => {
  const f=fixture(null,{...cfg,maxCurrentA:16});
  f.samples({...idle,setCurrent:9,maxCurrent:10},start);
  f.send('SNAPSHOT',{snapshot:snapshot(start)});
  f.send('COMMAND',{action:'ENABLE'}); f.send('JOURNAL_OK',{},start+1);
  f.samples({setCurrent:10},start+2); f.samples({startStop:1,status:2,evCurrent:10,evPower:6900},start+3);
  assert.equal(f.state.phase,'RUNNING');
  assert.deepEqual(f.send('SAMPLE',{key:'evCurrent',value:13},start+4),write('startStop',0));
});

test('a bundled new snapshot and direct sample are evaluated together before any start authorization', () => {
  const f=fixture();
  const costly=snapshot(start,{hours:2,targetSoc:51});
  costly.tariff.intervals[1].totalEurPerKwh=-0.1;
  f.samples(idle,start); f.send('SNAPSHOT',{snapshot:costly}); f.send('COMMAND',{action:'ENABLE'});
  assert.equal(f.state.reason,'WAITING_FOR_SLOT');
  const at=start+5;
  assert.equal(f.send('SAMPLE',{key:'mode',value:1,snapshot:snapshot(at)},at),null);
  f.samples({mode:0},at+1);
  assert.deepEqual(f.actions.at(-1),{kind:'save',record:{schema:1,baselineA:16}});
});

test('a baseline above EVSE MaxCurrent blocks a run that cannot safely restore it', () => {
  const f=fixture();
  f.samples({...idle,maxCurrent:8},start); f.send('SNAPSHOT',{snapshot:snapshot(start)});
  assert.equal(f.send('COMMAND',{action:'ENABLE'}),null);
  assert.equal(f.actions.length,0);
});

test('manual mode switches during journal save remain a conflict even if the mode flips back before readback', () => {
  const f=fixture(); f.enable();
  f.samples({mode:1},start+1); f.samples({mode:0},start+2);
  assert.equal(f.send('JOURNAL_OK',{},start+3),null);
  assert.equal(f.state.phase,'RECOVERY'); assert.equal(f.state.reason,'EXTERNAL_MODE');
});

test('an already completed connection publishes no executable cycles after a target increase', () => {
  const f=fixture();
  f.samples(idle,start); f.send('SNAPSHOT',{snapshot:snapshot(start,{targetSoc:50})}); f.send('COMMAND',{action:'ENABLE'});
  f.send('SNAPSHOT',{snapshot:snapshot(start+1,{targetSoc:90})},start+1);
  assert.deepEqual(f.state.plan.cycles,[]); assert.equal(f.state.plan.plannedPowerW,0);
  assert.equal(f.state.reason,'TARGET_REACHED'); assert.equal(f.actions.length,0);
});

test('enable before the first observed plug can use a later confirmed edge and rejects replayed old connections', () => {
  const f=fixture(); f.samples(idle,start); f.send('COMMAND',{action:'ENABLE'});
  const at=start+100;
  const source=snapshot(at,{}, {value:45,cableConnected:true,observedAtMs:at});
  source.plug.pluggedAtMs=at;
  assert.deepEqual(f.send('SNAPSHOT',{snapshot:source},at),{kind:'save',record:{schema:1,baselineA:16}});
  const g=fixture(); g.samples(idle,start); g.send('SNAPSHOT',{snapshot:snapshot(start,{targetSoc:50})});
  g.send('COMMAND',{action:'ENABLE'});
  const replay=snapshot(start-1);
  replay.plug={connected:false,pluggedAtMs:null};
  g.send('SNAPSHOT',{snapshot:replay},start+5); g.send('SNAPSHOT',{snapshot:snapshot(start+6)},start+6);
  assert.equal(g.state.reason,'TARGET_REACHED'); assert.equal(g.actions.length,0);
});

test('after a headroom pause and cooldown the same authorized session can start a second run', () => {
  const f=fixture(); f.run();
  const at=start+6;
  assert.deepEqual(f.send('SAMPLE',{key:'gridPower',value:12500},at),write('startStop',0));
  f.samples({...idle,setCurrent:10},at+1);
  f.send('TICK',{},at+8002);
  f.samples({setCurrent:16},at+8003); f.send('JOURNAL_OK',{},at+8004);
  for (let ms=9000; ms<=37000; ms+=4000) {
    f.samples(idle,at+ms);
    f.send('SNAPSHOT',{snapshot:snapshot(at+ms)},at+ms);
    assert.equal(f.actions.length,6);
  }
  f.samples(idle,at+39000);
  assert.deepEqual(f.actions.at(-1),{kind:'save',record:{schema:1,baselineA:16}});
  assert.deepEqual(f.send('JOURNAL_OK',{},at+39001),write('setCurrent',10));
  assert.deepEqual(f.send('SAMPLE',{key:'setCurrent',value:10},at+39002),write('startStop',1));
});

test('daily operating session continues from original Fleet time after it exceeds the initial 15 minute limit', () => {
  const f=fixture(); f.run();
  for (let step=1; step<=92; step++) {
    const time=start+step*10000;
    f.samples({...idle, setCurrent:10,startStop:1,status:2,evCurrent:10,evPower:6900,
      evSessionEnergy:2+step*0.019},time);
    f.send('SNAPSHOT',{snapshot:snapshot(time)},time);
  }
  assert.equal(f.state.phase,'RUNNING'); assert.equal(f.state.plan.socObservedAtMs,start);
  assert.equal(f.state.plan.socSource,'ESTIMATE'); assert.ok(f.state.plan.estimatedSoc>53);
});

test('unconfirmed start is stopped after 20 seconds and unresolved current setting retains its journal', () => {
  const f=fixture(); f.enable(); f.send('JOURNAL_OK',{},start+1);
  f.samples({setCurrent:10},start+2);
  for (const delta of [5000,10000,15000,20001]) f.samples({...idle,setCurrent:10},start+delta);
  assert.deepEqual(f.send('TICK',{},start+20002),write('startStop',0));
  assert.equal(f.state.reason,'CHARGING_NOT_CONFIRMED');
  const g=fixture(); g.enable(); g.send('JOURNAL_OK',{},start+1);
  g.samples(idle,start+6000); g.samples(idle,start+12000);
  assert.equal(g.send('TICK',{},start+12001),null); assert.equal(g.state.phase,'STOPPING');
  assert.equal(g.state.reason,'CURRENT_NOT_CONFIRMED'); assert.ok(g.state.record);
});

test('physical current may settle after a confirmed downward setpoint within the hard limits', () => {
  const f=fixture(); f.run();
  f.samples({gridL3:23},start+500); f.samples({setCurrent:9},start+501);
  assert.equal(f.state.phase,'RUNNING'); f.send('TICK',{},start+502);
  assert.equal(f.state.phase,'RUNNING');
  f.samples({evCurrent:9,evPower:6210},start+2500);
  assert.notEqual(f.state.phase,'STOPPING');
});

test('EV ramp never credits pre-start grid or phase readings to increase the setpoint', () => {
  for (const phaseLimited of [false,true]) {
    const f=fixture(null,{...cfg,maxCurrentA:16,phaseLimitsA:[32,32,32]});
    f.samples({...idle,gridPower:phaseLimited?2000:7000,gridL1:phaseLimited?26:10.2},start);
    f.send('SNAPSHOT',{snapshot:snapshot(start)}); f.send('COMMAND',{action:'ENABLE'});
    assert.deepEqual(f.send('JOURNAL_OK',{},start+1),write('setCurrent',6));
    f.samples({setCurrent:6},start+2);
    f.samples({startStop:1,status:2,evCurrent:6,evPower:4140},start+3);
    assert.equal(f.send('TICK',{},start+4),null);
    assert.equal(f.state.plan.currentA,6);
    f.samples({gridPower:13000},start+5);
    assert.deepEqual(f.actions.at(-1),write('startStop',0));
  }
});

test('after an upward adjustment the next increase needs new site evidence of the changed EV load', () => {
  const f=fixture(null,{...cfg,maxCurrentA:16,phaseLimitsA:[32,32,32]});
  const values={...idle,setCurrent:6,gridPower:7000};
  f.samples(values,start);
  f.send('SNAPSHOT',{snapshot:snapshot(start)}); f.send('COMMAND',{action:'ENABLE'});
  f.send('JOURNAL_OK',{},start+1);
  const running={...values,startStop:1,status:2,evCurrent:6,evPower:4140,gridPower:11140};
  f.samples(running,start+2);
  for (const delta of [5000,10000,15000]) f.samples(running,start+delta);
  f.samples({gridPower:9000},start+15001);
  assert.deepEqual(f.actions.at(-1),write('setCurrent',9));
  f.samples({setCurrent:9},start+15002);
  f.samples({evCurrent:9,evPower:6210},start+15003);
  f.send('TICK',{},start+15004);
  assert.equal(f.state.desiredA,9);
  assert.equal(f.state.phase,'RUNNING');
});

test('after a downshift a delayed physical load change needs later grid and phase observations before growth', () => {
  const f=fixture(); f.run();
  f.samples({gridL3:23},start+500);
  assert.deepEqual(f.actions.at(-1),write('setCurrent',9));
  f.samples({setCurrent:9},start+501);
  const high={...idle,setCurrent:9,startStop:1,status:2,evCurrent:10,evPower:6900,gridL3:2};
  f.samples(high,start+6000); f.samples(high,start+12000);
  f.samples({evCurrent:9,evPower:6210},start+12510);
  f.send('TICK',{},start+12511);
  assert.equal(f.state.desiredA,9);
  f.samples({gridL2:29},start+12512);
  assert.deepEqual(f.actions.at(-1),write('startStop',0));
});

test('confirmed unplug during journal save can clear an untouched baseline after exact readback', () => {
  const f=fixture(); f.enable();
  f.samples({status:0},start+1);
  assert.deepEqual(f.send('JOURNAL_OK',{},start+2),{kind:'clear'});
  assert.equal(f.state.enabled,true);
  assert.equal(f.actions.filter(a=>a.kind==='write').length,0);
});

test('fresh unplug following the stop-bit edge can settle the stopped run and restore its owned setpoint', () => {
  const f=fixture(); f.run();
  f.samples({startStop:0},start+5);
  assert.equal(f.state.reason,'EXTERNAL_STOP');
  f.samples({status:0},start+6);
  assert.equal(f.state.phase,'STOPPING');
  f.samples({...idle,status:0,setCurrent:10},start+7);
  f.send('TICK',{},start+8010);
  assert.deepEqual(f.actions.at(-1),write('setCurrent',16));
});

function sixAmpRun() {
  const f=fixture(null,{...cfg,maxCurrentA:16,phaseLimitsA:[32,32,32]});
  const parked={...idle,setCurrent:6,gridPower:7000};
  f.samples(parked,start);
  f.send('SNAPSHOT',{snapshot:snapshot(start)}); f.send('COMMAND',{action:'ENABLE'});
  assert.deepEqual(f.send('JOURNAL_OK',{},start+1),write('startStop',1));
  const running={...parked,startStop:1,status:2,evCurrent:6,evPower:4140,gridPower:11140,gridL1:16,gridL2:16,gridL3:16};
  f.samples(running,start+2);
  assert.equal(f.state.phase,'RUNNING');
  return {f,running};
}

test('one watt of EV meter noise permits growth after stable lower house demand is observed',()=>{
  const {f,running}=sixAmpRun();
  for(let i=1;i<=36 && f.state.desiredA===6;i++) {
    const at=start+i*5000;
    const evPower=4140+i%2;
    f.samples({...running,evPower,gridPower:2000+evPower,gridL1:9,gridL2:9,gridL3:9,evSessionEnergy:2+i*0.00575},at);
    f.send('SNAPSHOT',{snapshot:snapshot(at)},at);
  }
  assert.deepEqual(f.actions.at(-1),write('setCurrent',13));
});

test('cumulative one-watt ramp cannot cross an amp boundary on obsolete site evidence',()=>{
  const {f,running}=sixAmpRun();
  f.samples({...running,gridPower:10845},start+5000);
  // 7 A would appear feasible after 18 extra credited watts against this old grid value.
  for(let watts=1;watts<=100;watts++) f.samples({evPower:4140+watts},start+5000+watts*5);
  f.samples({evCurrent:6,evPower:4240},start+8000);
  f.send('TICK',{},start+8001);
  assert.equal(f.state.desiredA,6);
  assert.equal(f.state.phase,'RUNNING');
  f.samples({...running,evPower:4240,gridPower:6240,gridL1:9,gridL2:9,gridL3:9},start+8002);
  assert.deepEqual(f.actions.at(-1),write('setCurrent',13));
});
