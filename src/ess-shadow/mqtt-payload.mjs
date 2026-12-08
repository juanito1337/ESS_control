import { buildDynamicEssPreview, buildMeasuredPower, readHouseChargeModel } from './dynamic-ess.mjs';
import { buildHouseBatteryPreview } from './house-battery-plan.mjs';
import { buildHouseBatteryForecast } from './house-battery-forecast.mjs';
import { buildTeslaFallbackPreview } from './tesla-fallback.mjs';
import { buildTeslaPriceOpportunities } from './tesla-price-opportunities.mjs';
import { sanitizeWallboxTestResult } from './wallbox-test-result.mjs';

const PREFIX = 'ess_control/cerbo';
const STATES = ['DISCONNECTED', 'CONNECTED', 'CHARGING', 'CHARGED',
  'WAITING_FOR_START', 'WAITING_FOR_SUN', 'CHARGING_LIMIT', 'BLOCKED_OR_TRANSITIONAL'];
const PLAN_STATUSES = ['PLAN_VALID', 'PLAN_PARTIAL', 'PLAN_INFEASIBLE', 'PLAN_INVALID'];
const REASONS = ['INPUT_INVALID', 'INPUT_TIME_INVALID', 'CONFIG_INVALID', 'WINDOW_INVALID',
  'TELEMETRY_INVALID', 'TELEMETRY_STALE', 'PRICE_INVALID', 'PRICE_STALE', 'SESSION_LEDGER_INVALID',
  'SESSION_BOUNDARY_PENDING', 'SESSION_BASELINE_AMBIGUOUS', 'SESSION_WINDOW_AMBIGUOUS', 'SESSION_RESTART_UNCERTAIN',
  'EV_ABSENT', 'EV_TARGET_SATISFIED', 'EV_NOT_ACCEPTING_CHARGE', 'EV_BLOCKED_OR_TRANSITIONAL',
  'INSUFFICIENT_HEADROOM', 'CHEAPEST_BELOW_CAP', 'INSUFFICIENT_CHEAP_ENERGY', 'NO_CHEAP_SLOTS'];
const EVENT_CODES = ['STARTUP', 'PLAN_CHANGED', 'PLAN_INVALID', 'TELEMETRY_INVALID',
  'TELEMETRY_STALE', 'PRICE_INVALID', 'PRICE_STALE', 'SESSION_LEDGER_INVALID'];
const TARIFF_REASONS = ['OK', 'PRICE_INVALID', 'PRICE_TIME_INVALID', 'PRICE_STALE',
  'PRICE_MISSING', 'PRICE_GRAPHQL_UNAUTHORIZED', 'PRICE_GRAPHQL_ERROR', 'PRICE_HOME_COUNT', 'PRICE_VALUE_INVALID',
  'PRICE_TIMESTAMP_INVALID', 'PRICE_DUPLICATE_CONFLICT', 'PRICE_CADENCE_INVALID',
  'PRICE_CADENCE_MIXED', 'PRICE_OVERLAP', 'PRICE_GAP', 'PRICE_NOW_NOT_COVERED',
  'PRICE_HORIZON_INCOMPLETE', 'PRICE_HTTP_UNAUTHORIZED', 'PRICE_HTTP_ERROR',
  'PRICE_JSON_INVALID', 'PRICE_TRANSPORT_ERROR'];
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const finite = value => typeof value === 'number' && Number.isFinite(value);
const nonnegative = value => finite(value) && value >= 0;
const time = value => nonnegative(value) && Number.isFinite(new Date(value).getTime());
const iso = value => time(value) ? new Date(value).toISOString() : null;
const rounded = (value, digits = 3) => finite(value) ? Number(value.toFixed(digits)) : null;
const quantity = value => nonnegative(value) ? rounded(value) : null;
const member = (value, values, fallback = null) => values.includes(value) ? value : fallback;
const planId = value => typeof value === 'string' && /^fnv1a-[0-9a-f]{8}$/.test(value) ? value : null;
const windowId = value => typeof value === 'string' &&
  /^\d{4}-\d{2}-\d{2}@07:00\[Europe\/Berlin\]$/.test(value) ? value : null;

function validTelemetry(snapshot, nowMs) {
  if (!object(snapshot) || snapshot.ok !== true || !time(snapshot.observedAtMs) ||
      snapshot.observedAtMs > nowMs || nowMs - snapshot.observedAtMs > 30000 ||
      !object(snapshot.evcs) || !object(snapshot.system)) return false;
  const { evcs, system } = snapshot;
  return STATES.includes(evcs.state) && typeof evcs.connected === 'boolean' &&
    evcs.connected === (evcs.state !== 'DISCONNECTED') &&
    ['MANUAL', 'AUTO', 'SCHEDULE'].includes(evcs.mode) &&
    [evcs.powerKw, evcs.currentA, evcs.sessionEnergyKwh, system.soc, system.minSoc].every(nonnegative) &&
    system.soc <= 100 && system.minSoc <= 100;
}

function validTariff(snapshot, nowMs) {
  return object(snapshot) && snapshot.currentOk === true && time(snapshot.fetchedAtMs) &&
    snapshot.fetchedAtMs <= nowMs && finite(snapshot.currentPrice);
}

function displayPriceHorizon(tariff, nowMs, maxPriceAgeSeconds) {
  const { code, fetchedAtMs, intervalMinutes, intervals, coverageEndMs } = tariff;
  if (!['OK', 'PRICE_HORIZON_INCOMPLETE'].includes(code) ||
      ![15, 60].includes(intervalMinutes) || !Array.isArray(intervals) || !time(coverageEndMs) ||
      !finite(maxPriceAgeSeconds) || maxPriceAgeSeconds <= 0) return null;

  const validUntilMs = Math.floor(Math.min(coverageEndMs, fetchedAtMs + maxPriceAgeSeconds * 1000));
  if (!time(validUntilMs) || validUntilMs <= nowMs) return null;

  const cadenceMs = intervalMinutes * 60_000;
  const maxSlots = intervalMinutes === 15 ? 196 : 49;
  const prices = [];
  let previousEnd = null;
  let startMs = null;
  for (const slot of intervals) {
    if (!object(slot) || !Number.isSafeInteger(slot.startMs) || !time(slot.startMs) ||
        !Number.isSafeInteger(slot.endMs) || !time(slot.endMs) || slot.endMs - slot.startMs !== cadenceMs ||
        (previousEnd !== null && slot.startMs !== previousEnd) || !finite(slot.totalEurPerKwh)) return null;
    previousEnd = slot.endMs;
    if (slot.startMs <= nowMs && nowMs < slot.endMs) startMs = slot.endMs;
    if (slot.startMs > nowMs) {
      prices.push(slot.totalEurPerKwh);
      if (prices.length > maxSlots) return null;
    }
  }
  if (startMs === null || previousEnd !== coverageEndMs) return null;
  return { start: iso(startMs), interval_minutes: intervalMinutes, prices, valid_until: iso(validUntilMs) };
}

/** Pure display projection. Raw input objects and error values never enter payloads. */
export function buildStatusPayload(input = {}) {
  const { nowMs, plan, telemetry, tariff, maxPriceAgeSeconds, evMaxPriceEurPerKwh, houseBattery, tesla,
    wallboxTestResult, dynamicEssSamples, vrmGridForecast, evPriceHistory } = input ?? {};
  const safePlan = object(plan) ? plan : {};
  const telemetryOk = time(nowMs) && validTelemetry(telemetry, nowMs);
  const tariffOk = time(nowMs) && validTariff(tariff, nowMs);
  const priceHorizon = tariffOk ? displayPriceHorizon(tariff, nowMs, maxPriceAgeSeconds) : null;
  const connected = telemetryOk ? telemetry.evcs.connected : null;
  const ev = connected ? telemetry.evcs : null;
  const status = member(safePlan.status, PLAN_STATUSES, 'PLAN_INVALID');
  const wallboxResult = sanitizeWallboxTestResult(wallboxTestResult, nowMs);
  const powerNow = buildMeasuredPower(nowMs, dynamicEssSamples);
  const dynamicEss = dynamicEssSamples ? buildDynamicEssPreview({
    nowMs, samples: dynamicEssSamples, batterySoc: houseBattery?.soc,
  }) : undefined;
  if (dynamicEss?.state === 'ACTIVE' && time(vrmGridForecast?.fetchedAtMs) &&
      vrmGridForecast.fetchedAtMs <= nowMs && nowMs < vrmGridForecast.expiresAtMs) {
    const slots = vrmGridForecast.slots.filter(slot => slot.endMs > nowMs).map(slot => ({
      start: iso(slot.startMs), end: iso(slot.endMs), import_kw: slot.importKw,
    }));
    if (slots.length) dynamicEss.grid_import = {
      observed_at: iso(vrmGridForecast.fetchedAtMs), valid_until: iso(vrmGridForecast.expiresAtMs), slots,
    };
  }
  return {
    schema_version: 1, plan_id: planId(safePlan.planId), observed_at: iso(nowMs),
    availability: telemetryOk && tariffOk && tariff.ok === true && status !== 'PLAN_INVALID' ? 'online' : 'offline',
    telemetry_availability: telemetryOk ? 'online' : 'offline',
    control_owner: 'EXTERNAL_OR_NONE', plan_status: status,
    reason: member(safePlan.reason, REASONS, 'INPUT_INVALID'),
    tariff_reason: member(object(tariff) ? tariff.code : null, TARIFF_REASONS, 'PRICE_INVALID'),
    ev_connected: connected,
    ev_state: telemetryOk ? (connected ? telemetry.evcs.state : 'EV_ABSENT') : 'INVALID',
    ev_mode: ev ? member(ev.mode, ['MANUAL', 'AUTO', 'SCHEDULE']) : null,
    ev_power_kw: ev ? quantity(ev.powerKw) : null,
    ev_current_a: ev ? quantity(ev.currentA) : null,
    ev_session_energy_kwh: ev ? quantity(ev.sessionEnergyKwh) : null,
    battery_soc: telemetryOk ? quantity(telemetry.system.soc) : null,
    min_soc: telemetryOk ? quantity(telemetry.system.minSoc) : null,
    current_price_eur_per_kwh: tariffOk ? rounded(tariff.currentPrice, 6) : null,
    next_start: iso(safePlan.nextStartMs), next_end: iso(safePlan.nextEndMs),
    target_kwh: quantity(safePlan.targetKwh), missing_kwh: quantity(safePlan.missingKwh),
    telemetry_age_s: telemetryOk ? quantity((nowMs - telemetry.observedAtMs) / 1000) : null,
    price_age_s: tariffOk ? quantity((nowMs - tariff.fetchedAtMs) / 1000) : null,
    price_horizon: priceHorizon,
    ev_max_price_eur_per_kwh: finite(evMaxPriceEurPerKwh) ? evMaxPriceEurPerKwh : null,
    ev_price_opportunities: buildTeslaPriceOpportunities({
      nowMs, tariff, maxPriceAgeSeconds, maxPriceEurPerKwh: evMaxPriceEurPerKwh, previousHistory: evPriceHistory,
    }),
    ...(wallboxResult ? { wallbox_test_result: wallboxResult } : {}),
    ...(dynamicEss ? { dynamic_ess: dynamicEss } : {}),
    ...(powerNow ? { power_now: powerNow } : {}),
    ...(tesla ? { ev_fallback_preview: buildTeslaFallbackPreview({
      nowMs, telemetry, tariff, dynamicEss, config: tesla.config, settings: tesla.settings, plug: tesla.plug,
      soc: tesla.soc, replan: tesla.replan,
    }) } : {}),
    ...(dynamicEssSamples ? { house_battery_forecast: buildHouseBatteryForecast({
      nowMs, houseBattery, priceHorizon, currentPrice: tariffOk ? tariff.currentPrice : null,
      model: readHouseChargeModel(nowMs, dynamicEssSamples, houseBattery?.config?.previewModel),
    }) } : {}),
    house_battery_preview: buildHouseBatteryPreview({
      nowMs, houseBattery, priceHorizon, currentPrice: tariffOk ? tariff.currentPrice : null,
    }),
  };
}

function displayCycle(value) {
  const cycle = object(value) ? value : {};
  return {
    start: iso(cycle.startMs), end: iso(cycle.endMs),
    price_eur_per_kwh: rounded(cycle.priceEurPerKwh, 6),
    current_a: quantity(cycle.currentA), power_kw: quantity(cycle.powerKw),
    energy_kwh: quantity(cycle.energyKwh), cost_eur: rounded(cycle.costEur),
    ev_action: member(cycle.evAction, ['EV_GRID_CHEAP']),
    energy_source: member(cycle.energySource, ['GRID_CHEAP']),
    ess_action: member(cycle.essAction, ['ESS_NORMAL']),
    reason: member(cycle.reason, ['CHEAPEST_BELOW_CAP']),
  };
}

/** Retain every bounded cycle; an oversized input must not silently lose cycles. */
export function buildPlanPayload(input) {
  const plan = object(input) ? input : {};
  const cycles = Array.isArray(plan.cycles) ? plan.cycles : [];
  if (cycles.length > 144) throw new RangeError('Too many plan cycles');
  return {
    schema_version: 1, plan_id: planId(plan.planId), created_at: iso(plan.createdAtMs),
    valid_until: iso(plan.validUntilMs), status: member(plan.status, PLAN_STATUSES, 'PLAN_INVALID'),
    reason: member(plan.reason, REASONS, 'INPUT_INVALID'),
    ev_state: member(plan.evState, [...STATES, 'EV_ABSENT', 'INVALID'], 'INVALID'),
    observer_mode: 'NODE_RED_SHADOW', control_owner: 'EXTERNAL_OR_NONE',
    planning_quality: 'PRICE_ONLY_CONSERVATIVE', forecast_quality: 'unavailable',
    window_id: windowId(plan.windowId), deadline: iso(plan.deadlineMs),
    target_kwh: quantity(plan.targetKwh), delivered_kwh: quantity(plan.deliveredKwh),
    remaining_kwh: quantity(plan.remainingKwh), planned_kwh: quantity(plan.plannedKwh),
    missing_kwh: quantity(plan.missingKwh), total_cost_eur: rounded(plan.totalCostEur),
    next_start: iso(plan.nextStartMs), next_end: iso(plan.nextEndMs),
    planned_pv_kwh: quantity(plan.plannedPvKwh), planned_grid_kwh: quantity(plan.plannedGridKwh),
    planned_battery_kwh: quantity(plan.plannedBatteryKwh),
    planned_battery_export_kwh: quantity(plan.plannedBatteryExportKwh), ess_action: 'ESS_NORMAL',
    cycles: Array.from(cycles, displayCycle),
  };
}

export function buildEventPayload(input = {}) {
  const { code, atMs, planId: id } = input ?? {};
  if (!EVENT_CODES.includes(code)) throw new TypeError('Unknown event code');
  if (!time(atMs)) throw new TypeError('Invalid event time');
  return { schema_version: 1, code, at: iso(atMs), plan_id: planId(id) };
}

export function runtimePublishPolicy() {
  return { statusEverySeconds: 10, planEverySeconds: 60,
    statusRetain: false, planRetain: false, eventRetain: false };
}

export function buildAvailabilityMessage(online) {
  if (typeof online !== 'boolean') throw new TypeError('Availability must be boolean');
  return { topic: `${PREFIX}/availability`, payload: online ? 'online' : 'offline', qos: 1, retain: true };
}

const ENTITIES = [
  ['binary_sensor', 'ev_connected', 'ev_connected'],
  ['sensor', 'plan_status', 'plan_status'], ['sensor', 'ev_power', 'ev_power_kw'],
  ['sensor', 'ev_session_energy', 'ev_session_energy_kwh'], ['sensor', 'battery_soc', 'battery_soc'],
  ['sensor', 'min_soc', 'min_soc'], ['sensor', 'current_price', 'current_price_eur_per_kwh'],
  ['sensor', 'next_start', 'next_start'], ['sensor', 'next_end', 'next_end'],
  ['sensor', 'missing_kwh', 'missing_kwh'], ['sensor', 'future_cycles', 'status'],
];

export function buildDiscoveryMessages(prefix = PREFIX) {
  if (prefix !== PREFIX) throw new TypeError('Unsupported discovery prefix');
  return ENTITIES.map(([type, name, field]) => {
    const futureCycles = name === 'future_cycles';
    const binary = type === 'binary_sensor';
    const id = `ess_control_cerbo_${name}`;
    const payload = {
      name, unique_id: id, state_topic: `${PREFIX}/${futureCycles ? 'plan' : 'status'}`,
      device: { identifiers: ['ess_control_cerbo_shadow'], name: 'Cerbo ESS + EV Shadow',
        manufacturer: 'ESS_control', model: 'Passive ESS/EV planner' },
      value_template: binary ? "{{ 'ON' if value_json.ev_connected == true else 'OFF' if value_json.ev_connected == false else 'None' }}" : `{{ value_json.${field} }}`,
      availability_topic: `${PREFIX}/availability`, payload_available: 'online', payload_not_available: 'offline',
      expire_after: futureCycles ? 180 : 30,
    };
    if (binary) {
      payload.payload_on = 'ON'; payload.payload_off = 'OFF';
      delete payload.availability_topic;
      payload.availability_mode = 'all';
      payload.availability = [{ topic: `${PREFIX}/availability` },
        { topic: `${PREFIX}/status`, value_template: '{{ value_json.telemetry_availability }}' }];
    }
    if (futureCycles) payload.json_attributes_topic = `${PREFIX}/plan`;
    return { topic: `homeassistant/${type}/${id}/config`, payload, qos: 1, retain: true };
  });
}
