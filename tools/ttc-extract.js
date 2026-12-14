#!/usr/bin/env node
/**
 * 从 .ttc（TrueType Collection）里抽出单个 face，另存为独立 .ttf。
 *
 * 为什么需要它：macOS 自带的中文字体全是 .ttc（一个文件里打包多个字重），
 * 而 opentype.js 只认单体 .ttf，直接读会报 "Unsupported OpenType signature ttcf"。
 *
 * .ttc 结构：
 *   ttcf 头（tag/version/numFonts/各 face 的 offset）
 *   → 每个 face 是一份标准的 sfnt 表目录，但表目录里的 offset
 *     指向的是【整个 ttc 文件】里的绝对位置，多个 face 共享同一份表数据。
 *
 * 所以抽取 = 复制该 face 的表目录 + 把它引用到的表数据搬过来，
 * 并把表目录里的 offset 全部改写成新文件里的位置。
 *
 * 用法：node ttc-extract.js <in.ttc> <faceIndex> <out.ttf>
 */
'use strict';
const fs = require('fs');

function extract(ttcPath, faceIndex, outPath) {
  const b = fs.readFileSync(ttcPath);
  if (b.toString('ascii', 0, 4) !== 'ttcf') {
    // 已经是单体 ttf/otf，直接复制
    fs.writeFileSync(outPath, b);
    return { faces: 1, copied: true };
  }
  const numFonts = b.readUInt32BE(8);
  if (faceIndex >= numFonts) throw new Error(`faceIndex ${faceIndex} >= numFonts ${numFonts}`);

  const dirOff = b.readUInt32BE(12 + faceIndex * 4);
  const numTables = b.readUInt16BE(dirOff + 4);

  // 读出该 face 的所有表记录
  const tables = [];
  for (let i = 0; i < numTables; i++) {
    const p = dirOff + 12 + i * 16;
    tables.push({
      tag: b.toString('ascii', p, p + 4),
      checksum: b.readUInt32BE(p + 4),
      offset: b.readUInt32BE(p + 8),
      length: b.readUInt32BE(p + 12),
    });
  }

  // 新文件布局：12 字节 sfnt 头 + numTables*16 表目录 + 各表数据（4 字节对齐）
  const headerSize = 12 + numTables * 16;
  let cursor = headerSize;
  for (const t of tables) {
    t.newOffset = cursor;
    cursor += (t.length + 3) & ~3;   // 表必须 4 字节对齐
  }

  const out = Buffer.alloc(cursor, 0);
  // sfnt 头：保留原 face 的 scalerType 与二分查找字段
  b.copy(out, 0, dirOff, dirOff + 12);

  tables.forEach((t, i) => {
    const p = 12 + i * 16;
    out.write(t.tag, p, 4, 'ascii');
    out.writeUInt32BE(t.checksum, p + 4);
    out.writeUInt32BE(t.newOffset, p + 8);   // ← 改写成新位置
    out.writeUInt32BE(t.length, p + 12);
    b.copy(out, t.newOffset, t.offset, t.offset + t.length);
  });

  fs.writeFileSync(outPath, out);
  return { faces: numFonts, numTables, bytes: out.length };
}

if (require.main === module) {
  const [, , inPath, idx, outPath] = process.argv;
  if (!inPath || !outPath) {
    console.error('usage: node ttc-extract.js <in.ttc> <faceIndex> <out.ttf>');
    process.exit(1);
  }
  console.log(JSON.stringify(extract(inPath, parseInt(idx || '0', 10), outPath)));
}
module.exports = { extract };
