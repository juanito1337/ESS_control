import test from 'node:test';
import assert from 'node:assert/strict';
import { handleTeslaAutoMessage, consumeTeslaAutoWrite } from '../src/tesla-auto/runtime.mjs';

const origin = Date.parse('2026-11-22T10:00:00.000Z');
const config = { enabled:true, commissioningConfirmed:true, independentStopConfirmed:true,
  testControllerDisabled:true, gridLimitW:12000, phaseLimitsA:[24,24,24], maxCurrentA:6, maxPowerW:11000 };

// Entire adapter loop is simulated, including file-close/readback, final output
// authorization and later device readback. No filesystem or network device IO.
function plant({meter = value => value} = {}) {
  const context = new Map(), shared = new Map(), files = new Map(), commands = [];
  const node = {id:'integration-auto',status() {}};
  let clock = origin, lastPhysics = origin, lastStatus;
  const values = {mode:0,startStop:0,status:1,setCurrent:16,maxCurrent:16,evCurrent:0,evPower:0,
    gridPower:2000,gridL1:3,gridL2:3,gridL3:3,evSessionEnergy:0};
  let snapshot, connected = true, plugTime = origin, energy = 0;
  const renew = at => {
    snapshot = {schema:1,observedAtMs:at,
      settings:{enabled:true,targetSoc:52,hours:1,capacityKwh:75,wishPrice:0.2},
      soc:{value:50,observedAtMs:plugTime,cableConnected:true,parkedBaselineKwh:values.startStop ? null : values.evSessionEnergy},
      plug:{connected,pluggedAtMs:connected ? plugTime : null},
      tariff:{fetchedAtMs:origin+Math.floor((at-origin)/300000)*300000,intervalMinutes:60,
        coverageEndMs:origin+7200000,intervals:[0,1].map(index=>({startMs:origin+index*3600000,
          endMs:origin+(index+1)*3600000,totalEurPerKwh:0.4}))}};
  };
  renew(origin);
  function send(message, at) {
    assert.ok(at >= clock, 'simulated receive time must increase');
    clock=at;
    const queue=[];
    const output=handleTeslaAutoMessage(message,context,node,config,clock,snapshot,shared);
    if (output[4]) lastStatus=output[4].payload;
    for(const request of (Array.isArray(output[0])?output[0]:output[0]?[output[0]]:[])) {
      queue.push(files.has(request.filename)?{...request,payload:Buffer.from(files.get(request.filename))}:
        {...request,error:{code:'ENOENT'}});
    }
    if(output[1]) {
      files.set(output[1].filename,output[1].payload);
      queue.push(output[1]);
    }
    for(const [index,field] of [[2,'setCurrent'],[3,'startStop']]) {
      if(!output[index]) continue;
      const accepted=consumeTeslaAutoWrite(output[index],field,clock,snapshot,shared);
      assert.ok(accepted,'fresh owned action should pass final fence');
      assert.equal(consumeTeslaAutoWrite(output[index],field,clock,snapshot,shared),null,'one-use ticket');
      commands.push({at:clock,field,value:accepted.payload});
      values[field]=accepted.payload;
      if(field==='setCurrent') queue.push({topic:'SAMPLE',key:'setCurrent',value:values.setCurrent});
      else {
        lastPhysics=clock;
        Object.assign(values,{status:values.startStop?2:(connected?1:0),evCurrent:values.startStop?values.setCurrent:0,
          evPower:values.startStop?values.setCurrent*690:0});
        for(const key of ['startStop','status','evCurrent','evPower']) queue.push({topic:'SAMPLE',key,value:values[key]});
      }
    }
    for(const next of queue) send(next,clock+1);
    return output;
  }
  function sampleAll(at) {
    energy += values.evPower*(at-lastPhysics)/3600000000;
    values.evSessionEnergy = meter(energy);
    lastPhysics=at;
    values.gridPower=2000+values.evPower;
    for(const key of ['gridL1','gridL2','gridL3']) values[key]=3+values.evCurrent;
    renew(at);
    for(const [key,value] of Object.entries(values)) send({topic:'SAMPLE',key,value},Math.max(at,clock));
    send({topic:'TICK'},clock);
  }
  send({topic:'TICK'},origin);
  sampleAll(origin+10);
  const enableAt=origin+20;
  send({topic:'ess_control/cerbo/tesla_auto/command',retain:false,payload:JSON.stringify({schema_version:1,
    action:'ENABLE',requested_at:new Date(enableAt).toISOString(),request_id:'0'.repeat(32)})},enableAt);
  function plug(value, at, directFirst) {
    connected=value;
    if (value) plugTime=at;
    else if (!directFirst) shared.set('essTeslaAutoUnplugAt',at);
    values.status=value?1:0;
    if (!directFirst) renew(at);
    send({topic:'SAMPLE',key:'status',value:values.status},at);
    if (!value && directFirst) shared.set('essTeslaAutoUnplugAt',at);
    renew(clock);
  }
  function reportPlugTime(pluggedAtMs, at) {
    renew(at);
    snapshot.plug.pluggedAtMs=pluggedAtMs;
    send({topic:'TICK'},at);
  }
  return {sampleAll,commands,files,context,values,renew,send,plug,reportPlugTime,status:()=>lastStatus,clock:()=>clock};
}

test('real adapter completes an above-wish session after 15-minute Fleet age using measured energy, then stays stopped',()=>{
  const p=plant();
  assert.equal(p.commands.filter(c=>c.field==='startStop'&&c.value===1).length,1);
  for(let seconds=5;seconds<=1800;seconds+=5) p.sampleAll(origin+seconds*1000);
  const status=p.status();
  assert.equal(status.phase,'IDLE');
  assert.equal(status.reason,'TARGET_REACHED');
  assert.equal(status.stopped,true);
  assert.equal(status.real_soc_pct,50);
  assert.equal(status.real_soc_observed_at,new Date(origin).toISOString());
  assert.ok(status.estimated_soc_pct>=52);
  assert.ok(status.delivered_kwh>=1.66);
  assert.equal(p.commands.filter(c=>c.field==='startStop'&&c.value===1).length,1);
  assert.equal(p.commands.filter(c=>c.field==='startStop'&&c.value===0).length,1);
  assert.equal(p.values.setCurrent,16,'original setpoint restored after confirmed stop');
  assert.ok(p.commands.find(c=>c.field==='startStop'&&c.value===0).at-origin>900000,
    'longer than both short-test duration and initial Fleet freshness');
  assert.equal(p.context.get('teslaAutoRuntime').journal.record,null);
});

test('a fresh HA STOP traverses the real runtime and cannot be undone by a new plan tick',()=>{
  const p=plant();
  p.sampleAll(origin+5000);
  const at=p.clock()+1;
  p.send({topic:'ess_control/cerbo/tesla_auto/command',retain:false,payload:JSON.stringify({schema_version:1,
    action:'STOP',requested_at:new Date(at).toISOString(),request_id:'1'.repeat(32)})},at);
  for(let seconds=10;seconds<=90;seconds+=5) p.sampleAll(origin+seconds*1000);
  assert.equal(p.status().enabled,false);
  assert.equal(p.status().stopped,true);
  assert.equal(p.commands.filter(c=>c.field==='startStop'&&c.value===1).length,1);
  assert.equal(p.commands.filter(c=>c.field==='startStop'&&c.value===0).length,1);
  assert.equal(p.values.setCurrent,16);
});

test('frozen meter under sustained confirmed load stops without inventing energy or SoC',()=>{
  const p=plant({meter:()=>0});
  for(let seconds=5;seconds<=2400;seconds+=5) p.sampleAll(origin+seconds*1000);
  assert.equal(p.status().phase,'RECOVERY');
  assert.equal(p.status().reason,'ENERGY_METER_STALLED');
  assert.equal(p.commands.filter(c=>c.field==='startStop'&&c.value===0).length,1);
  assert.equal(p.values.evSessionEnergy,0);
  const session = p.context.get('teslaAutoRuntime').state.session;
  assert.equal(session.estimatedSoc,50);
  assert.equal(session.lastEnergy,0);
});

test('coarsely quantized healthy energy progresses and stops at the measured target',()=>{
  const p=plant({meter:kwh=>Math.floor(kwh*10)/10});
  for(let seconds=5;seconds<=1800;seconds+=5) p.sampleAll(origin+seconds*1000);
  assert.equal(p.status().reason,'TARGET_REACHED');
  assert.equal(p.values.setCurrent,16);
});

test('known unplug in either observation order stops, restores and permits the next plug session',()=>{
  for (const directFirst of [false,true]) {
    const p=plant();
    p.sampleAll(origin+5000);
    p.plug(false,origin+5010,directFirst);
    for(let seconds=10;seconds<=60;seconds+=5) p.sampleAll(origin+seconds*1000);
    assert.equal(p.status().phase,'IDLE');
    assert.equal(p.status().enabled,true);
    assert.equal(p.status().stopped,true);
    assert.equal(p.values.setCurrent,16);
    assert.equal(p.context.get('teslaAutoRuntime').journal.record,null);
    p.plug(true,origin+61000,false);
    p.sampleAll(origin+62000);
    assert.equal(p.commands.filter(c=>c.field==='startStop'&&c.value===1).length,2);
  }
});

test('loss of the known plug time on a second session stops and latches that connection',()=>{
  const p=plant();
  p.sampleAll(origin+5000);
  p.plug(false,origin+5010,false);
  for(let seconds=10;seconds<=60;seconds+=5) p.sampleAll(origin+seconds*1000);
  p.plug(true,origin+61000,false);
  p.sampleAll(origin+62000);
  assert.equal(p.status().phase,'RUNNING');
  assert.equal(p.commands.filter(c=>c.field==='startStop'&&c.value===1).length,2);
  p.reportPlugTime(null,origin+62010);
  const state=()=>p.context.get('teslaAutoRuntime').state;
  assert.equal(state().phase,'STOPPING');
  assert.equal(state().latch,'PLUG_CONTINUITY_LOST');
  assert.deepEqual(p.commands.at(-1),{field:'startStop',value:0,at:origin+62010});
  // An old edge appearing again cannot establish a third session.
  for(let seconds=65;seconds<=115;seconds+=5) p.sampleAll(origin+seconds*1000);
  assert.equal(state().latch,'PLUG_CONTINUITY_LOST');
  assert.equal(p.commands.filter(c=>c.field==='startStop'&&c.value===1).length,2);
});
