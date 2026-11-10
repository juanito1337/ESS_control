// Product rules include the default tariff cap for EV charging.
export const PRODUCT_RULES = Object.freeze({
  timezone: 'Europe/Berlin', targetKwh: 10, departureHour: 7, departureMinute: 0,
  departureWeekdays: Object.freeze([1, 2, 3, 4, 5]), maxPriceEurPerKwh: 0.30,
  minCurrentA: 6, maxCurrentA: 16, maxPowerKw: 11, nominalVoltageV: 230,
});

export const DEFAULT_LOCAL_CONFIG = Object.freeze({
  evPhases: null, evPhaseIndexes: null, gridConnectionLimitKw: null,
  gridReserveKw: null, gridPhaseLimitA: null, gridPhaseReserveA: null,
  evMaxPriceEurPerKwh: PRODUCT_RULES.maxPriceEurPerKwh,
  maxTelemetryAgeSeconds: 30, maxPriceAgeSeconds: 600,
  sessionFilePrefix: '/data/home/nodered/.node-red/ess-shadow-session',
  mqttTopicPrefix: 'ess_control/cerbo',
});

const finite = value => typeof value === 'number' && Number.isFinite(value);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const phaseArray = value => Array.isArray(value) && value.length === 3 &&
  [0, 1, 2].every(index => finite(value[index]));

/** Return only allowlisted, validated local fields and constant error codes. */
export function validateShadowConfig(raw) {
  const config = { ...DEFAULT_LOCAL_CONFIG };
  const errors = [];
  if (!object(raw)) {
    errors.push('CONFIG_INVALID');
    raw = {};
  }
  if (Reflect.ownKeys(raw).some(key => !Object.hasOwn(DEFAULT_LOCAL_CONFIG, key))) {
    errors.push('CONFIG_KEY_NOT_ALLOWED');
  }
  const input = key => Object.hasOwn(raw, key) ? raw[key] : DEFAULT_LOCAL_CONFIG[key];
  const accept = (key, valid, required, invalid) => {
    const value = input(key);
    if (value === null || value === undefined) {
      errors.push(required);
    } else if (!valid(value)) {
      errors.push(invalid);
    } else {
      config[key] = Array.isArray(value) ? [...value] : value;
    }
  };
  accept('evPhases', value => value === 1 || value === 3,
    'EV_PHASES_REQUIRED', 'EV_PHASES_INVALID');
  accept('evPhaseIndexes', value => Array.isArray(value) &&
    value.length === config.evPhases && new Set(value).size === value.length &&
    Array.from(value).every(index => Number.isInteger(index) && index >= 0 && index <= 2),
  'EV_PHASE_INDEXES_REQUIRED', 'EV_PHASE_INDEXES_INVALID');
  accept('gridConnectionLimitKw', value => finite(value) && value > 0,
    'GRID_LIMIT_REQUIRED', 'GRID_LIMIT_INVALID');
  accept('gridReserveKw', value => finite(value) && value >= 0 &&
    config.gridConnectionLimitKw !== null && value < config.gridConnectionLimitKw,
  'GRID_RESERVE_REQUIRED', 'GRID_RESERVE_INVALID');
  accept('gridPhaseLimitA', value => phaseArray(value) && value.every(limit => limit > 0),
    'GRID_PHASE_LIMIT_REQUIRED', 'GRID_PHASE_LIMIT_INVALID');
  accept('gridPhaseReserveA', value => phaseArray(value) &&
    config.gridPhaseLimitA !== null && value.every((reserve, index) =>
      reserve >= 0 && reserve < config.gridPhaseLimitA[index]),
  'GRID_PHASE_RESERVE_REQUIRED', 'GRID_PHASE_RESERVE_INVALID');
  const evPrice = input('evMaxPriceEurPerKwh');
  if (finite(evPrice)) config.evMaxPriceEurPerKwh = evPrice;
  else errors.push('EV_PRICE_LIMIT_INVALID');
  for (const [key, maximum, code] of [
    ['maxTelemetryAgeSeconds', 30, 'TELEMETRY_AGE_INVALID'],
    ['maxPriceAgeSeconds', 600, 'PRICE_AGE_INVALID'],
  ]) {
    const value = input(key);
    if (!finite(value) || value <= 0 || value > maximum) errors.push(code);
    else config[key] = value;
  }
  const prefix = input('sessionFilePrefix');
  const root = '/data/home/nodered/.node-red/';
  if (typeof prefix !== 'string' || !prefix.startsWith(root) ||
      prefix.slice(root.length).length === 0 ||
      prefix.split('/').slice(1).some(part => ['', '.', '..'].includes(part)) ||
      /[\x00-\x1f\x7f\\]/.test(prefix)) {
    errors.push('SESSION_PREFIX_INVALID');
  } else config.sessionFilePrefix = prefix;
  if (input('mqttTopicPrefix') !== DEFAULT_LOCAL_CONFIG.mqttTopicPrefix) {
    errors.push('MQTT_PREFIX_INVALID');
  }
  return { config, ready: errors.length === 0, errors };
}
