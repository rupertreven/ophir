const DAY_MS = 86_400_000;
const DAYS_PER_YEAR = 365;
const RATE_SCALE = 10_000;
const MAX_FLOW_ROWS = 2_500;
const MAX_AMOUNT = 10_000_000_000;
const MAX_LAG_DAYS = 30;
const LAST_CALENDAR_DAY = Date.parse('9999-12-31T00:00:00Z') / DAY_MS;

function requireRecord(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(label + ' ontbreekt of heeft een ongeldige structuur.');
  }
}

function scaledNumber(value, { label, min, max, scale, decimals }) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new RangeError(label + ' moet een getal tussen ' + min + ' en ' + max + ' zijn.');
  }

  const scaled = Math.round(value * scale);
  if (scaled / scale !== value) {
    throw new RangeError(label + ' mag maximaal ' + decimals + ' decimalen hebben.');
  }

  return scaled || 0;
}

function cents(value, label, { allowNegative = false } = {}) {
  return scaledNumber(value, {
    label,
    min: allowNegative ? -MAX_AMOUNT : 0,
    max: MAX_AMOUNT,
    scale: 100,
    decimals: 2
  });
}

function annualRate(value, label, min) {
  return scaledNumber(value, { label, min, max: 100, scale: RATE_SCALE, decimals: 4 });
}

function integerDays(value, label, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(label + ' moet een geheel aantal dagen tussen ' + min + ' en ' + max + ' zijn.');
  }
  return value;
}

function isoDate(day) {
  return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

function epochDay(value, label) {
  if (typeof value === 'string' && /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(value)) {
    const day = Date.parse(value + 'T00:00:00Z') / DAY_MS;
    if (Number.isInteger(day) && isoDate(day) === value) return day;
  }

  throw new RangeError(label + ' moet een geldige datum in het formaat JJJJ-MM-DD zijn.');
}

function scenarioRates(input, label) {
  requireRecord(input, label);
  return {
    annualYield: annualRate(input.annualYieldPct, label + ', brutorendement', -100),
    annualFee: annualRate(input.annualFeePct, label + ', jaarlijkse kosten', 0),
    fixedFee: cents(input.fixedFee, label + ', vaste kosten'),
    lag: integerDays(input.redemptionLagDays === undefined ? 0 : input.redemptionLagDays,
      label + ', afwikkeltermijn', 0, MAX_LAG_DAYS)
  };
}

function aggregateForecast(cashflows, firstDay, lastDay) {
  if (!Array.isArray(cashflows) || cashflows.length > MAX_FLOW_ROWS) {
    throw new RangeError('Gebruik een lijst met maximaal ' + MAX_FLOW_ROWS + ' kasstromen.');
  }

  const byDay = new Map();
  let ignoredCashflowCount = 0;
  for (const [index, row] of cashflows.entries()) {
    const label = 'Kasstroom ' + (index + 1);
    requireRecord(row, label);
    const day = epochDay(row.date, label + ', datum');
    const amount = cents(row.amount, label + ', bedrag', { allowNegative: true });

    if (day < firstDay) {
      throw new RangeError(label + ' valt vóór de startdatum.');
    }
    if (day > lastDay) {
      ignoredCashflowCount++;
      continue;
    }
    byDay.set(day, (byDay.get(day) ?? 0) + amount);
  }

  return { byDay, ignoredCashflowCount };
}

function periodProceeds(deployed, term, rates) {
  if (deployed === 0) return 0;

  // Work in whole cents and round the period return once, with halves away from zero.
  const numerator = BigInt(deployed) * BigInt(term) * BigInt(rates.annualYield - rates.annualFee);
  const denominator = BigInt(DAYS_PER_YEAR * RATE_SCALE * 100);
  const magnitude = numerator < 0n ? -numerator : numerator;
  const rounded = Number((magnitude + denominator / 2n) / denominator);
  return (numerator < 0n ? -rounded : rounded) - rates.fixedFee;
}

function scenarioOutcome(rates, deployed, term, maturity, balances, buffer) {
  const availableDay = maturity + rates.lag;
  let risk = 0;
  let riskDay = null;
  // Redemption is initiated on maturity and only releases the principal on the availability date.
  for (let day = maturity + 1; day < availableDay; day++) {
    const balance = balances.get(day);
    const normalShortfall = Math.max(0, buffer - balance);
    const investedShortfall = Math.max(0, buffer - (balance - deployed));
    const additionalShortfall = investedShortfall - normalShortfall;
    if (additionalShortfall > risk) {
      risk = additionalShortfall;
      riskDay = day;
    }
  }

  return {
    proceedsCents: periodProceeds(deployed, term, rates),
    liquidityAtRisk: risk / 100,
    liquidityRiskDate: riskDay === null ? null : isoDate(riskDay),
    availableDate: isoDate(availableDay)
  };
}

function formatScenario({ proceedsCents, ...scenario }) {
  return { ...scenario, proceeds: proceedsCents / 100 };
}

// Compare equal deployments over a single EUR cash forecast, before taxes and investment losses.
export function analyze(input) {
  requireRecord(input, 'Scenario');
  const start = epochDay(input.startDate, 'Startdatum');
  const term = integerDays(input.horizonDays, 'Looptijd', 1, DAYS_PER_YEAR);
  const opening = cents(input.openingCash, 'Openingssaldo');
  const buffer = cents(input.buffer, 'Operationele buffer');
  const bankRates = scenarioRates(input.bank, 'Bankscenario');
  const tokenizedRates = scenarioRates(input.tokenized, 'Tokenized scenario');
  const maturity = start + term;
  const lastDay = maturity + Math.max(bankRates.lag, tokenizedRates.lag);
  if (lastDay > LAST_CALENDAR_DAY) {
    throw new RangeError('De einddatum of afwikkeldatum valt buiten het ondersteunde datumbereik.');
  }

  const { byDay, ignoredCashflowCount } = aggregateForecast(input.cashflows, start, lastDay);
  const forecast = [];
  const balances = new Map();
  let balance = opening;
  let lowest = opening;
  let lowDay = start;
  let lowAtOpening = true;

  for (let day = start; day <= lastDay; day++) {
    const netCashflow = byDay.get(day) ?? 0;
    balance += netCashflow;
    balances.set(day, balance);

    if (day > maturity) continue;
    if (balance < lowest) {
      lowest = balance;
      lowDay = day;
      lowAtOpening = false;
    }
    forecast.push({ date: isoDate(day), netCashflow: netCashflow / 100, balance: balance / 100 });
  }

  const deployed = Math.max(0, lowest - buffer);
  const bank = scenarioOutcome(bankRates, deployed, term, maturity, balances, buffer);
  const tokenized = scenarioOutcome(tokenizedRates, deployed, term, maturity, balances, buffer);
  return {
    deployableCash: deployed / 100,
    lowBalance: lowest / 100,
    lowDate: isoDate(lowDay),
    lowAtOpening,
    shortfall: Math.max(0, buffer - lowest) / 100,
    maturityDate: isoDate(maturity),
    forecast,
    bank: formatScenario(bank),
    tokenized: formatScenario(tokenized),
    difference: (tokenized.proceedsCents - bank.proceedsCents) / 100,
    ignoredCashflowCount
  };
}
