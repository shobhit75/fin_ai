/* Local query agent: understand the question, pick a tool, run it, explain the result.
   No language model and no network: a small naive Bayes intent classifier plus entity rules. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./models.js'), require('./data.js'));
  else root.FinAgent = factory(root.FinModels, root.FinData);
})(this, function (M, D) {
  'use strict';

  const TRAINING = {
    band: ['what is the price band', 'estimate the range next month', 'probability band for 30 days', 'where will the price be', 'forecast the value', 'predict price next week', 'expected range in 10 days', 'likely level by march', 'give me an estimate', 'confidence interval for the close'],
    above: ['probability it goes above', 'chance price will be higher than', 'odds of being over', 'will it exceed', 'likelihood of more than', 'chance of rising'],
    below: ['probability it falls below', 'chance price will be lower than', 'odds of being under', 'will it drop', 'likelihood of less than', 'chance of falling'],
    between: ['probability it stays between', 'chance of ending within the range', 'odds it is from this to that'],
    touch: ['chance it will touch', 'probability of hitting the target', 'will it ever reach', 'does it cross the level at any time', 'hit the stop loss'],
    risk: ['value at risk', 'how much can i lose', 'worst case loss', 'expected shortfall', 'downside risk', 'var at 99'],
    backtest: ['how accurate is the model', 'show the backtest', 'which model are you using', 'can i trust this', 'calibration of the bands', 'compare models'],
    summary: ['summarise the data', 'describe this file', 'what is the average', 'show statistics', 'what is the highest and lowest', 'total amount'],
    help: ['help', 'what can you do', 'how do i ask', 'hello'],
  };

  const tokens = s => s.toLowerCase().replace(/[^a-z\s]/g, ' ').split(/\s+/).filter(Boolean);

  const NB = (() => {
    const vocab = new Set(), classes = {};
    for (const [k, list] of Object.entries(TRAINING)) {
      const counts = new Map();
      let total = 0;
      for (const s of list) for (const t of tokens(s)) { counts.set(t, (counts.get(t) || 0) + 1); total++; vocab.add(t); }
      classes[k] = { counts, total };
    }
    return text => {
      const ws = tokens(text).filter(t => vocab.has(t));
      if (!ws.length) return null;
      let best = null, score = -Infinity;
      for (const [k, c] of Object.entries(classes)) {
        const s = ws.reduce((a, t) => a + Math.log(((c.counts.get(t) || 0) + 0.3) / (c.total + 0.3 * vocab.size)), 0);
        if (s > score) { score = s; best = k; }
      }
      return best;
    };
  })();

  function intentOf(q) {
    const s = q.toLowerCase();
    if (/\b(should i|shall i)\b.*\b(buy|sell|invest|hold)\b|\brecommend\b|\bis it a good (buy|investment)\b/.test(s)) return 'advice';
    if (/value[- ]at[- ]risk|\bvar\b|expected shortfall|\bcvar\b|how much (can|could|might) i lose|worst[- ]case/.test(s)) return 'risk';
    if (/back ?test|accura|calibrat|which model|what model|trust|reliab/.test(s)) return 'backtest';
    if (/\b(touch|touches|hit|hits|ever reach|reach|reaches|at any (time|point))\b/.test(s)) return 'touch';
    if (/\bbetween\b.*\band\b/.test(s) && /\d/.test(s.split('between')[1])) return 'between';
    if (/\b(above|over|exceeds?|higher than|more than|greater than|rises?|gains?|up by|cross(es)?)\b/.test(s)) return 'above';
    if (/\b(below|under|lower than|less than|falls?|drops?|declines?|down by|loses?)\b/.test(s)) return 'below';
    if (/\b(band|range|interval|forecast|predict|estimate|where|expected price)\b/.test(s)) return 'band';
    if (/summar|describe|statistic|average|\bmean\b|median|highest|lowest|\btotal\b|volatility/.test(s)) return 'summary';
    return NB(s);
  }

  const UNIT_DAYS = { day: 1, week: 7, month: 30.4375, quarter: 91.3125, year: 365.25 };

  /* gap: median calendar days between observations (null if undated). */
  function stepsFor(n, unit, gap, trading) {
    if (unit === 'step' || !gap) return Math.round(n);
    if (unit === 'day' && (trading || gap < 1.6)) return Math.round(n);
    return Math.max(1, Math.round((n * UNIT_DAYS[unit]) / gap));
  }

  /* Returns { horizon, text } and strips the matched phrase so its numbers are not read as prices. */
  function parseHorizon(q, ctx) {
    let s = q, horizon = null, m;
    const gap = ctx.gap;
    const take = (re, fn) => {
      if (horizon !== null) return;
      const x = s.match(re);
      if (!x) return;
      const h = fn(x);
      if (h !== null) { horizon = h; s = s.replace(x[0], ' '); }
    };
    take(/\b(?:by|on|until|till|before)\s+(\d{4}-\d{1,2}-\d{1,2}|\d{1,2}[\/-]\d{1,2}[\/-]\d{2,4}|\d{1,2}[ -][a-z]{3,9}[ ,-]+\d{4}|[a-z]{3,9}[ -]\d{4})/i, x => {
      const d = D.toDate(x[1], true);
      if (d === null || !ctx.lastDate || !gap) return null;
      if (d <= ctx.lastDate) { ctx.pastDate = true; return null; }
      const days = (d - ctx.lastDate) / 86400000;
      /* daily market data skips weekends: count weekdays */
      return Math.max(1, Math.round(ctx.weekdaysOnly ? (days * 5) / 7 : days / gap));
    });
    take(/(\d+(?:\.\d+)?)\s*[- ]?\s*(trading\s+|business\s+|working\s+)?(day|week|month|quarter|year|step|period|row|session)s?\b/i, x => {
      const unit = /step|period|row|session/i.test(x[3]) ? 'step' : x[3].toLowerCase();
      let n = +x[1];
      if (ctx.weekdaysOnly && (unit === 'week' || unit === 'month' || unit === 'quarter' || unit === 'year')) return Math.max(1, Math.round((n * UNIT_DAYS[unit] * 5) / 7));
      return stepsFor(n, unit, gap, !!x[2]);
    });
    take(/\btomorrow\b|\bnext (day|session|period)\b/i, () => 1);
    take(/\b(?:next|in a|in one|one|a)\s+(week|month|quarter|year)\b/i, x => {
      const unit = x[1].toLowerCase();
      return ctx.weekdaysOnly ? Math.round((UNIT_DAYS[unit] * 5) / 7) : stepsFor(1, unit, gap);
    });
    return { horizon, rest: s };
  }

  function parseConfidence(s) {
    const m = s.match(/(\d{2}(?:\.\d+)?)\s*(?:%|percent)\s*(?:confidence|band|interval|range|probability|var\b|value)/i)
      || s.match(/(?:confidence|band|interval|var)\s*(?:level\s*)?(?:of|at|=)?\s*(\d{2}(?:\.\d+)?)\s*(?:%|percent)?/i)
      || s.match(/\bat\s+(\d{2}(?:\.\d+)?)\s*(?:%|percent)/i);
    if (!m) return { confidence: null, rest: s };
    const c = +m[1] / 100;
    return c > 0.5 && c < 1 ? { confidence: c, rest: s.replace(m[0], ' ') } : { confidence: null, rest: s };
  }

  /* Price levels in the question. "5%" means a move from the latest value. */
  function parseLevels(s, last, falling) {
    const out = [];
    const re = /(?:₹|rs\.?|inr|\$)?\s*([+-]?\d[\d,]*(?:\.\d+)?)\s*(%|percent|crores?\b|cr\b|lakhs?\b|lacs?\b|k\b|mn\b|bn\b)?/gi;
    let m;
    while ((m = re.exec(s))) {
      const unit = (m[2] || '').toLowerCase();
      if (unit === '%' || unit === 'percent') {
        const pct = +m[1].replace(/,/g, '') / 100;
        out.push({ value: last + Math.abs(last) * (falling ? -Math.abs(pct) : pct), pct: falling ? -Math.abs(pct) : pct });
      } else {
        const v = D.toNumber(m[1] + unit);
        if (v !== null) out.push({ value: v });
      }
    }
    return out;
  }

  function parse(question, ctx, memory) {
    memory = memory || {};
    ctx.pastDate = false;
    let intent = intentOf(question);
    let { horizon, rest } = parseHorizon(question, ctx);
    const c = parseConfidence(rest);
    rest = c.rest;
    const falling = intent === 'below' || /\b(fall|drop|down|lose|loss|decline)/i.test(question);
    const levels = ['above', 'below', 'between', 'touch', null].includes(intent) ? parseLevels(rest, ctx.last, falling) : [];
    /* follow-ups such as "what about 60 days?" or "and 1500?" reuse the previous intent */
    const followUp = /^\s*(and|what about|how about|same|now|also)\b/i.test(question) || (!intent && (horizon !== null || levels.length || c.confidence));
    if (followUp && memory.intent) intent = memory.intent;
    const series = (ctx.seriesNames || []).find(n => n && n.length > 1 && new RegExp('(^|[^a-z0-9])' + n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '([^a-z0-9]|$)', 'i').test(question)) || null;
    const column = (ctx.columnNames || []).find(n => question.toLowerCase().includes(n.toLowerCase())) || null;
    return {
      intent: intent || 'help',
      horizon: horizon !== null ? horizon : memory.horizon || null,
      confidence: c.confidence || (followUp ? memory.confidence : null) || null,
      levels: levels.length ? levels : followUp ? memory.levels || [] : [],
      series, column, pastDate: ctx.pastDate,
    };
  }

  const fmt = x => {
    const a = Math.abs(x);
    return x.toLocaleString('en-IN', { maximumFractionDigits: a >= 1000 ? 0 : a >= 1 ? 2 : 4, minimumFractionDigits: 0 });
  };
  const pct = p => (p > 0.995 ? 'over 99%' : p < 0.005 ? 'under 1%' : Math.round(p * 100) + '%');
  const modelName = id => (id === 'ensemble' ? 'Ensemble of all models' : M.MODELS.find(m => m.id === id).name);

  const HELP = 'Ask me things like:\n• price band for the next 30 days at 90% confidence\n• probability it goes above 1500 in 2 weeks\n• chance it touches 1200 within 3 months\n• probability of a 5% fall by 2027-03-31\n• value at risk at 99% for 10 days\n• how accurate is this?\n• summarise the data';

  /* env: { ctx, series:{values,dates}, run(horizon) -> forecast } */
  function answer(p, env) {
    const trace = ['Understood as: ' + p.intent + (p.horizon ? ', ' + p.horizon + ' steps' : '') + (p.confidence ? ', ' + p.confidence * 100 + '% confidence' : '') + (p.levels.length ? ', level ' + p.levels.map(l => fmt(l.value)).join(' and ') : '')];
    const say = (text, extra) => Object.assign({ text, trace }, extra);
    if (p.intent === 'help') return say(HELP);
    if (p.intent === 'advice') return say('I can’t tell you whether to buy, sell or hold, and nothing here is financial advice. I can give you the odds: ask for a price band, the chance of a fall, or value at risk, and weigh those against your own situation.');
    if (p.pastDate) return say('That date is not after the last row in your data (' + new Date(env.ctx.lastDate).toISOString().slice(0, 10) + '). Ask about a later date.');
    const values = env.series.values;
    if (p.intent === 'summary') {
      const s = D.describe(values);
      trace.push('Tool: descriptive statistics on ' + s.n + ' observations');
      return say(s.n + ' observations. Latest ' + fmt(values[s.n - 1]) + ', average ' + fmt(s.mean) + ', median ' + fmt(s.median) + ', range ' + fmt(s.min) + ' to ' + fmt(s.max) + ', standard deviation ' + fmt(s.sd) + ', total ' + fmt(s.sum) + '.');
    }
    if (['above', 'below', 'touch'].includes(p.intent) && !p.levels.length) return say('Which level? For example “' + (p.intent === 'below' ? 'below ' : 'above ') + fmt(env.ctx.last * (p.intent === 'below' ? 0.95 : 1.05)) + '” or “5%”.');
    if (p.intent === 'between' && p.levels.length < 2) return say('Give me both ends, for example “between ' + fmt(env.ctx.last * 0.95) + ' and ' + fmt(env.ctx.last * 1.05) + '”.');

    const f = env.run(p.horizon || 20);
    if (f.error) return say(f.error);
    const h = f.horizon;
    const when = h + (h === 1 ? ' step' : ' steps') + ' ahead';
    trace.push('Data: ' + values.length + ' observations, latest ' + fmt(f.last) + ', modelled as ' + { log: 'log returns', diff: 'changes', level: 'per-period amounts' }[f.transform]);
    const row = f.backtest && f.backtest.rows.find(r => r.id === f.model);
    if (f.backtest) trace.push('Backtested ' + f.backtest.rows.length + ' models at ' + f.backtest.horizon + ' steps; using ' + modelName(f.model));
    trace.push('Simulated ' + f.paths.length.toLocaleString('en-IN') + ' future paths');
    const trust = row ? '\nIn backtests at ' + f.backtest.horizon + (f.backtest.horizon === 1 ? ' step' : ' steps') + ', this model’s 80% band held the actual value ' + pct(row.cover80) + ' of the time (' + row.tests + ' tests).' : '';
    const warn = (p.horizon ? '' : '\nYou gave no horizon, so I used 20 steps.') + (f.warnings.length ? '\n⚠ ' + f.warnings.join(' ') : '');
    const done = text => say(text + trust + warn, { forecast: f });

    if (p.intent === 'backtest') {
      if (!f.backtest) return say('There isn’t enough history to backtest this series.' + warn, { forecast: f });
      return say('Using ' + modelName(f.model) + '. Coverage on the newer test windows: 50% band held ' + pct(row.cover50) + ', 80% band ' + pct(row.cover80) + ', 95% band ' + pct(row.cover95) + '. The closer each is to its label, the better calibrated. The full comparison is in the model table.' + warn, { forecast: f });
    }
    if (p.intent === 'above' || p.intent === 'below') {
      const L = p.levels[0].value;
      const prob = M.probability(f, h, v => (p.intent === 'above' ? v > L : v < L));
      trace.push('Tool: share of paths ' + p.intent + ' the level at step ' + h);
      return done('Estimated probability of being ' + p.intent + ' ' + fmt(L) + ' ' + when + ': ' + pct(prob) + '.');
    }
    if (p.intent === 'between') {
      const [a, b] = [p.levels[0].value, p.levels[1].value].sort((x, y) => x - y);
      return done('Estimated probability of being between ' + fmt(a) + ' and ' + fmt(b) + ' ' + when + ': ' + pct(M.probability(f, h, v => v >= a && v <= b)) + '.');
    }
    if (p.intent === 'touch') {
      const L = p.levels[0].value;
      trace.push('Tool: share of paths reaching the level at any step');
      return done('Estimated chance of reaching ' + fmt(L) + ' at least once within ' + h + ' steps: ' + pct(M.touchProbability(f, h, L)) + '; ending beyond it: ' + pct(M.probability(f, h, v => (L >= f.last ? v >= L : v <= L))) + '. Only step values are simulated, so intraday touches would make the true chance higher.');
    }
    if (p.intent === 'risk') {
      const c = p.confidence || 0.95;
      const r = M.valueAtRisk(f, h, c);
      trace.push('Tool: tail quantile and tail mean of simulated outcomes');
      return done(Math.round(c * 1000) / 10 + '% value at risk ' + when + ': ' + (r.var > 0 ? 'a fall of ' + fmt(r.var) + (f.last > 0 ? ' (' + (100 * r.var / f.last).toFixed(1) + '%)' : '') : 'no loss at this level') + ', per unit held. Average loss in the worst ' + Math.round((1 - c) * 1000) / 10 + '% of paths: ' + fmt(Math.max(0, r.es)) + '.');
    }
    const c = p.confidence || 0.8;
    const b = M.interval(f, h, c);
    trace.push('Tool: quantiles of simulated values at step ' + h);
    return done(Math.round(c * 1000) / 10 + '% probability band ' + when + ': ' + fmt(b.low) + ' to ' + fmt(b.high) + ', median ' + fmt(b.median) + ' (latest ' + fmt(f.last) + ').');
  }

  return { intentOf, parse, parseHorizon, answer, fmt, modelName, HELP };
});
