export const WALLBOX_PRICE_TOPIC = 'ess_control/cerbo/status';
const WALLBOX_REPORT_AGE_MS = 25_000;
const WALLBOX_TARIFF_AGE_MS = 600_000;

function wallboxIsoTime(value) {
  if (typeof value !== 'string') return NaN;
  const stamp = Date.parse(value);
  return Number.isFinite(stamp) && new Date(stamp).toISOString() === value ? stamp : NaN;
}

/** The status includes a current price even if the passive EV energy plan is blocked. */
export function readShadowPrice(message, nowMs) {
  if (message.topic !== WALLBOX_PRICE_TOPIC || message.retain === true) return null;
  let status = message.payload;
  if (Buffer.isBuffer(status)) status = status.toString('utf8');
  if (typeof status === 'string') {
    if (status.length > 32_768) return null;
    try { status = JSON.parse(status); } catch { return null; }
  }
  if (status?.schema_version !== 1 || status.control_owner !== 'EXTERNAL_OR_NONE' ||
      !['OK', 'PRICE_HORIZON_INCOMPLETE'].includes(status.tariff_reason)) return null;

  const observedMs = wallboxIsoTime(status.observed_at);
  const endMs = wallboxIsoTime(status.price_horizon?.start);
  const horizonExpiryMs = wallboxIsoTime(status.price_horizon?.valid_until);
  const intervalMinutes = status.price_horizon?.interval_minutes;
  const priceAgeMs = status.price_age_s * 1_000;
  const eurPerKwh = status.current_price_eur_per_kwh;
  const maxEurPerKwh = status.ev_max_price_eur_per_kwh;
  if (![nowMs, observedMs, endMs, horizonExpiryMs, eurPerKwh, maxEurPerKwh,
    status.price_age_s].every(Number.isFinite) || ![15, 60].includes(intervalMinutes) ||
      priceAgeMs < 0 || observedMs > nowMs || observedMs < endMs - intervalMinutes * 60_000 ||
      observedMs >= endMs) return null;
  // Shadow rounds current prices to six decimals. Treat a rounded value that could
  // straddle the configured cap as unknown rather than authorizing a live start.
  if (eurPerKwh <= maxEurPerKwh && eurPerKwh + 0.0000005 > maxEurPerKwh) return null;

  const expiresMs = Math.min(observedMs + WALLBOX_REPORT_AGE_MS,
    observedMs - priceAgeMs + WALLBOX_TARIFF_AGE_MS, horizonExpiryMs, endMs);
  if (nowMs >= expiresMs) return null;
  return { eurPerKwh, maxEurPerKwh, endMs, expiresMs };
}

export function encodeWallboxSlot(sequence, record) {
  if (!Number.isSafeInteger(sequence) || sequence < 1 ||
      (record !== null && (record?.schema !== 1 || !Number.isInteger(record.baselineA) ||
        record.baselineA < 6 || record.baselineA > 32))) return null;
  return `${JSON.stringify({ schema: 1, sequence, baselineA: record?.baselineA ?? null })}\n`;
}

function decodeWallboxSlot(raw, slot) {
  if (raw === null) return { missing: true };
  if (Buffer.isBuffer(raw)) raw = raw.toString('utf8');
  if (typeof raw !== 'string' || raw.length > 256) return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed?.schema !== 1 || parsed.sequence % 2 !== (slot === 'a' ? 1 : 0)) return null;
    const record = parsed.baselineA === null ? null : { schema: 1, baselineA: parsed.baselineA };
    if (raw !== encodeWallboxSlot(parsed.sequence, record)) return null;
    return { sequence: parsed.sequence, record, slot };
  } catch { return null; }
}

/** Never treat corruption, an I/O error or a missing predecessor as a cleared session. */
export function selectWallboxJournal(a, b) {
  const slots = [decodeWallboxSlot(a, 'a'), decodeWallboxSlot(b, 'b')];
  if (slots.includes(null)) return { valid: false };
  const entries = slots.filter(slot => !slot.missing).sort((first, second) => first.sequence - second.sequence);
  if (entries.length === 0) return { valid: true, record: null, sequence: 0, slot: null };
  const latest = entries.at(-1);
  const predecessor = entries.at(-2)?.sequence ?? 0;
  return latest.sequence === predecessor + 1 ? { valid: true, ...latest } : { valid: false };
}
