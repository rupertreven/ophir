'use strict';

const byId = id => document.getElementById(id);
const form = byId('scenario-form');
const chart = byId('chart');
const accountDialog = byId('account-dialog');
const accountForm = byId('account-form');
const profileDialog = byId('profile-dialog');
const feedbackDialog = byId('feedback-dialog');
const forecastIntl = new Intl.DateTimeFormat('nl-BE', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const reportIntl = new Intl.DateTimeFormat('nl-BE', { dateStyle: 'medium', timeZone: 'UTC' });
const instantIntl = new Intl.DateTimeFormat('nl-BE', { dateStyle: 'medium' });
const currencyIntl = new Intl.NumberFormat('nl-BE', { style: 'currency', currency: 'EUR' });
const compactIntl = new Intl.NumberFormat('nl-BE', { notation: 'compact', maximumFractionDigits: 1 });
const currency = value => currencyIntl.format(value);
const dateLabel = value => reportIntl.format(new Date(value + 'T00:00:00Z'));

const state = {
  user: null,
  registrationOpen: false,
  registrationMode: false,
  activeId: null,
  scenarios: [],
  result: null,
  analysis: null,
  updateTimer: null,
  analysisController: null,
  change: 0,
  draft: 0
};

async function request(path, options = {}) {
  const { method = 'GET', data, signal } = options;
  const response = await fetch('/treasury/v1/' + path, {
    method,
    headers: data === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: data === undefined ? undefined : JSON.stringify(data),
    signal
  });
  const result = await response.json().catch(() => null);
  if (!response.ok) throw new Error(result?.error || 'De aanvraag is mislukt. Probeer opnieuw.');
  if (result === null) throw new Error('De dienst gaf geen geldig antwoord.');
  return result;
}

function setStatus(element, text, error = false) {
  element.textContent = text;
  element.classList.toggle('error', error);
  if (element.classList.contains('inline-status')) element.hidden = !text;
}

function localDate() {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return [year, month, day].join('-');
}

function plusDays(date, count) {
  const value = new Date(date + 'T00:00:00Z');
  value.setUTCDate(value.getUTCDate() + count);
  return value.toISOString().slice(0, 10);
}

function zeroTerms() {
  return { annualYieldPct: 0, annualFeePct: 0, fixedFee: 0, redemptionLagDays: 0 };
}

function example() {
  const startDate = localDate();
  return {
    name: 'Voorbeeld · Belgische onderneming',
    input: {
      startDate,
      horizonDays: 90,
      openingCash: 25_000_000,
      buffer: 8_000_000,
      cashflows: [
        { date: plusDays(startDate, 10), amount: -3_000_000, description: 'Leveranciers' },
        { date: plusDays(startDate, 18), amount: 2_000_000, description: 'Klantontvangsten' },
        { date: plusDays(startDate, 28), amount: -6_000_000, description: 'Leveranciers en lonen' },
        { date: plusDays(startDate, 44), amount: 4_100_000, description: 'Klantontvangsten' },
        { date: plusDays(startDate, 63), amount: -1_900_000, description: 'Leveranciers' },
        { date: plusDays(startDate, 80), amount: 3_400_000, description: 'Klantontvangsten' },
        { date: plusDays(startDate, 91), amount: -5_500_000, description: 'Geplande betaling na de einddatum' }
      ],
      bank: { annualYieldPct: 2.5, annualFeePct: 0.05, fixedFee: 1000, redemptionLagDays: 0 },
      tokenized: { annualYieldPct: 2.7, annualFeePct: 0.2, fixedFee: 1500, redemptionLagDays: 2 }
    }
  };
}

const termFields = {
  yield: 'annualYieldPct',
  fee: 'annualFeePct',
  fixed: 'fixedFee',
  lag: 'redemptionLagDays'
};

function field(name) {
  return form.elements.namedItem(name);
}

function readScenario() {
  const input = {
    startDate: field('startDate').value,
    horizonDays: field('horizonDays').valueAsNumber,
    openingCash: field('openingCash').valueAsNumber,
    buffer: field('buffer').valueAsNumber,
    cashflows: [...byId('flows').rows].map(row => {
      const [date, amount, description] = row.querySelectorAll('input');
      return { date: date.value, amount: amount.valueAsNumber, description: description.value };
    })
  };
  for (const instrument of ['bank', 'tokenized']) {
    input[instrument] = Object.fromEntries(Object.entries(termFields).map(([suffix, key]) => [
      key, field(instrument + '-' + suffix).valueAsNumber
    ]));
  }
  return { name: field('name').value.trim(), input };
}

function addFlow(flow = {}) {
  const row = document.createElement('tr');
  const fields = [
    { label: 'Datum', type: 'date', value: flow.date ?? field('startDate').value, required: true },
    { label: 'Bedrag in euro', type: 'number', value: flow.amount ?? '', min: '-10000000000', max: '10000000000', step: '0.01', required: true },
    { label: 'Omschrijving', type: 'text', value: flow.description ?? '', maxLength: 180 }
  ];
  for (const { label, ...attributes } of fields) {
    const input = Object.assign(document.createElement('input'), attributes);
    input.setAttribute('aria-label', label);
    row.insertCell().append(input);
  }
  const remove = document.createElement('button');
  remove.className = 'icon-button';
  remove.type = 'button';
  remove.textContent = '×';
  remove.setAttribute('aria-label', 'Kasstroom verwijderen');
  remove.addEventListener('click', () => {
    row.remove();
    byId('flow-empty').hidden = byId('flows').rows.length > 0;
    queueAnalysis();
  });
  row.insertCell().append(remove);
  byId('flows').append(row);
  byId('flow-empty').hidden = true;
  return row;
}

function loadScenario({ id = null, name, input }) {
  state.activeId = id;
  state.draft += 1;
  field('name').value = name;
  for (const key of ['startDate', 'horizonDays', 'openingCash', 'buffer']) field(key).value = input[key];
  for (const instrument of ['bank', 'tokenized']) {
    for (const [suffix, key] of Object.entries(termFields)) field(instrument + '-' + suffix).value = input[instrument][key] ?? 0;
  }
  byId('flows').replaceChildren();
  for (const flow of input.cashflows) addFlow(flow);
  byId('flow-empty').hidden = input.cashflows.length > 0;
  setStatus(byId('csv-status'), '');
  queueAnalysis(0);
}

function queueAnalysis(delay = 260) {
  state.change += 1;
  clearTimeout(state.updateTimer);
  state.analysisController?.abort();
  state.analysis = null;
  byId('report').disabled = true;
  setStatus(byId('analysis-status'), 'Prognose wordt bijgewerkt…');
  state.updateTimer = setTimeout(analyzeCurrent, delay);
}

async function analyzeCurrent() {
  const snapshot = readScenario();
  const inputFields = [...form.querySelectorAll('input')].filter(input => input.name !== 'name' && input.type !== 'file');
  if (inputFields.some(input => !input.validity.valid)) {
    state.result = null;
    renderAnalysis();
    setStatus(byId('analysis-status'), 'Vul de verplichte prognosegegevens in om te berekenen.', true);
    return;
  }
  const controller = new AbortController();
  state.analysisController = controller;
  const change = state.change;
  try {
    const result = await request('analyze', { method: 'POST', data: snapshot.input, signal: controller.signal });
    if (change !== state.change) return;
    state.result = result;
    state.analysis = snapshot;
    setStatus(byId('analysis-status'), '');
    byId('report').disabled = false;
    renderAnalysis();
  } catch (error) {
    if (error.name === 'AbortError' || change !== state.change) return;
    state.result = null;
    renderAnalysis();
    setStatus(byId('analysis-status'), error.message, true);
  }
}

function renderAnalysis() {
  const result = state.result;
  for (const [id, key] of Object.entries({ 'metric-deployable': 'deployableCash', 'metric-low': 'lowBalance', 'metric-difference': 'difference' })) {
    byId(id).textContent = result ? currency(result[key]) : '—';
  }
  byId('metric-low-date').textContent = result ? (result.lowAtOpening ? 'Bij aanvang' : dateLabel(result.lowDate)) : 'Tijdens de prognose';
  byId('forecast-period').textContent = result
    ? dateLabel(state.analysis.input.startDate) + ' tot ' + dateLabel(result.maturityDate) + ' · EUR'
    : 'Dagelijkse prognose in EUR';
  byId('forecast-foot').textContent = result?.shortfall > 0
    ? 'Grootste tekort tegenover de minimumbuffer ' + currency(result.shortfall)
    : 'Gebaseerd op het beginsaldo en de ingevoerde kasstromen.';
  if (result?.ignoredCashflowCount > 0) {
    byId('forecast-foot').textContent += ' Buiten de modelperiode ' + result.ignoredCashflowCount + ' kasstroom' + (result.ignoredCashflowCount === 1 ? '.' : 'en.');
  }
  for (const instrument of ['bank', 'tokenized']) {
    const output = result?.[instrument];
    byId(instrument + '-proceeds').textContent = output ? currency(output.proceeds) : '—';
    byId(instrument + '-risk').textContent = output ? currency(output.liquidityAtRisk) : '—';
    byId(instrument + '-date').textContent = output?.availableDate ? dateLabel(output.availableDate) : '—';
  }
  drawChart();
}

function drawChart() {
  if (!state.result || !state.analysis) {
    if (!state.result) chart.getContext('2d').clearRect(0, 0, chart.width, chart.height);
    return;
  }
  const { forecast, lowBalance, lowDate } = state.result;
  const { buffer, openingCash, startDate } = state.analysis.input;
  chart.setAttribute('aria-label', 'Kasprognose met een laagste saldo van ' + currency(lowBalance) + ' op ' + dateLabel(lowDate) + ' en een minimumbuffer van ' + currency(buffer));
  const { width, height } = chart.getBoundingClientRect();
  if (width < 2 || height < 2) return;
  const ratio = Math.min(window.devicePixelRatio || 1, 3);
  chart.width = Math.round(width * ratio);
  chart.height = Math.round(height * ratio);
  const context = chart.getContext('2d');
  context.scale(ratio, ratio);
  context.font = '11px system-ui, sans-serif';
  const points = [{ date: startDate, balance: openingCash }, ...forecast];
  const balances = points.map(day => day.balance);
  const min = Math.min(buffer, ...balances);
  const max = Math.max(buffer, ...balances);
  const gap = Math.max((max - min) * 0.18, Math.abs(max) * 0.04, 1);
  const bottom = min - gap;
  const top = max + gap;
  const axisValues = Array.from({ length: 5 }, (_, index) => top - index * (top - bottom) / 4);
  const axisLabels = axisValues.map(value => '€ ' + compactIntl.format(value));
  const left = Math.max(...axisLabels.map(label => context.measureText(label).width)) + 10;
  const right = width - 5;
  const baseline = height - 30;
  const last = points.length - 1;
  const x = index => left + Math.max(0, index - 1) / (last - 1) * (right - left);
  const y = value => 10 + (top - value) / (top - bottom) * (baseline - 10);

  context.textBaseline = 'middle';
  context.fillStyle = '#52635a';
  for (let index = 0; index < axisValues.length; index += 1) {
    const rowY = y(axisValues[index]);
    context.fillText(axisLabels[index], 0, rowY);
    context.strokeStyle = '#e5ebe3';
    context.beginPath();
    context.moveTo(left, rowY);
    context.lineTo(right, rowY);
    context.stroke();
  }

  context.strokeStyle = '#a0612c';
  context.setLineDash([5, 4]);
  context.beginPath();
  context.moveTo(left, y(buffer));
  context.lineTo(right, y(buffer));
  context.stroke();
  context.setLineDash([]);

  function traceBalances() {
    context.moveTo(x(0), y(points[0].balance));
    for (let index = 1; index <= last; index += 1) {
      context.lineTo(x(index), y(points[index - 1].balance));
      context.lineTo(x(index), y(points[index].balance));
    }
  }

  context.beginPath();
  traceBalances();
  context.lineTo(right, baseline);
  context.lineTo(left, baseline);
  context.closePath();
  const fade = context.createLinearGradient(0, 0, 0, baseline);
  fade.addColorStop(0, '#bce0bb78');
  fade.addColorStop(1, '#e7f3e332');
  context.fillStyle = fade;
  context.fill();

  context.beginPath();
  traceBalances();
  context.strokeStyle = '#277554';
  context.lineWidth = 2;
  context.stroke();

  const lowIndex = points.findIndex(point => point.date === lowDate && point.balance === lowBalance);
  if (lowIndex >= 0) {
    context.beginPath();
    context.arc(x(lowIndex), y(lowBalance), 3.75, 0, Math.PI * 2);
    context.fillStyle = '#277554';
    context.fill();
  }

  const ticks = Math.min(last - 1, width > 570 ? 5 : 3);
  context.fillStyle = '#52635a';
  for (let tick = 0; tick <= ticks; tick += 1) {
    const index = 1 + Math.round(tick / ticks * (last - 1));
    const label = forecastIntl.format(new Date(points[index].date + 'T00:00:00Z'));
    context.textAlign = tick === 0 ? 'left' : tick === ticks ? 'right' : 'center';
    context.fillText(label, x(index), height - 13);
  }
}

function parseDelimited(source, delimiter) {
  const rows = [];
  let current = [];
  let cell = '';
  let quoted = false;
  let closed = false;
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    if (quoted) {
      if (character === '"' && source[index + 1] === '"') {
        cell += character;
        index += 1;
      } else if (character === '"') {
        quoted = false;
        closed = true;
      } else {
        cell += character;
      }
    } else if (character === delimiter || character === '\n' || character === '\r') {
      current.push(cell);
      cell = '';
      closed = false;
      if (character === delimiter) continue;
      if (character === '\r' && source[index + 1] === '\n') index += 1;
      if (current.some(value => value.trim())) rows.push(current);
      current = [];
    } else if (character === '"' && cell === '' && !closed) {
      quoted = true;
    } else if (character === '"' || (closed && character.trim() !== '')) {
      throw new Error('Controleer de aanhalingstekens in het CSV-bestand.');
    } else if (!closed) {
      cell += character;
    }
  }
  if (quoted) throw new Error('Een veld in het CSV-bestand mist een afsluitend aanhalingsteken.');
  current.push(cell);
  if (current.some(value => value.trim())) rows.push(current);
  return rows;
}

function csvDate(text) {
  const date = text.trim();
  const belgian = /^(\d{1,2})[\/-](\d{1,2})[\/-](\d{4})$/.exec(date);
  const standard = belgian
    ? [belgian[3], belgian[2].padStart(2, '0'), belgian[1].padStart(2, '0')].join('-')
    : date;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(standard)) return null;
  const timestamp = new Date(standard + 'T00:00:00Z');
  return Number.isFinite(timestamp.getTime()) && timestamp.toISOString().slice(0, 10) === standard ? standard : null;
}

function csvAmount(text) {
  let number = text.trim().replace(/^€\s*|\s*€$/g, '');
  if (/[ \u00A0\u202F]/.test(number)) {
    if (!/^[+-]?\d{1,3}(?:[ \u00A0\u202F]\d{3})+(?:[.,]\d{1,2})?$/.test(number)) return NaN;
    number = number.replace(/[ \u00A0\u202F]/g, '');
  }
  const decimalIndex = Math.max(number.lastIndexOf(','), number.lastIndexOf('.'));
  const decimalMark = number[decimalIndex];
  const hasDecimals = decimalIndex > -1 && number.length - decimalIndex <= 3;
  if (hasDecimals) {
    const groupMark = decimalMark === '.' ? ',' : String.raw`\.`;
    const groups = number.slice(0, decimalIndex);
    const groupPattern = new RegExp('^[+-]?\\d{1,3}(?:' + groupMark + '\\d{3})+$');
    if (groups.includes(decimalMark) || (/[.,]/.test(groups) && !groupPattern.test(groups))) return NaN;
    number = groups.replace(/[.,]/g, '') + '.' + number.slice(decimalIndex + 1);
  } else if (decimalIndex > -1) {
    const mark = decimalMark === '.' ? String.raw`\.` : ',';
    const pattern = new RegExp('^[+-]?\\d{1,3}(?:' + mark + '\\d{3})+$');
    if (!pattern.test(number)) return NaN;
    number = number.replace(/[.,]/g, '');
  }
  return /^[+-]?\d+(?:\.\d{1,2})?$/.test(number) ? Number(number) : NaN;
}

function parseCashflowCsv(source) {
  const content = source.replace(/^\uFEFF/, '');
  const firstLine = content.split(/\r\n?|\n/, 1)[0];
  const delimiter = firstLine.includes(';') ? ';' : firstLine.includes('\t') ? '\t' : ',';
  const [header, ...rows] = parseDelimited(content, delimiter);
  const columns = (header ?? []).map(value => value.trim().toLowerCase());
  const dateIndex = columns.findIndex(key => key === 'datum' || key === 'date');
  const amountIndex = columns.findIndex(key => key === 'bedrag' || key === 'amount');
  const descriptionIndex = columns.findIndex(key => ['omschrijving', 'description', 'memo'].includes(key));
  if (dateIndex < 0 || amountIndex < 0) throw new Error('Gebruik kolommen met de naam datum en bedrag, zoals in het CSV-voorbeeld.');
  if (rows.length === 0) throw new Error('Het CSV-bestand bevat alleen kolomnamen.');
  if (rows.length > 2500) throw new Error('Importeer maximaal 2.500 kasstromen per scenario.');
  return rows.map((row, index) => {
    const date = csvDate(row[dateIndex] ?? '');
    const amount = csvAmount(row[amountIndex] ?? '');
    const description = row[descriptionIndex] ?? '';
    if (!date || !Number.isFinite(amount) || Math.abs(amount) > 10_000_000_000 || row.length !== columns.length || description.length > 180) {
      throw new Error('Controleer CSV-record ' + (index + 2) + '. Gebruik een geldige datum en een bedrag in euro met maximaal twee decimalen.');
    }
    if (date < field('startDate').value) throw new Error('De datum in CSV-record ' + (index + 2) + ' ligt vóór de startdatum.');
    return { date, amount, description };
  });
}

function downloadFile(name, type, content) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 30000);
}

function escapeMarkup(value) {
  return String(value).replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[character]);
}

function exportReport() {
  const { result, analysis } = state;
  if (!result || !analysis) return;
  const { input } = analysis;
  const row = cells => '<tr>' + cells.map(value => '<td>' + escapeMarkup(value) + '</td>').join('') + '</tr>';
  const summary = [
    ['Beginsaldo', currency(input.openingCash)],
    ['Minimumbuffer', currency(input.buffer)],
    ['Laagste kassaldo', currency(result.lowBalance)],
    ['Datum laagste kassaldo', result.lowAtOpening ? 'Bij aanvang' : dateLabel(result.lowDate)],
    ['Inzetbare cash', currency(result.deployableCash)],
    ['Grootste buffertekort', currency(result.shortfall)],
    ['Verschil in opbrengst (getokeniseerd min bank)', currency(result.difference)]
  ].map(row).join('');
  const instrumentRows = [
    ['Brutorendement per jaar', input.bank.annualYieldPct + '%', input.tokenized.annualYieldPct + '%'],
    ['Kosten per jaar', input.bank.annualFeePct + '%', input.tokenized.annualFeePct + '%'],
    ['Vaste kosten', currency(input.bank.fixedFee), currency(input.tokenized.fixedFee)],
    ['Opnametermijn in dagen', input.bank.redemptionLagDays, input.tokenized.redemptionLagDays],
    ['Cash beschikbaar na opname', dateLabel(result.bank.availableDate), dateLabel(result.tokenized.availableDate)],
    ['Extra buffertekort tijdens opname', currency(result.bank.liquidityAtRisk), currency(result.tokenized.liquidityAtRisk)],
    ['Opbrengst na kosten', currency(result.bank.proceeds), currency(result.tokenized.proceeds)]
  ].map(row).join('');
  const flows = input.cashflows.map(flow => row([dateLabel(flow.date), currency(flow.amount), flow.description])).join('');
  const forecast = result.forecast.map(day => row([dateLabel(day.date), currency(day.netCashflow), currency(day.balance)])).join('');
  const title = escapeMarkup(field('name').value.trim() || analysis.name);
  const report = '<!doctype html><html lang="nl-BE"><meta charset="utf-8"><title>Ophir · ' + title + '</title>'
    + '<style>body{font:1rem system-ui;color:#182924;margin:2rem auto;padding:0 1rem;max-width:52rem}table{border-collapse:collapse;width:100%}th,td{border-bottom:1px solid #dce3d9;padding:.35rem;text-align:left}h2{margin-top:1.5rem}thead{display:table-header-group}tr{break-inside:avoid}</style>'
    + '<h1>Ophir · ' + title + '</h1><p>Simulatie vóór belastingen · '
    + dateLabel(input.startDate) + ' tot ' + dateLabel(result.maturityDate) + '</p>'
    + '<h2>Kaspositie</h2><table><tbody>' + summary + '</tbody></table>'
    + '<h2>Scenariovergelijking</h2><table><thead><tr><th>Onderdeel</th><th>Bank</th><th>Getokeniseerd</th></tr></thead><tbody>' + instrumentRows + '</tbody></table>'
    + '<p>De berekening gebruikt enkelvoudig rendement op kalenderbasis (dagen gedeeld door 365). De bufferberekening gebruikt het dagsaldo en de hoofdsom, zonder intradayvolgorde of aparte reserve voor productkosten. Het model gaat uit van een opnameaanvraag op de einddatum. Eventuele buffertekorten tijdens de opnametermijn staan afzonderlijk vermeld. Tegenpartijrisico, fiscaliteit en boekhoudkundige verwerking vallen buiten de simulatie.</p>'
    + '<h2>Kasstromen</h2><table><thead><tr><th>Datum</th><th>Bedrag</th><th>Omschrijving</th></tr></thead><tbody>' + flows + '</tbody></table>'
    + '<h2>Dagelijkse prognose</h2><table><thead><tr><th>Datum</th><th>Netto kasstroom</th><th>Kassaldo</th></tr></thead><tbody>' + forecast + '</tbody></table></html>';
  downloadFile('ophir-treasuryrapport.html', 'text/html;charset=utf-8', report);
}

function renderAccount() {
  byId('account-button').textContent = state.user ? 'Mijn account' : 'Aanmelden';
  byId('workspace-label').textContent = state.user ? state.user.email : 'Fictieve demo';
  byId('feedback-open').hidden = !state.user;
  byId('profile-email').textContent = state.user?.email ?? '';
}

function renderScenarios() {
  const list = byId('saved-list');
  list.replaceChildren();
  byId('saved-help').textContent = state.user
    ? state.scenarios.length ? 'Open een scenario om het te bekijken of bij te werken.' : 'Je hebt nog geen scenario’s opgeslagen.'
    : 'Meld je aan om scenario’s te bewaren en opnieuw te openen.';
  for (const scenario of state.scenarios) {
    const row = document.createElement('li');
    const open = document.createElement('button');
    open.textContent = scenario.name;
    open.addEventListener('click', () => {
      loadScenario(scenario);
      document.querySelector('#overzicht').scrollIntoView();
    });
    const date = document.createElement('time');
    date.dateTime = scenario.updatedAt;
    date.textContent = instantIntl.format(new Date(scenario.updatedAt));
    const remove = document.createElement('button');
    remove.className = 'icon-button';
    remove.textContent = '×';
    remove.setAttribute('aria-label', 'Verwijder ' + scenario.name);
    remove.addEventListener('click', async () => {
      if (!window.confirm('“' + scenario.name + '” verwijderen?')) return;
      remove.disabled = true;
      try {
        await request('scenarios/' + encodeURIComponent(scenario.id), { method: 'DELETE' });
        if (state.activeId === scenario.id) state.activeId = null;
        await listScenarios();
      } catch (error) {
        byId('saved-help').textContent = error.message;
      } finally {
        remove.disabled = false;
      }
    });
    row.append(open, date, remove);
    list.append(row);
  }
}

async function listScenarios() {
  if (!state.user) {
    state.scenarios = [];
    renderScenarios();
    return;
  }
  try {
    const user = state.user.email;
    const { scenarios } = await request('scenarios');
    if (state.user?.email !== user) return;
    state.scenarios = scenarios;
    renderScenarios();
  } catch (error) {
    byId('saved-help').textContent = error.message;
  }
}

function registrationMode(enabled) {
  state.registrationMode = enabled;
  byId('account-heading').textContent = enabled ? 'Account maken' : 'Aanmelden';
  byId('account-explanation').textContent = enabled
    ? 'Kies een uniek wachtwoord van minstens 12 tekens. Het e-mailadres dient als login. Wachtwoordherstel is nog niet beschikbaar.'
    : 'Open je persoonlijke werkruimte.';
  byId('account-submit').textContent = enabled ? 'Account maken' : 'Aanmelden';
  byId('account-toggle').textContent = enabled ? 'Ik heb een account' : 'Account maken';
  byId('account-toggle').hidden = !state.registrationOpen;
  const password = accountForm.elements.namedItem('password');
  password.autocomplete = enabled ? 'new-password' : 'current-password';
  password.minLength = enabled ? 12 : 1;
  password.value = '';
  setStatus(byId('account-status'), '');
}

function openAccount() {
  if (state.user) {
    setStatus(byId('profile-status'), '');
    profileDialog.showModal();
  } else {
    registrationMode(false);
    accountDialog.showModal();
  }
}

function clearAccount() {
  state.user = null;
  state.activeId = null;
  state.scenarios = [];
  renderAccount();
  renderScenarios();
  profileDialog.close();
  accountForm.reset();
  loadScenario(example());
}

form.addEventListener('input', event => {
  if (event.target.name !== 'name') queueAnalysis();
});
form.addEventListener('submit', async event => {
  event.preventDefault();
  if (!state.user) {
    openAccount();
    return;
  }
  const data = readScenario();
  if (!data.name) {
    setStatus(byId('analysis-status'), 'Geef het scenario een naam.', true);
    field('name').focus();
    return;
  }
  const button = event.submitter;
  if (button) button.disabled = true;
  const id = state.activeId;
  const draft = state.draft;
  try {
    const path = id ? 'scenarios/' + encodeURIComponent(id) : 'scenarios';
    const { scenario } = await request(path, { method: id ? 'PUT' : 'POST', data });
    if (state.draft === draft) {
      state.activeId = scenario.id;
      setStatus(byId('analysis-status'), 'Scenario opgeslagen.');
    }
    await listScenarios();
  } catch (error) {
    setStatus(byId('analysis-status'), error.message, true);
  } finally {
    if (button) button.disabled = false;
  }
});
byId('demo-load').addEventListener('click', () => loadScenario(example()));
byId('new-scenario').addEventListener('click', () => {
  loadScenario({
    name: 'Nieuw scenario',
    input: { startDate: localDate(), horizonDays: 90, openingCash: 0, buffer: 0, cashflows: [], bank: zeroTerms(), tokenized: zeroTerms() }
  });
  field('name').focus();
  field('name').select();
});
byId('add-flow').addEventListener('click', () => {
  if (byId('flows').rows.length >= 2500) {
    setStatus(byId('csv-status'), 'Een scenario kan maximaal 2.500 kasstromen bevatten.', true);
    return;
  }
  addFlow().querySelector('input[type="number"]').focus();
  queueAnalysis();
});
byId('csv-template').addEventListener('click', () => {
  const date = field('startDate').value || localDate();
  const csv = 'datum;bedrag;omschrijving\r\n' + plusDays(date, 3) + ';-12000,50;Leveranciers\r\n'
    + plusDays(date, 8) + ';15000;Klantontvangsten\r\n';
  downloadFile('ophir-kasstromen-voorbeeld.csv', 'text/csv;charset=utf-8', csv);
});
byId('csv-trigger').addEventListener('click', () => byId('csv-file').click());
byId('csv-file').addEventListener('change', async event => {
  const file = event.target.files[0];
  event.target.value = '';
  if (!file) return;
  const status = byId('csv-status');
  setStatus(status, '');
  try {
    if (file.size > 1_048_576) throw new Error('Het CSV-bestand mag maximaal 1 MB groot zijn.');
    const rows = parseCashflowCsv(await file.text());
    if (rows.length + byId('flows').rows.length > 2500) {
      throw new Error('Een scenario kan maximaal 2.500 kasstromen bevatten.');
    }
    for (const row of rows) addFlow(row);
    setStatus(status, rows.length + (rows.length === 1 ? ' kasstroom toegevoegd.' : ' kasstromen toegevoegd.'));
    queueAnalysis();
  } catch (error) {
    setStatus(status, error.message, true);
  }
});
byId('report').addEventListener('click', exportReport);
byId('account-button').addEventListener('click', openAccount);
byId('account-close').addEventListener('click', () => accountDialog.close());
byId('profile-close').addEventListener('click', () => profileDialog.close());
byId('account-toggle').addEventListener('click', () => registrationMode(!state.registrationMode));
accountForm.addEventListener('submit', async event => {
  event.preventDefault();
  const submit = byId('account-submit');
  const values = Object.fromEntries(new FormData(accountForm));
  submit.disabled = true;
  setStatus(byId('account-status'), 'Even geduld…');
  try {
    const { user } = await request(state.registrationMode ? 'register' : 'login', { method: 'POST', data: values });
    state.user = user;
    accountForm.reset();
    accountDialog.close();
    renderAccount();
    await listScenarios();
  } catch (error) {
    setStatus(byId('account-status'), error.message, true);
  } finally {
    submit.disabled = false;
  }
});
byId('logout').addEventListener('click', async () => {
  try {
    await request('logout', { method: 'POST', data: {} });
    clearAccount();
  } catch (error) {
    setStatus(byId('profile-status'), error.message, true);
  }
});
byId('delete-account').addEventListener('click', async () => {
  if (!window.confirm('Wil je je account en alle opgeslagen scenario’s definitief verwijderen?')) return;
  try {
    await request('account', { method: 'DELETE', data: {} });
    clearAccount();
  } catch (error) {
    setStatus(byId('profile-status'), error.message, true);
  }
});
byId('feedback-open').addEventListener('click', () => {
  setStatus(byId('feedback-status'), '');
  feedbackDialog.showModal();
});
byId('feedback-close').addEventListener('click', () => feedbackDialog.close());
byId('feedback-form').addEventListener('submit', async event => {
  event.preventDefault();
  const submit = event.submitter;
  if (submit) submit.disabled = true;
  const feedback = new FormData(event.target).get('message').trim();
  try {
    await request('feedback', { method: 'POST', data: { message: feedback } });
    event.target.reset();
    setStatus(byId('feedback-status'), 'Feedback ontvangen.');
  } catch (error) {
    setStatus(byId('feedback-status'), error.message, true);
  } finally {
    if (submit) submit.disabled = false;
  }
});
for (const link of document.querySelectorAll('.sidebar nav a')) {
  link.addEventListener('click', () => {
    document.querySelector('.sidebar nav .current')?.classList.remove('current');
    link.classList.add('current');
  });
}

new ResizeObserver(drawChart).observe(chart);
loadScenario(example());
request('session').then(session => {
  state.user = session.user;
  state.registrationOpen = session.registrationOpen;
  if (accountDialog.open) registrationMode(state.registrationMode);
  renderAccount();
  return listScenarios();
}).catch(error => setStatus(byId('analysis-status'), error.message, true));
