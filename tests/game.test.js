'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { spawn } = require('node:child_process');
const { createServer } = require('node:net');
const http = require('node:http');
const { once } = require('node:events');
const { mkdtemp, rm, writeFile, readFile, mkdir } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { drawWinners, INSTRUMENTS } = require('../game');
const ROOT = path.resolve(__dirname, '..');
const wait = (ms) => new Promise((done) => setTimeout(done, ms));

/* Invented prices, used only by these tests. */
function fakeHistory(days = 100) {
  const dates = [], t = Date.parse('2021-08-02');
  for (let i = 0; dates.length < days; i++) { const d = new Date(t + i * 86400000); if (d.getUTCDay() % 6) dates.push(d.toISOString().slice(0, 10)); }
  const series = {};
  INSTRUMENTS.forEach(({ sym }, k) => {
    const c = dates.map((_, i) => 100 + k * 10 + Math.sin(i / 3 + k) * 5), o = c.map((v) => v - 1);
    series[sym] = { o, h: c.map((v) => v + 2), l: c.map((v) => v - 3), c };
  });
  return { test: true, dates, series, sources: {} };
}
async function freePort() { const s = createServer().listen(0, '127.0.0.1'); await once(s, 'listening'); const { port } = s.address(); await new Promise((r) => s.close(r)); return port; }

async function rig(t, { data = true } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'tvesh-game-')), clock = path.join(dir, 'time'), preload = path.join(dir, 'clock.cjs');
  let now = Date.parse('2026-12-29T06:00:00Z'), child;
  await writeFile(clock, String(now));
  await writeFile(preload, `const fs=require('node:fs');let v=0;Date.now=()=>{const n=Number(fs.readFileSync(${JSON.stringify(clock)},'utf8'));if(n)v=n;return v;};`);
  const file = path.join(dir, 'game.json');
  if (data) await writeFile(file, JSON.stringify(fakeHistory()));
  const port = await freePort(), base = 'http://127.0.0.1:' + port;
  const x = {
    async start() {
      child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: { ...process.env, PORT: String(port), ADMIN_PASSWORD: 'game-test', DATA_FILE: path.join(dir, 'state.json'), GAME_DATA_FILE: file,
        DATABASE_URL: '', BREVO_API_KEY: '', STAGE_RSS_DISABLED: '1', NODE_OPTIONS: '--require=' + preload } });
      for (let i = 0; i < 100; i++) { try { if ((await fetch(base + '/healthz')).ok) return; } catch {} await wait(50); }
      throw Error('Server did not start');
    },
    async stop() { if (child && child.exitCode === null && child.signalCode === null) { const e = once(child, 'exit'); child.kill(); await e; } },
    async pass(ms) { now += ms; await writeFile(clock, String(now)); await wait(320); },
    async req(route, body, headers = {}) {
      const r = await fetch(base + route, { method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
      return { status: r.status, body: await r.json() };
    },
    admin: (action, more) => x.req('/api/admin/game', { action, ...more }, { 'x-admin-key': 'game-test' }),
    old: (action, more) => x.req('/api/admin/action', { action, ...more }, { 'x-admin-key': 'game-test' }),
    state: async () => (await x.req('/api/admin/game', undefined, { 'x-admin-key': 'game-test' })).body,
    screen: async () => (await x.req('/api/game/screen')).body,
    async login(team) { const r = await x.req('/api/login', { userId: team.id, pin: team.pin }); assert.equal(r.status, 200); team.h = { 'x-token': r.body.token }; },
    me: async (team) => (await x.req('/api/game/me', undefined, team.h)).body,
    bid: (team, body) => x.req('/api/game/bid', body, team.h),
    text: async (route) => (await fetch(base + route)).text()
  };
  t.after(async () => { await x.stop(); await rm(dir, { recursive: true, force: true }); });
  await x.start();
  return x;
}

test('the draw is fair and never picks a team twice', () => {
  const ids = Array.from({ length: 17 }, (_, i) => i), hits = Array(17).fill(0);
  for (let n = 0; n < 17000; n++) { const w = drawWinners(ids); assert.equal(new Set(w).size, 10); w.forEach((i) => hits[i]++); }
  assert.ok(hits.every((h) => Math.abs(h - 10000) < 400), 'each team wins about 10/17 of the time: ' + hits);
  assert.deepEqual(drawWinners(ids.slice(0, 7)).sort(), [0, 1, 2, 3, 4, 5, 6]);
});

for (const count of [8, 12, 17]) test('full IPO with ' + count + ' teams', { timeout: 60_000 }, async (t) => {
  const x = await rig(t), names = Array.from({ length: count }, (_, i) => 'Team ' + (i + 1));
  const teams = (await x.admin('createTeams', { names: names.join('\n') })).body.created;
  assert.equal(teams.length, count);
  assert.equal((await x.admin('start')).status, 200);
  await Promise.all(teams.map(x.login));
  assert.equal((await x.me(teams[0])).me.cash, 1_000_000);
  assert.equal((await x.bid(teams[0], { lots: 1, price: 76 })).status, 400, 'no bids in the pitch stage');
  assert.equal((await x.admin('next', { from: 'PITCH' })).status, 200);

  for (const bad of [{ lots: 0, price: 76 }, { lots: 3, price: 76 }, { lots: 1.5, price: 76 }, { lots: 1, price: 71 }, { lots: 1, price: 77 }, { lots: 1, price: 75.5 }, { lots: '2', price: '76' }, {}])
    assert.equal((await x.bid(teams[0], bad)).status, 400, JSON.stringify(bad));
  assert.equal((await x.req('/api/game/bid', { lots: 1, price: 76 })).status, 401);

  /* Last team skips, second last bids below the cut-off, everyone else bids 76. All at once, after a first bid that is then edited. */
  const plan = teams.map((_, i) => i === count - 1 ? { skip: true } : { lots: i % 2 + 1, price: i === count - 2 ? 74 : 76 });
  await Promise.all(teams.map((team) => x.bid(team, { lots: 2, price: 72 })));
  assert.ok((await Promise.all(teams.map((team, i) => x.bid(team, plan[i])))).every((r) => r.status === 200));
  for (const [i, team] of teams.entries()) {
    const { me } = await x.me(team), block = plan[i].skip ? 0 : plan[i].lots * plan[i].price * 550;
    assert.equal(me.blocked, block); assert.equal(me.cash, 1_000_000 - block); assert.equal(me.equity, 1_000_000);
  }
  /* Nothing secret reaches teams or the projector before its stage. */
  for (const view of [await x.me(teams[0]), await x.screen()]) {
    assert.ok(!('cutoff' in view.ipo) && !('listPrice' in view.ipo) && !('eligible' in view.ipo));
    assert.doesNotMatch(JSON.stringify(view), /116|settings|"pin"/);
  }
  /* A server restart must not lose bids. */
  await x.stop(); await x.start(); await Promise.all(teams.map(x.login));
  assert.deepEqual((await x.me(teams[0])).ipo.myBid, { lots: 1, price: 76, blocked: 41800 });

  await x.pass(299_000);
  assert.equal((await x.bid(teams[0], { lots: 1, price: 76 })).status, 200, 'one second left');
  await x.pass(1_000);
  assert.match((await x.bid(teams[0], { lots: 2, price: 76 })).body.error, /closed/);
  assert.equal((await x.admin('draw')).status, 400, 'no draw before the allotment stage');
  assert.equal((await x.admin('next', { from: 'BIDDING' })).status, 200);
  assert.equal((await x.admin('next', { from: 'BIDDING' })).status, 400, 'a double click does not skip a stage');
  const eligible = count - 2, winners = Math.min(10, eligible), closed = await x.screen();
  assert.deepEqual([closed.ipo.cutoff, closed.ipo.eligible, closed.ipo.subscribed], [76, eligible, eligible / 10]);
  assert.ok(!('listPrice' in closed.ipo));
  await x.admin('next', { from: 'CLOSED' });
  assert.equal((await x.admin('list')).status, 400, 'no listing before the draw');

  const draws = await Promise.all([x.admin('draw'), x.admin('draw'), x.admin('draw')]);
  assert.equal(draws.filter((r) => r.status === 200).length, 1, 'only one draw succeeds');
  assert.equal((await x.admin('settings', { cutoff: 74 })).status, 400);
  const after = await x.state(), won = after.teams.filter((q) => q.result === 'WON');
  assert.equal(won.length, winners);
  for (const [i, row] of after.teams.entries()) {
    const paid = row.result === 'WON' ? plan[i].lots * 550 * 76 : 0;
    assert.equal(row.blocked, 0); assert.equal(row.cash, 1_000_000 - paid); assert.equal(row.equity, 1_000_000);
  }
  assert.equal((await x.screen()).ipo.winners.length, 0, 'winners are not sent before they are shown');
  await x.pass(1_600);
  assert.equal((await x.screen()).ipo.winners.length, 1);
  assert.equal((await x.admin('list')).status, 400, 'listing waits for the reveal');
  await x.pass(2_000 * winners);
  assert.equal((await x.screen()).ipo.winners.length, winners);

  assert.equal((await x.old('market', { open: true })).status, 400, 'trading cannot open early');
  const winner = teams.find((q) => q.id === won[0].id), loser = teams.at(-1);
  const order = (team, sym, side, qty, product = 'CNC') => x.req('/api/trade', { sym, side, qty, product }, team.h);
  assert.equal((await order(loser, 'INFY', 'BUY', 1)).status, 400);
  await x.admin('list');
  const count10 = await x.screen();
  assert.equal(count10.ipo.stage, 'LISTING'); assert.ok(!('listPrice' in count10.ipo));
  assert.doesNotMatch(JSON.stringify(await x.me(winner)), /listPrice/);
  await x.pass(10_000);
  const live = await x.screen();
  assert.deepEqual([live.ipo.stage, live.ipo.listPrice, live.open, live.quotes.length], ['TRADING', 116, true, 23]);
  const held = (await x.me(winner)).me, shares = won[0].bid.lots * 550;
  assert.deepEqual([held.positions[0].qty, held.positions[0].ltp, held.equity], [shares, 116, 1_000_000 + shares * 40]);
  assert.equal((await order(winner, 'ZOMATAO', 'SELL', shares + 1)).status, 400, 'cannot sell more than held');
  assert.equal((await order(winner, 'ZOMATAO', 'SELL', shares)).status, 200);
  assert.equal((await order(loser, 'ZOMATAO', 'BUY', 100)).status, 200);
  assert.equal((await order(loser, 'WIPRO', 'BUY', 1)).status, 400, 'outside the 23 instruments');
  assert.equal((await order(loser, 'INFY', 'BUY', 1, 'MIS')).status, 400);
  t.diagnostic(`RESULT teams=${count} bids=${count - 1} eligible=${eligible} subscribed=${(eligible / 10).toFixed(1)}x winners=${won.length} notPicked=${eligible - won.length} refunded=all listing=116`);
});

test('replay clock, pause, news, restart and results', { timeout: 60_000 }, async (t) => {
  const x = await rig(t), [team] = (await x.admin('createTeams', { names: 'Solo' })).body.created;
  await x.admin('start'); await x.login(team);
  await x.admin('next', { from: 'PITCH' }); await x.bid(team, { lots: 2, price: 76 }); await x.pass(300_000);
  await x.admin('next', { from: 'BIDDING' }); await x.admin('next', { from: 'CLOSED' }); await x.admin('draw'); await x.pass(4_000); await x.admin('list'); await x.pass(10_000);
  const day = 95 * 60_000 / 100;
  await x.pass(day * 10 + 1000);
  let v = await x.screen();
  assert.equal(v.day, 11);
  await x.admin('pause', { on: true }); await x.pass(day * 5);
  assert.equal((await x.screen()).day, 11, 'pause stops the clock');
  assert.equal((await x.req('/api/trade', { sym: 'TCS', side: 'BUY', qty: 1 }, team.h)).status, 400);
  await x.stop(); await x.start(); await x.login(team);
  assert.equal((await x.screen()).day, 11, 'restart keeps the clock');
  assert.equal((await x.me(team)).me.positions[0].qty, 1100);
  await x.admin('pause', { on: false });
  await x.pass(day * 23);
  v = await x.me(team);
  const relief = v.news.find((n) => n.id === 'telecom-relief');
  assert.ok(relief && !relief.impact, 'headline first, explanation later');
  assert.ok(v.news.every((n) => n.date <= v.date), 'no future news');
  await x.pass(day * 6);
  const told = (await x.me(team)).news.find((n) => n.id === 'telecom-relief');
  assert.ok(told.impact.length >= 2 && Number.isFinite(told.impact[0].day1) && Number.isFinite(told.impact[0].day5));
  const chart = (await x.req('/api/game/history/TCS', undefined, team.h)).body.points;
  assert.ok(chart.at(-1)[0] <= (await x.screen()).date, 'no future prices');
  await x.pass(day * 100);
  v = await x.screen();
  assert.deepEqual([v.ipo.stage, v.open, v.remaining], ['RESULTS', false, 0]);
  assert.match(await x.text('/'), /Team Event/);
  assert.equal((await x.admin('exit')).status, 200);
  assert.doesNotMatch(await x.text('/'), /Team Event/);
});

test('one team label cannot bid from two logins, and the IPO works without price history', { timeout: 40_000 }, async (t) => {
  const x = await rig(t, { data: false });
  const a = (await x.old('createUser', { name: 'A', team: 'Bulls' })).body.created[0], b = (await x.old('createUser', { name: 'B', team: 'bulls' })).body.created[0];
  await x.admin('start'); await x.login(a); await x.login(b); await x.admin('next', { from: 'PITCH' });
  assert.equal((await x.bid(a, { lots: 2, price: 76 })).status, 200);
  assert.match((await x.bid(b, { lots: 1, price: 76 })).body.error, /one bid per team/i);
  await x.pass(300_000); await x.admin('next', { from: 'BIDDING' }); await x.admin('next', { from: 'CLOSED' }); await x.admin('draw'); await x.pass(4_000); await x.admin('list'); await x.pass(10_000);
  const v = await x.screen();
  assert.deepEqual([v.ipo.stage, v.quotes.length, v.quotes[0].price], ['TRADING', 1, 116]);
});

test('history download builds a usable file and undoes later splits', { timeout: 30_000 }, async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tvesh-fetch-'));
  const days = [];
  for (let d = Date.parse('2021-07-26'); d <= Date.parse('2023-08-10'); d += 86400000) if (new Date(d).getUTCDay() % 6) days.push(d / 1000 + 13500);
  const server = http.createServer((req, res) => {
    const sym = decodeURIComponent(req.url.split('/').pop().split('?')[0]);
    if (sym === 'TMPV.NS') { res.statusCode = 404; return res.end('{}'); }
    const p = sym === 'INR=X' ? 75 : sym === 'GC=F' ? 1800 : 500, q = days.map((_, i) => p * (1 + i / 1e4));
    const events = sym === 'HDFCBANK.NS' ? { splits: { a: { date: Date.parse('2025-08-26') / 1000, numerator: 2, denominator: 1 }, b: { date: Date.parse('2022-08-01') / 1000, numerator: 5, denominator: 1 } } } : {};
    res.end(JSON.stringify({ chart: { result: [{ meta: { gmtoffset: 19800 }, timestamp: days, events, indicators: { quote: [{ open: q, high: q, low: q, close: q }] } }] } }));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { server.close(); await rm(dir, { recursive: true, force: true }); });
  await mkdir(path.join(dir, 'mcx'));
  await writeFile(path.join(dir, 'mcx', 'silver.csv'), 'Date,Open,High,Low,Close\n' + days.map((d) => { const [y, m, dd] = new Date(d * 1000).toISOString().slice(0, 10).split('-'); return `${dd}-${m}-${y},"63,000",63500,62500,63100`; }).join('\n'));
  const out = path.join(dir, 'out.json');
  const child = spawn(process.execPath, ['scripts/fetch-history.js'], { cwd: ROOT, env: { ...process.env, YAHOO_HOST: 'http://127.0.0.1:' + server.address().port, GAME_DATA_FILE: out, MCX_DIR: path.join(dir, 'mcx') } });
  let log = ''; child.stdout.on('data', (c) => { log += c; }); child.stderr.on('data', (c) => { log += c; });
  const [code] = await once(child, 'exit');
  assert.equal(code, 0, log);
  const data = JSON.parse(await readFile(out, 'utf8'));
  assert.equal(data.dates[0], '2021-08-02'); assert.equal(data.dates.at(-1), '2023-07-31');
  assert.ok(Math.abs(data.series.HDFCBANK.c[0] - 1000.5) < 1, 'only the later 2:1 split is undone');
  assert.equal(data.sources.TATAMOTORS, 'Yahoo Finance TATAMOTORS.NS');
  assert.equal(data.series.SILVER.c[0], 63100); assert.match(data.sources.SILVER, /MCX file/); assert.match(data.sources.GOLD, /^Estimate/);
  assert.ok(Math.abs(data.series.GOLD.c[0] - 48073) < 100, 'gold converts to rupees per 10 grams');
  assert.ok(require('../game').loadHistory(out));
});
