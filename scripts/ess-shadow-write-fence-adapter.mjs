// One data-only lease, outside the replaceable runtime. Only exact raw readback
// releases it. Unknown outcomes deliberately prevent subsequent writers.
export const writeFenceHelpers = `
function shadowFenceMatches(lease, message, kind) {
  return !!lease && lease.kind === kind && lease.requestId === message.requestId &&
    lease.generation === message.generation && lease.filename === message.filename &&
    (kind !== 'recovery' || lease.purpose === message.purpose);
}
function shadowAcquireWrite(kind, message, ordinary = null) {
  if (flow.get('essShadowWriteFence')) return false;
  flow.set('essShadowWriteFence', { kind, requestId: message.requestId,
    generation: message.generation, filename: message.filename, purpose: message.purpose ?? null,
    bytes: Buffer.from(message.payload).toString('base64'), ordinary, failed: false });
  return true;
}
function shadowSettleWrite(kind, message) {
  const lease = flow.get('essShadowWriteFence');
  if (!shadowFenceMatches(lease, message, kind)) return null;
  const wasFailed = lease.failed;
  const exact = !message.error && !message.errorCode && Buffer.isBuffer(message.payload) &&
    message.payload.equals(Buffer.from(lease.bytes, 'base64'));
  if (exact) flow.set('essShadowWriteFence', null);
  else { lease.failed = true; flow.set('essShadowWriteFence', lease); }
  return { lease, exact, wasFailed };
}
function shadowInvalidateOldWrite(rt, generation) {
  if (!rt || rt.generation === generation) return false;
  rt.ledger.ready = false;
  rt.started = false; rt.booted = false; rt.bootReads = {};
  flow.set('essShadow', rt);
  return true;
}
`;
