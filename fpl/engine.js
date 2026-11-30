// FPL Scout engine: name matching, points projection, best XI and transfer search.
// No DOM code here so it can be tested in Node.

export const POS = { 1: 'GK', 2: 'DEF', 3: 'MID', 4: 'FWD' };
export const QUOTA = { 1: 2, 2: 5, 3: 5, 4: 3 };
export const FORMATIONS = [
  [3, 4, 3], [3, 5, 2], [4, 3, 3], [4, 4, 2], [4, 5, 1], [5, 3, 2], [5, 4, 1], [5, 2, 3], [3, 3, 4]
].filter(([d, m, f]) => d >= 3 && d <= 5 && m >= 2 && m <= 5 && f >= 1 && f <= 3 && d + m + f === 10);

// ---------- name matching (for OCR) ----------

export function norm(s) {
  return String(s || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/ø/gi, 'o').replace(/ß/g, 'ss').replace(/[łŁ]/g, 'l').replace(/[ıİ]/g, 'i')
    .toLowerCase().replace(/[^a-z]/g, '');
}

function lev(a, b) {
  if (a === b) return 0;
  const m = a.length, n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = new Array(n + 1), cur = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    [prev, cur] = [cur, prev];
  }
  return prev[n];
}

export function similarity(a, b) {
  if (!a || !b) return 0;
  return 1 - lev(a, b) / Math.max(a.length, b.length);
}

// Index of every name a player could be shown as.
export function buildNameIndex(players) {
  const keys = new Map(); // normalized name -> [{p, w}]
  const add = (k, p, w) => {
    if (!k || k.length < 3) return;
    if (!keys.has(k)) keys.set(k, []);
    const arr = keys.get(k);
    if (!arr.some(x => x.p === p)) arr.push({ p, w });
  };
  for (const p of players) {
    add(norm(p.web), p, 1);
    // "M.Salah" -> "salah"; "Alexander-Arnold" stays whole
    const webParts = String(p.web).split(/[.\s]+/).filter(Boolean);
    if (webParts.length > 1) add(norm(webParts[webParts.length - 1]), p, 0.9);
    add(norm(p.second), p, 0.85);
    add(norm(p.first + p.second), p, 0.85);
  }
  return keys;
}

// Splits OCR text into candidate strings (single words and joined pairs).
export function ocrCandidates(lines) {
  const out = [];
  // a name wrapped over two lines ("Alexander-" / "Arnold"): join with the closest line just below it
  for (const a of lines) {
    const at = String(a.text ?? a).trim();
    if (!/[A-Za-zÀ-ž]-$/.test(at)) continue;
    const h = a.h || 20;
    let best = null;
    for (const b of lines) {
      if (b === a || b.pass !== a.pass || !(b.y > a.y) || b.y - a.y > h * 2.5) continue;
      const d = Math.abs((b.x ?? 0) - (a.x ?? 0)) + (b.y - a.y);
      if (Math.abs((b.x ?? 0) - (a.x ?? 0)) < h * 4 && (!best || d < best.d)) best = { b, d };
    }
    if (best) out.push({ text: at.split(/\s+/).pop() + String(best.b.text).trim().split(/\s+/)[0], y: a.y ?? 0, x: a.x ?? 0 });
  }
  for (const line of lines) {
    const words = String(line.text || line).split(/\s+/).map(w => w.replace(/^[^A-Za-zÀ-ž]+|[^A-Za-zÀ-ž.]+$/g, '')).filter(Boolean);
    for (let i = 0; i < words.length; i++) {
      out.push({ text: words[i], y: line.y ?? 0, x: line.x ?? 0 });
      if (i + 1 < words.length) out.push({ text: words[i] + words[i + 1], y: line.y ?? 0, x: line.x ?? 0 });
    }
  }
  return out;
}

const STOP = new Set(['pick', 'team', 'points', 'transfers', 'bench', 'captain', 'vice', 'fixture', 'fixtures', 'gameweek',
  'deadline', 'save', 'reset', 'auto', 'pick', 'list', 'view', 'pitch', 'status', 'leagues', 'home', 'away', 'total',
  'average', 'highest', 'rank', 'free', 'cost', 'bank', 'money', 'remaining', 'wildcard', 'triple', 'boost', 'hit',
  'make', 'confirm', 'premier', 'league', 'fantasy', 'goalkeeper', 'goalkeepers', 'defenders', 'midfielders', 'forwards',
  'selected', 'form', 'price', 'more', 'info', 'substitutes', 'show', 'news', 'chips', 'played', 'manager']);

// Returns players found in OCR text, best guess per text, sorted by confidence.
export function matchPlayers(lines, players, index = buildNameIndex(players), teams = []) {
  const stop = new Set([...STOP, ...teams.flatMap(t => [norm(t.short), norm(t.name)])]);
  const found = new Map(); // id -> {p, score, y, x, text}
  const allKeys = [...index.keys()];
  for (const c of ocrCandidates(lines)) {
    const n = norm(c.text);
    if (n.length < 3 || stop.has(n)) continue;
    let best = null;
    const exact = index.get(n);
    if (exact) {
      for (const e of exact) {
        const s = e.w + e.p.own / 1000; // more-owned player wins a tie
        if (!best || s > best.s) best = { p: e.p, s, sim: 1 };
      }
    } else if (n.length >= 4) {
      for (const k of allKeys) {
        if (Math.abs(k.length - n.length) > 2) continue;
        const sim = similarity(n, k);
        const need = n.length <= 5 ? 0.8 : 0.75;
        if (sim < need) continue;
        for (const e of index.get(k)) {
          const s = sim * e.w + e.p.own / 1000;
          if (!best || s > best.s) best = { p: e.p, s, sim };
        }
      }
    }
    if (!best) continue;
    const prev = found.get(best.p.id);
    if (!prev || best.s > prev.score) found.set(best.p.id, { p: best.p, score: best.s, y: c.y, x: c.x, text: c.text });
  }
  return [...found.values()].sort((a, b) => b.score - a.score);
}

// Fills a 15-man squad from matches, respecting 2/5/5/3.
export function squadFromMatches(matches) {
  const count = { 1: 0, 2: 0, 3: 0, 4: 0 };
  const squad = [];
  for (const m of matches) {
    if (count[m.p.pos] >= QUOTA[m.p.pos]) continue;
    count[m.p.pos]++;
    squad.push(m.p.id);
    if (squad.length === 15) break;
  }
  return squad;
}

// "Bank £1.5m", "Money remaining 0.3", "ITB 2.0"
export function findBank(text) {
  const m = String(text).match(/(?:bank|remaining|itb)[^0-9£\-]{0,15}£?\s*(-?\d{1,3}(?:[.,]\d)?)\s*m?/i);
  return m ? parseFloat(m[1].replace(',', '.')) : null;
}

// ---------- projection ----------

export function makeModel(data) {
  const byId = new Map(data.players.map(p => [p.id, p]));
  const teamById = new Map(data.teams.map(t => [t.id, t]));
  const nextEv = data.events.find(e => e.next) || data.events.find(e => !e.finished) || data.events[data.events.length - 1];
  const startGw = nextEv ? nextEv.id : 1;
  const played = Math.max(1, data.events.filter(e => e.finished).length);
  // fixtures per team per gw: [{opp, home, fdr}]
  const fx = new Map();
  for (const [ev, h, a, hd, ad] of data.fixtures) {
    if (ev < startGw) continue;
    const kh = h + ':' + ev, ka = a + ':' + ev;
    if (!fx.has(kh)) fx.set(kh, []);
    if (!fx.has(ka)) fx.set(ka, []);
    fx.get(kh).push({ opp: a, home: true, fdr: hd });
    fx.get(ka).push({ opp: h, home: false, fdr: ad });
  }
  const lastGw = data.events.length ? data.events[data.events.length - 1].id : startGw;
  return { data, byId, teamById, startGw, lastGw, played, fx };
}

export function teamFixtures(model, teamId, gw) {
  return model.fx.get(teamId + ':' + gw) || [];
}

// Base points per match before fixture and availability.
export function basePoints(model, p) {
  const reliability = Math.min(1, Math.max(0.25, p.starts / (model.played * 0.9)));
  const ppg = p.ppg * reliability;
  // simple attacking model from xGI, per 90 with typical minutes
  const goalPts = { 1: 6, 2: 6, 3: 5, 4: 4 }[p.pos];
  const minsPerGame = p.starts ? Math.min(90, p.mins / Math.max(1, p.starts)) : 0;
  const xModel = p.mins >= 180
    ? reliability * (2 + p.xgi90 * (minsPerGame / 90) * (goalPts * 0.75 + 3 * 0.25) + (p.pos <= 2 ? Math.max(0, 0.45 - p.xgc90 * 0.25) * 4 : p.pos === 3 ? 0.3 : 0) + 0.4)
    : 0;
  let base;
  if (p.mins >= 180) base = 0.3 * p.form + 0.3 * ppg + 0.2 * p.ep + 0.2 * xModel;
  else base = 0.5 * p.form + 0.5 * p.ep;
  return Math.max(0, base);
}

function availability(p, k) {
  // k = 0 for the next gameweek, 1 for the one after, ...
  const c = p.chance == null ? 100 : p.chance;
  if (p.status === 'u' || p.status === 'n') return 0;
  if (p.status === 'i' || p.status === 's') {
    if (c > 0 && c < 100) return Math.min(1, c / 100 + k * 0.25);
    return k === 0 ? 0 : k === 1 ? 0.25 : k === 2 ? 0.55 : 0.8;
  }
  if (p.status === 'd') return Math.min(1, c / 100 + k * 0.3);
  return 1;
}

function fdrMult(fdr, pos) {
  const k = pos <= 2 ? 0.16 : 0.11;
  return Math.max(0.5, 1 + (3 - fdr) * k);
}

// Projected points per gameweek for the next `horizon` gameweeks.
export function project(model, p, horizon) {
  const base = basePoints(model, p);
  const out = [];
  for (let k = 0; k < horizon; k++) {
    const gw = model.startGw + k;
    if (gw > model.lastGw) break;
    const fs = teamFixtures(model, p.team, gw);
    let pts = 0;
    for (const f of fs) pts += base * fdrMult(f.fdr, p.pos);
    out.push(pts * availability(p, k));
  }
  return out;
}

// ---------- lineup ----------

// players: [{p, proj:[...]}], gwIndex: which week to pick for
export function bestXI(entries, gwIndex = 0) {
  const val = e => e.proj[gwIndex] || 0;
  const by = { 1: [], 2: [], 3: [], 4: [] };
  for (const e of entries) by[e.p.pos].push(e);
  for (const k in by) by[k].sort((a, b) => val(b) - val(a));
  let best = null;
  for (const [d, m, f] of FORMATIONS) {
    if (by[1].length < 1 || by[2].length < d || by[3].length < m || by[4].length < f) continue;
    const xi = [by[1][0], ...by[2].slice(0, d), ...by[3].slice(0, m), ...by[4].slice(0, f)];
    const total = xi.reduce((s, e) => s + val(e), 0);
    if (!best || total > best.total) best = { formation: [d, m, f], xi, total };
  }
  if (!best) {
    // incomplete squad: take what we can
    const xi = entries.slice().sort((a, b) => val(b) - val(a)).slice(0, 11);
    best = { formation: null, xi, total: xi.reduce((s, e) => s + val(e), 0) };
  }
  const inXi = new Set(best.xi);
  const bench = entries.filter(e => !inXi.has(e));
  bench.sort((a, b) => (a.p.pos === 1) - (b.p.pos === 1) || val(b) - val(a));
  // FPL bench: GK first, then outfield in order
  const gk = bench.filter(e => e.p.pos === 1);
  const outfield = bench.filter(e => e.p.pos !== 1);
  const sorted = best.xi.slice().sort((a, b) => val(b) - val(a));
  const captain = sorted[0], vice = sorted[1];
  return { ...best, total: best.total + (captain ? val(captain) : 0), bench: [...gk, ...outfield], captain, vice };
}

// Total expected points of a squad over the horizon: best XI each week + captain + a little bench value.
export function squadValue(entries, weeks) {
  let total = 0;
  for (let k = 0; k < weeks; k++) {
    const r = bestXI(entries, k);
    total += r.total;
    total += r.bench.reduce((s, e) => s + (e.proj[k] || 0), 0) * 0.1;
  }
  return total;
}

// ---------- transfers ----------

export function analyse(model, squadIds, opts = {}) {
  const horizon = opts.horizon || 5;
  const bank = Math.round((opts.bank || 0) * 10);
  const ft = opts.freeTransfers ?? 1;
  const sell = opts.sellPrices || {}; // id -> tenths
  const all = model.data.players.map(p => ({ p, proj: project(model, p, horizon) }));
  for (const e of all) e.sum = e.proj.reduce((s, x) => s + x, 0);
  const entryById = new Map(all.map(e => [e.p.id, e]));
  const squad = squadIds.map(id => entryById.get(id)).filter(Boolean);
  const weeks = squad.length ? squad[0].proj.length : 0;
  const lineup = bestXI(squad, 0);
  const baseValue = squadValue(squad, weeks);
  const sellOf = p => sell[p.id] ?? p.cost;
  const clubCount = squad.reduce((m, e) => (m[e.p.team] = (m[e.p.team] || 0) + 1, m), {});
  const inSquad = new Set(squad.map(e => e.p.id));

  // candidate pool: best per position by horizon points, plus best value picks
  const pool = { 1: [], 2: [], 3: [], 4: [] };
  for (const pos of [1, 2, 3, 4]) {
    const list = all.filter(e => e.p.pos === pos && !inSquad.has(e.p.id) && e.sum > 0);
    const top = list.slice().sort((a, b) => b.sum - a.sum).slice(0, 30);
    const value = list.slice().sort((a, b) => b.sum / b.p.cost - a.sum / a.p.cost).slice(0, 12);
    pool[pos] = [...new Set([...top, ...value])];
  }

  const swap = (outs, ins) => {
    const out = new Set(outs.map(e => e.p.id));
    return squad.filter(e => !out.has(e.p.id)).concat(ins);
  };
  const clubsOk = (outs, ins) => {
    const c = { ...clubCount };
    for (const e of outs) c[e.p.team]--;
    for (const e of ins) { c[e.p.team] = (c[e.p.team] || 0) + 1; if (c[e.p.team] > 3) return false; }
    return true;
  };

  // singles
  const singles = [];
  for (const out of squad) {
    const budget = bank + sellOf(out.p);
    for (const inn of pool[out.p.pos]) {
      if (inn.p.cost > budget) continue;
      if (!clubsOk([out], [inn])) continue;
      const gain = squadValue(swap([out], [inn]), weeks) - baseValue;
      singles.push({ outs: [out], ins: [inn], gain, bankAfter: budget - inn.p.cost });
    }
  }
  singles.sort((a, b) => b.gain - a.gain);
  const bestSingles = [];
  const usedOut = new Set();
  for (const s of singles) {
    if (usedOut.has(s.outs[0].p.id)) continue;
    usedOut.add(s.outs[0].p.id);
    bestSingles.push(s);
    if (bestSingles.length >= 6) break;
  }

  // doubles: try pairs from the weakest players and the outs of the best singles
  const weak = squad.slice().sort((a, b) => (a.sum / Math.max(1, weeks)) - (b.sum / Math.max(1, weeks))).slice(0, 5);
  const outsPool = [...new Set([...weak, ...bestSingles.slice(0, 4).map(s => s.outs[0])])];
  const doubles = [];
  for (let i = 0; i < outsPool.length; i++) {
    for (let j = i + 1; j < outsPool.length; j++) {
      const o1 = outsPool[i], o2 = outsPool[j];
      const budget = bank + sellOf(o1.p) + sellOf(o2.p);
      const p1 = pool[o1.p.pos].slice(0, 22), p2 = pool[o2.p.pos].slice(0, 22);
      let best = null;
      for (const a of p1) for (const b of p2) {
        if (a === b || a.p.cost + b.p.cost > budget) continue;
        if (!clubsOk([o1, o2], [a, b])) continue;
        // quick filter before full evaluation
        const rough = a.sum + b.sum - o1.sum - o2.sum;
        if (best && rough < best.rough - 6) continue;
        const gain = squadValue(swap([o1, o2], [a, b]), weeks) - baseValue;
        if (!best || gain > best.gain) best = { outs: [o1, o2], ins: [a, b], gain, rough, bankAfter: budget - a.p.cost - b.p.cost };
      }
      if (best) doubles.push(best);
    }
  }
  doubles.sort((a, b) => b.gain - a.gain);

  // plan
  const hit = n => Math.max(0, n - ft) * 4;
  const options = [{ kind: 'roll', n: 0, net: 0, gain: 0 }];
  if (bestSingles[0]) options.push({ kind: 'single', n: 1, move: bestSingles[0], gain: bestSingles[0].gain, net: bestSingles[0].gain - hit(1) });
  if (doubles[0]) options.push({ kind: 'double', n: 2, move: doubles[0], gain: doubles[0].gain, net: doubles[0].gain - hit(2) });
  // Rolling a transfer is worth something if we have fewer than 5 banked
  const rollValue = ft < 5 ? 1.5 : 0;
  options[0].net = rollValue;
  const plan = options.slice().sort((a, b) => b.net - a.net)[0];

  // per-player verdicts
  const avgByPos = {};
  for (const pos of [1, 2, 3, 4]) {
    const top = all.filter(e => e.p.pos === pos).sort((a, b) => b.sum - a.sum).slice(0, 40);
    avgByPos[pos] = top.reduce((s, e) => s + e.sum, 0) / Math.max(1, top.length);
  }
  const report = squad.map(e => {
    const fixtures = [];
    for (let k = 0; k < weeks; k++) fixtures.push(teamFixtures(model, e.p.team, model.startGw + k));
    const rel = avgByPos[e.p.pos] ? e.sum / avgByPos[e.p.pos] : 1;
    let verdict = 'keep', reason = '';
    const avail = e.p.status !== 'a';
    if (e.p.status === 'u' || e.p.status === 'n') { verdict = 'sell'; reason = 'Not available'; }
    else if ((e.p.status === 'i' || e.p.status === 's') && (e.p.chance == null || e.p.chance <= 25)) { verdict = 'sell'; reason = e.p.status === 's' ? 'Suspended' : 'Injured'; }
    else if (rel < 0.55 && e.p.pos !== 1) { verdict = 'sell'; reason = 'Low expected points'; }
    else if (avail) { verdict = 'watch'; reason = e.p.news || 'Doubtful'; }
    else if (rel < 0.8) { verdict = 'watch'; reason = 'Below average'; }
    else if (rel >= 1.25) { verdict = 'star'; reason = 'Top pick'; }
    return { e, fixtures, verdict, reason, rel };
  });

  const value = squad.reduce((s, e) => s + e.p.cost, 0);
  const clubWarn = Object.entries(clubCount).filter(([, n]) => n > 3).map(([t]) => model.teamById.get(+t)?.short);
  const counts = { 1: 0, 2: 0, 3: 0, 4: 0 };
  for (const e of squad) counts[e.p.pos]++;

  return { horizon: weeks, startGw: model.startGw, squad, lineup, report, singles: bestSingles, doubles: doubles.slice(0, 4), plan, ft, value, bank, clubWarn, counts, baseValue };
}
