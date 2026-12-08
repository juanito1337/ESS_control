// Core scopes select authority. Generated reducers never dispatch on envelope
// source IDs, editable node names/types, or message-provided role/key fields.
import { AUTO_SNAPSHOT_FAULT_KEY, AUTO_SNAPSHOT_KEY, AUTO_UNPLUG_KEY } from '../src/tesla-auto/sources.mjs';
import { writeFenceHelpers } from './ess-shadow-write-fence-adapter.mjs';
export const shadowAutoSnapshotAccess = `
function setShadowAutoUnplug(at) {
  if (typeof global === 'undefined' || typeof global.set !== 'function') return;
  const key = ${JSON.stringify(AUTO_SNAPSHOT_KEY)};
  global.set(${JSON.stringify(AUTO_UNPLUG_KEY)}, at);
  const previous = global.get(key);
  if (previous) global.set(key, { ...previous, plug: { connected:false, pluggedAtMs:null } });
}
function setShadowAutoSnapshot(snapshot) {
  if (typeof global === 'undefined' || typeof global.set !== 'function') return;
  const key = ${JSON.stringify(AUTO_SNAPSHOT_KEY)};
  const faultKey = ${JSON.stringify(AUTO_SNAPSHOT_FAULT_KEY)};
  if (snapshot === null && global.get(key)) {
    global.set(faultKey, (global.get(faultKey) ?? 0) + 1);
  }
  global.set(key, snapshot);
}
`;
const broker = `
// Status may arrive before BOOT/config creates runtime. Preserve both the
// connection state and pending announcement across that initialization.
const connected = !msg.error && msg.status?.fill === 'green';
const changed = connected && flow.get('essShadowBrokerConnected') !== true;
flow.set('essShadowBrokerConnected', connected);
if (changed || !connected) flow.set('essShadowBrokerAnnouncementPending', connected);
if (!rt) return null;
rt.brokerConnected = connected;
flow.set('essShadow', rt);
return changed ? { event: { type: 'BROKER_CONNECTED' } } : null;
`;

const http = `
if (!rt) return null;
const pending = rt.httpPending;
if (!msg.error || !pending || pending.generation !== rt.generation ||
    msg.generation !== rt.generation || msg.requestId !== pending.id) return null;
rt.httpPending = null;
rt.tariff = { ok: false, currentOk: false, code: 'PRICE_TRANSPORT_ERROR',
  intervalMinutes: null, intervals: [], currentPrice: null,
  fetchedAtMs: pending.startedAtMs, ageMs: Date.now() - pending.startedAtMs, coverageEndMs: null };
setShadowAutoSnapshot(null);
flow.set('essShadow', rt);
return { event: { type: 'PRICE_INVALID' } };
`;

const ledger = `
if (!msg.error || !shadowFenceMatches(flow.get('essShadowWriteFence'), msg, 'ordinary')) return null;
shadowSettleWrite('ordinary', { ...msg, payload: null });
if (!rt || shadowInvalidateOldWrite(rt, msg.generation)) return null;
rt.io = null; rt.ledger.ready = false;
flow.set('essShadow', rt);
return { event: { type: 'TICK' } };
`;

const previewInputFault = `
rt.teslaPlug = null;
rt.teslaPreviewEpochAtMs = Date.now();
// Fence the active request now: a queued planner tick can run after a
// replacement connected sample and must not hide this observed break.
if (['PENDING', 'READY'].includes(rt.teslaPreviewReplan?.phase)) {
  rt.teslaPreviewReplan = { ...rt.teslaPreviewReplan, phase: 'FAILED',
    reason: 'VEHICLE_UNAVAILABLE', failedAtMs: Date.now() };
  rt.lastStatusPublishedAtMs = null;
}
`;

const telemetry = key => `
const text = typeof msg.status?.text === 'string' ? msg.status.text : '';
const failed = msg.error || msg.status?.fill === 'red' ||
  /\\b(?:disconnected|not connected|error|failed|nicht verbunden|verbindung getrennt|fehler)\\b/i.test(text);
if (!failed) return null;
setShadowAutoSnapshot(null);
if (!rt) return null;
(rt.teslaAutoFaults ??= {})[${JSON.stringify(key)}] = true;
rt.inputFaultSerial = (rt.inputFaultSerial || 0) + 1;
delete rt.samples[${JSON.stringify(key)}];
${key === 'evStatus' ? previewInputFault : ''}
flow.set('essShadow', rt);
return { event: { type: 'TELEMETRY_INVALID' } };
`;

/** Build-time role/key only; the emitted Function has no role dispatch path. */
export function buildScopedStatusAdapter(role, key = null) {
  if (role === 'telemetry' && (typeof key !== 'string' || !key)) throw new TypeError('Telemetry key required');
  const body = role === 'telemetry' ? telemetry(key) : { broker, http, ledger }[role];
  if (typeof body !== 'string') throw new TypeError('Unknown scoped role');
  return (role === 'ledger' ? writeFenceHelpers : '') +
    (['http', 'telemetry'].includes(role) ? shadowAutoSnapshotAccess : '') + "const rt = flow.get('essShadow');\n" + body;
}
