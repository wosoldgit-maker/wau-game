import { slimFplData } from './slim.js';
import { POS, QUOTA, norm, findBank, makeModel, analyse, bestXI } from './engine.js';
import { getWorker, loadImage, readSquadImage } from './reader.js';

const $ = s => document.querySelector(s);
const API = 'https://fantasy.premierleague.com/api/';
const PROXIES = [
  u => 'https://corsproxy.io/?url=' + encodeURIComponent(u),
  u => 'https://api.allorigins.win/raw?url=' + encodeURIComponent(u),
  u => 'https://api.codetabs.com/v1/proxy/?quest=' + u,
];
const CACHE_KEY = 'fplscout-data';
const STATE_KEY = 'fplscout-state';
const FRESH_MS = 3 * 3600e3;

const store = {
  get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};

let data = null, model = null;
const state = Object.assign({ squad: [], read: {}, bank: 0, ft: 1, horizon: 5, proxy: '' }, store.get(STATE_KEY) || {});
const save = () => store.set(STATE_KEY, state);

// ---------- team colours ----------
const CLUB = {
  ARS: ['#ef0107', '#fff'], AVL: ['#670e36', '#95bfe5'], BOU: ['#da291c', '#000'], BRE: ['#e30613', '#fff'],
  BHA: ['#0057b8', '#fff'], BUR: ['#6c1d45', '#99d6ea'], CHE: ['#034694', '#fff'], CRY: ['#1b458f', '#c4122e'],
  EVE: ['#003399', '#fff'], FUL: ['#ffffff', '#000'], IPS: ['#3a64a3', '#fff'], LEE: ['#ffffff', '#1d428a'],
  LEI: ['#003090', '#fdbe11'], LIV: ['#c8102e', '#fff'], LUT: ['#f78f1e', '#002d62'], MCI: ['#6cabdd', '#fff'],
  MUN: ['#da291c', '#000'], NEW: ['#241f20', '#fff'], NFO: ['#dd0000', '#fff'], SHU: ['#ee2737', '#fff'],
  SOU: ['#d71920', '#fff'], SUN: ['#eb172b', '#fff'], TOT: ['#ffffff', '#132257'], WHU: ['#7a263a', '#1bb1e7'],
  WOL: ['#fdb913', '#231f20'],
};
function clubColor(teamId) {
  const short = model?.teamById.get(teamId)?.short;
  if (CLUB[short]) return CLUB[short][0];
  return `hsl(${(teamId * 47) % 360} 60% 45%)`;
}
const tShort = id => model?.teamById.get(id)?.short || '?';
const price = c => '£' + (c / 10).toFixed(1) + 'm';
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// ---------- data ----------
async function fetchJson(url, ms = 15000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { signal: ctl.signal, cache: 'no-store' });
    if (!r.ok) throw new Error(r.status);
    return await r.json();
  } finally { clearTimeout(t); }
}

async function fetchLive() {
  const routes = [];
  if (state.proxy) routes.push(u => state.proxy + u);
  routes.push(u => u, ...PROXIES);
  let lastErr;
  for (const route of routes) {
    try {
      const [b, f] = await Promise.all([fetchJson(route(API + 'bootstrap-static/')), fetchJson(route(API + 'fixtures/'))]);
      if (!b?.elements?.length) throw new Error('bad data');
      return slimFplData(b, f);
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('no route');
}

let dataError = null;
async function loadData(force = false) {
  const status = $('#dataStatus');
  const cached = store.get(CACHE_KEY);
  const age = d => Date.now() - new Date(d.updated).getTime();
  let d = null, note = '';
  dataError = null;
  status.textContent = 'Loading FPL data…';
  // 1. data.json on this site (updated every 6 hours by a GitHub Action)
  let local = null;
  try { local = await fetchJson('data.json?t=' + Math.floor(Date.now() / 600e3), 10000); } catch {}
  if (local?.players?.length && age(local) < 24 * 3600e3) d = local;
  // 2. copy saved on this phone
  if (!d && !force && cached && age(cached) < FRESH_MS) d = cached;
  // 3. live, through public proxies (gives up after 30 s)
  if (!d) {
    status.textContent = 'Loading live FPL data…';
    try {
      d = await Promise.race([fetchLive(), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 30000))]);
      store.set(CACHE_KEY, d);
    } catch {}
  }
  // 4. anything older is better than nothing
  if (!d) {
    const old = [local, cached].filter(x => x?.players?.length).sort((x, y) => age(x) - age(y))[0];
    if (old) { d = old; note = ' (older copy)'; }
  }
  if (!d) {
    dataError = 'Could not load FPL player data. Check your internet connection and press Retry.';
    status.innerHTML = 'Could not load FPL data.<br><button id="retry">Retry</button>';
    $('#retry').onclick = () => loadData(true);
    if ($('#ocrMsg').textContent.startsWith('Waiting')) $('#ocrMsg').textContent = '⚠️ ' + dataError;
    return;
  }
  if (d === local) store.set(CACHE_KEY, d);
  setData(d);
  const ev = model.data.events.find(e => e.next);
  const hrs = Math.round(age(d) / 3600e3);
  status.innerHTML = `GW${model.startGw} · ${d.players.length} players<br>updated ${hrs < 1 ? 'just now' : hrs + 'h ago'}${note} <button id="refresh">↻</button>`;
  $('#refresh').onclick = () => loadData(true);
  if (ev?.deadline) status.title = 'Deadline ' + new Date(ev.deadline).toLocaleString();
}

function setData(d) {
  data = d;
  model = makeModel(d);
  state.squad = state.squad.filter(id => model.byId.has(id));
  renderSquad();
}

// ---------- reading the screenshot ----------
async function readScreenshot(file) {
  const bar = $('#prog'), msg = $('#ocrMsg');
  bar.style.display = 'block';
  const setP = (f, t) => { bar.firstElementChild.style.width = Math.round(f * 100) + '%'; if (t) msg.textContent = t; };
  setP(0.02, 'Getting the text reader ready (first time takes a few seconds)…');
  $('#results').classList.add('hidden');
  try {
    const img = await loadImage(file);
    $('#preview').src = img.src;
    $('#preview').style.display = 'block';
    const w = await getWorker(new URL('ocr/', location.href).href);
    if (!data) {
      msg.textContent = 'Waiting for player data…';
      await waitFor(() => data || dataError);
      if (!data) throw new Error(dataError);
    }
    const r = await readSquadImage(w, img, data, model.startGw, (step, i, n) => {
      if (step === 'page') setP(0.08 + 0.4 * i / n, 'Finding your players…');
      else setP(0.5 + 0.48 * i / n, `Reading player ${i + 1} of ${n}…`);
    });
    state.squad = r.ids;
    state.read = {};
    for (const p of r.picks) state.read[p.id] = { text: p.slot?.raw?.name?.[0]?.trim() || p.text || '', conf: p.conf };
    const bank = findBank(r.lines.map(l => l.text).join('\n'));
    if (bank != null && bank >= 0 && bank < 100) { state.bank = bank; $('#bank').value = bank.toFixed(1); }
    save();
    renderSquad();
    if (r.ids.length === 15) {
      setP(1, '✅ Read all 15 players from your screenshot.' + (r.gw && r.gw < model.startGw ? ` (It's from GW${r.gw}; advice is for GW${model.startGw}. If you've made transfers since, upload a new screenshot.)` : ''));
      $('#squadCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
    } else {
      setP(1, `⚠️ Only ${r.ids.length} of 15 players could be read. Please upload a screenshot of the Pick Team page showing the whole pitch and bench.`);
    }
  } catch (e) {
    console.error(e);
    setP(0, data ? '⚠️ Could not read that image (' + (e.message || e) + '). Try another screenshot of the Pick Team page.' : '⚠️ ' + (dataError || 'Could not load FPL player data.'));
  } finally {
    setTimeout(() => { bar.style.display = 'none'; }, 800);
  }
}

function waitFor(fn) {
  return new Promise(res => { const t = setInterval(() => { if (fn()) { clearInterval(t); res(); } }, 200); });
}

// ---------- squad (read from the screenshot) ----------
function renderSquad() {
  const box = $('#squad');
  if (!model) { box.innerHTML = '<div class="note">Loading…</div>'; return; }
  const players = state.squad.map(id => model.byId.get(id)).filter(Boolean);
  $('#squadCount').textContent = players.length + '/15';
  $('#analyse').disabled = players.length < 15;
  if (!players.length) { box.innerHTML = '<div class="note">Upload a screenshot to see your squad here.</div>'; return; }
  let html = '';
  for (const pos of [1, 2, 3, 4]) {
    const list = players.filter(p => p.pos === pos);
    html += `<div class="posgroup"><div class="lbl">${{ 1: 'Goalkeepers', 2: 'Defenders', 3: 'Midfielders', 4: 'Forwards' }[pos]}</div>`;
    for (const p of list) {
      const read = state.read[p.id]?.text;
      html += `<div class="slot"><span class="dot" style="background:${clubColor(p.team)}"></span>
        <span class="nm">${esc(p.web)} <small>${tShort(p.team)} · ${price(p.cost)}</small>${read && norm(read) !== norm(p.web) && norm(read.replace(/([a-z])B/g, '$1ss')) !== norm(p.web) ? `<div class="read">label: “${esc(read)}”</div>` : ''}</span></div>`;
    }
    html += '</div>';
  }
  box.innerHTML = html;
}

// ---------- upload ----------
const drop = $('#drop');
$('#file').onchange = e => { const f = e.target.files[0]; if (f) readScreenshot(f); e.target.value = ''; };
drop.addEventListener('dragover', e => { e.preventDefault(); drop.classList.add('over'); });
drop.addEventListener('dragleave', () => drop.classList.remove('over'));
drop.addEventListener('drop', e => { e.preventDefault(); drop.classList.remove('over'); const f = e.dataTransfer.files[0]; if (f) readScreenshot(f); });
document.addEventListener('paste', e => {
  const item = [...(e.clipboardData?.items || [])].find(i => i.type.startsWith('image/'));
  if (item) readScreenshot(item.getAsFile());
});

// ---------- options ----------
$('#bank').value = Number(state.bank || 0).toFixed(1);
$('#ft').value = String(state.ft);
$('#horizon').value = String(state.horizon);
$('#proxy').value = state.proxy || '';
$('#bank').onchange = () => { state.bank = Math.max(0, parseFloat($('#bank').value) || 0); save(); };
$('#ft').onchange = () => { state.ft = +$('#ft').value; save(); };
$('#horizon').onchange = () => { state.horizon = +$('#horizon').value; save(); };
$('#proxy').onchange = () => { state.proxy = $('#proxy').value.trim(); save(); };

// ---------- results ----------
document.querySelector('.tabs').onclick = e => {
  const b = e.target.closest('[data-tab]');
  if (!b) return;
  showTab(b.dataset.tab);
};
function showTab(t) {
  document.querySelectorAll('.tabs button').forEach(x => x.classList.toggle('on', x.dataset.tab === t));
  document.querySelectorAll('[data-pane]').forEach(x => x.classList.toggle('hidden', x.dataset.pane !== t));
}

$('#analyse').onclick = () => {
  const btn = $('#analyse');
  btn.disabled = true; btn.textContent = 'Working it out…';
  setTimeout(() => {
    try {
      const r = analyse(model, state.squad, { bank: state.bank, freeTransfers: state.ft, horizon: state.horizon });
      renderResults(r);
      $('#results').classList.remove('hidden');
      showTab('sum');
      $('#results').scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch (e) { console.error(e); alert('Something went wrong: ' + e.message); }
    btn.disabled = false; btn.textContent = 'Analyse my team';
  }, 30);
};

const f1 = x => x.toFixed(1);
const gwLabel = (r, k) => 'GW' + (r.startGw + k);

function fxChips(fixtures) {
  return fixtures.map(fs => fs.length
    ? fs.map(f => `<span class="fx f${f.fdr}">${tShort(f.opp)}<br>${f.home ? 'H' : 'A'}</span>`).join('')
    : '<span class="fx f0">—<br>blank</span>').join('');
}

// every suggested move, so the lineup can be shown after any of them
let moves = [], lastResult = null, lineupView = { mode: 'now', move: 0 };

function moveLabel(m) {
  return m.outs.map(e => e.p.web).join(' + ') + ' ➜ ' + m.ins.map(e => e.p.web).join(' + ');
}

// best XI for the squad after a move (outs replaced by ins)
function lineupAfter(r, m) {
  const out = new Set(m.outs.map(e => e.p.id));
  return bestXI(r.squad.filter(e => !out.has(e.p.id)).concat(m.ins), 0);
}

function moveHtml(m, r, n) {
  const idx = moves.indexOf(m);
  const hit = Math.max(0, n - r.ft) * 4;
  const outs = m.outs.map(e => `<span class="out">${esc(e.p.web)}</span>`).join(' + ');
  const ins = m.ins.map(e => `<span class="in">${esc(e.p.web)}</span>`).join(' + ');
  const detail = m.ins.map((e, i) => {
    const o = m.outs[i];
    return `${esc(o.p.web)} ${price(o.p.cost)} · ${f1(o.sum)} pts → ${esc(e.p.web)} (${tShort(e.p.team)}) ${price(e.p.cost)} · ${f1(e.sum)} pts`;
  }).join('<br>');
  return `<div class="move">${outs} ➜ ${ins}<span class="gain" style="color:${m.gain - hit > 0 ? 'var(--good)' : 'var(--muted)'}">+${f1(m.gain)}${hit ? ` <small>(−${hit})</small>` : ''}</span>
    <div class="sub">${detail}<br>Bank after: ${price(m.bankAfter)}</div>
    ${idx >= 0 ? `<button class="seeXI" data-move="${idx}">⚽ See lineup after this</button>` : ''}</div>`;
}

function playerCard(e, r, lineup, isNew = false) {
  const p = e.p;
  const cap = lineup.captain === e ? '<div class="badge">C</div>' : lineup.vice === e ? '<div class="badge v">V</div>' : '';
  const flag = p.status !== 'a' ? `<div class="flag ${p.status === 'd' ? '' : 'bad'}" title="${esc(p.news)}">!</div>` : '';
  const next = model.fx.get(p.team + ':' + r.startGw) || [];
  const opp = next.length ? next.map(f => tShort(f.opp) + (f.home ? ' (H)' : ' (A)')).join(', ') : 'No game';
  const col = CLUB[tShort(p.team)] || [clubColor(p.team), '#fff'];
  return `<div class="pl${isNew ? ' new' : ''}">${cap}${flag}${isNew ? '<div class="inb">IN</div>' : ''}<div class="shirt" style="background:${col[0]};border-color:${col[1]}"></div>
    <div class="n">${esc(p.web)}</div><div class="x">${f1(e.proj[0] || 0)} · ${opp}</div></div>`;
}

function pitchHtml(r, Lx, newIds) {
  const rows = [1, 2, 3, 4].map(pos => Lx.xi.filter(e => e.p.pos === pos));
  const card = e => playerCard(e, r, Lx, newIds.has(e.p.id));
  return `<div class="pitch">${rows.map(row => `<div class="line">${row.map(card).join('')}</div>`).join('')}</div>
    <div class="benchrow">${Lx.bench.map(card).join('')}</div>`;
}

function renderLineup() {
  const r = lastResult;
  const L = r.lineup;
  const after = lineupView.mode === 'after' && moves.length;
  const m = after ? moves[lineupView.move] : null;
  const Lx = m ? lineupAfter(r, m) : L;
  const newIds = new Set(m ? m.ins.map(e => e.p.id) : []);
  const hit = m ? Math.max(0, m.ins.length - r.ft) * 4 : 0;
  const changes = [];
  if (m) {
    if ((L.formation || []).join() !== (Lx.formation || []).join()) changes.push(`Formation ${L.formation?.join('-')} ➜ <b>${Lx.formation?.join('-')}</b>`);
    if (L.captain !== Lx.captain) changes.push(`Captain ${esc(L.captain?.p.web)} ➜ <b>${esc(Lx.captain?.p.web)}</b>`);
  }
  const opts = moves.map((mv, i) => `<option value="${i}"${i === lineupView.move ? ' selected' : ''}>${mv === r.plan.move ? '🧠 Recommended: ' : ''}${esc(moveLabel(mv))}</option>`).join('');
  $('[data-pane="xi"]').innerHTML = `<div class="card">
    <div class="seg">
      <button data-view="now" class="${after ? '' : 'on'}">Current team</button>
      <button data-view="after" class="${after ? 'on' : ''}"${moves.length ? '' : ' disabled'}>After transfers</button>
    </div>
    ${after ? `<select id="moveSel">${opts}</select>
      <div class="compare">GW${r.startGw}: <b>${f1(L.total)}</b> ➜ <b style="color:var(--good)">${f1(Lx.total)}</b> pts${hit ? ` (−${hit} hit)` : ''}${changes.length ? '<br>' + changes.join(' · ') : ''}</div>` : ''}
    <div class="formation">${Lx.formation ? Lx.formation.join('-') : ''} <small class="note">${after ? 'after transfers' : 'current team'}, GW${r.startGw} · ${f1(Lx.total)} pts</small></div>
    ${pitchHtml(r, Lx, newIds)}
    <p class="note">Number under each name = expected points for GW${r.startGw}. Bench is in the order FPL should bring players on. C = captain, V = vice-captain, ! = injury or suspension news${after ? ', IN = new signing' : ''}.</p></div>`;
}

$('[data-pane="xi"]').addEventListener('click', e => {
  const b = e.target.closest('[data-view]');
  if (!b || b.disabled) return;
  lineupView.mode = b.dataset.view;
  renderLineup();
});
$('[data-pane="xi"]').addEventListener('change', e => {
  if (e.target.id !== 'moveSel') return;
  lineupView.move = +e.target.value;
  renderLineup();
});
document.getElementById('results').addEventListener('click', e => {
  const b = e.target.closest('.seeXI');
  if (!b) return;
  lineupView = { mode: 'after', move: +b.dataset.move };
  renderLineup();
  showTab('xi');
  $('#results').scrollIntoView({ behavior: 'smooth', block: 'start' });
});

function renderResults(r) {
  const L = r.lineup;
  lastResult = r;
  moves = [];
  if (r.plan.move) moves.push(r.plan.move);
  for (const m of [...r.singles, ...r.doubles]) if (!moves.includes(m)) moves.push(m);
  lineupView = { mode: r.plan.move ? 'after' : 'now', move: 0 };
  const LA = r.plan.move ? lineupAfter(r, r.plan.move) : null;
  const planText = (() => {
    const pl = r.plan;
    if (pl.kind === 'roll') return `<b>Save your transfer.</b> No move adds enough points over the next ${r.horizon} gameweeks to be worth it${r.singles[0] ? ` (best was +${f1(r.singles[0].gain)}: ${esc(r.singles[0].outs[0].p.web)} ➜ ${esc(r.singles[0].ins[0].p.web)})` : ''}. ${r.ft < 5 ? 'You will have ' + Math.min(5, r.ft + 1) + ' free transfers next week.' : ''}`;
    const hit = Math.max(0, pl.n - r.ft) * 4;
    return `<b>Make ${pl.n} transfer${pl.n > 1 ? 's' : ''}${hit ? ` (−${hit} hit)` : ''}.</b>` + moveHtml(pl.move, r, pl.n);
  })();
  const sells = r.report.filter(x => x.verdict === 'sell');
  const news = r.report.filter(x => x.verdict === 'watch' && x.e.p.status !== 'a');
  const weak = r.report.filter(x => x.verdict === 'watch' && x.e.p.status === 'a').sort((a, b) => a.rel - b.rel).slice(0, 3);
  const warns = [];
  if (r.squad.length < 15) warns.push(`Only ${r.squad.length} of 15 players entered. Results are less accurate.`);
  if (r.clubWarn.length) warns.push(`More than 3 players from ${r.clubWarn.join(', ')}. That isn't allowed in FPL, so check your squad.`);
  for (const pos of [1, 2, 3, 4]) if (r.counts[pos] > QUOTA[pos]) warns.push(`Too many ${POS[pos]}s (${r.counts[pos]}).`);

  $('[data-pane="sum"]').innerHTML = `
    ${warns.map(w => `<div class="warnbox">${w}</div>`).join('')}
    <div class="card plan"><h2>🧠 Recommended for GW${r.startGw}</h2>${planText}</div>
    <div class="stats">
      <div class="stat"><div class="v">${f1(L.total)}${LA ? ` <span class="arrow">➜ ${f1(LA.total)}</span>` : ''}</div><div class="k">Expected points GW${r.startGw} (best XI + captain)${LA ? ', now ➜ after transfers' : ''}</div></div>
      <div class="stat"><div class="v">${L.formation ? L.formation.join('-') : '—'}${LA && LA.formation ? ` <span class="arrow">➜ ${LA.formation.join('-')}</span>` : ''}</div><div class="k">Best formation${LA ? ', now ➜ after transfers' : ''}</div></div>
      <div class="stat"><div class="v">${esc((LA || L).captain?.p.web || '—')}</div><div class="k">Captain (vice: ${esc((LA || L).vice?.p.web || '—')})</div></div>
      <div class="stat"><div class="v">${price(r.value + r.bank)}</div><div class="k">Team value incl. bank ${price(r.bank)}</div></div>
    </div>
    <div class="card"><h2>⚠️ Problems</h2>${sells.length || news.length ? '' : '<div class="note">No injuries or suspensions. Nobody needs selling right now.</div>'}
      ${sells.map(x => `<div class="move"><span class="out">${esc(x.e.p.web)}</span> <span class="why">${esc(x.reason)}${x.e.p.news && x.reason !== x.e.p.news ? ' · ' + esc(x.e.p.news) : ''}</span></div>`).join('')}
      ${news.map(x => `<div class="move"><span style="color:var(--warn);font-weight:600">${esc(x.e.p.web)}</span> <span class="why">${esc(x.reason)}</span></div>`).join('')}
      ${weak.length ? `<div class="note" style="margin-top:8px">Weakest for the next ${r.horizon} GW${r.horizon > 1 ? 's' : ''}: ${weak.map(x => `<b>${esc(x.e.p.web)}</b> (${f1(x.e.sum)})`).join(', ')}</div>` : ''}
    </div>`;

  renderLineup();

  // transfers
  const fmtList = (list, n) => list.length ? list.map(m => moveHtml(m, r, n)).join('') : '<div class="note">No transfer found within your budget.</div>';
  $('[data-pane="tr"]').innerHTML = `
    <div class="card"><h2>Best single transfers <small>points gained over ${r.horizon} GW${r.horizon > 1 ? 's' : ''}</small></h2>${fmtList(r.singles, 1)}</div>
    <div class="card"><h2>Best double transfers <small>${r.ft >= 2 ? 'free' : `costs −${(2 - r.ft) * 4} with ${r.ft} free`}</small></h2>${fmtList(r.doubles, 2)}</div>
    <p class="note">"+x" is how many more points your best team is expected to score with the new players, compared with your current squad. Numbers in brackets are the points hit you'd take.</p>`;

  // players list
  const rep = r.report.slice().sort((a, b) => a.e.p.pos - b.e.p.pos || b.e.sum - a.e.sum);
  $('[data-pane="sq"]').innerHTML = `<div class="card">${rep.map(x => `<div class="prow">
      <div class="ptop"><span class="dot" style="background:${clubColor(x.e.p.team)}"></span>
        <div class="pinfo"><b>${esc(x.e.p.web)}</b><div class="why">${POS[x.e.p.pos]} · ${tShort(x.e.p.team)} · ${price(x.e.p.cost)} · form ${x.e.p.form}</div></div>
        <div class="pnum"><b>${f1(x.e.sum)}</b><div class="why">${f1(x.e.proj[0] || 0)} next</div></div>
        <span class="chip ${x.verdict}">${{ sell: 'Sell', watch: 'Watch', keep: 'Keep', star: 'Star' }[x.verdict]}</span></div>
      <div class="fxrow">${fxChips(x.fixtures)}</div>
      ${x.reason && x.verdict !== 'keep' ? `<div class="why">${esc(x.reason)}</div>` : ''}</div>`).join('')}
    <p class="note">Big number = expected points over the next ${r.horizon} GW${r.horizon > 1 ? 's' : ''}. Fixture colours: green easy, grey medium, red hard, dark red very hard.</p></div>`;
}

renderSquad();
loadData();
