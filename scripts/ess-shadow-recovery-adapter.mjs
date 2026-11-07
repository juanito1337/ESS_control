// Local operator facts are initialized independently of the main config node.
// Modified-node-only deploys therefore invalidate frozen permission too.
export const recoveryConfigInitialize = `
flow.set('essShadowRecoveryConfigVersion', (flow.get('essShadowRecoveryConfigVersion') || 0) + 1);
flow.set('essShadowRecoveryFacts', null);
`;
export const recoveryConfigAdapter = `
// Edit the facts here locally, then deploy BEFORE PREVIEW. Never use the meter
// as a substitute for a complete, independently established period total.
const local = {
  enabled: false, windowId: null, sourceSequence: null, deliveredKwh: null,
  operatorReference: null, evidenceReference: null, backupReference: null, attemptId: null,
  confirmCompleteHistory: false, confirmBackupSaved: false,
};
if (!['PREVIEW', 'APPLY'].includes(msg.topic)) return null;
flow.set('essShadowRecoveryFacts', local);
// Message payloads cannot supply operator facts.
return { event: { type: msg.topic, ...local } };
`;

// Shared source template; each execution consumes the same DATA owner. No
// Function closure is kept in context or called after its sandbox is replaced.
export const recoveryHelpers = `
function shadowRecoveryBusy() {
  const phase = flow.get('essShadowRecoveryStatus')?.phase;
  return !!phase && !['IDLE', 'ACTIVE', 'FAILED'].includes(phase);
}
function shadowRecovery(event) {
  const rt = flow.get('essShadow');
  const generation = rt?.generation ?? flow.get('essShadowGeneration') ?? 0;
  let owner = flow.get('essShadowRecoveryOwner');
  if (!owner && event.type !== 'PREVIEW') return { reads: [], writes: [] };
  // ACTIVE has no issued IO by the public reducer protocol. Its live permission
  // never carries into a new runtime, which may require another manual attempt.
  if (!owner || owner.state.phase === 'ACTIVE' && owner.generation !== generation && !flow.get('essShadowWriteFence'))
    owner = { state: sessionRecovery.createRecoveryState(), generation };
  const c = rt?.config?.config;
  const lease = flow.get('essShadowWriteFence');
  const facts = flow.get('essShadowRecoveryFacts');
  // Exact compact values, not a lossy hash; reducer separately validates config.
  const fingerprint = JSON.stringify([c && Object.entries(c),
    flow.get('essShadowRecoveryConfigVersion') || 0, facts && Object.values(facts)]);
  const nowMs = Date.now();
  const context = { nowMs, generation,
    window: timeGrid.nextMobilityWindow(nowMs), prefix: rt?.prefix, config: c,
    configFingerprint: fingerprint, ledger: rt?.ledger, sessionReason: rt?.sessionReason,
    observerFault: rt?.observer?.fault ?? null,
    ordinaryIoPending: !!rt?.io || !!lease && lease.kind !== 'recovery',
    ordinaryProposalPending: !!rt?.observer?.proposal,
    inputFaultSerial: rt?.inputFaultSerial ?? 0, samples: rt?.samples };
  const result = sessionRecovery.transitionRecovery(owner.state, event, context);
  owner.state = result.state;
  if (event.type === 'PREVIEW' && result.state.phase === 'COLLECTING') owner.generation = generation;
  // Process live guards BEFORE releasing the old lease.
  const settled = event.type === 'FILE_RESULT' ? shadowSettleWrite('recovery', event) : null;
  const stale = settled?.exact && shadowInvalidateOldWrite(rt, event.generation);
  if (result.committed) {
    flow.set('essShadowLastCommitted', { ...result.committed, generation: event.generation });
    if (rt && !stale && rt.generation === event.generation) {
      rt.ledger = { ...rt.ledger, ...result.committed };
      if (!result.activated) { rt.sessionPending = true; rt.sessionReason = 'SESSION_RESTART_UNCERTAIN'; }
    }
  }
  if (result.activated && rt && !stale && rt.generation === event.generation) {
    rt.observer = sessionRecovery.seedRecoveredObserver(result.state);
    // Evaluate queued receipts before removing the restart gate. Never re-record
    // those receipts from latest telemetry snapshots.
    const evaluated = sessionObserver.refreshUnissuedSessionOffer(rt.observer, rt.ledger.record, context.window, nowMs);
    rt.observer = evaluated.state; rt.sessionPending = evaluated.pending; rt.sessionReason = evaluated.reason;
    if (evaluated.fault) rt.ledger.ready = false;
  }
  const reads = [], writes = [];
  for (const effect of result.effects) {
    const message = { purpose: effect.purpose, requestId: effect.requestId,
      generation: effect.generation, filename: effect.filename };
    if (effect.type === 'READ_FILE') reads.push(message);
    else if (effect.type === 'WRITE_FILE') {
      message.payload = Buffer.from(effect.bytes);
      if (shadowAcquireWrite('recovery', message)) writes.push(message);
      else {
        // No unleased message may escape. Keep the reducer's issued ticket;
        // explicitly fail its permission without discarding outstanding IO.
        owner.state = sessionRecovery.transitionRecovery(owner.state, { type: 'TICK' },
          { ...context, ordinaryIoPending: true }).state;
      }
    }
  }
  flow.set('essShadowRecoveryOwner', owner);
  flow.set('essShadowRecoveryStatus', { phase: owner.state.phase, reason: owner.state.reason });
  if (rt) flow.set('essShadow', rt);
  return { reads, writes };
}
`;

export const recoveryResultAdapter = `
const result = shadowRecovery({ type: 'FILE_RESULT', purpose: msg.purpose,
  requestId: msg.requestId, generation: msg.generation, filename: msg.filename,
  payload: msg.payload, errorCode: msg.error ?
    (msg.error.code === 'ENOENT' ? 'ENOENT' : 'EIO') : undefined });
return [{ event: { type: 'TICK' } }, result.reads, result.writes];
`;

export const recoveryCatchAdapter = `
if (!msg.error) return null;
// Preserve only file identity. Source metadata, error strings and payload do
// not select authority, and cannot become a successful readback.
return { purpose: msg.purpose, requestId: msg.requestId, generation: msg.generation,
  filename: msg.filename, error: { code: 'EIO' } };
`;
