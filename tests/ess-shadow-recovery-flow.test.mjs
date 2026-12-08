import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { validateShadowConfig } from '../src/ess-shadow/config.mjs';

const graph = JSON.parse(readFileSync(new URL('../flows-ess-shadow.json', import.meta.url)));
const NOW = Date.parse('2026-11-07T12:00:00Z');
const PREFIX = '/data/home/nodered/.node-red/ess-shadow-session';
const old = { schemaVersion: 2, sequence: 1, windowId: '2026-11-02@07:00[Europe/Berlin]',
  deadlineMs: Date.parse('2026-11-02T06:00:00Z'), deliveredKwh: 0,
  lastSessionEnergyKwh: 11.35412883758545, lastSessionStartMs: null,
  disconnectedAtMs: Date.parse('2026-11-01T12:00:00Z'), connected: false,
  updatedAtMs: Date.parse('2026-11-01T12:00:00Z') };
// Synthetic operator attestation, not the observed meter or an actual history.
const facts = { enabled: true, windowId: '2026-11-09@07:00[Europe/Berlin]', sourceSequence: 1,
  deliveredKwh: 3, operatorReference: 'fixture operator', evidenceReference: 'fixture history',
  backupReference: 'fixture backup', attemptId: '0123456789abcdef0123456789abcdef',
  confirmCompleteHistory: true, confirmBackupSaved: true };
const readings = { soc: 35, minSoc: 24, evStatus: 0, evMode: 0, evSetCurrent: 6,
  evMaxCurrent: 16, evCurrent: 0, evPower: 0, evL1Power: 0, evL2Power: 0, evL3Power: 0,
  evSessionEnergy: 4.54, evSessionTime: 1800 };
const clone = v => Buffer.isBuffer(v) ? Buffer.from(v) : Array.isArray(v) ? v.map(clone)
  : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k,x]) => [k,clone(x)])) : v;
const plain = v => JSON.parse(JSON.stringify(v));
function harness(remapped) {
  assert.ok(graph.some(n => n.id === 'shadow-recovery-config'), 'shipping manual recovery adapter must exist');
  const ids = new Map(graph.map((n,i) => [n.id, remapped ? `remapped-${i}` : n.id]));
  const nodes = graph.map(n => ({ ...n, id: ids.get(n.id), wires: n.wires?.map(w => w.map(id => ids.get(id))),
    scope: n.scope?.map(id => ids.get(id)) }));
  const values = new Map(); let now = NOW; let operatorFacts;
  const h = { nodes, values, get rt() { return values.get('essShadow'); },
    get phase() { return values.get('essShadowRecoveryStatus')?.phase; },
    time(t) { now = t; },
    run(id, msg = {}, field = 'func') {
      const n = nodes.find(n => n.id === (ids.get(id) ?? id));
      assert.equal(n?.type, 'function', id);
      const code = n.id === ids.get('shadow-recovery-config') && field === 'func' && operatorFacts
        ? n[field].replace(/const local = \{[\s\S]*?\};/, `const local = ${JSON.stringify(operatorFacts)};`) : n[field];
      return new vm.Script(`(function(){\n${code}\n})()`).runInNewContext({ msg: clone(msg), Buffer,
        Date: class extends Date { static now() { return now; } },
        flow: { get: k => values.get(k), set: (k,v) => values.set(k,v) }, node: { status() {} } });
    },
    core(id, envelope) {
      const kind = envelope.error ? 'catch' : 'status';
      const ingress = nodes.filter(n => n.type === kind && n.scope?.includes(ids.get(id)));
      assert.equal(ingress.length, 1);
      const result = h.run(ingress[0].wires[0][0], { ...envelope, [kind === 'catch' ? 'error' : 'status']:
        { ...envelope[kind === 'catch' ? 'error' : 'status'], source: { id: ids.get(id), name: 'hostile', type: 'foreign' } } });
      return id === 'shadow-recovery-write' ? h.run(nodes.find(n => n.id === ingress[0].wires[0][0]).wires[0][0], result) : result;
    },
    sample(key, value, at = now) {
      now = at;
      return h.run('shadow-router', { event: { type: 'SAMPLE', key, value, observedAtMs: at } });
    },
    plan() { return h.run('shadow-planner', { event: { type: 'TICK' } }); },
    facts(value) { operatorFacts = value; },
    manual(type) { return h.run('shadow-router', h.run('shadow-recovery-config', { topic: type })); },
    callback(req, payload, error) { return h.run('shadow-recovery-result', { ...req, payload, ...(error && { error }) }); },
    init() {
      h.run('shadow-config', {}, 'initialize'); h.run('shadow-config', { topic: 'BOOT' });
      h.rt.config = validateShadowConfig({ evPhases: 3, evPhaseIndexes: [0,1,2], gridConnectionLimitKw: 22,
        gridReserveKw: 3, gridPhaseLimitA: [32,32,32], gridPhaseReserveA: [5,5,5] });
    },
    boot(a = old, b = null) {
      const reqs = h.run('shadow-ledger-start')[0];
      for (const [i,rec] of [a,b].entries()) h.run('shadow-ledger-collect', { ...reqs[i],
        ...(rec ? { payload: Buffer.from(JSON.stringify(rec)) } : { error: { code: 'ENOENT' } }) });
    },
  };
  h.init(); h.run('shadow-recovery-config', {}, 'initialize'); h.boot();
  for (const [key,value] of Object.entries(readings)) h.sample(key,value);
  h.plan(); assert.equal(h.rt.sessionReason, 'SESSION_RESTART_UNCERTAIN');
  return h;
}
function configureFacts(h, overrides = {}) { h.facts({ ...facts, ...overrides }); }
function ready(h) {
  configureFacts(h); h.manual('PREVIEW'); assert.equal(h.phase, 'COLLECTING');
  h.sample('evStatus', 0, NOW + 1000);
  h.sample('evSessionEnergy', 4.54); h.sample('evSessionTime', 1800);
  h.sample('evSessionEnergy', 4.54, NOW + 2000);
  const out = h.sample('evSessionTime', 1800);
  assert.equal(h.phase, 'READ_SOURCE'); assert.equal(out[4]?.length ?? 0, 0);
  const probes = out[3]; assert.equal(probes.length, 3);
  for (const req of probes) h.callback(req, req.purpose === 'SOURCE_A' ? Buffer.from(JSON.stringify(old)) : undefined,
    req.purpose === 'SOURCE_A' ? undefined : { code: 'ENOENT' });
  assert.equal(h.phase, 'READY'); return probes;
}
function apply(h) { const out = h.manual('APPLY'); assert.equal(h.phase, 'WRITE_AUDIT'); return out[4][0]; }
function ledger(h, audit) {
  const out = h.callback(audit, audit.payload); assert.equal(h.phase, 'WRITE_LEDGER'); return out[2][0];
}
function gated(h) {
  const out = h.plan();
  if (!h.rt.booted) { assert.equal(out, null); assert.equal(h.rt.ledger.ready, false); }
  else { assert.equal(out[0], null); assert.equal(h.rt.view.plan.status, 'PLAN_INVALID'); }
}
function ordinaryWrite(h) {
  h.init(); h.boot({ ...old, sequence:9,
    windowId:facts.windowId,deadlineMs:Date.parse('2026-11-09T06:00:00Z'),deliveredKwh:3,
    connected:true,disconnectedAtMs:null,lastSessionEnergyKwh:4.54,lastSessionStartMs:NOW-1800000,updatedAtMs:NOW-1000 });
  for(const [key,value] of Object.entries({...readings,evStatus:1})) h.sample(key,value);
  h.plan(); h.sample('evSessionEnergy',4.55,NOW+1000); h.sample('evSessionTime',1801);
  const write=h.plan()[0]; assert.ok(write); return write;
}

for (const remapped of [false,true]) {
  const tag = remapped ? 'remapped' : 'original';
  test(`${tag}: defaults and connected telemetry never authorize a recovery write`, () => {
    const h = harness(remapped); h.manual('PREVIEW'); assert.equal(h.phase, 'FAILED');
    configureFacts(h); h.sample('evStatus', 5); h.manual('PREVIEW');
    assert.equal(h.phase, 'FAILED'); assert.equal(h.values.get('essShadowWriteFence'), undefined); gated(h);
  });
  test(`${tag}: preview is read-only; exact audit then ledger activates attested total once`, () => {
    const h = harness(remapped); ready(h); assert.equal(h.values.get('essShadowWriteFence'), undefined);
    const audit = apply(h); assert.equal(audit.filename, `${PREFIX}-recovery-${facts.attemptId}.json`);
    assert.equal(h.values.get('essShadowWriteFence').requestId, audit.requestId);
    assert.equal(h.rt.ledger.record.sequence, 1); gated(h);
    const write = ledger(h,audit); const candidate = JSON.parse(write.payload.toString());
    assert.equal(candidate.deliveredKwh, 3); assert.equal(candidate.sequence, 2);
    assert.equal(candidate.lastSessionEnergyKwh, 4.54); assert.equal(candidate.lastSessionStartMs, null);
    assert.equal(candidate.connected, false); assert.equal(write.filename, `${PREFIX}-b.json`);
    h.callback(write,write.payload); assert.equal(h.phase,'ACTIVE'); assert.equal(h.rt.ledger.record.deliveredKwh,3);
    assert.equal(h.values.get('essShadowWriteFence'), null); h.plan(); assert.equal(h.rt.sessionPending,false);
    h.callback(write,write.payload); assert.equal(h.rt.ledger.record.sequence,2);
    for (const [key,value] of Object.entries(readings)) h.sample(key,value,NOW+3000);
    assert.equal(h.plan()[0],null);
    const restarted = harness(remapped); restarted.init(); restarted.boot(candidate);
    for (const [key,value] of Object.entries(readings)) restarted.sample(key,value,NOW+3000);
    gated(restarted); assert.equal(restarted.rt.sessionReason,'SESSION_RESTART_UNCERTAIN');
  });
  for (const stage of ['audit','ledger']) for (const change of ['reconnect-return','power-return','fault-return','operator-redeploy','config-redeploy','site-config','window','expiry']) {
    test(`${tag}: ${change} during ${stage} cannot activate, pending exact callbacks still settle`, () => {
      const h = harness(remapped); ready(h); const audit=apply(h); const req=stage==='ledger'?ledger(h,audit):audit;
      if(change==='reconnect-return') { h.sample('evStatus',1,NOW+3000); h.sample('evStatus',0); }
      if(change==='power-return') { h.sample('evPower',1,NOW+3000); h.sample('evPower',0); }
      if(change==='fault-return') { h.core('shadow-input-soc',{status:{fill:'red'}}); h.sample('soc',35,NOW+3000); }
      if(change==='operator-redeploy') h.run('shadow-recovery-config',{},'initialize');
      if(change==='config-redeploy') { h.init(); h.boot(); }
      if(change==='site-config') h.rt.config.config.gridReserveKw=4;
      if(change==='window') h.time(Date.parse('2026-11-09T06:00:01Z'));
      if(change==='expiry') h.time(NOW+61000);
      const out=h.callback(req,req.payload); assert.equal(h.phase,'FAILED');
      assert.equal(out?.[2]?.length??0,0); assert.equal(h.values.get('essShadowWriteFence'),null);
      if(stage==='ledger' && change!=='config-redeploy') assert.equal(h.rt.ledger.record.sequence,2);
      if(change==='config-redeploy') assert.equal(h.rt.ledger.ready,false);
      gated(h);
    });
  }
  for (const purpose of ['SOURCE_A','SOURCE_B','AUDIT_ABSENT']) test(`${tag}: ${purpose} rejects unreadable or existing audit data`, () => {
    const h=harness(remapped); configureFacts(h); h.manual('PREVIEW');
    h.sample('evStatus',0,NOW+1000); h.sample('evSessionEnergy',4.54); h.sample('evSessionTime',1800);
    h.sample('evSessionEnergy',4.54,NOW+2000); const probes=h.sample('evSessionTime',1800)[3];
    const req=probes.find(p=>p.purpose===purpose);
    h.callback(req,purpose==='AUDIT_ABSENT'?Buffer.from('existing'):undefined,purpose==='AUDIT_ABSENT'?undefined:{code:'EIO'});
    assert.equal(h.phase,'FAILED'); gated(h);
  });
  for(const stage of ['audit','ledger']) for(const failure of ['error','wrong-bytes','text','writer-catch']) test(`${tag}: ${stage} ${failure} retains unknown-outcome fence and owner`,()=>{
    const h=harness(remapped); ready(h); const audit=apply(h); const req=stage==='ledger'?ledger(h,audit):audit;
    if(failure==='writer-catch') h.core('shadow-recovery-write',{...req,error:{code:'EIO',message:'private'}});
    else h.callback(req,failure==='text'?req.payload.toString():failure==='wrong-bytes'?Buffer.from('wrong'):undefined,
      failure==='error'?{code:'EIO',message:'private'}:undefined);
    assert.equal(h.phase,'FAILED'); assert.equal(h.values.get('essShadowWriteFence').requestId,req.requestId);
    h.manual('PREVIEW'); assert.equal(h.phase,'FAILED');
    h.callback({...req,requestId:'wrong'},req.payload); assert.ok(h.values.get('essShadowWriteFence'));
    h.callback(req,req.payload); assert.equal(h.values.get('essShadowWriteFence'),null);
    assert.equal(h.phase,'FAILED'); gated(h);
  });
  for (const key of Object.keys(readings)) for (const ingress of ['status','error']) test(`${tag}: ${key} ${ingress} epoch survives healthy replacement before ledger readback`,()=>{
    const h=harness(remapped); ready(h); const write=ledger(h,apply(h));
    const prior=h.rt.inputFaultSerial;
    h.core('shadow-input-'+key,ingress==='status'?{status:{fill:'red',text:'private'}}:{error:{message:'private'}});
    assert.equal(h.rt.inputFaultSerial,prior+1);
    h.sample(key,readings[key],NOW+3000);
    h.callback(write,write.payload); assert.equal(h.phase,'FAILED');
    assert.equal(h.rt.ledger.record.deliveredKwh,3); gated(h);
  });
  test(`${tag}: stale file identities and duplicate audit replies cannot release or duplicate writes`,()=>{
    const h=harness(remapped); ready(h); const audit=apply(h);
    for(const mutation of [{generation:0},{requestId:'wrong'},{filename:PREFIX+'-a.json'},{purpose:'LEDGER'}]) {
      const out=h.callback({...audit,...mutation},audit.payload);
      assert.equal(h.phase,'WRITE_AUDIT'); assert.equal(out[2].length,0);
      assert.equal(h.values.get('essShadowWriteFence').requestId,audit.requestId);
    }
    const write=ledger(h,audit);
    assert.equal(h.callback(audit,audit.payload)[2].length,0);
    assert.equal(h.values.get('essShadowWriteFence').requestId,write.requestId);
    h.callback(write,write.payload); assert.equal(h.phase,'ACTIVE');
  });
  test(`${tag}: planner tick expires frozen proof even when new identical receipts are fresh`,()=>{
    const h=harness(remapped); ready(h); const audit=apply(h);
    for(const [key,value] of Object.entries(readings)) h.sample(key,value,NOW+29000);
    h.time(NOW+32001); gated(h); assert.equal(h.phase,'FAILED');
    h.callback(audit,audit.payload); assert.equal(h.phase,'FAILED');
    assert.equal(h.values.get('essShadowWriteFence'),null);
  });
  test(`${tag}: ordinary write lease survives configuration restart and its exact callback cannot activate replacement runtime`,()=>{
    const h=harness(remapped); const write=ordinaryWrite(h);
    assert.equal(h.values.get('essShadowWriteFence').requestId,write.requestId);
    const lease=plain(h.values.get('essShadowWriteFence'));
    h.init(); h.boot(); gated(h);
    assert.deepEqual(plain(h.values.get('essShadowWriteFence')),lease);
    configureFacts(h); h.manual('PREVIEW'); assert.equal(h.phase,'FAILED');
    h.run('shadow-ledger-verify',{...write,requestId:'wrong',payload:Buffer.from(write.payload)});
    assert.ok(h.values.get('essShadowWriteFence'));
    h.run('shadow-ledger-verify',{...write,payload:Buffer.from(write.payload)});
    assert.equal(h.values.get('essShadowWriteFence'),null); assert.equal(h.rt.ledger.ready,false);
    assert.equal(h.rt.booted,false); assert.equal(h.rt.observer,null);
  });
  test(`${tag}: exact ordinary settlement cannot re-enable a different configured ledger prefix`,()=>{
    const h=harness(remapped); const write=ordinaryWrite(h);
    h.rt.config.config.sessionFilePrefix=PREFIX+'-replacement'; h.plan();
    assert.equal(h.rt.ledger.ready,false);
    assert.equal(h.run('shadow-ledger-verify',{...write,payload:Buffer.from(write.payload)}),null);
    assert.equal(h.values.get('essShadowWriteFence'),null); assert.equal(h.rt.ledger.ready,false);
  });
  for(const kind of ['ordinary','recovery']) test(`${tag}: old ${kind} callback settles without creating a runtime after initialize`,()=>{
    const h=harness(remapped); let req;
    if(kind==='ordinary') req=ordinaryWrite(h);
    else { ready(h); req=ledger(h,apply(h)); }
    h.run('shadow-config',{},'initialize'); assert.equal(h.rt,null);
    if(kind==='ordinary') h.run('shadow-ledger-verify',{...req,payload:Buffer.from(req.payload)});
    else h.callback(req,req.payload);
    assert.equal(h.rt,null); assert.equal(h.values.get('essShadowWriteFence'),null);
  });
  test(`${tag}: reconciliation seeds continuity; a future genuine reconnect adds once`,()=>{
    const h=harness(remapped); ready(h); const write=ledger(h,apply(h)); h.callback(write,write.payload); h.plan();
    function settle() {
      let out=h.plan();
      for(let i=0;out?.[0]&&i<5;i++) {
        const req=out[0]; const event=h.run('shadow-ledger-verify',{...req,payload:Buffer.from(req.payload)});
        out=h.run('shadow-planner',event);
      }
      assert.equal(out?.[0],null);
    }
    h.sample('evStatus',1,NOW+5000); settle();
    for(const second of [5,6,7]) {
      h.sample('evSessionEnergy',0.125,NOW+second*1000); settle();
      h.sample('evSessionTime',second-4); settle();
    }
    assert.equal(h.rt.ledger.record.deliveredKwh,3.125); assert.equal(h.rt.ledger.record.connected,true);
    const sequence=h.rt.ledger.record.sequence;
    h.sample('evSessionEnergy',0.125,NOW+8000); h.sample('evSessionTime',4); settle();
    assert.equal(h.rt.ledger.record.deliveredKwh,3.125); assert.equal(h.rt.ledger.record.sequence,sequence);
  });
  test(`${tag}: post-cutover receipts are replayed once and raw operator references never reach publishing`,()=>{
    const h=harness(remapped); ready(h); const audit=apply(h);
    h.sample('evSessionEnergy',4.54,NOW+3000); h.sample('evSessionTime',1800);
    const write=ledger(h,audit);
    h.sample('evSessionEnergy',4.54,NOW+4000); h.sample('evSessionTime',1800);
    h.callback(write,write.payload); assert.equal(h.phase,'ACTIVE');
    assert.equal(h.rt.observer.events.length,0); assert.equal(h.rt.sessionPending,false);
    const out=h.plan(); assert.equal(out[0],null);
    const published=(out[1]??[]).flatMap(intent=>h.run('shadow-publish',intent)??[]);
    const text=JSON.stringify(published);
    for(const reference of [facts.operatorReference,facts.evidenceReference,facts.backupReference,facts.attemptId])
      assert.equal(text.includes(reference),false);
    assert.deepEqual(Object.keys(h.values.get('essShadowRecoveryStatus')).sort(),['phase','reason']);
    assert.doesNotThrow(()=>JSON.stringify([...h.values]));
  });
  test(`${tag}: a new runtime after successful recovery requires and permits a new manual attempt`,()=>{
    const h=harness(remapped); ready(h); const write=ledger(h,apply(h)); h.callback(write,write.payload);
    const committed=plain(h.rt.ledger.record);
    h.init(); h.boot(committed);
    for(const [key,value] of Object.entries(readings)) h.sample(key,value,NOW+3000);
    gated(h); assert.equal(h.rt.sessionReason,'SESSION_RESTART_UNCERTAIN');
    configureFacts(h,{sourceSequence:2,attemptId:'1123456789abcdef0123456789abcdef'});
    h.manual('PREVIEW'); assert.equal(h.phase,'COLLECTING');
    assert.equal(h.rt.sessionPending,true); assert.equal(h.values.get('essShadowWriteFence'),null);
  });
  for(const stage of ['audit','ledger']) test(`${tag}: failed ${stage} owner and unknown fence survive config initialization and new preview`,()=>{
    const h=harness(remapped); ready(h); const audit=apply(h); const req=stage==='ledger'?ledger(h,audit):audit;
    h.callback(req,undefined,{code:'EIO'}); const lease=plain(h.values.get('essShadowWriteFence'));
    h.init(); h.boot(); configureFacts(h); h.manual('PREVIEW');
    assert.equal(h.phase,'FAILED'); assert.deepEqual(plain(h.values.get('essShadowWriteFence')),lease);
    const out=h.callback(req,req.payload); assert.equal(out[2].length,0);
    assert.equal(h.values.get('essShadowWriteFence'),null); assert.equal(h.phase,'FAILED');
    assert.equal(h.rt.ledger.ready,false); assert.equal(h.rt.observer,null);
    if(stage==='ledger') assert.equal(h.values.get('essShadowLastCommitted').record.deliveredKwh,3);
  });
  for(const boundary of ['COLLECTING','READ_SOURCE','READY','WRITE_AUDIT','WRITE_LEDGER']) test(`${tag}: restart at ${boundary} never treats audit or intent as permission`,()=>{
    const h=harness(remapped);
    if(boundary==='COLLECTING') { configureFacts(h); h.manual('PREVIEW'); }
    else if(boundary==='READ_SOURCE') {
      configureFacts(h); h.manual('PREVIEW'); h.sample('evStatus',0,NOW+1000);
      h.sample('evSessionEnergy',4.54); h.sample('evSessionTime',1800);
      h.sample('evSessionEnergy',4.54,NOW+2000); h.sample('evSessionTime',1800);
    } else { ready(h); if(boundary==='WRITE_AUDIT') apply(h); if(boundary==='WRITE_LEDGER') ledger(h,apply(h)); }
    assert.equal(h.phase,boundary);
    const restarted=harness(remapped); gated(restarted);
    assert.equal(restarted.rt.ledger.record.deliveredKwh,0);
    restarted.manual('APPLY'); assert.notEqual(restarted.phase,'ACTIVE');
    assert.equal(restarted.values.get('essShadowWriteFence'),undefined);
  });
}

test('manual controls are local-only and recovery files use dedicated binary paths',()=>{
  for(const id of ['shadow-recovery-preview','shadow-recovery-apply']) {
    const n=graph.find(n=>n.id===id); assert.ok(n,'manual control exists');
    assert.equal(n.once,false); assert.equal(n.repeat,'');
    assert.deepEqual(n.wires,[['shadow-recovery-config']]);
  }
  for(const id of ['shadow-recovery-read','shadow-recovery-readback']) {
    const n=graph.find(n=>n.id===id); assert.equal(n.format,''); assert.equal(n.encoding,'none'); assert.equal(n.allProps,true);
  }
  assert.equal(graph.filter(n => n.type.startsWith('victron-output')).length, 0);
  const mqttInputTargets = graph.filter(n => n.type === 'mqtt in').flatMap(n => n.wires.flat());
  assert.deepEqual(new Set(mqttInputTargets),
    new Set(['shadow-price-settings', 'shadow-tesla-soc', 'shadow-tesla-preview-replan']));
  assert.equal(graph.filter(n=>n.type.startsWith('victron-input-') && n.type !== 'victron-input-custom').length,13);
});
