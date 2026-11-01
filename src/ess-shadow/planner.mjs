import { PRODUCT_RULES, validateShadowConfig } from './config.mjs';
import { nextMobilityWindow } from './time-grid.mjs';
import { encodeSessionRecord } from './session-ledger.mjs';

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const finite = value => typeof value === 'number' && Number.isFinite(value);
const timestamp = value => Number.isSafeInteger(value) && value >= 0 &&
  Number.isFinite(new Date(value).getTime());
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const PLAN_ID_KEYS = ['schemaVersion', 'status', 'reason', 'evState', 'observerMode',
  'controlOwner', 'planningQuality', 'forecastQuality', 'windowId', 'deadlineMs',
  'targetKwh', 'deliveredKwh', 'remainingKwh', 'plannedKwh', 'missingKwh',
  'totalCostEur', 'nextStartMs', 'nextEndMs', 'plannedPvKwh', 'plannedGridKwh',
  'plannedBatteryKwh', 'plannedBatteryExportKwh', 'essAction', 'cycles'];

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!object(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
}

/** Hash only the published semantic projection; no clock or runtime dependencies. */
export function computePlanId(plan) {
  const json = JSON.stringify(canonical(Object.fromEntries(
    PLAN_ID_KEYS.map(key => [key, plan[key]]))));
  let hash = 0x811c9dc5;
  const byte = value => { hash = Math.imul(hash ^ value, 0x01000193) >>> 0; };
  // Feed UTF-8 bytes without relying on Node imports or a Function-node TextEncoder.
  for (const character of json) {
    const code = character.codePointAt(0);
    if (code < 0x80) byte(code);
    else if (code < 0x800) {
      byte(0xc0 | (code >> 6)); byte(0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      byte(0xe0 | (code >> 12)); byte(0x80 | ((code >> 6) & 0x3f)); byte(0x80 | (code & 0x3f));
    } else {
      byte(0xf0 | (code >> 18)); byte(0x80 | ((code >> 12) & 0x3f));
      byte(0x80 | ((code >> 6) & 0x3f)); byte(0x80 | (code & 0x3f));
    }
  }
  return `fnv1a-${hash.toString(16).padStart(8, '0')}`;
}

function validTariff(tariff, nowMs, deadlineMs) {
  if (!object(tariff) || tariff.ok !== true || !timestamp(tariff.fetchedAtMs) ||
      tariff.fetchedAtMs > nowMs || ![15, 60].includes(tariff.intervalMinutes) ||
      !Array.isArray(tariff.intervals) || tariff.intervals.length === 0) return false;
  for (let index = 0; index < tariff.intervals.length; index++) {
    if (!Object.hasOwn(tariff.intervals, index)) return false;
  }
  const cadence = tariff.intervalMinutes * MINUTE_MS;
  if (!tariff.intervals.every((slot, index, slots) => object(slot) &&
      timestamp(slot.startMs) && timestamp(slot.endMs) &&
      slot.endMs - slot.startMs === cadence && finite(slot.totalEurPerKwh) &&
      (index === 0 || slots[index - 1].endMs === slot.startMs))) return false;
  return tariff.intervals.some(slot => slot.startMs <= nowMs && nowMs < slot.endMs) &&
    tariff.coverageEndMs === tariff.intervals.at(-1).endMs && tariff.coverageEndMs >= deadlineMs;
}

function validSession(session, window, telemetry, nowMs) {
  try { encodeSessionRecord(session); } catch { return false; }
  return session.windowId === window.windowId && session.deadlineMs === window.deadlineMs &&
    session.updatedAtMs >= window.windowStartMs && session.updatedAtMs <= nowMs &&
    session.connected === telemetry.evcs.connected &&
    (!session.connected || session.lastSessionEnergyKwh === telemetry.evcs.sessionEnergyKwh);
}

/** Pure price-only shadow planning. Never claims exclusive control or creates actions. */
export function buildShadowPlan(input) {
  const { nowMs, config, window, tariff, telemetry, session } = input ?? {};
  const plan = {
    schemaVersion: 1, planId: null, createdAtMs: timestamp(nowMs) ? nowMs : null,
    validUntilMs: null, status: 'PLAN_INVALID', reason: 'INPUT_INVALID', evState: 'INVALID',
    observerMode: 'NODE_RED_SHADOW', controlOwner: 'EXTERNAL_OR_NONE',
    planningQuality: 'PRICE_ONLY_CONSERVATIVE', forecastQuality: 'unavailable',
    windowId: null, deadlineMs: null, targetKwh: null, deliveredKwh: null,
    remainingKwh: null, plannedKwh: null, missingKwh: null, totalCostEur: 0,
    nextStartMs: null, nextEndMs: null, plannedPvKwh: 0, plannedGridKwh: null,
    plannedBatteryKwh: 0, plannedBatteryExportKwh: 0, essAction: 'ESS_NORMAL', cycles: [],
  };
  const finish = (status, reason) => {
    plan.status = status;
    plan.reason = reason;
    plan.planId = computePlanId(plan);
    return plan;
  };
  if (!timestamp(nowMs)) return finish('PLAN_INVALID', 'INPUT_TIME_INVALID');
  const validation = validateShadowConfig(config);
  if (!validation.ready) return finish('PLAN_INVALID', 'CONFIG_INVALID');
  const local = validation.config;
  const expectedWindow = nextMobilityWindow(nowMs);
  if (!object(window) || Object.keys(expectedWindow).some(key => window[key] !== expectedWindow[key])) {
    return finish('PLAN_INVALID', 'WINDOW_INVALID');
  }
  plan.windowId = window.windowId;
  plan.deadlineMs = window.deadlineMs;
  const states = ['DISCONNECTED', 'CONNECTED', 'CHARGING', 'CHARGED',
    'WAITING_FOR_START', 'WAITING_FOR_SUN', 'CHARGING_LIMIT', 'BLOCKED_OR_TRANSITIONAL'];
  if (!object(telemetry) || telemetry.ok !== true || !timestamp(telemetry.observedAtMs) ||
      telemetry.observedAtMs > nowMs || !object(telemetry.evcs) ||
      !states.includes(telemetry.evcs.state) ||
      telemetry.evcs.connected !== (telemetry.evcs.state !== 'DISCONNECTED') ||
      !finite(telemetry.evcs.maxCurrentA) || telemetry.evcs.maxCurrentA < 0 ||
      !finite(telemetry.evcs.sessionEnergyKwh) || telemetry.evcs.sessionEnergyKwh < 0) {
    return finish('PLAN_INVALID', 'TELEMETRY_INVALID');
  }
  plan.evState = telemetry.evcs.connected ? telemetry.evcs.state : 'EV_ABSENT';
  const telemetryExpiry = telemetry.observedAtMs + local.maxTelemetryAgeSeconds * 1000;
  if (nowMs > telemetryExpiry) return finish('PLAN_INVALID', 'TELEMETRY_STALE');
  if (!validTariff(tariff, nowMs, window.deadlineMs)) return finish('PLAN_INVALID', 'PRICE_INVALID');
  const priceExpiry = tariff.fetchedAtMs + local.maxPriceAgeSeconds * 1000;
  if (nowMs > priceExpiry) return finish('PLAN_INVALID', 'PRICE_STALE');
  const nextTariffBoundary = tariff.intervals.find(slot => slot.startMs <= nowMs && nowMs < slot.endMs).endMs;
  plan.validUntilMs = Math.min(window.deadlineMs, nextTariffBoundary, telemetryExpiry, priceExpiry);
  if (!validSession(session, window, telemetry, nowMs)) return finish('PLAN_INVALID', 'SESSION_LEDGER_INVALID');
  if (!telemetry.evcs.connected) return finish('PLAN_VALID', 'EV_ABSENT');

  plan.targetKwh = PRODUCT_RULES.targetKwh;
  plan.deliveredKwh = session.deliveredKwh;
  plan.remainingKwh = Math.max(0, plan.targetKwh - plan.deliveredKwh);
  // Subtracting nearly equal target-scale values can leave one floating ULP.
  if (plan.remainingKwh <= Number.EPSILON * plan.targetKwh) plan.remainingKwh = 0;
  plan.plannedKwh = 0;
  plan.plannedGridKwh = 0;
  plan.missingKwh = plan.remainingKwh;
  if (plan.remainingKwh === 0) return finish('PLAN_VALID', 'EV_TARGET_SATISFIED');
  if (telemetry.evcs.state === 'CHARGED') return finish('PLAN_INFEASIBLE', 'EV_NOT_ACCEPTING_CHARGE');
  if (telemetry.evcs.state === 'BLOCKED_OR_TRANSITIONAL') {
    return finish('PLAN_INFEASIBLE', 'EV_BLOCKED_OR_TRANSITIONAL');
  }

  const wattsPerAmpere = local.evPhases * PRODUCT_RULES.nominalVoltageV;
  const currentA = Math.floor(Math.min(PRODUCT_RULES.maxCurrentA, telemetry.evcs.maxCurrentA,
    PRODUCT_RULES.maxPowerKw * 1000 / wattsPerAmpere,
    (local.gridConnectionLimitKw - local.gridReserveKw) * 1000 / wattsPerAmpere,
    ...local.evPhaseIndexes.map(index => local.gridPhaseLimitA[index] - local.gridPhaseReserveA[index])));
  if (currentA < PRODUCT_RULES.minCurrentA) return finish('PLAN_INFEASIBLE', 'INSUFFICIENT_HEADROOM');
  const powerKw = currentA * wattsPerAmpere / 1000;
  const planningNowMs = Math.ceil(nowMs / MINUTE_MS) * MINUTE_MS;
  const candidates = tariff.intervals.filter(slot => slot.totalEurPerKwh <= PRODUCT_RULES.maxPriceEurPerKwh)
    .map(slot => ({ ...slot, startMs: Math.max(slot.startMs, planningNowMs),
      endMs: Math.min(slot.endMs, window.deadlineMs) }))
    .filter(slot => slot.startMs < slot.endMs)
    .sort((a, b) => a.totalEurPerKwh - b.totalEurPerKwh || a.startMs - b.startMs);
  let missingKwh = plan.remainingKwh;
  // Bound accumulated IEEE-754 subtraction error in energy only; the price cap stays literal.
  const energyRoundoffKwh = Number.EPSILON * plan.remainingKwh * Math.max(1, candidates.length);
  for (const slot of candidates) {
    if (missingKwh === 0) break;
    const availableKwh = powerKw * (slot.endMs - slot.startMs) / HOUR_MS;
    const energyKwh = Math.min(missingKwh, availableKwh);
    const endMs = energyKwh === availableKwh ? slot.endMs : slot.startMs + energyKwh / powerKw * HOUR_MS;
    // If the timestamp cannot represent this duration, keep its energy missing.
    if (energyKwh <= 0 || endMs <= slot.startMs) continue;
    plan.cycles.push({ startMs: slot.startMs, endMs, priceEurPerKwh: slot.totalEurPerKwh,
      currentA, powerKw, energyKwh, costEur: energyKwh * slot.totalEurPerKwh,
      evAction: 'EV_GRID_CHEAP', energySource: 'GRID_CHEAP', essAction: 'ESS_NORMAL',
      reason: 'CHEAPEST_BELOW_CAP' });
    missingKwh -= energyKwh;
    if (missingKwh <= energyRoundoffKwh) missingKwh = 0;
  }
  plan.cycles.sort((a, b) => a.startMs - b.startMs);
  plan.missingKwh = missingKwh;
  plan.plannedKwh = plan.remainingKwh - missingKwh;
  plan.plannedGridKwh = plan.plannedKwh;
  plan.totalCostEur = plan.cycles.reduce((sum, cycle) => sum + cycle.costEur, 0);
  plan.nextStartMs = plan.cycles[0]?.startMs ?? null;
  plan.nextEndMs = plan.cycles[0]?.endMs ?? null;
  if (missingKwh === 0) return finish('PLAN_VALID', 'CHEAPEST_BELOW_CAP');
  return plan.cycles.length ? finish('PLAN_PARTIAL', 'INSUFFICIENT_CHEAP_ENERGY') :
    finish('PLAN_INFEASIBLE', 'NO_CHEAP_SLOTS');
}
