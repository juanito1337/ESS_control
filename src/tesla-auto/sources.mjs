export const AUTO_COMMAND_TOPIC = 'ess_control/cerbo/tesla_auto/command';
export const AUTO_STATUS_TOPIC = 'ess_control/cerbo/tesla_auto/status';
export const AUTO_SNAPSHOT_KEY = 'essTeslaAutoSnapshot';
export const AUTO_SNAPSHOT_FAULT_KEY = 'essTeslaAutoSnapshotFault';
export const AUTO_UNPLUG_KEY = 'essTeslaAutoUnplugAt';
export const AUTO_TEST_ACTIVITY_KEY = 'essWallboxTestActive';
export const AUTO_WRITER_KEY = 'essTeslaAutoWriter';

const finite = Number.isFinite;
const time = value => Number.isSafeInteger(value) && value >= 0 && finite(new Date(value).getTime());
const integerIn = (value, low, high) => Number.isInteger(value) && value >= low && value <= high;
const fresh = (at, now, age) => time(at) && at <= now && now - at < age;
const commandKeys = ['schema_version', 'action', 'requested_at', 'request_id'];
const commandActions = ['ENABLE', 'DISABLE', 'STOP'];

export function readAutoCommand(message, nowMs, bootAtMs, previousTimestampMs) {
  if (message?.topic !== AUTO_COMMAND_TOPIC || message.retain === true ||
      !time(nowMs) || !time(bootAtMs) || nowMs < bootAtMs) return null;
  let raw = message.payload;
  if (Buffer.isBuffer(raw)) {
    if (raw.length > 512) return null;
    const bytes = raw;
    raw = raw.toString('utf8');
    if (!Buffer.from(raw, 'utf8').equals(bytes)) return null;
  }
  if (typeof raw !== 'string' || Buffer.byteLength(raw, 'utf8') > 512 ||
      raw.match(/"(?:schema_version|action|requested_at|request_id)"\s*:/g)?.length !== commandKeys.length) return null;
  let payload;
  try { payload = JSON.parse(raw); } catch { return null; }
  if (!payload || typeof payload !== 'object' || Object.keys(payload).length !== commandKeys.length ||
      !commandKeys.every(key => Object.hasOwn(payload, key)) || payload.schema_version !== 1 ||
      !commandActions.includes(payload.action) || typeof payload.request_id !== 'string' ||
      !/^[a-f0-9]{32}$/.test(payload.request_id) || typeof payload.requested_at !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(payload.requested_at)) return null;
  const requestedAtMs = Date.parse(payload.requested_at);
  if (!time(requestedAtMs) || new Date(requestedAtMs).toISOString() !== payload.requested_at ||
      requestedAtMs <= bootAtMs || (previousTimestampMs !== null && previousTimestampMs !== undefined &&
        (!time(previousTimestampMs) || requestedAtMs <= previousTimestampMs)) ||
      requestedAtMs < nowMs - 30_000 || requestedAtMs > nowMs + 5_000) return null;
  return { action: payload.action, requestedAtMs, requestId: payload.request_id };
}

function snapshotTariff(source, nowMs) {
  if (source?.currentOk !== true || !['OK', 'PRICE_HORIZON_INCOMPLETE'].includes(source.code) ||
      !fresh(source.fetchedAtMs, nowMs, 600_000) || ![15, 60].includes(source.intervalMinutes) ||
      !Array.isArray(source.intervals) || source.intervals.length === 0 || source.intervals.length > 196) return null;
  const intervals = [];
  for (const slot of source.intervals) {
    if (!time(slot?.startMs) || !time(slot.endMs) || slot.endMs - slot.startMs !== source.intervalMinutes * 60_000 ||
        !finite(slot.totalEurPerKwh) || (intervals.length > 0 && slot.startMs !== intervals.at(-1).endMs)) return null;
    intervals.push({ startMs: slot.startMs, endMs: slot.endMs, totalEurPerKwh: slot.totalEurPerKwh });
  }
  if (intervals[0].startMs > nowMs || nowMs >= source.coverageEndMs ||
      intervals.at(-1).endMs !== source.coverageEndMs) return null;
  return { fetchedAtMs: source.fetchedAtMs, intervalMinutes: source.intervalMinutes,
    coverageEndMs: source.coverageEndMs, intervals };
}

/** Project only validated settings, direct plug evidence, Fleet sample and published tariff. */
export function makeAutoSnapshot(rt, nowMs) {
  if (!time(nowMs) || rt?.booted !== true || Object.keys(rt.teslaAutoFaults ?? {}).length !== 0) return null;
  const { evFallbackConfig: values, teslaSoc: regular, teslaPlug: plug, teslaPreviewReplan: replan } = rt;
  // READY is a correlated, real Fleet observation. Its preview schedule is never used here.
  // After unplug its stored reading can still describe the disconnected vehicle on the dashboard.
  const refreshed = replan?.phase === 'READY' || plug?.connected === false ? replan?.soc : null;
  const soc = refreshed && time(refreshed.observedAtMs) && (!regular || refreshed.observedAtMs >= regular.observedAtMs)
    ? refreshed : regular;
  const disputed = refreshed && regular && refreshed.observedAtMs === regular.observedAtMs &&
    (refreshed.value !== regular.value || regular.continuityLost || refreshed.continuityLost);
  const wishPrice = rt.config?.config?.evMaxPriceEurPerKwh;
  if (typeof values?.evFallbackEnabled !== 'boolean' ||
      !integerIn(values.evFallbackTargetSoc, 1, 100) || !integerIn(values.evFallbackHours, 1, 24) ||
      !integerIn(values.evFallbackUsableCapacityKwh, 0, 200) ||
      !finite(wishPrice) || wishPrice < -1 || wishPrice > 2 ||
      !finite(soc?.value) || soc.value < 0 || soc.value > 100 ||
      !time(soc.observedAtMs) || soc.observedAtMs > nowMs ||
      typeof plug?.connected !== 'boolean' || !fresh(plug.observedAtMs, nowMs, 30_000) ||
      (plug.pluggedAtMs !== null && (!plug.connected || !time(plug.pluggedAtMs) || plug.pluggedAtMs > plug.observedAtMs))) {
    return null;
  }
  const tariff = snapshotTariff(rt.tariff, nowMs);
  if (!tariff) return null;
  // Keep the original Fleet time. The controller decides whether it is fresh
  // enough to start an energy session and retains it as the estimate's anchor.
  return {
    schema: 1, observedAtMs: nowMs,
    settings: { enabled: values.evFallbackEnabled, targetSoc: values.evFallbackTargetSoc,
      hours: values.evFallbackHours, capacityKwh: values.evFallbackUsableCapacityKwh, wishPrice },
    soc: { value: soc.value, observedAtMs: soc.observedAtMs, cableConnected: soc.cableConnected === true,
      parkedBaselineKwh: plug.connected && !disputed && soc.stationary === true && !soc.continuityLost &&
        finite(soc.baselineKwh) ? soc.baselineKwh : null },
    plug: { connected: plug.connected, pluggedAtMs: plug.pluggedAtMs },
    tariff,
  };
}

export function autoSnapshotFresh(snapshot, nowMs) {
  return snapshot?.schema === 1 && fresh(snapshot.observedAtMs, nowMs, 30_000) &&
    typeof snapshot.plug?.connected === 'boolean' && typeof snapshot.settings?.enabled === 'boolean' &&
    finite(snapshot.soc?.value) && time(snapshot.soc.observedAtMs) && snapshot.soc.observedAtMs <= snapshot.observedAtMs &&
    Array.isArray(snapshot.tariff?.intervals) && fresh(snapshot.tariff?.fetchedAtMs, nowMs, 600_000) && time(snapshot.tariff?.coverageEndMs) &&
    nowMs < snapshot.tariff.coverageEndMs;
}

export function sameAutoAuthorization(previous, next, nowMs) {
  if (!autoSnapshotFresh(previous, nowMs) || !autoSnapshotFresh(next, nowMs)) return false;
  if (previous === next) return true;
  const same = (a, b, keys) => keys.every(key => a?.[key] === b?.[key]);
  const parts = next.tariff.intervals;
  return same(previous.settings, next.settings, ['enabled', 'targetSoc', 'hours', 'capacityKwh', 'wishPrice']) &&
    same(previous.soc, next.soc, ['value', 'observedAtMs', 'cableConnected']) &&
    same(previous.plug, next.plug, ['connected', 'pluggedAtMs']) &&
    same(previous.tariff, next.tariff, ['fetchedAtMs', 'intervalMinutes', 'coverageEndMs']) &&
    previous.tariff.intervals.length === parts.length &&
    previous.tariff.intervals.every((slot, index) => same(slot, parts[index], ['startMs', 'endMs', 'totalEurPerKwh']));
}

export function autoShortTestActive(shared) {
  const activity = shared.get(AUTO_TEST_ACTIVITY_KEY);
  const result = shared.get('essWallboxTestResult');
  if (activity?.active === true) return true;
  return ['ARMED', 'SAVING', 'SETTING_CURRENT', 'STARTING', 'RUNNING', 'STOPPING', 'RESTORING', 'CLEARING', 'RECOVERY']
    .includes(result?.phase);
}
