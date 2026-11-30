import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../app/treasury.js';

const example = {
  startDate: '2026-11-30',
  horizonDays: 90,
  openingCash: 25_000_000,
  buffer: 8_000_000,
  cashflows: [{ date: '2026-12-01', amount: -7_000_000 }],
  bank: { annualYieldPct: 2.5, annualFeePct: 0.05, fixedFee: 1_000, redemptionLagDays: 0 },
  tokenized: { annualYieldPct: 2.7, annualFeePct: 0.2, fixedFee: 1_500, redemptionLagDays: 2 }
};

test('compares net proceeds on the same deployable EUR amount and actual 365-day basis', () => {
  const result = analyze(example);
  assert.equal(result.deployableCash, 10_000_000);
  assert.equal(result.lowBalance, 18_000_000);
  assert.equal(result.lowDate, '2026-12-01');
  assert.equal(result.lowAtOpening, false);
  assert.equal(result.maturityDate, '2027-02-28');
  assert.equal(result.bank.availableDate, '2027-02-28');
  assert.equal(result.bank.proceeds, 59_410.96);
  assert.equal(result.tokenized.availableDate, '2027-03-02');
  assert.equal(result.tokenized.proceeds, 60_143.84);
  assert.equal(result.difference, 732.88);
});

test('preserves opening balance and uses chronological, same-day cashflow totals', () => {
  const result = analyze({
    ...example,
    horizonDays: 2,
    openingCash: 100,
    buffer: 20,
    cashflows: [
      { date: '2026-12-02', amount: 100 },
      { date: '2026-11-30', amount: 30 },
      { date: '2026-12-01', amount: 0.1 },
      { date: '2026-12-01', amount: 0.2 },
      { date: '2026-12-01', amount: -40 }
    ]
  });

  assert.equal(result.deployableCash, 70.3);
  assert.deepEqual(result.forecast, [
    { date: '2026-11-30', netCashflow: 30, balance: 130 },
    { date: '2026-12-01', netCashflow: -39.7, balance: 90.3 },
    { date: '2026-12-02', netCashflow: 100, balance: 190.3 }
  ]);

  const openingIsLow = analyze({ ...example, cashflows: [{ date: example.startDate, amount: 100 }] });
  assert.equal(openingIsLow.lowBalance, example.openingCash);
  assert.equal(openingIsLow.lowAtOpening, true);
  assert.equal(openingIsLow.lowDate, example.startDate);
});

test('reports buffer shortfall and does not charge instrument fees if nothing is deployed', () => {
  const result = analyze({ ...example, openingCash: 4_000_000 });
  assert.equal(result.deployableCash, 0);
  assert.equal(result.lowBalance, -3_000_000);
  assert.equal(result.shortfall, 11_000_000);
  assert.equal(result.bank.proceeds, 0);
  assert.equal(result.tokenized.proceeds, 0);
});

test('measures the incremental buffer gap during redemption and ignores flows beyond comparison', () => {
  const result = analyze({
    ...example,
    horizonDays: 2,
    openingCash: 100,
    buffer: 40,
    cashflows: [
      { date: '2026-12-03', amount: -20 },
      { date: '2026-12-04', amount: -100 }
    ],
    tokenized: { ...example.tokenized, redemptionLagDays: 2 }
  });

  assert.equal(result.maturityDate, '2026-12-02');
  assert.equal(result.deployableCash, 60);
  assert.equal(result.bank.liquidityAtRisk, 0);
  assert.equal(result.tokenized.liquidityAtRisk, 20);
  assert.equal(result.tokenized.liquidityRiskDate, '2026-12-03');
  assert.equal(result.tokenized.availableDate, '2026-12-04');
  assert.equal(result.ignoredCashflowCount, 0);

  const afterLastDate = analyze({
    ...example, cashflows: [{ date: '2027-03-03', amount: -10_000_000 }]
  });
  assert.equal(afterLastDate.ignoredCashflowCount, 1);
});

test('keeps negative yields and validates inputs including invalid calendar dates', () => {
  assert.ok(analyze({ ...example, bank: { ...example.bank, annualYieldPct: -0.5 } }).bank.proceeds < 0);
  assert.throws(() => analyze({ ...example, startDate: '2026-02-29' }), RangeError);
  assert.throws(() => analyze({ ...example, horizonDays: 366 }), RangeError);
  assert.throws(() => analyze({ ...example, buffer: 9.001 }), RangeError);
  assert.throws(() => analyze({ ...example, openingCash: '100' }), RangeError);
  assert.throws(() => analyze({ ...example, cashflows: [{ date: '2026-11-29', amount: -20 }] }), RangeError);
  assert.throws(() => analyze({ ...example, tokenized: { ...example.tokenized, redemptionLagDays: 1.5 } }), RangeError);
});

test('rounds half cents symmetrically on the final proceeds', () => {
  const result = analyze({
    ...example,
    horizonDays: 365,
    openingCash: 1,
    buffer: 0,
    cashflows: [],
    bank: { annualYieldPct: -0.5, annualFeePct: 0, fixedFee: 0 },
    tokenized: { annualYieldPct: 0.5, annualFeePct: 0, fixedFee: 0 }
  });
  assert.equal(result.bank.proceeds, -0.01);
  assert.equal(result.tokenized.proceeds, 0.01);
  assert.equal(result.difference, 0.02);
});
