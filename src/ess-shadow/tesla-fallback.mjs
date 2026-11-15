import { PRODUCT_RULES, validateShadowConfig } from './config.mjs';

export const TESLA_SOC_TOPIC = 'ess_control/cerbo/telemetry/tesla_soc';
const HOUR = 3_600_000;
const FLEET_POLL_INTERVAL_MS = 10 * 60_000;
const SOC_MAX_AGE = 15 * 60_000;
const PLUG_OBSERVATION_SKEW_MS = 45_000;
const EFFICIENCY = 0.9;
const finite = Number.isFinite;
const timestamp = value => Number.isSafeInteger(value) && value >= 0 && finite(new Date(value).getTime());
const pct = value => finite(value) && value >= 0 && value <= 100;
const iso = value => timestamp(value) ? new Date(value).toISOString() : null;
const round = (value, digits = 3) => Number(value.toFixed(digits));

/** Only a fresh Victron status edge establishes a plug time. */
export function observeTeslaPlug(previous, sample, maxAgeSeconds) {
  const at = sample?.observedAtMs;
  if (!timestamp(at) || (previous && at < previous.observedAtMs)) return previous;
  const status = sample.value;
  const known = Number.isInteger(status) && ((status >= 0 && status <= 7) || (status >= 20 && status <= 24));
  const connected = known ? status !== 0 : null;
  const continuous = previous && at - previous.observedAtMs < maxAgeSeconds * 1000;
  const pluggedAtMs = connected && continuous
    ? previous.connected === false ? at : previous.pluggedAtMs
    : null;
  const lastDisconnectedAtMs = pluggedAtMs === null ? null
    : previous.connected === false ? previous.observedAtMs : previous.lastDisconnectedAtMs;
  return { observedAtMs: at, connected, pluggedAtMs, lastDisconnectedAtMs };
}

/** Accept only a timestamped report on the fixed telemetry topic. */
export function readTeslaSoc(message, nowMs) {
  if (message?.topic !== TESLA_SOC_TOPIC || message.retain === true || !timestamp(nowMs)) return null;
  let raw = message.payload;
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(raw)) {
    if (raw.length > 256) return null;
    raw = raw.toString('utf8');
  }
  if (typeof raw !== 'string' || raw.length > 256) return null;
  let payload;
  try { payload = JSON.parse(raw); } catch { return null; }
  if (!payload || typeof payload !== 'object' ||
      Object.keys(payload).length !== (payload.cable_connected === true ? 4 : 3) ||
      (Object.hasOwn(payload, 'cable_connected') && payload.cable_connected !== true) ||
      payload.schema_version !== 1 || !pct(payload.soc) ||
      typeof payload.observed_at !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(payload.observed_at)) return null;
  const observedAtMs = Date.parse(payload.observed_at);
  if (iso(observedAtMs) !== payload.observed_at || observedAtMs > nowMs || nowMs - observedAtMs >= SOC_MAX_AGE) return null;
  return { value: payload.soc, observedAtMs,
    ...(payload.cable_connected === true ? { cableConnected: true } : {}) };
}

/** A verified snapshot can support a parked forecast while wallbox evidence stays unchanged. */
export function observeTeslaSocContinuity(sample, telemetry) {
  if (!sample || sample.continuityLost) return sample;
  const ev = telemetry?.evcs;
  const usable = telemetry?.ok === true && ev?.connected === true && finite(ev.sessionEnergyKwh);
  const stationary = ['CONNECTED', 'WAITING_FOR_START', 'WAITING_FOR_SUN', 'CHARGED'].includes(ev?.state);
  if (sample.baselineKwh === undefined) {
    return usable ? { ...sample, baselineKwh: ev.sessionEnergyKwh, stationary } : sample;
  }
  if (!usable || (sample.stationary && !stationary) || Math.abs(sample.baselineKwh - ev.sessionEnergyKwh) > 0.01) {
    return { ...sample, continuityLost: true };
  }
  return sample;
}

function availablePowerKw(config, maxCurrentA) {
  if (!finite(maxCurrentA) || maxCurrentA < PRODUCT_RULES.minCurrentA) return 0;
  const wattsPerAmpere = config.evPhases * PRODUCT_RULES.nominalVoltageV;
  const currentA = Math.floor(Math.min(PRODUCT_RULES.maxCurrentA, maxCurrentA,
    PRODUCT_RULES.maxPowerKw * 1000 / wattsPerAmpere,
    (config.gridConnectionLimitKw - config.gridReserveKw) * 1000 / wattsPerAmpere,
    ...config.evPhaseIndexes.map(index => config.gridPhaseLimitA[index] - config.gridPhaseReserveA[index])));
  return currentA >= PRODUCT_RULES.minCurrentA ? currentA * wattsPerAmpere / 1000 : 0;
}

function validPrices(tariff, nowMs, maxAgeSeconds) {
  if (tariff?.currentOk !== true || !['OK', 'PRICE_HORIZON_INCOMPLETE'].includes(tariff.code) ||
      !timestamp(tariff.fetchedAtMs) || tariff.fetchedAtMs > nowMs || nowMs - tariff.fetchedAtMs >= maxAgeSeconds * 1000 ||
      ![15, 60].includes(tariff.intervalMinutes) || !Array.isArray(tariff.intervals) || tariff.intervals.length > 196) return false;
  const minutes = tariff.intervalMinutes * 60_000;
  let end = null;
  let coveredNow = false;
  for (const slot of tariff.intervals) {
    if (!timestamp(slot?.startMs) || !timestamp(slot.endMs) || !finite(slot.totalEurPerKwh) ||
        slot.endMs - slot.startMs !== minutes || (end !== null && slot.startMs !== end)) return false;
    coveredNow ||= slot.startMs <= nowMs && nowMs < slot.endMs;
    end = slot.endMs;
  }
  return coveredNow && end === tariff.coverageEndMs;
}

/** Display only. Never returns device actions or uses the house battery's SoC. */
export function buildTeslaFallbackPreview(input = {}) {
  const { settings, nowMs, plug, soc, telemetry, tariff } = input;
  const target = settings?.evFallbackTargetSoc;
  const hours = settings?.evFallbackHours;
  const capacity = settings?.evFallbackUsableCapacityKwh;
  const lastReport = timestamp(nowMs) && pct(soc?.value) && timestamp(soc.observedAtMs) && soc.observedAtMs <= nowMs
    ? { soc: soc.value, observed_at: iso(soc.observedAtMs) } : null;
  const result = { state: 'DISABLED', plugged_at: null, deadline: null, valid_until: null,
    soc_observed_at: null, awaiting_soc_until: null, last_soc_report: lastReport,
    vehicle_soc: null, target_soc: Number.isInteger(target) && target >= 1 && target <= 100 ? target : null,
    required_kwh: null, planned_kwh: null, missing_kwh: null, above_cap_kwh: null, cost_eur: null, cycles: [] };
  const finish = state => ({ ...result, state });
  if (settings?.evFallbackEnabled !== true) return result;
  const validation = validateShadowConfig(input.config);
  if (!validation.ready || !timestamp(nowMs) || result.target_soc === null ||
      !Number.isInteger(hours) || hours < 1 || hours > 24) return finish('VEHICLE_UNAVAILABLE');
  const config = validation.config;
  const telemetryExpiry = telemetry?.observedAtMs + config.maxTelemetryAgeSeconds * 1000;
  if (telemetry?.ok !== true || !timestamp(telemetry.observedAtMs) || telemetry.observedAtMs > nowMs ||
      nowMs >= telemetryExpiry || typeof telemetry.evcs?.connected !== 'boolean') return finish('VEHICLE_UNAVAILABLE');
  if (!telemetry.evcs.connected) return finish('WAITING_FOR_PLUG');
  const started = plug?.pluggedAtMs;
  if (!timestamp(started) || started > nowMs) return finish('PLUG_TIME_UNKNOWN');
  const deadline = started + hours * HOUR;
  result.plugged_at = iso(started);
  result.deadline = iso(deadline);
  if (!timestamp(deadline) || nowMs >= deadline) return finish('DEADLINE_PASSED');
  const continuity = soc?.stationary === true && finite(soc.baselineKwh);
  const socExpiry = continuity ? deadline : soc?.observedAtMs + SOC_MAX_AGE;
  const earliestReport = soc?.cableConnected === true && timestamp(plug?.lastDisconnectedAtMs)
    ? Math.max(started - PLUG_OBSERVATION_SKEW_MS, plug.lastDisconnectedAtMs + 1) : started;
  if (soc?.continuityLost || !pct(soc?.value) || !timestamp(soc.observedAtMs) || soc.observedAtMs < earliestReport ||
      soc.observedAtMs > nowMs || nowMs >= socExpiry) {
    const expectedFirstPoll = Math.min(deadline, started + FLEET_POLL_INTERVAL_MS);
    if (nowMs < expectedFirstPoll) result.awaiting_soc_until = iso(expectedFirstPoll);
    return finish('WAITING_FOR_SOC');
  }
  result.vehicle_soc = soc.value;
  result.soc_observed_at = iso(soc.observedAtMs);
  const sourceExpiry = Math.min(deadline, telemetryExpiry, socExpiry);
  if (soc.value >= target) {
    Object.assign(result, { required_kwh: 0, planned_kwh: 0, missing_kwh: 0, above_cap_kwh: 0, cost_eur: 0,
      valid_until: iso(sourceExpiry) });
    return finish('TARGET_REACHED');
  }
  if (!Number.isInteger(capacity) || capacity <= 0 || capacity > 200) return finish('CAPACITY_REQUIRED');
  // Victron can report a finished charge while the Tesla is still below the preview target.
  if (telemetry.evcs.state === 'BLOCKED_OR_TRANSITIONAL') return finish('VEHICLE_UNAVAILABLE');
  const needed = ((target - soc.value) / 100) * capacity / EFFICIENCY;
  result.required_kwh = round(needed);
  if (!finite(input.config?.evMaxPriceEurPerKwh) || !validPrices(tariff, nowMs, config.maxPriceAgeSeconds)) return finish('PRICE_UNAVAILABLE');
  if (tariff.coverageEndMs < deadline) return finish('PRICE_COVERAGE_INCOMPLETE');
  const power = availablePowerKw(config, telemetry.evcs.maxCurrentA);
  if (power === 0) return finish('INSUFFICIENT_POWER');
  const activeEnd = tariff.intervals.find(slot => slot.startMs <= nowMs && nowMs < slot.endMs).endMs;
  result.valid_until = iso(Math.min(sourceExpiry, activeEnd, tariff.fetchedAtMs + config.maxPriceAgeSeconds * 1000));
  const slots = tariff.intervals.map(slot => ({ start: Math.max(nowMs, slot.startMs),
    end: Math.min(deadline, slot.endMs), price: slot.totalEurPerKwh }))
    .filter(slot => slot.start < slot.end).sort((a, b) => a.price - b.price || a.start - b.start);
  let missing = needed;
  let upper = 0;
  let cost = 0;
  for (const slot of slots) {
    if (missing <= 1e-9) break;
    const available = power * (slot.end - slot.start) / HOUR;
    const used = Math.min(missing, available);
    const end = used === available ? slot.end : Math.min(slot.end, slot.start + Math.ceil(used / power * HOUR));
    const above = slot.price > config.evMaxPriceEurPerKwh;
    if (above) upper += used;
    missing -= used;
    cost += slot.price * used;
    result.cycles.push({ start: iso(slot.start), end: iso(end), price_eur_per_kwh: round(slot.price, 6),
      energy_kwh: Math.max(0.000001, round(used, 6)), above_wish_price: above });
  }
  result.cycles.sort((a, b) => a.start.localeCompare(b.start));
  result.above_cap_kwh = round(upper);
  result.planned_kwh = round(needed - missing);
  result.missing_kwh = round(missing);
  result.cost_eur = round(cost);
  return finish(missing > 1e-9 ? 'PARTIAL' : upper > 0 ? 'FALLBACK' : 'BELOW_CAP');
}
