// png-squeeze entry: lossless PNG re-encoder for 1280x720 RGBA screenshots.
// Strategy: decode to RGBA, screen colour-type reductions (palette by count and
// by luminance, grey, grey+alpha, RGB, RGBA, tRNS key) and per-row filter
// choices (fixed 0-4, minimum-sum, fewest-pairs, per-row brute force weighed by
// zlib), then write the winner with a zopfli-style optimal-parsing deflate
// (falling back to zlib level 9 when that is smaller). Deterministic: no clock,
// no randomness, no environment input beyond MAKEFUN_INPUT_DIR /
// MAKEFUN_OUTPUT_DIR (which default to /input and /output).
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants } from 'node:zlib';

const W = 1280;
const H = 720;

// ---------- PNG writing ----------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));
function pngOf(chunks) {
  let size = 8;
  for (const [, d] of chunks) size += 12 + d.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}
function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  new DataView(d.buffer).setUint32(0, width);
  new DataView(d.buffer).setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------- PNG decoding (to RGBA) ----------
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error(type + ' CRC');
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), colourType: data[9] };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') ended = true;
  }
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i] * 3;
      rgba[d] = palette[e]; rgba[d + 1] = palette[e + 1]; rgba[d + 2] = palette[e + 2];
      rgba[d + 3] = trns !== null && samples[i] < trns.length ? trns[samples[i]] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------- Image analysis ----------
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [['count', [0]], ['luminance', [0, 'minsum', 'brute']]]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'] });
  return forms;
}

// ---------- Filtering ----------
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;
function filtered(samples, width, height, bpp, choice, raw) {
  const stride = width * bpp;
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t]);
      else if (choice === 'pairs') {
        cost = 0;
        stamp++;
        const row = trial[t];
        for (let i = 1; i < row.length; i++) {
          const pair = (row[i - 1] << 8) | row[i];
          if (seen[pair] !== stamp) { seen[pair] = stamp; cost++; }
        }
      } else {
        cost = deflateSync(trial[t], before.length === 0
          ? { level: BRUTE_LEVEL, memLevel: 9 }
          : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) { best = cost; type = t; }
    }
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}

// ---------- Screen forms, keep the smallest by zlib level 6 ----------
const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };
function screen(rgba, width, height) {
  let best = null;
  let spare = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice,
        spare !== null && spare.length === size ? spare : new Uint8Array(size));
      spare = null;
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        if (best !== null) spare = best.data;
        best = { form, data, bytes };
      } else spare = data;
    }
  }
  return best;
}

// ---------- Optimal-parsing deflate (zopfli-style) ----------
// Scratch: zopfli-style optimal-parsing deflate (raw deflate stream, no wrapper).
// Hash-chain longest-match search with inherited matches, one greedy pass for
// initial Huffman costs, optimal-parsing DP per block, length-limited Huffman.

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
// length code index for a match length 3..258
const LEN_CODE = new Uint8Array(259);
for (let k = 0; k < 29; k++) {
  const lo = LEN_BASE[k];
  const hi = k === 28 ? 258 : LEN_BASE[k + 1] - 1;
  for (let l = lo; l <= hi; l++) LEN_CODE[l] = k;
}
// distance code index for a distance 1..32768
const DIST_CODE = new Uint8Array(32769);
for (let k = 0; k < 30; k++) {
  const lo = DIST_BASE[k];
  const hi = k === 29 ? 32768 : DIST_BASE[k + 1] - 1;
  for (let d = lo; d <= hi; d++) DIST_CODE[d] = k;
}
// boundary lengths: lengths where the length code changes, plus 258
const BOUNDS = LEN_BASE.slice();

// ---------- length-limited Huffman code lengths ----------
// Heap Huffman tree for code lengths, capped at maxBits, repaired with zlib's
// gen_bitlen overflow fix (which keeps the code complete, Kraft exactly 1, so
// a decoder that requires a complete code accepts it), then lengths reassigned
// shortest-first to the most frequent symbols. Falls back to a trivial
// complete code if the exact Kraft check ever fails.
function buildLengths(freq, maxBits) {
  const n = freq.length;
  const len = new Uint8Array(n);
  const syms = [];
  for (let s = 0; s < n; s++) if (freq[s] > 0) syms.push(s);
  if (syms.length === 0) return len;
  if (syms.length === 1) { len[syms[0]] = 1; return len; }
  // Huffman tree via a small binary heap of nodes {f, items[]}; n <= 288.
  const heap = syms.map((s) => ({ f: freq[s], items: [s] }));
  heap.sort((a, b) => a.f - b.f);
  const depths = new Uint8Array(n);
  while (heap.length > 1) {
    const a = heap.shift();
    const b = heap.shift();
    const m = { f: a.f + b.f, items: a.items.concat(b.items) };
    for (const s of m.items) depths[s]++;
    let i = 0;
    while (i < heap.length && heap[i].f < m.f) i++;
    heap.splice(i, 0, m);
  }
  const blCount = new Uint16Array(maxBits + 1);
  let overflow = 0;
  for (const s of syms) {
    const d = depths[s];
    if (d > maxBits) { overflow++; len[s] = maxBits; }
    else len[s] = d;
    blCount[len[s]]++;
  }
  // zlib's overflow fix: each step moves one leaf from the deepest level
  // below maxBits down one (as two codes) and drops one capped code.
  while (overflow > 0) {
    let bits = maxBits - 1;
    while (bits > 0 && blCount[bits] === 0) bits--;
    if (bits === 0) break;
    blCount[bits]--;
    blCount[bits + 1] += 2;
    blCount[maxBits]--;
    overflow -= 2;
  }
  // Exact completeness check in integer units of 2^-maxBits.
  let kraft = 0;
  for (let b = 1; b <= maxBits; b++) kraft += blCount[b] * (1 << (maxBits - b));
  if (kraft !== 1 << maxBits) {
    // Fallback: a complete code whose lengths differ by at most one.
    const L = Math.ceil(Math.log2(syms.length));
    const a = (1 << L) - syms.length;
    const order = [...syms].sort((x, y) => freq[y] - freq[x] || x - y);
    for (let i = 0; i < order.length; i++) len[order[i]] = i < a ? L - 1 : L;
    return len;
  }
  // Reassign: shortest lengths to the most frequent symbols.
  const order = [...syms].sort((x, y) => freq[y] - freq[x] || x - y);
  const lens = [];
  for (let b = 1; b <= maxBits; b++) for (let k = 0; k < blCount[b]; k++) lens.push(b);
  for (let i = 0; i < order.length; i++) len[order[i]] = lens[i];
  return len;
}

// Canonical codes from lengths: returns Uint16Array codes (bit-reversed for LSB-first output).
function canonicalCodes(len) {
  const max = Math.max(0, ...len);
  const blCount = new Uint16Array(max + 1);
  for (const l of len) if (l) blCount[l]++;
  const nextCode = new Uint16Array(max + 2);
  let code = 0;
  for (let b = 1; b <= max; b++) {
    code = (code + blCount[b - 1]) << 1;
    nextCode[b] = code;
  }
  const codes = new Uint16Array(len.length);
  for (let s = 0; s < len.length; s++) {
    if (len[s]) codes[s] = reverseBits(nextCode[len[s]]++, len[s]);
  }
  return codes;
}
function reverseBits(v, n) {
  let r = 0;
  for (let i = 0; i < n; i++) { r = (r << 1) | (v & 1); v >>>= 1; }
  return r;
}

// ---------- bit writer ----------
class BitWriter {
  constructor() { this.bytes = []; this.acc = 0; this.nbits = 0; }
  write(v, n) {
    this.acc |= (v & ((1 << n) - 1)) << this.nbits;
    this.nbits += n;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  writeCode(code, n) { this.write(code, n); }
  finish() {
    if (this.nbits > 0) this.bytes.push(this.acc & 0xff);
    return Uint8Array.from(this.bytes);
  }
}

// ---------- longest-match search ----------
function computeMatches(data) {
  const n = data.length;
  const buf = Buffer.from(data.buffer, data.byteOffset, data.length);
  const head = new Int32Array(32768).fill(-1);
  const prev = new Int32Array(n);
  const mLen = new Uint16Array(n);
  const mDist = new Int32Array(n);
  // Second candidate: the longest match at a near distance (<= 1024), which
  // can beat the longest match overall once distance bits are counted.
  const mLen2 = new Uint16Array(n);
  const mDist2 = new Int32Array(n);
  let prevLen = 0;
  let prevDist = 0;
  for (let i = 0; i < n; i++) {
    const maxLen = Math.min(258, n - i);
    let best = 0;
    let bestDist = 0;
    let bestNear = 0;
    let bestNearDist = 0;
    if (i + 2 < n) {
      // Inherited match from i-1: same distance, one byte shorter, then extend.
      if (prevLen >= 3) {
        best = prevLen - 1;
        bestDist = prevDist;
        while (best < maxLen && data[i + best] === data[i - bestDist + best]) best++;
      }
      const h = ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & 0x7fff;
      let budget = best >= 64 ? 4 : best >= 32 ? 8 : best >= 8 ? 32 : 64;
      let cand = head[h];
      let first = true;
      let nearChecks = 0;
      while (cand !== -1 && budget-- > 0) {
        const dist = i - cand;
        if (dist > 32768) break;
        // Near candidates (dist <= 1024) get a full compare even when they
        // cannot beat the longest match: a slightly shorter near match can
        // still win once distance bits are counted.
        const near = dist <= 1024 && nearChecks < 4;
        if (near) nearChecks++;
        if (best === 0 || (near && dist !== bestDist)) {
          let len = 0;
          while (len < maxLen && data[cand + len] === data[i + len]) len++;
          if (len > best) {
            best = len;
            bestDist = dist;
            if (len >= maxLen) break;
          }
          if (near && len > bestNear) { bestNear = len; bestNearDist = dist; }
        } else if (first && dist < bestDist) {
          // Nearest candidate: a tie at a shorter distance costs fewer extra
          // bits, so check it with one native memcmp instead of a byte loop.
          if (buf.subarray(cand, cand + best).equals(buf.subarray(i, i + best))) {
            let len = best;
            while (len < maxLen && data[cand + len] === data[i + len]) len++;
            best = len;
            bestDist = dist;
            if (len >= maxLen) break;
          }
          if (near && best > bestNear) { bestNear = best; bestNearDist = dist; }
        } else if (best < maxLen && data[cand + best] === data[i + best]) {
          let len = 0;
          while (len < maxLen && data[cand + len] === data[i + len]) len++;
          if (len > best) {
            best = len;
            bestDist = dist;
            if (len >= maxLen) break;
          }
          if (near && len > bestNear) { bestNear = len; bestNearDist = dist; }
        }
        if (best >= maxLen) break;
        cand = prev[cand];
        first = false;
      }
      prev[i] = head[h];
      head[h] = i;
    }
    mLen[i] = best;
    mDist[i] = bestDist;
    // Second candidate only when it differs from the first.
    if (bestNear >= 3 && bestNearDist !== bestDist) {
      mLen2[i] = bestNear;
      mDist2[i] = bestNearDist;
    }
    prevLen = best;
    prevDist = bestDist;
  }
  return { mLen, mDist, mLen2, mDist2 };
}

// ---------- one block: greedy freqs, DP, emit ----------
const BLOCK = 131072;
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// Optimal parsing DP over one block: cost tables give the price of each
// literal, match length and distance; returns the token stream (literal ->
// [0, byte], match -> [len, dist]) and the symbol frequencies it uses.
function optimalParse(data, mLen, mDist, mLen2, mDist2, bs, be, litCost, lenCost, distCost, cost, fromPos, tokLen, tokDist) {
  const blen = be - bs;
  cost.fill(Infinity, 0, blen + 1);
  cost[0] = 0;
  for (let i = 0; i < blen; i++) {
    const ci = cost[i];
    if (ci === Infinity) continue;
    const gi = bs + i;
    const lc = ci + litCost[data[gi]];
    if (lc < cost[i + 1]) {
      cost[i + 1] = lc;
      fromPos[i + 1] = i;
      tokLen[i + 1] = 0;
    }
    // Match: the largest length in each length-code range (the match costs
    // the same anywhere in a range, so the longest is the best there), for
    // both the longest match and the near-distance candidate.
    for (let cand = 0; cand < 2; cand++) {
      const ml = cand === 0 ? mLen[gi] : mLen2[gi];
      if (ml < 3) continue;
      const len = Math.min(ml, be - gi);
      if (len < 3) continue;
      const dist = cand === 0 ? mDist[gi] : mDist2[gi];
      const dc = distCost[dist];
      for (let k = 0; k < 29; k++) {
        if (LEN_BASE[k] > len) break;
        const L = Math.min(len, k === 28 ? 258 : LEN_BASE[k + 1] - 1);
        const c = ci + lenCost[L] + dc;
        if (c < cost[i + L]) {
          cost[i + L] = c;
          fromPos[i + L] = i;
          tokLen[i + L] = L;
          tokDist[i + L] = dist;
        }
      }
    }
  }
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  const tokens = [];
  let p = blen;
  while (p > 0) {
    const f = fromPos[p];
    const L = tokLen[p];
    if (L === 0) {
      tokens.push(data[bs + f]);
      tokens.push(0);
      litFreq[data[bs + f]]++;
      p = f;
    } else {
      const dist = tokDist[p];
      tokens.push(dist);
      tokens.push(L);
      litFreq[257 + LEN_CODE[L]]++;
      distFreq[DIST_CODE[dist]]++;
      p = f;
    }
  }
  tokens.reverse();
  return { tokens, litFreq, distFreq };
}

function deflateRaw(data) {
  const n = data.length;
  const { mLen, mDist, mLen2, mDist2 } = computeMatches(data);
  const w = new BitWriter();
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  // Reusable DP arrays (sized to max block) and cost tables.
  const cost = new Float64Array(BLOCK + 1);
  const fromPos = new Int32Array(BLOCK + 1);
  const tokLen = new Int16Array(BLOCK + 1);
  const tokDist = new Int32Array(BLOCK + 1);
  const litCost = new Float64Array(288);
  const lenCost = new Float64Array(259);
  const distCost = new Float64Array(32769);
  const distCost0 = (d) => (d <= 0 ? 99 : (DIST_CODE[d] < 4 ? 2 : DIST_CODE[d] < 8 ? 4 : DIST_CODE[d] < 16 ? 7 : DIST_CODE[d] < 24 ? 11 : 15) + DIST_EXTRA[DIST_CODE[d]]);
  const setCosts = (ll, dl) => {
    for (let s = 0; s < 288; s++) litCost[s] = ll[s] || 15;
    for (let l = 3; l <= 258; l++) {
      const k = LEN_CODE[l];
      lenCost[l] = (ll[257 + k] || 15) + LEN_EXTRA[k];
    }
    for (let d = 1; d <= 32768; d++) {
      const k = DIST_CODE[d];
      distCost[d] = (dl[k] || 15) + DIST_EXTRA[k];
    }
  };

  for (let bs = 0; bs < n; bs += BLOCK) {
    const be = Math.min(n, bs + BLOCK);
    // Phase 1: greedy lazy parse for initial frequencies.
    litFreq.fill(0);
    distFreq.fill(0);
    {
      let i = bs;
      while (i < be) {
        let len = Math.min(mLen[i], be - i);
        let dist = mDist[i];
        // Prefer the near candidate when it is nearly as long: it costs
        // fewer distance bits.
        const len2 = Math.min(mLen2[i], be - i);
        if (len2 >= 3 && len2 >= len - 8 && distCost0(mDist2[i]) < distCost0(dist)) {
          len = len2;
          dist = mDist2[i];
        }
        if (len >= 3) {
          const nlen = i + 1 < be ? Math.min(mLen[i + 1], be - (i + 1)) : 0;
          if (nlen > len) { litFreq[data[i]]++; i++; continue; }
          litFreq[257 + LEN_CODE[len]]++;
          distFreq[DIST_CODE[dist]]++;
          i += len;
        } else { litFreq[data[i]]++; i++; }
      }
    }
    litFreq[256]++;
    // Every byte value present in the block must have a code: give each distinct
    // value a frequency of 1, so the DP never prices an unseen literal at 0.
    {
      const seen = new Uint8Array(256);
      for (let i = bs; i < be; i++) seen[data[i]] = 1;
      for (let v = 0; v < 256; v++) if (seen[v]) litFreq[v]++;
    }
    let litLen = buildLengths(litFreq, 15);
    let distLen = buildLengths(distFreq, 15);
    if (distFreq.every((f) => f === 0)) { distLen = new Uint8Array(30); distLen[0] = 1; }
    setCosts(litLen, distLen);
    // Optimal parses, each re-priced with the previous pass's own Huffman
    // lengths, as zopfli iterates.
    const ITERS = 3;
    let parsed = null;
    for (let it = 0; it < ITERS; it++) {
      parsed = optimalParse(data, mLen, mDist, mLen2, mDist2, bs, be, litCost, lenCost, distCost, cost, fromPos, tokLen, tokDist);
      if (it === ITERS - 1) break;
      parsed.litFreq[256]++;
      litLen = buildLengths(parsed.litFreq, 15);
      distLen = buildLengths(parsed.distFreq, 15);
      if (parsed.distFreq.every((f) => f === 0)) { distLen = new Uint8Array(30); distLen[0] = 1; }
      setCosts(litLen, distLen);
    }
    const tokens = parsed.tokens;
    const flf = parsed.litFreq;
    const fdf = parsed.distFreq;
    flf[256]++;
    const fLitLen = buildLengths(flf, 15);
    let fDistLen = buildLengths(fdf, 15);
    let fNDist = 30;
    while (fNDist > 1 && fDistLen[fNDist - 1] === 0) fNDist--;
    if (fdf.every((f) => f === 0)) { fDistLen = new Uint8Array(30); fDistLen[0] = 1; fNDist = 1; }
    // Emit dynamic block.
    const last = be === n;
    w.write(last ? 1 : 0, 1);
    w.write(2, 2); // dynamic Huffman
    // Count literal/length codes used: at least 257 (covers end-of-block 256).
    let nLit = 257;
    for (let s = 257; s < 288; s++) if (fLitLen[s]) nLit = s + 1;
    // Build code-length-code lengths over lit+dist lengths.
    const clFreq = new Uint32Array(19);
    const allLens = [];
    for (let s = 0; s < nLit; s++) allLens.push(fLitLen[s]);
    for (let s = 0; s < fNDist; s++) allLens.push(fDistLen[s]);
    {
      let i = 0;
      while (i < allLens.length) {
        const v = allLens[i];
        let run = 1;
        while (i + run < allLens.length && allLens[i + run] === v) run++;
        if (v === 0) {
          let r = run;
          while (r >= 11) { clFreq[18]++; r -= 11; }
          if (r >= 3) { clFreq[17]++; r = 0; }
          if (r > 0) clFreq[0] += r;
        } else {
          clFreq[v]++;
          let r = run - 1;
          while (r >= 3) { clFreq[16]++; r -= 3; }
          if (r > 0) clFreq[v] += r;
        }
        i += run;
      }
    }
    const clLen = buildLengths(clFreq, 7);
    let nCl = 19;
    while (nCl > 4 && clLen[CL_ORDER[nCl - 1]] === 0) nCl--;
    const clCode = canonicalCodes(clLen);
    w.write(nLit - 257, 5);
    w.write(fNDist - 1, 5);
    w.write(nCl - 4, 4);
    for (let k = 0; k < nCl; k++) w.write(clLen[CL_ORDER[k]], 3);
    // Write the lit/dist code lengths with RLE.
    {
      let i = 0;
      while (i < allLens.length) {
        const v = allLens[i];
        let run = 1;
        while (i + run < allLens.length && allLens[i + run] === v) run++;
        if (v === 0) {
          let r = run;
          while (r >= 11) {
            const take = Math.min(r, 138);
            w.writeCode(clCode[18], clLen[18]);
            w.write(take - 11, 7);
            r -= take;
          }
          if (r >= 3) {
            w.writeCode(clCode[17], clLen[17]);
            w.write(r - 3, 3);
            r = 0;
          }
          while (r-- > 0) w.writeCode(clCode[0], clLen[0]);
        } else {
          w.writeCode(clCode[v], clLen[v]);
          let r = run - 1;
          while (r >= 3) {
            const take = Math.min(r, 6);
            w.writeCode(clCode[16], clLen[16]);
            w.write(take - 3, 2);
            r -= take;
          }
          while (r-- > 0) w.writeCode(clCode[v], clLen[v]);
        }
        i += run;
      }
    }
    const litCode = canonicalCodes(fLitLen);
    const distCode = canonicalCodes(fDistLen);
    // Emit tokens: literal -> [0, lit]; match -> [len, dist].
    for (let t = 0; t < tokens.length;) {
      const x = tokens[t++];
      if (x === 0) {
        const lit = tokens[t++];
        w.writeCode(litCode[lit], fLitLen[lit]);
      } else {
        const L = x;
        const dist = tokens[t++];
        const k = LEN_CODE[L];
        w.writeCode(litCode[257 + k], fLitLen[257 + k]);
        if (LEN_EXTRA[k]) w.write(L - LEN_BASE[k], LEN_EXTRA[k]);
        const dk = DIST_CODE[dist];
        w.writeCode(distCode[dk], fDistLen[dk]);
        if (DIST_EXTRA[dk]) w.write(dist - DIST_BASE[dk], DIST_EXTRA[dk]);
      }
    }
    w.writeCode(litCode[256], fLitLen[256]); // end of block
  }
  return w.finish();
}


function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}
/** A zlib stream holding deflateRaw's stream of `data`. */
function zlibOf(data) {
  const raw = deflateRaw(data);
  const out = new Uint8Array(2 + raw.length + 4);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(raw, 2);
  new DataView(out.buffer).setUint32(2 + raw.length, adler32(data));
  return out;
}

// ---------- Encode one image ----------
function encode(rgba, width, height) {
  const { form, data } = screen(rgba, width, height);
  // My optimal-parsing deflate, falling back to zlib level 9 when larger.
  let idat = zlibOf(data);
  const z9 = deflateSync(data, { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY });
  if (z9.length < idat.length) idat = new Uint8Array(z9);
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------- Main ----------
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  if (image.width !== W || image.height !== H) throw new Error(`${id}: not ${W}x${H}`);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), encode(image.rgba, image.width, image.height));
}
