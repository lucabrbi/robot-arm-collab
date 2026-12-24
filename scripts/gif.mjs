// A small animated GIF encoder: one shared palette, ordered dithering, and unchanged pixels left
// transparent so that still parts of the picture cost almost nothing.

/** Median cut over a histogram. Counts are damped so a mostly black picture keeps its colours. */
function makePalette(frames, size) {
  const bins = new Map();
  for (const f of frames) {
    for (let i = 0; i < f.length; i += 4) {
      const k = (f[i] >> 2) << 12 | (f[i + 1] >> 2) << 6 | f[i + 2] >> 2;
      bins.set(k, (bins.get(k) || 0) + 1);
    }
  }
  const all = [...bins].map(([k, n]) => ({ c: [(k >> 12 & 63) * 4 + 2, (k >> 6 & 63) * 4 + 2, (k & 63) * 4 + 2], n: n ** 0.4 }));
  const measure = (items) => {
    let axis = 0, span = -1, weight = 0;
    for (let a = 0; a < 3; a++) {
      let lo = 255, hi = 0;
      for (const p of items) { lo = Math.min(lo, p.c[a]); hi = Math.max(hi, p.c[a]); }
      if (hi - lo > span) { span = hi - lo; axis = a; }
    }
    for (const p of items) weight += p.n;
    return { items, axis, score: items.length > 1 ? span * Math.sqrt(weight) : -1 };
  };
  const boxes = [measure(all)];
  while (boxes.length < size) {
    boxes.sort((a, b) => b.score - a.score);
    const { items, axis, score } = boxes[0];
    if (score <= 0) break;
    items.sort((a, b) => a.c[axis] - b.c[axis]);
    const half = items.reduce((s, p) => s + p.n, 0) / 2;
    let i = 0, s = 0;
    while (i < items.length - 1 && s < half) s += items[i++].n;
    i = Math.max(1, i);
    boxes.splice(0, 1, measure(items.slice(0, i)), measure(items.slice(i)));
  }
  const colours = boxes.map(({ items }) => {
    const w = items.reduce((s, p) => s + p.n, 0);
    return [0, 1, 2].map((a) => Math.round(items.reduce((s, p) => s + p.c[a] * p.n, 0) / w));
  });
  colours[0] = [0, 0, 0];
  return colours;
}

function lzw(pixels) {
  const out = [];
  const CLEAR = 256, END = 257;
  let bits = 0, held = 0, width = 9, next = 258, table = new Map();
  const put = (code) => {
    held |= code << bits; bits += width;
    while (bits >= 8) { out.push(held & 255); held >>>= 8; bits -= 8; }
  };
  put(CLEAR);
  let run = pixels[0];
  for (let i = 1; i < pixels.length; i++) {
    const key = run << 8 | pixels[i], found = table.get(key);
    if (found !== undefined) { run = found; continue; }
    put(run);
    if (next === 4096) { put(CLEAR); table = new Map(); next = 258; width = 9; }
    else { table.set(key, next); if (next === 1 << width) width++; next++; }
    run = pixels[i];
  }
  put(run); put(END);
  if (bits) out.push(held & 255);
  return out;
}

const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map((v) => (v + 0.5) / 16 - 0.5);

/**
 * @param {Uint8Array[]} frames RGBA pixels
 * @param {number} w
 * @param {number} h
 * @param {number} delay hundredths of a second per frame
 */
export function encodeGif(frames, w, h, delay) {
  const palette = makePalette(frames, 255);          // index 255 means "same as before"
  const lookup = new Int16Array(1 << 18).fill(-1);
  const nearest = (r, g, b) => {
    const k = (r >> 2) << 12 | (g >> 2) << 6 | b >> 2;
    if (lookup[k] < 0) {
      let best = 0, d = Infinity;
      palette.forEach(([x, y, z], i) => { const e = (r - x) ** 2 * 2 + (g - y) ** 2 * 4 + (b - z) ** 2 * 3; if (e < d) { d = e; best = i; } });
      lookup[k] = best;
    }
    return lookup[k];
  };
  const parts = [];
  const u16 = (v) => [v & 255, v >> 8];
  const table = new Uint8Array(768);
  palette.forEach((c, i) => table.set(c, i * 3));
  parts.push(Buffer.from('GIF89a'), Buffer.from([...u16(w), ...u16(h), 0xf7, 0, 0]), table);
  parts.push(Buffer.from([0x21, 0xff, 11]), Buffer.from('NETSCAPE2.0'), Buffer.from([3, 1, 0, 0, 0]));
  const clamp = (v) => (v < 0 ? 0 : v > 255 ? 255 : v | 0);
  const shown = new Int16Array(w * h).fill(-1);
  for (const f of frames) {
    const px = new Uint8Array(w * h);
    for (let p = 0, i = 0; p < px.length; p++, i += 4) {
      const n = BAYER[(p / w & 3) * 4 + (p % w & 3)] * 7;
      const c = nearest(clamp(f[i] + n), clamp(f[i + 1] + n), clamp(f[i + 2] + n));
      px[p] = c === shown[p] ? 255 : c;
      shown[p] = c;
    }
    parts.push(Buffer.from([0x21, 0xf9, 4, 0x05, ...u16(delay), 255, 0, 0x2c, 0, 0, 0, 0, ...u16(w), ...u16(h), 0, 8]));
    const data = lzw(px);
    for (let i = 0; i < data.length; i += 255) {
      const block = data.slice(i, i + 255);
      parts.push(Buffer.from([block.length, ...block]));
    }
    parts.push(Buffer.from([0]));
  }
  parts.push(Buffer.from([0x3b]));
  return Buffer.concat(parts);
}
