import { PRODUCT_RULES, validateShadowConfig } from './config.mjs';

export const TESLA_SOC_TOPIC = 'ess_control/cerbo/telemetry/tesla_soc';
const HOUR = 3_600_000;
const FLEET_POLL_INTERVAL_MS = 10 * 60_000;
const SOC_MAX_AGE = 15 * 60_000;
const GRID_FORECAST_MAX_AGE = 10 * 60_000;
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

function availablePowerKw(config, maxCurrentA, forecastImportKw = 0) {
  if (!finite(maxCurrentA) || maxCurrentA < PRODUCT_RULES.minCurrentA) return 0;
  const wattsPerAmpere = config.evPhases * PRODUCT_RULES.nominalVoltageV;
  const currentA = Math.floor(Math.min(PRODUCT_RULES.maxCurrentA, maxCurrentA,
    PRODUCT_RULES.maxPowerKw * 1000 / wattsPerAmpere,
    (config.gridConnectionLimitKw - Math.max(config.gridReserveKw, forecastImportKw)) * 1000 / wattsPerAmpere,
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

function parseDessTime(value) {
  const ms = typeof value === 'string' ? Date.parse(value) : null;
  return timestamp(ms) && iso(ms) === value ? ms : null;
}

// Keep tariff planning usable even if Dynamic ESS is off or its preview is incomplete.
function readDessSlots(preview, nowMs) {
  if (preview?.state !== 'ACTIVE' || !Array.isArray(preview.slots) ||
      preview.slots.length === 0 || preview.slots.length > 196) return null;
  const observedAt = parseDessTime(preview.observed_at);
  const coverageEnd = parseDessTime(preview.coverage_end);
  if (observedAt === null || observedAt > nowMs || coverageEnd === null || coverageEnd <= nowMs) return null;
  const slots = [];
  for (const slot of preview.slots) {
    const start = parseDessTime(slot?.start);
    const end = parseDessTime(slot?.end);
    if (start === null || end === null || start >= end || end > coverageEnd ||
        start < (slots.at(-1)?.end ?? 0) || !pct(slot.target_soc) ||
        !['CHARGE', 'HOLD', 'DISCHARGE', 'UNKNOWN'].includes(slot.trend)) return null;
    slots.push({ start, end, trend: slot.trend });
  }
  return slots;
}

function readGridForecast(preview, nowMs) {
  const forecast = preview?.grid_import;
  if (preview?.state !== 'ACTIVE' || !Array.isArray(forecast?.slots) ||
      forecast.slots.length === 0 || forecast.slots.length > 196) return null;
  const observedAt = parseDessTime(forecast.observed_at);
  const validUntil = parseDessTime(forecast.valid_until);
  if (observedAt === null || observedAt > nowMs || nowMs - observedAt >= GRID_FORECAST_MAX_AGE ||
      validUntil === null || validUntil <= nowMs) return null;
  const slots = [];
  for (const row of forecast.slots) {
    const start = parseDessTime(row?.start);
    const end = parseDessTime(row?.end);
    if (start === null || end === null || start >= end ||
        start < (slots.at(-1)?.end ?? 0) || !finite(row.import_kw)) return null;
    slots.push({ start, end, importKw: Math.max(0, row.import_kw) });
  }
  return { validUntil: Math.min(validUntil, observedAt + GRID_FORECAST_MAX_AGE), slots };
}

function highestCoveredImportKw(start, end, forecastSlots) {
  let coveredUntil = start;
  let highest = 0;
  for (const row of forecastSlots) {
    if (row.end <= coveredUntil) continue;
    if (row.start > coveredUntil) return null;
    highest = Math.max(highest, row.importKw);
    coveredUntil = row.end;
    if (coveredUntil >= end) return highest;
  }
  return null;
}

function dessIntersection(start, durationMs, slots) {
  let coveredUntil = 0;
  let risingMs = 0;
  let unknown = false;
  for (const slot of slots) {
    if (slot.end <= start) continue;
    if (slot.start - start >= durationMs) break;
    const overlapStart = Math.max(0, slot.start - start);
    const overlapEnd = Math.min(durationMs, slot.end - start);
    if (overlapStart > coveredUntil || slot.trend === 'UNKNOWN') unknown = true;
    if (slot.trend === 'CHARGE') risingMs += overlapEnd - overlapStart;
    coveredUntil = overlapEnd;
  }
  return { risingMs, unknown: unknown || coveredUntil < durationMs };
}

function allocateSlots(slots, needed) {
  const cycles = [];
  let missing = needed;
  for (const slot of slots) {
    if (missing <= 1e-9) break;
    const power = slot.power;
    const available = power * (slot.end - slot.start) / HOUR;
    const energy = Math.min(missing, available);
    const durationMs = energy === available ? slot.end - slot.start : energy / power * HOUR;
    const end = Math.min(slot.end, slot.start + Math.ceil(durationMs));
    cycles.push({ start: slot.start, end, durationMs, price: slot.price, energy, power });
    missing -= energy;
  }
  return { cycles, missing };
}

function summarizeDess(cycles, dessSlots, priceOnlyCycles) {
  let overlapKwh = 0;
  let unknown = false;
  for (const cycle of cycles) {
    const intersection = dessIntersection(cycle.start, cycle.durationMs, dessSlots);
    overlapKwh += Math.min(cycle.energy, cycle.power * intersection.risingMs / HOUR);
    unknown ||= intersection.unknown;
  }
  if (overlapKwh > 0) return { dess_coordination: 'OVERLAP', dess_overlap_kwh: round(overlapKwh) };
  if (unknown) return { dess_coordination: 'UNAVAILABLE', dess_overlap_kwh: null };
  const avoided = priceOnlyCycles.some(cycle => dessIntersection(cycle.start, cycle.durationMs, dessSlots).risingMs > 0);
  return { dess_coordination: avoided ? 'AVOIDED' : 'NONE', dess_overlap_kwh: 0 };
}

/** Display only. Never returns device actions or uses the house battery's SoC. */
export function buildTeslaFallbackPreview(input = {}) {
  const { settings, nowMs, plug, telemetry, tariff, dynamicEss, replan } = input;
  const explicit = replan !== null && replan !== undefined && replan.phase !== 'SUPERSEDED';
  const soc = explicit ? replan.soc : input.soc;
  const target = settings?.evFallbackTargetSoc;
  const hours = settings?.evFallbackHours;
  const capacity = settings?.evFallbackUsableCapacityKwh;
  const hasGridForecast = Object.hasOwn(dynamicEss ?? {}, 'grid_import');
  const reportSamples = !explicit ? [input.soc] : replan.phase === 'READY' ? [replan.soc] : [replan.soc, input.soc];
  const lastSample = reportSamples
    .filter(sample => timestamp(nowMs) && pct(sample?.value) && timestamp(sample.observedAtMs) && sample.observedAtMs <= nowMs)
    .sort((a, b) => b.observedAtMs - a.observedAtMs)[0];
  const lastReport = lastSample ? { soc: lastSample.value, observed_at: iso(lastSample.observedAtMs) } : null;
  const result = { state: 'DISABLED', plugged_at: null, deadline: null, valid_until: null,
    soc_observed_at: null, awaiting_soc_until: null, last_soc_report: lastReport,
    vehicle_soc: null, target_soc: Number.isInteger(target) && target >= 1 && target <= 100 ? target : null,
    required_kwh: null, planned_kwh: null, missing_kwh: null, above_cap_kwh: null, cost_eur: null, cycles: [],
    ...(dynamicEss === undefined ? {} : dynamicEss?.state === 'OFF'
      ? { dess_coordination: 'NONE', dess_overlap_kwh: 0 }
      : { dess_coordination: 'UNAVAILABLE', dess_overlap_kwh: null }),
    ...(hasGridForecast ? { vrm_budget_limited: false } : {}),
  };
  const finish = state => ({ ...result, state });
  if (explicit) {
    Object.assign(result, {
      plugged_at: timestamp(plug?.pluggedAtMs) && plug.pluggedAtMs <= nowMs ? iso(plug.pluggedAtMs) : null,
      window_started_at: iso(replan.startedAtMs), window_source: 'MANUAL',
      refresh_requested_at: iso(replan.startedAtMs), refresh_expires_at: iso(replan.expiresAtMs),
      refresh_failed_at: iso(replan.failedAtMs),
      refresh_reason: ['FLEET_UNAVAILABLE', 'FLEET_RATE_LIMITED', 'WAKE_UNAVAILABLE', 'REFRESH_FAILED', 'FRESH_SOC_TIMEOUT',
        'VEHICLE_DISCONNECTED', 'MQTT_UNAVAILABLE', 'VEHICLE_UNAVAILABLE'].includes(replan.reason) ? replan.reason : null,
    });
    if (replan.phase === 'PENDING') return finish('REFRESHING_SOC');
    if (replan.phase !== 'READY') return finish('REFRESH_FAILED');
  }
  if (settings?.evFallbackEnabled !== true) return result;
  const validation = validateShadowConfig(input.config);
  if (!validation.ready || !timestamp(nowMs) || result.target_soc === null ||
      !Number.isInteger(hours) || hours < 1 || hours > 24) return finish('VEHICLE_UNAVAILABLE');
  const config = validation.config;
  const telemetryExpiry = telemetry?.observedAtMs + config.maxTelemetryAgeSeconds * 1000;
  if (telemetry?.ok !== true || !timestamp(telemetry.observedAtMs) || telemetry.observedAtMs > nowMs ||
      nowMs >= telemetryExpiry || typeof telemetry.evcs?.connected !== 'boolean') return finish('VEHICLE_UNAVAILABLE');
  if (!telemetry.evcs.connected) return finish('WAITING_FOR_PLUG');
  const started = explicit ? replan.startedAtMs : plug?.pluggedAtMs;
  if (!timestamp(started) || started > nowMs) return finish('PLUG_TIME_UNKNOWN');
  const deadline = started + hours * HOUR;
  if (!explicit) result.plugged_at = iso(started);
  result.deadline = iso(deadline);
  if (!timestamp(deadline) || nowMs >= deadline) return finish('DEADLINE_PASSED');
  const continuity = soc?.stationary === true && finite(soc.baselineKwh);
  const socExpiry = continuity ? deadline : soc?.observedAtMs + SOC_MAX_AGE;
  const earliestReport = !explicit && soc?.cableConnected === true && timestamp(plug?.lastDisconnectedAtMs)
    ? Math.max(started - PLUG_OBSERVATION_SKEW_MS, plug.lastDisconnectedAtMs + 1) : started;
  if (soc?.continuityLost || !pct(soc?.value) || !timestamp(soc.observedAtMs) || soc.observedAtMs < earliestReport ||
      (explicit && (soc.observedAtMs <= started || soc.cableConnected !== true)) ||
      soc.observedAtMs > nowMs || nowMs >= socExpiry) {
    const expectedFirstPoll = Math.min(deadline, started + FLEET_POLL_INTERVAL_MS);
    if (!explicit && nowMs < expectedFirstPoll) result.awaiting_soc_until = iso(expectedFirstPoll);
    return finish('WAITING_FOR_SOC');
  }
  result.vehicle_soc = soc.value;
  result.soc_observed_at = iso(soc.observedAtMs);
  const sourceExpiry = Math.min(deadline, telemetryExpiry, socExpiry);
  if (soc.value >= target) {
    Object.assign(result, { required_kwh: 0, planned_kwh: 0, missing_kwh: 0, above_cap_kwh: 0, cost_eur: 0,
      valid_until: iso(sourceExpiry) });
    if (dynamicEss?.state === 'ACTIVE') Object.assign(result, { dess_coordination: 'NONE', dess_overlap_kwh: 0 });
    return finish('TARGET_REACHED');
  }
  if (!Number.isInteger(capacity) || capacity <= 0 || capacity > 200) return finish('CAPACITY_REQUIRED');
  // Victron can report a finished charge while the Tesla is still below the preview target.
  if (telemetry.evcs.state === 'BLOCKED_OR_TRANSITIONAL') return finish('VEHICLE_UNAVAILABLE');
  const needed = ((target - soc.value) / 100) * capacity / EFFICIENCY;
  result.required_kwh = round(needed);
  if (!finite(input.config?.evMaxPriceEurPerKwh) || !validPrices(tariff, nowMs, config.maxPriceAgeSeconds)) return finish('PRICE_UNAVAILABLE');
  if (tariff.coverageEndMs < deadline) return finish('PRICE_COVERAGE_INCOMPLETE');
  const maxCurrentA = telemetry.evcs.maxCurrentA;
  const staticPower = availablePowerKw(config, maxCurrentA);
  if (staticPower === 0) return finish('INSUFFICIENT_POWER');
  const activeEnd = tariff.intervals.find(slot => slot.startMs <= nowMs && nowMs < slot.endMs).endMs;
  const forecast = readGridForecast(dynamicEss, nowMs);
  const slots = tariff.intervals.map(slot => ({ start: Math.max(nowMs, slot.startMs),
    end: Math.min(deadline, slot.endMs), price: slot.totalEurPerKwh }))
    .filter(slot => slot.start < slot.end)
    .map(slot => {
      const importKw = forecast ? highestCoveredImportKw(slot.start, slot.end, forecast.slots) : null;
      const power = importKw === null ? staticPower : availablePowerKw(config, maxCurrentA, importKw);
      if (power < staticPower) result.vrm_budget_limited = true;
      return { ...slot, power };
    })
    .filter(slot => slot.power > 0)
    .sort((a, b) => a.price - b.price || a.start - b.start);
  result.valid_until = iso(Math.min(sourceExpiry, activeEnd, tariff.fetchedAtMs + config.maxPriceAgeSeconds * 1000,
    result.vrm_budget_limited ? forecast.validUntil : Infinity));
  const dessSlots = readDessSlots(dynamicEss, nowMs);
  let candidates = slots;
  if (dessSlots) {
    candidates = slots.map(slot => {
      const intersection = dessIntersection(slot.start, slot.end - slot.start, dessSlots);
      return { ...slot, priority: intersection.risingMs > 0 ? 2 : intersection.unknown ? 1 : 0 };
    }).sort((a, b) => a.price - b.price || a.priority - b.priority || a.start - b.start);
  }
  const { cycles, missing } = allocateSlots(candidates, needed);
  let upper = 0;
  let cost = 0;
  for (const cycle of cycles) {
    const above = cycle.price > config.evMaxPriceEurPerKwh;
    if (above) upper += cycle.energy;
    cost += cycle.price * cycle.energy;
    result.cycles.push({ start: iso(cycle.start), end: iso(cycle.end), price_eur_per_kwh: round(cycle.price, 6),
      energy_kwh: Math.max(0.000001, round(cycle.energy, 6)), above_wish_price: above,
      ...(hasGridForecast ? { power_kw: cycle.power } : {}) });
  }
  if (dessSlots) Object.assign(result, summarizeDess(cycles, dessSlots, allocateSlots(slots, needed).cycles));
  result.cycles.sort((a, b) => a.start.localeCompare(b.start));
  result.above_cap_kwh = round(upper);
  result.planned_kwh = round(needed - missing);
  result.missing_kwh = round(missing);
  result.cost_eur = round(cost);
  return finish(missing > 1e-9 ? 'PARTIAL' : upper > 0 ? 'FALLBACK' : 'BELOW_CAP');
}
