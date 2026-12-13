/* Generative time-series models, walk-forward backtest and probability queries. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.FinModels = factory();
})(this, function () {
  'use strict';

  const QS = [0.025, 0.05, 0.1, 0.25, 0.5, 0.75, 0.9, 0.95, 0.975];
  const MIN_POINTS = 12;

  function rng(seed) {
    let a = seed >>> 0;
    const uni = () => {
      a = (a + 0x6D2B79F5) >>> 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    return {
      uni,
      int: n => Math.floor(uni() * n),
      normal: () => Math.sqrt(-2 * Math.log(uni() || 1e-12)) * Math.cos(2 * Math.PI * uni()),
    };
  }

  const mean = a => a.reduce((s, x) => s + x, 0) / a.length;
  const variance = (a, m) => a.reduce((s, x) => s + (x - m) ** 2, 0) / Math.max(1, a.length - 1);

  function quantile(sorted, p) {
    const i = (sorted.length - 1) * p, lo = Math.floor(i);
    return sorted[lo] + (sorted[Math.min(lo + 1, sorted.length - 1)] - sorted[lo]) * (i - lo);
  }

  /* log: positive prices. diff: levels that can be <= 0. level: per-period flows. */
  function chooseTransform(values, isFlow) {
    if (isFlow) return 'level';
    return values.every(v => v > 0) ? 'log' : 'diff';
  }

  function toSteps(values, tf) {
    if (tf === 'level') return values.slice();
    const z = [];
    for (let i = 1; i < values.length; i++) z.push(tf === 'log' ? Math.log(values[i] / values[i - 1]) : values[i] - values[i - 1]);
    return z;
  }

  const advance = (tf, prev, z) => (tf === 'log' ? prev * Math.exp(z) : tf === 'diff' ? prev + z : z);

  /* A sample mean of returns is very noisy, so shrink drift toward zero by its t-statistic. */
  function drift(z, tf) {
    const m = mean(z);
    if (tf === 'level') return m;
    const v = variance(z, m);
    if (!v) return m;
    const t2 = (m * m * z.length) / v;
    return m * (t2 / (t2 + 4));
  }

  function nelderMead(f, x0, iter) {
    const n = x0.length;
    let simplex = [x0];
    for (let i = 0; i < n; i++) simplex.push(x0.map((v, j) => (i === j ? v + 0.5 : v)));
    let pts = simplex.map(x => ({ x, f: f(x) }));
    const combine = (c, w, t) => c.map((v, i) => v + t * (v - w[i]));
    for (let k = 0; k < iter; k++) {
      pts.sort((a, b) => a.f - b.f);
      if (Math.abs(pts[n].f - pts[0].f) < 1e-9) break;
      const c = x0.map((_, i) => pts.slice(0, n).reduce((s, p) => s + p.x[i], 0) / n);
      const w = pts[n].x;
      const r = combine(c, w, 1), fr = f(r);
      if (fr < pts[0].f) {
        const e = combine(c, w, 2), fe = f(e);
        pts[n] = fe < fr ? { x: e, f: fe } : { x: r, f: fr };
      } else if (fr < pts[n - 1].f) pts[n] = { x: r, f: fr };
      else {
        const s = combine(c, w, -0.5), fs = f(s);
        if (fs < pts[n].f) pts[n] = { x: s, f: fs };
        else pts = pts.map((p, i) => {
          if (!i) return p;
          const x = p.x.map((v, j) => (v + pts[0].x[j]) / 2);
          return { x, f: f(x) };
        });
      }
    }
    pts.sort((a, b) => a.f - b.f);
    return pts[0].x;
  }

  /* GARCH(1,1) by Gaussian maximum likelihood with variance targeting. */
  function fitGarch(e) {
    const v = variance(e, 0) || 1e-12;
    const params = x => {
      const persist = 0.999 / (1 + Math.exp(-x[0]));
      const share = 1 / (1 + Math.exp(-x[1]));
      return { alpha: persist * share, beta: persist * (1 - share), omega: v * (1 - persist) };
    };
    const nll = x => {
      const p = params(x);
      let h = v, s = 0;
      for (let i = 0; i < e.length; i++) {
        s += Math.log(h) + (e[i] * e[i]) / h;
        h = p.omega + p.alpha * e[i] * e[i] + p.beta * h;
      }
      return Number.isFinite(s) ? s : 1e18;
    };
    return params(nelderMead(nll, [2.5, -2], 120));
  }

  function filteredSimulator(z, tf, p) {
    const mu = drift(z, tf);
    const e = z.map(x => x - mu);
    let h = variance(e, 0) || 1e-12;
    const std = [];
    for (const x of e) {
      std.push(x / Math.sqrt(h));
      h = p.omega + p.alpha * x * x + p.beta * h;
    }
    const scale = Math.sqrt(variance(std, mean(std))) || 1;
    const m = mean(std);
    const res = std.map(s => (s - m) / scale);
    const h0 = h;
    return (H, R) => {
      const out = new Float64Array(H);
      let hh = h0;
      for (let t = 0; t < H; t++) {
        const x = Math.sqrt(hh) * res[R.int(res.length)];
        out[t] = mu + x;
        hh = p.omega + p.alpha * x * x + p.beta * hh;
      }
      return out;
    };
  }

  function solve(A, b) {
    const n = b.length;
    for (let c = 0; c < n; c++) {
      let p = c;
      for (let r = c + 1; r < n; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
      [A[c], A[p]] = [A[p], A[c]];
      [b[c], b[p]] = [b[p], b[c]];
      for (let r = c + 1; r < n; r++) {
        const f = A[r][c] / (A[c][c] || 1e-12);
        for (let k = c; k < n; k++) A[r][k] -= f * A[c][k];
        b[r] -= f * b[c];
      }
    }
    const x = new Array(n).fill(0);
    for (let r = n - 1; r >= 0; r--) {
      let s = b[r];
      for (let k = r + 1; k < n; k++) s -= A[r][k] * x[k];
      x[r] = s / (A[r][r] || 1e-12);
    }
    return x;
  }

  const MODELS = [
    {
      id: 'gauss', name: 'Gaussian random walk', math: 'i.i.d. normal steps (geometric Brownian motion for prices)',
      fit(z, tf) {
        const mu = drift(z, tf), sd = Math.sqrt(variance(z, mean(z)));
        return (H, R) => Float64Array.from({ length: H }, () => mu + sd * R.normal());
      },
    },
    {
      id: 'boot', name: 'Block bootstrap', math: 'resamples contiguous blocks of history; keeps fat tails',
      fit(z, tf) {
        const shift = drift(z, tf) - mean(z);
        const L = Math.max(1, Math.min(10, Math.round(Math.cbrt(z.length))));
        return (H, R) => {
          const out = new Float64Array(H);
          for (let t = 0; t < H;) {
            const s = R.int(z.length - L + 1);
            for (let j = 0; j < L && t < H; j++, t++) out[t] = z[s + j] + shift;
          }
          return out;
        };
      },
    },
    {
      id: 'ewma', name: 'EWMA volatility', math: 'RiskMetrics λ = 0.94 variance with resampled shocks',
      fit(z, tf) { return filteredSimulator(z, tf, { omega: 0, alpha: 0.06, beta: 0.94 }); },
    },
    {
      id: 'garch', name: 'GARCH(1,1)', math: 'maximum-likelihood volatility clustering with resampled shocks',
      fit(z, tf) {
        const mu = drift(z, tf);
        return filteredSimulator(z, tf, fitGarch(z.map(x => x - mu)));
      },
    },
    {
      id: 'ridge', name: 'Ridge autoregression (ML)', math: 'L2-regularised regression on 5 lags and a 20-step mean, residual bootstrap',
      fit(z) {
        const W = 20;
        if (z.length < W + 15) return null;
        const m = mean(z), s = Math.sqrt(variance(z, m)) || 1;
        const u = z.map(x => (x - m) / s);
        const feats = (arr, t) => {
          let avg = 0;
          for (let k = t - W; k < t; k++) avg += arr[k];
          return [1, arr[t - 1], arr[t - 2], arr[t - 3], arr[t - 4], arr[t - 5], avg / W];
        };
        const d = 7, A = Array.from({ length: d }, () => new Array(d).fill(0)), b = new Array(d).fill(0);
        const X = [];
        for (let t = W; t < u.length; t++) {
          const f = feats(u, t);
          X.push(f);
          for (let i = 0; i < d; i++) { b[i] += f[i] * u[t]; for (let j = 0; j < d; j++) A[i][j] += f[i] * f[j]; }
        }
        for (let i = 1; i < d; i++) A[i][i] += 10;
        const w = solve(A, b);
        const dot = f => f.reduce((acc, x, i) => acc + x * w[i], 0);
        const res = X.map((f, i) => u[W + i] - dot(f));
        const tail = u.slice(-W);
        return (H, R) => {
          const buf = tail.slice();
          const out = new Float64Array(H);
          for (let t = 0; t < H; t++) {
            let y = dot(feats(buf, buf.length)) + res[R.int(res.length)];
            y = Math.max(-25, Math.min(25, y));
            buf.push(y);
            out[t] = m + s * y;
          }
          return out;
        };
      },
    },
    {
      id: 'knn', name: 'Nearest-neighbour analogues (ML)', math: 'samples what followed the most similar past states (recent trend and volatility)',
      fit(z) {
        const W = 10;
        if (z.length < W + 25) return null;
        const state = (arr, t) => {
          let m = 0, q = 0;
          for (let k = t - W; k < t; k++) { m += arr[k]; q += arr[k] * arr[k]; }
          m /= W;
          return [m, Math.sqrt(Math.max(0, q / W - m * m)), arr[t - 1]];
        };
        const S = [];
        for (let t = W; t < z.length; t++) S.push(state(z, t));
        const sc = [0, 1, 2].map(i => { const col = S.map(x => x[i]); return Math.sqrt(variance(col, mean(col))) || 1; });
        const K = Math.max(10, Math.round(Math.sqrt(S.length) * 2));
        const tail = z.slice(-W);
        const cache = new Map();
        const near = q => {
          const key = q.map((v, i) => Math.round((v / sc[i]) * 4)).join();
          let n = cache.get(key);
          if (!n) {
            n = S.map((x, i) => [x.reduce((a, v, j) => a + ((v - q[j]) / sc[j]) ** 2, 0), i])
              .sort((a, b) => a[0] - b[0]).slice(0, K).map(p => p[1] + W);
            cache.set(key, n);
          }
          return n;
        };
        return (H, R) => {
          const buf = tail.slice();
          const out = new Float64Array(H);
          let idx;
          for (let t = 0; t < H; t++) {
            if (t % 5 === 0) idx = near(state(buf, buf.length));
            const x = z[idx[R.int(idx.length)]];
            buf.push(x);
            out[t] = x;
          }
          return out;
        };
      },
    },
  ];

  /* Returns paths as rows of values (not steps). */
  function simulate(modelId, values, tf, H, nPaths, seed) {
    const z = toSteps(values, tf).slice(-1500);
    const ids = modelId === 'ensemble' ? MODELS.map(m => m.id) : [modelId];
    const sims = ids.map(id => MODELS.find(m => m.id === id).fit(z, tf)).filter(Boolean);
    if (!sims.length) return null;
    const R = rng(seed);
    const last = values[values.length - 1];
    const paths = [];
    for (let p = 0; p < nPaths; p++) {
      const steps = sims[p % sims.length](H, R);
      const path = new Float64Array(H);
      let v = last;
      for (let t = 0; t < H; t++) { v = advance(tf, v, steps[t]); path[t] = v; }
      paths.push(path);
    }
    return paths;
  }

  function bandsOf(paths) {
    const H = paths[0].length, out = [], col = new Float64Array(paths.length);
    for (let t = 0; t < H; t++) {
      for (let p = 0; p < paths.length; p++) col[p] = paths[p][t];
      col.sort();
      out.push(QS.map(q => quantile(col, q)));
    }
    return out;
  }

  const pinball = (q, pred, actual) => (actual >= pred ? q * (actual - pred) : (1 - q) * (pred - actual));

  /* Walk-forward: every forecast sees only data before its origin. Models are ranked on the
     older half of the origins; coverage is reported on the newer half, which played no part in ranking. */
  function backtest(values, tf, H, opts) {
    opts = opts || {};
    const n = values.length;
    const minTrain = Math.min(Math.max(40, Math.floor(n * 0.4)), 500);
    const h = Math.max(1, Math.min(H, Math.floor((n - minTrain) / 8)));
    const span = n - h - minTrain;
    if (span < 9) return null;
    const count = Math.min(opts.origins || 60, span + 1);
    const origins = Array.from({ length: count }, (_, i) => minTrain + Math.round((i * span) / Math.max(1, count - 1)));
    const half = Math.floor(count / 2);
    const ids = MODELS.map(m => m.id).concat('ensemble');
    const rows = [];
    for (const id of ids) {
      let sel = 0, loss = 0, c50 = 0, c80 = 0, c95 = 0, used = 0, tested = 0;
      for (let i = 0; i < count; i++) {
        const o = origins[i];
        const paths = simulate(id, values.slice(Math.max(0, o - 750), o), tf, h, id === 'ensemble' ? 360 : 240, 1000 + i);
        if (!paths) break;
        const end = Float64Array.from(paths, p => p[h - 1]).sort();
        const actual = values[o + h - 1];
        const q = QS.map(p => quantile(end, p));
        const l = QS.reduce((s, p, k) => s + pinball(p, q[k], actual), 0) / QS.length;
        used++;
        if (i < half) sel += l;
        else {
          tested++;
          loss += l;
          if (actual >= q[3] && actual <= q[5]) c50++;
          if (actual >= q[2] && actual <= q[6]) c80++;
          if (actual >= q[0] && actual <= q[8]) c95++;
        }
      }
      if (used === count) rows.push({ id, selectLoss: sel / half, loss: loss / tested, cover50: c50 / tested, cover80: c80 / tested, cover95: c95 / tested, tests: tested });
    }
    if (!rows.length) return null;
    rows.sort((a, b) => a.selectLoss - b.selectLoss);
    const independent = Math.max(1, Math.floor((span / 2) / h) + 1);
    return { horizon: h, requested: H, rows, best: rows[0].id, independent };
  }

  function forecast(values, opts) {
    if (values.length < MIN_POINTS) return { error: 'I need at least ' + MIN_POINTS + ' observations to estimate a probability band; this series has ' + values.length + '.' };
    const tf = opts.transform && opts.transform !== 'auto' ? opts.transform : chooseTransform(values, opts.isFlow);
    if (tf === 'log' && values.some(v => v <= 0)) return { error: 'Log returns need every value to be above zero.' };
    const H = Math.max(1, Math.min(750, Math.round(opts.horizon || 20)));
    const bt = opts.backtest === undefined ? backtest(values, tf, H) : opts.backtest;
    let model = opts.model && opts.model !== 'auto' ? opts.model : bt ? bt.best : 'ensemble';
    const nPaths = opts.paths || 8000;
    let paths = simulate(model, values, tf, H, nPaths, opts.seed || 42);
    if (!paths) { model = 'ensemble'; paths = simulate(model, values, tf, H, nPaths, opts.seed || 42); }
    const warnings = [];
    if (values.length < 60) warnings.push('Only ' + values.length + ' observations: treat these bands as rough.');
    if (!bt) warnings.push('Too little history to backtest, so calibration is unverified.');
    else if (bt.horizon < H) warnings.push('History only supports backtesting ' + bt.horizon + ' steps ahead, not ' + H + '.');
    if (bt && bt.independent < 10) warnings.push('The backtest has only about ' + bt.independent + ' non-overlapping test windows, so coverage figures are noisy.');
    if (H > values.length / 4) warnings.push('The horizon is long compared with the history: this is extrapolation.');
    return { model, transform: tf, horizon: H, last: values[values.length - 1], paths, bands: bandsOf(paths), backtest: bt, warnings };
  }

  /* Probability queries on simulated paths. */
  function endValues(f, step) { return Float64Array.from(f.paths, p => p[step - 1]).sort(); }

  function probability(f, step, test) {
    let k = 0;
    for (const p of f.paths) if (test(p[step - 1])) k++;
    return k / f.paths.length;
  }

  function touchProbability(f, step, level) {
    const up = level >= f.last;
    let k = 0;
    for (const p of f.paths) {
      for (let t = 0; t < step; t++) if (up ? p[t] >= level : p[t] <= level) { k++; break; }
    }
    return k / f.paths.length;
  }

  function interval(f, step, confidence) {
    const e = endValues(f, step), a = (1 - confidence) / 2;
    return { low: quantile(e, a), median: quantile(e, 0.5), high: quantile(e, 1 - a) };
  }

  /* Loss measured from the latest value; positive means a fall. */
  function valueAtRisk(f, step, confidence) {
    const e = endValues(f, step);
    const q = quantile(e, 1 - confidence);
    const tail = Array.from(e).filter(x => x <= q);
    return { var: f.last - q, es: f.last - mean(tail.length ? tail : [q]), level: q };
  }

  return { QS, MODELS, MIN_POINTS, rng, quantile, chooseTransform, toSteps, drift, fitGarch, simulate, bandsOf, backtest, forecast, probability, touchProbability, interval, valueAtRisk };
});
