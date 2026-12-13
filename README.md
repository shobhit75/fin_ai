# fin_ai: private probability analyst

A static website that reads a spreadsheet and answers questions such as
"price band for the next 30 days at 90% confidence" or "chance it falls 5% within 3 months".

Everything runs in the visitor's browser. There is no server, API key or outside AI service.

## Run it

Open `index.html` in a browser, or serve the folder:

```bash
python3 -m http.server 8000   # then open http://localhost:8000
```

**GitHub Pages:** repository Settings → Pages → Deploy from a branch → `main`, folder `/ (root)`.

## What it accepts

`.xlsx .xls .xlsm .xlsb .ods .csv .tsv`, with any column names. It looks for the header row, guesses
the date and value columns, and lets you change every choice. Statements with years across the top can
be flipped. A sheet with no numbers is still shown, but cannot be modelled. Password-protected files
cannot be read.

### fincore

[fincore](https://github.com/shobhit75/fincore) has no Excel export of its own as of this writing, so fin_ai
recognises exports of its database tables by column name (snake_case or camelCase): `ledger_entries`,
`ledger_transactions`, `statements`, `statement_items`, `transfers`, `payment_intents`, `settlements`,
and settlement records. Ledger entries get debit/credit and per-transaction balance checks, and are
charted as daily net flow per account. Where a table has a status column, the chart starts with
successful rows only.

## The "agent"

It is **not a large language model**. A naive Bayes intent classifier and entity rules read the question,
pick a calculation, and report the result, with the steps under "How I got this". It understands English
questions about bands, above / below / between, touching a level, value at risk, accuracy and summaries.

The generative part is statistical: each model simulates thousands of possible futures.

| Model | Idea |
|---|---|
| Gaussian random walk | normal steps (geometric Brownian motion for prices) |
| Block bootstrap | resamples blocks of past moves |
| EWMA volatility | recent moves weigh more; resampled shocks |
| GARCH(1,1) | volatility clustering fitted by maximum likelihood |
| Ridge autoregression | regularised regression on recent lags (machine learning) |
| Nearest-neighbour analogues | what followed similar past states (machine learning) |
| Ensemble | equal mix of the above |

Each is backtested walk-forward. Models are ranked by pinball loss on older windows, and the 50/80/95%
coverage shown comes from newer windows that played no part in the ranking.

## Privacy

The page's Content Security Policy (`connect-src 'none'`, `form-action 'none'`) makes the browser block
fetch, XHR, WebSocket and form submissions from the page. No script or font is loaded from another site.
This protects data from the page as published here; anyone who can change the repository can change that,
and a hosting service still sees ordinary page visits.

## Limits

- Estimates from past values only. No news, fundamentals or events. Not financial advice.
- Coverage can differ a lot from the label, especially with short histories or changing markets.
- "Touch" probabilities use step values only, not intraday highs and lows.
- Horizons are counted in observations; for weekday data, holidays are not known.

## Develop

```bash
node --test tests/test.js
```

`vendor/xlsx.full.min.js` is SheetJS Community Edition 0.20.3 (Apache-2.0), taken from the npm package
`@e965/xlsx@0.20.3`, a community republish (the official download host was unreachable when this was built).
SHA-256 `cc015130aa8521e7f088f88898eba949ccdcbfb38df0bd129b44b7273c3a6f41`. To use the official build,
replace the file with the one from https://cdn.sheetjs.com/.
