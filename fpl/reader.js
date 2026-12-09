import { proposeSlots, parseFixtures, resolveSlots, norm, nameScore, rowsOf } from './engine.js';

// Reads text (with positions) from a screenshot using Tesseract.js, in several passes.
// Each pass cleans the image a different way so text on any colour of label gets read.

// Whole-page passes, used to find where the player labels are.
export const PASSES = [
  { mode: 'grey', native: true },
  { mode: 'dark', width: 1600 },  // only dark pixels kept (dark names on white plates)
  { mode: 'white', width: 1600 }, // only white pixels kept (white names on dark plates)
  { mode: 'inv', native: true },  // inverted grey (dark labels on a light background)
];

let worker = null;
export async function getWorker(base, logger = () => {}) {
  if (worker) return worker;
  worker = await Tesseract.createWorker('eng', 1, {
    workerPath: base + 'worker.min.js',
    corePath: base,
    langPath: base.replace(/\/$/, ''),
    logger,
  });
  await worker.setParameters({ tessedit_pageseg_mode: '11' });
  return worker;
}

export function loadImage(src) {
  return new Promise((res, rej) => {
    const img = new Image();
    img.onload = () => res(img);
    img.onerror = () => rej(new Error('not an image'));
    img.src = typeof src === 'string' ? src : URL.createObjectURL(src);
  });
}

// Returns { canvas, scale } for one pass.
export function prepCanvas(img, pass, boost = 1, region = null) {
  const rg = region || { x0: 0, y0: 0, x1: img.naturalWidth, y1: img.naturalHeight };
  const nw = Math.round(rg.x1 - rg.x0), nh = Math.round(rg.y1 - rg.y0);
  // phone screenshots: aim for about 1600px wide so small labels are big enough
  let target = pass.native ? Math.min(2000, Math.max(800, nw)) : Math.min(2400, Math.max(1600, nw));
  if (boost > 1) target = Math.min(4200, nw * boost * (pass.native ? 1 : 1.1));
  const scale = target / nw;
  const W = Math.round(nw * scale), H = Math.round(nh * scale);
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const g = c.getContext('2d', { willReadFrequently: true });
  g.imageSmoothingQuality = 'high';
  g.drawImage(img, rg.x0, rg.y0, nw, nh, 0, 0, W, H);
  const id = g.getImageData(0, 0, W, H);
  const px = id.data;
  const lum = new Float32Array(W * H);
  for (let i = 0, j = 0; j < lum.length; i += 4, j++) lum[j] = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
  let out;
  if (pass.mode === 'grey') out = lum;
  else if (pass.mode === 'inv') out = lum.map(v => 255 - v);
  else if (pass.mode === 'dark' || pass.mode === 'white') {
    out = new Float32Array(W * H);
    for (let i = 0, j = 0; j < out.length; i += 4, j++) {
      const r = px[i], gg = px[i + 1], b = px[i + 2];
      out[j] = pass.mode === 'dark' ? (Math.max(r, gg, b) < 100 ? 0 : 255) : (Math.min(r, gg, b) > 170 ? 0 : 255);
    }
  }
  else {
    // compare each pixel with the average around it (integral image)
    const I = new Float64Array((W + 1) * (H + 1));
    for (let y = 0; y < H; y++) {
      let row = 0;
      for (let x = 0; x < W; x++) {
        row += lum[y * W + x];
        I[(y + 1) * (W + 1) + x + 1] = I[y * (W + 1) + x + 1] + row;
      }
    }
    const r = Math.max(8, Math.round(W / 70));
    const C = 18;
    out = new Float32Array(W * H);
    const dark = pass.mode === 'adaptDark';
    for (let y = 0; y < H; y++) {
      const y0 = Math.max(0, y - r), y1 = Math.min(H, y + r + 1);
      for (let x = 0; x < W; x++) {
        const x0 = Math.max(0, x - r), x1 = Math.min(W, x + r + 1);
        const sum = I[y1 * (W + 1) + x1] - I[y0 * (W + 1) + x1] - I[y1 * (W + 1) + x0] + I[y0 * (W + 1) + x0];
        const mean = sum / ((x1 - x0) * (y1 - y0));
        const v = lum[y * W + x];
        out[y * W + x] = (dark ? v < mean - C : v > mean + C) ? 0 : 255;
      }
    }
  }
  for (let i = 0, j = 0; j < out.length; i += 4, j++) px[i] = px[i + 1] = px[i + 2] = out[j];
  g.putImageData(id, 0, 0);
  return { canvas: c, scale };
}

// OCR all passes. Lines and words come back in the original image's pixels.
export async function readText(w, img, passes = PASSES, onPass, region = null, startBoost = 1) {
  let lines = [];
  let boost = startBoost;
  const ox = region ? region.x0 : 0, oy = region ? region.y0 : 0;
  for (let i = 0; i < passes.length; i++) {
    onPass?.(i, passes.length);
    const { canvas, scale } = prepCanvas(img, passes[i], boost, region);
    const r = await w.recognize(canvas, {}, { text: true, blocks: true });
    const k = 1 / scale;
    for (const b of r.data.blocks || []) for (const p of b.paragraphs || []) for (const l of p.lines || []) {
      const words = (l.words || []).map(wd => ({
        text: wd.text, x0: ox + wd.bbox.x0 * k, y0: oy + wd.bbox.y0 * k, x1: ox + wd.bbox.x1 * k, y1: oy + wd.bbox.y1 * k,
      })).filter(wd => wd.text.trim());
      lines.push({
        text: l.text.trim(), words, pass: i,
        x: ox + (l.bbox.x0 + l.bbox.x1) / 2 * k, y: oy + l.bbox.y0 * k, h: (l.bbox.y1 - l.bbox.y0) * k,
      });
    }
    // small text (e.g. a computer screenshot): read everything again, enlarged
    if (i === 0 && boost === 1 && !region) {
      const hs = lines.flatMap(l => l.words.map(wd => (wd.y1 - wd.y0) * scale)).sort((a, b) => a - b);
      const med = hs.length ? hs[hs.length >> 1] : 30;
      if (med < 22) { boost = Math.min(3, 30 / Math.max(6, med)); lines = []; i = -1; }
    }
  }
  return lines;
}

// One small box of the screenshot (a name or fixture label), enlarged and turned into
// clean black text on white: find the label's colour, keep only the label rectangle,
// and mark as text every pixel that clearly differs from the label colour.
function cropCanvas(img, box, textH, anchor, soft = false) {
  const x0 = Math.max(0, Math.floor(box.x0)), y0 = Math.max(0, Math.floor(box.y0));
  const x1 = Math.min(img.naturalWidth, Math.ceil(box.x1)), y1 = Math.min(img.naturalHeight, Math.ceil(box.y1));
  const w = x1 - x0, h = y1 - y0;
  if (w < 4 || h < 4) return null;
  const scale = Math.max(1, Math.min(6, 40 / Math.max(4, textH)));
  const pad = 20;
  const iw = Math.round(w * scale), ih = Math.round(h * scale);
  const W = iw + pad * 2, H = ih + pad * 2;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const g = c.getContext('2d', { willReadFrequently: true });
  g.imageSmoothingQuality = 'high';
  g.drawImage(img, x0, y0, w, h, pad, pad, iw, ih);
  const id = g.getImageData(0, 0, W, H), px = id.data;
  const L = (x, y) => { const i = (y * W + x) * 4; return 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2]; };
  // label colour: most common brightness in the middle of the box
  const hist = new Uint32Array(52);
  for (let y = pad + Math.floor(ih * 0.25); y < pad + Math.floor(ih * 0.95); y++)
    for (let x = pad + Math.floor(iw * 0.3); x < pad + Math.floor(iw * 0.7); x++) hist[Math.floor(L(x, y) / 5)]++;
  let mode = 0;
  for (let i = 1; i < hist.length; i++) if (hist[i] > hist[mode]) mode = i;
  const plate = mode * 5 + 2.5;
  const tol = 28;
  const near = (x, y) => Math.abs(L(x, y) - plate) <= tol;
  // rows and columns that are mostly label colour = the label rectangle
  const rowIn = new Uint8Array(H), colIn = new Uint8Array(W);
  for (let y = pad; y < pad + ih; y++) {
    let n = 0;
    for (let x = pad + Math.floor(iw * 0.15); x < pad + Math.floor(iw * 0.85); x++) if (near(x, y)) n++;
    rowIn[y] = n > iw * 0.7 * 0.15 ? 1 : 0;
  }
  // the label is one band of label-coloured rows (text rows inside it may have few label
  // pixels, so short gaps are allowed). Names: the band at the bottom of the box (the shirt
  // is above it). Fixtures: the band nearest the middle.
  const th = Math.max(8, textH * scale);
  const bands = [];
  for (let y = pad, cur = null, gap = 0; y < pad + ih; y++) {
    if (rowIn[y]) { if (!cur) { cur = { a: y, b: y }; bands.push(cur); } cur.b = y; gap = 0; }
    else if (cur && ++gap > th * 1.1) cur = null;
  }
  let band = null;
  if (bands.length) {
    const big = bands.filter(b => b.b - b.a >= th * 0.5);
    const list = big.length ? big : bands;
    band = anchor === 'bottom'
      ? list[list.length - 1]
      : list.reduce((m, b) => Math.abs((b.a + b.b) / 2 - (pad + ih / 2)) < Math.abs((m.a + m.b) / 2 - (pad + ih / 2)) ? b : m);
  }
  let first = band ? band.a : -1, last = band ? band.b : -1;
  if (anchor === 'all') { first = pad; last = pad + ih - 1; }
  // keep the band of rows that contains the label's middle
  for (let x = pad; x < pad + iw; x++) {
    let n = 0, m = 0;
    for (let y = Math.max(first, 0); y <= last; y++) { if (rowIn[y]) { m++; if (near(x, y)) n++; } }
    colIn[x] = m && n > m * 0.35 ? 1 : 0;
  }
  // grow column range from the centre so side clutter is dropped
  const reach = Math.max(4, Math.round(th * 0.5));
  const anyIn = (x, dir) => { for (let k = 1; k <= reach; k++) { const xx = x + dir * k; if (xx >= pad && xx < pad + iw && colIn[xx]) return true; } return false; };
  let cl = pad + (iw >> 1), cr = cl;
  while (cl > pad && anyIn(cl, -1)) cl--;
  while (cr < pad + iw - 1 && anyIn(cr, 1)) cr++;
  if (anchor === 'all') { cl = pad; cr = pad + iw - 1; }
  const out = new Uint8ClampedArray(W * H).fill(255);
  if (first >= 0) for (let y = first; y <= last; y++) for (let x = cl; x <= cr; x++) {
    if (Math.abs(L(x, y) - plate) > (soft ? 40 : 70)) out[y * W + x] = 0;
  }
  // drop black shapes that are not letters: touching the top of the label (shirt stripes,
  // badges) or far taller than a letter
  if (first >= 0) {
    const seen = new Uint8Array(W * H), stack = [];
    for (let y = first; y <= last; y++) for (let x = cl; x <= cr; x++) {
      const j0 = y * W + x;
      if (out[j0] || seen[j0]) continue;
      const comp = [];
      let y0 = y, y1 = y;
      stack.push(j0); seen[j0] = 1;
      while (stack.length) {
        const j = stack.pop(); comp.push(j);
        const yy = (j / W) | 0, xx = j - yy * W;
        if (yy < y0) y0 = yy; if (yy > y1) y1 = yy;
        for (const n of [j - 1, j + 1, j - W, j + W]) {
          const ny = (n / W) | 0, nx = n - ny * W;
          if (ny < first || ny > last || nx < cl || nx > cr || seen[n] || out[n]) continue;
          seen[n] = 1; stack.push(n);
        }
      }
      if ((y0 <= first + 1 && y1 - y0 > th * 0.3) || y1 - y0 > th * 1.8) for (const j of comp) out[j] = 255;
    }
  }
  for (let j = 0; j < out.length; j++) { const i = j * 4; px[i] = px[i + 1] = px[i + 2] = out[j]; px[i + 3] = 255; }
  g.putImageData(id, 0, 0);
  return c;
}

async function readCrop(w, img, box, textH, psm, anchor, ok) {
  const texts = [];
  await w.setParameters({ tessedit_pageseg_mode: psm });
  // first the expected spot; if that reads nothing useful, nearby variants
  const other = anchor === 'bottom' ? 'middle' : 'bottom';
  const shift = (b, dy) => ({ ...b, y0: b.y0 + dy, y1: b.y1 + dy });
  const tries = [[box, anchor], [box, other], [shift(box, -textH * 0.5), anchor], [shift(box, textH * 0.5), anchor], [box, anchor, true], [box, 'all'], [box, 'all', true]];
  for (const [bx, an, soft] of tries) {
    const c = cropCanvas(img, bx, textH, an, soft);
    if (!c) continue;
    const r = await w.recognize(c);
    texts.push(r.data.text || '');
    if (ok(r.data.text || '')) break;
  }
  return texts;
}

function nameStrings(texts) {
  const out = new Set();
  for (const t of texts) {
    const lines = t.split('\n').map(l => l.trim()).filter(Boolean);
    const toks = lines.flatMap(l => l.split(/\s+/)).map(x => x.replace(/[^A-Za-zÀ-ž.'-]/g, '')).filter(x => x.replace(/[^A-Za-zÀ-ž]/g, '').length >= 2);
    // a name cut short with "…" only gives the start of the name
    const cut = /(\.\.|…|\.,|,\.)\s*$/.test(t.trim()) && toks.length === 1;
    if (cut) { out.add(norm(toks[0]) + '*'); continue; }
    for (const x of toks) {
      out.add(norm(x));
      // "ß" is often read as "B" (Groß -> GroB)
      if (/[a-z]B/.test(x)) out.add(norm(x.replace(/([a-z])B/g, '$1ss')));
    }
    // ...or as "f3", "fi", "13", "8", "}" or "l}": try "ss" in its place
    for (const raw of lines.flatMap(l => l.split(/\s+/))) {
      const m = /^([A-Za-zÀ-ž]{2,}?)(f3|fs|fi|f|13|8|l\}|\}|\$|3)$/.exec(raw.replace(/[|'".,;:!]+$/, ''));
      if (m) out.add(norm(m[1] + 'ss'));
    }
    for (let i = 0; i + 1 < toks.length; i++) out.add(norm(toks[i] + toks[i + 1]));
    out.add(norm(toks.join('')));
  }
  return [...out].filter(s => s.length >= 2);
}

// Whole thing: screenshot -> { ids, picks, lines, ... }
export async function readSquadImage(w, img, data, startGw, onStep = () => {}) {
  const lines = await readText(w, img, PASSES, (i, n) => onStep('page', i, n));
  let slots = proposeSlots(lines, data, img.naturalWidth);
  // pitch found but no bench row: read the area under the pitch again, enlarged
  const rows = rowsOf(slots);
  const count = rows.reduce((m, r) => m + r.slots.length, 0);
  if (rows.length === 4 && rows[0].slots.length === 1 && count <= 11) {
    const last = rows[3], gap = rows[3].cy - rows[2].cy;
    const region = { x0: 0, y0: Math.max(0, last.cy + gap * 0.45), x1: img.naturalWidth, y1: Math.min(img.naturalHeight, last.cy + gap * 3) };
    if (region.y1 - region.y0 > 10) {
      const more = await readText(w, img, [{ mode: 'grey', native: true }, { mode: 'inv', native: true }, { mode: 'dark' }, { mode: 'white' }], null, region, 2);
      lines.push(...more);
      slots = proposeSlots(lines, data, img.naturalWidth);
    }
  }
  for (let i = 0; i < slots.length; i++) {
    onStep('slot', i, slots.length);
    const s = slots[i];
    const nameTexts = await readCrop(w, img, s.nameBox, s.h, '7', 'bottom', t => {
      // good enough when it is close to a real player's name
      const strs = nameStrings([t]);
      return strs.length > 0 && data.players.some(p => nameScore(strs, p) >= 0.8);
    });
    // also any words the page passes read inside the name box
    const b = s.nameBox, pageWords = [];
    for (const l of lines) for (const wd of l.words || []) {
      const cx = (wd.x0 + wd.x1) / 2, cy = (wd.y0 + wd.y1) / 2;
      if (cx > b.x0 && cx < b.x1 && cy > b.y0 && cy < b.y1) pageWords.push(wd.text);
    }
    s.strings = [...new Set([...nameStrings(nameTexts), ...nameStrings(pageWords)])];
    const fixTexts = await readCrop(w, img, s.fixBox, s.h, '7', 'middle', t => !!parseFixtures(t, data.teams));
    s.fixtures = fixTexts.map(t => parseFixtures(t, data.teams)).find(Boolean) || s.fixtures || null;
    s.raw = { name: nameTexts, fix: fixTexts };
  }
  await w.setParameters({ tessedit_pageseg_mode: '11' });
  const res = resolveSlots(slots, data, startGw, lines);
  return { ...res, slots, lines };
}
