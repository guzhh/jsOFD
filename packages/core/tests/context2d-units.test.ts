/**
 * context2d 单位换算、虚线、fillRect 路径保持与零宽字符处理。
 */

import { describe, expect, it } from 'vitest';
import { jsOFD } from '../src/index';
import type { PathRun, TextRun } from '../src/model';
import { readZip, text } from './helpers/zipreader';

describe('context2d 单位换算（活动单位 → pt）', () => {
  it('路径坐标在 mm 单位下换算为 pt 写入页面模型', () => {
    const doc = new jsOFD({ unit: 'mm' });
    const ctx = doc.context2d;
    ctx.beginPath();
    ctx.moveTo(10, 20);
    ctx.lineTo(30, 40);
    ctx.stroke();
    const path = doc.pages[0]!.objects.find((o): o is PathRun => o.t === 'path')!;
    const M = 72 / 25.4;
    expect(path.ops[0]).toMatchObject({ op: 'M', x: 10 * M, y: 20 * M });
    expect(path.ops[1]).toMatchObject({ op: 'L', x: 30 * M, y: 40 * M });
  });

  it('路径几何缩放（translate/rotate）后仍按 pt 存储', () => {
    const doc = new jsOFD({ unit: 'mm' });
    const ctx = doc.context2d;
    ctx.translate(50, 50);
    ctx.rotate(Math.PI / 2);
    ctx.beginPath();
    ctx.moveTo(10, 0);
    ctx.lineTo(10, 10);
    ctx.stroke();
    const path = doc.pages[0]!.objects.find((o): o is PathRun => o.t === 'path')!;
    const M = 72 / 25.4;
    // (10,0) 旋转 90° 后为 (0,10)，平移 (50,50) => (50,60)
    expect(path.ops[0]).toMatchObject({ op: 'M', x: 50 * M, y: 60 * M });
    // (10,10) 旋转 90° 后为 (-10,10)，平移 => (40,60)
    expect(path.ops[1]).toMatchObject({ op: 'L', x: 40 * M, y: 60 * M });
  });

  it('lineWidth 按活动单位换算为 pt 并随矩阵缩放', () => {
    const doc = new jsOFD({ unit: 'px' });
    const ctx = doc.context2d;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(10, 0);
    ctx.stroke();
    const path = doc.pages[0]!.objects.find((o): o is PathRun => o.t === 'path')!;
    // px 单位系数 0.75：2px = 1.5pt
    expect(path.lineWidth).toBeCloseTo(1.5, 5);
  });

  it('arc/rect/fillRect 坐标同样换算为 pt', () => {
    const doc = new jsOFD({ unit: 'px' });
    const ctx = doc.context2d;
    ctx.fillRect(40, 60, 200, 100);
    const path = doc.pages[0]!.objects.find((o): o is PathRun => o.t === 'path')!;
    expect(path.ops[0]).toMatchObject({ op: 'M', x: 30, y: 45 });
  });
});

describe('context2d 虚线支持', () => {
  it('setLineDash 写入 PathRun.dash，并换算为 pt', () => {
    const doc = new jsOFD({ unit: 'px' });
    const ctx = doc.context2d;
    ctx.setLineDash([3, 1]);
    expect(ctx.getLineDash()).toEqual([3, 1]);
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(10, 0);
    ctx.stroke();
    const path = doc.pages[0]!.objects.find((o): o is PathRun => o.t === 'path')!;
    expect(path.dash).toEqual({ pattern: [2.25, 0.75], phase: 0 });
  });

  it('奇数长度模式按 Canvas 语义重复两遍，空数组清空虚线', () => {
    const doc = new jsOFD({ unit: 'pt' });
    const ctx = doc.context2d;
    ctx.setLineDash([2]);
    expect(ctx.getLineDash()).toEqual([2, 2]);
    ctx.setLineDash([]);
    expect(ctx.getLineDash()).toEqual([]);
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(10, 0);
    ctx.stroke();
    const path = doc.pages[0]!.objects.find((o): o is PathRun => o.t === 'path')!;
    expect(path.dash).toBeNull();
  });

  it('save/restore 恢复虚线状态', () => {
    const doc = new jsOFD();
    const ctx = doc.context2d;
    ctx.save();
    ctx.setLineDash([2, 2]);
    expect(ctx.getLineDash()).toEqual([2, 2]);
    ctx.restore();
    expect(ctx.getLineDash()).toEqual([]);
  });

  it('输出的 Content.xml 含 DashPattern', () => {
    const doc = new jsOFD({ unit: 'px' });
    const ctx = doc.context2d;
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(10, 10);
    ctx.lineTo(100, 10);
    ctx.stroke();
    const c0 = text(
      readZip(doc.output('uint8array') as Uint8Array),
      'Doc_0/Pages/Page_0/Content.xml',
    );
    expect(c0).toContain('DashPattern=');
  });
});

describe('context2d 路径与零宽字符', () => {
  it('fillRect 不影响当前路径状态', () => {
    const doc = new jsOFD({ unit: 'mm' });
    const ctx = doc.context2d;
    ctx.beginPath();
    ctx.moveTo(10, 10);
    ctx.lineTo(20, 10);
    ctx.fillRect(0, 0, 5, 5);
    ctx.stroke();
    const paths = doc.pages[0]!.objects.filter((o): o is PathRun => o.t === 'path');
    // 第一条是 fillRect 的填充，第二条是恢复后的原路径描边
    expect(paths.length).toBe(2);
    expect(paths[0]!.fill).toBe(true);
    expect(paths[1]!.stroke).toBe(true);
    expect(paths[1]!.ops.length).toBeGreaterThanOrEqual(2);
  });

  it('fillText / measureText 剥离零宽占位符', () => {
    const doc = new jsOFD({ unit: 'mm' });
    const ctx = doc.context2d;
    ctx.font = '16px SimHei';
    ctx.fillText('​发热三天', 10, 10);
    const run = doc.pages[0]!.objects.find((o): o is TextRun => o.t === 'text')!;
    expect(run.text).toBe('发热三天');
    expect(ctx.measureText('​测量').width).toBeGreaterThan(0);
  });
});
