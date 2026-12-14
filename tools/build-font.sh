#!/usr/bin/env bash
# ============================================================================
# 一键重建中文字体 firmware/data/cn16.vlw
#
# 什么时候需要跑：
#   · 首次构建（产物不入库，见 .gitignore —— 字形来自商业授权的系统字体）
#   · 改字号、换字体、或发现缺字时
# 生成一次即可，之后 firmware/data/cn16.vlw 一直在本地，不用重复跑。
#
# 产物：firmware/data/cn16.vlw （完整 GB2312 6763 汉字 + ASCII + 标点，约 1.8MB）
#
# 依赖：node + opentype.js（装在 tools/node_modules，见 tools/package.json）
#
# 字体来源默认用 macOS 自带的黑体。其它平台或想换字体，用环境变量指定：
#     TTC=/path/to/YourFont.ttf ./tools/build-font.sh
#     TTC=/path/to/Collection.ttc FACE=1 ./tools/build-font.sh   # ttc 选第几个字面
#
# 对字体的要求：覆盖 GB2312 全部汉字的 TrueType/OpenType 字体即可。
# ⚠️ 注意字体授权——生成的 .vlw 内嵌了字形位图，随仓库分发要确认许可证允许。
# ============================================================================
set -euo pipefail
cd "$(dirname "$0")/.."

if [ ! -d tools/node_modules/opentype.js ]; then
  echo "缺少依赖 opentype.js，请先执行： cd tools && npm install" >&2
  exit 1
fi

SIZE="${1:-16}"                                   # 字号，默认 16px
TTC="${TTC:-/System/Library/Fonts/Hiragino Sans GB.ttc}"
FACE="${FACE:-0}"
OUT="firmware/data/cn16.vlw"
TMP="build-font"

if [ ! -f "$TTC" ]; then
  echo "找不到字体文件：$TTC" >&2
  echo "用 TTC=/path/to/font.ttf $0 指定一个覆盖 GB2312 的中文字体。" >&2
  exit 1
fi

mkdir -p "$TMP" "$(dirname "$OUT")"

echo "[1/3] 从 .ttc 抽取单体 ttf（opentype.js 不认 ttc）"
node tools/ttc-extract.js "$TTC" "$FACE" "$TMP/src.ttf"

echo "[2/3] 生成字符集（ASCII + 中文标点 + GB2312 一级&二级）"
node -e '
const fs=require("fs");
// GB2312 汉字：区 16-55 为一级(常用 3755)，56-87 为二级(次常用 3008)。
// ★ 必须含二级：实测真实标题里就撞上了「浏」(浏览器)，它在二级区。
const han=[];
for(let q=16;q<=87;q++)for(let w=1;w<=94;w++){
  const s=new TextDecoder("gb18030").decode(Buffer.from([0xA0+q,0xA0+w]));
  if(s&&s.length===1&&s.charCodeAt(0)>0x4dff)han.push(s);
}
let a="";for(let c=0x20;c<0x7f;c++)a+=String.fromCharCode(c);   // ASCII 可见字符
a+="。，、；：？！“”‘’（）《》—…·【】￥°±×÷←→↑↓√";              // 中文标点/符号
const all=[...new Set([...a,...han])].join("");
fs.writeFileSync("build-font/charset.txt",all);
console.log("      字符数:",all.length);
'

echo "[3/3] 光栅化并打包 .vlw"
node tools/make-vlw.js --font "$TMP/src.ttf" --size "$SIZE" \
     --out "$OUT" --charset "$TMP/charset.txt"

rm -f "$TMP/src.ttf" "$TMP/charset.txt"
rmdir "$TMP" 2>/dev/null || true

echo
echo "✅ 生成完毕：$OUT"
ls -la "$OUT"
echo
echo "⚠️  字体不会随固件一起烧！必须单独执行："
echo "      cd firmware && pio run -e cyd35 -t uploadfs"
