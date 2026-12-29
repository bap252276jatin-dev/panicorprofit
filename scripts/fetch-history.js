'use strict';
/* Downloads real daily prices (Aug 2021 to Jul 2023) and writes game-data.json.
   Run once on a computer with normal internet:  npm run fetch-history
   Stocks: Yahoo Finance daily candles for NSE.
   Commodities: MCX files if you add them, otherwise an estimate from world prices (see README). */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const OUT = process.env.GAME_DATA_FILE || path.join(ROOT, 'game-data.json');
const MCX_DIR = process.env.MCX_DIR || path.join(ROOT, 'mcx');
const HOST = process.env.YAHOO_HOST || 'https://query1.finance.yahoo.com';
const FROM = '2021-08-02', TO = '2023-07-31';

/* [game symbol, Yahoo symbols to try, rough price on 2 Aug 2021 used only to print a warning] */
const STOCKS = [
  ['HDFCBANK', ['HDFCBANK.NS'], 1430], ['ICICIBANK', ['ICICIBANK.NS'], 685], ['INFY', ['INFY.NS'], 1620], ['TCS', ['TCS.NS'], 3200],
  ['TATAMOTORS', ['TMPV.NS', 'TATAMOTORS.NS'], 295], ['MARUTI', ['MARUTI.NS'], 7050], ['RELIANCE', ['RELIANCE.NS'], 2050], ['ONGC', ['ONGC.NS'], 116],
  ['BHARTIARTL', ['BHARTIARTL.NS'], 565], ['IDEA', ['IDEA.NS'], 8], ['HINDUNILVR', ['HINDUNILVR.NS'], 2340], ['ITC', ['ITC.NS'], 207],
  ['SUNPHARMA', ['SUNPHARMA.NS'], 780], ['CIPLA', ['CIPLA.NS'], 920], ['TATASTEEL', ['TATASTEEL.NS'], 143], ['HINDALCO', ['HINDALCO.NS'], 445],
  ['ZEEL', ['ZEEL.NS'], 205], ['SUNTV', ['SUNTV.NS'], 570], ['ZOMATAO', ['ETERNAL.NS', 'ZOMATO.NS'], 135], ['IRCTC', ['IRCTC.NS'], 465]
];
const OUNCE = 31.1034768;
const goldDuty = (date) => date < '2022-07-01' ? 0.1075 : 0.15;
const silverDuty = (date) => date < '2023-02-02' ? 0.1075 : 0.15;
const COMMODITIES = [
  ['GOLD', 'gold.csv', 'GC=F', (usd, fx, date) => usd / OUNCE * 10 * fx * (1 + goldDuty(date)), 47000],
  ['SILVER', 'silver.csv', 'SI=F', (usd, fx, date) => usd / OUNCE * 1000 * fx * (1 + silverDuty(date)), 63000],
  ['CRUDEOIL', 'crudeoil.csv', 'CL=F', (usd, fx) => usd * fx, 5000]
];
const r2 = (x) => Math.round(x * 100) / 100;
const localDate = (seconds, offset) => new Date((seconds + offset) * 1000).toISOString().slice(0, 10);

async function chart(symbols) {
  let problem;
  for (const symbol of symbols) {
    const start = Date.parse(FROM) / 1000 - 10 * 86400, end = Math.floor(Date.now() / 1000);
    const url = HOST + '/v8/finance/chart/' + encodeURIComponent(symbol) + '?period1=' + start + '&period2=' + end + '&interval=1d&events=split';
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(30_000) });
        if (!res.ok) throw Error('HTTP ' + res.status);
        const r = (await res.json()).chart?.result?.[0];
        const q = r?.indicators?.quote?.[0];
        if (!r?.timestamp?.length || !q) throw Error('no price rows');
        const offset = r.meta?.gmtoffset || 0, rows = new Map();
        r.timestamp.forEach((t, i) => {
          const [o, h, l, c] = [q.open[i], q.high[i], q.low[i], q.close[i]];
          if ([o, h, l, c].every((v) => v > 0)) rows.set(localDate(t, offset), { o, h: Math.max(o, h, l, c), l: Math.min(o, h, l, c), c });
        });
        if (![...rows.keys()].some((date) => date <= '2021-08-10')) throw Error('no prices for August 2021');
        /* Yahoo divides old prices by every later split. Undo splits made after the game window so prices look like they did then. */
        const later = Object.values(r.events?.splits || {}).filter((s) => localDate(s.date, offset) > TO).reduce((k, s) => k * s.numerator / s.denominator, 1);
        for (const row of rows.values()) for (const k of ['o', 'h', 'l', 'c']) row[k] *= later;
        return { symbol, rows };
      } catch (e) {
        problem = symbol + ': ' + e.message;
        if (attempt < 3) await new Promise((done) => setTimeout(done, attempt * 1500));
      }
    }
  }
  throw Error(problem);
}

function readMcx(file) {
  if (!fs.existsSync(file)) return null;
  const lines = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter((l) => l.trim());
  const cells = (l) => (l.match(/("([^"]*)"|[^,]*)(,|$)/g) || []).map((x) => x.replace(/,$/, '').replace(/^"|"$/g, '').trim());
  const head = cells(lines[0]).map((h) => h.toLowerCase());
  const col = Object.fromEntries(['date', 'open', 'high', 'low', 'close'].map((n) => [n, head.indexOf(n)]));
  if (Object.values(col).some((i) => i < 0)) throw Error(path.basename(file) + ' needs the columns Date, Open, High, Low, Close');
  const rows = new Map();
  for (const line of lines.slice(1)) {
    const c = cells(line), text = c[col.date];
    const dmy = /^(\d{1,2})[-/ ]([A-Za-z]{3}|\d{1,2})[-/ ](\d{4})$/.exec(text);
    const month = dmy && (/\d/.test(dmy[2]) ? Number(dmy[2]) : 'janfebmaraprmayjunjulaugsepoctnovdec'.indexOf(dmy[2].toLowerCase()) / 3 + 1);
    const date = dmy ? dmy[3] + '-' + String(month).padStart(2, '0') + '-' + dmy[1].padStart(2, '0') : /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : null;
    const [o, h, l, close] = ['open', 'high', 'low', 'close'].map((n) => Number(c[col[n]].replace(/,/g, '')));
    if (!date || ![o, h, l, close].every((v) => v > 0)) throw Error(path.basename(file) + ' has a row that cannot be read: ' + line.slice(0, 80) + ' (write dates as DD-MM-YYYY or YYYY-MM-DD)');
    rows.set(date, { o, h, l, c: close });
  }
  return rows;
}

/* Put a series on the NSE calendar. A missing day repeats the last close. */
function align(rows, dates, sym) {
  const sorted = [...rows.keys()].sort();
  let last = rows.get(sorted.filter((x) => x <= dates[0]).at(-1)), missing = 0;
  if (!last) throw Error(sym + ' has no price on or before ' + dates[0]);
  const out = { o: [], h: [], l: [], c: [] };
  for (const date of dates) {
    const row = rows.get(date);
    if (row) last = row; else missing++;
    const use = row || { o: last.c, h: last.c, l: last.c, c: last.c };
    for (const k of ['o', 'h', 'l', 'c']) out[k].push(r2(use[k]));
  }
  if (missing > dates.length * 0.05) throw Error(sym + ' is missing ' + missing + ' of ' + dates.length + ' days');
  return out;
}

async function main() {
  const series = {}, sources = {}, warnings = [], raw = {};
  for (const [sym, symbols] of STOCKS) {
    process.stdout.write('Downloading ' + sym + ' ... ');
    const got = await chart(symbols);
    raw[sym] = got.rows; sources[sym] = 'Yahoo Finance ' + got.symbol;
    console.log('ok (' + got.symbol + ')');
  }
  const seen = new Map();
  for (const rows of Object.values(raw)) for (const date of rows.keys()) if (date >= FROM && date <= TO) seen.set(date, (seen.get(date) || 0) + 1);
  const dates = [...seen].filter(([, n]) => n >= STOCKS.length / 2).map(([date]) => date).sort();
  if (dates.length < 470) throw Error('Only ' + dates.length + ' market days found; expected about 495. Try again later.');
  for (const [sym] of STOCKS) series[sym] = align(raw[sym], dates, sym);

  let fx;
  for (const [sym, file, yahoo, convert] of COMMODITIES) {
    const own = readMcx(path.join(MCX_DIR, file));
    if (own) { series[sym] = align(own, dates, sym); sources[sym] = 'MCX file mcx/' + file; continue; }
    process.stdout.write('Downloading ' + sym + ' ... ');
    fx = fx || (await chart(['INR=X', 'USDINR=X'])).rows;
    const world = (await chart([yahoo])).rows, rows = new Map();
    const fxDates = [...fx.keys()].sort();
    for (const [date, row] of world) {
      const at = fxDates.filter((x) => x <= date).at(-1);
      if (at) rows.set(date, Object.fromEntries(['o', 'h', 'l', 'c'].map((k) => [k, convert(row[k], fx.get(at).c, date)])));
    }
    series[sym] = align(rows, dates, sym);
    sources[sym] = 'Estimate: Yahoo ' + yahoo + ' x USD/INR' + (sym === 'CRUDEOIL' ? '' : ' + import duty');
    console.log('ok (estimate)');
  }

  console.log('\n' + dates.length + ' market days, ' + dates[0] + ' to ' + dates.at(-1) + '\n');
  for (const [sym, , a, b, c] of [...STOCKS.map(([s, y, e]) => [s, y, e]), ...COMMODITIES.map(([s, , y, , e]) => [s, y, e])]) {
    const start = series[sym].c[0], end = series[sym].c.at(-1);
    console.log(sym.padEnd(11), String(start).padStart(10), '->', String(end).padStart(10), ' ', sources[sym]);
    if (Math.abs(start / a - 1) > 0.2) warnings.push(sym + ' starts at ' + start + ' but about ' + a + ' was expected. Check it.');
    series[sym].c.forEach((v, i) => { if (i && Math.abs(v / series[sym].c[i - 1] - 1) > 0.25) warnings.push(sym + ' moved ' + r2((v / series[sym].c[i - 1] - 1) * 100) + '% on ' + dates[i] + '. Check that this is real.'); });
  }
  if (warnings.length) console.log('\nPlease check:\n- ' + warnings.join('\n- '));
  fs.writeFileSync(OUT + '.tmp', JSON.stringify({ createdAt: new Date().toISOString(), dates, sources, series }));
  fs.renameSync(OUT + '.tmp', OUT);
  console.log('\nSaved ' + OUT + '. Restart the app and commit this file before you deploy.');
}
if (require.main === module) main().catch((e) => { console.error('\nStopped: ' + e.message + '\nNothing was changed. Check the internet connection and run it again.'); process.exit(1); });
module.exports = { readMcx, align };
