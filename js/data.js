/* Spreadsheet ingestion and profiling. Works in the browser and in Node (tests). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.FinData = factory();
})(this, function () {
  'use strict';

  const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
  const BLANKS = new Set(['', '-', '--', 'na', 'n/a', 'null', 'none', 'nil', '#n/a', '#value!', '#div/0!', '#ref!', 'nan']);

  function isBlank(v) {
    return v === null || v === undefined || (typeof v === 'string' && BLANKS.has(v.trim().toLowerCase()));
  }

  /* "₹1,23,456.50", "(2,000)", "$ 3.5", "12%", "-4.2 Cr", "1500 DR" -> number, else null */
  function toNumber(v) {
    if (typeof v === 'number') return Number.isFinite(v) ? v : null;
    if (typeof v !== 'string' || isBlank(v)) return null;
    let s = v.trim().replace(/−/g, '-');
    let sign = 1;
    if (/^\(.*\)$/.test(s)) { sign = -1; s = s.slice(1, -1); }
    s = s.replace(/^(rs\.?|inr|usd|eur|gbp)\s*/i, '').replace(/\s*(inr|usd|eur|gbp)$/i, '');
    s = s.replace(/[₹$€£¥,\s]/g, '');
    let mult = 1;
    const unit = s.match(/(crores?|cr|lakhs?|lacs?|bn|mn|k|%)$/i);
    if (unit) {
      const u = unit[1].toLowerCase();
      mult = u.startsWith('cr') ? 1e7 : u.startsWith('la') ? 1e5 : u === 'bn' ? 1e9 : u === 'mn' ? 1e6 : u === 'k' ? 1e3 : 0.01;
      s = s.slice(0, -unit[1].length);
    }
    if (!/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(s)) return null;
    return sign * mult * Number(s);
  }

  function utc(y, m, d, h, mi, s) {
    if (y < 100) y += y < 70 ? 2000 : 1900;
    if (y < 1900 || y > 2200 || m < 0 || m > 11 || d < 1 || d > 31) return null;
    const t = Date.UTC(y, m, d, h || 0, mi || 0, s || 0);
    return new Date(t).getUTCDate() === d ? t : null;
  }

  /* Returns epoch ms (UTC) or null. dayFirst decides 03/04/2026. */
  function toDate(v, dayFirst) {
    if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.getTime();
    if (typeof v !== 'string') return null;
    const s = v.trim();
    let m;
    if ((m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/)))
      return utc(+m[1], m[2] - 1, +m[3], +m[4] || 0, +m[5] || 0, +m[6] || 0);
    if ((m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/))) {
      let d = +m[1], mo = +m[2];
      if (dayFirst === false) { d = +m[2]; mo = +m[1]; }
      return utc(+m[3], mo - 1, d, +m[4] || 0, +m[5] || 0, +m[6] || 0);
    }
    if ((m = s.match(/^(\d{1,2})[- ]([A-Za-z]{3,9})[- ,]+(\d{2}|\d{4})$/))) {
      const mo = MONTHS[m[2].slice(0, 3).toLowerCase()];
      return mo === undefined ? null : utc(+m[3], mo, +m[1]);
    }
    if ((m = s.match(/^([A-Za-z]{3,9})[- ](\d{1,2}),?[- ](\d{4})$/))) {
      const mo = MONTHS[m[1].slice(0, 3).toLowerCase()];
      return mo === undefined ? null : utc(+m[3], mo, +m[2]);
    }
    if ((m = s.match(/^([A-Za-z]{3,9})[- ']+(\d{2}|\d{4})$/))) {
      const mo = MONTHS[m[1].slice(0, 3).toLowerCase()];
      return mo === undefined ? null : utc(+m[2], mo, 1);
    }
    return null;
  }

  function detectDayFirst(values) {
    let a = false, b = false, seen = false;
    for (const v of values) {
      const m = typeof v === 'string' && v.trim().match(/^(\d{1,2})[-/.](\d{1,2})[-/.]\d{2,4}/);
      if (!m) continue;
      seen = true;
      if (+m[1] > 12) a = true;
      if (+m[2] > 12) b = true;
    }
    return { dayFirst: !(b && !a), ambiguous: seen && !a && !b };
  }

  function colLetter(i) {
    let s = '';
    for (i += 1; i > 0; i = Math.floor((i - 1) / 26)) s = String.fromCharCode(65 + ((i - 1) % 26)) + s;
    return s;
  }

  function findHeaderRow(rows) {
    let best = -1, bestScore = 0;
    const limit = Math.min(rows.length, 30);
    for (let i = 0; i < limit; i++) {
      const r = rows[i] || [];
      const filled = r.filter(v => !isBlank(v));
      if (!filled.length) continue;
      const text = filled.filter(v => typeof v === 'string' && toNumber(v) === null && toDate(v, true) === null).length;
      const years = filled.filter(v => /^(fy\s*)?(19|20)\d\d([-/]\d{2,4})?$/i.test(String(v).trim())).length;
      const labels = text + years;
      if (labels < Math.max(1, filled.length * 0.6)) continue;
      const score = Math.min(filled.length, labels) + (rows[i + 1] && rows[i + 1].some(v => !isBlank(v)) ? 0.5 : 0);
      if (score > bestScore) { bestScore = score; best = i; }
    }
    return best;
  }

  /* Financial statements often run periods across columns. */
  function looksTransposed(rows) {
    const h = findHeaderRow(rows);
    if (h < 0) return false;
    const head = rows[h].slice(1).filter(v => !isBlank(v));
    if (head.length < 3) return false;
    const periodish = head.filter(v => v instanceof Date ||
      /^(fy\s*)?(19|20)\d\d([-/]\d{2,4})?$|^(q[1-4]|fy)[ '-]?\d{2,4}$|^[a-z]{3,9}[- ']\d{2,4}$/i.test(String(v).trim())).length;
    return periodish >= head.length * 0.7;
  }

  function transpose(rows) {
    const width = rows.reduce((m, r) => Math.max(m, r.length), 0);
    const out = [];
    for (let c = 0; c < width; c++) out.push(rows.map(r => (r[c] === undefined ? null : r[c])));
    return out;
  }

  function periodToDate(v) {
    if (v instanceof Date) return v.getTime();
    const s = String(v).trim();
    let m;
    if ((m = s.match(/^(?:fy\s*)?((?:19|20)\d\d)(?:[-/]\d{2,4})?$/i))) return Date.UTC(+m[1], 0, 1);
    if ((m = s.match(/^q([1-4])[ '-]?(\d{2,4})$/i))) return utc(+m[2], (m[1] - 1) * 3, 1);
    if ((m = s.match(/^fy[ '-]?(\d{2,4})$/i))) return utc(+m[1], 0, 1);
    return null;
  }

  /* rows: array of arrays -> { headers, columns:[{name,type,raw,num,date}], nRows } */
  function buildTable(rows, opts) {
    opts = opts || {};
    let data = rows.filter(r => r && r.some(v => !isBlank(v)));
    if (opts.transpose) {
      const h0 = Math.max(0, findHeaderRow(data));
      data = transpose(data.slice(h0)).filter(r => r.some(v => !isBlank(v)));
    }
    const h = opts.transpose ? 0 : findHeaderRow(data);
    const body = data.slice(h + 1);
    const width = data.reduce((m, r) => Math.max(m, r.length), 0);
    const columns = [];
    const used = new Map();
    for (let c = 0; c < width; c++) {
      let name = h >= 0 && !isBlank(data[h][c]) ? data[h][c] : 'Column ' + colLetter(c);
      name = name instanceof Date ? name.toISOString().slice(0, 10) : String(name).trim();
      const n = (used.get(name) || 0) + 1;
      used.set(name, n);
      if (n > 1) name += ' (' + n + ')';
      const raw = body.map(r => (r[c] === undefined ? null : r[c]));
      const filled = raw.filter(v => !isBlank(v));
      if (!filled.length) continue;
      const { dayFirst, ambiguous } = detectDayFirst(filled);
      let dates = filled.filter(v => toDate(v, dayFirst) !== null).length;
      const nums = filled.filter(v => toNumber(v) !== null).length;
      let date = raw.map(v => toDate(v, dayFirst));
      let type = 'text';
      if (dates >= filled.length * 0.8) type = 'date';
      else if (nums >= filled.length * 0.7) type = 'number';
      /* Excel serial numbers or years under a date-like header */
      if (type === 'number' && /date|day|time|period|month|year|_at$|At$/i.test(name)) {
        const vals = filled.map(toNumber).filter(x => x !== null);
        if (vals.every(x => x > 20000 && x < 80000)) { type = 'date'; date = raw.map(v => { const x = toNumber(v); return x === null ? null : Math.round((x - 25569) * 86400000); }); }
        else if (vals.every(x => Number.isInteger(x) && x >= 1900 && x <= 2200)) { type = 'date'; date = vals.length && raw.map(v => { const x = toNumber(v); return x === null ? null : Date.UTC(x, 0, 1); }); }
      }
      if (type === 'text' && opts.transpose && c === 0) {
        const p = raw.map(v => (isBlank(v) ? null : periodToDate(v)));
        if (p.filter(x => x !== null).length >= filled.length * 0.8) { type = 'date'; date = p; }
      }
      columns.push({ name, type, raw, num: raw.map(toNumber), date: type === 'date' ? date : null, ambiguousDate: type === 'date' && ambiguous });
    }
    return { columns, nRows: body.length, headerRow: h };
  }

  function norm(s) { return String(s).toLowerCase().replace(/[^a-z0-9]/g, ''); }

  /* Recognise exports of shobhit75/fincore tables (snake_case or camelCase). */
  function detectFincore(table) {
    const have = new Set(table.columns.map(c => norm(c.name)));
    const has = (...k) => k.every(x => have.has(x));
    if (has('entrytype', 'amount') && (has('accountid') || has('transactionid'))) return 'ledger_entries';
    if (has('balanceafter', 'amount')) return 'statement_items';
    if (has('openingbalance', 'closingbalance')) return 'statements';
    if (has('sourcewalletid', 'destinationwalletid', 'amount')) return 'transfers';
    if (has('providerpaymentid', 'amount')) return 'payment_intents';
    if (has('externalreference', 'recordtype', 'amount')) return 'settlement_records';
    if (has('transactiontype', 'reference')) return 'ledger_transactions';
    if (has('accountcode', 'accounttype')) return 'ledger_accounts';
    if (has('amount', 'status', 'reference')) return 'settlements';
    return null;
  }

  function findColumn(table, patterns, type) {
    for (const p of patterns) {
      const c = table.columns.find(col => (!type || col.type === type) && p.test(col.name));
      if (c) return c;
    }
    return null;
  }

  /* Best guess at which columns to analyse. The user can change every choice. */
  function suggest(table) {
    const kind = detectFincore(table);
    const nums = table.columns.filter(c => c.type === 'number');
    const date = findColumn(table, [/^date$/i, /posted|created|period.?end/i, /date|time/i], 'date') || table.columns.find(c => c.type === 'date') || null;
    const value = findColumn(table, [/^adj.*close/i, /close/i, /price|nav|ltp/i, /balance.?after|closing/i, /amount|value|total|revenue|sales/i], 'number')
      || nums.filter(c => !/(^|_|\s)(id|no|sr)$|Id$|^(sr|s)\.?\s*no|volume/i.test(c.name)).pop() || nums[0] || null;
    let group = findColumn(table, [/symbol|ticker|scrip|^isin$/i], 'text');
    let groupValue;
    /* ledger entries only make sense one account at a time: across all accounts they net to zero */
    if (!group && kind === 'ledger_entries') group = findColumn(table, [/account.?id/i]);
    if (!group && kind === 'statements') group = findColumn(table, [/wallet.?id/i]);
    /* do not add failed or pending money into fincore totals */
    if (!group && kind && kind !== 'statements') {
      const status = findColumn(table, [/^status$/i]);
      const done = status && status.raw.find(v => /^(completed|succeeded|settled|posted)$/i.test(String(v).trim()));
      if (done) { group = status; groupValue = String(done); }
    }
    let agg = 'last';
    if (value && !/price|close|open|high|low|nav|balance|rate|index|ltp/i.test(value.name) && /amount|value|volume|sales|revenue|expense|flow|debit|credit/i.test(value.name)) agg = 'sum';
    let sign = findColumn(table, [/entry.?type|dr.?cr|debit.?credit|record.?type/i]);
    if (sign && !/^(ledger_entries|settlement_records)$/.test(kind) && !/dr.?cr|debit.?credit/i.test(sign.name)) sign = null;
    return { kind, date, value, group, groupValue, agg, sign };
  }

  /* -> { dates:[ms|null], values:[number], dropped } sorted by date */
  function extractSeries(table, sel) {
    const col = name => table.columns.find(c => c.name === name);
    const value = col(sel.value), date = sel.date && col(sel.date), group = sel.group && col(sel.group), sign = sel.sign && col(sel.sign);
    if (!value) return { dates: [], values: [], dropped: table.nRows };
    const rows = [];
    let dropped = 0;
    for (let i = 0; i < table.nRows; i++) {
      if (group && sel.groupValue !== undefined && sel.groupValue !== '' && String(group.raw[i]) !== sel.groupValue) continue;
      let v = value.num[i];
      const d = date ? date.date[i] : null;
      if (v === null || (date && d === null)) { dropped++; continue; }
      if (sign && /^(debit|dr|refund)/i.test(String(sign.raw[i]).trim())) v = -Math.abs(v);
      rows.push([d, v, i]);
    }
    if (date) rows.sort((a, b) => a[0] - b[0] || a[2] - b[2]);
    let dates = rows.map(r => r[0]), values = rows.map(r => r[1]);
    if (date && sel.agg && sel.agg !== 'none') {
      const d2 = [], v2 = [], count = [];
      for (let i = 0; i < rows.length; i++) {
        const day = Math.floor(rows[i][0] / 86400000) * 86400000;
        const k = d2.length - 1;
        if (k >= 0 && d2[k] === day) {
          v2[k] = sel.agg === 'last' ? values[i] : v2[k] + values[i];
          count[k]++;
        } else { d2.push(day); v2.push(values[i]); count.push(1); }
      }
      dates = d2;
      values = sel.agg === 'mean' ? v2.map((v, i) => v / count[i]) : v2;
    }
    return { dates, values, dropped };
  }

  function describe(values) {
    const n = values.length;
    if (!n) return { n: 0 };
    const s = [...values].sort((a, b) => a - b);
    const sum = values.reduce((a, b) => a + b, 0);
    const mean = sum / n;
    const sd = n > 1 ? Math.sqrt(values.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1)) : 0;
    const q = p => { const i = (n - 1) * p, lo = Math.floor(i); return s[lo] + (s[Math.min(lo + 1, n - 1)] - s[lo]) * (i - lo); };
    return { n, sum, mean, sd, min: s[0], max: s[n - 1], median: q(0.5), q1: q(0.25), q3: q(0.75) };
  }

  /* Double-entry and settlement checks for recognised fincore exports. */
  function fincoreChecks(table, kind) {
    const get = re => table.columns.find(c => re.test(norm(c.name)));
    const out = [];
    const money = x => x.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 4 });
    if (kind === 'ledger_entries') {
      const type = get(/^entrytype$/), amt = get(/^amount$/), tx = get(/^transactionid$/);
      let dr = 0, cr = 0;
      const perTx = new Map();
      for (let i = 0; i < table.nRows; i++) {
        const a = amt.num[i];
        if (a === null) continue;
        /* integer ten-thousandths: the schema is decimal(20,4) */
        const u = Math.round(a * 1e4) * (/^d/i.test(String(type.raw[i]).trim()) ? 1 : -1);
        if (u > 0) dr += u; else cr -= u;
        if (tx) perTx.set(tx.raw[i], (perTx.get(tx.raw[i]) || 0) + u);
      }
      out.push(['Total debits', money(dr / 1e4)], ['Total credits', money(cr / 1e4)], ['Debits equal credits', dr === cr ? 'Yes' : 'No, difference ' + money((dr - cr) / 1e4)]);
      if (tx) {
        const bad = [...perTx].filter(([, v]) => v !== 0).map(([k]) => k);
        out.push(['Unbalanced transactions', bad.length ? bad.length + ' (ids: ' + bad.slice(0, 8).join(', ') + (bad.length > 8 ? ', …' : '') + ')' : 'None of ' + perTx.size]);
      }
    } else if (kind === 'statement_items') {
      const amt = get(/^amount$/), bal = get(/^balanceafter$/), st = get(/^statementid$/);
      let breaks = 0, checked = 0;
      for (let i = 1; i < table.nRows; i++) {
        if (st && st.raw[i] !== st.raw[i - 1]) continue;
        if (amt.num[i] === null || bal.num[i] === null || bal.num[i - 1] === null) continue;
        checked++;
        if (Math.abs(Math.abs(bal.num[i] - bal.num[i - 1]) - Math.abs(amt.num[i])) > 0.00005) breaks++;
      }
      out.push(['Running-balance breaks (file order)', breaks + ' of ' + checked + ' steps']);
    } else if (kind) {
      const status = get(/^status$/), amt = get(/^amount$/);
      if (status && amt) {
        const by = new Map();
        for (let i = 0; i < table.nRows; i++) {
          const k = String(status.raw[i]);
          const e = by.get(k) || [0, 0];
          e[0]++; e[1] += amt.num[i] || 0; by.set(k, e);
        }
        for (const [k, [n, total]] of by) out.push([k, n + ' rows, ' + money(total)]);
      }
    }
    return out;
  }

  return { isBlank, toNumber, toDate, detectDayFirst, findHeaderRow, looksTransposed, buildTable, detectFincore, suggest, extractSeries, describe, fincoreChecks };
});
