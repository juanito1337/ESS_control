/* Home Assistant dashboard card for the passive ESS Shadow forecast. */
const DEFAULT_ENTITY = 'sensor.ess_shadow_status';
const BERLIN = { timeZone: 'Europe/Berlin' };
const HOUR = 3_600_000;
const dayFormat = new Intl.DateTimeFormat('de-DE', {
  ...BERLIN, year: 'numeric', month: '2-digit', day: '2-digit',
});
const clockFormat = new Intl.DateTimeFormat('de-DE', {
  ...BERLIN, hour: '2-digit', minute: '2-digit',
});
const offsetFormat = new Intl.DateTimeFormat('de-DE', {
  ...BERLIN, hour: '2-digit', minute: '2-digit', timeZoneName: 'shortOffset',
});
const slotDateFormat = new Intl.DateTimeFormat('de-DE', {
  ...BERLIN, day: 'numeric', month: 'short',
});
const whole = new Intl.NumberFormat('de-DE', { maximumFractionDigits: 0 });
const amount = new Intl.NumberFormat('de-DE', { maximumFractionDigits: 2 });
const cents = new Intl.NumberFormat('de-DE', { minimumFractionDigits: 1, maximumFractionDigits: 2 });
const limits = new Set(['READY', 'PARTIAL', 'TARGET_REACHED', 'NO_CHEAP_WINDOW']);
const houseStates = {
  READY: 'Ziel im veröffentlichten Tarif erreichbar',
  PARTIAL: 'Ziel nur teilweise erreichbar',
  TARGET_REACHED: 'Ziel bereits erreicht',
  NO_CHEAP_WINDOW: 'Kein Tarifintervall innerhalb der Preisgrenze',
  MODEL_REQUIRED: 'Akkukapazität, Ladeleistung oder Wirkungsgrad fehlt',
  INPUT_UNAVAILABLE: 'Hausakku-Prognose vorübergehend nicht verfügbar',
};

const finite = value => typeof value === 'number' && Number.isFinite(value);
const soc = value => finite(value) && value >= 0 && value <= 100;
const stamp = value => typeof value === 'string' &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(value)
  ? Date.parse(value) : NaN;
const fresh = (time, now, seconds) => time <= now && now - time <= seconds * 1000;
const format = (value, unit) => finite(value) ? `${amount.format(value)} ${unit}` : '—';
const formatPrice = value => finite(value) ? `${cents.format(value * 100)} ct/kWh` : '—';

function calendarDate(value) {
  const parts = Object.fromEntries(dayFormat.formatToParts(value).map(({ type, value }) => [type, value]));
  return Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day));
}

function berlinMidnight(date) {
  const noon = date + 12 * HOUR;
  // Berlin's DST switch is after midnight. Use the offset just after this midnight,
  // before any early-morning change, and verify the local date.
  for (const hours of [1, 2]) {
    const candidate = date - hours * HOUR;
    if (calendarDate(candidate) === date && clockFormat.format(candidate) === '00:00') return candidate;
  }
  return noon;
}

function priceSlots(attrs, observed, now) {
  const horizon = attrs.price_horizon ?? {};
  const start = stamp(horizon.start);
  const expires = stamp(horizon.valid_until);
  const step = horizon.interval_minutes * 60_000;
  const prices = horizon.prices;
  if (![15, 60].includes(horizon.interval_minutes) || !Array.isArray(prices) ||
      prices.length > (horizon.interval_minutes === 15 ? 196 : 49) || !prices.every(finite) ||
      !(observed < start && start <= observed + step && now < expires &&
        expires <= observed + 600_000 && expires <= start + prices.length * step)) return [];
  const slots = prices.map((price, index) => ({ start: start + index * step, end: start + (index + 1) * step, price }));
  if (finite(attrs.current_price_eur_per_kwh) && now < start) {
    slots.unshift({ start: start - step, end: start, price: attrs.current_price_eur_per_kwh, current: true });
  }
  return slots.filter(slot => now < slot.end);
}

function intervals(rows, now, maximumEnd = Infinity) {
  if (!Array.isArray(rows) || rows.length > 196) return [];
  return rows.map(row => {
    const start = stamp(row?.start);
    const end = Math.min(stamp(row?.end), maximumEnd);
    return { ...row, start, end };
  }).filter(row => row.end > Math.max(row.start, now)).sort((a, b) => a.start - b.start);
}

function intersect(rows, start, end) {
  return rows.filter(row => row.start < end && start < row.end).map(row => ({
    ...row, chartStart: Math.max(row.start, start), chartEnd: Math.min(row.end, end),
  }));
}

export function forecastModel(entity, now = Date.now()) {
  const attrs = entity?.attributes ?? {};
  const observed = stamp(attrs.observed_at);
  const online = attrs.schema_version === 1 && entity?.state === attrs.observed_at && fresh(observed, now, 30);
  const priceFresh = online && finite(attrs.price_age_s) && attrs.price_age_s >= 0 &&
    attrs.price_age_s * 1000 + now - observed <= 600_000;
  const prices = priceFresh ? priceSlots(attrs, observed, now) : [];
  const house = online ? attrs.house_battery_forecast ?? {} : {};
  const houseState = Object.hasOwn(houseStates, house.state) ? house.state : null;
  const houseFresh = fresh(stamp(house.observed_at), now, 30);
  const tariffExpiry = Object.hasOwn(house, 'tariff_valid_until') ? house.tariff_valid_until : house.valid_until;
  const houseTariffValid = houseFresh && now < stamp(tariffExpiry) && finite(house.max_price_eur_per_kwh);
  const modelTimeValid = houseFresh && now < stamp(house.valid_until);
  const modelValid = houseTariffValid && modelTimeValid && limits.has(houseState) &&
    soc(house.start_soc) && soc(house.target_soc);
  const cycles = modelValid ? intervals(house.cycles, now).filter(row =>
    soc(row.soc_from) && soc(row.soc_to) && row.soc_from <= row.soc_to && finite(row.energy_kwh) &&
    row.energy_kwh > 0 && finite(row.price_eur_per_kwh)) : [];
  const cheap = houseTariffValid ? intervals(house.cheap_windows, now) : [];
  const dynamicEss = online ? attrs.dynamic_ess ?? {} : {};
  const dynamic = dynamicEss.state === 'ACTIVE' && fresh(stamp(dynamicEss.observed_at), now, 120) &&
    now < stamp(dynamicEss.coverage_end)
    ? intervals(dynamicEss.slots, now, stamp(dynamicEss.coverage_end)).filter(row => soc(row.target_soc))
    : [];
  const ev = online ? attrs.ev_fallback_preview ?? {} : {};
  const tesla = ['BELOW_CAP', 'FALLBACK', 'PARTIAL'].includes(ev.state) && now < stamp(ev.valid_until)
    ? intervals(ev.cycles, now).filter(row => finite(row.energy_kwh) && row.energy_kwh > 0)
    : [];
  const firstDate = calendarDate(now);

  return {
    current: priceFresh && finite(attrs.current_price_eur_per_kwh) ? attrs.current_price_eur_per_kwh : null,
    houseState: houseFresh ? houseState : null,
    houseTariffValid, modelTimeValid, modelValid, house: houseFresh ? house : {}, cycles, now,
    days: [0, 1].map(offset => {
      const date = firstDate + offset * 24 * HOUR;
      const start = berlinMidnight(date);
      const end = berlinMidnight(date + 24 * HOUR);
      const atDay = rows => intersect(rows, start, end);
      return { start, end, prices: atDay(prices), cycles: atDay(cycles),
        cheap: atDay(cheap), dynamic: atDay(dynamic), tesla: atDay(tesla) };
    }),
  };
}

const STYLES = `
:host {
  display: block;
  min-width: 0;
  --price: #3569ce;
  --accu: #078b80;
  --dess: #ac6106;
  --tesla: #9057cf;
  --faint: color-mix(in srgb, var(--primary-text-color, #202a38) 12%, transparent);
  --outline: var(--divider-color, #dfe6ec);
}
ha-card { display: block; box-sizing: border-box; overflow: hidden; color: var(--primary-text-color, #202a38);
  background: var(--ha-card-background, var(--card-background-color, #fff)); }
article { padding: 20px; background: linear-gradient(125deg, color-mix(in srgb, var(--accu) 5%, transparent), transparent 46%); }
header { display: flex; justify-content: space-between; gap: 12px; flex-wrap: wrap; align-items: center; }
h2 { font-size: 22px; font-weight: 650; line-height: 1.25; margin: 0; }
h3 { font-size: 13px; font-weight: 650; margin: 5px 0 4px; }
p { margin: 0; }
.tabs { display: flex; padding: 3px; gap: 2px; background: var(--faint); border-radius: 11px; }
button { cursor: pointer; border: 0; border-radius: 8px; background: transparent; padding: 7px 11px; font: inherit; font-size: 13px; color: inherit; }
button[aria-selected=true] { background: var(--card-background-color, #fff); font-weight: 650; box-shadow: 0 1px 3px #0002; }
button span { color: var(--secondary-text-color, #536071); font-size: 11px; margin-left: 4px; }
button:focus-visible, input:focus-visible { outline: 2px solid var(--primary-color, #1773b0); outline-offset: 2px; }
.metrics { display: grid; grid-template-columns: repeat(auto-fit, minmax(127px, 1fr)); gap: 8px; margin: 17px 0 10px; }
.metric { border: 1px solid var(--outline); border-radius: 10px; padding: 8px 10px; min-width: 0; }
.metric span { display: block; color: var(--secondary-text-color, #536071); font-size: 11px; margin-bottom: 3px; }
.metric strong { font-size: 15px; font-variant-numeric: tabular-nums; }
.note { color: var(--secondary-text-color, #536071); font-size: 12px; line-height: 1.4; }
.charts { border: 1px solid var(--outline); border-radius: 12px; padding: 6px 10px 9px; margin: 14px 0 10px; }
.axes { display: grid; grid-template-columns: 39px minmax(0, 1fr); align-items: stretch; }
.scale { position: relative; font-size: 10px; font-variant-numeric: tabular-nums; color: var(--secondary-text-color, #536071); }
.scale span { position: absolute; right: 5px; transform: translateY(-50%); white-space: nowrap; }
svg { display: block; width: 100%; height: 100%; min-width: 0; min-height: 0; }
svg line, svg path { vector-effect: non-scaling-stroke; }
.price-chart, .soc-chart { grid-template-rows: minmax(0, 1fr); }
.price-chart { height: 99px; }
.soc-chart { height: 84px; }
.axis-times { position: relative; height: 19px; font-size: 10px; color: var(--secondary-text-color, #536071); font-variant-numeric: tabular-nums; }
.axis-times span { position: absolute; transform: translateX(-50%); white-space: nowrap; }
.axis-times span:first-child { transform: none; }
.axis-times span:last-child { transform: translateX(-100%); }
.axis-times span:nth-child(even) { display: var(--ess-tick-visibility, initial); }
.legend { list-style: none; display: flex; flex-wrap: wrap; gap: 4px 15px; padding: 0; margin: 7px 0 0; font-size: 11px; color: var(--secondary-text-color, #536071); }
.legend li { display: flex; gap: 5px; align-items: center; }
.swatch { display: inline-block; box-sizing: border-box; width: 15px; height: 7px; border-radius: 2px; background: var(--key); }
.swatch.line { height: 0; border-top: 2px solid var(--key); background: none; }
.swatch.dashed { border-top-style: dashed; }
.empty { background: var(--faint); border-radius: 10px; margin-top: 14px; padding: 15px; font-size: 13px; }
label { display: grid; grid-template-columns: max-content minmax(0, 1fr); align-items: center; gap: 10px; font-size: 12px; margin-top: 13px; }
input { width: 100%; margin: 0; accent-color: var(--price); }
output { display: block; min-height: 1.5em; margin-top: 4px; font-size: 12px; font-variant-numeric: tabular-nums; color: var(--secondary-text-color, #536071); }
:host { container-type: inline-size; }
@container (max-width: 430px) { article { padding: 14px; --ess-tick-visibility: none; } .tabs { width: fit-content; } }
@media (prefers-color-scheme: dark) {
  :host { --price: #719eff; --accu: #42cfbd; --dess: #e4aa61; --tesla: #b997f1; }
}
`;

const bound = (value, min, max) => Math.max(min, Math.min(max, value));

function level(model, instant) {
  let value = model.house.start_soc;
  for (const row of model.cycles) {
    if (instant < row.start) break;
    if (instant < row.end) return row.soc_from + (row.soc_to - row.soc_from) * (instant - row.start) / (row.end - row.start);
    value = row.soc_to;
  }
  return value;
}

function chart(model, day) {
  const segments = [...day.prices, ...day.dynamic, ...day.tesla, ...day.cycles, ...day.cheap];
  if (!segments.length) return '';
  const minTime = Math.min(...segments.map(row => row.chartStart));
  const maxTime = Math.max(...segments.map(row => row.chartEnd));
  const range = maxTime - minTime;
  if (range <= 0) return '';
  const x = value => ((value - minTime) / range * 100).toFixed(3);
  const priceValues = day.prices.map(row => row.price);
  if (model.houseTariffValid && day.prices.length) priceValues.push(model.house.max_price_eur_per_kwh);
  const scaleMin = Math.min(0, ...priceValues);
  const scaleMax = Math.max(scaleMin + 0.05, ...priceValues);
  const labelY = value => (5 + value * 90).toFixed(2);
  const p = value => labelY((scaleMax - value) / (scaleMax - scaleMin));
  const s = value => labelY((100 - value) / 100);
  const line = (x1, x2, y1, y2, color, width = 1, dash = '') =>
    `<line x1="${x1}" x2="${x2}" y1="${y1}" y2="${y2}" stroke="${color}" stroke-width="${width}" ${dash ? `stroke-dasharray="${dash}"` : ''}/>`;
  const grid = [5, 50, 95].map(y => line(0, 100, y, y, 'var(--faint)')).join('');
  const mark = (segments, y, height, color, opacity) => segments.map(row => {
    const left = x(row.chartStart);
    return `<rect x="${left}" y="${y}" width="${Number(x(row.chartEnd)) - Number(left)}" height="${height}" fill="${color}" opacity="${opacity}"/>`;
  }).join('');
  const priceLine = day.prices.map((row, i, all) => {
    const previous = all[i - 1];
    const left = x(row.chartStart), right = x(row.chartEnd), y = p(row.price);
    const vertical = previous?.chartEnd === row.chartStart ? line(left, left, p(previous.price), y, 'var(--price)', 2) : '';
    return vertical + line(left, right, y, y, 'var(--price)', 2);
  }).join('');
  const firstProjected = Math.max(model.now, minTime);
  const points = [...new Set([firstProjected, ...day.cycles.flatMap(row => [row.chartStart, row.chartEnd]), maxTime])]
    .filter(instant => instant >= firstProjected).sort((a, b) => a - b);
  const socPath = model.modelValid && points.length > 1
    ? points.map((instant, i) => `${i ? 'L' : 'M'} ${x(instant)} ${s(level(model, instant))}`).join(' ') : '';
  const cap = day.prices.length && model.houseTariffValid
    ? line(0, 100, p(model.house.max_price_eur_per_kwh), p(model.house.max_price_eur_per_kwh), 'var(--accu)', 1.5, '4 4') : '';
  const target = model.modelValid
    ? line(0, 100, s(model.house.target_soc), s(model.house.target_soc), 'var(--accu)', 1, '3 4') : '';
  const dess = day.dynamic.map(row => line(x(row.chartStart), x(row.chartEnd), s(row.target_soc), s(row.target_soc), 'var(--dess)', 3, '4 4')).join('');
  const chartOpen = '<svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">';
  const price = chartOpen + grid + mark(day.cheap, 5, 90, 'var(--accu)', '.11') + cap + priceLine +
    `<line class="cursor" y1="5" y2="95" stroke="var(--secondary-text-color, #536071)" stroke-dasharray="2 3"/></svg>`;
  const battery = chartOpen + grid + mark(day.cycles, 5, 90, 'var(--accu)', '.18') +
    mark(day.tesla, 89, 6, 'var(--tesla)', '.95') + target + dess +
    (socPath ? `<path d="${socPath}" fill="none" stroke="var(--accu)" stroke-width="2.5"/>` : '') + '</svg>';
  const ticks = range < 3 * HOUR ? 2 : 4;
  const marks = Array.from({ length: ticks + 1 }, (_, i) => {
    const time = minTime + i * range / ticks;
    return `<span style="left:${i / ticks * 100}%">${clockFormat.format(time)}</span>`;
  }).join('');
  const scale = labels => labels.map((label, i) => `<span style="top:${5 + i * 45}%">${label}</span>`).join('');
  return {
    minTime, range, x,
    html: `<div class="charts">
      <h3>${day.prices.length ? 'Tibber · ct/kWh' : 'Tibber · keine Preise veröffentlicht'}</h3>
      <div class="axes price-chart"><div class="scale">${scale([scaleMax, (scaleMin + scaleMax) / 2, scaleMin].map(value => whole.format(value * 100)))}</div>${price}</div>
      <h3>Ladestand · %</h3>
      <div class="axes soc-chart"><div class="scale">${scale([100, 50, 0])}</div>${battery}</div>
      <div class="axes"><span></span><div class="axis-times">${marks}</div></div>
    </div>`,
  };
}

function key(label, color, style = '') {
  return `<li><i class="swatch ${style}" style="--key: ${color}"></i>${label}</li>`;
}

function cardMarkup(model, day, graph, selected) {
  const { house } = model;
  const legend = [
    ...(day.prices.length ? [key('Tibber', 'var(--price)', 'line')] : []),
    ...(model.houseTariffValid && day.prices.length ? [key(model.modelValid ? 'Preisgrenze / Ziel-SoC' : 'Preisgrenze', 'var(--accu)', 'line dashed')] : []),
    ...(model.modelValid ? [key('Hausakku-Schätzung', 'var(--accu)', 'line')] : []),
    ...(day.cheap.length ? [key('Preis passt', 'color-mix(in srgb, var(--accu) 22%, transparent)')] : []),
    ...(day.cycles.length ? [key('Hausakku ausgewählt', 'color-mix(in srgb, var(--accu) 55%, transparent)')] : []),
    ...(day.dynamic.length ? [key('Victron-Ziel-SoC', 'var(--dess)', 'line dashed')] : []),
    ...(day.tesla.length ? [key('Tesla-Ladevorschlag', 'var(--tesla)')] : []),
  ];
  const targetAt = model.modelValid ? stamp(house.target_at) : NaN;
  const houseSummary = limits.has(model.houseState) && !model.modelValid
    ? 'Hausakku-Schätzung abgelaufen'
    : model.houseState ? houseStates[model.houseState] : 'Warte auf aktuelle Hausakku-Prognose';
  const metric = (label, value) => `<div class="metric"><span>${label}</span><strong>${value}</strong></div>`;
  return `<style>${STYLES}</style><ha-card><article>
    <header>
      <h2>Ladeprognose</h2>
      <div class="tabs" role="tablist" aria-label="Tag auswählen">
        ${model.days.map((value, i) => `<button type="button" role="tab" data-day="${i}" aria-selected="${i === selected}" aria-controls="forecast-panel">${i ? 'Morgen' : 'Heute'}<span>${slotDateFormat.format(value.start)}</span></button>`).join('')}
      </div>
    </header>
    <div id="forecast-panel" role="tabpanel">
      <div class="metrics">
        ${metric('Tibber aktuell', formatPrice(model.current))}
        ${metric('Hausakku-Preisgrenze', formatPrice(house.max_price_eur_per_kwh))}
        ${metric('Hausakku → Ziel', model.modelTimeValid && soc(house.start_soc) && soc(house.target_soc) ? `${amount.format(house.start_soc)} → ${amount.format(house.target_soc)} %` : '—')}
        ${metric('Ziel rechnerisch', Number.isFinite(targetAt) ? `${slotDateFormat.format(targetAt)}, ${clockFormat.format(targetAt)}` : model.modelValid ? format(house.planned_kwh, 'kWh geplant') : '—')}
      </div>
      <p class="note">${houseSummary}. Hausakku und Tesla als Vorschau · Uhrzeiten für Berlin.</p>
      ${graph ? graph.html : `<p class="empty">${selected ? 'Für morgen sind keine aktuellen Tarif- oder Planintervalle verfügbar.' : 'Für heute sind keine aktuellen Tarif- oder Planintervalle verfügbar.'}</p>`}
      ${legend.length && graph ? `<ul class="legend">${legend.join('')}</ul>` : ''}
      ${day.prices.length ? `<label>Tarifintervall <input type="range" min="0" max="${day.prices.length - 1}" value="0"/></label><output></output>` : ''}
    </div>
  </article></ha-card>`;
}

function updateDetails(root, day, graph, index) {
  const row = day.prices[index];
  if (!row) return;
  const mid = (row.chartStart + row.chartEnd) / 2;
  const cursor = root.querySelector('.cursor');
  cursor.setAttribute('x1', graph.x(mid));
  cursor.setAttribute('x2', graph.x(mid));
  const overlaps = (item) => item.start < row.end && row.start < item.end;
  const firstCycle = day.cycles.find(overlaps);
  const lastCycle = day.cycles.findLast(overlaps);
  const hints = [
    day.cheap.some(overlaps) ? 'Preis passt' : '',
    firstCycle ? `Hausakku ${amount.format(firstCycle.soc_from)} → ${amount.format(lastCycle.soc_to)} %` : '',
    day.tesla.some(overlaps) ? 'Tesla-Ladevorschlag' : '',
  ].filter(Boolean);
  const message = [`${offsetFormat.format(row.start)} – ${offsetFormat.format(row.end)}`, formatPrice(row.price), ...hints].join(' · ');
  root.querySelector('output').textContent = message;
  root.querySelector('input').setAttribute('aria-valuetext', message);
}

export class EssChargeForecast extends (globalThis.HTMLElement ?? class {}) {
  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    this.entityId = DEFAULT_ENTITY;
    this.selected = 0;
    this.index = 0;
  }

  setConfig(config) {
    if (config.entity && !/^sensor\.[a-z0-9_]+$/.test(config.entity)) {
      throw new Error('Bitte eine Status-Entität vom Typ sensor angeben.');
    }
    this.entityId = config.entity || DEFAULT_ENTITY;
    this.render();
  }

  set hass(hass) {
    this.homeAssistant = hass;
    const entity = hass?.states?.[this.entityId];
    if (entity !== this.entity) this.render();
  }

  connectedCallback() {
    this.render();
    this.refresh = setInterval(() => this.render(), 15_000);
  }

  disconnectedCallback() {
    clearInterval(this.refresh);
  }

  getCardSize() { return 6; }
  getGridOptions() { return { columns: 'full', rows: 'auto', min_rows: 6 }; }
  static getStubConfig() { return { entity: DEFAULT_ENTITY }; }

  render() {
    this.entity = this.homeAssistant?.states?.[this.entityId];
    const model = forecastModel(this.entity);
    const day = model.days[this.selected];
    const graph = chart(model, day);
    const root = this.shadowRoot;
    const active = root.activeElement;
    const wasSlider = active?.tagName === 'INPUT';
    const tabDay = active?.dataset.day;
    root.innerHTML = cardMarkup(model, day, graph, this.selected);
    const tabs = [...root.querySelectorAll('[data-day]')];
    const showDay = (index, focus = false) => {
      this.selected = index;
      this.index = 0;
      this.render();
      if (focus) root.querySelector(`[data-day="${index}"]`).focus();
    };
    tabs.forEach((button, index) => {
      button.tabIndex = index === this.selected ? 0 : -1;
      button.addEventListener('click', () => showDay(index));
      button.addEventListener('keydown', event => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        showDay(event.key === 'Home' ? 0 : event.key === 'End' ? 1 : 1 - index, true);
      });
    });
    if (tabDay !== undefined) tabs[Number(tabDay)].focus();
    if (!day.prices.length || !graph) return;
    const slider = root.querySelector('input');
    const selectSlot = index => {
      this.index = bound(index, 0, day.prices.length - 1);
      slider.value = String(this.index);
      updateDetails(root, day, graph, this.index);
    };
    selectSlot(this.index);
    if (wasSlider) slider.focus();
    slider.addEventListener('input', () => selectSlot(Number(slider.value)));
    const svg = root.querySelector('.price-chart svg');
    svg.addEventListener('pointermove', event => {
      const rect = svg.getBoundingClientRect();
      if (!rect.width) return;
      const time = graph.minTime + (event.clientX - rect.left) / rect.width * graph.range;
      const index = day.prices.findIndex(row => row.chartStart <= time && time < row.chartEnd);
      if (index >= 0 && index !== this.index) selectSlot(index);
    });
  }
}

if (globalThis.customElements && !customElements.get('ess-charge-forecast')) {
  customElements.define('ess-charge-forecast', EssChargeForecast);
  window.customCards = window.customCards || [];
  window.customCards.push({
    type: 'ess-charge-forecast', name: 'ESS-Ladeprognose',
    description: 'Tibber, Hausakku, Dynamic ESS und Tesla als gemeinsamer Zeitverlauf.',
  });
}
