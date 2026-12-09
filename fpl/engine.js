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

// ---------- reading a squad from a screenshot (slot based) ----------
// On the Pick Team screen every player has a label: name, then next fixture ("CHE (H)").
// The fixture is easy to read and tells us the player's club, the label's row tells us
// the position, so the name only has to be the closest one among a handful of players.

const nameKeys = p => {
  const parts = String(p.web).split(/[.\s]+/).filter(Boolean);
  return [...new Set([norm(p.web), norm(parts[parts.length - 1]), norm(p.second), norm(p.first + p.second),
    ...String(p.second).split(/[\s-]+/).map(norm).filter(k => !PARTICLES.has(k))])].filter(k => k.length >= 3);
};
// "van", "de", "dos"…: on their own they don't name anyone
const PARTICLES = new Set(['van', 'von', 'den', 'der', 'dos', 'das', 'del', 'della', 'ten', 'ter', 'ben', 'bin', 'abu', 'mac']);

// How well a read string fits a player, 0..1
export function nameScore(strings, p) {
  const keys = p._keys || (p._keys = nameKeys(p));
  let best = 0;
  for (let s of strings) {
    // "Hughess…": the shown part is the start of a longer name
    if (s.endsWith('*')) {
      s = s.slice(0, -1);
      if (s.length < 3) continue;
      for (const k of keys) {
        if (k.length <= s.length) continue;
        const sc = similarity(s, k.slice(0, s.length)) * (0.9 + 0.08 * Math.min(1, s.length / 6));
        if (sc > best) best = sc;
      }
      continue;
    }
    if (s.length < 2) continue;
    for (const k of keys) {
      let sc = similarity(s, k);
      if (s.length >= 4 && (k.startsWith(s) || k.includes(s))) sc = Math.max(sc, 0.68 + 0.17 * s.length / k.length);
      if (k.length >= 4 && s.includes(k)) sc = Math.max(sc, 0.8 + 0.15 * k.length / s.length);
      if (sc > best) best = sc;
    }
  }
  return best;
}

const FIX_RE = /^\(?([HAha])\)?[,.;:]?$/;

function teamCode(tok, shorts) {
  const t = tok.toUpperCase().replace(/[^A-Z]/g, '');
  if (t.length < 2 || t.length > 4) return null;
  if (shorts.has(t)) return t;
  // one wrong letter is fine if only one club fits
  let best = null, n = 0;
  for (const s of shorts) if (s.length === 3 && t.length === 3 && [0, 1, 2].filter(i => s[i] !== t[i]).length === 1) { best = s; n++; }
  return n === 1 ? best : null;
}

// Every "XXX (H)" in the text, with its position.
export function findFixtureAnchors(lines, teams) {
  const shorts = new Set(teams.map(t => t.short.toUpperCase()));
  const out = [];
  for (const line of lines) {
    const ws = line.words || [];
    for (let i = 0; i < ws.length; i++) {
      const w = ws[i];
      let code = null, home = null, box = null;
      const glued = w.text.match(/^([A-Za-z]{3})\(?([HAha])\)?[,.]?$/);
      if (glued && w.text.includes('(')) { code = teamCode(glued[1], shorts); home = glued[2].toUpperCase() === 'H'; box = w; }
      else if (i + 1 < ws.length && FIX_RE.test(ws[i + 1].text)) {
        code = teamCode(w.text, shorts);
        home = ws[i + 1].text.replace(/[^HAha]/g, '').toUpperCase() === 'H';
        box = { x0: w.x0, y0: Math.min(w.y0, ws[i + 1].y0), x1: ws[i + 1].x1, y1: Math.max(w.y1, ws[i + 1].y1) };
      }
      if (!code) continue;
      const h = Math.max(4, box.y1 - box.y0);
      const fix = { code, home, x0: box.x0, x1: box.x1 };
      // a double gameweek shows two fixtures side by side in one label
      const prev = out[out.length - 1];
      if (prev && prev.pass === line.pass && Math.abs(prev.y0 - box.y0) < h * 0.6 && box.x0 - prev.x1 < h * 1.2 && box.x0 > prev.x0) {
        prev.fixtures.push(fix); prev.x1 = box.x1; prev.cx = (prev.x0 + prev.x1) / 2; continue;
      }
      out.push({ pass: line.pass, fixtures: [fix], x0: box.x0, x1: box.x1, y0: box.y0, y1: box.y1, h, cx: (box.x0 + box.x1) / 2 });
    }
  }
  return out;
}

// Same label read in several passes -> one slot.
function mergeAnchors(anchors) {
  const slots = [];
  for (const a of anchors.sort((p, q) => q.fixtures.length - p.fixtures.length)) {
    const s = slots.find(s => Math.abs(s.cy - (a.y0 + a.y1) / 2) < Math.max(s.h, a.h) * 0.8 && Math.abs(s.cx - a.cx) < Math.max(s.h, a.h) * 1.5);
    if (s) { s.votes.push(a); continue; }
    slots.push({ cx: a.cx, cy: (a.y0 + a.y1) / 2, y0: a.y0, h: a.h, w: a.x1 - a.x0, votes: [a] });
  }
  for (const s of slots) {
    // most common reading of the fixture(s)
    const tally = new Map();
    for (const v of s.votes) { const k = v.fixtures.map(f => f.code + (f.home ? 'H' : 'A')).join(','); tally.set(k, (tally.get(k) || 0) + 1); }
    const key = [...tally.entries()].sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)[0][0];
    s.fixtures = key.split(',').map(k => ({ code: k.slice(0, -1), home: k.endsWith('H') }));
    s.h = s.votes.reduce((m, v) => m + v.h, 0) / s.votes.length;
    s.y0 = Math.min(...s.votes.map(v => v.y0));
  }
  return slots;
}

// Clubs that could play the shown fixture(s) in gameweek gw.
function teamsForFixtures(fixtures, data, gw) {
  const byShort = new Map(data.teams.map(t => [t.short.toUpperCase(), t.id]));
  let set = null;
  for (const f of fixtures) {
    const opp = byShort.get(f.code);
    const found = new Set();
    for (const [ev, h, a] of data.fixtures) {
      if (ev !== gw) continue;
      if (f.home && a === opp) found.add(h);
      if (!f.home && h === opp) found.add(a);
    }
    set = set ? new Set([...set].filter(x => found.has(x))) : found;
  }
  return set && set.size ? set : null;
}

// Which gameweek the screenshot shows: the one whose fixtures fit the most
// labels, preferring the "Gameweek N" heading and then the next gameweek.
// null when no gameweek fits most of them.
export function screenshotGw(slots, data, startGw, lines = []) {
  const withFix = slots.filter(s => s.fixtures && s.fixtures.length);
  const gws = [...new Set(data.fixtures.map(f => f[0]))];
  if (!withFix.length || !gws.length) return startGw;
  let heading = null;
  for (const l of lines) {
    const m = /game\s*week\s*(\d{1,2})\b/i.exec(l.text || '');
    if (m && gws.includes(+m[1])) { heading = +m[1]; break; }
  }
  let best = startGw, bestKey = -1;
  for (const gw of gws) {
    const fit = withFix.filter(s => teamsForFixtures(s.fixtures, data, gw)).length;
    const key = fit * 1000 + (gw === heading ? 500 : 0) + (gw === startGw ? 100 : 0) - Math.abs(gw - startGw);
    if (key > bestKey) { bestKey = key; best = gw; }
  }
  // fixtures that fit no gameweek well (e.g. misread): don't use them as club clues
  return Math.floor(bestKey / 1000) >= Math.max(2, withFix.length * 0.6) ? best : null;
}

export function rowsOf(slots) {
  const sorted = slots.slice().sort((a, b) => a.cy - b.cy);
  const rows = [];
  for (const s of sorted) {
    const r = rows[rows.length - 1];
    if (r && Math.abs(r.cy - s.cy) < s.h * 1.5) { r.slots.push(s); r.cy = r.slots.reduce((m, x) => m + x.cy, 0) / r.slots.length; }
    else rows.push({ cy: s.cy, slots: [s] });
  }
  for (const r of rows) r.slots.sort((a, b) => a.cx - b.cx);
  return rows;
}

// Step 1: where are the 15 player labels? Uses fixture labels ("CHE (H)") and names read
// confidently anywhere on the page. Returns slots with a box for the name and the fixture.
export function proposeSlots(lines, data, imgW = 0) {
  const slots = mergeAnchors(findFixtureAnchors(lines, data.teams)).map(s => ({ ...s, src: 'fixture' }));
  // names read on the page whose label had no fixture found under it
  const index = buildNameIndex(data.players);
  const teamWords = new Set(data.teams.flatMap(t => [norm(t.short), norm(t.name)]));
  // the pitch area, from the fixture labels (names outside it, e.g. a sidebar, are ignored)
  const xs = slots.map(s => s.cx);
  const spanX = xs.length >= 5 ? [Math.min(...xs), Math.max(...xs)] : null;
  const hs = slots.map(s => s.h).sort((a, b) => a - b);
  const medH = hs.length ? hs[hs.length >> 1] : 0;
  // every label is the same size: fix readings with a box that is too tall or short
  for (const s of slots) if (Math.abs(s.h - medH) > medH * 0.2) { s.h = medH; s.y0 = s.cy - medH / 2; }
  for (const line of lines) for (const w of line.words || []) {
    const n = norm(w.text);
    if (n.length < 4 || STOP.has(n) || teamWords.has(n)) continue;
    const exact = index.has(n);
    if (!exact) continue;
    const wh = Math.max(4, w.y1 - w.y0), cx = (w.x0 + w.x1) / 2;
    // a word much bigger or smaller than the labels is not a label
    if (medH && (wh > medH * 1.8 || wh < medH * 0.5)) continue;
    const h = medH || wh * 0.9;
    if (spanX) {
      const padX = (spanX[1] - spanX[0]) * 0.15 + h * 3;
      if (cx < spanX[0] - padX || cx > spanX[1] + padX) continue;
    }
    const near = slots.find(s => Math.abs(s.cx - cx) < Math.max(s.h * 2.5, (w.x1 - w.x0) / 2) && w.y1 <= s.y0 + s.h && w.y1 > s.y0 - s.h * 3.6);
    if (near) continue;
    const dup = slots.find(s => s.src === 'name' && Math.abs(s.cx - cx) < h * 2.5 && Math.abs(s.nameY1 - w.y1) < h);
    if (dup) continue;
    // the fixture label sits just under the name
    slots.push({ src: 'name', cx, h, y0: w.y1 + h * 0.3, cy: w.y1 + h * 0.85, nameY1: w.y1, fixtures: null, votes: [] });
  }
  completeLayout(slots, imgW);
  const rows = rowsOf(slots);
  // labels in one row line up: give slots found by name the row's fixture-based geometry
  for (const r of rows) {
    const fixed = r.slots.filter(s => s.src === 'fixture');
    if (!fixed.length) continue;
    for (const s of r.slots) if (s.src !== 'fixture') {
      const g = copyGeometry({}, { slots: fixed }, 0);
      s.h = g.h; s.y0 = g.y0; s.cy = g.cy; s.layoutOf = null;
      if (s.src === 'name') s.src = 'name-fixed';
    }
  }
  for (const r of rows) r.slots.forEach((s, i) => {
    const gaps = [];
    if (i > 0) gaps.push(s.cx - r.slots[i - 1].cx);
    if (i + 1 < r.slots.length) gaps.push(r.slots[i + 1].cx - s.cx);
    s.halfW = Math.min(gaps.length ? Math.min(...gaps) / 2 : s.h * 5, s.h * 5.5);
    s.nameBox = { x0: s.cx - s.halfW * 0.98, x1: s.cx + s.halfW * 0.98, y0: s.y0 - s.h * 3.3, y1: s.y0 - s.h * 0.05 };
    s.fixBox = (s.src === 'name' || s.layoutOf === 'name')
      ? { x0: s.cx - s.halfW * 0.98, x1: s.cx + s.halfW * 0.98, y0: s.nameY1 + s.h * 0.5, y1: s.nameY1 + s.h * 2.3 }
      : { x0: s.cx - s.halfW * 0.98, x1: s.cx + s.halfW * 0.98, y0: s.y0 - s.h * 0.35, y1: s.y0 + s.h * 1.45 };
  });
  return slots;
}

// The pitch is laid out evenly: the goalkeeper in the middle, each row spread across the
// pitch, 4 players on the bench. If a label wasn't found, work out where it must be:
// try the usual ways of spreading equal-width labels across a row and keep the one that
// fits every label that was found.
// A slot added from the layout takes its height and vertical position from its row
// (shifted by dy), copying the kind of slot most of the row is (fixture- or name-based).
function copyGeometry(slot, row, dy) {
  const avg = (list, k) => list.reduce((m, s) => m + s[k], 0) / list.length;
  const named = row.slots.filter(s => s.src === 'name');
  const fixed = row.slots.filter(s => s.src !== 'name');
  slot.h = avg(row.slots, 'h');
  if (named.length > fixed.length) {
    slot.layoutOf = 'name';
    slot.nameY1 = avg(named, 'nameY1') + dy;
    slot.y0 = avg(named, 'y0') + dy;
    slot.cy = avg(named, 'cy') + dy;
  } else {
    slot.y0 = avg(fixed, 'y0') + dy;
    slot.cy = avg(fixed, 'cy') + dy;
  }
  return slot;
}

function rowPositions(n, W, lw, mode, left) {
  const free = W - n * lw;
  const out = [];
  for (let i = 0; i < n; i++) {
    let x;
    if (mode === 0) x = free / (n + 1) * (i + 1) + lw * (i + 0.5);      // space-evenly
    else if (mode === 1) x = free / n * (i + 0.5) + lw * (i + 0.5);     // space-around
    else x = n > 1 ? free / (n - 1) * i + lw * (i + 0.5) : W / 2;      // space-between
    out.push(left + x);
  }
  return out;
}

function fitRow(row, pos) {
  const d = pos.length > 1 ? pos[1] - pos[0] : Infinity;
  const tol = Math.min(d * 0.25, row.slots[0].h * 2.5);
  const taken = new Set(), at = new Map();
  let err = 0;
  for (const s of row.slots) {
    let bi = -1, be = Infinity;
    pos.forEach((p, i) => { const e = Math.abs(p - s.cx); if (e < be && !taken.has(i)) { be = e; bi = i; } });
    if (bi < 0 || be > tol) return null;
    taken.add(bi); err += be / s.h; at.set(s, bi);
  }
  return { pos, taken, err, at };
}

function completeLayout(slots, imgW) {
  let rows = rowsOf(slots);
  // goalkeeper label not found: it sits in the middle, one row-gap above the defenders
  if (rows.length === 4 && rows[0].slots.length > 1 && imgW) {
    const gap = rows[1].cy - rows[0].cy;
    slots.push(copyGeometry({ src: 'layout', cx: imgW / 2, fixtures: null, votes: [] }, rows[0], -gap));
    rows = rowsOf(slots);
  }
  if (rows.length !== 5 || rows[0].slots.length !== 1) return;
  const C = rows[0].slots[0].cx;
  const W = imgW && Math.abs(imgW / 2 - C) < imgW * 0.06 ? imgW : 2 * Math.min(C, imgW ? imgW - C : C);
  const left = C - W / 2;
  const pitch = rows.slice(1, 4), bench = rows[4];
  const lim = [[3, 5], [2, 5], [1, 3]];
  let best = null;
  for (let mode = 0; mode < 3; mode++) for (let lw = 0; lw <= W * 0.3; lw += W * 0.004) {
    const bf = bench.slots.length <= 4 ? fitRow(bench, rowPositions(4, W, lw, mode, left)) : null;
    if (!bf) continue;
    for (let a = lim[0][0]; a <= lim[0][1]; a++) for (let b = lim[1][0]; b <= lim[1][1]; b++) {
      const c = 10 - a - b;
      if (c < lim[2][0] || c > lim[2][1]) continue;
      const ns = [a, b, c];
      if (ns.some((n, i) => n < pitch[i].slots.length)) continue;
      const fits = ns.map((n, i) => fitRow(pitch[i], rowPositions(n, W, lw, mode, left)));
      if (fits.some(f => !f)) continue;
      const err = fits.reduce((m, f) => m + f.err, bf.err);
      if (!best || err < best.err) best = { fits, bf, err };
    }
  }
  if (!best) return;
  const add = (row, f) => {
    // found labels: use the fitted centre (a partly read word can be off-centre)
    for (const [sl, i] of f.at) sl.cx = f.pos[i];
    f.pos.forEach((x, i) => {
      if (!f.taken.has(i)) slots.push(copyGeometry({ src: 'layout', cx: x, fixtures: null, votes: [] }, row, 0));
    });
  };
  best.fits.forEach((f, i) => add(pitch[i], f));
  add(bench, best.bf);
}

// Reads "CHE (H)" (one or two fixtures) from a cropped fixture label.
export function parseFixtures(text, teams) {
  const shorts = new Set(teams.map(t => t.short.toUpperCase()));
  const out = [];
  const re = /([A-Za-z]{3})\s*[\(\[{]?\s*([HAha])\s*[\)\]}]/g;
  let m;
  while ((m = re.exec(text))) {
    const code = teamCode(m[1], shorts);
    if (code) out.push({ code, home: m[2].toUpperCase() === 'H' });
  }
  return out.length ? out : null;
}

// Step 2: pick the player for every slot.
// slot.strings = name readings, slot.fixtures = fixture reading (or null).
export function resolveSlots(slots, data, startGw, lines = []) {
  const rows = rowsOf(slots);
  const sizes = rows.map(r => r.slots.length);
  const posOf = new Map();
  if (rows.length === 5 && sizes[0] === 1 && sizes[4] === 4 && sizes[1] + sizes[2] + sizes[3] === 10) {
    [[1], [2], [3], [4]].forEach((p, i) => rows[i].slots.forEach(s => posOf.set(s, p)));
    rows[4].slots.forEach((s, i) => posOf.set(s, i === 0 ? [1] : [2, 3, 4]));
  } else if (rows.length === 4 && sizes[0] === 1 && sizes.reduce((a, b) => a + b, 0) === 11) {
    rows.forEach((r, i) => r.slots.forEach(s => posOf.set(s, [i + 1])));
  }
  const gw = screenshotGw(slots, data, startGw, lines);
  const pairs = [];
  for (const s of slots) {
    s.teams = s.fixtures && gw != null ? teamsForFixtures(s.fixtures, data, gw) : null;
    const pos = posOf.get(s);
    for (const p of data.players) {
      if (pos && !pos.includes(p.pos)) continue;
      const ns = nameScore(s.strings || [], p);
      const teamOk = s.teams && s.teams.has(p.team);
      if (ns < 0.45 && !teamOk) continue;
      // the name counts most; the club and ownership settle close calls
      pairs.push({ s, p, ns, score: ns + (teamOk ? 0.15 : 0) + p.own / 2000 });
    }
  }
  pairs.sort((a, b) => b.score - a.score);
  const count = { 1: 0, 2: 0, 3: 0, 4: 0 };
  const used = new Set(), done = new Set(), picks = [];
  for (const pr of pairs) {
    if (done.has(pr.s) || used.has(pr.p.id) || count[pr.p.pos] >= QUOTA[pr.p.pos]) continue;
    done.add(pr.s); used.add(pr.p.id); count[pr.p.pos]++;
    picks.push({ id: pr.p.id, slot: pr.s, text: (pr.s.strings || [])[0] || '', conf: pr.ns });
    if (picks.length === 15) break;
  }
  let method = 'slots';
  if (picks.length < 15) {
    // e.g. the Points screen (points instead of fixtures): fall back to any names in the text
    method = picks.length ? 'slots+text' : 'text';
    // only text inside the pitch area (not a sidebar)
    let use = lines;
    if (slots.length >= 5) {
      const xs = slots.map(s => s.cx), h = slots[0].h;
      const lo = Math.min(...xs) - h * 4, hi = Math.max(...xs) + h * 4;
      use = lines.map(l => ({ ...l, text: (l.words || []).filter(w => (w.x0 + w.x1) / 2 > lo && (w.x0 + w.x1) / 2 < hi).map(w => w.text).join(' ') }));
    }
    for (const m of matchPlayers(use, data.players, undefined, data.teams)) {
      if (picks.length === 15) break;
      if (used.has(m.p.id) || count[m.p.pos] >= QUOTA[m.p.pos]) continue;
      used.add(m.p.id); count[m.p.pos]++;
      picks.push({ id: m.p.id, text: m.text, conf: m.score });
    }
  }
  return { picks, ids: picks.map(p => p.id), rows: sizes, method, gw };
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
