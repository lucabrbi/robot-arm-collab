import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeGif } from '../../scripts/gif.mjs';

/** Minimal GIF reader, written from the format description: returns the composited RGB frames. */
function decode(b) {
  const w = b.readUInt16LE(6), h = b.readUInt16LE(8), palette = b.subarray(13, 13 + 768);
  const screen = new Uint8Array(w * h * 3), frames = [];
  let p = 13 + 768, clear = -1, delay = 0;
  const blocks = () => { const out = []; while (b[p]) { out.push(b.subarray(p + 1, p + 1 + b[p])); p += b[p] + 1; } p++; return Buffer.concat(out); };
  while (b[p] !== 0x3b) {
    if (b[p] === 0x21) {
      const label = b[p + 1];
      p += 2;
      const d = blocks();
      if (label === 0xf9) { delay = d.readUInt16LE(1); clear = d[0] & 1 ? d[3] : -1; }
      continue;
    }
    assert.equal(b[p], 0x2c);
    p += 10;
    assert.equal(b[p++], 8);
    const data = blocks(), out = [];
    let bit = 0, size = 9, dict = [], prev = null;
    const reset = () => { dict = Array.from({ length: 258 }, (_, i) => [i]); size = 9; prev = null; };
    for (;;) {
      let code = 0;
      for (let i = 0; i < size; i++, bit++) code |= (data[bit >> 3] >> (bit & 7) & 1) << i;
      if (code === 256) { reset(); continue; }
      if (code === 257) break;
      const entry = dict[code] || [...prev, prev[0]];
      for (const v of entry) out.push(v);
      if (prev && dict.length < 4096) dict.push([...prev, entry[0]]);
      if (dict.length === 1 << size && size < 12) size++;
      prev = entry;
    }
    assert.equal(out.length, w * h);
    out.forEach((v, i) => { if (v !== clear) screen.set(palette.subarray(v * 3, v * 3 + 3), i * 3); });
    frames.push(screen.slice());
  }
  return { w, h, delay, frames };
}

test('an encoded GIF decodes to the pictures that went in', () => {
  const w = 160, h = 120;
  // noise fills the code table several times over; a moving square changes between frames
  let s = 7;
  const noise = Array.from({ length: w * h }, () => (s = (s * 16807) % 2147483647) % 64);
  const frames = [0, 1, 2].map((f) => {
    const px = new Uint8Array(w * h * 4).fill(255);
    for (let i = 0; i < w * h; i++) {
      const x = i % w, y = i / w | 0, inside = x >= f * 40 && x < f * 40 + 30 && y > 40 && y < 80;
      px.set(inside ? [240, 110, 30] : [noise[i], noise[i] + 10, noise[i] + 20], i * 4);
    }
    return px;
  });
  const gif = decode(encodeGif(frames, w, h, 5));
  assert.deepEqual([gif.w, gif.h, gif.delay, gif.frames.length], [w, h, 5, 3]);
  gif.frames.forEach((got, f) => {
    let worst = 0;
    for (let i = 0; i < w * h; i++) for (let c = 0; c < 3; c++) worst = Math.max(worst, Math.abs(got[i * 3 + c] - frames[f][i * 4 + c]));
    assert.ok(worst <= 16, `frame ${f} is off by ${worst}`);
  });
});
