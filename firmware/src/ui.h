/**
 * ui.h —— 屏幕绘制层
 *
 * ★ 本文件是 server/public/index.html（Web 模拟器）的移植。
 *   docs/API.md §4 明确规定：**渲染规则以模拟器为准**。
 *   所以这里的所有颜色、坐标比例、字号倍率都是从模拟器逐个抄过来的，
 *   不是重新设计的。改动前请先改模拟器并对照，否则两边会漂移。
 *
 * 布局（480x320 横屏，无标题栏）：
 *
 *   ┌────────────────────┬────────────────────┐
 *   │ ◆ 会话标题          │ ◆ 会话标题          │  ← y = h*0.26
 *   │ STATE        12m   │ STATE         3s   │  ← y = h*0.54
 *   │ project-name       │ project-name       │  ← y = h*0.80
 *   ├────────────────────┼────────────────────┤   2 列 x 3 行 = 6 格
 *   │ ...                │ ...                │
 *   ├────────────────────┼────────────────────┤
 *   │ ...                │ ...                │
 *   ├─────────────────────────────────────────┤
 *   │ ● ok · usb  ◀ 1/3 ▶              14:32  │  ← 底栏 18px
 *   └─────────────────────────────────────────┘
 */

#pragma once
#include <Arduino.h>
#include <TFT_eSPI.h>

// ── 屏幕尺寸（横屏）───────────────────────────────────────────────
//
// ESP32-035 是 3.5" 屏，竖屏原生 320x480，setRotation(1) 后为 480x320。
// 硬件实测结论见 firmware/HARDWARE.md。
//
// ★ ui.cpp 里的所有布局常量（colW / rowH / bodyH / footerY）都是从这两个
//   值推导的，改这里布局会自动跟随，不需要逐个改坐标。
static constexpr int16_t SCR_W = 480;
static constexpr int16_t SCR_H = 320;

/** 每屏格子数（2 列 x 3 行）。与服务端 MAX_SESSIONS=18 = 3 页 x 6 格对应。 */
static constexpr int CELLS = 6;
static constexpr int GRID_COLS = 2;
static constexpr int GRID_ROWS = 3;

// ── 颜色 ───────────────────────────────────────────────────────────
// ⚠️ 全部照抄模拟器的 COLOR/BG/FG_* 常量（index.html 第 162~179 行）。
//    TFT_eSPI 用 RGB565，这里用 tft.color565() 在运行时换算，
//    避免手算 16 进制出错——手算错了屏幕上很难看出是哪一位错。
struct Palette {
  uint16_t bg;        // #000000
  uint16_t fg;        // #ffffff
  uint16_t fgDim;     // #8a8a8a  次要文字（时长、项目名）
  uint16_t fgProj;    // #5b9dd9  会话标题（亮蓝）
  uint16_t rule;      // #1e1e1e  分隔线
  uint16_t ruleDim;   // #3a3a3a  失活箭头
  uint16_t stale;     // #ff9100  数据陈旧告警
  uint16_t empty;     // #4a4a4a  空态文字

  uint16_t busy;      // #00c853
  uint16_t waiting;   // #ffd600
  uint16_t error;     // #ff1744
  uint16_t idle;      // #666666
  uint16_t offline;   // #333333

  uint16_t okGreen;   // #4f7a4f  底栏 "● ok · usb"

  // agent 图标色 —— 统一暗灰，【不分 agent、不再用品牌色】。
  //
  // 原为每个 agent 一个饱和品牌色，已废弃：它们与状态色抢焦点
  // （品牌绿 vs BUSY 绿几乎同色相，暖色品牌色 vs ERROR 红又同属邻近色相）。
  // agent 身份的优先级低于状态，不该用饱和色去争。
  // 现在靠【形状】区分，详见 ui.cpp 的 drawAgentIcon 与模拟器 AGENT_ICON_COLOR。
  uint16_t agIcon;    // #7a7a7a
};

extern Palette PAL;

/** 初始化调色板。必须在 tft.init() 之后调用。 */
void uiInitPalette(TFT_eSPI& tft);

/**
 * 探测 LittleFS 上的中文字体 /cn16.vlw 是否可用。
 * 必须在 tft.init() 之后、uiInitSprites() 之前调用。
 *
 * 内置点阵字体只有 ASCII，中文会整个丢字（实机上「Esp32硬件使用」显示成
 * "Esp32"）。字体 1822KB 放不进 app 分区，故独立烧到 LittleFS：
 *     pio run -e cyd35 -t uploadfs
 *
 * ⚠️ 【本函数不再把字体装进 tft】—— 只检查文件存不存在。
 *    字形元数据是【每个 TFT_eSPI/TFT_eSprite 实例各存一份】的，
 *    实测一份 87720 字节；装三份（tft + 两个 Sprite）会直接把堆吃穿并崩溃。
 *    故现在只由 uiInitSprites() 把它装进【卡片 Sprite 一个实例】。
 *    完整原因与崩溃现场见 ui.cpp 中 uiLoadFont 的实现注释。
 *
 * @return true 字体文件存在且可用；false 表示文件系统未挂载或文件缺失，
 *         此时全部回落到内置点阵字体（中文不可见，但布局与 ASCII 正常）。
 */
bool uiLoadFont(TFT_eSPI& tft);

/** 中文字体文件是否可用。false 时中文无法显示（已回落到内置字体）。 */
bool uiFontReady();

/**
 * 分配两个常驻离屏 Sprite（消闪烁的核心机制）。
 *
 * 必须在 uiLoadFont() 之后、首次 uiDraw() 之前调用。
 *
 *   cell   235x99 = 45.4KB   单个格子，6 格轮流复用（【只有它】装中文字体）
 *   footer 480x22 = 20.6KB   底栏整条（内容全 ASCII，用内置字体）
 *
 * ⚠️ 实机实测的内存账（开机可用堆 290864）：
 *     -46548  cell sprite
 *     -21140  foot sprite
 *     -87720  cell 中文字体（【只装这一份】）
 *     ------
 *     135456  剩余 —— WiFi/HTTP/JSON 的临时分配够用
 *   若给底栏也装一份字体，再减 87720 就会崩。
 *
 * @return true 分配成功。false 表示内存不足（堆碎片化或余量不够）。
 *
 * ⚠️ 【刻意不做降级兜底】—— 返回 false 时调用方应该显式报错停下，
 *    而不是悄悄退回直接绘制。降级后的现象是「偶尔还是闪」，
 *    会被当成没修好而反复排查，真正的原因（内存不够）反而被掩盖。
 */
bool uiInitSprites(TFT_eSPI& tft);

// ── 数据模型 ───────────────────────────────────────────────────────
// 对应 docs/API.md §3 的 ScreenSession。字段名保持与 JSON 一致，
// 便于对照契约。长度上限见各字段注释。

enum AgentState : uint8_t { ST_BUSY, ST_WAITING, ST_ERROR, ST_IDLE, ST_OFFLINE };

struct Session {
  char     agent[10];    // "claude" / "codex" / "pi" / "workbuddy"
  AgentState state;
  uint32_t sinceSec;     // 进入当前状态已持续秒数（已经本地自增修正）
  char     title[64];    // 会话标题（"在干什么"）
  char     project[40];  // 项目名（"在哪干"）
  char     detail[64];   // ERROR 时的错误摘要，其余为空
  char     device[24];  // 来源设备名（字段 dv，取自 collector 的 deviceId）。第三行右端显示

  // 上下文已用 token 数（字段 k），第二行右侧显示成 "22s|204k" 的后半段。
  //
  // ⚠️ 这里存【原始值】不存取整后的 k：契约传原始数字，取整在绘制时做，
  //    与模拟器保持一致（将来若要做进度条需要原始值）。
  //
  // ⚠️ 用 -1 表示"服务端没给"，不能用 0 —— 0 是合法值（会话刚开始，
  //    还没消耗上下文）。用 0 当哨兵会让新会话永远不显示用量。
  int32_t  tokens;

  // 会话 ID（字段 i）。不上屏，但是本地时长自增表的键（API.md §6.1），
  // 也用于回收已消失会话的槽位。不能用数组下标代替 ——
  // 服务端每次按优先级重新排序，下标不稳定。
  char     id[40];
};

struct Freshness {
  bool ok;
  char label[24];        // 不 ok 时的短标签，如 "12s"
  char text[48];         // 不 ok 时的完整说明
};

struct ScreenModel {
  Session*  sessions;
  int       count;       // sessions 数组实际长度
  int       page;        // 当前页，调用方保证已夹在 [0, pages-1]
  int       pages;
  Freshness fresh;

  // 底栏时钟。
  // ⚠️ clockValid=false 表示 NTP 还没对上时间，此时 hh/mm 无意义，
  //    底栏会画 "--:--"。绝不能拿开机时长冒充真实时间——
  //    用户瞟一眼 "02:15" 会当成凌晨两点，错误信息比没有信息更坏。
  bool      clockValid;
  int       hh, mm;
};

// ── 绘制入口 ───────────────────────────────────────────────────────

/**
 * 绘制一帧。
 *
 * ★ 消闪烁靠【两层机制】，两者正交：
 *
 *   1. 离屏 Sprite：每块（一个格子 / 一条底栏）先在内存里画完，
 *      再一次性 pushSprite 推到屏幕。屏上不会出现
 *      「先抹黑再画字」的中间态 —— 这是闪烁的根因。
 *
 *   2. 脏检查：内容没变的块连 push 都跳过。
 *      粒度停在块级（格子 / 底栏），不下沉到单个元素 ——
 *      下沉后每加一个 UI 元素都要同步加一条签名，漏加就永不刷新。
 *
 * ⚠️ 调用前必须先调 uiInitSprites()，否则 Sprite 未分配，画面全黑。
 */
void uiDraw(TFT_eSPI& tft, const ScreenModel& m);

/**
 * 强制下一帧全屏重画。
 *
 * 在屏幕内容被 uiDraw 之外的东西覆盖过之后必须调用，
 * 例如开机自检画面、触摸校准界面结束时 —— 否则局部重绘会以为
 * "这一格没变"而跳过，留下残影。
 */
void uiForceFullRedraw();

/**
 * 翻页按钮命中盒。uiDraw() 每帧重写，触摸时查询。
 *
 * ⚠️ 坐标是 480x320 画布坐标。XPT2046 的原始 ADC 读数必须先经校准
 *    映射到这个坐标系再比对（见 docs/API.md §4 的固件提示）。
 */
struct HitBox { int16_t x, y, w, h; bool valid; };
extern HitBox hitPagePrev;
extern HitBox hitPageNext;

bool uiHitTest(const HitBox& b, int16_t x, int16_t y);

// ── 工具 ───────────────────────────────────────────────────────────

/** 秒 -> 紧凑时长（"45s" / "3m 07s" / "2h 15m"）。屏幕窄，宁可粗略不换行。 */
void uiFormatDuration(uint32_t sec, char* out, size_t outSz);

/** 状态枚举 <-> 字符串 */
const char* uiStateName(AgentState s);
AgentState  uiParseState(const char* s);
uint16_t    uiStateColor(AgentState s);
