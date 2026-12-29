'use strict';
/* Team event: one IPO (pitch, bidding, close, draw, listing), then a fast replay of real market history.
   All secrets (cut-off, listing price, future prices, future news) stay in this file and in admin-only views. */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SYM = 'ZOMATAO';
const BAND_LOW = 72, BAND_HIGH = 76, LOT = 550, MAX_LOTS = 2, MAX_WINNERS = 10;
const COUNTDOWN_MS = 10_000, REVEAL_FIRST_MS = 1_500, REVEAL_EACH_MS = 2_000;
const STAGES = ['PITCH', 'BIDDING', 'CLOSED', 'ALLOTMENT', 'LISTING', 'TRADING', 'RESULTS'];
const COMPANY_FIELDS = ['business', 'revenue', 'losses', 'strengths', 'risks'];

const INSTRUMENTS = [
  ['HDFCBANK', 'HDFC Bank', 'Banking'], ['ICICIBANK', 'ICICI Bank', 'Banking'],
  ['INFY', 'Infosys', 'IT'], ['TCS', 'TCS', 'IT'],
  ['TATAMOTORS', 'Tata Motors', 'Auto'], ['MARUTI', 'Maruti Suzuki', 'Auto'],
  ['RELIANCE', 'Reliance', 'Oil and gas'], ['ONGC', 'ONGC', 'Oil and gas'],
  ['BHARTIARTL', 'Bharti Airtel', 'Telecom'], ['IDEA', 'Vodafone Idea', 'Telecom'],
  ['HINDUNILVR', 'Hindustan Unilever', 'FMCG'], ['ITC', 'ITC', 'FMCG'],
  ['SUNPHARMA', 'Sun Pharma', 'Pharma'], ['CIPLA', 'Cipla', 'Pharma'],
  ['TATASTEEL', 'Tata Steel', 'Metals'], ['HINDALCO', 'Hindalco', 'Metals'],
  ['ZEEL', 'Zee Entertainment', 'Media'], ['SUNTV', 'Sun TV', 'Media'],
  [SYM, 'Zomatao', 'Consumer internet and travel'], ['IRCTC', 'IRCTC', 'Consumer internet and travel'],
  ['GOLD', 'Gold', 'Commodities', '10 grams'], ['SILVER', 'Silver', 'Commodities', '1 kg'], ['CRUDEOIL', 'Crude oil', 'Commodities', '1 barrel']
].map(([sym, name, sector, unit]) => ({ sym, name, sector, unit: unit || 'share' }));
const NAMES = Object.fromEntries(INSTRUMENTS.map((i) => [i.sym, i.name]));

function defaultSettings() {
  return {
    cutoff: 76, listPrice: 116, bidMinutes: 5, tradeMinutes: 95, impactDelayDays: 5,
    company: {
      name: 'Zomatao Ltd', tagline: 'Food delivery and restaurant discovery',
      business: 'PLACEHOLDER: Zomatao connects customers, restaurants and delivery partners through one app. It earns commission on orders, delivery fees and restaurant advertising.',
      revenue: 'PLACEHOLDER: \u20B92,000 crore last year. Edit this figure.',
      losses: 'PLACEHOLDER: Net loss of \u20B9800 crore last year. The company has not yet made a yearly profit. Edit this figure.',
      strengths: 'PLACEHOLDER:\nWell-known brand in large cities\nLarge network of restaurants and riders\nFast growth in online ordering',
      risks: 'PLACEHOLDER:\nThe company makes losses and may continue to\nStrong competition on discounts\nRules on delivery workers may raise costs'
    }
  };
}
const freshIpo = () => ({ stage: 'PITCH', bidEndsAt: null, bids: {}, skipped: {}, result: null, revealAt: null, listedAt: null, factor: null });
const freshReplay = () => ({ elapsed: 0, lastAt: null, step: -1 });
function defaultGame() { return { on: false, settings: defaultSettings(), ipo: freshIpo(), replay: freshReplay() }; }

/* Random draw with no bias: Fisher-Yates driven by the crypto generator. */
function drawWinners(eligible, max = MAX_WINNERS, randomInt = crypto.randomInt) {
  const pool = eligible.slice();
  for (let i = pool.length - 1; i > 0; i--) {
    const j = randomInt(0, i + 1);
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return pool.slice(0, max);
}

function loadHistory(file) {
  let data;
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  const n = data?.dates?.length;
  const usable = n >= 20 && INSTRUMENTS.every(({ sym }) => {
    const s = data.series?.[sym];
    return s && ['o', 'h', 'l', 'c'].every((k) => Array.isArray(s[k]) && s[k].length === n && s[k].every((v) => v > 0));
  });
  return usable ? data : null;
}

function createGame(d) {
  const { DB, BY, r2, inr } = d;
  const history = loadHistory(process.env.GAME_DATA_FILE || path.join(__dirname, 'game-data.json'));
  const news = JSON.parse(fs.readFileSync(path.join(__dirname, 'game-news.json'), 'utf8'));
  const G = () => DB.game;
  const on = () => !!DB.game?.on;
  const teamKey = (u) => String(u.team || '').trim().toLowerCase() || u.id;
  const active = (u) => u && !u.banned && !u.disabled;

  /* ---------------- replay clock ---------------- */
  const totalMs = () => G().settings.tradeMinutes * 60_000;
  const dayCount = () => history ? history.dates.length : 1;
  const dayMs = () => totalMs() / dayCount();
  function position() {
    const at = Math.min(G().replay.elapsed, totalMs());
    if (at >= totalMs()) return { day: dayCount() - 1, phase: 3 };
    const x = at / dayMs();
    const day = Math.min(dayCount() - 1, Math.floor(x));
    return { day, phase: Math.min(3, Math.floor((x - day) * 4)) };
  }
  /* Each day plays four real prices: open, then low/high in the likely order, then close. */
  function dayPath(sym, day) {
    const s = history.series[sym], k = sym === SYM ? G().ipo.factor : 1;
    const [o, h, l, c] = ['o', 'h', 'l', 'c'].map((f) => r2(s[f][day] * k));
    return c >= o ? [o, l, h, c] : [o, h, l, c];
  }
  const closeOf = (sym, day) => dayPath(sym, day)[3];
  const newsDay = (n) => history.dates.findIndex((date) => date >= n.date);

  function applyPrices() {
    const { day, phase } = position();
    for (const { sym } of INSTRUMENTS) {
      const ins = BY[sym];
      if (!ins?.game) continue;
      if (!history) { ins.price = ins.prev = ins.open = ins.high = ins.low = G().settings.listPrice; continue; }
      const seen = dayPath(sym, day).slice(0, phase + 1);
      ins.price = seen.at(-1); ins.open = seen[0]; ins.high = Math.max(...seen); ins.low = Math.min(...seen);
      ins.prev = day ? closeOf(sym, day - 1) : seen[0];
    }
    G().replay.step = day * 4 + phase;
  }
  function installMarket() {
    for (const i of INSTRUMENTS) {
      d.removeInstrument(i.sym);
      if (!history && i.sym !== SYM) continue;
      d.addInstr({ sym: i.sym, name: i.name, sector: i.sector, unit: i.unit, mkt: i.sector === 'Commodities' ? 'MCX' : 'IN',
        kind: 'EQ', lot: 1, game: true, base: 1, price: 1, open: 1, prev: 1, high: 1, low: 1, hi52: null, lo52: null, vol: 0 });
    }
    applyPrices();
  }

  function finish() {
    G().replay.elapsed = totalMs();
    G().replay.lastAt = null;
    applyPrices();
    d.processOrders();
    G().ipo.stage = 'RESULTS';
    DB.config.open = false;
    for (const u of Object.values(DB.users)) u.orders.forEach((o) => {
      if (o.status === 'OPEN') { o.status = 'CANCELLED'; o.reason = 'The game has ended.'; }
    });
    d.audit('GAME', 'Trading ended. Final results are ready.');
    d.changed();
  }

  /* Moves everything that depends on time. Called by a timer and before every view. */
  function advance() {
    if (!on()) return;
    const { ipo, replay } = G(), now = Date.now();
    if (ipo.stage === 'LISTING' && now >= ipo.revealAt) {
      ipo.stage = 'TRADING';
      ipo.listedAt = now;
      ipo.factor = history ? G().settings.listPrice / history.series[SYM].o[0] : 1;
      G().replay = freshReplay();
      installMarket();
      for (const uid of ipo.result.winners) {
        const u = DB.users[uid];
        if (!u) continue;
        const qty = ipo.bids[uid].lots * LOT;
        u.positions[SYM + '|CNC'] = { sym: SYM, product: 'CNC', qty, avg: ipo.result.cutoff, margin: 0 };
        u.ipoHeld = 0;
        d.notify(u, 'Zomatao listed at ' + inr(G().settings.listPrice) + '. You hold ' + qty + ' shares.', 'success');
      }
      DB.config.open = true;
      G().replay.lastAt = now;
      d.audit('GAME', 'Zomatao listed at ' + inr(G().settings.listPrice) + '. Trading is open.');
      d.changed();
      return;
    }
    if (ipo.stage !== 'TRADING') return;
    if (!DB.config.open) { replay.lastAt = null; return; }
    if (replay.lastAt !== null) replay.elapsed += Math.max(0, now - replay.lastAt);
    replay.lastAt = now;
    if (replay.elapsed >= totalMs()) return finish();
    const { day, phase } = position();
    if (day * 4 + phase !== replay.step) { applyPrices(); d.processOrders(); }
  }

  /* ---------------- IPO ---------------- */
  const bidRows = () => Object.entries(G().ipo.bids).map(([uid, b]) => ({ uid, user: DB.users[uid], ...b })).filter((b) => active(b.user));
  const eligibleRows = () => bidRows().filter((b) => b.price >= G().settings.cutoff);
  const biddingOpen = () => G().ipo.stage === 'BIDDING' && Date.now() < G().ipo.bidEndsAt;

  function release(u, bid) {
    const amount = bid.price * bid.lots * LOT;
    u.cash = r2(u.cash + amount);
    u.ipoBlocked = r2(Math.max(0, u.ipoBlocked - amount));
  }

  function placeBid(u, b) {
    if (!on()) return 'The IPO is not running.';
    if (!biddingOpen()) return G().ipo.stage === 'PITCH' ? 'Bidding has not started yet.' : 'Bidding is closed. Bids can no longer be changed.';
    if (!active(u)) return 'This team cannot take part. Contact the organisers.';
    const { bids, skipped } = G().ipo;
    const other = Object.keys(bids).find((uid) => uid !== u.id && DB.users[uid] && teamKey(DB.users[uid]) === teamKey(u));
    if (other) return 'Your team already has a bid from another login. Only one bid per team is allowed.';
    const old = bids[u.id];
    if (b.skip === true) {
      if (old) { release(u, old); delete bids[u.id]; }
      skipped[u.id] = true;
      return null;
    }
    if (!Number.isInteger(b.lots) || b.lots < 1 || b.lots > MAX_LOTS) return 'Choose 1 or 2 lots.';
    if (!Number.isInteger(b.price) || b.price < BAND_LOW || b.price > BAND_HIGH) return 'Price must be a whole number from \u20B9' + BAND_LOW + ' to \u20B9' + BAND_HIGH + '.';
    const need = b.price * b.lots * LOT, had = old ? old.price * old.lots * LOT : 0;
    if (u.cash + had < need) return 'Not enough cash. This bid needs ' + inr(need) + '.';
    if (old) release(u, old);
    u.cash = r2(u.cash - need);
    u.ipoBlocked = r2(u.ipoBlocked + need);
    bids[u.id] = { lots: b.lots, price: b.price, at: Date.now() };
    delete skipped[u.id];
    return null;
  }

  function draw() {
    const { ipo, settings } = G();
    if (ipo.result) return 'The draw has already been done. It can run only once.';
    if (ipo.stage !== 'ALLOTMENT') return 'Move to the Allotment stage first.';
    const eligible = eligibleRows().map((b) => b.uid);
    const winners = drawWinners(eligible);
    const won = new Set(winners);
    for (const [uid, bid] of Object.entries(ipo.bids)) {
      const u = DB.users[uid];
      if (!u) continue;
      release(u, bid);
      if (won.has(uid)) {
        u.ipoHeld = settings.cutoff * bid.lots * LOT;
        u.cash = r2(u.cash - u.ipoHeld);
      }
    }
    ipo.result = { at: Date.now(), cutoff: settings.cutoff, eligible, winners };
    d.audit('GAME', 'IPO draw done: ' + eligible.length + ' eligible, ' + winners.length + ' winners.');
    return null;
  }

  function revealedCount() {
    const r = G().ipo.result;
    if (!r) return 0;
    if (!['ALLOTMENT'].includes(G().ipo.stage)) return r.winners.length;
    return Math.max(0, Math.min(r.winners.length, Math.floor((Date.now() - r.at - REVEAL_FIRST_MS) / REVEAL_EACH_MS) + 1));
  }

  function nextStage(from) {
    const { ipo, settings } = G();
    if (from !== ipo.stage) return 'The stage has already changed. Check the screen and try again.';
    if (ipo.stage === 'PITCH') { ipo.stage = 'BIDDING'; ipo.bidEndsAt = Date.now() + settings.bidMinutes * 60_000; }
    else if (ipo.stage === 'BIDDING') { ipo.stage = 'CLOSED'; ipo.bidEndsAt = Math.min(ipo.bidEndsAt, Date.now()); }
    else if (ipo.stage === 'CLOSED') ipo.stage = 'ALLOTMENT';
    else return 'Use the draw or listing button for this stage.';
    d.audit('GAME', 'Stage: ' + ipo.stage);
    return null;
  }
  function list() {
    const { ipo } = G();
    if (ipo.stage !== 'ALLOTMENT' || !ipo.result) return 'Run the draw first.';
    if (revealedCount() < ipo.result.winners.length) return 'Wait until every winner is shown on the projector.';
    ipo.stage = 'LISTING';
    ipo.revealAt = Date.now() + COUNTDOWN_MS;
    return null;
  }

  function saveSettings(b) {
    const { settings, ipo } = G(), next = structuredClone(settings);
    if (b.cutoff !== undefined && b.cutoff !== settings.cutoff) {
      if (ipo.result) return 'The cut-off cannot change after the draw.';
      if (!Number.isInteger(b.cutoff) || b.cutoff < BAND_LOW || b.cutoff > BAND_HIGH) return 'Cut-off must be a whole number from \u20B972 to \u20B976.';
      next.cutoff = b.cutoff;
    }
    if (b.listPrice !== undefined && b.listPrice !== settings.listPrice) {
      if (STAGES.indexOf(ipo.stage) >= 4) return 'The listing price cannot change after the countdown starts.';
      if (!(typeof b.listPrice === 'number' && b.listPrice >= 1 && b.listPrice <= 1000)) return 'Listing price must be from \u20B91 to \u20B91,000.';
      next.listPrice = r2(b.listPrice);
    }
    if (b.tradeMinutes !== undefined && b.tradeMinutes !== settings.tradeMinutes) {
      if (STAGES.indexOf(ipo.stage) >= 5) return 'Trading time cannot change after listing.';
      if (!Number.isInteger(b.tradeMinutes) || b.tradeMinutes < 5 || b.tradeMinutes > 300) return 'Trading time must be 5 to 300 minutes.';
      next.tradeMinutes = b.tradeMinutes;
    }
    if (b.impactDelayDays !== undefined) {
      if (!Number.isInteger(b.impactDelayDays) || b.impactDelayDays < 0 || b.impactDelayDays > 30) return 'Impact delay must be 0 to 30 market days.';
      next.impactDelayDays = b.impactDelayDays;
    }
    if (b.company) {
      for (const f of ['name', 'tagline', ...COMPANY_FIELDS]) {
        if (typeof b.company[f] === 'string') next.company[f] = b.company[f].trim().slice(0, 1500);
      }
    }
    G().settings = next;
    return null;
  }

  /* ---------------- views ---------------- */
  function publicIpo() {
    const { ipo, settings } = G(), at = STAGES.indexOf(ipo.stage);
    const out = {
      stage: ipo.stage, company: settings.company, low: BAND_LOW, high: BAND_HIGH, lot: LOT, maxLots: MAX_LOTS, slots: MAX_WINNERS,
      bidMinutes: settings.bidMinutes, bidEndsAt: ipo.bidEndsAt, biddingOpen: biddingOpen(), bidCount: bidRows().length
    };
    if (at >= 2) {
      const n = ipo.result ? ipo.result.eligible.length : eligibleRows().length;
      out.cutoff = ipo.result ? ipo.result.cutoff : settings.cutoff;
      out.eligible = n;
      out.subscribed = r2(n / MAX_WINNERS);
    }
    if (ipo.result) {
      const shown = revealedCount();
      out.winnerCount = ipo.result.winners.length;
      out.drawDone = true;
      out.revealDone = shown >= out.winnerCount;
      out.winners = ipo.result.winners.slice(0, shown).map((uid) => ({ name: DB.users[uid]?.team || DB.users[uid]?.name || 'Removed team', shares: ipo.bids[uid].lots * LOT }));
    }
    if (ipo.stage === 'LISTING') out.revealAt = ipo.revealAt;
    if (at >= 5) out.listPrice = settings.listPrice;
    return out;
  }

  function quotes() {
    return INSTRUMENTS.map((i) => BY[i.sym]).filter((ins) => ins?.game).map((ins) => ({
      sym: ins.sym, name: ins.name, sector: ins.sector, unit: ins.unit, price: ins.price, prev: ins.prev,
      pct: ins.prev ? r2((ins.price / ins.prev - 1) * 100) : 0
    }));
  }

  function newsView(all) {
    if (!history || (STAGES.indexOf(G().ipo.stage) < 5 && !all)) return [];
    const day = STAGES.indexOf(G().ipo.stage) >= 5 ? position().day : -1;
    const lag = G().ipo.stage === 'RESULTS' ? 0 : G().settings.impactDelayDays;
    const last = G().ipo.stage === 'RESULTS' ? day : day - 1;
    return news.map((n) => ({ n, at: newsDay(n) })).filter(({ n, at }) => at >= 0 && n.date >= history.dates[0] && (all || at <= day)).map(({ n, at }) => {
      const out = { id: n.id, date: history.dates[at], headline: n.headline, live: at <= day };
      if (all) { out.source = n.source; out.minute = Math.round(at * dayMs() / 6000) / 10; }
      if (all || day >= at + lag) {
        out.impact = n.impact.map(({ on: target, dir, why }) => {
          const syms = NAMES[target] ? [target] : INSTRUMENTS.filter((i) => i.sector === target).map((i) => i.sym);
          const row = { on: NAMES[target] || target, dir, why };
          /* "actual" is measured from the replayed prices, and only for days already finished. */
          if (G().ipo.factor && at >= 1 && last >= at) {
            const move = (to) => r2(syms.reduce((t, s) => t + (closeOf(s, to) / closeOf(s, at - 1) - 1) * 100, 0) / syms.length);
            row.day1 = move(at);
            if (last >= at + 4) row.day5 = move(at + 4);
          }
          return row;
        });
      }
      return out;
    }).reverse();
  }

  function clockView() {
    const { day } = position();
    const started = STAGES.indexOf(G().ipo.stage) >= 5;
    return { now: Date.now(), open: DB.config.open, date: started && history ? history.dates[day] : null, day: started ? day + 1 : 0, days: dayCount(),
      remaining: started ? Math.max(0, Math.round(totalMs() - G().replay.elapsed)) : null };
  }
  function board() {
    const b = d.publicBoard();
    return { frozen: !!b.frozenAt, rows: b.rows.map((r) => ({ rank: r.rank, name: r.team || r.name, equity: r.equity, pct: r.pct })) };
  }
  const announcement = () => DB.config.announcement || '';

  function screenView() {
    advance();
    if (!on()) return { on: false };
    return { on: true, ...clockView(), announcement: announcement(), ipo: publicIpo(), quotes: quotes(), news: newsView(false).slice(0, 6), board: board(),
      teamCount: Object.values(DB.users).filter(active).length };
  }

  function teamView(u) {
    advance();
    if (!on()) return { on: false };
    const { ipo } = G(), bid = ipo.bids[u.id], view = publicIpo();
    view.myBid = bid ? { lots: bid.lots, price: bid.price, blocked: bid.price * bid.lots * LOT } : null;
    view.skipped = !!ipo.skipped[u.id];
    if (ipo.result) {
      const i = ipo.result.winners.indexOf(u.id);
      if (i >= 0 && i < revealedCount()) view.result = { status: 'WON', shares: bid.lots * LOT, paid: ipo.result.cutoff * bid.lots * LOT };
      else if (!view.revealDone && bid) view.result = { status: 'PENDING' };
      else view.result = { status: !bid ? 'NO_BID' : ipo.result.eligible.includes(u.id) ? 'NOT_PICKED' : 'BELOW_CUTOFF' };
    }
    const me = d.meView(u);
    return {
      on: true, ...clockView(), announcement: announcement(), ipo: view, quotes: quotes(), news: newsView(false), board: board(),
      me: { id: u.id, name: u.team || u.name, cash: me.cash, blocked: me.ipoBlocked, pendingShares: r2(u.ipoHeld || 0), equity: me.equity, pnl: me.pnl, pct: me.pct,
        banned: u.banned, allocationLimit: me.allocationLimit,
        positions: me.positions.map(({ sym, name, qty, avg, ltp, pnl, pnlPct, value }) => ({ sym, name, qty, avg, ltp, pnl, pnlPct, value })),
        orders: me.orders.slice(0, 30).map(({ id, t, sym, side, type, qty, price, status, fillPrice, reason }) => ({ id, t, sym, side, type, qty, price, status, fillPrice, reason })) }
    };
  }

  function adminView() {
    advance();
    const g = G();
    const teams = Object.values(DB.users).map((u) => {
      const b = g.ipo.bids[u.id], r = g.ipo.result;
      return { id: u.id, name: u.team || u.name, pin: u.pin, active: active(u), cash: r2(u.cash), blocked: r2(u.ipoBlocked), equity: r2(d.equityOf(u)),
        bid: b || null, skipped: !!g.ipo.skipped[u.id],
        result: r && b ? (r.winners.includes(u.id) ? 'WON' : r.eligible.includes(u.id) ? 'NOT PICKED' : 'BELOW CUT-OFF') : null };
    });
    return { on: g.on, ...clockView(), settings: g.settings, ipo: on() ? publicIpo() : null, eligibleNow: eligibleRows().length, teams,
      news: newsView(true).reverse(), singleDevice: DB.config.singleDevice,
      data: history ? { ok: true, from: history.dates[0], to: history.dates.at(-1), days: history.dates.length, secondsPerDay: r2(dayMs() / 1000), test: !!history.test, sources: history.sources || {} } : { ok: false } };
  }

  /* ---------------- control ---------------- */
  function begin() {
    d.resetTradingState();
    G().on = true;
    G().ipo = freshIpo();
    G().replay = freshReplay();
    DB.config.open = false;
  }
  function exit() {
    G().on = false;
    G().ipo = freshIpo();
    G().replay = freshReplay();
    d.resetTradingState();
  }
  function afterReset() {
    if (!DB.game) DB.game = defaultGame();
    G().ipo = freshIpo();
    G().replay = freshReplay();
  }
  function restore(saved) {
    const base = defaultGame();
    DB.game = saved ? { ...base, ...saved, settings: { ...base.settings, ...saved.settings } } : base;
    G().replay.lastAt = null;
    if (on() && STAGES.indexOf(G().ipo.stage) >= 5) installMarket();
  }
  function orderError(ins, product) {
    if (!on()) return null;
    if (G().ipo.stage !== 'TRADING') return 'Trading opens after Zomatao lists.';
    if (!ins.game) return 'This instrument is not part of the game.';
    if (product !== 'CNC') return 'Only normal buy and sell orders are allowed in this game.';
    return null;
  }
  const BLOCKED = new Set(['setLiveNseSync', 'setPriceMode', 'createIpo', 'closeIpo', 'listIpo', 'cancelIpo', 'setRound', 'squareOff']);
  function legacyActionError(b) {
    if (!on()) return null;
    if (BLOCKED.has(b.action)) return 'Not available while the team event is running. Use the IPO & Game tab.';
    if (b.action === 'news' && (Number(b.pct) || Number(b.bondRateChange))) return 'Prices follow real history in the team event, so news cannot move them. Use 0%.';
    if (b.action === 'market' && b.open && G().ipo.stage !== 'TRADING') return 'Trading opens only when Zomatao lists.';
    return null;
  }

  function install(app, { auth, adminAuth }) {
    app.get('/api/game/me', auth, (req, res) => res.json(teamView(req.u)));
    app.get('/api/game/screen', (req, res) => res.json(screenView()));
    app.get('/api/game/history/:sym', auth, (req, res) => {
      advance();
      const sym = String(req.params.sym).toUpperCase();
      if (!on() || !BY[sym]?.game || !history) return res.json({ points: [] });
      const { day } = position();
      const points = [];
      for (let i = Math.max(0, day - 120); i < day; i++) points.push([history.dates[i], closeOf(sym, i)]);
      points.push([history.dates[day], BY[sym].price]);
      res.json({ points });
    });
    app.post('/api/game/bid', auth, (req, res) => {
      advance();
      const error = placeBid(req.u, req.body || {});
      if (error) return res.status(400).json({ error });
      d.changed();
      res.json({ ok: true, game: teamView(req.u) });
    });
    app.get('/api/admin/game', adminAuth, (req, res) => res.json(adminView()));
    app.post('/api/admin/game', adminAuth, (req, res) => {
      advance();
      const b = req.body || {}, extra = {};
      let error = null;
      if (!on() && !['start', 'settings', 'createTeams'].includes(b.action)) error = 'Start the team event first.';
      else switch (b.action) {
        case 'start': begin(); d.audit('GAME', 'Team event started.'); break;
        case 'exit': exit(); d.audit('GAME', 'Team event closed.'); break;
        case 'settings': error = saveSettings(b); break;
        case 'next': error = nextStage(b.from); break;
        case 'draw': error = draw(); break;
        case 'list': error = list(); break;
        case 'pause':
          if (G().ipo.stage !== 'TRADING') error = 'Trading is not running.';
          else { DB.config.open = b.on !== true; G().replay.lastAt = DB.config.open ? Date.now() : null; d.audit('GAME', DB.config.open ? 'Trading resumed.' : 'Trading paused.'); }
          break;
        case 'end': if (G().ipo.stage !== 'TRADING') error = 'Trading is not running.'; else finish(); break;
        case 'createTeams': {
          const seen = new Set(Object.values(DB.users).map(teamKey));
          const names = String(b.names || '').split(/\r?\n/).map((s) => d.cleanName(s)).filter(Boolean);
          const fresh = names.filter((n) => !seen.has(n.toLowerCase()) && seen.add(n.toLowerCase()));
          if (!fresh.length) { error = names.length ? 'These teams already exist.' : 'Write at least one team name.'; break; }
          if (Object.keys(DB.users).length + fresh.length > 60) { error = 'Too many teams.'; break; }
          extra.created = fresh.map((n) => { const u = d.makeUser(n, n); return { id: u.id, name: n, pin: u.pin }; });
          d.audit('GAME', fresh.length + ' teams created.');
          break;
        }
        default: error = 'Unknown action.';
      }
      if (error) return res.status(400).json({ error });
      d.changed();
      res.json({ ok: true, ...extra });
    });
    setInterval(() => { try { advance(); } catch (e) { console.error('Game clock failed:', e.message); } }, 250);
  }

  return { on, install, restore, afterReset, orderError, legacyActionError };
}

module.exports = { createGame, defaultGame, drawWinners, loadHistory, INSTRUMENTS, STAGES, SYM };
