/* Browser UI. All cell contents are written with textContent, never innerHTML. */
(function () {
  'use strict';
  const D = window.FinData, M = window.FinModels, A = window.FinAgent;
  const $ = id => document.getElementById(id);
  const state = { book: null, table: null, series: null, forecast: null, cache: new Map(), memory: {}, fileName: '' };

  function el(tag, attrs, ...kids) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) n.setAttribute(k, v);
    n.append(...kids.filter(k => k !== null && k !== undefined));
    return n;
  }
  function tableEl(head, rows, chosen) {
    return el('table', {}, el('thead', {}, el('tr', {}, ...head.map(h => el('th', {}, h)))),
      el('tbody', {}, ...rows.map((r, i) => el('tr', i === chosen ? { class: 'chosen' } : {}, ...r.map(c => el('td', {}, String(c)))))));
  }
  function fill(select, options, value) {
    select.replaceChildren(...options.map(([v, t]) => el('option', { value: v }, t)));
    if (value !== undefined && options.some(o => o[0] === value)) select.value = value;
  }
  const day = ms => new Date(ms).toISOString().slice(0, 10);
  const nextFrame = () => new Promise(r => setTimeout(r, 30));

  /* ---------- loading ---------- */
  async function loadFile(file) {
    $('status').textContent = 'Reading ' + file.name + '…';
    await nextFrame();
    try {
      const buf = new Uint8Array(await file.arrayBuffer());
      /* raw: keep CSV text as written so dd/mm dates and ₹ amounts are parsed by us, not guessed */
      openBook(XLSX.read(buf, { type: 'array', cellDates: true, raw: true, codepage: 65001 }), file.name);
    } catch (err) {
      $('status').textContent = 'Could not read ' + file.name + ': ' + err.message + '. If it is password-protected, save an unprotected copy and try again.';
    }
  }

  function openBook(book, name) {
    state.book = book;
    state.fileName = name;
    state.memory = {};
    $('chat').replaceChildren();
    const sheets = book.SheetNames.map(n => [n, n]);
    const biggest = book.SheetNames.map(n => [n, sheetRows(n).length]).sort((a, b) => b[1] - a[1])[0];
    fill($('sheet'), sheets, biggest && biggest[0]);
    $('status').textContent = '';
    $('setup').hidden = false;
    openSheet(true);
  }

  function sheetRows(name) {
    return XLSX.utils.sheet_to_json(state.book.Sheets[name], { header: 1, raw: true, defval: null, blankrows: false });
  }

  function openSheet(autoTranspose) {
    const rows = sheetRows($('sheet').value);
    if (autoTranspose) $('transpose').checked = D.looksTransposed(rows);
    const t = D.buildTable(rows, { transpose: $('transpose').checked });
    state.table = t;
    const s = D.suggest(t);
    state.kind = s.kind;
    const cols = type => t.columns.filter(c => !type || c.type === type).map(c => [c.name, c.name]);
    const none = [['', '(none)']];
    fill($('value'), cols('number'), s.value && s.value.name);
    fill($('date'), none.concat(cols('date')), s.date ? s.date.name : '');
    fill($('group'), none.concat(cols()), s.group ? s.group.name : '');
    fill($('sign'), none.concat(cols('text')), s.sign ? s.sign.name : '');
    $('agg').value = s.agg;
    $('transform').value = 'auto';
    fillGroupValues();
    if (s.groupValue) $('groupValue').value = s.groupValue;
    $('horizon').value = 20;
    renderPreview();
    refresh();
  }

  function fillGroupValues() {
    const col = state.table.columns.find(c => c.name === $('group').value);
    let options = [['', 'all rows']];
    if (col) {
      const counts = new Map();
      for (const v of col.raw) if (!D.isBlank(v)) counts.set(String(v), (counts.get(String(v)) || 0) + 1);
      const top = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 300);
      options = options.concat(top.map(([v, n]) => [v, v + ' (' + n + ')']));
    }
    /* mixing several symbols or accounts in one series would be meaningless for levels */
    fill($('groupValue'), options, col && options[1] ? options[1][0] : '');
  }

  /* ---------- analysis ---------- */
  function selection() {
    return { value: $('value').value, date: $('date').value, group: $('group').value, groupValue: $('groupValue').value, sign: $('sign').value, agg: $('agg').value };
  }

  function seriesContext() {
    const { dates, values } = state.series;
    const dated = dates.length > 1 && dates[0] !== null;
    let gap = null, weekdaysOnly = false;
    if (dated) {
      const diffs = dates.slice(1).map((d, i) => (d - dates[i]) / 86400000).sort((a, b) => a - b);
      gap = diffs[Math.floor(diffs.length / 2)] || 1;
      weekdaysOnly = gap <= 1.5 && dates.every(d => { const w = new Date(d).getUTCDay(); return w !== 0 && w !== 6; });
    }
    const group = state.table.columns.find(c => c.name === $('group').value);
    return {
      last: values[values.length - 1], lastDate: dated ? dates[dates.length - 1] : null, gap, weekdaysOnly,
      seriesNames: group ? [...$('groupValue').options].map(o => o.value).filter(Boolean) : [],
      columnNames: state.table.columns.filter(c => c.type === 'number').map(c => c.name),
    };
  }

  function run(horizon) {
    const opts = { horizon, model: $('model').value, transform: $('transform').value, isFlow: $('agg').value === 'sum' };
    const key = JSON.stringify(opts);
    let f = state.cache.get(key);
    if (!f) {
      f = M.forecast(state.series.values, opts);
      state.cache.set(key, f);
      if (state.cache.size > 6) state.cache.delete(state.cache.keys().next().value);
    }
    return f;
  }

  let ticket = 0;
  async function refresh() {
    state.series = D.extractSeries(state.table, selection());
    state.cache.clear();
    const { values, dropped } = state.series;
    const notes = [];
    if (state.kind) notes.push('Recognised a fincore “' + state.kind + '” export.');
    if (dropped) notes.push(dropped + ' rows skipped (no usable number or date).');
    const dc = state.table.columns.find(c => c.name === $('date').value);
    if (dc && dc.ambiguousDate) notes.push('Dates like 03/04 were read as day/month.');
    if (!$('date').value) notes.push('No date column: rows are assumed to be in time order.');
    if ($('agg').value === 'sum') notes.push('Days with no rows are not counted as zero.');
    if ($('sign').value) notes.push('Debit and refund rows count as negative.');
    if ($('groupValue').value) notes.push('Showing only ' + $('group').value + ' = ' + $('groupValue').value + '.');
    $('notes').textContent = notes.join(' ');
    $('results').hidden = false;
    renderOverview();
    if (!values.length) {
      $('notes').textContent += ' This sheet has no numeric series to model. Pick another sheet or column, or toggle “Periods run across columns”.';
      showForecast({ error: 'No numeric data selected.' });
      return;
    }
    const mine = ++ticket;
    $('chartTitle').textContent = 'Running models…';
    await nextFrame();
    if (mine !== ticket) return;
    showForecast(run(+$('horizon').value || 20));
    renderChips();
    if (!$('chat').children.length) say('bot', 'I’ve read ' + state.fileName + ': ' + values.length + ' observations of “' + $('value').value + '”. ' + A.HELP);
  }

  function showForecast(f) {
    state.forecast = f.error ? null : f;
    $('download').hidden = !!f.error;
    if (f.error) {
      $('chartTitle').textContent = 'Probability band';
      $('chart').replaceChildren(el('p', { class: 'muted' }, f.error));
      $('bandTable').replaceChildren();
      $('btTable').replaceChildren();
      $('btNote').textContent = '';
      return;
    }
    $('chartTitle').textContent = $('value').value + ($('groupValue').value ? ' · ' + $('groupValue').value : '') + ', next ' + (f.horizon === 1 ? 'step' : f.horizon + ' steps');
    drawChart(f);
    const step = Math.max(1, Math.ceil(f.horizon / 15));
    const idx = f.bands.map((_, i) => i).filter(i => (i + 1) % step === 0 || i === f.horizon - 1);
    $('bandTable').replaceChildren(tableEl(['Step', '2.5%', '10%', '25%', 'Median', '75%', '90%', '97.5%'],
      idx.map(i => [i + 1, ...[0, 2, 3, 4, 5, 6, 8].map(k => A.fmt(f.bands[i][k]))])));
    const bt = f.backtest;
    const pc = x => Math.round(x * 100) + '%';
    $('btNote').textContent = (bt
      ? 'Walk-forward test ' + bt.horizon + (bt.horizon === 1 ? ' step' : ' steps') + ' ahead. Models are ranked on older windows and scored on newer ones (' + bt.rows[0].tests + ' tests, about ' + bt.independent + ' independent). Lower error is better; coverage should be near its column label.'
      : 'Not enough history to backtest. Using ' + A.modelName(f.model) + '.') + (f.warnings.length ? ' ⚠ ' + f.warnings.join(' ') : '');
    $('btTable').replaceChildren(bt ? tableEl(['Model', 'Error (pinball)', '50% band', '80% band', '95% band'],
      bt.rows.map(r => [A.modelName(r.id) + (r.id === f.model ? ' ✓' : ''), A.fmt(r.loss), pc(r.cover50), pc(r.cover80), pc(r.cover95)]),
      bt.rows.findIndex(r => r.id === f.model)) : el('span'));
  }

  function renderOverview() {
    const t = state.table;
    const rows = t.columns.filter(c => c.type === 'number').map(c => {
      const s = D.describe(c.num.filter(x => x !== null));
      return [c.name, s.n, A.fmt(s.sum), A.fmt(s.mean), A.fmt(s.median), A.fmt(s.min), A.fmt(s.max)];
    });
    const parts = [el('p', { class: 'muted' }, t.nRows + ' rows, ' + t.columns.length + ' columns.')];
    if (rows.length) parts.push(tableEl(['Column', 'Count', 'Total', 'Average', 'Median', 'Min', 'Max'], rows));
    const checks = state.kind ? D.fincoreChecks(t, state.kind) : [];
    if (checks.length) parts.push(el('h2', {}, 'fincore checks'), tableEl(['Check', 'Result'], checks));
    $('overview').replaceChildren(...parts);
  }

  function renderPreview() {
    const t = state.table;
    const rows = Array.from({ length: Math.min(20, t.nRows) }, (_, i) => t.columns.map(c => {
      if (c.type === 'date' && c.date[i] !== null) return day(c.date[i]);
      return c.raw[i] === null ? '' : String(c.raw[i]);
    }));
    $('preview').replaceChildren(tableEl(t.columns.map(c => c.name), rows));
  }

  /* ---------- chart ---------- */
  function drawChart(f) {
    const box = $('chart');
    const W = Math.max(320, box.clientWidth || 860), H = W < 500 ? 260 : 340, L = 64, R = 10, T = 10, B = 24;
    const { dates, values } = state.series;
    const nh = Math.min(values.length, Math.max(60, f.horizon * 3));
    const hist = values.slice(-nh);
    const total = nh + f.horizon;
    let lo = Infinity, hi = -Infinity;
    for (const v of hist) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
    for (const b of f.bands) { lo = Math.min(lo, b[0]); hi = Math.max(hi, b[8]); }
    const pad = (hi - lo) * 0.05 || Math.abs(hi) * 0.05 || 1;
    lo -= pad; hi += pad;
    const x = i => L + (i / Math.max(1, total - 1)) * (W - L - R);
    const y = v => T + (1 - (v - lo) / (hi - lo)) * (H - T - B);
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'History and probability band; values are in the table below');
    const add = (tag, attrs, text) => {
      const n = document.createElementNS(NS, tag);
      for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
      if (text !== undefined) n.textContent = text;
      svg.appendChild(n);
      return n;
    };
    for (let k = 0; k <= 4; k++) {
      const v = lo + ((hi - lo) * k) / 4;
      add('line', { class: 'grid', x1: L, x2: W - R, y1: y(v), y2: y(v) });
      add('text', { x: L - 6, y: y(v) + 4, 'text-anchor': 'end' }, A.fmt(v));
    }
    const line = pts => pts.map((p, i) => (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join('');
    const fx = i => x(nh + i);
    const start = [x(nh - 1), y(f.transform === 'level' ? f.bands[0][4] : f.last)];
    for (const [a, b, op] of [[0, 8, 0.15], [2, 6, 0.18], [3, 5, 0.28]]) {
      const from = f.transform === 'level' ? [] : [start];
      const up = from.concat(f.bands.map((q, i) => [fx(i), y(q[b])]));
      const down = f.bands.map((q, i) => [fx(i), y(q[a])]).reverse().concat(from);
      add('path', { class: 'band', 'fill-opacity': op, d: line(up.concat(down)) + 'Z' });
    }
    add('path', { class: 'hist', d: line(hist.map((v, i) => [x(i), y(v)])) });
    add('path', { class: 'med', d: line((f.transform === 'level' ? [] : [start]).concat(f.bands.map((q, i) => [fx(i), y(q[4])]))) });
    const dated = dates.length && dates[0] !== null;
    add('text', { x: L, y: H - 6 }, dated ? day(dates[dates.length - nh]) : 'earlier');
    add('text', { x: x(nh - 1), y: H - 6, 'text-anchor': 'middle' }, dated ? day(dates[dates.length - 1]) : 'now');
    add('text', { x: W - R, y: H - 6, 'text-anchor': 'end' }, '+' + f.horizon);
    const cross = add('line', { class: 'cross', y1: T, y2: H - B, x1: -10, x2: -10 });
    const tip = el('div', { id: 'tip' });
    tip.hidden = true;
    const move = e => {
      const r = svg.getBoundingClientRect();
      const i = Math.max(0, Math.min(total - 1, Math.round(((((e.clientX - r.left) * W) / r.width - L) / (W - L - R)) * (total - 1))));
      cross.setAttribute('x1', x(i));
      cross.setAttribute('x2', x(i));
      if (i < nh) tip.textContent = (dated ? day(dates[dates.length - nh + i]) : 'Row ' + (values.length - nh + i + 1)) + '\n' + A.fmt(hist[i]);
      else {
        const q = f.bands[i - nh];
        tip.textContent = 'Step +' + (i - nh + 1) + '\nMedian ' + A.fmt(q[4]) + '\n50%: ' + A.fmt(q[3]) + ' to ' + A.fmt(q[5]) + '\n80%: ' + A.fmt(q[2]) + ' to ' + A.fmt(q[6]) + '\n95%: ' + A.fmt(q[0]) + ' to ' + A.fmt(q[8]);
      }
      tip.hidden = false;
      const px = (x(i) / W) * r.width;
      tip.style.left = Math.max(0, px > r.width / 2 ? px - tip.offsetWidth - 10 : px + 10) + 'px';
    };
    svg.addEventListener('pointermove', move);
    svg.addEventListener('pointerdown', move);
    svg.addEventListener('pointerleave', () => { tip.hidden = true; cross.setAttribute('x1', -10); cross.setAttribute('x2', -10); });
    box.replaceChildren(svg, tip);
  }

  /* ---------- agent ---------- */
  function say(who, text, trace) {
    const m = el('div', { class: 'msg ' + who }, text);
    if (trace) m.append(el('details', {}, el('summary', {}, 'How I got this'), ...trace.map(t => el('div', {}, t))));
    $('chat').append(m);
    $('chat').scrollTop = m.offsetTop - $('chat').offsetTop;
  }

  async function ask(q) {
    if (!q.trim() || !state.series) return;
    say('user', q);
    await nextFrame();
    let p = A.parse(q, seriesContext(), state.memory);
    /* "for TCS" or "forecast volume" switches the selection, then the question is re-read */
    let switched = false;
    if (p.series && p.series !== $('groupValue').value) { $('groupValue').value = p.series; switched = true; }
    if (p.column && p.column !== $('value').value) { $('value').value = p.column; switched = true; }
    if (switched) {
      await refresh();
      p = A.parse(q, seriesContext(), state.memory);
    }
    if (!state.series.values.length) return say('bot', 'There is no numeric series selected.');
    const res = A.answer(p, { ctx: seriesContext(), series: state.series, run });
    if (p.intent !== 'help' && p.intent !== 'advice') state.memory = p;
    if (res.forecast) { $('horizon').value = res.forecast.horizon; showForecast(res.forecast); }
    const label = res.forecast ? $('value').value + ($('groupValue').value ? ' (' + $('groupValue').value + ')' : '') + '\n' : '';
    say('bot', label + res.text, res.trace);
  }

  function renderChips() {
    const last = state.series.values[state.series.values.length - 1];
    const chips = ['Price band for 30 steps at 90% confidence', 'Probability above ' + A.fmt(last * 1.05) + ' in 20 steps', 'Chance it touches ' + A.fmt(last * 0.95) + ' within 20 steps', 'Value at risk at 99% for 10 steps', 'How accurate is this?'];
    $('chips').replaceChildren(...chips.map(c => {
      const b = el('button', { type: 'button' }, c);
      b.addEventListener('click', () => ask(c));
      return b;
    }));
  }

  /* ---------- synthetic samples ---------- */
  function sample(kind) {
    const R = M.rng(7);
    const rows = [];
    let t = Date.UTC(2024, 5, 3);
    if (kind === 'price') {
      rows.push(['Date', 'Symbol', 'Close', 'Volume']);
      const s = { DEMOCO: [1200, 0.0001], SAMPLECORP: [450, 0.0001] };
      for (let i = 0; i < 520; t += 86400000) {
        const w = new Date(t).getUTCDay();
        if (w === 0 || w === 6) continue;
        i++;
        for (const [name, st] of Object.entries(s)) {
          const shock = R.normal();
          st[1] = Math.sqrt(0.000008 + 0.08 * st[1] ** 2 * shock ** 2 + 0.88 * st[1] ** 2);
          st[0] *= Math.exp(0.0002 + st[1] * shock);
          rows.push([new Date(t), name, Math.round(st[0] * 100) / 100, 1000 + R.int(9000)]);
        }
      }
    } else {
      rows.push(['id', 'transaction_id', 'account_id', 'entry_type', 'amount', 'created_at']);
      let id = 1, tx = 1;
      for (let d = 0; d < 240; d++, t += 86400000) {
        const n = 2 + R.int(5) + (d % 7 < 2 ? 2 : 0);
        for (let k = 0; k < n; k++, tx++) {
          const amount = Math.round(Math.exp(6 + R.normal() * 0.8) * 100) / 100;
          const from = 1 + R.int(4), to = 1 + ((from + R.int(3)) % 4);
          rows.push([id++, tx, from, 'DEBIT', amount, new Date(t)], [id++, tx, to, 'CREDIT', amount, new Date(t)]);
        }
      }
    }
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows, { cellDates: true }), 'synthetic');
    openBook(book, 'synthetic ' + (kind === 'price' ? 'share prices' : 'fincore ledger entries'));
  }

  /* ---------- events ---------- */
  $('file').addEventListener('change', e => { if (e.target.files[0]) loadFile(e.target.files[0]); e.target.value = ''; });
  for (const type of ['dragover', 'dragleave', 'drop']) {
    document.addEventListener(type, e => {
      e.preventDefault();
      $('drop').classList.toggle('over', type === 'dragover');
      if (type === 'drop' && e.dataTransfer.files[0]) loadFile(e.dataTransfer.files[0]);
    });
  }
  document.querySelectorAll('[data-sample]').forEach(b => b.addEventListener('click', () => sample(b.dataset.sample)));
  $('sheet').addEventListener('change', () => openSheet(true));
  $('transpose').addEventListener('change', () => openSheet(false));
  $('group').addEventListener('change', () => { fillGroupValues(); refresh(); });
  for (const id of ['value', 'date', 'groupValue', 'agg', 'sign', 'transform', 'model', 'horizon']) $(id).addEventListener('change', () => { state.memory = {}; refresh(); });
  $('ask').addEventListener('submit', e => { e.preventDefault(); const q = $('question').value; $('question').value = ''; ask(q); });
  $('download').addEventListener('click', () => {
    const f = state.forecast;
    if (!f) return;
    const csv = ['step,' + M.QS.map(q => 'q' + q * 100).join(',')].concat(f.bands.map((b, i) => [i + 1, ...b].join(','))).join('\n');
    const a = el('a', { href: URL.createObjectURL(new Blob([csv], { type: 'text/csv' })), download: 'bands.csv' });
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  });
  fill($('model'), [['auto', 'best in backtest'], ['ensemble', 'ensemble of all']].concat(M.MODELS.map(m => [m.id, m.name])));
})();
