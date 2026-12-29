'use strict';
/* IPO & Game tab in the admin control room. */
(() => {
  const root = document.getElementById('tab-game');
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const inr = (n) => '\u20B9' + Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 });
  const mm = (s) => Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
  const key = () => sessionStorage.getItem('tvesh_admin_key') || '';
  const NAME = { PITCH: '1. Pitch', BIDDING: '2. Bidding', CLOSED: '3. Closed', ALLOTMENT: '4. Allotment', LISTING: '5. Listing', TRADING: 'Trading', RESULTS: 'Results' };
  const FIELDS = [['name', 'Company name'], ['tagline', 'Short description'], ['business', 'Business'], ['revenue', 'Revenue'], ['losses', 'Losses'], ['strengths', 'Strengths'], ['risks', 'Risks']];
  let D = null, offset = 0, filled = false, busy = false;
  const $ = (id) => document.getElementById(id);
  const last = {};
  const put = (id, h) => { if (last[id] !== h) { $(id).innerHTML = h; last[id] = h; } };

  root.innerHTML = `
    <div id="g-data"></div>
    <div class="grid g2">
      <div class="card"><h2 id="g-stage"></h2><p class="hint" id="g-help"></p><div class="v" id="g-time" style="font-size:34px;font-weight:700"></div><div class="row" id="g-buttons" style="margin-top:10px"></div><div id="g-msg" role="status" style="margin-top:10px"></div></div>
      <div class="card"><h2>Secret settings</h2><p class="hint">Teams and the projector do not get these until the right stage.</p>
        <div class="row"><div class="grow"><label for="g-cut">Cut-off (\u20B9)</label><input id="g-cut" type="number" min="72" max="76" step="1"></div><div class="grow"><label for="g-lp">Listing price (\u20B9)</label><input id="g-lp" type="number" min="1" step="0.05"></div></div>
        <div class="row"><div class="grow"><label for="g-tm">Trading time (minutes)</label><input id="g-tm" type="number" min="5" max="300"></div><div class="grow"><label for="g-id">Explain news after (market days)</label><input id="g-id" type="number" min="0" max="30"></div></div>
        <div style="margin-top:12px"><button class="primary" id="g-save">Save settings</button></div></div>
    </div>
    <div class="card" style="margin-top:12px"><h2>Teams and bids <span id="g-count"></span></h2><p class="hint" id="g-single"></p><div class="tablewrap" id="g-teams"></div>
      <label for="g-names">Add teams (one name per line)</label><textarea id="g-names" placeholder="Team Alpha&#10;Team Beta"></textarea><div style="margin-top:8px"><button id="g-create">Create team logins</button></div></div>
    <div class="grid g2" style="margin-top:12px">
      <div class="card"><h2>Company information</h2><p class="hint">Shown to all teams. Replace the placeholder text before the event.</p>${FIELDS.map(([k, t]) => `<label for="g-c-${k}">${t}</label>` + (k === 'name' || k === 'tagline' ? `<input id="g-c-${k}">` : `<textarea id="g-c-${k}" style="min-height:76px"></textarea>`)).join('')}<div style="margin-top:12px"><button class="primary" id="g-company">Save company information</button></div></div>
      <div class="card"><h2>News schedule</h2><p class="hint">Only you can see upcoming news. Teams see each headline on its date and the explanation later.</p><div id="g-news" style="max-height:760px;overflow:auto"></div></div>
    </div>`;

  function message(text, bad) { $('g-msg').textContent = text; $('g-msg').className = bad ? 'neg' : 'pos'; }
  async function call(body) {
    const res = await fetch('/api/admin/game', { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', 'x-admin-key': key() }, body: body && JSON.stringify(body) });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw Error(j.error || 'Request failed. Try again.');
    return j;
  }
  async function act(body, text) {
    if (busy) return;
    busy = true; render();
    try { const j = await call(body); message(text); busy = false; await load(); return j; } catch (e) { busy = false; message(e.message, true); render(); }
  }
  function fill() {
    const s = D.settings;
    $('g-cut').value = s.cutoff; $('g-lp').value = s.listPrice; $('g-tm').value = s.tradeMinutes; $('g-id').value = s.impactDelayDays;
    FIELDS.forEach(([k]) => { $('g-c-' + k).value = s.company[k]; });
    filled = true;
  }
  const HELP = {
    PITCH: 'Teams are reading about the company. The next step starts the bidding timer.',
    BIDDING: 'Bids lock by themselves when the timer ends. Then move to Closed.',
    CLOSED: 'Teams can see the cut-off and how many times the IPO was subscribed.',
    ALLOTMENT: 'Run the draw once. Winners appear on the projector one by one. Then press the listing button.',
    LISTING: 'The countdown is running. Trading opens by itself.',
    TRADING: 'Prices are moving through real market history. Pausing also stops the game clock.',
    RESULTS: 'Trading has ended. Final ranks are on every screen.'
  };
  function render() {
    if (!D) return;
    const i = D.ipo, now = Date.now() + offset;
    put('g-data', D.data.ok ? (D.data.test ? '<div class="warnbox" style="margin-bottom:12px"><b>Test prices are loaded.</b> These are not real. Run <code>npm run fetch-history</code> before the event.</div>' : `<div class="okbox" style="margin-bottom:12px">Price history ready: ${D.data.days} market days, ${D.data.from} to ${D.data.to}. One market day lasts ${D.data.secondsPerDay} seconds.${Object.values(D.data.sources).some((x) => /^Estimate/.test(x)) ? ' Some commodity prices are estimates, not MCX prices.' : ''}</div>`)
      : '<div class="warnbox" style="margin-bottom:12px"><b>Real price history is missing.</b> The IPO works, but only Zomatao can be traded and its price will not move. Run <code>npm run fetch-history</code>, then restart the app.</div>');
    const dis = busy ? ' disabled' : '';
    let buttons = '', time = '';
    if (!D.on) {
      $('g-stage').textContent = 'Team event is not running'; $('g-help').textContent = 'Create the teams first. Starting the event resets every account to \u20B910,00,000 and clears old trades.';
      buttons = `<button class="good" data-g="start"${dis}>Start team event</button>`;
    } else {
      $('g-stage').textContent = 'Stage: ' + NAME[i.stage]; $('g-help').textContent = HELP[i.stage];
      if (i.stage === 'PITCH') buttons = `<button class="good" data-g="next"${dis}>Start bidding (${i.bidMinutes} min)</button>`;
      if (i.stage === 'BIDDING') { const s = Math.max(0, Math.ceil((i.bidEndsAt - now) / 1000)); time = s ? mm(s) : 'Time is up'; buttons = `<button class="${s ? 'warn' : 'good'}" data-g="next"${dis}>${s ? 'Close bidding early' : 'Move to Closed'}</button>`; }
      if (i.stage === 'CLOSED') { time = i.subscribed.toFixed(1) + ' times'; buttons = `<button class="good" data-g="next"${dis}>Move to Allotment</button>`; }
      if (i.stage === 'ALLOTMENT') {
        if (!i.drawDone) buttons = `<button class="good" data-g="draw"${dis}>Run the draw (${D.eligibleNow} eligible)</button>`;
        else { time = i.winners.length + ' of ' + i.winnerCount + ' shown'; buttons = `<button class="good" data-g="list"${dis || (i.revealDone ? '' : ' disabled')}>Start listing countdown</button>`; }
      }
      if (i.stage === 'LISTING') time = String(Math.max(0, Math.ceil((i.revealAt - now) / 1000)));
      if (i.stage === 'TRADING') { time = mm(Math.round(D.remaining / 1000)) + (D.date ? ' \u00B7 ' + D.date : ''); buttons = `<button class="warn" data-g="pause"${dis}>${D.open ? 'Pause trading' : 'Resume trading'}</button><button class="bad" data-g="end"${dis}>End trading now</button>`; }
      buttons += `<button data-g="exit"${dis}>Close team event</button>`;
    }
    put('g-buttons', buttons); $('g-time').textContent = time;
    const bids = D.teams.filter((t) => t.bid).length;
    $('g-count').textContent = '(' + D.teams.length + ' teams, ' + bids + ' bids)';
    $('g-single').textContent = D.singleDevice ? 'Each team login works on one device at a time. A new login signs out the old device. You can change this in Participants & Access.' : 'A team can use the same login on several devices.';
    put('g-teams', D.teams.length ? '<table><thead><tr><th>Team</th><th>Login ID</th><th>PIN</th><th>Bid</th><th>Blocked</th><th>Cash</th><th>Net worth</th><th>Result</th></tr></thead><tbody>' + D.teams.map((t) => `<tr><td><b>${esc(t.name)}</b>${t.active ? '' : ' <span class="pill off">OFF</span>'}</td><td>${t.id}</td><td>${esc(t.pin)}</td><td>${t.bid ? t.bid.lots + ' lot' + (t.bid.lots > 1 ? 's' : '') + ' at \u20B9' + t.bid.price : t.skipped ? 'Skipped' : 'No bid'}</td><td>${inr(t.blocked)}</td><td>${inr(t.cash)}</td><td>${inr(t.equity)}</td><td>${esc(t.result || '')}</td></tr>`).join('') + '</tbody></table>' : '<p class="hint" style="padding:12px">No teams yet. Add 12 to 17 team names below.</p>');
    put('g-news', D.news.length ? D.news.map((n) => `<div class="sw" style="display:block"><b>${esc(n.headline)}</b> ${n.live ? '<span class="pill on">SHOWN</span>' : ''}<small style="display:block;color:var(--muted)">${n.date}, about minute ${n.minute} of trading \u00B7 <a href="${esc(n.source)}" target="_blank" rel="noopener noreferrer" style="color:#04805c">Source</a></small>${n.impact.map((x) => `<div style="margin-top:5px"><b class="${x.dir === 'up' ? 'pos' : x.dir === 'down' ? 'neg' : ''}">${esc(x.on)} ${{ up: '\u25B2', down: '\u25BC', mixed: '\u25C6 mixed' }[x.dir]}</b> ${esc(x.why)}</div>`).join('')}</div>`).join('') : '<p class="hint">News needs the price history file, because each headline is tied to a market date.</p>');
  }
  async function load() {
    if (!key() || !root.classList.contains('active')) return;
    try { D = await call(); offset = D.now - Date.now(); if (!filled) fill(); render(); } catch (e) { message(e.message, true); }
  }
  $('g-buttons').onclick = (e) => {
    const a = e.target.dataset.g;
    if (!a) return;
    const ask = {
      start: 'Start the team event? Every account returns to \u20B910,00,000 and all old trades, orders and news are cleared.',
      next: D.ipo?.stage === 'BIDDING' && Date.now() + offset < D.ipo.bidEndsAt ? 'Close bidding before the timer ends?' : null,
      draw: 'Run the draw now? It can run only once.', list: 'Start the listing countdown?', end: 'End trading now? This cannot be undone.',
      exit: 'Close the team event? All balances, bids and trades will be reset.'
    }[a];
    if (ask && !confirm(ask)) return;
    act(a === 'next' ? { action: a, from: D.ipo.stage } : a === 'pause' ? { action: a, on: D.open } : { action: a }, 'Done.');
  };
  $('g-save').onclick = () => act({ action: 'settings', cutoff: Number($('g-cut').value), listPrice: Number($('g-lp').value), tradeMinutes: Number($('g-tm').value), impactDelayDays: Number($('g-id').value) }, 'Settings saved.');
  $('g-company').onclick = () => act({ action: 'settings', company: Object.fromEntries(FIELDS.map(([k]) => [k, $('g-c-' + k).value])) }, 'Company information saved.');
  $('g-create').onclick = async () => { if (await act({ action: 'createTeams', names: $('g-names').value }, 'Team logins created. IDs and PINs are in the table.')) $('g-names').value = ''; };
  document.getElementById('tabs').addEventListener('click', () => setTimeout(load));
  setInterval(load, 1000);
})();
