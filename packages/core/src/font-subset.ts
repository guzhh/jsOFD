/**
 * TrueType font subsetting (`glyf` outlines), a dependency-free TypeScript
 * port of the sub-setting approach used by jsPDF's TTFFont.
 *
 * Only the glyphs a document actually uses (plus `.notdef` and the components
 * of composite glyphs) are kept. `glyf` / `loca` / `hmtx` / `hhea` / `maxp` /
 * `head` / `post` / `cmap` are rewritten and the whole sfnt is re-assembled
 * with fresh table offsets and checksums. `name`, `OS/2` and the hinting
 * tables (`cvt `, `fpgm`, `prep`, `gasp`) are carried over unchanged.
 *
 * Fonts this module cannot safely subset — CFF-flavoured OTF (`OTTO`), TTC
 * collections, variable fonts (`fvar`) and malformed data — are returned
 * untouched, so callers can always embed the result.
 */

import { parseCmap, readTables } from './font-parse';
import type { TableDir } from './font-parse';

const cache = new WeakMap<Uint8Array, Map<string, Uint8Array>>();

/**
 * Return a subset of `data` containing `.notdef`, every glyph mapped by
 * `codePoints`, and the transitive component closure of composite glyphs.
 * Returns `data` unchanged when the font cannot be subset safely or when the
 * subset would not be smaller.
 */
export function subsetFont(data: Uint8Array, codePoints: Iterable<number>): Uint8Array {
  let cps: number[] = [];
  for (const cp of codePoints) {
    if (Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff) cps.push(cp);
  }
  cps = [...new Set(cps)].sort((a, b) => a - b);
  const key = cps.join(',');
  let per = cache.get(data);
  const hit = per?.get(key);
  if (hit) return hit;

  let out: Uint8Array;
  try {
    out = buildSubset(data, cps) ?? data;
  } catch {
    out = data;
  }
  if (!per) {
    per = new Map();
    cache.set(data, per);
  }
  per.set(key, out);
  return out;
}

interface OutTable {
  tag: string;
  data: Uint8Array;
}

const ARG_1_AND_2_ARE_WORDS = 0x0001;
const WE_HAVE_A_SCALE = 0x0008;
const MORE_COMPONENTS = 0x0020;
const WE_HAVE_AN_X_AND_Y_SCALE = 0x0040;
const WE_HAVE_A_TWO_BY_TWO = 0x0080;

function align4(n: number): number {
  return (n + 3) & ~3;
}

/** Copy a byte range. Uses `set` so a Node Buffer input never yields a shared view. */
function copyBytes(data: Uint8Array, start: number, end: number): Uint8Array {
  const out = new Uint8Array(Math.max(0, end - start));
  out.set(data.subarray(start, end));
  return out;
}

function checksum(bytes: Uint8Array, start: number, length: number): number {
  let sum = 0;
  const end = start + length;
  for (let p = start; p < end; p += 4) {
    sum =
      (sum +
        (((bytes[p] ?? 0) << 24) |
          ((bytes[p + 1] ?? 0) << 16) |
          ((bytes[p + 2] ?? 0) << 8) |
          (bytes[p + 3] ?? 0))) >>>
      0;
  }
  return sum >>> 0;
}

function buildSubset(data: Uint8Array, cps: number[]): Uint8Array | null {
  if (data.byteLength < 12) return null;
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const version = dv.getUint32(0);
  if (version !== 0x00010000) return null; // OTTO (CFF) / ttcf collections stay untouched

  const tables = readTables(dv, 0);
  const byTag = (t: string): TableDir | undefined => tables.find((x) => x.tag === t);
  const head = byTag('head');
  const hhea = byTag('hhea');
  const hmtx = byTag('hmtx');
  const cmap = byTag('cmap');
  const maxp = byTag('maxp');
  const loca = byTag('loca');
  const glyf = byTag('glyf');
  if (!head || !hhea || !hmtx || !cmap || !maxp || !loca || !glyf) return null;
  // Variable fonts index glyph variations by glyph id; dropping the variation
  // tables would silently change the design, so keep them whole.
  if (byTag('fvar') || byTag('gvar')) return null;
  for (const t of [head, hhea, hmtx, cmap, maxp, loca, glyf]) {
    if (t.offset < 0 || t.length < 0 || t.offset + t.length > data.byteLength) return null;
  }
  if (head.length < 54 || hhea.length < 36 || maxp.length < 6) return null;

  const numGlyphs = dv.getUint16(maxp.offset + 4);
  if (numGlyphs === 0) return null;
  const longLoca = dv.getInt16(head.offset + 50) !== 0;
  const locaEntry = longLoca ? 4 : 2;
  if (loca.length < (numGlyphs + 1) * locaEntry) return null;

  const locaOff: number[] = new Array(numGlyphs + 1);
  for (let i = 0; i <= numGlyphs; i++) {
    locaOff[i] = longLoca
      ? dv.getUint32(loca.offset + i * 4)
      : dv.getUint16(loca.offset + i * 2) * 2;
  }

  // ---- 1. Pick glyphs: .notdef + glyphs mapped by the used code points ----
  const cmapMap = parseCmap(dv, cmap);
  const selected = new Set<number>([0]);
  /** [codePoint, oldGid] pairs that exist in the font. */
  const mapped: Array<[number, number]> = [];
  for (const cp of cps) {
    const gid = cmapMap.get(cp);
    if (gid !== undefined && gid > 0 && gid < numGlyphs) {
      mapped.push([cp, gid]);
      selected.add(gid);
    }
  }

  // ---- 2. Composite glyph closure (component glyph ids) ----
  const glyphDataAt = (gid: number): { start: number; len: number } => {
    const start = locaOff[gid]!;
    const end = locaOff[gid + 1]!;
    return { start, len: Math.max(0, end - start) };
  };
  const queue = [...selected];
  const seen = new Set(queue);
  while (queue.length) {
    const gid = queue.pop()!;
    const { start, len } = glyphDataAt(gid);
    if (len < 10 || start + len > glyf.length) continue;
    const gStart = glyf.offset + start;
    if (dv.getInt16(gStart) !== -1) continue; // simple glyph
    let p = gStart + 10;
    const gEnd = gStart + len;
    while (p + 4 <= gEnd) {
      const flags = dv.getUint16(p);
      const comp = dv.getUint16(p + 2);
      p += 4;
      if (comp < numGlyphs && !seen.has(comp)) {
        seen.add(comp);
        selected.add(comp);
        queue.push(comp);
      }
      p += flags & ARG_1_AND_2_ARE_WORDS ? 4 : 2;
      if (flags & WE_HAVE_A_TWO_BY_TWO) p += 8;
      else if (flags & WE_HAVE_AN_X_AND_Y_SCALE) p += 4;
      else if (flags & WE_HAVE_A_SCALE) p += 2;
      if (!(flags & MORE_COMPONENTS)) break;
    }
  }

  // ---- 3. Assign dense new glyph ids in ascending old-id order ----
  const oldIds = [...selected].sort((a, b) => a - b);
  const old2new = new Map<number, number>();
  oldIds.forEach((old, i) => old2new.set(old, i));
  const newCount = oldIds.length;
  if (newCount >= 0xffff) return null;

  // ---- 4. hmtx metrics from the original font ----
  const numHMetrics = dv.getUint16(hhea.offset + 34);
  if (numHMetrics === 0) return null;
  const metricOf = (gid: number): [number, number] => {
    if (gid < numHMetrics) {
      return [dv.getUint16(hmtx.offset + gid * 4), dv.getInt16(hmtx.offset + gid * 4 + 2)];
    }
    const lsbAt = hmtx.offset + numHMetrics * 4 + (gid - numHMetrics) * 2;
    if (lsbAt + 2 > hmtx.offset + hmtx.length) throw new Error('hmtx truncated');
    return [dv.getUint16(hmtx.offset + (numHMetrics - 1) * 4), dv.getInt16(lsbAt)];
  };

  // ---- 5. Rebuild glyf / loca / hmtx and collect summary metrics ----
  const glyphChunks: Uint8Array[] = [];
  const newLoca: number[] = [];
  const newHmtx = new Uint8Array(newCount * 4);
  const hw = new DataView(newHmtx.buffer);
  let glyfSize = 0;
  let advanceWidthMax = 0;
  let minLsb = 0x7fff;
  let minRsb = 0x7fff;
  let xMaxExtent = -0x8000;
  let hasBbox = false;
  let headXMin = 0x7fff;
  let headYMin = 0x7fff;
  let headXMax = -0x8000;
  let headYMax = -0x8000;

  oldIds.forEach((old, newId) => {
    newLoca.push(glyfSize);
    const { start, len } = glyphDataAt(old);
    if (len > 0 && start + len > glyf.length) throw new Error('glyf out of range');

    const [advance, lsb] = metricOf(old);
    hw.setUint16(newId * 4, advance);
    hw.setInt16(newId * 4 + 2, lsb);
    if (advance > advanceWidthMax) advanceWidthMax = advance;
    if (lsb < minLsb) minLsb = lsb;

    if (len <= 0) return;
    const raw = copyBytes(data, glyf.offset + start, glyf.offset + start + len);
    const rv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    if (rv.getInt16(0) === -1) {
      // Composite: remap each component's glyphIndex to its new id.
      let p = 10;
      while (p + 4 <= len) {
        const flags = rv.getUint16(p);
        const comp = rv.getUint16(p + 2);
        const ng = old2new.get(comp);
        if (ng === undefined) throw new Error('unmapped composite component');
        rv.setUint16(p + 2, ng);
        p += 4;
        p += flags & ARG_1_AND_2_ARE_WORDS ? 4 : 2;
        if (flags & WE_HAVE_A_TWO_BY_TWO) p += 8;
        else if (flags & WE_HAVE_AN_X_AND_Y_SCALE) p += 4;
        else if (flags & WE_HAVE_A_SCALE) p += 2;
        if (!(flags & MORE_COMPONENTS)) break;
      }
    }

    if (len >= 10) {
      const gxMin = rv.getInt16(2);
      const gyMin = rv.getInt16(4);
      const gxMax = rv.getInt16(6);
      const gyMax = rv.getInt16(8);
      hasBbox = true;
      if (gxMin < headXMin) headXMin = gxMin;
      if (gyMin < headYMin) headYMin = gyMin;
      if (gxMax > headXMax) headXMax = gxMax;
      if (gyMax > headYMax) headYMax = gyMax;
      const extent = lsb + (gxMax - gxMin);
      const rsb = advance - lsb - (gxMax - gxMin);
      if (rsb < minRsb) minRsb = rsb;
      if (extent > xMaxExtent) xMaxExtent = extent;
    }

    const chunk = new Uint8Array(align4(len));
    chunk.set(raw, 0);
    glyphChunks.push(chunk);
    glyfSize += chunk.length;
  });
  newLoca.push(glyfSize);

  const glyfOut = new Uint8Array(glyfSize);
  let glyfCursor = 0;
  for (const chunk of glyphChunks) {
    glyfOut.set(chunk, glyfCursor);
    glyfCursor += chunk.length;
  }
  const locaOut = new Uint8Array((newCount + 1) * 4);
  const lw = new DataView(locaOut.buffer);
  for (let i = 0; i <= newCount; i++) lw.setUint32(i * 4, newLoca[i]!);

  // ---- 6. Rewrite head / hhea / maxp / post / OS/2 ----
  const headOut = copyBytes(data, head.offset, head.offset + 54);
  const hdv = new DataView(headOut.buffer, headOut.byteOffset, headOut.byteLength);
  hdv.setUint32(8, 0); // checkSumAdjustment is filled after assembly
  if (hasBbox) {
    hdv.setInt16(36, headXMin);
    hdv.setInt16(38, headYMin);
    hdv.setInt16(40, headXMax);
    hdv.setInt16(42, headYMax);
  }
  hdv.setInt16(50, 1); // long loca offsets

  const hheaOut = copyBytes(data, hhea.offset, hhea.offset + 36);
  const hhv = new DataView(hheaOut.buffer, hheaOut.byteOffset, hheaOut.byteLength);
  hhv.setUint16(34, newCount);
  if (hasBbox) {
    hhv.setUint16(10, advanceWidthMax);
    hhv.setInt16(12, minLsb);
    hhv.setInt16(14, minRsb);
    hhv.setInt16(16, xMaxExtent);
  }

  const maxpOut = copyBytes(data, maxp.offset, maxp.offset + maxp.length);
  new DataView(maxpOut.buffer, maxpOut.byteOffset, maxpOut.byteLength).setUint16(4, newCount);

  const postOut = new Uint8Array(32);
  const post = byTag('post');
  if (post) {
    const n = Math.min(32, post.length);
    postOut.set(data.subarray(post.offset, post.offset + n));
  }
  new DataView(postOut.buffer).setUint32(0, 0x00030000); // format 3.0: no glyph names

  const os2 = byTag('OS/2');
  let os2Out: Uint8Array | null = null;
  if (os2) {
    os2Out = copyBytes(data, os2.offset, os2.offset + os2.length);
    if (os2Out.length >= 68) {
      const bmp = mapped.filter(([cp]) => cp <= 0xffff).map(([cp]) => cp);
      const hasNonBmp = mapped.some(([cp]) => cp > 0xffff);
      const first = bmp.length ? bmp[0]! : 0xffff;
      const last = hasNonBmp ? 0xffff : bmp.length ? bmp[bmp.length - 1]! : 0;
      const ov = new DataView(os2Out.buffer, os2Out.byteOffset, os2Out.byteLength);
      ov.setUint16(64, first);
      ov.setUint16(66, last);
    }
  }

  // ---- 7. Rebuild cmap (format 4 for BMP + format 12 for supplementary) ----
  const bmpEntries: Array<[number, number]> = [];
  const fullEntries: Array<[number, number]> = [];
  for (const [cp, oldGid] of mapped) {
    const gid = old2new.get(oldGid)!;
    fullEntries.push([cp, gid]);
    if (cp <= 0xfffe) bmpEntries.push([cp, gid]);
  }
  const cmapOut = buildCmap(bmpEntries, fullEntries);

  // ---- 8. Assemble sfnt tables ----
  const outTables: OutTable[] = [
    { tag: 'cmap', data: cmapOut },
    { tag: 'glyf', data: glyfOut },
    { tag: 'head', data: headOut },
    { tag: 'hhea', data: hheaOut },
    { tag: 'hmtx', data: newHmtx },
    { tag: 'loca', data: locaOut },
    { tag: 'maxp', data: maxpOut },
    { tag: 'post', data: postOut },
  ];
  const name = byTag('name');
  if (name) {
    outTables.push({ tag: 'name', data: copyBytes(data, name.offset, name.offset + name.length) });
  }
  if (os2Out) outTables.push({ tag: 'OS/2', data: os2Out });
  for (const tag of ['cvt ', 'fpgm', 'prep', 'gasp']) {
    const t = byTag(tag);
    if (t) outTables.push({ tag, data: copyBytes(data, t.offset, t.offset + t.length) });
  }
  outTables.sort((a, b) => (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0));

  const sfnt = assemble(outTables);
  if (sfnt.length >= data.length) return null;
  return sfnt;
}

function buildCmap(bmp: Array<[number, number]>, all: Array<[number, number]>): Uint8Array {
  const fmt4 = buildCmap4(bmp);
  const hasNonBmp = all.some(([cp]) => cp > 0xffff);
  const fmt12 = hasNonBmp ? buildCmap12(all) : null;

  const records: Array<[number, number, number]> = []; // platform, encoding, offset placeholder
  let subOffset = 4 + 8 * (hasNonBmp ? 4 : 2);
  const fmt4Offset = subOffset;
  subOffset += fmt4.length;
  records.push([0, 3, fmt4Offset]);
  records.push([3, 1, fmt4Offset]);
  let fmt12Offset = 0;
  if (fmt12) {
    fmt12Offset = subOffset;
    subOffset += fmt12.length;
    records.push([0, 4, fmt12Offset]);
    records.push([3, 10, fmt12Offset]);
  }

  const out = new Uint8Array(subOffset);
  const w = new DataView(out.buffer);
  w.setUint16(0, 0);
  w.setUint16(2, records.length);
  records.forEach(([plat, enc, off], i) => {
    const rec = 4 + i * 8;
    w.setUint16(rec, plat);
    w.setUint16(rec + 2, enc);
    w.setUint32(rec + 4, off);
  });
  out.set(fmt4, fmt4Offset);
  if (fmt12) out.set(fmt12, fmt12Offset);
  return out;
}

/** cmap format 4 (BMP). Segments use the delta form: gid = (cp + delta) & 0xffff. */
function buildCmap4(entries: Array<[number, number]>): Uint8Array {
  const segs: Array<{ start: number; end: number; delta: number }> = [];
  for (const [cp, gid] of entries) {
    const delta = (gid - cp) & 0xffff;
    const last = segs[segs.length - 1];
    if (last && cp === last.end + 1 && delta === last.delta) {
      last.end = cp;
    } else {
      segs.push({ start: cp, end: cp, delta });
    }
  }
  segs.push({ start: 0xffff, end: 0xffff, delta: 1 }); // terminator → glyph 0
  const segCount = segs.length;
  const segCountX2 = segCount * 2;
  let pow = 1;
  while (pow * 2 <= segCount) pow *= 2;
  const searchRange = pow * 2;
  const entrySelector = Math.log2(pow);
  const rangeShift = segCountX2 - searchRange;
  const length = 16 + segCount * 8;
  if (length > 0xffff) throw new Error('cmap format 4 too large');

  const out = new Uint8Array(length);
  const w = new DataView(out.buffer);
  w.setUint16(0, 4);
  w.setUint16(2, length);
  w.setUint16(4, 0);
  w.setUint16(6, segCountX2);
  w.setUint16(8, searchRange);
  w.setUint16(10, entrySelector);
  w.setUint16(12, rangeShift);
  let at = 14;
  for (const s of segs) {
    w.setUint16(at, s.end);
    at += 2;
  }
  w.setUint16(at, 0); // reservedPad
  at += 2;
  for (const s of segs) {
    w.setUint16(at, s.start);
    at += 2;
  }
  for (const s of segs) {
    w.setUint16(at, s.delta);
    at += 2;
  }
  // idRangeOffset[] stays zero (already zero-filled) and glyphIdArray is empty.
  return out;
}

/** cmap format 12 (full Unicode). Groups runs of consecutive code points. */
function buildCmap12(entries: Array<[number, number]>): Uint8Array {
  const groups: Array<{ start: number; end: number; gid: number }> = [];
  for (const [cp, gid] of entries) {
    const last = groups[groups.length - 1];
    if (last && cp === last.end + 1 && gid === last.gid + (cp - last.start)) {
      last.end = cp;
    } else {
      groups.push({ start: cp, end: cp, gid });
    }
  }
  const length = 16 + groups.length * 12;
  const out = new Uint8Array(length);
  const w = new DataView(out.buffer);
  w.setUint16(0, 12);
  w.setUint16(2, 0);
  w.setUint32(4, length);
  w.setUint32(8, 0);
  w.setUint32(12, groups.length);
  let at = 16;
  for (const g of groups) {
    w.setUint32(at, g.start);
    w.setUint32(at + 4, g.end);
    w.setUint32(at + 8, g.gid);
    at += 12;
  }
  return out;
}

/** Write the sfnt header/directory, table data, and the whole-file checksum. */
function assemble(tables: OutTable[]): Uint8Array {
  const n = tables.length;
  let size = 12 + n * 16;
  const offsets: number[] = [];
  for (const t of tables) {
    offsets.push(size);
    size += align4(t.data.length);
  }
  const out = new Uint8Array(size);
  const w = new DataView(out.buffer);

  let pow = 1;
  while (pow * 2 <= n) pow *= 2;
  w.setUint32(0, 0x00010000);
  w.setUint16(4, n);
  w.setUint16(6, pow * 16);
  w.setUint16(8, Math.log2(pow));
  w.setUint16(10, n * 16 - pow * 16);

  let headOffset = -1;
  tables.forEach((t, i) => {
    const rec = 12 + i * 16;
    for (let k = 0; k < 4; k++) out[rec + k] = t.tag.charCodeAt(k) & 0xff;
    out.set(t.data, offsets[i]!);
    const sum =
      t.tag === 'head'
        ? // head's directory checksum is computed with checkSumAdjustment = 0
          checksum(out, offsets[i]!, t.data.length)
        : checksum(out, offsets[i]!, t.data.length);
    w.setUint32(rec + 4, sum);
    w.setUint32(rec + 8, offsets[i]!);
    w.setUint32(rec + 12, t.data.length);
    if (t.tag === 'head') headOffset = offsets[i]!;
  });

  if (headOffset >= 0) {
    const fileSum = checksum(out, 0, out.length);
    w.setUint32(headOffset + 8, (0xb1b0afba - fileSum) >>> 0);
  }
  return out;
}
