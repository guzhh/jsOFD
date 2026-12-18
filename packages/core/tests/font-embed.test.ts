/**
 * Embedded font support: TTF parsing, registration and OFD packaging.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { jsOFD } from '../src/index';
import { parseFont } from '../src/font-parse';
import { readZip, text } from './helpers/zipreader';

/** Noto Sans SC (OFL) subset covering the glyphs used below; built with hb-subset. */
const ttf = readFileSync(join(__dirname, 'fixtures', 'embed-test.ttf'));

function fontBytes(zip: Map<string, Uint8Array>, index = 0): Uint8Array {
  const entry = `Doc_0/Res/Font_${index}.ttf`;
  const data = zip.get(entry);
  if (!data) throw new Error(`missing ${entry}`);
  return data;
}

describe('parseFont', () => {
  it('reads units per em, vertical metrics and cmap widths', () => {
    const f = parseFont(ttf);
    expect(f).not.toBeNull();
    expect(f!.unitsPerEm).toBeGreaterThan(500);
    // Arial Unicode: ascent 1878/2048 ≈ 917 per mille, descent -458 ≈ -224.
    expect(Math.round((f!.ascent / f!.unitsPerEm) * 1000)).toBeGreaterThan(700);
    expect(f!.descent).toBeLessThan(0);
    // Latin 'A' present with a positive advance.
    expect(f!.glyphs.get(0x41)).toBeGreaterThan(0);
    expect(f!.widths.get(0x41)).toBeGreaterThan(0);
    // CJK coverage: U+4E2D (中).
    expect(f!.glyphs.has(0x4e2d)).toBe(true);
  });

  it('returns null for non-font data', () => {
    expect(parseFont(new Uint8Array([1, 2, 3, 4, 5]))).toBeNull();
  });
});

describe('addFontTtf / embedding', () => {
  it('registers exact metrics and overrides the builtin key', () => {
    const doc = new jsOFD();
    doc.addFontTtf('simsun', 'Embedded Sans', ttf);
    doc.setFont('simsun');
    const def = doc.getFontDef('simsun');
    expect(def.fontFile).toBeDefined();
    expect(def.unicodeWidths?.get(0x41)).toBeGreaterThan(0);
  });

  it('subsets the embedded font file to the document glyphs by default', () => {
    const doc = new jsOFD();
    doc.addFontTtf('simsun', 'Embedded Sans', ttf);
    doc.setFont('simsun');
    doc.text('中文 embedded', 20, 40);
    const zip = readZip(doc.output('uint8array') as Uint8Array);
    const pub = text(zip, 'Doc_0/PublicRes.xml');
    expect(pub).toMatch(/<ofd:FontFile>Font_0\.ttf<\/ofd:FontFile>/);
    const embedded = fontBytes(zip);
    expect(embedded.length).toBeLessThanOrEqual(ttf.length);

    const full = parseFont(ttf)!;
    const sub = parseFont(embedded)!;
    expect(sub).not.toBeNull();
    for (const ch of '中文 embedded') {
      if (ch === ' ') continue;
      const cp = ch.codePointAt(0)!;
      expect(sub.glyphs.has(cp)).toBe(true);
      expect(sub.widths.get(cp)).toBe(full.widths.get(cp));
    }
    // Fixture also covers A/B (unused here): they must not survive subsetting.
    expect(sub.glyphs.has(0x41)).toBe(false);
    expect(sub.glyphs.has(0x42)).toBe(false);
    const c0 = text(zip, 'Doc_0/Pages/Page_0/Content.xml');
    expect(c0).toContain('中文 embedded');
  });

  it('keeps the original bytes when subsetting is disabled per font', () => {
    const doc = new jsOFD();
    doc.addFontTtf('simsun', 'Embedded Sans', ttf, { subset: false });
    doc.setFont('simsun');
    doc.text('中', 20, 40);
    const zip = readZip(doc.output('uint8array') as Uint8Array);
    expect(fontBytes(zip).length).toBe(ttf.length);
    expect(Buffer.from(fontBytes(zip)).equals(Buffer.from(ttf))).toBe(true);
  });

  it('keeps the original bytes when subsetting is disabled on the document', () => {
    const doc = new jsOFD({ fontSubset: false });
    doc.addFontTtf('simsun', 'Embedded Sans', ttf);
    doc.setFont('simsun');
    doc.text('中', 20, 40);
    const zip = readZip(doc.output('uint8array') as Uint8Array);
    expect(Buffer.from(fontBytes(zip)).equals(Buffer.from(ttf))).toBe(true);
  });

  it('deduplicates identical font data across registrations and unions glyphs', () => {
    const doc = new jsOFD();
    doc.addFontTtf('simsun', 'Font A', ttf);
    doc.addFontTtf('kaiti', 'Font B', ttf);
    doc.setFont('simsun');
    doc.text('甲', 10, 10);
    doc.setFont('kaiti');
    doc.text('乙', 10, 30);
    const zip = readZip(doc.output('uint8array') as Uint8Array);
    const fontFiles = [...zip.keys()].filter((n) => /Res\/Font_\d+\.ttf$/.test(n));
    expect(fontFiles.length).toBe(1);
    const sub = parseFont(fontBytes(zip))!;
    expect(sub.glyphs.has('甲'.codePointAt(0)!)).toBe(true);
    expect(sub.glyphs.has('乙'.codePointAt(0)!)).toBe(true);
  });

  it('DeltaX uses exact embedded advance widths', () => {
    const doc = new jsOFD();
    doc.addFontTtf('simsun', 'Embedded Sans', ttf);
    doc.setFont('simsun');
    doc.setFontSize(20);
    doc.text('AB', 10, 10);
    const c0 = text(
      readZip(doc.output('uint8array') as Uint8Array),
      'Doc_0/Pages/Page_0/Content.xml',
    );
    const parsed = parseFont(ttf)!;
    const scale = 20 / parsed.unitsPerEm; // pt per font unit
    const mm = (25.4 / 72) * scale * parsed.widths.get(0x41)!;
    const expectMm = Number(mm.toFixed(4)).toString();
    expect(c0).toContain(`DeltaX="${expectMm}`);
  });
});
