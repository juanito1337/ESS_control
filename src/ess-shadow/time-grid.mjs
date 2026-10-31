import { PRODUCT_RULES } from './config.mjs';

const DAY_MS = 86_400_000;

/** Calendar days advance in UTC only as date labels, never as Berlin instants. */
export function nextMobilityWindow(nowMs, timezone = PRODUCT_RULES.timezone) {
  if (timezone !== PRODUCT_RULES.timezone) throw new RangeError('Invalid mobility timezone');
  if (!Number.isSafeInteger(nowMs) || !Number.isFinite(new Date(nowMs).getTime())) {
    throw new RangeError('Invalid mobility instant');
  }
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone, calendar: 'gregory', numberingSystem: 'latn',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  const partsAt = instant => Object.fromEntries(formatter.formatToParts(instant)
    .filter(part => part.type !== 'literal').map(part => [part.type, Number(part.value)]));
  const utcLabel = parts => {
    const date = new Date(0);
    date.setUTCFullYear(parts.year, parts.month - 1, parts.day);
    date.setUTCHours(parts.hour ?? 0, parts.minute ?? 0, parts.second ?? 0, 0);
    return date.getTime();
  };
  const departureAt = dayLabel => {
    const label = dayLabel + PRODUCT_RULES.departureHour * 3_600_000 +
      PRODUCT_RULES.departureMinute * 60_000;
    // Sample nearby offsets, then match full local calendar parts. This also checks
    // uniqueness rather than assuming today's offset applies after a DST change.
    const offsets = new Set();
    for (let hours = -36; hours <= 36; hours += 12) {
      const probe = label + hours * 3_600_000;
      offsets.add(utcLabel(partsAt(probe)) - probe);
    }
    const matches = [...offsets].map(offset => label - offset)
      .filter(instant => utcLabel(partsAt(instant)) === label);
    if (matches.length !== 1) throw new RangeError('Departure instant is not unique');
    return matches[0];
  };
  const weekday = day => PRODUCT_RULES.departureWeekdays.includes(new Date(day).getUTCDay());
  const localNow = partsAt(nowMs);
  let deadlineDay = utcLabel({ year: localNow.year, month: localNow.month, day: localNow.day });
  while (!weekday(deadlineDay) || departureAt(deadlineDay) <= nowMs) deadlineDay += DAY_MS;
  let startDay = deadlineDay - DAY_MS;
  while (!weekday(startDay)) startDay -= DAY_MS;
  const dateId = new Date(deadlineDay).toISOString().slice(0, 10);
  return {
    windowId: `${dateId}@07:00[${timezone}]`,
    windowStartMs: departureAt(startDay), deadlineMs: departureAt(deadlineDay),
  };
}
