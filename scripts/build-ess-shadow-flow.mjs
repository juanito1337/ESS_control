import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runtimePublishPolicy } from '../src/ess-shadow/mqtt-payload.mjs';
import { dynamicEssInputPaths } from '../src/ess-shadow/dynamic-ess.mjs';
import { TESLA_SOC_TOPIC } from '../src/ess-shadow/tesla-fallback.mjs';
import { TESLA_PREVIEW_REQUEST_TOPIC, TESLA_PREVIEW_RESPONSE_TOPIC } from '../src/ess-shadow/tesla-preview-replan.mjs';
import { EMPTY_PRICE_SETTINGS, EV_FALLBACK_DEFAULTS, PRICE_SETTINGS_COMMAND_TOPICS } from '../src/ess-shadow/price-settings.mjs';
import { buildScopedStatusAdapter, shadowAutoSnapshotAccess } from './ess-shadow-status-adapters.mjs';
import { writeFenceHelpers } from './ess-shadow-write-fence-adapter.mjs';
import { recoveryConfigInitialize, recoveryConfigAdapter, recoveryHelpers,
  recoveryResultAdapter, recoveryCatchAdapter } from './ess-shadow-recovery-adapter.mjs';

const root = new URL('../', import.meta.url);
const tab = 'ess-shadow-tab';
const inputs = [
  ['soc', 'system', '/Dc/Battery/Soc'],
  ['minSoc', 'ess', '/Settings/CGwacs/BatteryLife/MinimumSocLimit'],
  ['evStatus', 'evcharger', '/Status'], ['evMode', 'evcharger', '/Mode'],
  ['evSetCurrent', 'evcharger', '/SetCurrent'], ['evMaxCurrent', 'evcharger', '/MaxCurrent'],
  ['evCurrent', 'evcharger', '/Current'], ['evPower', 'evcharger', '/Ac/Power'],
  ['evL1Power', 'evcharger', '/Ac/L1/Power'], ['evL2Power', 'evcharger', '/Ac/L2/Power'],
  ['evL3Power', 'evcharger', '/Ac/L3/Power'], ['evSessionEnergy', 'evcharger', '/Session/Energy'],
  ['evSessionTime', 'evcharger', '/Session/Time'],
];

// Declaration-only ESM removal, with each unchanged module body in its own scope.
// Explicit dependency bindings preserve the real public interfaces without collisions.
const dependencies = {
  config: '',
  telemetry: 'const { validateShadowConfig } = config;',
  'time-grid': 'const { PRODUCT_RULES } = config;',
  tariff: '', 'session-ledger': '', 'price-settings': '',
  'session-observer': 'const { advanceSessionRecord, createSessionRecord } = sessionLedger;',
  'house-battery-plan': '',
  'house-battery-forecast': '',
  'dynamic-ess': '',
  'vrm-grid-forecast': '',
  'tesla-fallback': 'const { PRODUCT_RULES, validateShadowConfig } = config;',
  'tesla-price-opportunities': '',
  'tesla-preview-replan': '',
  'wallbox-test-result': '',
  'mqtt-payload': 'const { buildHouseBatteryPreview } = houseBatteryPlan; const { buildHouseBatteryForecast } = houseBatteryForecast; const { buildTeslaFallbackPreview } = teslaFallback;\nconst { buildTeslaPriceOpportunities } = teslaPriceOpportunities;\nconst { sanitizeWallboxTestResult } = wallboxTestResult;\nconst { buildDynamicEssPreview, buildMeasuredPower, readHouseChargeModel } = dynamicEss;',
  'session-recovery': 'const { validateShadowConfig } = config;\nconst { normalizeTelemetry } = telemetry;\n' +
    'const { nextMobilityWindow } = timeGrid;\nconst { encodeSessionRecord, decodeSessionSlot, selectLatestSessionSlot, nextSessionSlot } = sessionLedger;\n' +
    'const { createSessionObserver } = sessionObserver;',
  planner: 'const { PRODUCT_RULES, validateShadowConfig } = config;\n' +
    'const { nextMobilityWindow } = timeGrid;\nconst { encodeSessionRecord } = sessionLedger;',
};
const binding = name => name.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
function embedAutoSnapshot() {
  const source = readFileSync(new URL('src/tesla-auto/sources.mjs', root), 'utf8');
  return 'const { makeAutoSnapshot } = (() => {\n' + source.replace(/^export /gm, '') +
    '\nreturn { makeAutoSnapshot };\n})();\n';
}

function embed(...names) {
  return names.map(name => {
    const source = readFileSync(new URL(`src/ess-shadow/${name}.mjs`, root), 'utf8');
    const exports = [...source.matchAll(/^export (?:const|let|function|class) (\w+)/gm)].map(match => match[1]);
    const body = source.replace(/^import\s+[\s\S]*?\sfrom\s+['"][^'"]+['"];\r?\n/gm, '')
      .replace(/^export (?=(?:const|let|function|class)\b)/gm, '');
    return `const ${binding(name)} = (() => {\n${dependencies[name]}\n${body}\nreturn { ${exports.join(', ')} };\n})();\n`;
  }).join('\n');
}

const localConfig = `// Edit these non-secret site values locally in Node-RED.
const local = {
  EV_PHASES: null,
  EV_PHASE_INDEXES: null,
  GRID_CONNECTION_LIMIT_KW: null,
  GRID_RESERVE_KW: null,
  GRID_PHASE_LIMIT_A: null,
  GRID_PHASE_RESERVE_A: null,
  EV_MAX_PRICE_EUR_PER_KWH: 0.30,
  HOUSE_BATTERY_TARGET_MIN_SOC: 80,
  HOUSE_BATTERY_MAX_PRICE_EUR_PER_KWH: null,
  HOUSE_FORECAST_CAPACITY_KWH: null,
  HOUSE_FORECAST_MAX_AC_CHARGE_KW: null,
  HOUSE_FORECAST_ONE_WAY_EFFICIENCY: null,
};
`;

const configAdapter = `
let rt = flow.get('essShadow');
if (!rt) {
  rt = { generation: flow.get('essShadowGeneration') || 0, serial: 0,
    started: false, booted: false, announced: false, bootReads: {}, samples: {},
    sampleSerial: 0, inputFaultSerial: 0, observer: null, sessionPending: true, sessionReason: null,
    ledger: { ready: false, record: null, slot: null }, io: null, httpPending: null,
    tariff: null, view: null, lastPlanId: null,
    teslaPreviewEpochAtMs: flow.get('essShadowPreviewEpochAtMs') ?? Date.now(),
    brokerConnected: flow.get('essShadowBrokerConnected') ?? null,
    lastStatusPublishedAtMs: null, lastStatusInvalid: null, lastOrdinaryWriteAtMs: null,
    lastPlanPublishedAtMs: null, lastPlanValidUntilMs: null, prefix: null };
}
flow.set('essShadowPriceDefaults', {
  evMaxPriceEurPerKwh: local.EV_MAX_PRICE_EUR_PER_KWH,
  houseBatteryMaxPriceEurPerKwh: local.HOUSE_BATTERY_MAX_PRICE_EUR_PER_KWH,
  ...${JSON.stringify(EV_FALLBACK_DEFAULTS)},
});
const priceSettings = flow.get('essShadowPriceSettings');
rt.config = config.validateShadowConfig({
  evPhases: local.EV_PHASES, evPhaseIndexes: local.EV_PHASE_INDEXES,
  gridConnectionLimitKw: local.GRID_CONNECTION_LIMIT_KW, gridReserveKw: local.GRID_RESERVE_KW,
  gridPhaseLimitA: local.GRID_PHASE_LIMIT_A, gridPhaseReserveA: local.GRID_PHASE_RESERVE_A,
  evMaxPriceEurPerKwh: priceSettings?.ready === true ? priceSettings.evMaxPriceEurPerKwh : null,
});
rt.houseBatteryConfig = {
  targetMinSoc: local.HOUSE_BATTERY_TARGET_MIN_SOC,
  maxPriceEurPerKwh: priceSettings?.ready === true ? priceSettings.houseBatteryMaxPriceEurPerKwh : null,
  ...([local.HOUSE_FORECAST_CAPACITY_KWH, local.HOUSE_FORECAST_MAX_AC_CHARGE_KW,
    local.HOUSE_FORECAST_ONE_WAY_EFFICIENCY].some(value => value != null) ? { previewModel: {
    capacityKwh: local.HOUSE_FORECAST_CAPACITY_KWH,
    maxChargeKw: local.HOUSE_FORECAST_MAX_AC_CHARGE_KW,
    oneWayEfficiency: local.HOUSE_FORECAST_ONE_WAY_EFFICIENCY,
  } } : {}),
};
rt.evFallbackConfig = priceSettings?.ready === true ? {
  evFallbackEnabled: priceSettings.evFallbackEnabled,
  evFallbackHours: priceSettings.evFallbackHours,
  evFallbackTargetSoc: priceSettings.evFallbackTargetSoc,
  evFallbackUsableCapacityKwh: priceSettings.evFallbackUsableCapacityKwh,
} : null;
if (!rt.evFallbackConfig || rt.config.errors.includes('EV_PRICE_LIMIT_INVALID')) {
  setShadowAutoSnapshot(null);
}
flow.set('essShadow', rt);
if (['BOOT', 'TICK', 'PLAN_TICK', 'POLL'].includes(msg.topic)) return { event: { type: msg.topic } };
if (msg.topic !== 'SAMPLE' || !${JSON.stringify(inputs.map(([key]) => key))}.includes(msg.key)) return null;
return { event: { type: 'SAMPLE', key: msg.key,
  value: typeof msg.value === 'number' && Number.isFinite(msg.value) ? msg.value : null,
  observedAtMs: Number.isSafeInteger(msg.observedAtMs) ? msg.observedAtMs : Date.now() } };
`;

const routerAdapter = `
const rt = flow.get('essShadow');
const event = msg.event;
if (!rt || !event) return null;
let recovery = { reads: [], writes: [] };
if (['PREVIEW', 'APPLY'].includes(event.type)) {
  recovery = shadowRecovery(event);
  return [{ event: { type: 'TICK' } }, null, null, recovery.reads, recovery.writes];
}
if (event.type === 'SAMPLE') {
  if (!${JSON.stringify(inputs.map(([key]) => key))}.includes(event.key)) return null;
  const previousStatus = event.key === 'evStatus' ? rt.samples.evStatus : null;
  rt.samples[event.key] = { value: typeof event.value === 'number' && Number.isFinite(event.value) ? event.value : null,
    observedAtMs: Number.isSafeInteger(event.observedAtMs) ? event.observedAtMs : Date.now(),
    revision: ++rt.sampleSerial };
  rt.teslaAutoFaults ??= {};
  if (rt.samples[event.key].value === null) {
    rt.teslaAutoFaults[event.key] = true;
    setShadowAutoSnapshot(null);
  } else {
    delete rt.teslaAutoFaults[event.key];
  }
  if (event.key === 'evStatus') {
    rt.teslaPlug = teslaFallback.observeTeslaPlug(rt.teslaPlug, rt.samples.evStatus, rt.config.config.maxTelemetryAgeSeconds);
    const sample = rt.samples.evStatus;
    if (sample.value === 0 && rt.teslaPlug?.connected === false) {
      if (previousStatus?.value !== 0) setShadowAutoUnplug(sample.observedAtMs);
    } else if (rt.teslaPlug?.connected !== true) setShadowAutoSnapshot(null);
    if (!previousStatus || sample.observedAtMs < previousStatus.observedAtMs ||
        sample.observedAtMs - previousStatus.observedAtMs >= rt.config.config.maxTelemetryAgeSeconds * 1000 ||
        rt.teslaPlug?.connected !== true || rt.teslaPlug?.pluggedAtMs === sample.observedAtMs) {
      rt.teslaPreviewEpochAtMs = Math.max(rt.teslaPreviewEpochAtMs ?? 0, Date.now());
    }
    const previous = rt.teslaPreviewReplan;
    rt.teslaPreviewReplan = teslaPreviewReplan.observeTeslaPreviewReplan(previous, Date.now(),
      rt.samples.evStatus, rt.config.config.maxTelemetryAgeSeconds);
    rt.teslaPreviewReplan = teslaPreviewReplan.supersedeTeslaPreviewReplan(rt.teslaPreviewReplan, rt.teslaPlug, Date.now());
    if (previous?.phase !== rt.teslaPreviewReplan?.phase) rt.lastStatusPublishedAtMs = null;
  }
  recovery = shadowRecovery({ type: 'SAMPLE', key: event.key, ...rt.samples[event.key] });
  // Recovery owns its post-cutover queue. Normal recording resumes from the
  // reducer's seed after activation; old restart handling cannot erase proof.
  if (!shadowRecoveryBusy()) rt.observer = sessionObserver.recordSessionSample(rt.observer, event);
  flow.set('essShadow', rt);
} else if (!['BOOT', 'TICK', 'PLAN_TICK', 'POLL'].includes(event.type)) return null;
else recovery = shadowRecovery({ type: 'TICK' });
// Any first input also recovers after a config-only deploy without a restarted Inject.
if (!rt.started) return [null, {}, event.type === 'POLL' ? {} : null];
if (event.type === 'POLL') return [null, null, {}];
if (!rt.booted || event.type === 'BOOT') return null;
return [{ event: { type: event.type === 'PLAN_TICK' ? 'PLAN_TICK' : 'TICK' } }, null, null, recovery.reads, recovery.writes];
`;

const teslaSocAdapter = `
const rt = flow.get('essShadow');
if (!rt) return null;
const sample = teslaFallback.readTeslaSoc(msg, Date.now());
if (!sample || (rt.teslaSoc && rt.teslaSoc.observedAtMs >= sample.observedAtMs)) return null;
rt.teslaSoc = sample;
flow.set('essShadow', rt);
return { event: { type: 'TICK' } };
`;

const teslaPreviewReplanAdapter = `
const rt = flow.get('essShadow');
if (!rt) return null;
const previous = rt.teslaPreviewReplan;
const next = teslaPreviewReplan.advanceTeslaPreviewReplan(previous, msg, Date.now(),
  rt.samples.evStatus, rt.config.config.maxTelemetryAgeSeconds, rt.teslaPreviewEpochAtMs);
rt.teslaPreviewReplan = next;
const changed = previous?.phase !== next?.phase || previous?.requestId !== next?.requestId ||
  previous?.reason !== next?.reason;
if (changed) { rt.lastStatusPublishedAtMs = null; rt.lastPlanPublishedAtMs = null; }
flow.set('essShadow', rt);
return changed ? { event: { type: 'TICK' } } : null;
`;

const ledgerStart = `
const rt = flow.get('essShadow');
if (!rt || rt.started) return null;
rt.started = true;
rt.prefix = rt.config.config.sessionFilePrefix;
rt.bootId = rt.generation + ':' + (++rt.serial);
rt.bootReads = {};
flow.set('essShadow', rt);
return [['a', 'b'].map(slot => ({ filename: rt.prefix + '-' + slot + '.json',
  slot, requestId: rt.bootId, generation: rt.generation }))];
`;

const ledgerCollect = `
const rt = flow.get('essShadow');
if (!rt || rt.booted || !rt.started || msg.requestId !== rt.bootId || msg.generation !== rt.generation ||
    !['a', 'b'].includes(msg.slot) || msg.filename !== rt.prefix + '-' + msg.slot + '.json' ||
    rt.bootReads[msg.slot]) return null;
const missing = msg.error?.code === 'ENOENT';
const raw = missing ? null : !msg.error && Buffer.isBuffer(msg.payload) ? msg.payload.toString('utf8') : '';
rt.bootReads[msg.slot] = sessionLedger.decodeSessionSlot(raw, msg.slot);
if (msg.error && !missing) rt.bootReadFailed = true;
if (!rt.bootReads.a || !rt.bootReads.b) { flow.set('essShadow', rt); return null; }
const selected = sessionLedger.selectLatestSessionSlot(rt.bootReads.a, rt.bootReads.b);
rt.ledger = { ready: !flow.get('essShadowWriteFence') && !rt.bootReadFailed && selected.kind !== 'invalid',
  record: selected.kind === 'valid' ? selected.record : null,
  slot: selected.kind === 'valid' ? selected.slot : null };
rt.booted = true;
flow.set('essShadow', rt);
return { event: { type: 'BOOT' } };
`;

const requestAdapter = `
const rt = flow.get('essShadow');
if (!rt) return null;
rt.httpPending = { id: rt.generation + ':' + (++rt.serial), generation: rt.generation, startedAtMs: Date.now() };
flow.set('essShadow', rt);
return { payload: tariff.buildTibberGraphqlBody(), requestId: rt.httpPending.id,
  generation: rt.generation, requestTimeout: 10000, followRedirects: false };
`;

const responseAdapter = `
const rt = flow.get('essShadow');
const pending = rt?.httpPending;
if (!pending || pending.generation !== rt.generation || msg.generation !== rt.generation ||
    msg.requestId !== pending.id) return null;
rt.httpPending = null;
let payload;
let failure = msg.error ? 'PRICE_TRANSPORT_ERROR' :
  [401, 403].includes(msg.statusCode) ? 'PRICE_HTTP_UNAUTHORIZED' :
  msg.statusCode !== 200 ? 'PRICE_HTTP_ERROR' : null;
if (!failure) {
  try { payload = typeof msg.payload === 'string' ? JSON.parse(msg.payload) : msg.payload; }
  catch { failure = 'PRICE_JSON_INVALID'; }
}
const nowMs = Date.now();
const window = timeGrid.nextMobilityWindow(nowMs);
const result = tariff.normalizeTariff(payload, { nowMs, deadlineMs: window.deadlineMs,
  fetchedAtMs: pending.startedAtMs, maxPriceAgeSeconds: rt.config.config.maxPriceAgeSeconds });
rt.tariff = failure ? { ...result, code: failure } : result;
if (failure || !result.currentOk) setShadowAutoSnapshot(null);
flow.set('essShadow', rt);
return { event: { type: result.ok ? 'PRICE_UPDATED' : 'PRICE_INVALID' } };
`;

const vrmRequestAdapter = `
const rt = flow.get('essShadow');
if (!rt) return null;
const nowMs = Date.now();
const request = vrmGridForecast.buildVrmGridRequest({
  siteId: env.get('ESS_VRM_SITE_ID'), token: env.get('ESS_VRM_ACCESS_TOKEN'), nowMs,
});
if (!request) {
  rt.vrmPending = null;
  rt.vrmGridForecast = null;
  flow.set('essShadow', rt);
  return null;
}
rt.vrmPending = {
  id: rt.generation + ':' + (++rt.serial), startedAtMs: nowMs, requestEndMs: request.requestEndMs,
};
flow.set('essShadow', rt);
return { ...request, generation: rt.generation, requestId: rt.vrmPending.id };
`;

const vrmResponseAdapter = `
const rt = flow.get('essShadow');
const pending = rt?.vrmPending;
if (!pending || msg.generation !== rt.generation || msg.requestId !== pending.id) return null;
rt.vrmPending = null;
rt.vrmGridForecast = null;
const nowMs = Date.now();
if (!msg.error && msg.statusCode === 200 && nowMs >= pending.startedAtMs &&
    nowMs - pending.startedAtMs <= 15_000 && typeof msg.payload === 'string' && msg.payload.length <= 1_000_000) {
  let body = null;
  try { body = JSON.parse(msg.payload); } catch { /* keep invalid response absent */ }
  rt.vrmGridForecast = vrmGridForecast.normalizeVrmGridForecast(body, {
    nowMs, fetchedAtMs: pending.startedAtMs, requestEndMs: pending.requestEndMs,
  });
}
flow.set('essShadow', rt);
node.status({ text: rt.vrmGridForecast ? 'VRM grid forecast' : 'VRM forecast unavailable' });
return { event: { type: 'TICK' } };
`;

const plannerAdapter = `
shadowRecovery({ type: 'TICK' });
const rt = flow.get('essShadow');
if (!rt?.booted || !['BOOT', 'TICK', 'PLAN_TICK', 'LEDGER_SAVED', 'PRICE_UPDATED',
    'PRICE_INVALID', 'TELEMETRY_INVALID', 'BROKER_CONNECTED'].includes(msg.event?.type)) return null;
const nowMs = Date.now();
const window = timeGrid.nextMobilityWindow(nowMs);
const snapshot = telemetry.normalizeTelemetry(rt.samples, nowMs, rt.config.config);
const previousPreview = rt.teslaPreviewReplan;
rt.teslaPreviewReplan = teslaPreviewReplan.observeTeslaPreviewReplan(previousPreview, nowMs,
  rt.samples.evStatus, rt.config.config.maxTelemetryAgeSeconds);
if (previousPreview?.phase !== rt.teslaPreviewReplan?.phase) rt.lastStatusPublishedAtMs = null;
if (rt.teslaPreviewReplan?.phase === 'READY') {
  rt.teslaPreviewReplan.soc = teslaFallback.observeTeslaSocContinuity(rt.teslaPreviewReplan.soc, snapshot);
}
if (rt.teslaPlug?.connected === true) {
  rt.teslaSoc = teslaFallback.observeTeslaSocContinuity(rt.teslaSoc, snapshot);
}
setShadowAutoSnapshot(makeAutoSnapshot(rt, nowMs));
if (rt.prefix !== rt.config.config.sessionFilePrefix) { rt.ledger.ready = false; rt.io = null; }
let write = null;
if (rt.ledger.ready && snapshot.ok && !rt.io && !flow.get('essShadowWriteFence') && !shadowRecoveryBusy()) {
  const evaluated = sessionObserver.refreshUnissuedSessionOffer(rt.observer, rt.ledger.record, window, nowMs);
  rt.observer = evaluated.state;
  rt.sessionPending = evaluated.pending;
  rt.sessionReason = evaluated.reason;
  if (evaluated.fault) rt.ledger.ready = false;
  if (evaluated.observation && !evaluated.fault) {
    const observation = evaluated.observation;
    const candidate = rt.ledger.record ? sessionLedger.advanceSessionRecord(rt.ledger.record, observation)
      : sessionLedger.createSessionRecord(observation);
    if (!candidate.ok) {
      rt.sessionPending = true;
      rt.sessionReason = candidate.code;
      // Attribution uncertainty is retryable, but never rebases the durable sum.
      if (!['SESSION_BASELINE_AMBIGUOUS', 'SESSION_BOUNDARY_PENDING', 'SESSION_WINDOW_AMBIGUOUS'].includes(candidate.code)) rt.ledger.ready = false;
    }
    if (candidate.ok && (!rt.ledger.record || candidate.changed)) {
      rt.sessionPending = true;
      const due = rt.lastOrdinaryWriteAtMs === null || nowMs - rt.lastOrdinaryWriteAtMs >= 10000;
      if (evaluated.flushRequired || due) {
        const slot = sessionLedger.nextSessionSlot(rt.ledger.slot);
        rt.io = { id: rt.generation + ':' + (++rt.serial), generation: rt.generation,
          slot, record: candidate.record, bytes: sessionLedger.encodeSessionRecord(candidate.record),
          filename: rt.prefix + '-' + slot + '.json' };
        write = { filename: rt.io.filename, payload: rt.io.bytes,
          requestId: rt.io.id, generation: rt.generation };
        if (!shadowAcquireWrite('ordinary', write, rt.io)) { write = null; rt.io = null; }
        rt.lastOrdinaryWriteAtMs = nowMs;
      }
    }
  }
}
let prices = rt.tariff;
let displayPrices = prices;
if (prices) {
  const current = prices.intervals.find(slot => slot.startMs <= nowMs && nowMs < slot.endMs);
  prices = { ...prices, currentPrice: current?.totalEurPerKwh ?? null };
  const ageMs = prices.fetchedAtMs === null ? null : nowMs - prices.fetchedAtMs;
  let code = prices.code;
  if (prices.currentOk) {
    // A tick may expire eligibility, never promote an initially short response.
    code = ageMs < 0 ? 'PRICE_TIME_INVALID' :
      ageMs > rt.config.config.maxPriceAgeSeconds * 1000 ? 'PRICE_STALE' :
      !current ? 'PRICE_NOW_NOT_COVERED' :
      !prices.ok || prices.coverageEndMs < window.deadlineMs ? 'PRICE_HORIZON_INCOMPLETE' : 'OK';
  }
  const currentOk = prices.currentOk && ['OK', 'PRICE_HORIZON_INCOMPLETE'].includes(code);
  displayPrices = { ...prices, ageMs, code, currentOk,
    currentPrice: currentOk ? prices.currentPrice : null,
    ok: prices.ok && code === 'OK' };
}
const evMaxPriceEurPerKwh = rt.config.errors.includes('EV_PRICE_LIMIT_INVALID')
  ? null : rt.config.config.evMaxPriceEurPerKwh;
const plan = planner.buildShadowPlan({ nowMs,
  config: { ...rt.config.config, evMaxPriceEurPerKwh }, window,
  telemetry: snapshot, tariff: prices, session: rt.ledger.ready && !rt.io && !rt.sessionPending &&
    !flow.get('essShadowWriteFence') && !shadowRecoveryBusy() ? rt.ledger.record : null });
// Storage uncertainty dominates other invalid input: never display a usable candidate.
if (!rt.ledger.ready || rt.io || rt.sessionPending || flow.get('essShadowWriteFence') || shadowRecoveryBusy()) {
  plan.status = 'PLAN_INVALID'; plan.reason = rt.ledger.ready && !rt.io && rt.sessionPending
    ? rt.sessionReason || 'SESSION_BOUNDARY_PENDING' : 'SESSION_LEDGER_INVALID';
  plan.cycles = []; plan.validUntilMs = null;
  plan.planId = planner.computePlanId(plan);
}
rt.view = { nowMs, plan, telemetry: snapshot, tariff: displayPrices,
  tesla: { plug: rt.teslaPlug, settings: rt.evFallbackConfig, soc: rt.teslaSoc, replan: rt.teslaPreviewReplan,
    config: { ...rt.config.config, evMaxPriceEurPerKwh } },
  maxPriceAgeSeconds: rt.config.config.maxPriceAgeSeconds,
  evMaxPriceEurPerKwh,
  houseBattery: { config: rt.houseBatteryConfig, soc: rt.samples.soc, minSoc: rt.samples.minSoc,
    maxTelemetryAgeSeconds: rt.config.config.maxTelemetryAgeSeconds } };
const changed = rt.lastPlanId !== plan.planId;
// Renew one status-tick ahead of the deadline the consumer actually received.
// The newly computed validity is not evidence that the published plan renewed.
const renew = Number.isFinite(rt.lastPlanValidUntilMs) &&
  plan.validUntilMs > rt.lastPlanValidUntilMs &&
  nowMs + ${runtimePublishPolicy().statusEverySeconds * 1000} >= rt.lastPlanValidUntilMs;
const periodic = rt.lastPlanPublishedAtMs === null ||
  nowMs - rt.lastPlanPublishedAtMs >= ${runtimePublishPolicy().planEverySeconds * 1000};
const intents = [];
if (msg.event.type === 'BROKER_CONNECTED' ||
    (rt.brokerConnected === true && flow.get('essShadowBrokerAnnouncementPending'))) intents.push({ kind: 'CONNECTED' });
const publishPlan = changed || renew || periodic || ['PLAN_TICK', 'BROKER_CONNECTED'].includes(msg.event.type);
if (rt.ledger.ready && msg.event.type === 'BOOT') intents.push({ kind: 'BOOT' });
intents.push({ kind: 'STATUS' });
if (publishPlan) intents.push({ kind: 'PLAN' });
if (rt.ledger.ready && changed) intents.push({ kind: 'EVENT', code: plan.status === 'PLAN_INVALID' ? 'PLAN_INVALID' : 'PLAN_CHANGED' });
rt.lastPlanId = plan.planId;
flow.set('essShadow', rt);
node.status({ fill: plan.status === 'PLAN_INVALID' ? 'red' : 'blue', shape: 'dot', text: plan.status });
return [write, intents];
`;

const verifyAdapter = `
const rt = flow.get('essShadow');
const settled = shadowSettleWrite('ordinary', msg);
if (!settled) return null;
if (!rt || shadowInvalidateOldWrite(rt, msg.generation)) return null;
const io = settled.lease.ordinary;
if (io.filename !== rt.config.config.sessionFilePrefix + '-' + io.slot + '.json') {
  rt.io = null; rt.ledger.ready = false;
  flow.set('essShadow', rt);
  return null;
}
const exactBytes = settled.exact;
const decoded = exactBytes ? sessionLedger.decodeSessionSlot(msg.payload.toString('utf8'), io.slot) : null;
const exact = exactBytes && decoded.kind === 'valid' &&
  sessionLedger.encodeSessionRecord(decoded.record) === io.bytes;
rt.io = null;
if (exact) rt.ledger = { ready: !settled.lease.failed, record: decoded.record, slot: io.slot };
else rt.ledger.ready = false;
flow.set('essShadow', rt);
if (settled.wasFailed) return null;
return { event: { type: exact ? 'LEDGER_SAVED' : 'TICK' } };
`;

const publishAdapter = `
const rt = flow.get('essShadow');
if (!rt?.booted || !rt.view || rt.brokerConnected === false ||
    (!rt.ledger.ready && !['STATUS', 'PLAN', 'CONNECTED'].includes(msg.kind))) return null;
const runtime = [], retained = [], debug = [];
const discovery = mqttPayload.buildDiscoveryMessages();
const allowed = new Set(['ess_control/cerbo/status', 'ess_control/cerbo/plan', 'ess_control/cerbo/event',
  'ess_control/cerbo/availability', ...discovery.map(message => message.topic)]);
const send = (topic, payload, retain) => {
  if (!allowed.has(topic)) return;
  (retain ? retained : runtime).push({ topic, payload: typeof payload === 'string' ? payload : JSON.stringify(payload),
    qos: 1, retain });
};
const event = code => mqttPayload.buildEventPayload({ code, atMs: rt.view.nowMs, planId: rt.view.plan.planId });
try {
  if (msg.kind === 'STATUS') {
    const result = typeof global === 'undefined' ? undefined : global.get?.(wallboxTestResult.WALLBOX_TEST_RESULT_KEY);
    const payload = mqttPayload.buildStatusPayload({ ...rt.view, wallboxTestResult: result,
      dynamicEssSamples: flow.get('essShadowDynamicEss') ?? {}, vrmGridForecast: rt.vrmGridForecast,
      evPriceHistory: rt.evPriceHistory });
    const invalid = payload.availability === 'offline';
    const due = rt.lastStatusPublishedAtMs === null || rt.view.nowMs - rt.lastStatusPublishedAtMs >= 10000;
    if (!due && !(invalid && rt.lastStatusInvalid === false)) return null;
    send('ess_control/cerbo/status', payload, false);
    const evPriceHistory = teslaPriceOpportunities.rememberTeslaTariff({
      nowMs: rt.view.nowMs, tariff: rt.view.tariff, maxPriceAgeSeconds: rt.view.maxPriceAgeSeconds,
      previousHistory: rt.evPriceHistory,
    });
    if (evPriceHistory) rt.evPriceHistory = evPriceHistory;
    rt.lastStatusPublishedAtMs = rt.view.nowMs; rt.lastStatusInvalid = invalid;
  }
  else if (msg.kind === 'PLAN') {
    send('ess_control/cerbo/plan', mqttPayload.buildPlanPayload(rt.view.plan), false);
    rt.lastPlanPublishedAtMs = rt.view.nowMs;
    rt.lastPlanValidUntilMs = rt.view.plan.validUntilMs;
    debug.push({ payload: event(rt.view.plan.status === 'PLAN_INVALID' ? 'PLAN_INVALID' : 'PLAN_CHANGED') });
  } else if (msg.kind === 'EVENT') {
    const payload = event(msg.code);
    send('ess_control/cerbo/event', payload, false);
    debug.push({ payload });
  } else if ((msg.kind === 'BOOT' && !rt.announced) || msg.kind === 'CONNECTED') {
    for (const message of discovery) send(message.topic, message.payload, true);
    const availability = mqttPayload.buildAvailabilityMessage(true);
    send(availability.topic, availability.payload, true);
    send('ess_control/cerbo/event', event('STARTUP'), false);
    rt.announced = true;
    flow.set('essShadowBrokerAnnouncementPending', false);
  } else if (msg.kind === 'AVAILABILITY') {
    const availability = mqttPayload.buildAvailabilityMessage(true);
    send(availability.topic, availability.payload, true);
  } else return null;
} catch {
  // Projection errors contain no upstream text and cannot leak partial publications.
  return null;
}
flow.set('essShadow', rt);
return [runtime, retained, debug];
`;

export function buildEssShadowFlow() {
  const recoverySupport = () => embed('config', 'time-grid', 'telemetry', 'session-ledger', 'session-observer', 'session-recovery') +
    writeFenceHelpers + recoveryHelpers;
  const policy = runtimePublishPolicy();
  const nodes = [{ id: tab, type: 'tab', label: 'Cerbo ESS + EV shadow (READ ONLY)', disabled: false,
    info: 'Passive observer. Select all thirteen local input services and fill site limits. Configure HTTP and MQTT credentials in their credential dialogs only.' }];
  const add = (id, type, name, wires, properties = {}) => {
    const index = nodes.length;
    nodes.push({ id, type, z: tab, name, ...properties,
      x: 160 + (index % 4) * 300, y: 80 + Math.floor(index / 4) * 90, wires });
  };
  const fn = (id, name, func, wires, extra = {}) => add(id, 'function', name, wires, {
    func, outputs: wires.length, timeout: 0, noerr: 0, initialize: '', finalize: '', libs: [], ...extra,
  });
  const inject = (id, name, topic, once, repeat = '') => add(id, 'inject', name, [['shadow-config']], {
    props: [{ p: 'topic', vt: 'str' }], topic, repeat, crontab: '', once, onceDelay: '0.5',
  });
  inject('shadow-boot', 'BOOT: read both session slots', 'BOOT', true);
  inject('shadow-tick', 'Telemetry / status every 10 seconds', 'TICK', false, String(policy.statusEverySeconds));
  inject('shadow-plan-tick', 'Republish plan every 60 seconds', 'PLAN_TICK', false, String(policy.planEverySeconds));
  inject('shadow-tibber-poll', 'Tibber poll every 5 minutes', 'POLL', true, '300');
  fn('shadow-config', 'LOCAL CONFIG: non-secret site limits', localConfig + embed('config') + shadowAutoSnapshotAccess + configAdapter,
    [['shadow-router', 'shadow-price-settings-defaults']], { initialize: "flow.set('essShadowGeneration', (flow.get('essShadowGeneration') || 0) + 1);\nflow.set('essShadowPreviewEpochAtMs', Date.now());\nflow.set('essShadow', null);\n" +
      shadowAutoSnapshotAccess + "setShadowAutoSnapshot(null);",
      finalize: shadowAutoSnapshotAccess + "setShadowAutoSnapshot(null);" });
  fn('shadow-router', 'Allowlisted inputs / ledger boot gate', recoverySupport() + embed('tesla-fallback', 'tesla-preview-replan') + shadowAutoSnapshotAccess + routerAdapter,
    [['shadow-planner'], ['shadow-ledger-start'], ['shadow-tibber-request'], ['shadow-recovery-read'], ['shadow-recovery-write']]);
  fn('shadow-recovery-config', 'LOCAL RECOVERY: operator facts; default disabled', recoveryConfigAdapter,
    [['shadow-router']], { initialize: recoveryConfigInitialize });
  for (const action of ['PREVIEW', 'APPLY']) add('shadow-recovery-' + action.toLowerCase(), 'inject',
    'MANUAL RECOVERY ' + action, [['shadow-recovery-config']], {
      props: [{ p: 'topic', vt: 'str' }], topic: action, repeat: '', crontab: '', once: false, onceDelay: '0.5',
    });
  for (const [key, serviceType, path] of inputs) {
    add(`shadow-input-${key}`, `victron-input-${serviceType}`, `SELECT SERVICE: ${key}`,
      [[`shadow-sample-${key}`]], { service: '', serviceObj: {}, path,
        pathObj: { path, type: ['evStatus', 'evMode'].includes(key) ? 'integer' : 'float', name: key }, onlyChanges: false });
    fn(`shadow-sample-${key}`, `Sanitize ${key} sample`, `return { topic: 'SAMPLE', key: '${key}',\n` +
      "value: typeof msg.payload === 'number' && Number.isFinite(msg.payload) ? msg.payload : null, observedAtMs: Date.now() };",
    [['shadow-config']]);
  }
  fn('shadow-ledger-start', 'Read both session slots', ledgerStart, [['shadow-ledger-read']]);
  const reader = { filename: 'filename', filenameType: 'msg', format: '', encoding: 'none',
    chunk: false, sendError: true, allProps: true };
  add('shadow-ledger-read', 'file in', 'Read boot slots', [['shadow-ledger-collect']], reader);
  add('shadow-recovery-read', 'file in', 'Read recovery sources / check audit absence', [['shadow-recovery-result']], reader);
  add('shadow-recovery-write', 'file', 'Recovery authorized bytes: overwrite and close', [['shadow-recovery-readback']], {
    filename: 'filename', filenameType: 'msg', appendNewline: false, createDir: false,
    overwriteFile: 'true', encoding: 'utf8',
  });
  add('shadow-recovery-readback', 'file in', 'Read recovery closed file as exact bytes', [['shadow-recovery-result']], reader);
  fn('shadow-recovery-result', 'Correlate recovery raw readback / retain pending owner', recoverySupport() + recoveryResultAdapter,
    [['shadow-planner'], ['shadow-recovery-read'], ['shadow-recovery-write']]);
  add('shadow-catch-recovery', 'catch', 'Scoped recovery writer errors', [['shadow-error-recovery']], {
    scope: ['shadow-recovery-write'], uncaught: false,
  });
  fn('shadow-error-recovery', 'Sanitize recovery writer failure identity', recoveryCatchAdapter, [['shadow-recovery-result']]);
  fn('shadow-ledger-collect', 'Validate newest slot before boot completion', embed('session-ledger') + ledgerCollect,
    [['shadow-planner']]);
  fn('shadow-tibber-request', 'Public price query / request identity', embed('tariff') + requestAdapter,
    [['shadow-tibber-http']]);
  add('shadow-tibber-http', 'http request', 'Tibber HTTPS: configure local HTTP credential', [['shadow-tibber-response']], {
    method: 'POST', ret: 'txt', paytoqs: 'ignore', url: 'https://api.tibber.com/v1-beta/gql',
    tls: '', persist: false, proxy: '', insecureHTTPParser: false, authType: 'bearer', senderr: false, headers: [],
  });
  fn('shadow-tibber-response', 'Correlate / reduce HTTP envelope', embed('config', 'time-grid', 'tariff') + shadowAutoSnapshotAccess + responseAdapter,
    [['shadow-planner']]);
  fn('shadow-planner', 'Shadow plan / durable session candidates',
    recoverySupport() + embed('planner', 'tesla-fallback', 'tesla-preview-replan') + embedAutoSnapshot() + shadowAutoSnapshotAccess + plannerAdapter,
    [['shadow-ledger-write'], ['shadow-publish']]);
  // Core overwrite mode emits its output only after the write stream closes.
  add('shadow-ledger-write', 'file', 'Overwrite inactive slot and close', [['shadow-ledger-readback']], {
    filename: 'filename', filenameType: 'msg', appendNewline: false, createDir: false,
    overwriteFile: 'true', encoding: 'utf8',
  });
  add('shadow-ledger-readback', 'file in', 'Read closed file byte-for-byte', [['shadow-ledger-verify']], reader);
  fn('shadow-ledger-verify', 'Accept only correlated exact readback', embed('session-ledger') + writeFenceHelpers + verifyAdapter,
    [['shadow-planner']]);
  fn('shadow-publish', 'Task-5 projection / exact topic allowlist',
    embed('config', 'tesla-fallback', 'tesla-price-opportunities', 'house-battery-plan',
      'house-battery-forecast', 'wallbox-test-result', 'dynamic-ess', 'mqtt-payload') + publishAdapter,
    [['shadow-mqtt-runtime'], ['shadow-mqtt-retained'], ['shadow-debug']]);
  const mqtt = { topic: '', qos: '1', respTopic: '', contentType: '', userProps: '', correl: '', expiry: '', broker: 'shadow-mqtt-broker' };
  add('shadow-tesla-soc-mqtt', 'mqtt in', 'Tesla SoC from Home Assistant', [['shadow-tesla-soc']],
    { topic: TESLA_SOC_TOPIC, qos: '1', datatype: 'utf8', broker: 'shadow-mqtt-broker', nl: false, rap: true, rh: 2 });
  fn('shadow-tesla-soc', 'Validate Tesla SoC source timestamp', embed('config', 'tesla-fallback') + teslaSocAdapter, [['shadow-planner']]);
  for (const [id, name, topic] of [
    ['shadow-tesla-preview-request', 'HA: Vorschau ab jetzt neu planen', TESLA_PREVIEW_REQUEST_TOPIC],
    ['shadow-tesla-preview-response', 'HA: Ergebnis der Tesla-Abfrage', TESLA_PREVIEW_RESPONSE_TOPIC],
  ]) add(id, 'mqtt in', name, [['shadow-tesla-preview-replan']],
    { topic, qos: '1', datatype: 'utf8', broker: 'shadow-mqtt-broker', nl: false, rap: true, rh: 2 });
  fn('shadow-tesla-preview-replan', 'Korrelierte Tesla-Abfrage / eigenes Vorschaufenster',
    embed('tesla-preview-replan') + teslaPreviewReplanAdapter, [['shadow-planner']]);
  add('shadow-mqtt-runtime', 'mqtt out', 'Status / plan / events (non-retained)', [], { ...mqtt, retain: 'false' });
  add('shadow-mqtt-retained', 'mqtt out', 'Discovery / availability (retained)', [], { ...mqtt, retain: 'true' });
  nodes.push({ id: 'shadow-mqtt-broker', type: 'mqtt-broker', name: 'LOCAL telemetry and price settings',
    broker: '', port: '1883', clientid: '', autoConnect: true, usetls: false, protocolVersion: '5',
    keepalive: '60', cleansession: true, autoUnsubscribe: true,
    birthTopic: '', birthQos: '1', birthPayload: '', birthRetain: 'false', birthMsg: {},
    closeTopic: 'ess_control/cerbo/availability', closeQos: '1', closePayload: 'offline', closeRetain: 'true', closeMsg: {},
    willTopic: 'ess_control/cerbo/availability', willQos: '1', willPayload: 'offline', willRetain: 'true', willMsg: {},
    sessionExpiry: '',
  });
  const settingsLabels = {
    ev_max_price_ct_per_kwh: 'HA Preisgrenze: Tesla',
    house_battery_max_price_ct_per_kwh: 'HA Preisgrenze: Hausakku',
    ev_fallback_enabled: 'HA Tesla-Reserve: Freigabe',
    ev_fallback_hours: 'HA Tesla-Reserve: Zeitfenster',
    ev_fallback_target_soc: 'HA Tesla-Reserve: Ziel-SoC',
    ev_fallback_usable_capacity_kwh: 'HA Tesla-Reserve: nutzbare Kapazität',
  };
  for (const topic of Object.keys(PRICE_SETTINGS_COMMAND_TOPICS)) {
    const field = topic.split('/').at(-2);
    add(`shadow-price-settings-input-${field}`, 'mqtt in', settingsLabels[field],
      [['shadow-price-settings']], { topic, qos: '1',
        datatype: 'utf8', broker: 'shadow-mqtt-broker', nl: false, rap: true, rh: 0, inputs: 0 });
  }
  fn('shadow-price-settings-defaults', 'Lokale Startwerte für Ladepreisgrenzen',
    "return { topic: 'LOCAL_PRICE_DEFAULTS', defaults: flow.get('essShadowPriceDefaults') };",
    [['shadow-price-settings']]);
  fn('shadow-price-settings', 'Ladepreisgrenzen prüfen, speichern und bestätigen', embed('price-settings') +
    'return priceSettings.handlePriceSettingsMessage(msg, context, flow, node, Date.now());',
    [['shadow-price-settings-read'], ['shadow-price-settings-write'], ['shadow-mqtt-retained'],
      ['shadow-price-settings-refresh'], ['shadow-price-settings-debug']], {
      initialize: `context.set('priceSettingsRuntime', null);\nflow.set('essShadowPriceSettings', ${JSON.stringify(EMPTY_PRICE_SETTINGS)});`,
    });
  add('shadow-price-settings-read', 'file in', 'Gespeicherte Ladepreisgrenzen zurücklesen',
    [['shadow-price-settings']], reader);
  add('shadow-price-settings-write', 'file', 'Ladepreisgrenzen speichern und Datei schließen',
    [['shadow-price-settings']], { filename: 'filename', filenameType: 'msg', appendNewline: false,
      createDir: false, overwriteFile: 'true', encoding: 'utf8' });
  fn('shadow-price-settings-refresh', 'Vorschau nach Preisänderung aktualisieren',
    "const rt = flow.get('essShadow');\nif (rt) { rt.lastStatusPublishedAtMs = null; rt.lastPlanPublishedAtMs = null; flow.set('essShadow', rt); }\nreturn { topic: 'PLAN_TICK' };",
    [['shadow-config']]);
  add('shadow-price-settings-tick', 'inject', 'Preisgrenzen bestätigen / Speicher überwachen',
    [['shadow-price-settings']], { props: [{ p: 'topic', vt: 'str' }], topic: 'TICK', once: false,
      onceDelay: '0.5', repeat: '1', crontab: '' });
  add('shadow-price-settings-catch', 'catch', 'Fehler beim Speichern der Preisgrenzen',
    [['shadow-price-settings-error']], { scope: ['shadow-price-settings-write'], uncaught: false });
  fn('shadow-price-settings-error', 'Speicherfehler der Preisgrenzen melden',
    "const io = msg.priceSettingsIo;\nif (!io || typeof msg.filename !== 'string') return null;\nreturn { filename: msg.filename, priceSettingsIo: { token: io.token, stage: io.stage, slot: io.slot }, error: { code: 'WRITE_FAILED' } };",
    [['shadow-price-settings']]);
  add('shadow-price-settings-debug', 'debug', 'Status der Ladepreisgrenzen', [], {
    active: true, tosidebar: true, console: false, tostatus: false, complete: 'payload',
    targetType: 'msg', statusVal: '', statusType: 'auto',
  });
  add('shadow-debug', 'debug', 'Fixed-code sanitized shadow events', [], {
    active: true, tosidebar: true, console: false, tostatus: false, complete: 'payload',
    targetType: 'msg', statusVal: '', statusType: 'auto',
  });
  // Importers remap these Core scope/wire references. Each downstream Function
  // has one build-time role/key, and no ordinary message path enters it.
  const scopedRole = (suffix, role, scope, key = null) => {
    const reducer = `shadow-error-${suffix}`;
    add(`shadow-catch-${suffix}`, 'catch', `Scoped ${suffix} errors`, [[reducer]], { scope, uncaught: false });
    add(`shadow-status-${suffix}`, 'status', `Scoped ${suffix} status`, [[reducer]], { scope });
    fn(reducer, `Sanitize ${suffix} envelopes`, buildScopedStatusAdapter(role, key), [['shadow-planner']]);
  };
  scopedRole('broker', 'broker', ['shadow-mqtt-runtime', 'shadow-mqtt-retained']);
  scopedRole('http', 'http', ['shadow-tibber-http']);
  scopedRole('ledger', 'ledger', ['shadow-ledger-write']);
  for (const [key] of inputs) scopedRole(`telemetry-${key}`, 'telemetry', [`shadow-input-${key}`], key);
  add('shadow-instructions', 'comment', 'Passive Vorschau · Ladepreisgrenzen in Home Assistant', [], {
    info: 'Core + Victron input nodes. HA may change only validated price limits and Tesla reserve settings over MQTT. The broker account needs read rights on the corresponding settings topics and publishes telemetry and accepted settings. Session and price settings slots live in the Node-RED user directory. Discovery expires status after 30 seconds and plans after 180 seconds.',
  });
  // Core File In also emits an error notification. Its normal output carries
  // the correlated result to the reducer, so consume the duplicate here.
  add('shadow-catch-file-read', 'catch', 'Consume duplicate File In errors', [[]], {
    scope: ['shadow-ledger-read', 'shadow-ledger-readback', 'shadow-recovery-read', 'shadow-recovery-readback', 'shadow-price-settings-read'],
    uncaught: false,
  });
  add('shadow-vrm-poll', 'inject', 'Optional VRM import forecast every 5 minutes', [['shadow-vrm-request']], {
    props: [{ p: 'topic', vt: 'str' }], topic: 'VRM', repeat: '300', crontab: '', once: true, onceDelay: '15',
  });
  fn('shadow-vrm-request', 'Read configured VRM installation', embed('vrm-grid-forecast') + vrmRequestAdapter,
    [['shadow-vrm-http']]);
  add('shadow-vrm-http', 'http request', 'VRM HTTPS · optional read', [['shadow-vrm-response']], {
    method: 'GET', ret: 'txt', paytoqs: 'ignore', url: '', tls: '', persist: false,
    proxy: '', insecureHTTPParser: false, senderr: false, headers: [],
  });
  add('shadow-vrm-catch', 'catch', 'Scoped VRM HTTP failure', [['shadow-vrm-error']], {
    scope: ['shadow-vrm-http'], uncaught: false,
  });
  fn('shadow-vrm-error', 'Reduce scoped VRM HTTP errors',
    'return { generation: msg.generation, requestId: msg.requestId, error: true };', [['shadow-vrm-response']]);
  fn('shadow-vrm-response', 'Validate VRM grid forecast', embed('vrm-grid-forecast') + vrmResponseAdapter,
    [['shadow-planner']]);

  const dessGroup = 'shadow-dess-inputs';
  const dessMembers = [];
  for (const [key, service, path] of dynamicEssInputPaths()) {
    const id = 'shadow-dess-input-' + key;
    const index = dessMembers.length;
    dessMembers.push(id);
    add(id, 'victron-input-custom', 'DESS ' + key, [['shadow-dess-collect']], {
      g: dessGroup, service, serviceObj: { service, name: service }, path,
      pathObj: { path, type: 'float', name: path }, onlyChanges: false, roundValues: 'no',
    });
    Object.assign(nodes.at(-1), { x: 1500 + index % 4 * 160, y: 160 + Math.floor(index / 4) * 45 });
  }
  fn('shadow-dess-collect', 'Capture read-only Dynamic ESS plan', embed('dynamic-ess') + `
const samples = flow.get('essShadowDynamicEss') ?? {};
if (dynamicEss.recordDynamicEssSample(samples, msg.topic, msg.payload, Date.now())) {
  flow.set('essShadowDynamicEss', samples);
}
return null;`, [], { g: dessGroup, initialize: "flow.set('essShadowDynamicEss', {});" });
  Object.assign(nodes.at(-1), { x: 1730, y: 100 });
  nodes.push({ id: dessGroup, type: 'group', z: tab, name: 'Dynamic ESS · read-only local schedule',
    style: { label: true }, nodes: [...dessMembers, 'shadow-dess-collect'],
    x: 1380, y: 60, w: 700, h: 2420 });
  return nodes;
}

export function serializeEssShadowFlow(nodes) {
  return `${JSON.stringify(nodes, null, 2)}\n`;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  writeFileSync(fileURLToPath(new URL('flows-ess-shadow.json', root)), serializeEssShadowFlow(buildEssShadowFlow()), 'utf8');
}
