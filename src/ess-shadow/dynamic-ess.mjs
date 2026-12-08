const SLOT_COUNT = 48;
const SAMPLE_AGE_MS = 30_000;
const SETTLE_MS = 2_000;
const MAX_HORIZON_MS = 48 * 3_600_000;
const SETTINGS = 'com.victronenergy.settings';
const SYSTEM = 'com.victronenergy.system';
const fields = Object.entries({ start: 'Start', duration: 'Duration', target: 'TargetSoc', legacy: 'Soc' });
const percent = value => Number.isFinite(value) && value >= 0 && value <= 100;
const iso = value => new Date(value).toISOString();

const scalarPaths = {
  mode: [SETTINGS, '/Settings/DynamicEss/Mode'],
  active: [SYSTEM, '/DynamicEss/Active'],
  target: [SYSTEM, '/DynamicEss/TargetSoc'],
  'battery-power': [SYSTEM, '/Dc/Battery/Power'],
  'battery-capacity': [SETTINGS, '/Settings/DynamicEss/BatteryCapacity'],
  'battery-charge-limit': [SETTINGS, '/Settings/DynamicEss/BatteryChargeLimit'],
  'system-efficiency': [SETTINGS, '/Settings/DynamicEss/SystemEfficiency'],
  'grid-phases': [SYSTEM, '/Ac/Grid/NumberOfPhases'],
  'grid-l1': [SYSTEM, '/Ac/Grid/L1/Power'],
  'grid-l2': [SYSTEM, '/Ac/Grid/L2/Power'],
  'grid-l3': [SYSTEM, '/Ac/Grid/L3/Power'],
};

export function dynamicEssInputPaths() {
  return [
    ...Object.entries(scalarPaths).map(([key, [service, path]]) => [key, service, path]),
    ...Array.from({ length: SLOT_COUNT }, (_, index) => fields.map(([key, path]) =>
      [`${index}-${key}`, SETTINGS, `/Settings/DynamicEss/Schedule/${index}/${path}`])).flat(),
  ];
}

export function recordDynamicEssSample(samples, topic, payload, nowMs) {
  if (typeof topic !== 'string' || !topic.startsWith('DESS ') || !Number.isSafeInteger(nowMs)) return false;
  const key = topic.slice(5);
  const scheduleField = /^(?:[0-9]|[1-3][0-9]|4[0-7])-(?:start|duration|target|legacy)$/.test(key);
  if (!scheduleField && !Object.hasOwn(scalarPaths, key)) return false;
  const value = Number.isFinite(payload) ? payload : null;
  if (samples[key]?.value !== value && scheduleField) samples.scheduleChangedAtMs = nowMs;
  samples[key] = { value, observedAtMs: nowMs };
  return true;
}

function fresh(sample, nowMs) {
  const observedAt = sample?.observedAtMs;
  return Number.isSafeInteger(observedAt) && observedAt >= 0 &&
    observedAt <= nowMs && nowMs - observedAt < SAMPLE_AGE_MS ? sample : null;
}

export function readHouseChargeModel(nowMs, samples, previewOverrides) {
  const sources = [];
  const value = (key, override) => {
    if (override != null) return override;
    const sample = fresh(samples?.[key], nowMs);
    if (!sample || !Number.isFinite(sample.value)) return null;
    sources.push(sample.observedAtMs);
    return sample.value;
  };
  const capacityKwh = value('battery-capacity', previewOverrides?.capacityKwh);
  const maxChargeKw = value('battery-charge-limit', previewOverrides?.maxChargeKw);
  const roundTrip = previewOverrides?.oneWayEfficiency == null ? value('system-efficiency') : null;
  // Venus calculates AC-to-battery efficiency from half the round-trip loss.
  const oneWayEfficiency = previewOverrides?.oneWayEfficiency ??
    (roundTrip >= 50 && roundTrip <= 100 ? (1 + roundTrip / 100) / 2 : null);
  return { capacityKwh, maxChargeKw, oneWayEfficiency,
    expiresAtMs: sources.length ? Math.min(...sources) + SAMPLE_AGE_MS : null };
}

export function buildMeasuredPower(nowMs, samples) {
  const validPower = sample => {
    const entry = fresh(sample, nowMs);
    return Number.isFinite(entry?.value) && Math.abs(entry.value) <= 1_000_000 ? entry : null;
  };
  const battery = validPower(samples?.['battery-power']);
  const phaseCount = fresh(samples?.['grid-phases'], nowMs);
  const phasePowers = [1, 2, 3].includes(phaseCount?.value)
    ? Array.from({ length: phaseCount.value }, (_, index) => validPower(samples['grid-l' + (index + 1)]))
    : [];
  const gridAvailable = phasePowers.length > 0 && phasePowers.every(Boolean);
  if (!battery && !gridAvailable) return null;
  const grid = gridAvailable ? phasePowers.reduce((watts, phase) => watts + phase.value, 0) : null;
  const sources = gridAvailable ? [phaseCount, ...phasePowers] : [];
  if (battery) sources.push(battery);
  return {
    observed_at: iso(Math.min(...sources.map(sample => sample.observedAtMs))),
    grid_kw: grid === null ? null : grid / 1000,
    battery_kw: battery ? battery.value / 1000 : null,
  };
}

function readWindow(samples, index, nowMs) {
  const start = fresh(samples[`${index}-start`], nowMs);
  const duration = fresh(samples[`${index}-duration`], nowMs);
  if (!Number.isSafeInteger(start?.value) || start.value <= 0 || !Number.isSafeInteger(duration?.value) ||
      duration.value <= 0 || duration.value > 86_400) return null;
  const startMs = start.value * 1000;
  const endMs = startMs + duration.value * 1000;
  if (!Number.isSafeInteger(endMs) || endMs <= nowMs || endMs > nowMs + MAX_HORIZON_MS) return null;
  const target = fresh(samples[`${index}-target`], nowMs);
  // Venus uses the fractional target when set, falling back to its legacy integer Soc.
  const goal = percent(target?.value) && target.value > 0 ? target : fresh(samples[`${index}-legacy`], nowMs);
  if (!percent(goal?.value)) return null;
  return { startMs, endMs, target: goal.value,
    observed: Math.min(start.observedAtMs, duration.observedAtMs, goal.observedAtMs) };
}

/** Report the targets accepted by Venus in VRM Auto. Trends compare SoC targets, not grid power. */
export function buildDynamicEssPreview({ nowMs, samples, batterySoc }) {
  const result = { state: 'UNAVAILABLE', observed_at: null, target_soc: null, slots: [], coverage_end: null };
  if (!samples || !Number.isSafeInteger(nowMs)) return result;
  const mode = fresh(samples.mode, nowMs);
  if (mode?.value === 0) return { ...result, state: 'OFF', observed_at: iso(mode.observedAtMs) };
  const active = fresh(samples.active, nowMs);
  if (mode?.value !== 1 || ![1, 2, 3].includes(active?.value)) return result;
  const target = fresh(samples.target, nowMs);
  const currentTarget = percent(target?.value) && target.value > 0 ? target : null;
  let observed = Math.min(mode.observedAtMs, active.observedAtMs, currentTarget?.observedAtMs ?? nowMs);
  result.state = 'ACTIVE';
  result.observed_at = iso(observed);
  result.target_soc = currentTarget?.value ?? null;
  if (nowMs - samples.scheduleChangedAtMs < SETTLE_MS) return result;
  const windows = Array.from({ length: SLOT_COUNT }, (_, index) => readWindow(samples, index, nowMs))
    .filter(Boolean).sort((left, right) => left.startMs - right.startMs);
  if (windows.length === 0 || windows[0].startMs > nowMs ||
      windows.some((window, index) => index > 0 && window.startMs < windows[index - 1].endMs)) return result;

  let endMs = windows[0].startMs;
  let previous = fresh(batterySoc, nowMs)?.value;
  for (const window of windows) {
    if (window.startMs !== endMs) break;
    const trend = !percent(previous) ? 'UNKNOWN' : window.target > previous ? 'CHARGE' :
      window.target < previous ? 'DISCHARGE' : 'HOLD';
    result.slots.push({ start: iso(window.startMs), end: iso(window.endMs), target_soc: window.target, trend });
    endMs = window.endMs;
    previous = window.target;
    observed = Math.min(observed, window.observed);
  }
  result.coverage_end = iso(endMs);
  result.observed_at = iso(observed);
  return result;
}
