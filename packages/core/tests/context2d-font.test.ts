/**
 * context2d 字体解析：自定义字体优先命中、多字型选择与内置映射回退。
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { jsOFD } from '../src/index';
import type { TextRun } from '../src/model';
import { readZip, text } from './helpers/zipreader';

const ttf = readFileSync(join(__dirname, 'fixtures', 'embed-test.ttf'));

function firstText(doc: jsOFD): TextRun {
  return doc.pages[0]!.objects.find((o): o is TextRun => o.t === 'text')!;
}

describe('context2d 自定义字体解析', () => {
  it('ctx.font 按字体名精确命中已嵌入的自定义字体，而非启发式内置 key', () => {
    const doc = new jsOFD({ unit: 'mm' });
    doc.addFontTtf('fangsong@normal', 'FangSong', ttf, { style: 'normal' });
    const ctx = doc.context2d;
    ctx.font = '16px FangSong';
    ctx.fillText('仿宋文本', 10, 10);
    const run = firstText(doc);
    expect(run.fontKey).toBe('fangsong@normal');
    // 字体文件本身是 normal，粗斜体语义留在文字对象上
    expect(run.style).toBe('normal');
  });

  it('同一字体名注册多个字型时按 ctx.font 的 bold/italic 选择对应文件', () => {
    const doc = new jsOFD({ unit: 'mm' });
    doc.addFontTtf('fangsong@normal', 'FangSong', ttf, { style: 'normal' });
    doc.addFontTtf('fangsong@bold', 'FangSong', ttf, { style: 'bold' });
    const ctx = doc.context2d;
    ctx.font = '16px FangSong';
    ctx.fillText('常规', 10, 10);
    ctx.font = 'bold 16px FangSong';
    ctx.fillText('粗体', 10, 20);
    const runs = doc.pages[0]!.objects.filter((o): o is TextRun => o.t === 'text');
    expect(runs[0]!.fontKey).toBe('fangsong@normal');
    expect(runs[1]!.fontKey).toBe('fangsong@bold');
    // 嵌入的粗体文件不再在文字对象上重复声明 Weight/700
    expect(runs[1]!.style).toBe('normal');
    const c0 = text(
      readZip(doc.output('uint8array') as Uint8Array),
      'Doc_0/Pages/Page_0/Content.xml',
    );
    expect(c0).not.toContain('Weight="700"');
  });

  it('请求字型缺失时回退到 normal 文件并保留伪加粗样式', () => {
    const doc = new jsOFD({ unit: 'mm' });
    doc.addFontTtf('fangsong@normal', 'FangSong', ttf, { style: 'normal' });
    const ctx = doc.context2d;
    ctx.font = 'italic bold 16px FangSong';
    ctx.fillText('粗斜', 10, 10);
    const run = firstText(doc);
    expect(run.fontKey).toBe('fangsong@normal');
    expect(run.style).toBe('bolditalic');
  });

  it('measureText 使用命中的自定义字体度量', () => {
    const doc = new jsOFD({ unit: 'mm' });
    doc.addFontTtf('fang@normal', 'FangSong', ttf, { style: 'normal' });
    const ctx = doc.context2d;
    ctx.font = '20px FangSong';
    const customWidth = ctx.measureText('中文AB').width;
    // 未注册时按内置近似宽度（CJK 1000、ASCII 500）测量，与嵌入字体真实宽度不同
    const plain = new jsOFD({ unit: 'mm' });
    const plainCtx = plain.context2d;
    plainCtx.font = '20px FangSong';
    const builtinWidth = plainCtx.measureText('中文AB').width;
    expect(customWidth).toBeGreaterThan(0);
    expect(customWidth).not.toBeCloseTo(builtinWidth, 3);
  });

  it('addFont 注册的非嵌入自定义字体也能被 ctx.font 命中', () => {
    const doc = new jsOFD({ unit: 'mm' });
    doc.addFont('my-cjk', 'My CJK Font', 'normal', { cjk: true });
    const ctx = doc.context2d;
    ctx.font = '16px "My CJK Font"';
    ctx.fillText('自定义', 10, 10);
    expect(firstText(doc).fontKey).toBe('my-cjk');
  });

  it('按 familyName 匹配多字型中排名最高的文件', () => {
    const doc = new jsOFD({ unit: 'mm' });
    // key 与字体名不同，只能通过 familyName 匹配
    doc.addFontTtf('key-a', 'Custom Family', ttf, { style: 'normal' });
    doc.addFontTtf('key-b', 'Custom Family', ttf, { style: 'italic' });
    const ctx = doc.context2d;
    ctx.font = 'italic 16px Custom Family';
    ctx.fillText('斜体', 10, 10);
    expect(firstText(doc).fontKey).toBe('key-b');
  });
});

describe('context2d 内置字体回退修正', () => {
  it('SimSun 精确命中 simsun 而不是 helvetica', () => {
    const doc = new jsOFD({ unit: 'mm' });
    const ctx = doc.context2d;
    ctx.font = '16px SimSun';
    ctx.fillText('中文', 10, 10);
    expect(firstText(doc).fontKey).toBe('simsun');
  });

  it('FangSong 命中 fangsong，不再被 song 子串抢到 simsun', () => {
    const doc = new jsOFD({ unit: 'mm' });
    const ctx = doc.context2d;
    ctx.font = '16px FangSong';
    ctx.fillText('仿宋', 10, 10);
    expect(firstText(doc).fontKey).toBe('fangsong');
  });

  it('多字体列表取首个可识别字体族', () => {
    const doc = new jsOFD({ unit: 'mm' });
    const ctx = doc.context2d;
    ctx.font = '16px "KaiTi", serif';
    const run = (ctx.fillText('楷体', 10, 10), firstText(doc));
    expect(run.fontKey).toBe('kaiti');
  });
});
