// Core scopes select authority. Generated reducers never dispatch on envelope
// source IDs, editable node names/types, or message-provided role/key fields.
import { writeFenceHelpers } from './ess-shadow-write-fence-adapter.mjs';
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

const telemetry = key => `
if (!rt || !(msg.error || msg.status?.fill === 'red')) return null;
rt.inputFaultSerial = (rt.inputFaultSerial || 0) + 1;
delete rt.samples[${JSON.stringify(key)}];
${key === 'evStatus' ? 'rt.teslaPlug = null;' : ''}
flow.set('essShadow', rt);
return { event: { type: 'TELEMETRY_INVALID' } };
`;

/** Build-time role/key only; the emitted Function has no role dispatch path. */
export function buildScopedStatusAdapter(role, key = null) {
  if (role === 'telemetry' && (typeof key !== 'string' || !key)) throw new TypeError('Telemetry key required');
  const body = role === 'telemetry' ? telemetry(key) : { broker, http, ledger }[role];
  if (typeof body !== 'string') throw new TypeError('Unknown scoped role');
  return (role === 'ledger' ? writeFenceHelpers : '') + "const rt = flow.get('essShadow');\n" + body;
}
