import { slimFplData } from './slim.js';
import { POS, QUOTA, norm, buildNameIndex, matchPlayers, squadFromMatches, findBank, makeModel, analyse } from './engine.js';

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

let data = null, model = null, nameIndex = null;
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

async function loadData(force = false) {
  const status = $('#dataStatus');
  const cached = store.get(CACHE_KEY);
  const age = d => Date.now() - new Date(d.updated).getTime();
  let d = null, note = '';
  if (!force && cached && age(cached) < FRESH_MS) d = cached;
  if (!d) {
    // a data.json next to the page (optional, e.g. written by a scheduled job)
    try {
      const local = await fetchJson('data.json', 8000);
      if (local?.players?.length && age(local) < 12 * 3600e3) d = local;
    } catch {}
  }
  if (!d) {
    status.textContent = 'Loading live FPL data…';
    try { d = await fetchLive(); store.set(CACHE_KEY, d); }
    catch (e) {
      if (cached) { d = cached; note = ' (offline copy)'; }
    }
  }
  if (!d) {
    status.innerHTML = 'Could not load FPL data.<br><button id="retry">Retry</button>';
    $('#retry').onclick = () => loadData(true);
    return;
  }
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
  nameIndex = buildNameIndex(d.players);
  state.squad = state.squad.filter(id => model.byId.has(id));
  renderSquad();
}

// ---------- OCR ----------
let worker = null;
async function getWorker(onProgress) {
  if (worker) return worker;
  const base = new URL('ocr/', location.href).href;
  worker = await Tesseract.createWorker('eng', 1, {
    workerPath: base + 'worker.min.js',
    corePath: base,
    langPath: base.replace(/\/$/, ''),
    logger: m => onProgress?.(m),
  });
  return worker;
}

function loadImage(file) {
  return new Promise((res, rej) => {
    const img = new Image();
    img.onload = () => res(img);
    img.onerror = rej;
    img.src = URL.createObjectURL(file);
  });
}

// Black-and-white copies of the screenshot, each tuned for one kind of text:
//  dark:  only dark pixels kept (dark names on white plates)
//  white: only white pixels kept (white names on dark plates)
//  grey:  plain greyscale at the original size
//  inv:   inverted greyscale with stretched contrast
const PASSES = [
  { mode: 'dark', width: 1600 },
  { mode: 'white', width: 1600 },
  { mode: 'grey', width: 0 },
  { mode: 'inv', width: 1400 },
];
function prepCanvas(img, { mode, width }) {
  const target = width || Math.min(2000, Math.max(800, img.naturalWidth));
  const scale = target / img.naturalWidth;
  const c = document.createElement('canvas');
  c.width = Math.round(img.naturalWidth * scale);
  c.height = Math.round(img.naturalHeight * scale);
  const g = c.getContext('2d', { willReadFrequently: true });
  g.imageSmoothingQuality = 'high';
  g.drawImage(img, 0, 0, c.width, c.height);
  const id = g.getImageData(0, 0, c.width, c.height);
  const px = id.data;
  for (let i = 0; i < px.length; i += 4) {
    const r = px[i], gr = px[i + 1], b = px[i + 2];
    let v;
    if (mode === 'dark') v = Math.max(r, gr, b) < 100 ? 0 : 255;
    else if (mode === 'white') v = Math.min(r, gr, b) > 170 ? 0 : 255;
    else {
      v = 0.299 * r + 0.587 * gr + 0.114 * b;
      if (mode === 'inv') { v = 255 - v; v = v < 90 ? 0 : v > 200 ? 255 : (v - 90) * 255 / 110; }
    }
    px[i] = px[i + 1] = px[i + 2] = v;
  }
  g.putImageData(id, 0, 0);
  return c;
}

function linesFrom(result, pass) {
  const out = [];
  for (const b of result.data.blocks || []) for (const p of b.paragraphs || []) for (const l of p.lines || []) {
    out.push({ text: l.text.trim(), y: l.bbox.y0, x: (l.bbox.x0 + l.bbox.x1) / 2, h: l.bbox.y1 - l.bbox.y0, pass });
  }
  if (!out.length && result.data.text) for (const t of result.data.text.split('\n')) out.push({ text: t, y: 0, x: 0 });
  return out;
}

async function readScreenshot(file) {
  const bar = $('#prog'), msg = $('#ocrMsg');
  bar.style.display = 'block';
  const setP = (f, t) => { bar.firstElementChild.style.width = Math.round(f * 100) + '%'; if (t) msg.textContent = t; };
  let phase = 0; // 0 = loading, then the pass number
  setP(0.02, 'Getting the text reader ready (first time takes a few seconds)…');
  try {
    const img = await loadImage(file);
    $('#preview').src = img.src;
    $('#preview').style.display = 'block';
    const w = await getWorker(m => {
      if (m.status === 'recognizing text') setP(0.1 + (phase - 1) * 0.225 + m.progress * 0.225);
      else if (phase === 0) setP(0.1);
    });
    if (!data) { msg.textContent = 'Waiting for player data…'; await waitFor(() => data); }
    const lines = [];
    await w.setParameters({ tessedit_pageseg_mode: '11' });
    for (let i = 0; i < PASSES.length; i++) {
      phase = i + 1;
      setP(0.1 + i * 0.225, `Reading names (pass ${i + 1} of ${PASSES.length})…`);
      const r = await w.recognize(prepCanvas(img, PASSES[i]), {}, { text: true, blocks: true });
      lines.push(...linesFrom(r, i));
    }
    const allText = lines.map(l => l.text).join('\n');
    
    const matches = matchPlayers(lines, data.players, nameIndex, data.teams);
    const ids = squadFromMatches(matches);
    state.squad = ids;
    state.read = {};
    for (const m of matches) if (ids.includes(m.p.id)) state.read[m.p.id] = m.text;
    const bank = findBank(allText);
    if (bank != null && bank >= 0 && bank < 100) { state.bank = bank; $('#bank').value = bank.toFixed(1); }
    save();
    renderSquad();
    setP(1, ids.length === 15
      ? '✅ Found all 15 players. Check them below, then press Analyse.'
      : `Found ${ids.length} of 15 players. Add the missing ones below.`);
    $('#squadCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (e) {
    console.error(e);
    setP(0, '⚠️ Could not read that image (' + (e.message || e) + '). You can still add players by hand below.');
  } finally {
    setTimeout(() => { bar.style.display = 'none'; }, 800);
  }
}

function waitFor(fn) {
  return new Promise(res => { const t = setInterval(() => { if (fn()) { clearInterval(t); res(); } }, 200); });
}

// ---------- squad editor ----------
function renderSquad() {
  const box = $('#squad');
  if (!model) { box.innerHTML = '<div class="note">Loading…</div>'; return; }
  const players = state.squad.map(id => model.byId.get(id)).filter(Boolean);
  let html = '';
  for (const pos of [1, 2, 3, 4]) {
    const list = players.filter(p => p.pos === pos);
    html += `<div class="posgroup"><div class="lbl">${{ 1: 'Goalkeepers', 2: 'Defenders', 3: 'Midfielders', 4: 'Forwards' }[pos]} (${list.length}/${QUOTA[pos]})</div>`;
    for (const p of list) {
      const read = state.read[p.id];
      html += `<div class="slot"><span class="dot" style="background:${clubColor(p.team)}"></span>
        <span class="nm">${esc(p.web)} <small>${tShort(p.team)} · ${price(p.cost)}</small>${read && norm(read) !== norm(p.web) ? `<div class="read">read as “${esc(read)}”</div>` : ''}</span>
        <button data-edit="${p.id}">✎</button><button data-del="${p.id}">✕</button></div>`;
    }
    for (let i = list.length; i < QUOTA[pos]; i++) html += `<div class="slot empty" data-add="${pos}">＋ Add ${POS[pos]}</div>`;
    html += '</div>';
  }
  box.innerHTML = html;
  $('#squadCount').textContent = players.length + '/15';
  $('#analyse').disabled = players.length < 11;
  const clubs = {};
  for (const p of players) clubs[p.team] = (clubs[p.team] || 0) + 1;
  const over = Object.entries(clubs).filter(([, n]) => n > 3).map(([t]) => tShort(+t));
  if (over.length) box.insertAdjacentHTML('beforeend', `<div class="warnbox">More than 3 players from ${over.join(', ')}. One of them is probably read wrong.</div>`);
}

$('#squad').addEventListener('click', e => {
  const t = e.target.closest('[data-edit],[data-del],[data-add]');
  if (!t) return;
  if (t.dataset.del) { state.squad = state.squad.filter(id => id !== +t.dataset.del); save(); renderSquad(); }
  else if (t.dataset.edit) { const p = model.byId.get(+t.dataset.edit); openPicker(p.pos, p.id); }
  else openPicker(+t.dataset.add, null);
});
$('#clearSquad').onclick = () => { if (confirm('Remove all players?')) { state.squad = []; state.read = {}; save(); renderSquad(); } };

let pick = null;
function openPicker(pos, replaceId) {
  pick = { pos, replaceId };
  $('#modal').classList.remove('hidden');
  $('#search').value = '';
  $('#searchNote').textContent = replaceId ? `Replace ${model.byId.get(replaceId).web} with:` : `Add a ${POS[pos]}:`;
  renderPicker();
  setTimeout(() => $('#search').focus(), 50);
}
function renderPicker() {
  const q = $('#search').value.trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  const inSquad = new Set(state.squad);
  const list = data.players
    .filter(p => p.pos === pick.pos && !inSquad.has(p.id))
    .filter(p => !q || (p.web + ' ' + p.first + ' ' + p.second + ' ' + tShort(p.team) + ' ' + model.teamById.get(p.team)?.name)
      .toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').includes(q))
    .sort((a, b) => b.own - a.own)
    .slice(0, 60);
  $('#searchList').innerHTML = list.map(p => `<div class="opt" data-id="${p.id}"><span class="dot" style="background:${clubColor(p.team)}"></span>
    <span class="nm">${esc(p.web)} <small>${esc(p.first)} ${esc(p.second)} · ${tShort(p.team)}</small></span><span>${price(p.cost)}</span></div>`).join('')
    || '<div class="note">No players found.</div>';
}
$('#search').oninput = renderPicker;
$('#closeModal').onclick = () => $('#modal').classList.add('hidden');
$('#modal').onclick = e => { if (e.target.id === 'modal') $('#modal').classList.add('hidden'); };
$('#searchList').onclick = e => {
  const o = e.target.closest('[data-id]');
  if (!o) return;
  const id = +o.dataset.id;
  if (pick.replaceId) state.squad = state.squad.map(x => x === pick.replaceId ? id : x);
  else state.squad.push(id);
  delete state.read[pick.replaceId];
  save(); renderSquad();
  $('#modal').classList.add('hidden');
};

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

function moveHtml(m, r, n) {
  const hit = Math.max(0, n - r.ft) * 4;
  const outs = m.outs.map(e => `<span class="out">${esc(e.p.web)}</span>`).join(' + ');
  const ins = m.ins.map(e => `<span class="in">${esc(e.p.web)}</span>`).join(' + ');
  const detail = m.ins.map((e, i) => {
    const o = m.outs[i];
    return `${esc(o.p.web)} ${price(o.p.cost)} · ${f1(o.sum)} pts → ${esc(e.p.web)} (${tShort(e.p.team)}) ${price(e.p.cost)} · ${f1(e.sum)} pts`;
  }).join('<br>');
  return `<div class="move">${outs} ➜ ${ins}<span class="gain" style="color:${m.gain - hit > 0 ? 'var(--good)' : 'var(--muted)'}">+${f1(m.gain)}${hit ? ` <small>(−${hit})</small>` : ''}</span>
    <div class="sub">${detail}<br>Bank after: ${price(m.bankAfter)}</div></div>`;
}

function playerCard(e, r, lineup) {
  const p = e.p;
  const cap = lineup.captain === e ? '<div class="badge">C</div>' : lineup.vice === e ? '<div class="badge v">V</div>' : '';
  const flag = p.status !== 'a' ? `<div class="flag ${p.status === 'd' ? '' : 'bad'}" title="${esc(p.news)}">!</div>` : '';
  const next = model.fx.get(p.team + ':' + r.startGw) || [];
  const opp = next.length ? next.map(f => tShort(f.opp) + (f.home ? ' (H)' : ' (A)')).join(', ') : 'No game';
  const col = CLUB[tShort(p.team)] || [clubColor(p.team), '#fff'];
  return `<div class="pl">${cap}${flag}<div class="shirt" style="background:${col[0]};border-color:${col[1]}"></div>
    <div class="n">${esc(p.web)}</div><div class="x">${f1(e.proj[0] || 0)} · ${opp}</div></div>`;
}

function renderResults(r) {
  const L = r.lineup;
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
      <div class="stat"><div class="v">${f1(L.total)}</div><div class="k">Expected points GW${r.startGw} (best XI + captain)</div></div>
      <div class="stat"><div class="v">${L.formation ? L.formation.join('-') : '—'}</div><div class="k">Best formation</div></div>
      <div class="stat"><div class="v">${L.captain ? esc(L.captain.p.web) : '—'}</div><div class="k">Captain (vice: ${L.vice ? esc(L.vice.p.web) : '—'})</div></div>
      <div class="stat"><div class="v">${price(r.value + r.bank)}</div><div class="k">Team value incl. bank ${price(r.bank)}</div></div>
    </div>
    <div class="card"><h2>⚠️ Problems</h2>${sells.length || news.length ? '' : '<div class="note">No injuries or suspensions. Nobody needs selling right now.</div>'}
      ${sells.map(x => `<div class="move"><span class="out">${esc(x.e.p.web)}</span> <span class="why">${esc(x.reason)}${x.e.p.news && x.reason !== x.e.p.news ? ' · ' + esc(x.e.p.news) : ''}</span></div>`).join('')}
      ${news.map(x => `<div class="move"><span style="color:var(--warn);font-weight:600">${esc(x.e.p.web)}</span> <span class="why">${esc(x.reason)}</span></div>`).join('')}
      ${weak.length ? `<div class="note" style="margin-top:8px">Weakest for the next ${r.horizon} GW${r.horizon > 1 ? 's' : ''}: ${weak.map(x => `<b>${esc(x.e.p.web)}</b> (${f1(x.e.sum)})`).join(', ')}</div>` : ''}
    </div>`;

  // lineup
  const rows = [1, 2, 3, 4].map(pos => L.xi.filter(e => e.p.pos === pos));
  $('[data-pane="xi"]').innerHTML = `<div class="card"><div class="formation">${L.formation ? L.formation.join('-') : ''} <small class="note">for GW${r.startGw}</small></div>
    <div class="pitch">${rows.map(row => `<div class="line">${row.map(e => playerCard(e, r, L)).join('')}</div>`).join('')}</div>
    <div class="benchrow">${L.bench.map(e => playerCard(e, r, L)).join('')}</div>
    <p class="note">Number under each name = expected points for GW${r.startGw}. Bench is in the order FPL should bring players on. C = captain, V = vice-captain, ! = injury or suspension news.</p></div>`;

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
