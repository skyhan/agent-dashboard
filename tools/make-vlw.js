#!/usr/bin/env node
/**
 * 生成 TFT_eSPI 用的 .vlw 抗锯齿字体文件（含中文）。
 *
 * ── 为什么要自己写 ─────────────────────────────────────────────
 * 官方工具是 Processing 的 .pde sketch，必须开 GUI 手点，无法在 CI/agent 里跑。
 * 而 .vlw 格式本身很简单（大端 int32 + 8bit alpha 位图），
 * 完全可以用 opentype.js 取轮廓 + 自己扫描线填充来生成。
 *
 * ── .vlw 格式（逆向自 TFT_eSPI/Extensions/Smooth_font.cpp 的解析器）──
 *   头部 24 字节，6 个大端 uint32：
 *     gCount / version(=11) / fontSize(pt) / mboxY(0) / ascent / descent
 *   随后 gCount 组，每组 28 字节，7 个大端 int32：
 *     unicode / height / width / gxAdvance / dY / dX / padding(0)
 *   随后依次是各字形的位图，每像素 1 字节 alpha（0x00 透明 → 0xFF 前景）
 *   末尾：字体名长度+字符串、PostScript 名长度+字符串、1 字节 (1=抗锯齿)
 *
 *   ⚠️ dY 的语义是「基线到位图上沿」，位图绘制在 (cursorY + ascent - dY)。
 *      符号搞反会让整行字上下乱跳。
 *
 * 用法：
 *   node make-vlw.js --font src.ttf --size 20 --out out.vlw [--charset f.txt]
 */
'use strict';
const fs = require('fs');
const path = require('path');
// ⚠️ 依赖装在 tools/ 自己的 node_modules 下，不要改成 server/node_modules——
//    那边是运行时依赖，pnpm install 会把这个没登记的包剪掉，字体就再也构建不出来了。
//    缺依赖时：cd tools && npm install
const opentype = require(path.join(__dirname, 'node_modules/opentype.js'));

/* ── 轮廓 → 8bit alpha 位图 ──────────────────────────────────────
 * 用 SS×SS 超采样 + 扫描线奇偶填充做抗锯齿。
 * 不用 non-zero winding：中文字里"回""国"这类嵌套轮廓在奇偶规则下
 * 也能正确挖空，且实现简单得多。
 */
const SS = 4;   // 每轴 4 倍超采样，16 级灰度，肉眼已足够平滑

function rasterize(glyph, fontSize, unitsPerEm) {
  const scale = fontSize / unitsPerEm;
  const p = glyph.getPath(0, 0, fontSize);   // y 轴向下为正，基线在 y=0

  // 把命令展开成折线段（贝塞尔按固定步数细分）
  const segs = [];
  let cx = 0, cy = 0, sx = 0, sy = 0;
  const N = 8;
  const lineTo = (x, y) => { segs.push([cx, cy, x, y]); cx = x; cy = y; };
  for (const c of p.commands) {
    if (c.type === 'M') { cx = sx = c.x; cy = sy = c.y; }
    else if (c.type === 'L') lineTo(c.x, c.y);
    else if (c.type === 'Q') {
      const x0 = cx, y0 = cy;
      for (let i = 1; i <= N; i++) {
        const t = i / N, u = 1 - t;
        lineTo(u * u * x0 + 2 * u * t * c.x1 + t * t * c.x,
               u * u * y0 + 2 * u * t * c.y1 + t * t * c.y);
      }
    } else if (c.type === 'C') {
      const x0 = cx, y0 = cy;
      for (let i = 1; i <= N; i++) {
        const t = i / N, u = 1 - t;
        lineTo(u*u*u*x0 + 3*u*u*t*c.x1 + 3*u*t*t*c.x2 + t*t*t*c.x,
               u*u*u*y0 + 3*u*u*t*c.y1 + 3*u*t*t*c.y2 + t*t*t*c.y);
      }
    } else if (c.type === 'Z') lineTo(sx, sy);
  }

  if (!segs.length) return { w: 0, h: 0, dX: 0, dY: 0, bmp: Buffer.alloc(0) };

  // 包围盒（向外取整，留 1px 余量防止边缘被切）
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [ax, ay, bx, by] of segs) {
    x0 = Math.min(x0, ax, bx); x1 = Math.max(x1, ax, bx);
    y0 = Math.min(y0, ay, by); y1 = Math.max(y1, ay, by);
  }
  x0 = Math.floor(x0); y0 = Math.floor(y0);
  x1 = Math.ceil(x1);  y1 = Math.ceil(y1);
  const w = x1 - x0, h = y1 - y0;
  if (w <= 0 || h <= 0) return { w: 0, h: 0, dX: 0, dY: 0, bmp: Buffer.alloc(0) };

  const acc = new Uint16Array(w * h);
  // 逐条超采样扫描线求交点，奇偶填充
  for (let sy2 = 0; sy2 < h * SS; sy2++) {
    const yy = y0 + (sy2 + 0.5) / SS;
    const xs = [];
    for (const [ax, ay, bx, by] of segs) {
      if ((ay <= yy && by > yy) || (by <= yy && ay > yy)) {
        xs.push(ax + (yy - ay) / (by - ay) * (bx - ax));
      }
    }
    if (!xs.length) continue;
    xs.sort((a, b) => a - b);
    const row = Math.floor(sy2 / SS) * w;
    for (let i = 0; i + 1 < xs.length; i += 2) {
      // 子像素覆盖：把 [xa,xb) 区间按像素累加覆盖量
      let xa = xs[i], xb = xs[i + 1];
      if (xb <= xa) continue;
      xa = Math.max(xa, x0); xb = Math.min(xb, x1);
      let pa = Math.floor(xa - x0), pb = Math.ceil(xb - x0);
      for (let px = pa; px < pb; px++) {
        if (px < 0 || px >= w) continue;
        const l = Math.max(xa - x0, px), r = Math.min(xb - x0, px + 1);
        if (r > l) acc[row + px] += Math.round((r - l) * SS);
      }
    }
  }

  const bmp = Buffer.alloc(w * h);
  const max = SS * SS;
  for (let i = 0; i < acc.length; i++) {
    bmp[i] = Math.min(255, Math.round(acc[i] * 255 / max));
  }
  // dY = 基线到位图上沿的距离，向上为正。getPath 里 y 向下为正，故取负。
  return { w, h, dX: x0, dY: -y0, bmp };
}

function be32(v) { const b = Buffer.alloc(4); b.writeInt32BE(v | 0); return b; }

function build({ fontPath, size, chars, name }) {
  const font = opentype.loadSync(fontPath);
  const upm = font.unitsPerEm;
  const ascent  = Math.ceil(font.ascender  * size / upm);
  const descent = Math.ceil(Math.abs(font.descender) * size / upm);

  const glyphs = [];
  const missing = [];
  for (const ch of chars) {
    const code = ch.codePointAt(0);
    if (code > 0xFFFF) continue;               // vlw 只支持 BMP
    const g = font.charToGlyph(ch);
    if (!g || g.index === 0) { missing.push(ch); continue; }
    const r = rasterize(g, size, upm);
    glyphs.push({
      code, ...r,
      adv: Math.round(g.advanceWidth * size / upm),
    });
  }

  const parts = [];
  parts.push(be32(glyphs.length), be32(11), be32(size), be32(0), be32(ascent), be32(descent));
  for (const g of glyphs) {
    parts.push(be32(g.code), be32(g.h), be32(g.w), be32(g.adv), be32(g.dY), be32(g.dX), be32(0));
  }
  for (const g of glyphs) parts.push(g.bmp);

  const fname = Buffer.from(name, 'ascii');
  parts.push(Buffer.from([fname.length]), fname);
  parts.push(Buffer.from([fname.length]), fname);
  parts.push(Buffer.from([1]));               // 1 = 抗锯齿

  return { buf: Buffer.concat(parts), count: glyphs.length, ascent, descent, missing };
}

if (require.main === module) {
  const a = process.argv.slice(2);
  const get = (k, d) => { const i = a.indexOf(k); return i < 0 ? d : a[i + 1]; };
  const fontPath = get('--font');
  const size = parseInt(get('--size', '20'), 10);
  const out  = get('--out');
  const csFile = get('--charset');
  if (!fontPath || !out) { console.error('need --font and --out'); process.exit(1); }

  let chars = fs.readFileSync(csFile, 'utf8').replace(/\r?\n/g, '');
  chars = [...new Set([...chars])].filter(c => c.codePointAt(0) >= 32).sort();

  const r = build({ fontPath, size, chars, name: path.basename(out, '.vlw') });
  fs.writeFileSync(out, r.buf);
  console.log(JSON.stringify({
    out, size, glyphs: r.count, ascent: r.ascent, descent: r.descent,
    bytes: r.buf.length, kb: +(r.buf.length / 1024).toFixed(1),
    missing: r.missing.length ? r.missing.join('') : null,
  }));
}
module.exports = { build, rasterize };
