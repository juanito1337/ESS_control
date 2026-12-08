import assert from 'node:assert/strict';
import test from 'node:test';
import { planAutoSlots, autoBudgetA, validAutoConfig } from '../src/tesla-auto/planner.mjs';

const hour = 3_600_000;
const tariff = { fetchedAtMs: 0, intervalMinutes: 60, coverageEndMs: 3 * hour,
  intervals: [0.6, -0.1, 0.3].map((price, i) => ({ startMs: i * hour, endMs: (i + 1) * hour, totalEurPerKwh: price })) };
const config = { enabled: true, commissioningConfirmed: true, independentStopConfirmed: true,
  testControllerDisabled: true, gridLimitW: 12000, phaseLimitsA: [25,25,25], maxCurrentA: 16, maxPowerW: 11000 };
const values = { gridPower: 4000, gridL1: 4, gridL2: 6, gridL3: 3, evCurrent: 0, evPower: 0, maxCurrent: 16 };

test('allocates cheapest published energy first and identifies the above-wish share and partial window', () => {
  const plan = planAutoSlots(tariff, 0, 3 * hour, 12, 10, 0.2);
  assert.equal(plan.nextStartMs, hour);
  assert.equal(plan.nextEndMs, 2 * hour);
  assert.equal(plan.plannedKwh, 12);
  assert.ok(Math.abs(plan.aboveWishKwh - 5.1) < 1e-9);
  const partial = planAutoSlots(tariff, 0, hour, 10, 10, 0.1);
  assert.ok(Math.abs(partial.missingKwh - 3.1) < 1e-9);
  assert.equal(partial.aboveWishKwh, 6.9);
});

test('rejects incomplete interior, end, malformed or expired/future price sources', () => {
  for (const broken of [{...tariff, intervals: tariff.intervals.filter((_, i) => i !== 1)},
    {...tariff, coverageEndMs: 2 * hour}, {...tariff, fetchedAtMs: 1},
    {...tariff, intervals: [{...tariff.intervals[0], totalEurPerKwh: NaN}, ...tariff.intervals.slice(1)]}]) {
    assert.equal(planAutoSlots(broken, 0, 3 * hour, 5, 10, 0.3).plannedKwh, 0);
  }
  assert.equal(planAutoSlots(tariff, 600_000, hour, 5, 10, 0.3).reason, 'PRICE_UNAVAILABLE');
});

test('requires four explicit commissioning gates and bounds grid, phase, EVSE current and power', () => {
  for (const key of ['enabled','commissioningConfirmed','independentStopConfirmed','testControllerDisabled']) {
    assert.equal(validAutoConfig({...config, [key]: false}), false);
  }
  assert.equal(validAutoConfig({...config, gridLimitW: 14001}), false);
  assert.equal(validAutoConfig({...config, phaseLimitsA: [30,null,30]}), false);
  assert.equal(autoBudgetA(config, values, 0), 10);
  assert.equal(autoBudgetA(config, {...values, gridL3: -21}, 0), 0);
  assert.equal(autoBudgetA(config, {...values, maxCurrent: 7}, 0), 7);
  assert.equal(autoBudgetA({...config, maxPowerW: 6000}, values, 0), 7);
});

test('chronological cycles and cost describe two disjoint tariff intervals, including negative prices', () => {
  const prices = {...tariff, intervals:tariff.intervals.map((slot, i) => ({...slot,totalEurPerKwh:[-0.10,0.7,0.4][i]}))};
  const plan = planAutoSlots(prices, 0, 3 * hour, 10.35, 10, 0.2);
  assert.equal(plan.cycles.length, 2);
  assert.deepEqual(plan.cycles[0], {startMs:0,endMs:hour,currentA:10,powerW:6900,energyKwh:6.9,
    priceEurPerKwh:-0.10,aboveWishPrice:false});
  assert.equal(plan.cycles[1].startMs,2*hour); assert.equal(plan.cycles[1].endMs,2.5*hour);
  assert.equal(plan.cycles[1].aboveWishPrice,true); assert.equal(plan.nextPriceEurPerKwh,-0.1);
  assert.ok(Math.abs(plan.plannedCostEur-0.69)<1e-9);
});

test('inconsistent EV power cannot credit house phases with more current than the EV actually draws', () => {
  const tight={...config,phaseLimitsA:[24,24,24]};
  const inconsistent={...values,evPower:5000,evCurrent:6,gridL1:24,gridL2:24,gridL3:24};
  assert.equal(autoBudgetA(tight,inconsistent,6),6);
});
