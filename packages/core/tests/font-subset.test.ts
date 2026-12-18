/**
 * TrueType subsetting: `subsetFont` unit tests plus end-to-end package checks.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { jsOFD } from '../src/index';
import { subsetFont } from '../src/font-subset';
import { parseFont, readTables } from '../src/font-parse';
import { openOfd } from '../src/ofd-open';
import { readZip } from './helpers/zipreader';

const ttf = readFileSync(join(__dirname, 'fixtures', 'embed-test.ttf'));
const playlistFont = join(__dirname, '../../playground/public/fonts/NotoSansSC-Regular.ttf');

function tableChecksum(buf: Uint8Array, off: number, len: number): number {
  let sum = 0;
  for (let p = 0; p < len; p += 4) {
    sum =
      (sum +
        (((buf[off + p] ?? 0) << 24) |
          ((buf[off + p + 1] ?? 0) << 16) |
          ((buf[off + p + 2] ?? 0) << 8) |
          (buf[off + p + 3] ?? 0))) >>>
      0;
  }
  return sum >>> 0;
}

/** Structural validation of an sfnt: checksums, offsets, loca bounds. */
function checkSfnt(buf: Uint8Array): void {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  expect(dv.getUint32(0)).toBe(0x00010000);
  const n = dv.getUint16(4);
  let headOff = -1;
  let prevTag = '';
  const tags: string[] = [];
  for (let i = 0; i < n; i++) {
    const rec = 12 + i * 16;
    const tag = String.fromCharCode(buf[rec]!, buf[rec + 1]!, buf[rec + 2]!, buf[rec + 3]!);
    tags.push(tag);
    expect(tag > prevTag).toBe(true); // directory sorted by tag
    prevTag = tag;
    const off = dv.getUint32(rec + 8);
    const len = dv.getUint32(rec + 12);
    expect(off % 4).toBe(0);
    expect(off + len).toBeLessThanOrEqual(buf.length);
    if (tag === 'head') {
      headOff = off;
      const zeroed = new Uint8Array(buf.subarray(off, off + len));
      zeroed[8] = zeroed[9] = zeroed[10] = zeroed[11] = 0;
      expect(tableChecksum(zeroed, 0, len)).toBe(dv.getUint32(rec + 4));
    } else {
      expect(tableChecksum(buf, off, align4(len))).toBe(dv.getUint32(rec + 4));
    }
  }
  expect(headOff).toBeGreaterThan(0);
  expect(tableChecksum(buf, 0, buf.length)).toBe(0xb1b0afba);
}

function align4(n: number): number {
  return (n + 3) & ~3;
}

function tableOf(buf: Uint8Array, tag: string): Uint8Array | undefined {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const t = readTables(dv, 0).find((x) => x.tag === tag);
  return t ? buf.slice(t.offset, t.offset + t.length) : undefined;
}

/** Build a tiny TTF whose gid 3 is a composite referencing gid 2, plus a format 12 cmap entry for U+1F600. */
function buildCompositeFont(): Uint8Array {
  const tables = new Map<string, Uint8Array>();
  const numGlyphs = 4;

  const head = new Uint8Array(54);
  new DataView(head.buffer).setUint32(12, 0x5f0f3cf5); // magicNumber
  new DataView(head.buffer).setUint16(18, 1000); // unitsPerEm
  new DataView(head.buffer).setInt16(50, 0); // short loca

  const hhea = new Uint8Array(36);
  new DataView(hhea.buffer).setInt16(4, 800);
  new DataView(hhea.buffer).setInt16(6, -200);
  new DataView(hhea.buffer).setUint16(34, 2); // numberOfHMetrics = 2

  const maxp = new Uint8Array(32);
  new DataView(maxp.buffer).setUint32(0, 0x00010000);
  new DataView(maxp.buffer).setUint16(4, numGlyphs);

  // hmtx: 2 full metrics + 2 lsb-only entries
  const hmtx = new Uint8Array(12);
  const hw = new DataView(hmtx.buffer);
  hw.setUint16(0, 500);
  hw.setUint16(4, 600);
  hw.setInt16(8, 10);
  hw.setInt16(10, 20);

  // Simple glyph: 1 contour, 3 points, all on-curve, (10,0) (20,10) (10,20)
  const simple = [
    // header: numberOfContours=1, bbox xMin=10 yMin=0 xMax=20 yMax=20
    0x00, 0x01, 0x00, 0x0a, 0x00, 0x00, 0x00, 0x14, 0x00, 0x14,
    // endPtsOfContours[0] = 2
    0x00, 0x02,
    // instructionLength = 0
    0x00, 0x00,
    // flags: 3 on-curve points with 16-bit positive deltas (0x01 | 0x02 | 0x04)
    0x07, 0x07, 0x07,
    // x deltas: 10, 10, -10
    0x00, 0x0a, 0x00, 0x0a, 0xff, 0xf6,
    // y deltas: 0, 10, 10
    0x00, 0x00, 0x00, 0x0a, 0x00, 0x0a,
  ];
  // Composite: component gid 2, args = 0,0 (bytes), then done
  const composite = [
    0xff,
    0xff, // numberOfContours = -1
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x14,
    0x00,
    0x14,
  ];
  const glyph1 = new Uint8Array(simple);
  // glyph 3 composite referencing gid 2
  const glyph3 = new Uint8Array([...composite, 0x00, 0x00, 0x00, 0x02, 0x00, 0x00]);

  // glyf body in old gid order: 0 empty, 1 empty, 2 simple (the component), 3 composite
  const chunks = [new Uint8Array(0), new Uint8Array(0), glyph1, glyph3];
  const offs: number[] = [];
  let total = 0;
  for (const c of chunks) {
    offs.push(total);
    total += align4(c.length);
  }
  offs.push(total);
  const glyf = new Uint8Array(total);
  let p = 0;
  for (const c of chunks) {
    glyf.set(c, p);
    p += align4(c.length);
  }
  const loca = new Uint8Array((numGlyphs + 1) * 2);
  const lw = new DataView(loca.buffer);
  offs.forEach((o, i) => lw.setUint16(i * 2, o / 2));

  // cmap format 4: 'A'→gid 1, 'B'→gid 2, 'C'→gid 3
  const segs = [
    { start: 0x41, end: 0x41, delta: 1 - 0x41 },
    { start: 0x42, end: 0x42, delta: 2 - 0x42 },
    { start: 0x43, end: 0x43, delta: 3 - 0x43 },
    { start: 0xffff, end: 0xffff, delta: 1 },
  ];
  const segCount = segs.length;
  const subLen = 16 + segCount * 8;
  const fmt4 = new Uint8Array(subLen);
  const fw = new DataView(fmt4.buffer);
  fw.setUint16(0, 4);
  fw.setUint16(2, subLen);
  fw.setUint16(6, segCount * 2);
  let at = 14;
  for (const s of segs) {
    fw.setUint16(at, s.end);
    at += 2;
  }
  at += 2;
  for (const s of segs) {
    fw.setUint16(at, s.start);
    at += 2;
  }
  for (const s of segs) {
    fw.setUint16(at, s.delta & 0xffff);
    at += 2;
  }
  // cmap format 12: U+1F600 → gid 1 (supplementary plane)
  const fmt12Len = 16 + 12;
  const fmt12 = new Uint8Array(fmt12Len);
  const tw = new DataView(fmt12.buffer);
  tw.setUint16(0, 12);
  tw.setUint16(2, 0);
  tw.setUint32(4, fmt12Len);
  tw.setUint32(8, 0);
  tw.setUint32(12, 1);
  tw.setUint32(16, 0x1f600);
  tw.setUint32(20, 0x1f600);
  tw.setUint32(24, 1);

  const recCount = 2; // (3,1) format 4 + (3,10) format 12
  const cmap = new Uint8Array(4 + recCount * 8 + subLen + fmt12Len);
  const cw = new DataView(cmap.buffer);
  cw.setUint16(2, recCount);
  cw.setUint16(4, 3);
  cw.setUint16(6, 1);
  cw.setUint32(8, 4 + recCount * 8);
  cw.setUint16(12, 3);
  cw.setUint16(14, 10);
  cw.setUint32(16, 4 + recCount * 8 + subLen);
  cmap.set(fmt4, 4 + recCount * 8);
  cmap.set(fmt12, 4 + recCount * 8 + subLen);

  const name = new Uint8Array(6 + 12 + 3 + 3); // minimal valid name table (0 records, though)
  new DataView(name.buffer).setUint16(2, 0);
  new DataView(name.buffer).setUint16(4, 6);

  const post = new Uint8Array(32);
  new DataView(post.buffer).setUint32(0, 0x00030000);

  tables.set('head', head);
  tables.set('hhea', hhea);
  tables.set('maxp', maxp);
  tables.set('hmtx', hmtx);
  tables.set('glyf', glyf);
  tables.set('loca', loca);
  tables.set('cmap', cmap);
  tables.set('name', name);
  tables.set('post', post);

  const sorted = [...tables.entries()].sort(([a], [b]) => (a < b ? -1 : 1));
  const n = sorted.length;
  let size = 12 + n * 16;
  const offs2: number[] = [];
  for (const [, data] of sorted) {
    offs2.push(size);
    size += align4(data.length);
  }
  const out = new Uint8Array(size);
  const ow = new DataView(out.buffer);
  ow.setUint32(0, 0x00010000);
  ow.setUint16(4, n);
  sorted.forEach(([tag, data], i) => {
    const rec = 12 + i * 16;
    for (let k = 0; k < 4; k++) out[rec + k] = tag.charCodeAt(k);
    out.set(data, offs2[i]!);
    const sum =
      tag === 'head'
        ? tableChecksum(out, offs2[i]!, data.length)
        : tableChecksum(out, offs2[i]!, data.length);
    ow.setUint32(rec + 4, sum);
    ow.setUint32(rec + 8, offs2[i]!);
    ow.setUint32(rec + 12, data.length);
  });
  return out;
}

describe('subsetFont', () => {
  it('returns non-font, truncated, and OTTO data untouched', () => {
    const junk = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(subsetFont(junk, [0x41])).toBe(junk);
    const truncated = ttf.slice(0, 120);
    expect(subsetFont(truncated, [0x41])).toBe(truncated);
    const otto = new Uint8Array(ttf);
    otto.set([0x4f, 0x54, 0x54, 0x4f], 0); // 'OTTO'
    expect(subsetFont(otto, [0x41])).toBe(otto);
  });

  it('keeps only requested glyphs and produces a structurally valid sfnt', () => {
    const full = parseFont(ttf)!;
    const sub = subsetFont(ttf, [0x41, 0x62]); // 'A', 'b'
    expect(sub.length).toBeLessThan(ttf.length);
    checkSfnt(sub);
    const parsed = parseFont(sub)!;
    expect([...parsed.glyphs.keys()].sort((a, b) => a - b)).toEqual([0x41, 0x62]);
    expect(parsed.widths.get(0x41)).toBe(full.widths.get(0x41));
    expect(parsed.widths.get(0x62)).toBe(full.widths.get(0x62));
    expect(parsed.glyphs.get(0x41)).toBe(1); // dense ids, .notdef = 0
  });

  it('is deterministic and cached', () => {
    const a = subsetFont(ttf, [0x41, 0x42]);
    const b = subsetFont(ttf, [0x42, 0x41, 0x41]);
    expect(a).toBe(b);
  });

  it('includes composite glyph components and remaps their glyphIndex', () => {
    const font = buildCompositeFont();
    expect(parseFont(font)!.glyphs.get(0x43)).toBe(3); // 'C' → composite gid 3
    // Request only 'C' (composite): its component gid 2 ('B') must come along.
    const sub = subsetFont(font, [0x43]);
    expect(sub).not.toBe(font);
    checkSfnt(sub);
    const glyphs = parseFont(sub)!.glyphs;
    expect(glyphs.has(0x43)).toBe(true);
    // The component is retained as a glyph but not mapped in cmap (the
    // document never asked for 'B' itself). Dense order is (.notdef, comp,
    // composite): old gid 2 → 1, old gid 3 → 2.
    expect(glyphs.has(0x41)).toBe(false); // unused simple glyph dropped
    const newCompositeGid = glyphs.get(0x43)!;
    expect(newCompositeGid).toBe(2);
    const glyf = tableOf(sub, 'glyf')!;
    const loca = tableOf(sub, 'loca')!;
    const lv = new DataView(loca.buffer, loca.byteOffset, loca.byteLength);
    const start = lv.getUint32(newCompositeGid * 4);
    const gv = new DataView(glyf.buffer, glyf.byteOffset, glyf.byteLength);
    expect(gv.getInt16(start)).toBe(-1);
    // Component glyphIndex remapped from old gid 2 to new gid 1.
    expect(gv.getUint16(start + 12)).toBe(1);
    const compStart = lv.getUint32(1 * 4);
    expect(gv.getInt16(compStart)).not.toBe(-1); // points at the simple component
  });

  it('writes a format 12 cmap subtable for supplementary-plane code points', () => {
    const font = buildCompositeFont();
    // Request only the supplementary-plane emoji U+1F600.
    const sub = subsetFont(font, [0x1f600]);
    expect(sub).not.toBe(font);
    checkSfnt(sub);
    const glyphs = parseFont(sub)!.glyphs;
    expect(glyphs.has(0x1f600)).toBe(true);
    expect(glyphs.has(0x43)).toBe(false);
    const cmap = tableOf(sub, 'cmap')!;
    const cv = new DataView(cmap.buffer, cmap.byteOffset, cmap.byteLength);
    const records = cv.getUint16(2);
    let hasFmt12 = false;
    for (let i = 0; i < records; i++) {
      const off = cv.getUint32(4 + i * 8 + 4);
      if (cv.getUint16(off) === 12) hasFmt12 = true;
    }
    expect(hasFmt12).toBe(true);
  });

  it('updates maxp.numGlyphs and hhea.numberOfHMetrics', () => {
    const sub = subsetFont(ttf, [0x41]);
    const maxp = tableOf(sub, 'maxp')!;
    const hhea = tableOf(sub, 'hhea')!;
    const numGlyphs = new DataView(maxp.buffer).getUint16(4);
    expect(numGlyphs).toBe(2); // .notdef + 'A'
    expect(new DataView(hhea.buffer).getUint16(34)).toBe(numGlyphs);
  });
});

describe('end-to-end subsetting', () => {
  it('repeated output() is stable and round-trips through openOfd', async () => {
    const doc = new jsOFD();
    doc.addFontTtf('simsun', 'Embedded Sans', ttf);
    doc.setFont('simsun');
    doc.text('中文 AB', 20, 40);
    const first = doc.output('uint8array') as Uint8Array;
    const second = doc.output('uint8array') as Uint8Array;
    expect(Buffer.from(first).equals(Buffer.from(second))).toBe(true);

    const zip = readZip(first);
    const embedded = zip.get('Doc_0/Res/Font_0.ttf')!;
    checkSfnt(embedded);

    const reopened = await openOfd(first);
    const original = reopened.pages[0]!.objects.find(
      (o) => o.t === 'text' && o.text.includes('中文'),
    );
    expect(original?.t).toBe('text');
    if (original?.t === 'text') reopened.setFont(original.fontKey);
    // Characters already present in the first subset (the reopened OFD only
    // carries that subset font, not the original full font file).
    reopened.text('中文 AB中文', 20, 60);
    const again = readZip(reopened.output('uint8array') as Uint8Array);
    const resub = again.get('Doc_0/Res/Font_0.ttf')!;
    checkSfnt(resub);
    const g = parseFont(resub)!.glyphs;
    for (const ch of '中文 AB') {
      if (ch !== ' ') expect(g.has(ch.codePointAt(0)!)).toBe(true);
    }
  });

  it('shrinks a full CJK font to the glyphs in use', () => {
    if (!existsSync(playlistFont)) return; // optional local asset
    const full = new Uint8Array(readFileSync(playlistFont));
    const doc = new jsOFD();
    doc.addFontTtf('simsun', 'Noto Sans SC', full);
    doc.setFont('simsun');
    doc.setFontSize(14);
    doc.text('患者姓名：张三，入院日期 2026-12-18。', 20, 40);
    const zip = readZip(doc.output('uint8array') as Uint8Array);
    const embedded = zip.get('Doc_0/Res/Font_0.ttf')!;
    expect(embedded.length).toBeLessThan(100 * 1024);
    expect(embedded.length).toBeLessThan(full.length / 10);
    const parsed = parseFont(embedded)!;
    const fullParsed = parseFont(full)!;
    for (const ch of '患者姓名：张三，入院日期 2026-12-18。') {
      const cp = ch.codePointAt(0)!;
      expect(parsed.glyphs.has(cp)).toBe(true);
      expect(parsed.widths.get(cp)).toBe(fullParsed.widths.get(cp));
    }
    expect(parsed.glyphs.has('不'.codePointAt(0)!)).toBe(false);
    checkSfnt(embedded);
  });
});
