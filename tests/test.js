'use strict';
const test = require('node:test');
const assert = require('node:assert');
const XLSX = require('../vendor/xlsx.full.min.js');
const D = require('../js/data.js');
const M = require('../js/models.js');
const A = require('../js/agent.js');

const series = (n, seed, f) => { const R = M.rng(seed); const out = [100]; for (let i = 1; i < n; i++) out.push(f(out[i - 1], R, i)); return out; };
const walk = (n, seed) => series(n, seed, (p, R) => p * Math.exp(0.01 * R.normal()));

test('number and date parsing handles finance formats', () => {
  assert.equal(D.toNumber('₹1,23,456.50'), 123456.5);
  assert.equal(D.toNumber('(2,000)'), -2000);
  assert.equal(D.toNumber('2.5 Cr'), 25000000);
  assert.equal(D.toNumber('abc'), null);
  assert.equal(D.toDate('31/03/2026', true), Date.UTC(2026, 2, 31));
  assert.equal(D.toDate('5-Jan-2026'), Date.UTC(2026, 0, 5));
  assert.equal(D.toDate('31/02/2026', true), null);
});

test('messy sheets with title rows, and every common format, are readable', () => {
  const aoa = [['ACME Ltd - report'], [], ['Txn Date', 'Narration', 'Closing Balance'], ['01/04/2026', 'a', '₹1,000'], ['15/04/2026', 'b', '₹1,250']];
  for (const bookType of ['xlsx', 'xls', 'xlsb', 'ods', 'csv']) {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), 's');
    const buf = XLSX.write(wb, { type: 'buffer', bookType });
    const back = XLSX.read(new Uint8Array(buf), { type: 'array', cellDates: true, raw: true, codepage: 65001 });
    const t = D.buildTable(XLSX.utils.sheet_to_json(back.Sheets[back.SheetNames[0]], { header: 1, raw: true, defval: null }));
    const s = D.suggest(t);
    assert.equal(s.value.name, 'Closing Balance', bookType);
    assert.deepEqual(D.extractSeries(t, { value: s.value.name, date: s.date.name, agg: 'last' }).values, [1000, 1250], bookType);
  }
});

test('sheets without numbers or headers do not throw', () => {
  const t = D.buildTable([['a', 'b'], ['x', 'y']]);
  assert.equal(D.suggest(t).value, null);
  assert.equal(D.buildTable([]).nRows, 0);
  assert.equal(D.buildTable([[1, 2], [3, 4]]).columns[0].name, 'Column A');
});

test('financial statements with years across are transposed', () => {
  const rows = [['Metric', 'FY2022', 'FY2023', 'FY2024'], ['Revenue', 10, 12, 15], ['Profit', 1, 2, 3]];
  assert.ok(D.looksTransposed(rows));
  const t = D.buildTable(rows, { transpose: true });
  assert.deepEqual(t.columns.map(c => c.name), ['Metric', 'Revenue', 'Profit']);
  assert.equal(t.columns[0].type, 'date');
});

test('fincore ledger export is recognised and balance-checked', () => {
  const t = D.buildTable([['transaction_id', 'account_id', 'entry_type', 'amount', 'created_at'],
    [1, 1, 'DEBIT', '10.1000', '2026-01-01'], [1, 2, 'CREDIT', '10.1000', '2026-01-01'], [2, 1, 'DEBIT', '5.0000', '2026-01-02']]);
  assert.equal(D.suggest(t).kind, 'ledger_entries');
  const checks = Object.fromEntries(D.fincoreChecks(t, 'ledger_entries'));
  assert.match(checks['Debits equal credits'], /^No/);
  assert.match(checks['Unbalanced transactions'], /^1 \(ids: 2\)/);
});

test('fincore totals skip failed rows and ledger entries are split by account', () => {
  const t = D.buildTable([['reference', 'provider_payment_id', 'amount', 'status', 'created_at'],
    ['a', 'p1', 10, 'FAILED', '2026-01-01'], ['b', 'p2', 20, 'SUCCEEDED', '2026-01-01']]);
  const s = D.suggest(t);
  assert.deepEqual([s.group.name, s.groupValue], ['status', 'SUCCEEDED']);
  const l = D.suggest(D.buildTable([['transaction_id', 'account_id', 'entry_type', 'amount'], [1, 7, 'DEBIT', 5], [1, 8, 'CREDIT', 5]]));
  assert.deepEqual([l.group.name, l.sign.name], ['account_id', 'entry_type']);
});

test('bands match the known distribution of a random walk', () => {
  const v = walk(1500, 3);
  const f = M.forecast(v, { horizon: 25, model: 'gauss', backtest: null });
  const b = M.interval(f, 25, 0.8);
  const expected = 2 * 1.2816 * 0.01 * Math.sqrt(25);
  assert.ok(Math.abs(Math.log(b.high / b.low) - expected) < 0.012);
});

test('every model simulates finite, ordered bands', () => {
  const v = walk(300, 5);
  for (const m of M.MODELS.map(m => m.id).concat('ensemble')) {
    const f = M.forecast(v, { horizon: 10, model: m, backtest: null, paths: 1000 });
    for (const q of f.bands) for (let i = 1; i < q.length; i++) assert.ok(Number.isFinite(q[i]) && q[i] >= q[i - 1], m);
  }
});

test('backtest coverage is near nominal on a random walk', () => {
  const bt = M.backtest(walk(900, 11), 'log', 5);
  const best = bt.rows[0];
  assert.ok(best.cover80 > 0.6 && best.cover80 <= 1, 'cover80 ' + best.cover80);
});

test('autoregression beats the random-walk model on a strongly mean-reverting flow', () => {
  const v = series(600, 9, (p, R) => 100 + 0.9 * (p - 100) + 2 * R.normal());
  const bt = M.backtest(v, 'level', 1);
  const loss = id => bt.rows.find(r => r.id === id).loss;
  assert.ok(loss('ridge') < loss('gauss') * 0.7);
});

test('constant, negative and short series are handled', () => {
  const flat = M.forecast(new Array(50).fill(7), { horizon: 5 });
  assert.equal(M.interval(flat, 5, 0.9).low, 7);
  const neg = M.forecast(series(100, 2, (p, R) => p - 3 + R.normal()), { horizon: 5 });
  assert.equal(neg.transform, 'diff');
  assert.ok(M.forecast([1, 2, 3], {}).error);
});

test('agent reads intents, horizons, levels and follow-ups', () => {
  const ctx = { last: 1000, lastDate: Date.UTC(2026, 11, 11), gap: 1, weekdaysOnly: true, seriesNames: ['DEMOCO'], columnNames: ['Close'] };
  const p = q => A.parse(q, ctx);
  assert.deepEqual([p('probability it goes above ₹1,100 in 2 weeks').intent, p('probability it goes above ₹1,100 in 2 weeks').horizon, p('probability it goes above ₹1,100 in 2 weeks').levels[0].value], ['above', 10, 1100]);
  assert.equal(p('chance of a 5% fall next month').levels[0].value, 950);
  assert.equal(p('value at risk at 99% for 10 days').confidence, 0.99);
  assert.equal(p('price band for DEMOCO by 2026-12-25 at 90% confidence').horizon, 10);
  assert.equal(p('price band for DEMOCO by 2026-12-25').series, 'DEMOCO');
  assert.equal(p('will it hit 1200 within 30 days').intent, 'touch');
  assert.equal(p('between 900 and 1100 in 5 days').levels.length, 2);
  assert.equal(p('should I buy this?').intent, 'advice');
  const first = p('probability above 1100 in 10 days');
  const next = A.parse('what about 30 days?', ctx, first);
  assert.deepEqual([next.intent, next.horizon, next.levels[0].value], ['above', 30, 1100]);
});

test('agent answers with a probability that matches the simulation', () => {
  const values = walk(200, 4);
  const ctx = { last: values[199], seriesNames: [], columnNames: [] };
  const env = { ctx, series: { values }, run: h => M.forecast(values, { horizon: h, model: 'gauss', backtest: null }) };
  const res = A.answer(A.parse('probability above ' + values[199].toFixed(2) + ' in 5 steps', ctx), env);
  const pc = +res.text.match(/: (\d+)%/)[1];
  assert.ok(pc > 40 && pc < 60, res.text);
});
