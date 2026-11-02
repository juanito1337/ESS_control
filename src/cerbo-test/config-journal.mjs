// These defaults keep imports and deploys passive. Secrets are supplied locally.
export const DEFAULT_CONFIG = Object.freeze({
  tibberToken: '', tibberHomeId: '', allowLiveWrites: false, maxPriceEurPerKwh: null,
  testTargetSoc: 60, maxSocIncrease: 5, liveTestMinutes: 15, cheapWindowMinutes: 60,
  lookaheadHours: 12, maxSocAgeSeconds: 60, maxPriceAgeSeconds: 600,
  stateFilePrefix: '/data/home/nodered/.node-red/ess-cerbo-test-state',
});

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isFiniteNumber = value => typeof value === 'number' && Number.isFinite(value);
const isCounter = value => Number.isSafeInteger(value) && value >= 0;
const isSoc = value => Number.isInteger(value) && value >= 0 && value <= 100;
const isPlaceholder = value => /<[^>]*>|\b(?:YOUR|INSERT|REPLACE|CHANGE)[ _-]|\bCHANGEME\b/i.test(value);

export function validateConfig(raw) {
  const config = { ...DEFAULT_CONFIG };
  const errors = [];
  if (!isObject(raw)) {
    errors.push('Configuration must be an object');
    raw = {};
  }
  for (const [key, field, required] of [
    ['TIBBER_TOKEN', 'tibberToken', true], ['TIBBER_HOME_ID', 'tibberHomeId', false],
  ]) {
    const value = Object.hasOwn(raw, key) ? raw[key] : '';
    if (typeof value !== 'string' || isPlaceholder(value) || (required && !value.trim())) {
      errors.push(`${key} must contain a local non-placeholder value`);
    } else {
      config[field] = value.trim();
    }
  }
  if (Object.hasOwn(raw, 'ALLOW_LIVE_WRITES')) {
    if (typeof raw.ALLOW_LIVE_WRITES !== 'boolean') {
      errors.push('ALLOW_LIVE_WRITES must be a boolean');
    } else {
      config.allowLiveWrites = raw.ALLOW_LIVE_WRITES;
    }
  }
  for (const [key, field, minimum, maximum] of [
    ['MAX_PRICE_EUR_PER_KWH', 'maxPriceEurPerKwh', -Infinity, Infinity],
    ['TEST_TARGET_SOC', 'testTargetSoc', 0, 100],
    ['MAX_SOC_INCREASE', 'maxSocIncrease', 1, 5],
    ['LIVE_TEST_MINUTES', 'liveTestMinutes', 1, 15],
    ['CHEAP_WINDOW_MINUTES', 'cheapWindowMinutes', 0, Infinity],
    ['LOOKAHEAD_HOURS', 'lookaheadHours', 0, Infinity],
    ['MAX_SOC_AGE_SECONDS', 'maxSocAgeSeconds', 0, Infinity],
    ['MAX_PRICE_AGE_SECONDS', 'maxPriceAgeSeconds', 0, Infinity],
  ]) {
    const value = Object.hasOwn(raw, key) ? raw[key] : config[field];
    if (!isFiniteNumber(value) || value < minimum || value > maximum ||
        (minimum === 0 && maximum === Infinity && value === 0)) {
      errors.push(`${key} is missing or outside its permitted finite range`);
    } else {
      config[field] = value;
    }
  }
  if (config.cheapWindowMinutes / 60 > config.lookaheadHours) {
    errors.push('CHEAP_WINDOW_MINUTES must fit inside LOOKAHEAD_HOURS');
  }
  const prefix = Object.hasOwn(raw, 'STATE_FILE_PREFIX') ? raw.STATE_FILE_PREFIX : config.stateFilePrefix;
  if (typeof prefix !== 'string' || !prefix.startsWith('/data/') || prefix.endsWith('/') ||
      prefix.split('/').includes('..') || /[\x00-\x1f\x7f]/.test(prefix) || /-[ab]\.json$/.test(prefix)) {
    errors.push('STATE_FILE_PREFIX must be an absolute journal prefix under /data/');
  } else {
    config.stateFilePrefix = prefix;
  }
  return { config, errors, liveReady: config.allowLiveWrites === true && errors.length === 0 };
}

export function redactSecrets(value, secrets = []) {
  const orderedSecrets = secrets.filter(item => typeof item === 'string' && item.length > 0)
    .flatMap(secret => [secret, JSON.stringify(secret).slice(1, -1)])
    .sort((a, b) => b.length - a.length);
  const redactLiteral = text => {
    for (const secret of orderedSecrets) text = text.split(secret).join('[REDACTED]');
    return text;
  };
  const redactText = text => redactLiteral(text)
    // Escaped header delimiters have unknown nesting depth; discard the rest of that diagnostic line.
    .replace(/(\bauthorization\\+["']\s*[:=]\s*)[^\r\n]*/gi, '$1[REDACTED]')
    .replace(/(\bauthorization["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[^\r\n,}]+)/gi,
      '$1[REDACTED]');
  let result;
  try {
    if (typeof value === 'string') {
      result = value;
    } else {
      const seen = new WeakSet();
      result = JSON.stringify(value, (key, entry) => {
        if (key.toLowerCase() === 'authorization') return '[REDACTED]';
        if (typeof entry === 'string') return redactText(entry);
        if (typeof entry === 'bigint') return redactLiteral(String(entry));
        if (entry instanceof Error) return { name: entry.name, message: entry.message };
        if (entry && typeof entry === 'object') {
          if (seen.has(entry)) return '[Circular]';
          seen.add(entry);
        }
        return entry;
      }) ?? String(value);
    }
  } catch {
    return '[Unserializable]';
  }
  return redactText(result);
}

const journalFields = ['schemaVersion', 'sequence', 'status', 'sessionId', 'baselineMinSoc',
  'targetSoc', 'startedAtMs', 'deadlineMs', 'restoreAttempts'];

function validRecord(record) {
  return isObject(record) && record.schemaVersion === 1 && isCounter(record.sequence) &&
    ['restore_pending', 'completed'].includes(record.status) &&
    typeof record.sessionId === 'string' && record.sessionId.trim().length > 0 &&
    isSoc(record.baselineMinSoc) && isSoc(record.targetSoc) &&
    isCounter(record.startedAtMs) && isCounter(record.deadlineMs) &&
    record.deadlineMs > record.startedAtMs && isCounter(record.restoreAttempts) &&
    Object.keys(record).length === journalFields.length &&
    journalFields.every(key => Object.hasOwn(record, key));
}

function canonicalRecord(record) {
  return Object.fromEntries(journalFields.map(key => [key, record[key]]));
}

export function createPendingRecord(input) {
  if (!isObject(input)) throw new Error('Invalid pending journal input');
  const record = {
    schemaVersion: 1, sequence: input.sequence, status: 'restore_pending', sessionId: input.sessionId,
    baselineMinSoc: input.baselineMinSoc, targetSoc: input.targetSoc, startedAtMs: input.startedAtMs,
    deadlineMs: input.deadlineMs,
    restoreAttempts: Object.hasOwn(input, 'restoreAttempts') ? input.restoreAttempts : 0,
  };
  if (!validRecord(record)) throw new Error('Invalid pending journal input');
  return record;
}

export function createCompletedRecord(previous, sequence) {
  if (!validRecord(previous) || previous.status !== 'restore_pending' || !isCounter(sequence) ||
      sequence <= previous.sequence) throw new Error('Invalid completed journal transition');
  return { ...canonicalRecord(previous), sequence, status: 'completed' };
}

function requireSlot(slot) {
  if (slot !== 'a' && slot !== 'b') throw new Error('Invalid journal slot');
}

export function decodeJournalSlot(raw, slot) {
  requireSlot(slot);
  if (raw === null) return { kind: 'missing', slot, errors: [] };
  try {
    const record = typeof raw === 'string' ? JSON.parse(raw) : null;
    if (validRecord(record)) return { kind: 'valid', slot, record: canonicalRecord(record), errors: [] };
  } catch {
    // Never forward parser diagnostics: malformed input can contain secrets.
  }
  return { kind: 'invalid', slot, errors: [`Journal slot ${slot} is invalid`] };
}

export function selectLatestJournal(a, b) {
  const errors = [...a.errors, ...b.errors];
  const valid = [a, b].filter(entry => entry.kind === 'valid');
  if (valid.length === 0) {
    return { kind: a.kind === 'missing' && b.kind === 'missing' ? 'none' : 'invalid', errors };
  }
  if (valid.length === 2 && a.record.sequence === b.record.sequence &&
      journalFields.some(key => a.record[key] !== b.record[key])) {
    return { kind: 'invalid', errors: [...errors, 'Journal slots disagree at equal sequence'] };
  }
  valid.sort((left, right) => right.record.sequence - left.record.sequence ||
    left.slot.localeCompare(right.slot));
  // A corrupt sibling may have contained a newer pending obligation. Retain the
  // survivor for manual recovery, but never treat it as operational authority.
  return { kind: [a, b].some(entry => entry.kind === 'invalid') ? 'invalid' : 'valid',
    record: canonicalRecord(valid[0].record), slot: valid[0].slot, errors };
}

export function nextJournalSlot(current) {
  if (current === null) return 'a';
  requireSlot(current);
  return current === 'a' ? 'b' : 'a';
}
