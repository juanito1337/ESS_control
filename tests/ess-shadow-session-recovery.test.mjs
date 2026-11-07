import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeSessionRecord, advanceSessionRecord } from '../src/ess-shadow/session-ledger.mjs';
import { createSessionObserver, recordSessionSample, evaluateSessionObserver } from '../src/ess-shadow/session-observer.mjs';
const api = await import('../src/ess-shadow/session-recovery.mjs').catch(error => {
  if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
  return {};
});

// Entirely synthetic fixtures; no file/device I/O. Friday-to-Monday Berlin period.
const NOW = Date.parse('2026-11-07T12:00:00Z');
const WINDOW = { windowId: '2026-11-09@07:00[Europe/Berlin]',
  windowStartMs: Date.parse('2026-11-06T06:00:00Z'), deadlineMs: Date.parse('2026-11-09T06:00:00Z') };
const OLD = { schemaVersion: 2, sequence: 11, windowId: '2026-11-06@07:00[Europe/Berlin]',
  deadlineMs: WINDOW.windowStartMs, deliveredKwh: 11.354, lastSessionEnergyKwh: 11.354,
  lastSessionStartMs: null, disconnectedAtMs: Date.parse('2026-11-05T14:00:00Z'),
  connected: false, updatedAtMs: Date.parse('2026-11-05T14:00:00Z') };
const PREFIX = '/data/home/nodered/.node-red/test-recovery';
const CONFIG = { evPhases: 3, evPhaseIndexes: [0, 1, 2], gridConnectionLimitKw: 30,
  gridReserveKw: 1, gridPhaseLimitA: [40, 40, 40], gridPhaseReserveA: [1, 1, 1], sessionFilePrefix: PREFIX };
const VALUES = { soc: 50, minSoc: 20, evStatus: 0, evMode: 0, evSetCurrent: 16, evMaxCurrent: 16,
  evCurrent: 0, evPower: 0, evL1Power: 0, evL2Power: 0, evL3Power: 0, evSessionEnergy: 4.54, evSessionTime: 999 };
const FACTS = { enabled: true, windowId: WINDOW.windowId, sourceSequence: 11, deliveredKwh: 5,
  operatorReference: 'synthetic operator', evidenceReference: 'synthetic complete history', backupReference: 'synthetic backup',
  attemptId: '0123456789abcdef0123456789abcdef', confirmCompleteHistory: true, confirmBackupSaved: true };

function rig() {
  assert.equal(typeof api.transitionRecovery, 'function', 'pure supervised reducer must exist');
  let state = api.createRecoveryState(), serial = 13;
  const context = { nowMs: NOW, generation: 2, window: { ...WINDOW }, prefix: PREFIX, config: { ...CONFIG },
    configFingerprint: 'synthetic-v1', ledger: { ready: true, record: { ...OLD }, slot: 'a' },
    sessionReason: 'SESSION_RESTART_UNCERTAIN', observerFault: null, ordinaryIoPending: false,
    ordinaryProposalPending: false, inputFaultSerial: 0,
    samples: Object.fromEntries(Object.entries(VALUES).map(([key, value], i) =>
      [key, { value, observedAtMs: NOW, revision: i + 1 }])) };
  const h = {
    context, facts: { ...FACTS }, get state() { return state; },
    step(event) { const r = api.transitionRecovery(state, event, context); state = r.state; return r; },
    preview() { return this.step({ type: 'PREVIEW', ...this.facts }); },
    sample(key, value = VALUES[key], offset = 1, extra = {}) {
      context.nowMs += offset;
      const event = { type: 'SAMPLE', key, value, observedAtMs: context.nowMs, revision: ++serial, ...extra };
      // Deliberately call before replacement, matching the required router order.
      const r = this.step(event);
      context.samples[key] = { value: event.value, observedAtMs: event.observedAtMs, revision: event.revision };
      return r;
    },
    proof() {
      this.sample('evStatus'); this.sample('evSessionEnergy'); this.sample('evSessionTime');
      this.sample('evSessionEnergy'); return this.sample('evSessionTime');
    },
    ack(effect, extra = {}) { return this.step({ type: 'FILE_RESULT', purpose: effect.purpose,
      requestId: effect.requestId, generation: effect.generation, filename: effect.filename,
      payload: effect.bytes && Buffer.from(effect.bytes), ...extra }); },
    ready() {
      assert.equal(this.preview().state.phase, 'COLLECTING');
      const probes = this.proof().effects;
      assert.equal(probes.length, 3);
      for (const probe of probes) this.ack(probe, probe.purpose === 'SOURCE_A'
        ? { payload: Buffer.from(' \n' + encodeSessionRecord(context.ledger.record) + '\n') }
        : { errorCode: 'ENOENT' });
      assert.equal(state.phase, 'READY', state.reason);
      return probes;
    },
    apply() { return this.step({ type: 'APPLY', ...this.facts }); },
    activate() {
      this.ready(); const audit = this.apply().effects[0];
      const ledger = this.ack(audit).effects[0];
      const result = this.ack(ledger); return { result, audit, ledger };
    },
  };
  return h;
}

test('disabled/default facts and the observed connected CHARGED 4.54 cannot recover history', () => {
  for (const fields of [{}, { enabled: false }, { deliveredKwh: null }, { confirmCompleteHistory: false }, { confirmBackupSaved: false }]) {
    const h = rig(); h.facts = Object.keys(fields).length ? { ...FACTS, ...fields } : {};
    const r = h.preview(); assert.equal(r.state.phase, 'FAILED'); assert.deepEqual(r.effects, []);
    assert.equal(r.committed, null); assert.equal(api.seedRecoveredObserver(h.state), null);
  }
  const h = rig(); h.context.samples.evStatus.value = 3;
  assert.equal(h.preview().state.phase, 'FAILED');
});

for (const fields of [
  { unknown: true }, { deliveredKwh: NaN }, { deliveredKwh: Infinity }, { deliveredKwh: -1 }, { deliveredKwh: '5' },
  { deliveredKwh: 781 }, { sourceSequence: 10 }, { windowId: 'old' }, { operatorReference: '' },
  { evidenceReference: ' '.repeat(3) }, { backupReference: 'x'.repeat(129) }, { attemptId: '../x' },
  { attemptId: 'A'.repeat(32) }, { enabled: 1 }, { confirmBackupSaved: 'true' },
]) test(`reject malformed operator facts ${JSON.stringify(fields)}`, () => {
  const h = rig(); Object.assign(h.facts, fields); assert.equal(h.preview().state.phase, 'FAILED');
});

for (const [name, change] of [
  ['ordinary IO', c => { c.ordinaryIoPending = true; }], ['ordinary proposal', c => { c.ordinaryProposalPending = true; }],
  ['unrelated fault', c => { c.observerFault = 'SESSION_ENERGY_JUMP'; }],
  ['unsupported reason', c => { c.sessionReason = 'SESSION_BOUNDARY_PENDING'; }],
  ['no source', c => { c.ledger.record = null; }], ['not ready', c => { c.ledger.ready = false; }],
  ['overflow', c => { c.ledger.record.sequence = Number.MAX_SAFE_INTEGER; }],
  ['future source', c => { c.ledger.record.updatedAtMs = NOW + 1; }],
  ['inconsistent source', c => { c.ledger.record.windowId = WINDOW.windowId; }],
  ['invalid slot', c => { c.ledger.slot = 'c'; }], ['invalid config', c => { c.config.evPhases = null; }],
  ['wrong prefix', c => { c.prefix += '/other'; }], ['invalid epoch', c => { c.inputFaultSerial = -1; }],
]) test(`reject ${name}`, () => { const h = rig(); change(h.context); assert.equal(h.preview().state.phase, 'FAILED'); });

test('same-period committed amount cannot decrease', () => {
  const h = rig(); Object.assign(h.context.ledger.record, { windowId: WINDOW.windowId, deadlineMs: WINDOW.deadlineMs,
    updatedAtMs: NOW - 1000, disconnectedAtMs: NOW - 1000 });
  assert.equal(h.preview().state.phase, 'FAILED');
});

test('only independent post-preview receipts create stable proof, never ticks or callbacks', () => {
  const h = rig(); h.preview();
  for (let n = 0; n < 5; n++) assert.deepEqual(h.step({ type: 'TICK' }).effects, []);
  h.sample('evStatus');
  h.sample('evSessionEnergy'); h.sample('evSessionTime');
  h.sample('evSessionEnergy');
  for (let n = 0; n < 5; n++) assert.deepEqual(h.step({ type: 'TICK' }).effects, []);
  assert.equal(h.state.phase, 'COLLECTING', 'an unmatched energy receipt cannot reuse a timer');
  const r = h.sample('evSessionTime'); assert.equal(r.effects.length, 3);
  assert.ok(r.effects.every(e => e.type === 'READ_FILE'));
  assert.equal(api.seedRecoveredObserver(h.state), null);
});

test('a late status receipt cannot turn already-consumed E/T receipts into a new pair', () => {
  const h = rig(); h.preview(); h.sample('evSessionEnergy'); h.sample('evSessionTime');
  h.sample('evSessionEnergy'); h.sample('evSessionTime');
  assert.equal(h.state.phase, 'COLLECTING');
  assert.deepEqual(h.sample('evStatus').effects, []);
  h.sample('evSessionEnergy');
  assert.equal(h.sample('evSessionTime').effects.length, 3);
});

test('unrecorded latest-context replacements cannot manufacture proof on a tick or unrelated sample', () => {
  for (const trigger of ['TICK', 'SAMPLE']) {
    const h = rig(); h.preview(); h.context.nowMs++;
    h.context.samples.evSessionEnergy = { value: 4.54, observedAtMs: h.context.nowMs, revision: 14 };
    const r = trigger === 'TICK' ? h.step({ type: 'TICK' }) : h.sample('soc', 51);
    assert.equal(r.state.phase, 'FAILED'); assert.deepEqual(r.effects, []);
  }
});

test('same-time renewed receipts do not supply a second independent timestamp', () => {
  const h = rig(); h.preview(); h.sample('evStatus'); h.sample('evSessionEnergy'); h.sample('evSessionTime');
  h.sample('evSessionEnergy', 4.54, 0, { observedAtMs: NOW + 2 });
  h.sample('evSessionTime', 999, 0);
  assert.equal(h.state.phase, 'COLLECTING');
  h.sample('evSessionEnergy'); assert.equal(h.sample('evSessionTime').effects.length, 3);
});

test('every required input must be valid and fresh at preview, including non-boundary values', () => {
  for (const key of Object.keys(VALUES)) for (const change of [samples => { delete samples[key]; },
    samples => { samples[key].observedAtMs = NOW - 30001; }, samples => { samples[key].value = null; }]) {
    const h = rig(); change(h.context.samples); assert.equal(h.preview().state.phase, 'FAILED', key);
  }
});

test('unknown samples, clock rollback and changed valid config latch failure', () => {
  for (const change of [h => h.sample('unknown', 0),
    h => { h.context.nowMs--; h.step({ type: 'TICK' }); },
    h => { h.context.config.gridReserveKw = 2; h.step({ type: 'TICK' }); }]) {
    const h = rig(); h.preview(); change(h); assert.equal(h.state.phase, 'FAILED');
  }
});

for (const [key, value] of Object.entries({ ...VALUES, evStatus: 1, evSessionEnergy: 4.6, evSessionTime: 1000,
  evCurrent: 0.1, evPower: 1, evL1Power: 1, evL2Power: 1, evL3Power: 1, soc: NaN, minSoc: -1, evMode: 8,
  evSetCurrent: 17, evMaxCurrent: null })) test(`every transient invalid/boundary sample latches ${key}`, () => {
  const h = rig(); h.preview(); h.sample(key, value); h.sample(key, VALUES[key]);
  assert.equal(h.state.phase, 'FAILED'); assert.deepEqual(h.proof().effects, []);
});

for (const extra of [{ revision: 1 }, { observedAtMs: NOW - 1 }, { observedAtMs: NOW + 100000 }, { observedAtMs: NOW - 31000 }]) {
  test(`reject receipt rollback/reuse/future/stale ${JSON.stringify(extra)}`, () => {
    const h = rig(); h.preview(); assert.equal(h.sample('evSessionEnergy', 4.54, 1, extra).state.phase, 'FAILED');
  });
}

test('valid non-boundary telemetry changes do not invalidate recovery', () => {
  const h = rig(); h.ready();
  for (const [key, value] of Object.entries({ soc: 51, minSoc: 21, evMode: 1, evSetCurrent: 6, evMaxCurrent: 17 })) h.sample(key, value);
  const audit = h.apply().effects[0], ledger = h.ack(audit).effects[0];
  assert.equal(h.ack(ledger).activated, true);
});

test('raw source bytes and missing sibling are preserved; preview never writes', () => {
  const h = rig(); const probes = h.ready(); assert.ok(probes.every(e => e.type === 'READ_FILE'));
  const audit = h.apply().effects[0];
  assert.equal(audit.purpose, 'AUDIT'); assert.equal(audit.type, 'WRITE_FILE');
  assert.equal(audit.filename, PREFIX + '-recovery-' + FACTS.attemptId + '.json');
  const envelope = JSON.parse(audit.bytes.toString());
  assert.equal(Buffer.from(envelope.source.raw.a, 'base64').toString(), ' \n' + encodeSessionRecord(OLD) + '\n');
  assert.equal(envelope.source.raw.b, null); assert.equal(envelope.status, 'INTENDED');
  assert.equal(envelope.candidate.record.deliveredKwh, 5);
  assert.equal(envelope.proof.cutoverMs, NOW + 5);
  assert.equal(envelope.facts.confirmCompleteHistory, true);
  assert.equal(envelope.proof.telemetry?.evCurrent.value, 0, 'audit must preserve measured zero-load proof');
  assert.equal(envelope.proof.telemetry.evL3Power.value, 0);
  assert.equal(Object.keys(envelope.proof.telemetry).length, 13);
  assert.equal(envelope.correlation.auditRequestId, audit.requestId);
  const ledger = h.ack(audit).effects[0];
  assert.equal(envelope.correlation.ledgerRequestId, ledger.requestId);
  assert.equal(envelope.config.evPhases, 3);
});

for (const [name, purpose, result] of [
  ['corrupt sibling', 'SOURCE_B', { payload: Buffer.from('{') }],
  ['no source', 'SOURCE_A', { errorCode: 'ENOENT' }],
  ['oversized source', 'SOURCE_A', { payload: Buffer.alloc(16385) }],
  ['source text not binary', 'SOURCE_A', { payload: encodeSessionRecord(OLD) }],
  ['source mismatch', 'SOURCE_A', { payload: Buffer.from(encodeSessionRecord({ ...OLD, deliveredKwh: 12 })) }],
  ['unreadable source', 'SOURCE_B', { errorCode: 'EACCES' }],
  ['audit exists', 'AUDIT_ABSENT', { payload: Buffer.alloc(0) }],
  ['audit unreadable', 'AUDIT_ABSENT', { errorCode: 'EACCES' }],
  ['audit ambiguous', 'AUDIT_ABSENT', {}],
]) test(`source/audit probes reject ${name}`, () => {
  const h = rig(); h.preview(); const probes = h.proof().effects;
  for (const probe of probes) h.ack(probe, probe.purpose === purpose ? result :
    probe.purpose === 'SOURCE_A' ? { payload: Buffer.from(encodeSessionRecord(OLD)) } : { errorCode: 'ENOENT' });
  assert.equal(h.state.phase, 'FAILED'); assert.deepEqual(h.apply().effects, []);
});

test('source selection validates both siblings and accepts a lower valid sibling', () => {
  const h = rig(); h.preview(); const probes = h.proof().effects;
  for (const p of probes) h.ack(p, p.purpose === 'AUDIT_ABSENT' ? { errorCode: 'ENOENT' } :
    { payload: Buffer.from(encodeSessionRecord(p.purpose === 'SOURCE_A' ? OLD : { ...OLD, sequence: 10 })) });
  assert.equal(h.state.phase, 'READY');
});

test('conflicting equal-sequence slots never produce a ready proposal', () => {
  const h = rig(); h.preview(); const probes = h.proof().effects;
  for (const p of probes) h.ack(p, p.purpose === 'AUDIT_ABSENT' ? { errorCode: 'ENOENT' } :
    { payload: Buffer.from(encodeSessionRecord(p.purpose === 'SOURCE_A' ? OLD : { ...OLD, deliveredKwh: 12 })) });
  assert.equal(h.state.phase, 'FAILED');
});

test('new preview can abandon read probes but ignores their stale callbacks', () => {
  const h = rig(); h.preview(); const oldProbes = h.proof().effects;
  h.preview(); const probes = h.proof().effects;
  for (const p of oldProbes) assert.deepEqual(h.ack(p, { errorCode: 'EACCES' }).effects, []);
  assert.equal(h.state.phase, 'READ_SOURCE');
  for (const p of probes) h.ack(p, p.purpose === 'SOURCE_A' ? { payload: Buffer.from(encodeSessionRecord(OLD)) } : { errorCode: 'ENOENT' });
  assert.equal(h.state.phase, 'READY');
});

test('effects cannot mutate the frozen ticket or candidate and later receipts do not move cutover', () => {
  const h = rig(); h.ready(); h.sample('evStatus'); h.sample('evSessionEnergy'); h.sample('evSessionTime');
  const audit = h.apply().effects[0]; const exact = Buffer.from(audit.bytes); audit.bytes.fill(0);
  const ledger = h.ack(audit, { payload: exact }).effects[0];
  const r = h.ack(ledger); assert.equal(r.activated, true); assert.equal(r.committed.record.updatedAtMs, NOW + 5);
  assert.equal(api.seedRecoveredObserver(h.state).events.length, 3);
});

test('apply consumes once and byte-exact audit verification must precede ledger write', () => {
  const h = rig(); h.ready(); const audit = h.apply().effects[0];
  assert.deepEqual(h.apply().effects, []);
  for (const extra of [{ requestId: 'wrong' }, { generation: 1 }, { filename: PREFIX + '-other.json' }, { purpose: 'LEDGER' }]) {
    assert.deepEqual(h.ack(audit, extra).effects, []); assert.equal(h.state.phase, 'WRITE_AUDIT');
  }
  const ledger = h.ack(audit).effects[0]; assert.equal(ledger.purpose, 'LEDGER');
  assert.equal(ledger.filename, PREFIX + '-b.json'); assert.deepEqual(h.ack(audit).effects, []);
  const r = h.ack(ledger); assert.equal(r.activated, true); assert.equal(r.committed.slot, 'b');
  assert.deepEqual(r.committed.record, { schemaVersion: 2, sequence: 12, windowId: WINDOW.windowId,
    deadlineMs: WINDOW.deadlineMs, deliveredKwh: 5, lastSessionEnergyKwh: 4.54,
    lastSessionStartMs: null, disconnectedAtMs: NOW + 1, connected: false, updatedAtMs: NOW + 5 });
  assert.equal(h.ack(ledger).committed, null); assert.equal(h.ack(ledger).activated, false);
});

for (const purpose of ['AUDIT', 'LEDGER']) for (const result of [
  { errorCode: 'EIO' }, { payload: Buffer.from('wrong') }, { payload: 'not binary' },
]) test(`${purpose} failure retains issued ticket and cannot activate`, () => {
  const h = rig(); h.ready(); const audit = h.apply().effects[0];
  const ticket = purpose === 'AUDIT' ? audit : h.ack(audit).effects[0];
  assert.equal(h.ack(ticket, result).state.phase, 'FAILED');
  assert.deepEqual(h.preview().effects, []);
  const late = h.ack(ticket); assert.equal(late.activated, false); assert.deepEqual(late.effects, []);
  assert.equal(late.committed?.record.sequence ?? null, purpose === 'LEDGER' ? 12 : null);
});

for (const phase of ['AUDIT', 'LEDGER']) for (const [name, change] of [
  ['reconnect return', h => { h.sample('evStatus', 1); h.sample('evStatus', 0); }],
  ['meter excursion return', h => { h.sample('evSessionEnergy', 5); h.sample('evSessionEnergy', 4.54); }],
  ['timer excursion return', h => { h.sample('evSessionTime', 1000); h.sample('evSessionTime', 999); }],
  ['load excursion return', h => { h.sample('evL2Power', 1); h.sample('evL2Power', 0); }],
  ['fault epoch', h => { h.context.inputFaultSerial++; h.step({ type: 'TICK' }); }],
  ['expiry', h => { h.context.nowMs += 60001; h.step({ type: 'TICK' }); }],
  ['generation', h => { h.context.generation++; h.step({ type: 'TICK' }); }],
  ['fingerprint', h => { h.context.configFingerprint = 'changed'; h.step({ type: 'TICK' }); }],
  ['window', h => { h.context.window.windowId = 'changed'; h.step({ type: 'TICK' }); }],
]) test(`${phase} issued write survives ${name}; late commit never activates`, () => {
  const h = rig(); h.ready(); const audit = h.apply().effects[0];
  const ticket = phase === 'AUDIT' ? audit : h.ack(audit).effects[0];
  change(h); const reason = h.state.reason;
  h.facts.attemptId = 'f'.repeat(32); assert.deepEqual(h.preview().effects, []);
  const late = h.ack(ticket); assert.equal(late.state.phase, 'FAILED'); assert.equal(late.state.reason, reason);
  assert.equal(late.activated, false); assert.deepEqual(late.effects, []);
  assert.equal(late.committed?.record.sequence ?? null, phase === 'LEDGER' ? 12 : null);
});

test('identical renewed receipts cannot extend frozen proof freshness', () => {
  const h = rig(); h.ready(); const audit = h.apply().effects[0], ledger = h.ack(audit).effects[0];
  h.context.nowMs = NOW + 29000;
  for (const key of Object.keys(VALUES)) h.sample(key);
  assert.equal(h.state.phase, 'WRITE_LEDGER');
  h.context.nowMs = NOW + 30007;
  const r = h.ack(ledger); assert.equal(r.activated, false); assert.equal(r.committed.record.sequence, 12);
  assert.equal(r.state.reason, 'RECOVERY_PROOF_STALE');
});

test('router may replace its latest sample before delivering the exact same receipt event', () => {
  const h = rig(); h.preview(); h.context.nowMs++;
  const event = { type: 'SAMPLE', key: 'evStatus', value: 0, observedAtMs: h.context.nowMs, revision: 14 };
  h.context.samples.evStatus = { value: 0, observedAtMs: h.context.nowMs, revision: 14 };
  assert.equal(h.step(event).state.phase, 'COLLECTING');
});

for (const phase of ['AUDIT', 'LEDGER']) for (const key of Object.keys(VALUES)) {
  test(`${phase} invalid ${key} receipt remains failed even after latest data is healthy`, () => {
    const h = rig(); h.ready(); const audit = h.apply().effects[0];
    const ticket = phase === 'AUDIT' ? audit : h.ack(audit).effects[0];
    h.sample(key, null); h.sample(key, VALUES[key]);
    const r = h.ack(ticket); assert.equal(r.activated, false); assert.deepEqual(r.effects, []);
    assert.equal(r.committed?.record.sequence ?? null, phase === 'LEDGER' ? 12 : null);
  });
}

test('changed APPLY facts consume the proposal without writes', () => {
  const h = rig(); h.ready(); h.facts.deliveredKwh = 6;
  assert.equal(h.apply().state.phase, 'FAILED'); assert.deepEqual(h.apply().effects, []);
});

test('post-cutover receipt queue is bounded and cannot disappear in observer seed', () => {
  const h = rig(); h.ready(); h.sample('evSessionEnergy'); h.sample('evSessionTime');
  const audit = h.apply().effects[0], ledger = h.ack(audit).effects[0]; h.ack(ledger);
  const seed = api.seedRecoveredObserver(h.state);
  assert.equal(seed.events.length, 2); assert.equal(seed.usedEnergy, 17); assert.equal(seed.usedTime, 18);
  assert.equal(seed.serial, 20); assert.equal(seed.samples.evSessionEnergy.revision, 17);
  assert.equal(seed.events[0].revision, 19); assert.equal(seed.events[1].revision, 20);
  assert.equal(seed.initialized, true); assert.equal(seed.restartUncertain, false);
  assert.equal(seed.continuity, true); assert.equal(seed.lastTimer, 999);
  const overflow = rig(); overflow.ready();
  for (let n = 0; n <= 128; n++) overflow.sample('evStatus');
  assert.equal(overflow.state.phase, 'FAILED'); assert.equal(api.seedRecoveredObserver(overflow.state), null);
});

test('successful live seed counts a later proved new session once, but a new process stays gated', () => {
  const h = rig(); const { result } = h.activate(); let observer = api.seedRecoveredObserver(h.state);
  let record = result.committed.record;
  const evaluate = () => {
    const r = evaluateSessionObserver(observer, record, WINDOW, h.context.nowMs); observer = r.state;
    if (r.observation) { const next = advanceSessionRecord(record, r.observation); assert.equal(next.ok, true, next.code); record = next.record; }
    return r;
  };
  const send = (key, value, time) => { h.context.nowMs = time; observer = recordSessionSample(observer, { key, value, observedAtMs: time }); };
  assert.equal(evaluate().accountingNeutral, true);
  send('evStatus', 1, NOW + 30000); send('evSessionEnergy', 0.125, NOW + 30000); send('evSessionTime', 10, NOW + 30000);
  assert.equal(evaluate().pending, true);
  send('evSessionEnergy', 0.125, NOW + 31000); send('evSessionTime', 11, NOW + 31000); evaluate();
  assert.equal(record.deliveredKwh, 5.125); evaluate(); assert.equal(record.deliveredKwh, 5.125);
  assert.equal(evaluateSessionObserver(createSessionObserver(), result.committed.record, WINDOW, NOW + 31000).reason, 'SESSION_RESTART_UNCERTAIN');
});

test('recovered seed still rejects unknown higher disconnected tail before reset/reconnect', () => {
  const h = rig(); const { result } = h.activate(); let s = api.seedRecoveredObserver(h.state);
  for (const [key, value, at] of [['evSessionEnergy', 4.6, 10000], ['evSessionEnergy', 0.125, 30000],
    ['evStatus', 1, 30000], ['evSessionTime', 10, 30000], ['evSessionEnergy', 0.125, 31000], ['evSessionTime', 11, 31000]]) {
    s = recordSessionSample(s, { key, value, observedAtMs: NOW + at });
  }
  const r = evaluateSessionObserver(s, result.committed.record, WINDOW, NOW + 31000);
  assert.equal(r.pending, true); assert.equal(r.observation, undefined);
});
