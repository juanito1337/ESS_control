const VRM_QUARTER_MS = 900_000;
const VRM_HORIZON_MS = 86_400_000;
const VRM_FRESHNESS_MS = 600_000;
const VRM_MAX_JSON_TIME_MS = 8_640_000_000_000_000;
// A 1 MW average is already far beyond this residential planner's scope.
const VRM_MAX_ABS_QUARTER_WH = 250_000;

function validVrmInstant(value) {
  return Number.isSafeInteger(value) && value > 0 && value <= VRM_MAX_JSON_TIME_MS;
}

export function buildVrmGridRequest({ siteId, token, nowMs } = {}) {
  if (typeof siteId !== 'number' && (typeof siteId !== 'string' || /[^0-9]/.test(siteId))) return null;
  const installation = Number(siteId);
  if (!Number.isSafeInteger(installation) || installation <= 0 || String(installation) !== String(siteId) ||
      typeof token !== 'string' || token.length === 0 || token.length > 4096 || /[^\x21-\x7e]/.test(token) ||
      !validVrmInstant(nowMs)) return null;

  const startMs = Math.floor(nowMs / VRM_QUARTER_MS) * VRM_QUARTER_MS;
  const requestEndMs = startMs + VRM_HORIZON_MS;
  if (!validVrmInstant(requestEndMs)) return null;

  return {
    method: 'GET',
    url: `https://vrmapi.victronenergy.com/v2/installations/${installation}/stats` +
      `?type=dynamic_ess&interval=15mins&start=${startMs / 1000}&end=${requestEndMs / 1000}`,
    headers: { 'X-Authorization': `Token ${token}`, Accept: 'application/json' },
    followRedirects: false,
    rejectUnauthorized: true,
    requestTimeout: 10_000,
    requestEndMs,
  };
}

/** The VRM usage chart places each signed Wh value at the start of its interval. */
export function normalizeVrmGridForecast(body, { nowMs, fetchedAtMs, requestEndMs } = {}) {
  if (!validVrmInstant(nowMs) || !validVrmInstant(fetchedAtMs) || !validVrmInstant(requestEndMs) ||
      fetchedAtMs > nowMs || nowMs - fetchedAtMs >= VRM_FRESHNESS_MS || requestEndMs <= nowMs ||
      requestEndMs % VRM_QUARTER_MS !== 0 || body?.success !== true) return null;

  const series = body.records?.vrm_to_grid_fc;
  // Leave room for duplicate and boundary rows while keeping parsing bounded.
  if (!Array.isArray(series) || series.length > 2 * VRM_HORIZON_MS / VRM_QUARTER_MS) return null;

  const lastEndMs = Math.min(requestEndMs,
    Math.floor(nowMs / VRM_QUARTER_MS) * VRM_QUARTER_MS + VRM_HORIZON_MS);
  const byStart = new Map();
  for (const row of series) {
    if (!Array.isArray(row)) continue;
    const [startMs, energyWh] = row;
    if (!validVrmInstant(startMs) || startMs % VRM_QUARTER_MS !== 0 || startMs + VRM_QUARTER_MS <= nowMs ||
        startMs + VRM_QUARTER_MS > lastEndMs || !Number.isFinite(energyWh)) continue;

    if (byStart.has(startMs) && byStart.get(startMs) !== energyWh) return null;
    byStart.set(startMs, energyWh);
  }

  const slots = [];
  for (const [startMs, energyWh] of byStart) {
    if (Math.abs(energyWh) <= VRM_MAX_ABS_QUARTER_WH) {
      slots.push({ startMs, endMs: startMs + VRM_QUARTER_MS, importKw: Math.max(0, -energyWh) / 250 });
    }
  }
  return slots.length ? { fetchedAtMs, expiresAtMs: fetchedAtMs + VRM_FRESHNESS_MS,
    slots: slots.sort((left, right) => left.startMs - right.startMs) } : null;
}
