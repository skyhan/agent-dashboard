/**
 * ui.cpp —— 屏幕绘制实现
 *
 * 移植自 server/public/index.html。对照关系见 ui.h 文件头。
 *
 * ★ 移植时的两个主要差异（Canvas -> TFT_eSPI）：
 *
 *   1. Canvas 的 textBaseline='middle' 对应 TFT_eSPI 的 ML_DATUM/MC_DATUM/MR_DATUM。
 *      模拟器全程用 middle 基线，所以这里的 y 坐标都是【文字中心】，不是顶边。
 *
 *   2. Canvas 有 measureText，TFT_eSPI 有 textWidth()，语义一致。
 *      但 TFT_eSPI 的 textWidth 依赖当前 setTextFont/setTextSize，
 *      所以每次量宽前必须先设好字体，否则量出来的是上一次的字体宽度。
 */

#include "ui.h"

// 显式引入，不依赖 Arduino.h 的间接包含：
//   math.h   —— cosf/sinf（Claude 图标的六瓣布局）
//   string.h —— strcmp/strncpy/strlen
#include <math.h>
#include <string.h>
#include <LittleFS.h>

// Arduino 核心一般已定义 PI，这里兜底，避免换核心版本时炸。
#ifndef PI
  #define PI 3.14159265358979323846f
#endif

Palette PAL;
HitBox  hitPagePrev = {0, 0, 0, 0, false};
HitBox  hitPageNext = {0, 0, 0, 0, false};

/* ============================================================
 * 中文字体（VLW smooth font）
 *
 * ★ 为什么必须有它
 *   TFT_eSPI 的内置点阵字体（FONT1/2/4/6）【只有 ASCII 码表】。
 *   之前实机上「修改web模拟器默认放大与去除三倍选项」显示成 "web"、
 *   「Esp32硬件使用」显示成 "Esp32" —— 不是截断，是每个汉字都被丢弃，
 *   屏幕上只剩下 ASCII 残渣。
 *
 * ★ 为什么放文件系统而不是编进固件
 *   完整 GB2312 字体 1822KB，而 app0 分区只有 1536KB、固件本身已占约 1MB，
 *   编进去必然溢出。故放到独立的文件系统分区（见 partitions.csv，
 *   为此砍掉了用不到的 OTA 备份分区 app1，把 fs 扩到 2432KB）。
 *   代价是必须单独烧一次文件系统（pio run -t uploadfs），见 platformio.ini。
 *
 * ★ 为什么是 LittleFS 而不是 SPIFFS
 *   同样的分区、同样的文件，SPIFFS 在写入这个 1.8MB 单文件时直接
 *   "File system is full"（SPIFFS 对大文件的块分配效率很差，且碎片化严重）；
 *   换成 LittleFS 一次通过。TFT_eSPI 的 loadFont 接受任意 fs::FS 实现，
 *   所以只是换个文件系统对象，字体格式和调用方式完全不变。
 *
 * ★ 加载失败必须能降级
 *   若文件系统没烧或字体文件缺失，fontOk=false，全部回落到内置点阵字体：
 *   中文照旧显示不出来，但 ASCII 部分和布局完全正常，不会白屏或崩溃。
 *   这比"字体没了就整机不可用"要好得多。
 * ============================================================ */
static bool fontOk = false;

/** 字体基名（不含 .vlw）。loadFont 会自己拼 "/" 和 ".vlw"。 */
static const char* FONT_CN = "cn16";

bool uiFontReady() { return fontOk; }

/**
 * ★★ 只【探测】字体是否可用，【不】把它加载进 tft ★★
 *
 * 曾经这里是 tft.loadFont(...)，后来发现那是致命的：
 *
 *   TFT_eSprite 继承自 TFT_eSPI，字形元数据表（gUnicode/gWidth/gBitmap 等
 *   7 个数组）是【每个实例各存一份】的。cn16.vlw 有 6888 个字形，
 *   实测【一份就要 87720 字节】。tft + cellSprite + footSprite 三份 = 263KB，
 *   而 ESP32 开机可用堆只有 290KB —— 再加上 Sprite 像素就必然爆掉。
 *
 *   真实崩溃现场（这就是为什么代码写成现在这样）：
 *     [font]   cost=87720          free=200860
 *     [sprite] after cell sprite   free=153480  maxAlloc=65524
 *     [sprite] after foot sprite   free=132340  maxAlloc=45044
 *     Guru Meditation Error: StoreProhibited  EXCVADDR: 0x00000000
 *       #0 TFT_eSPI::loadMetrics() at Smooth_font.cpp:237
 *   —— free 还有 132KB，但最大连续块只剩 45KB，7 张表分配到一半返回 NULL，
 *      而 loadMetrics() 【不检查 malloc 返回值】，直接写空指针。
 *
 * ★ 现在的规则：中文字体【只加载到 sprCell 一个实例上】。
 *   依据是"谁真的需要中文"：
 *     tft      开机自检 / 分隔线 / "no active sessions" / 崩溃提示  -> 全 ASCII
 *     sprFoot  "* ok . usb" / "offline" / "1/3" / "12:34"           -> 全 ASCII
 *     sprCell  会话标题、项目名                                     -> 需要中文
 *
 * @return true 表示字体文件存在且可用（此时 uiInitSprites 会把它装进 sprCell）。
 */
bool uiLoadFont(TFT_eSPI& tft) {
  (void)tft;   // 保留参数：调用方语义未变，且日后可能需要它
  if (!LittleFS.begin(false)) {
    Serial.println("[font] LittleFS mount failed -> fallback to builtin font");
    fontOk = false;
    return false;
  }
  if (!LittleFS.exists("/cn16.vlw")) {
    Serial.println("[font] /cn16.vlw not found -> fallback (run: pio run -t uploadfs)");
    fontOk = false;
    return false;
  }
  fontOk = true;
  Serial.println("[font] cn16.vlw found -> will load into cell sprite only");
  return true;
}

/**
 * 统一的「选字体」入口。
 *
 * ⚠️ 【只有 sprCell 装了 VLW 中文字体】，其余实例（tft / sprFoot）
 *    用的都是内置点阵字体 —— 原因见 uiLoadFont 的说明（内存装不下三份）。
 *
 *    所以这里【不能】再用全局 fontOk 来决定，必须按对象区分：
 *    对没装 VLW 的实例调 setTextFont 是必需的，
 *    对装了 VLW 的实例调 setTextFont 则会被忽略（且搅乱状态）。
 *
 * ★ 想在 tft 或 sprFoot 上画中文？会画不出来（内置字体只有 ASCII）。
 *   正确做法是把那段文字画进 sprCell，或另开一个小 Sprite 并给它
 *   loadFont —— 但要先确认堆里还有 ~88KB 连续空间，多半是没有的。
 */
static inline void useFont(TFT_eSPI& obj, uint8_t builtin, bool hasVlw) {
  if (!hasVlw) obj.setTextFont(builtin);
}

/* ── Sprite 尺寸（布局常量的前置声明）──
 *
 * 这三个值本属于下面的 namespace L，但 createSprite 要在那之前用到，
 * 故提到这里。L 里【引用】它们而不是各写一份，避免两处漂移。
 */
constexpr int16_t L_FOOTER_H = 22;
constexpr int16_t L_COL_W    = (SCR_W - 2 * 2 - 6) / GRID_COLS;      // padX=2, gap=6
constexpr int16_t L_ROW_H    = (SCR_H - L_FOOTER_H) / GRID_ROWS;

/* ============================================================
 * 离屏 Sprite（消闪烁的核心机制）
 *
 * ★ 为什么需要它 —— 直接画到屏上必然闪
 *   TFT_eSPI 的每个绘制调用都会【立即】通过 SPI 推到屏幕。
 *   所以「先擦背景、再画文字」这个过程是【肉眼可见】的：
 *   擦完到画完之间隔着几十次 SPI 事务，那段时间屏幕上真的是黑的。
 *
 *   实机实测的两处闪烁都是这个成因：
 *     · 底栏每秒全擦重画一次 -> 1Hz 闪（右下角时钟最明显）
 *     · 卡片区每 4s（轮询周期）整格擦一次 -> 6 块分别闪
 *
 * ★ 解法：先在【内存】里把一整块画完，再一次性推到屏幕。
 *   fillSprite 的抹黑发生在 RAM 里，屏幕上看不到中间态；
 *   pushSprite 是一次连续的大块传输，没有「黑一下」的窗口。
 *
 * ★ 为什么是两个 Sprite 而不是一整屏
 *   整屏 480x320x2 = 300KB，ESP32 只有 320KB RAM，放不下。
 *   按【最小可独立重绘的单元】切：一个格子 + 一条底栏。
 *     cell   235x99 = 45.4KB
 *     footer 480x22 = 20.6KB
 *                     ------
 *                     66.0KB   （实测空闲堆 144.8KB，余量充足）
 *
 *   格子 Sprite 被 6 个格子【轮流复用】—— 画完一格推一格，
 *   所以不是 6 份内存，只有 1 份。
 *
 * ★ 为什么必须常驻、绝不每帧新建
 *   Sprite 有【独立于 tft 的字体状态】，新建后必须自己 loadFont。
 *   而 VLW 字体要从 LittleFS 读 1.8MB 文件，每帧重载会慢到不可用。
 *   故：开机建一次、各自 loadFont 一次，之后只 fillSprite + 画 + push。
 *
 * ★ 分配失败【不做降级兜底】——刻意的决定。
 *   宁可开机就崩在明显的位置，也不要悄悄退回老路径：
 *   降级后现象是「偶尔还是闪」，会被当成没修好而反复排查，
 *   而真正的原因（内存不够）被掩盖了。早暴露早优化。
 * ============================================================ */
/* ⚠️ 用指针而不是对象：TFT_eSprite 持有 TFT_eSPI& 成员（fontFS），
 *    因此【不可赋值也不可拷贝】，没法先声明再在 init 里重新赋值。
 *    构造时就必须拿到 tft 引用，故延迟到 uiInitSprites 里 new 一次。
 *    全程只 new 不 delete —— 它们要活到关机，不存在释放时机。
 */
static TFT_eSprite* sprCellP = nullptr;   // 单个格子，6 格轮流复用
static TFT_eSprite* sprFootP = nullptr;   // 底栏整条

/* sprCell 是否装上了 VLW 中文字体 —— 全局只有它这一份。
 * useFont 靠它决定：sprCell 走 VLW，tft/sprFoot 走内置点阵字体。 */
static bool g_cellHasVlw = false;

bool uiInitSprites(TFT_eSPI& tft) {
  // 必须在 uiLoadFont() 之后调用：这里要根据 fontOk 决定要不要给 sprCell 装字体。
  if (!sprCellP) sprCellP = new TFT_eSprite(&tft);
  if (!sprFootP) sprFootP = new TFT_eSprite(&tft);
  if (!sprCellP || !sprFootP) {
    Serial.println("[sprite] new TFT_eSprite failed");
    return false;
  }

  /* ── 逐步测量堆消耗 ──
   *
   * 每一步都打印 free/maxAlloc，用来定位到底是哪一项吃光了内存。
   * 现场排障时最需要的就是这张分项账单：只看总量看不出是
   * Sprite 像素buffer 还是字体元数据把堆吃穿的。
   */
  #define HEAP_LOG(tag) Serial.printf("[sprite] %-22s free=%7u maxAlloc=%7u\n", \
                                      (tag), ESP.getFreeHeap(), ESP.getMaxAllocHeap())

  HEAP_LOG("before createSprite");

  // 16bpp（RGB565），与屏幕一致，push 时无需色深转换。
  sprCellP->setColorDepth(16);
  sprFootP->setColorDepth(16);

  sprCellP->createSprite(L_COL_W, L_ROW_H);
  HEAP_LOG("after cell sprite");

  sprFootP->createSprite(SCR_W, L_FOOTER_H);
  HEAP_LOG("after foot sprite");

  if (!sprCellP->created() || !sprFootP->created()) {
    Serial.printf("[sprite] createSprite FAILED (cell=%d foot=%d)\n",
                  sprCellP->created(), sprFootP->created());
    return false;
  }

  /* ── 中文字体：【只装到 sprCell 这一个实例上】 ──
   *
   * ★★ 这一步是内存大户，别被"只是加载个字体"骗了 ★★
   *   字形元数据是【每实例一份】的，实测一份 87720 字节。
   *   曾经这里给 sprCell 和 sprFoot 都加载过，加上 tft 自己那份共三份，
   *   直接把堆吃穿并崩在 loadMetrics()（详见 uiLoadFont 的完整现场记录）。
   *
   * ⚠️ 顺序不能换：必须【先 createSprite 再 loadFont】。
   *   Sprite 像素要的是一大块连续内存（46KB/21KB），
   *   而字体那 7 张表是零碎的小块。先拿大块、后拿小块，
   *   反过来会把堆切碎，导致大块申请不到。
   */
  if (fontOk) {
    sprCellP->loadFont(FONT_CN, LittleFS);
    HEAP_LOG("after cell loadFont");

    // ⚠️ sprFoot 【故意不加载】—— 底栏内容全是 ASCII，
    //    用内置点阵字体足够，省下 87KB。若日后底栏要显示中文，
    //    不能简单地在这里加一行 loadFont，先回去读 uiLoadFont 的说明。
  }

  // 字体是否真的装上了（分配可能静默失败）——留给 useFont 判断走哪套字体。
  g_cellHasVlw = fontOk;

  #undef HEAP_LOG
  return true;
}

void uiInitPalette(TFT_eSPI& tft) {
  PAL.bg        = tft.color565(0x00, 0x00, 0x00);
  PAL.fg        = tft.color565(0xff, 0xff, 0xff);
  PAL.fgDim     = tft.color565(0x8a, 0x8a, 0x8a);
  PAL.fgProj    = tft.color565(0x5b, 0x9d, 0xd9);
  PAL.rule      = tft.color565(0x1e, 0x1e, 0x1e);
  PAL.ruleDim   = tft.color565(0x3a, 0x3a, 0x3a);
  PAL.stale     = tft.color565(0xff, 0x91, 0x00);
  PAL.empty     = tft.color565(0x4a, 0x4a, 0x4a);

  PAL.busy      = tft.color565(0x00, 0xc8, 0x53);
  PAL.waiting   = tft.color565(0xff, 0xd6, 0x00);
  PAL.error     = tft.color565(0xff, 0x17, 0x44);
  PAL.idle      = tft.color565(0x66, 0x66, 0x66);
  PAL.offline   = tft.color565(0x33, 0x33, 0x33);

  PAL.okGreen   = tft.color565(0x4f, 0x7a, 0x4f);

  // agent 图标统一色（不分 agent，不再用品牌色，理由见 drawAgentIcon）。
  // #5a5a5a 试过，偏暗：Codex 的细描边和猫爪趾垫会被背景吃掉。
  // #7a7a7a 仍明显弱于任何状态色（不抢焦点），但足以让细节立住。
  PAL.agIcon    = tft.color565(0x7a, 0x7a, 0x7a);
}

/* ============================================================
 * 布局常量
 *
 * 模拟器用 layout(W,H) 按 s = H/240 推导。这里 H 固定 240，
 * 所以 s == 1.0，px(n) == round(n)。直接写成常量，省掉运行时计算。
 * （保留模拟器的数值来源注释，便于两边对照。）
 * ============================================================ */
namespace L {
  // 网格外边距。原为 8，与 cellPad 叠加后屏幕边缘到文字隔了 14px，
  // 在 320px 宽的屏上是 9% 的横向空间白白浪费。
  //
  // ⚠️ 不设为 0：屏装进外壳后物理边框会再压掉 1~2px，
  //    最左侧的字会被啃掉一角。留 2px 是安全余量。
  constexpr int16_t padX    = 2;                 // px(2)
  // 底栏高度。★ 18 → 22：底栏字号从 FONT1(8px) 提到 FONT2(16px) 后，
  // 18px 高放不下 16px 的字（上下各只剩 1px），文字会贴边甚至被切。
  //
  // ⚠️ 这三个值在文件上方已定义（createSprite 要提前用），这里只做别名。
  //    要改尺寸【改上面那份】，改这里不会生效于 Sprite，两边就会错位。
  constexpr int16_t footerH = L_FOOTER_H;
  // 以下均由 SCR_W/SCR_H 推导，改屏幕尺寸时自动跟随。
  // 当前 480x320 下的实际值标在行末。
  constexpr int16_t bodyH   = SCR_H - footerH;   // 298  (222)
  constexpr int16_t gap     = 6;
  constexpr int16_t colW    = L_COL_W;                               // 235 (155)
  constexpr int16_t rowH    = L_ROW_H;                               //  99  (74)
  constexpr int16_t footerY = SCR_H - footerH;   // 298  (222)
  // agent 图标半径。★ 3.5" 实机调校：5 → 11。
  //
  // r=5 时直径才 10px，猫爪要在里面画一个掌垫 + 三个趾垫，
  // 每个趾垫只有 2~3px，实机上糊成一团完全认不出。
  // 实机对比 r=5/8/11 三档后选了 11。
  //
  // ⚠️ 这个值同时决定标题行的起始 x（见 drawCell 的 iconCX），
  //    改大后标题可用宽度会变窄，已由 nameMax 自动吸收。
  constexpr int16_t iconR   = 11;

  // 卡片内边距。与 padX 是【叠加】的：屏幕边缘到文字 = padX + cellPad。
  // 改一个而不看另一个会算错实际留白。现在 2 + 2 = 4px。
  constexpr int16_t cellPad = 2;                 // px(2)

  // 图标右缘到标题的间隙。原为硬编码的 5，中途压到 2，现回到 3。
  //
  // 压到 2 时的判断是「图标都是团块状，贴一点无所谓」—— 直到 Codex
  // 改成 ">_"：下划线与状态词在同一水平线上，2px 下直接连读成 ">_BUSY"。
  // 团块状图标（猫爪/星芒）容得下 2px，带水平笔画的图标容不下。
  constexpr int16_t iconGap = 3;                 // px(3)

  // 底栏边距【刻意大于 padX】，不跟卡片区一起收窄：卡片区有分隔线和成片
  // 文字做视觉参照，底栏只有孤零零一行小字，抵住边缘会像没画完。
  constexpr int16_t footPadX = 6;                // px(6)

  // 横线端点缩进。【不用 padX】—— padX 收到 2 后横线会几乎贯穿整屏，
  // 读起来变成「把屏幕横切成三条」，反而割裂左右两列。
  // 分隔线的职责是暗示行缝，不是画表格框。
  constexpr int16_t hInset  = 7;                 // px(7)
}

/* ============================================================
 * 字体
 *
 * 模拟器用 ui-monospace 12px/11px/10px。TFT_eSPI 内置字体里
 * 尺寸最接近的是 FONT2（16px 高，约 8px 宽）和 FONT1（8px 高）。
 *
 * ⚠️ 这是移植中【最不可能像素级一致】的部分——内置点阵字体的字形
 *    和浏览器的 ui-monospace 本来就不同。目标是保持信息层级
 *    （标题 > 状态 > 次要文字），而不是逐像素相同。
 *
 *    若板子到手后觉得字太大/太小，优先调这里，不要改布局坐标。
 * ============================================================ */
// ★ 3.5" 实机调校后的取值（480x320）。改动依据见下方说明。
static constexpr uint8_t F_TITLE = 2;   // 会话标题   16px
static constexpr uint8_t F_STATE = 2;   // 状态词     16px
static constexpr uint8_t F_SUB   = 2;   // 项目名/时长 16px
static constexpr uint8_t F_FOOT  = 2;   // 底栏       16px
static constexpr uint8_t F_CLOCK = 2;   // 时钟       16px

/*
 * ★ 为什么全是 FONT2 —— 两轮实机调校的记录，别再改回去
 *
 * 【第一版】TITLE=2 / STATE=2 / SUB=1
 *   实机现象：「状态词偏大、标题偏小、项目名几乎看不清」。
 *   问题在于项目名用 FONT1(8px)，只有标题的一半：
 *
 *              模拟器            实机
 *     标题     12px (1.00)      FONT2 16px (1.00)
 *     状态     11px (0.92)      FONT2 16px (1.00)   <- 与标题一样大
 *     项目名   10px (0.83)      FONT1  8px (0.50)   <- 只有一半
 *
 * 【第二版】TITLE=4 —— 试图靠放大标题拉开层次，失败了
 *   FONT4 是 26px，实机上标题确实醒目了，但：
 *     · 26px 在 235px 宽的格子里太占地方，观感失衡（实测偏大）
 *     · 16 与 26 之间【没有中间档】——
 *       TFT_eSPI 内置字体只有 1/2/4/6/7/8 = 8/16/26/48/48/75px。
 *       想要 20px 左右只能上 GFXFF 自由字体，额外占 flash 且中文麻烦。
 *
 * 【最终】全部 FONT2(16px)，层次【完全靠颜色】区分：
 *     · 标题    亮蓝 #5b9dd9 加粗 —— 最先被眼睛抓到
 *     · 状态    状态色（绿/黄/红/灰）—— 颜色本身即语义
 *     · 项目名  压暗的灰 #8a8a8a —— 自然退到背景
 *
 * 这其实回到了模拟器的原始设计意图：**层次靠颜色而非大小**
 * （见 index.html 中 AGENT_COLOR 一段的说明）。字号在小屏上
 * 本就不该承担区分层次的职责——屏幕只有 3.5"，
 * 放大一档就挤掉一个字，得不偿失。
 *
 * ⚠️ 若日后仍想拉开标题，正确做法是换 GFXFF 自由字体选 18~20px，
 *    而不是跳到 FONT4。
 */

/* ============================================================
 * 工具
 * ============================================================ */

const char* uiStateName(AgentState s) {
  switch (s) {
    case ST_BUSY:    return "BUSY";
    case ST_WAITING: return "WAITING";
    case ST_ERROR:   return "ERROR";
    case ST_IDLE:    return "IDLE";
    default:         return "OFFLINE";
  }
}

AgentState uiParseState(const char* s) {
  if (!s) return ST_IDLE;
  if (!strcmp(s, "BUSY"))    return ST_BUSY;
  if (!strcmp(s, "WAITING")) return ST_WAITING;
  if (!strcmp(s, "ERROR"))   return ST_ERROR;
  if (!strcmp(s, "IDLE"))    return ST_IDLE;
  return ST_OFFLINE;
}

uint16_t uiStateColor(AgentState s) {
  switch (s) {
    case ST_BUSY:    return PAL.busy;
    case ST_WAITING: return PAL.waiting;
    case ST_ERROR:   return PAL.error;
    case ST_IDLE:    return PAL.idle;
    default:         return PAL.offline;
  }
}

/** 与模拟器 dur() 逐分支对齐。 */
void uiFormatDuration(uint32_t sec, char* out, size_t outSz) {
  if (sec == 0) { out[0] = '\0'; return; }
  if (sec < 60) { snprintf(out, outSz, "%us", (unsigned)sec); return; }
  uint32_t m = sec / 60, s = sec % 60;
  if (m < 60) {
    if (s) snprintf(out, outSz, "%um %02us", (unsigned)m, (unsigned)s);
    else   snprintf(out, outSz, "%um", (unsigned)m);
    return;
  }
  uint32_t h = m / 60;
  snprintf(out, outSz, "%uh %02um", (unsigned)h, (unsigned)(m % 60));
}

/**
 * 单行【硬截断】，不加省略号。对应模拟器的 clip()。
 *
 * 原实现截断后补 "..."（三个半角点，比全角 … 还宽）。在 320px 宽的屏上
 * 这是纯亏本买卖：省略号自己要占掉约一个半角字符的宽度，却只传达
 * 「后面还有」这一点信息 —— 而文字戛然而止本身就说明了这件事。
 * 实测「了解Agent到Server到...」去掉省略号后正好能多显示一个汉字。
 *
 * ⚠️ 调用前必须先 setTextFont()，否则 textWidth() 用的是上一次的字体。
 */
static void clipText(TFT_eSPI& tft, const char* src, int16_t maxW,
                     char* out, size_t outSz) {
  if (!src || !*src) { out[0] = '\0'; return; }
  strncpy(out, src, outSz - 1);
  out[outSz - 1] = '\0';
  if (tft.textWidth(out) <= maxW) return;

  // 逐字砍到放得下为止。保底留 1 个字符，避免 maxW 极小时返回空串——
  // 宁可轻微溢出一个字，也不要显示成空白（空白会被当成"没数据"）。
  //
  // ⚠️ 必须按【UTF-8 字符】退，不能按字节退。
  //    原实现是 out[--len] = '\0'，一个汉字占 3 字节，从中间劈开会留下
  //    半个非法序列，渲染成豆腐块或乱码。之前中文根本画不出来所以看不见，
  //    上了 VLW 中文字体后这个 bug 会立刻暴露。
  //    UTF-8 续字节的高 2 位固定是 10xxxxxx，据此回退到字符边界。
  size_t len = strlen(out);
  while (len > 0) {
    do { len--; } while (len > 0 && (out[len] & 0xC0) == 0x80);
    if (len == 0) return;          // 只剩一个字符也放不下，保留它
    out[len] = '\0';
    if (tft.textWidth(out) <= maxW) return;
  }
}

bool uiHitTest(const HitBox& b, int16_t x, int16_t y) {
  return b.valid && x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h;
}

/* ============================================================
 * agent 图标
 *
 * 模拟器用 Canvas 路径画矢量图形。这里用 TFT_eSPI 的圆/椭圆图元还原。
 *
 * 为什么是手绘几何图形而不是贴图（docs/API.md §4 的原话）：
 *   ESP32 端没有 emoji 字体；PNG 贴图占 flash 且缩放后糊。
 *   手绘图元在任意尺寸下都锐利，且改色只是换个参数。
 * ============================================================ */

/**
 * Claude —— 【放射星芒】：中心小圆 + n 根向外射的针。
 *
 * ⚠️ 这里原先画的是【Codex 的配方】（中心圆 + 六个环绕的实心圆），
 *    与模拟器和 docs/API.md §4.1 规定的放射星不符 —— 属于移植偏差，
 *    现一并修正。星芒必须是「放射」形态，否则与 Codex 环区分不开。
 */
static void iconClaude(TFT_eSPI& tft, int16_t cx, int16_t cy, int16_t r, uint16_t c) {
  const int n = 8;
  const float rIn  = r * 0.30f;   // 针的起点（中心圆边缘）
  const float rOut = r * 0.98f;   // 针的终点（外接圆）
  for (int i = 0; i < n; i++) {
    float a = (2.0f * PI * i) / n - PI / 2.0f;
    tft.drawLine((int16_t)(cx + cosf(a) * rIn),  (int16_t)(cy + sinf(a) * rIn),
                 (int16_t)(cx + cosf(a) * rOut), (int16_t)(cy + sinf(a) * rOut), c);
  }
  tft.fillCircle(cx, cy, (int16_t)(r * 0.30f), c);
}

/**
 * Codex —— 终端提示符「>_」。
 *
 * 三个图标里【唯一带语义】的一个：星芒、猫爪都要靠记忆映射到 agent，
 * 而 ">_" 一眼就是命令行，不需要学习成本。
 *
 * ⚠️ 演进过程有两次反转，别照着任何一版旧注释改回去：
 *  1. 最早是「中心实心圆 + 六个实心圆凸起」的云朵，还特意填满中心
 *     「避免镂空」—— 恰好把 OpenAI logo 最关键的特征（孔）去掉了。
 *     去掉品牌色后它塌成一个灰球，与未知 agent 的兜底点无法区分。
 *  2. 随后改为描边的空心六边环（还原 logo 的 hexagonal knot 结构）。
 *     结构对了，但【1× 实际尺寸下中心孔糊死】，仍然退化成一个小圆圈。
 *
 * 曾以「8px 下只会糊成噪点」为由否决过 ">_"，那个判断的前提是它要
 * 内嵌在六边环【中心的一小块】里。让它【独占整个图标区】后可用面积
 * 大三四倍，1× 下实测 ">" 与 "_" 都能分辨 —— 前提变了，结论随之推翻。
 *
 * ⚠️ 已知代价：">_" 是两笔细线，视觉重量明显轻于放射星芒和实心猫爪，
 *    一列卡片往下扫时可能偏"空"。若上机后觉得太弱，优先加粗线宽
 *    （本函数里改用 drawWideLine 或叠画一道偏移 1px 的线），而不是改回几何图形。
 *
 * 模拟器用 Canvas 描边，线宽 r*0.28 在整数像素下只能取 1px，
 * 因此这里直接用单像素 drawLine，三条线比六边环还简单。
 */
static void iconCodex(TFT_eSPI& tft, int16_t cx, int16_t cy, int16_t r, uint16_t c) {
  // 「>」—— 占左侧约 55% 宽度，垂直略偏上，给下划线让位
  const int16_t gx = (int16_t)(cx - r * 0.75f);
  const int16_t gy = (int16_t)(cy - r * 0.05f);
  const float   gs = r * 0.52f;
  const int16_t gxTip = (int16_t)(gx + gs * 0.95f);
  tft.drawLine(gx, (int16_t)(gy - gs), gxTip, gy, c);
  tft.drawLine(gxTip, gy, gx, (int16_t)(gy + gs), c);

  // 「_」—— 占右侧，压在基线位置。
  //
  // ⚠️ 右端取 0.70r 而不是 0.95r：下划线与状态词在【同一水平线】上，
  //    伸得太长会与首字母连成一体，读成 ">_BUSY" 这一个词。
  //    猫爪/星芒是团块状所以没这个问题，水平笔画特有。
  const int16_t uy = (int16_t)(cy + r * 0.62f);
  tft.drawLine((int16_t)(cx + r * 0.12f), uy, (int16_t)(cx + r * 0.70f), uy, c);
}

/**
 * Pi —— π：顶横 + 左竖 + 右竖带向左小脚。
 * 字母 π 本身就是 logo 级符号，10px 下比抽象形态好认；
 * 与模拟器 iconPi（server/public/index.html）严格同参数。
 * 与 codex 的 ">_" 一样是细线条，视觉重量一致。
 */
static void iconPi(TFT_eSPI& tft, int16_t cx, int16_t cy, int16_t r, uint16_t c) {
  const int16_t ty = (int16_t)(cy - r * 0.72f);
  // 顶横 —— 全宽，π 的最标志性一笔
  tft.drawLine((int16_t)(cx - r * 0.85f), ty, (int16_t)(cx + r * 0.85f), ty, c);
  // 左竖
  const int16_t lx = (int16_t)(cx - r * 0.62f);
  tft.drawLine(lx, ty, lx, (int16_t)(cy + r * 0.80f), c);
  // 右竖 + 底部向左的小脚（真正的 π 腿带钩）
  const int16_t rx = (int16_t)(cx + r * 0.62f);
  const int16_t by = (int16_t)(cy + r * 0.80f);
  tft.drawLine(rx, ty, rx, by, c);
  tft.drawLine(rx, by, (int16_t)(cx + r * 0.28f), by, c);
}

/** WorkBuddy —— 几何 WB，线段坐标与模拟器 iconWorkbuddy 一致，以 r=11 为基准。 */
static void iconWorkbuddy(TFT_eSPI& tft, int16_t cx, int16_t cy, int16_t r, uint16_t c) {
  const float S = (float)r / 11.0f;
  static const int8_t lines[][4] = {
    {-9, -6, -7, 6}, {-7, 6, -5, 0}, {-5, 0, -3, 6}, {-3, 6, -1, -6},
    {2, -6, 2, 6},
    {2, -6, 7, -6}, {7, -6, 9, -3}, {9, -3, 7, 0}, {7, 0, 2, 0},
    {7, 0, 9, 3}, {9, 3, 7, 6}, {7, 6, 2, 6},
  };
  for (const auto& line : lines) {
    tft.drawLine((int16_t)(cx + line[0] * S), (int16_t)(cy + line[1] * S),
                 (int16_t)(cx + line[2] * S), (int16_t)(cy + line[3] * S), c);
  }
}

/**
 * 椭圆填充的薄封装。
 *
 * TFT_eSPI 2.5.x 有 fillEllipse，但不同版本/分支不保证。
 * 在 iconR 只有 5px 的尺度下，椭圆和圆的视觉差别几乎看不出来，
 * 所以回退到 fillCircle（取长短半轴均值）完全可接受。
 *
 * 若首次编译报 fillEllipse 未定义，把下面的 0 改成 1 即可。
 */
#define UI_NO_FILL_ELLIPSE 0

static inline void fillEllipseCompat(TFT_eSPI& tft, int16_t x, int16_t y,
                                     int16_t rx, int16_t ry, uint16_t c) {
  if (rx < 1) rx = 1;
  if (ry < 1) ry = 1;
#if UI_NO_FILL_ELLIPSE
  tft.fillCircle(x, y, (int16_t)((rx + ry) / 2), c);
#else
  tft.fillEllipse(x, y, rx, ry, c);
#endif
}

/**
 * 图标统一用暗灰 PAL.agIcon，【不再用品牌色】。
 *
 * 旧方案给每个 agent 一个饱和品牌色，意图是让「哪个 agent」与「什么状态」
 * 成为两条独立视觉通道。方向没错，但两条通道给了【同等视觉权重】，结果是抢焦点：
 * 品牌绿与 BUSY 绿近乎同一色相，同一张卡上读起来像「同一件事说了两遍」；
 * 绿图标遇上黄状态词更糟，真正要紧的 WAITING 反而被削弱；
 * 暖色品牌色又和 ERROR 红同属邻近色相，同样互扰。
 *
 * 根本原因是三个信息的优先级并不平等：状态 > 是哪个会话 > 哪个 agent。
 * 看到 WAITING 就该去处理，不会因为它是 Claude 还是 Codex 而改变行为。
 */
static void drawAgentIcon(TFT_eSPI& tft, const char* agent,
                          int16_t cx, int16_t cy, int16_t r) {
  if (agent && !strcmp(agent, "claude"))  { iconClaude (tft, cx, cy, r, PAL.agIcon); return; }
  if (agent && !strcmp(agent, "codex"))   { iconCodex  (tft, cx, cy, r, PAL.agIcon); return; }
  if (agent && !strcmp(agent, "pi"))      { iconPi     (tft, cx, cy, r, PAL.agIcon); return; }
  if (agent && !strcmp(agent, "workbuddy")) { iconWorkbuddy(tft, cx, cy, r, PAL.agIcon); return; }
  // 未知 agent 回退到实心点，绝不留空
  tft.fillCircle(cx, cy, (int16_t)(r * 0.55f), PAL.agIcon);
}

/* ============================================================
 * 卡片
 * ============================================================ */

/**
 * 画一个 session 卡片。三行：
 *   会话标题（【独占整行】）/ ◆ STATE + 时长 / 项目名（ERROR 时为错误摘要）
 *
 * y 比例 0.20 / 0.50 / 0.80 与模拟器 drawCell 完全一致。
 * 原为 0.26/0.54/0.80，副作用是上下不对称：74px 高的卡片上首行上方空 ~13px、
 * 末行下方只空 ~9px，整块内容偏下。现在上下各约 9px 对称。
 */
/**
 * ⚠️ 画进 Sprite，坐标是【Sprite 内部相对坐标】（左上角为 0,0），
 *    不是屏幕绝对坐标。定位由调用方的 pushSprite(x, y) 负责。
 *
 *    这样改的好处是本函数不再关心自己被画在哪一格 ——
 *    以后加删元素直接在这里画，不用管脏检查、不用管擦除残影，
 *    因为每次都是从 fillSprite 的干净背景开始重画整块。
 */
static void drawCell(TFT_eSprite& tft, const Session& s,
                     int16_t w, int16_t h) {
  const int16_t x = 0, y = 0;          // Sprite 内部原点
  const int16_t pad    = L::cellPad;
  const int16_t innerW = w - pad * 2;
  const int16_t y1 = y + (int16_t)(h * 0.20f);
  const int16_t y2 = y + (int16_t)(h * 0.50f);
  const int16_t y3 = y + (int16_t)(h * 0.80f);

  char buf[96];

  // ── 第一行：会话标题，【独占整行】，从卡片左内边界起画 ──
  //
  // ⚠️ agent 图标曾经画在这里（标题前），已移到第二行状态词前，原因有二：
  //  1. 行首那段固定开销（cellPad + 图标直径 + 间隙）与卡片宽度无关，
  //     压边距怎么压都绕不过去；挪走后标题可用宽变大，且左边界与下两行对齐。
  //  2. 图标与状态词都是彩色时会抢焦点（详见 drawAgentIcon 的说明）。
  //
  // 放在第二行而不是右下角，是因为第二行长度【可控】（状态词 + 时长），
  // 永远不会与文字撞车；第三行在 ERROR 时是长度不可控的错误摘要。
  // ⚠️ 无标题时回退到 "Untitled"，【不】回退到项目名：项目名在第三行
  // 无条件常驻，主行再显示一次纯属重复，等于白白浪费掉整行。
  // "Untitled" 至少传达了"标题尚未解析出来"这个状态本身。（模拟器同逻辑）
  //
  // 纯 ASCII，不依赖单独烧录的中文字体——字体没烧时也能正常显示。
  const char* head = s.title[0] ? s.title : "Untitled";
  const int16_t tx      = x + pad;
  const int16_t nameMax = innerW;

  tft.setTextDatum(ML_DATUM);
  useFont(tft, F_TITLE, g_cellHasVlw);
  tft.setTextColor(PAL.fgProj, PAL.bg);
  clipText(tft, head, nameMax, buf, sizeof(buf));
  tft.drawString(buf, tx, y1);

  // ── 第二行：agent 图标 + 状态词（左）+ 时长（右）──
  const int16_t iconCX = x + pad + L::iconR;
  drawAgentIcon(tft, s.agent, iconCX, y2, L::iconR);

  // 右侧一整串「时长|用量」，例：`22s|204k`。
  //
  // ⚠️ 用量只有分子没有分母。三个数据源里只有 Codex
  //    自报窗口大小，Claude 的 transcript 里【没有】——要显示分母就得
  //    硬编码「模型名 → 窗口」表，新模型一出就静默显示错误的分母。
  //    何况这一行也放不下 `59m 59s|117k/1004k`。（模拟器同逻辑）
  //
  // ⚠️ 竖线两侧【不加空格】。等宽字体下 " | " 比 "|" 宽 2 个字符，
  //    实测 150 种组合里有 22 种会把状态词挤到被 clip（WAITING +
  //    长时长 + 4 位数用量，最坏差 11px）；去掉空格后 0 种越界。
  //
  // 拼成一个字符串右对齐画，而不是分两次绘制：分开画要各自算坐标、
  // 手动凑间距，且时长跳秒时用量会跟着左右抖动。
  char dbuf[16];
  uiFormatDuration(s.sinceSec, dbuf, sizeof(dbuf));

  char meta[28];
  if (s.tokens >= 0) {
    // 四舍五入到 k，与模拟器的 Math.round(tokens/1000) 一致。
    const long kv = ((long)s.tokens + 500) / 1000;
    if (dbuf[0]) snprintf(meta, sizeof(meta), "%s|%ldk", dbuf, kv);
    else         snprintf(meta, sizeof(meta), "%ldk", kv);
  } else {
    // 没有用量时只画时长，【不】画孤零零的竖线。
    snprintf(meta, sizeof(meta), "%s", dbuf);
  }

  int16_t metaW = 0;
  if (meta[0]) {
    useFont(tft, F_SUB, g_cellHasVlw);
    tft.setTextDatum(MR_DATUM);
    tft.setTextColor(PAL.fgDim, PAL.bg);
    tft.drawString(meta, x + w - pad, y2);
    metaW = tft.textWidth(meta);
  }
  useFont(tft, F_STATE, g_cellHasVlw);
  tft.setTextDatum(ML_DATUM);
  tft.setTextColor(uiStateColor(s.state), PAL.bg);
  // 状态词从图标右侧起画；可用宽度要扣掉图标区和右侧那一整串
  const int16_t stX   = iconCX + L::iconR + L::iconGap;
  int16_t       stMax = (x + w - pad) - stX - metaW - 6;
  clipText(tft, uiStateName(s.state), stMax < 0 ? 0 : stMax, buf, sizeof(buf));
  tft.drawString(buf, stX, y2);

  // ── 第三行：项目名/错误摘要（左）+ 来源设备名（右）──
  // 「错在哪」比「在哪个仓库」更值得占这个位置（模拟器同逻辑）。
  // 设备名（字段 dv）右对齐放同行右端，dim 色；只在非空时出现，上限约
  // innerW*0.42，超出按宽度 clip；出现时项目名可用宽度扣掉设备占的份额
  // + 6px 间隙，两者不重叠。单机无 device 时项目名占满整行，跟之前一致。
  // （与模拟器 drawCell 第三行同逻辑；两边都不画前缀，保持一致）
  useFont(tft, F_SUB, g_cellHasVlw);
  tft.setTextColor(PAL.fgDim, PAL.bg);

  int16_t devW = 0;
  if (s.device[0]) {
    const int16_t devMax = (int16_t)(innerW * 0.42f);
    tft.setTextDatum(MR_DATUM);
    clipText(tft, s.device, devMax < 0 ? 0 : devMax, buf, sizeof(buf));
    tft.drawString(buf, x + w - pad, y3);
    devW = tft.textWidth(buf);
  }

  const char* sub = (s.state == ST_ERROR && s.detail[0]) ? s.detail : s.project;
  if (sub && *sub) {
    tft.setTextDatum(ML_DATUM);
    int16_t subMax = innerW - devW - (devW ? 6 : 0);
    clipText(tft, sub, subMax < 0 ? 0 : subMax, buf, sizeof(buf));
    tft.drawString(buf, x + pad, y3);
  }
}

/** 实心三角箭头。dx 为正朝右、为负朝左。画进底栏 Sprite。 */
static void tri(TFT_eSprite& tft, int16_t cx, int16_t cy,
                int16_t dx, int16_t dy, uint16_t color) {
  tft.fillTriangle(cx + dx, cy, cx - dx, cy - dy, cx - dx, cy + dy, color);
}

/* ============================================================
 * 主绘制
 * ============================================================ */

/* ------------------------------------------------------------
 * 脏检查（省掉不必要的重绘）
 *
 * ★ 与 Sprite 是【两件事】，别混为一谈：
 *     Sprite   解决「画的过程可见」-> 画了也不闪
 *     脏检查   解决「根本不用画」  -> 连 push 都省了
 *   两者正交，叠加使用。
 *
 * ★ 粒度【刻意停在「一个格子 / 一条底栏」这一级】，不下沉到单个元素。
 *   下沉到元素（标题一个签名、时长一个签名……）确实能再省一点带宽，
 *   但代价是【每加一个 UI 元素都要同步加一条签名】，
 *   漏加的现象是「该元素永远不刷新」—— 这种 bug 极其隐蔽。
 *   停在块级则最坏只是「多推一次 45KB」，push 一次约 1~2ms，无所谓。
 *
 * 用廉价散列代替深比较，够用且不占内存。
 * ------------------------------------------------------------ */
struct CellSig {
  uint8_t  state;
  uint32_t sinceSec;
  uint16_t titleHash;
  uint16_t subHash;
  // ⚠️ agent 必须参与签名：图标画在卡片内，若同一 session 的 agent 变了
  //    而其他字段没变，漏掉这一项会导致图标停留在旧形状不重绘。
  //    （图标去色后只剩形状区分身份，画错形状 = 显示成另一个 agent。）
  uint16_t agentHash;
  // ⚠️ tokens 必须参与签名：它画在第二行，若只有它变了而其他字段没变
  //    （典型场景：会话 IDLE 着不动，但用户在别处继续对话把用量顶上去），
  //    漏掉这一项会让屏幕上的数字【永久停在旧值】，直到别的字段碰巧变化。
  //    注意不能指望 sinceSec 兜底 —— IDLE 态下它每秒都在变没错，但那
  //    恰恰说明每秒都在重绘，一旦将来给 IDLE 加上"不刷秒"的优化，
  //    这个漏洞就会立刻暴露出来。
  int32_t  tokens;
  bool     occupied;
};
/**
 * 底栏签名。
 *
 * ★ 时钟【只放 hh*60+mm，不放秒】—— 这一条就是"右下角每秒闪"的解药。
 *   底栏一分钟才真正变一次，之前却被 1Hz 的定时重绘全擦重画了 60 次。
 *
 * ★ fresh.text 不参与签名，只放 label：
 *   ok 态下 text 是空串（见 net.cpp），而非 ok 态下 text 里的
 *   "updated 37s ago" 每秒都在变。若纳入签名，底栏又会退回每秒重绘。
 *   label（ok/stale/offline/no data/auth failed）才是真正要传达的语义。
 *
 *   ⚠️ 代价说明：离线时底栏那行 "last Xs ago" 的秒数不再逐秒跳，
 *      只在 label 切换时更新。这是【故意的】——秒级精度对"已经离线了"
 *      这个判断没有任何帮助，不值得为它每秒闪一次。
 */
struct FooterSig {
  bool     ok;
  uint16_t labelHash;
  int16_t  clockMin;     // hh*60+mm；未对时为 -1
  int8_t   page, pages;
  bool     valid;
};

static CellSig   g_prevCell[CELLS];
static FooterSig g_prevFoot = {};
static int      g_prevPage  = -1;
static bool     g_prevEmpty = false;
static bool     g_forceFull = true;   // 首帧强制全画

/** 极简字符串散列，只用来判"变没变"，不要求抗碰撞。 */
static uint16_t hashStr(const char* s) {
  uint16_t h = 0;
  if (!s) return 0;
  while (*s) h = (uint16_t)(h * 31u + (uint8_t)*s++);
  return h;
}

void uiForceFullRedraw() { g_forceFull = true; }

/**
 * 底栏：新鲜度 + 翻页 + 时钟。整条画进 sprFoot 再一次性推。
 *
 * 新鲜度是安全项：设备断网时画面会冻结在最后一帧，
 * 若不显示"多久之前的数据"，用户会把陈旧画面当成实时状态。
 *
 * ⚠️ 所有坐标都是【Sprite 内相对坐标】，y 原点在底栏顶边。
 *    但 hitPageXxx 命中盒必须存【屏幕绝对坐标】（触摸拿到的是屏幕坐标），
 *    所以那里要手动加回 L::footerY —— 这是本函数唯一需要小心的地方。
 */
static void drawFooterIfDirty(const ScreenModel& m, bool full) {
  // ── 脏检查：没变就连 push 都省了 ──
  FooterSig sig;
  sig.ok        = m.fresh.ok;
  sig.labelHash = hashStr(m.fresh.label);
  sig.clockMin  = m.clockValid ? (int16_t)(m.hh * 60 + m.mm) : (int16_t)-1;
  sig.page      = (int8_t)m.page;
  sig.pages     = (int8_t)m.pages;
  sig.valid     = true;

  const FooterSig& p = g_prevFoot;
  const bool same = p.valid && p.ok == sig.ok && p.labelHash == sig.labelHash &&
                    p.clockMin == sig.clockMin && p.page == sig.page &&
                    p.pages == sig.pages;
  // ⚠️ 即使内容没变，命中盒也不能跳过设置：uiDraw 每帧都会被调用，
  //    而命中盒是 static 全局量，上一帧已经写好了，这里直接 return 是安全的。
  //    （翻页会改 page -> 签名变 -> 必然重画并重设命中盒。）
  if (same && !full) return;
  g_prevFoot = sig;

  TFT_eSprite& spr = *sprFootP;
  spr.fillSprite(PAL.bg);

  // 顶边分隔线（Sprite 内 y=0）
  spr.drawFastHLine(0, 0, SCR_W, PAL.rule);
  const int16_t fy = L::footerH / 2;

  // 底栏【没有 VLW】，固定走内置点阵字体 -> hasVlw 传 false。
  char buf[96];
  useFont(spr, F_FOOT, false);
  spr.setTextDatum(ML_DATUM);
  if (m.fresh.ok) {
    // ⚠️ 画 label 而不是写死 "ok" —— ok 态的 label 现在带通道后缀
    //    （"ok . usb" / "ok . wifi"，见 net.cpp netFillModel）。
    //    写死的话通道信息永远显示不出来。
    spr.setTextColor(PAL.okGreen, PAL.bg);
    snprintf(buf, sizeof(buf), "* %s", m.fresh.label);
    spr.drawString(buf, L::footPadX, fy);
  } else {
    spr.setTextColor(PAL.stale, PAL.bg);
    snprintf(buf, sizeof(buf), "! %s", m.fresh.label);
    spr.drawString(buf, L::footPadX, fy);
  }

  // 时钟（底栏右侧）
  //
  // ⚠️ 未对上 NTP 时画 "--:--" 而不是假时间。ESP32 没有电池供电的 RTC，
  //    没对时的话拿到的只是开机时长，显示成 "02:15" 会被当成凌晨两点。
  //    宁可明确显示"不知道"，也不给错误信息。
  char clk[8];
  if (m.clockValid) snprintf(clk, sizeof(clk), "%02d:%02d", m.hh, m.mm);
  else              snprintf(clk, sizeof(clk), "--:--");

  useFont(spr, F_CLOCK, false);
  spr.setTextDatum(MR_DATUM);
  spr.setTextColor(m.clockValid ? PAL.fgDim : PAL.ruleDim, PAL.bg);
  spr.drawString(clk, SCR_W - L::footPadX, fy);
  const int16_t clockW = spr.textWidth(clk);

  // ── 翻页「◀ 1/3 ▶」──
  // ⚠️ 单页时整块不画——只有一页却显示「1/1」和两个灰箭头纯属噪音。
  hitPagePrev.valid = false;
  hitPageNext.valid = false;

  useFont(spr, F_FOOT, false);
  spr.setTextDatum(MC_DATUM);

  if (m.pages > 1) {
    char label[12];
    snprintf(label, sizeof(label), "%d/%d", m.page + 1, m.pages);
    const int16_t lw = spr.textWidth(label);
    spr.setTextColor(PAL.fgDim, PAL.bg);
    spr.drawString(label, SCR_W / 2, fy);

    const bool canPrev = m.page > 0;
    const bool canNext = m.page < m.pages - 1;
    const int16_t armGap = 9;
    const int16_t ax = 4, ay = 4;
    const int16_t lx = SCR_W / 2 - lw / 2 - armGap;
    const int16_t rx = SCR_W / 2 + lw / 2 + armGap;

    // 到头的箭头压暗但不隐藏——位置恒定，避免翻到边界时按钮跳动
    tri(spr, lx, fy, (int16_t)-ax, ay, canPrev ? PAL.fgProj : PAL.ruleDim);
    tri(spr, rx, fy, ax,           ay, canNext ? PAL.fgProj : PAL.ruleDim);

    // 触摸命中区放大到 ~28px 见方——电阻屏 + 手指精度有限，
    // 按图形实际大小（8px）做命中区几乎点不中。
    //
    // ⚠️ 这里的 y 必须换算回【屏幕绝对坐标】：fy 是 Sprite 内坐标，
    //    而 getTouch() 给的是屏幕坐标。漏加 footerY 的现象是
    //    "点底栏没反应、点屏幕中间反而翻页"。
    const int16_t hr = 14;
    const int16_t fyAbs = L::footerY + fy;
    if (canPrev) hitPagePrev = { (int16_t)(lx - hr), (int16_t)(fyAbs - hr),
                                 (int16_t)(hr * 2), (int16_t)(hr * 2), true };
    if (canNext) hitPageNext = { (int16_t)(rx - hr), (int16_t)(fyAbs - hr),
                                 (int16_t)(hr * 2), (int16_t)(hr * 2), true };
  } else if (!m.fresh.ok) {
    spr.setTextColor(PAL.stale, PAL.bg);
    int16_t maxW = SCR_W - L::footPadX * 2 - clockW * 2 - 20;
    clipText(spr, m.fresh.text, maxW < 0 ? 0 : maxW, buf, sizeof(buf));
    spr.drawString(buf, SCR_W / 2, fy);
  }

  spr.pushSprite(0, L::footerY);
}

void uiDraw(TFT_eSPI& tft, const ScreenModel& m) {
  // 翻页或空↔非空切换时，整屏语义都变了，直接全画
  const int  start0    = m.page * CELLS;
  int        shown0    = m.count - start0;
  if (shown0 < 0) shown0 = 0;
  if (shown0 > CELLS) shown0 = CELLS;
  const bool nowEmpty  = (shown0 == 0);

  if (m.page != g_prevPage || nowEmpty != g_prevEmpty) g_forceFull = true;

  const bool full = g_forceFull;
  if (full) {
    tft.fillScreen(PAL.bg);
    for (auto& c : g_prevCell) c = CellSig{};
  }
  g_prevPage  = m.page;
  g_prevEmpty = nowEmpty;
  g_forceFull = false;

  const int start = m.page * CELLS;
  int shown = m.count - start;
  if (shown < 0) shown = 0;
  if (shown > CELLS) shown = CELLS;

  if (shown == 0) {
    // 空态：不画 6 个空格子，那样像坏了。给一句明确的话。
    //
    // ⚠️ 只在 full 时画。这行字是【静态】的，而 uiDraw 每秒都会被调用
    //    （主循环要让底栏时钟走字）—— 不加这个判断就会每秒在同一位置
    //    重画一次，又变成一个新的闪烁源。
    //    空↔非空切换时上面已置 g_forceFull，所以进入空态必然画得到。
    if (full) {
      // 直接画在 tft 上，【没有 VLW】-> hasVlw 传 false。
      // 这句是纯 ASCII，内置字体能正常显示。
      useFont(tft, F_TITLE, false);
      tft.setTextDatum(MC_DATUM);
      tft.setTextColor(PAL.empty, PAL.bg);
      tft.drawString("no active sessions", SCR_W / 2, L::bodyH / 2);
    }
  } else {
    // 本帧是否推过任何格子 —— 决定要不要补画被 Sprite 覆盖掉的横线。
    bool pushedAny = false;

    for (int i = 0; i < shown; i++) {
      const Session& s = m.sessions[start + i];
      const int c = i % GRID_COLS;
      const int r = i / GRID_COLS;
      const int16_t x = L::padX + c * (L::colW + L::gap);
      const int16_t y = r * L::rowH;

      // 脏检查：这一格与上一帧相比有没有变化
      const char* sub = (s.state == ST_ERROR && s.detail[0]) ? s.detail : s.project;
      CellSig sig;
      sig.state     = (uint8_t)s.state;
      sig.sinceSec  = s.sinceSec;
      // ⚠️ 必须与上面 drawCell 的 head 回退【完全一致】，否则脏检查会
      // 拿一个没画出来的字符串算哈希：标题从缺失变为解析成功时，若这里
      // 仍按项目名算，哈希不变 → 判定"没变"跳过重绘 → 屏幕永远停在
      // Untitled，直到别的字段（如 sinceSec）碰巧变化才被动刷新。
      sig.titleHash = hashStr(s.title[0] ? s.title : "Untitled");
      sig.subHash   = hashStr(sub);
      sig.agentHash = hashStr(s.agent);
      sig.tokens    = s.tokens;
      sig.occupied  = true;

      const CellSig& prev = g_prevCell[i];
      if (!full && prev.occupied &&
          prev.state == sig.state && prev.sinceSec == sig.sinceSec &&
          prev.titleHash == sig.titleHash && prev.subHash == sig.subHash &&
          prev.agentHash == sig.agentHash && prev.tokens == sig.tokens) {
        continue;   // 没变，跳过 —— 这是消闪烁的关键
      }

      // 变了：在 Sprite 里从干净背景重画整格，再一次性推到屏幕。
      //
      // ⚠️ 这里【不再】先 fillRect 擦屏幕 —— 那正是"6 块分别闪"的成因：
      //    擦完到画完之间隔着几十次 SPI 事务，那段时间格子是黑的。
      //    现在抹黑发生在 RAM 里（fillSprite），屏幕上看不到中间态。
      sprCellP->fillSprite(PAL.bg);
      drawCell(*sprCellP, s, L::colW, L::rowH);
      sprCellP->pushSprite(x, y);
      pushedAny = true;
      g_prevCell[i] = sig;
    }
    // 本页没占满时，把尾部槽位标记为空，避免翻回来时误判"没变"
    for (int i = shown; i < CELLS; i++) g_prevCell[i] = CellSig{};

    // ── 网格分隔线 ──
    // ⚠️ 只画到有卡片的地方为止。最后一页往往不满 6 格，
    //    若无条件画满，空白区会悬着没有内容的线，看起来像渲染残留。
    //
    // ⚠️ 【必须在 pushSprite 之后画，且只要推过格子就得补画】。
    //    横线在 y = r*rowH，而第 r 行格子的 Sprite 占 y ∈ [r*rowH, r*rowH+rowH)
    //    —— 横线正好落在格子 Sprite 的【顶边第一行像素】上，
    //    push 下去就把线覆盖掉了。
    //
    //    旧代码可以只在 full 时画，是因为当时用 fillRect(x, y+1, ...) 擦格子，
    //    刻意跳过了第一行像素来保住横线；改用 Sprite 后没有这个余地
    //    （Sprite 是整块覆盖），所以改成"推过格子就补画"。
    //    竖线 x=240 落在两列的间隙里（col0 到 236、col1 从 243 起），
    //    不会被覆盖，但一起画开销可以忽略。
    if (full || pushedAny) {
      const int usedRows = (shown + GRID_COLS - 1) / GRID_COLS;

      const int16_t sepX    = L::padX + L::colW + L::gap / 2;
      const int16_t vTop    = 4;
      int16_t vBottom = usedRows * L::rowH - 4;
      if (vBottom > L::bodyH - 4) vBottom = L::bodyH - 4;
      if (vBottom > vTop) tft.drawFastVLine(sepX, vTop, vBottom - vTop, PAL.rule);

      // ⚠️ 横线用 hInset 而【不用 padX】做端点，理由见 L::hInset 的说明。
      for (int r = 1; r < usedRows; r++) {
        tft.drawFastHLine(L::hInset, r * L::rowH, SCR_W - L::hInset * 2, PAL.rule);
      }
    }
  }

  /* ---------- 底栏 ---------- */
  drawFooterIfDirty(m, full);
}
