/**
 * ESP32 Agent Dashboard —— 固件入口
 *
 * 在桌面放一块 480x320 彩屏，实时显示本机上 AI Agent 的真实工作状态。
 * 数据来自局域网内的 agent-dashboard 服务端 GET /api/screen。
 *
 * 板型 ESP32-035（3.5" CYD）。引脚与驱动配置全在 platformio.ini，
 * 硬件实测结论见 firmware/HARDWARE.md。
 *
 * ────────────────────────────────────────────────────────────────────────
 * 文件分工
 *   main.cpp  —— 入口、主循环、触摸翻页
 *   ui.h/cpp  —— 屏幕绘制（移植自 server/public/index.html）
 *   net.h/cpp —— WiFi + HTTP 轮询 + JSON 解析
 *   config.h  —— WiFi 密码与服务端地址（不入库，从 config.example.h 复制）
 *
 * 契约见 docs/API.md，尤其 §4（渲染规则）与 §7（固件实现清单）。
 * ────────────────────────────────────────────────────────────────────────
 *
 * 给不熟悉 Arduino 的人：
 *   setup() 上电跑一次，loop() 之后无限循环。没有 main()，也没有 OS
 *   在调度你 —— loop 返回后立刻被再次调用，所以里面不能写死循环。
 */

#include <Arduino.h>
#include <TFT_eSPI.h>

#include "ui.h"
#include "net.h"
#include "touch.h"
#include "serial_link.h"

// config.h 由 config.example.h 复制而来，含 WiFi 密码，不入库。
#if __has_include("config.h")
  #include "config.h"
#else
  #error "缺少 src/config.h —— 请执行: cp src/config.example.h src/config.h 并填写 WiFi 与服务端地址"
#endif

// 时区兜底：早先复制的 config.h 可能没有这两个宏（NTP 是后加的）。
// 给默认值而不是报错，避免升级代码后老配置直接编译失败。
#ifndef TZ_OFFSET_SEC
  #define TZ_OFFSET_SEC 28800   // 东八区
#endif
#ifndef TZ_DST_SEC
  #define TZ_DST_SEC 0          // 国内无夏令时
#endif

/* 同理的兜底：mDNS 与 token 都是后加的，老 config.h 没有这三个宏。
 *
 * ★ 全部给空值默认，意味着【老配置不改也能直接编译、行为不变】：
 *   没 token 就不发鉴权头，没指定实例就“找到哪个算哪个”。
 *   升级代码不应该强制人先去改配置文件。
 */
#ifndef SERVER_TOKEN
  #define SERVER_TOKEN ""       // 服务端未开鉴权
#endif
#ifndef MDNS_INSTANCE
  #define MDNS_INSTANCE ""      // 不指定实例名
#endif

/* SERVER_BASE_URL 现在是【可选】的兜底地址，mDNS 才是主路径。
 *
 * ★ 为什么不再 #error：这个宏存在的意义已经变了。
 *   以前它是唯一地址来源，缺了就真的跑不了；
 *   现在只要服务端在同一局域网，mDNS 就能自己找到，
 *   强制要求填一个可能已经过期的 IP 反而是倒退。
 */
#ifndef SERVER_BASE_URL
  #define SERVER_BASE_URL ""    // 空 = 只靠 mDNS
#endif

static TFT_eSPI tft = TFT_eSPI();

/** 当前页码。触摸翻页修改，每帧夹范围（API.md §7 第 4 条）。 */
static int g_page = 0;

/** 上次重绘时刻。即使没有新数据也要定时重绘，让时长和时钟走字。 */
static uint32_t g_lastDrawMs = 0;
static constexpr uint32_t REDRAW_INTERVAL_MS = 1000;

/** 编译进的是哪个驱动 —— 串口自报家门，方便确认没烧错 env。 */
static const char* driverName() {
#if defined(ST7796_DRIVER)
  return "ST7796 (env:cyd35)";
#elif defined(ILI9488_DRIVER)
  return "ILI9488 (env:cyd35_ili)";
#else
  return "UNKNOWN";
#endif
}

/**
 * 开机自检画面。
 *
 * 换板/换驱动时靠它快速判断显示是否正常（见 platformio.ini 末尾）：
 *   颜色正常、最左色条是红   -> 当前驱动正确，收工
 *   画面呈负片               -> 改用 env:cyd35_ili
 *   仅红蓝互换               -> 改 TFT_RGB_ORDER
 */
static void drawBootScreen() {
  tft.fillScreen(PAL.bg);

  tft.setTextDatum(TL_DATUM);
  tft.setTextColor(PAL.fg, PAL.bg);
  tft.drawString("Agent Dashboard", 10, 10, 4);

  tft.setTextColor(PAL.fgDim, PAL.bg);
  tft.drawString(driverName(), 10, 44, 2);

  // 四个状态色块 —— 与真实 UI 用同一套调色板
  const int16_t bx = 10, by = 76, bw = 72, bh = 46, gp = 5;
  const uint16_t cols[4]  = { PAL.busy, PAL.waiting, PAL.error, PAL.idle };
  const char*    names[4] = { "BUSY", "WAIT", "ERR", "IDLE" };
  for (int i = 0; i < 4; i++) {
    const int16_t x = bx + i * (bw + gp);
    tft.fillRoundRect(x, by, bw, bh, 5, cols[i]);
    tft.setTextDatum(MC_DATUM);
    tft.setTextColor(PAL.bg, cols[i]);
    tft.drawString(names[i], x + bw / 2, by + bh / 2, 2);
  }

  // RGB 参照条：最左必须是红。红蓝对调说明色序反了。
  tft.setTextDatum(TL_DATUM);
  tft.setTextColor(PAL.fgDim, PAL.bg);
  tft.drawString("R / G / B  <- left must be RED", 10, 136, 2);
  tft.fillRect(10,  156, 90, 22, TFT_RED);
  tft.fillRect(105, 156, 90, 22, TFT_GREEN);
  tft.fillRect(200, 156, 90, 22, TFT_BLUE);

  tft.setTextColor(PAL.fgProj, PAL.bg);
  tft.drawString("connecting wifi...", 10, 190, 2);
}

/**
 * 触摸翻页。
 *
 * ⚠️ XPT2046 是电阻屏，getTouch() 返回的是经 TFT_eSPI 校准后的屏幕坐标。
 *    未校准时坐标会明显偏移 —— 校准数据每块板不同，必须实物实测，
 *    这是少数几件必须等板子到手才能做的事之一。
 */
static void handleTouch() {
  uint16_t tx, ty;
  const bool touching = tft.getTouch(&tx, &ty);

  /* ── 逃生舱：长按左下角 3 秒重新校准 ──
   *
   * 为什么需要：校准歪了的话，翻页按钮那种小目标根本点不中，
   * 用户就被锁死了 —— 没有任何办法回到校准界面，只能重新烧录。
   *
   * 为什么是"长按角落"：角落面积大、容错高，即使坐标偏了几十像素
   * 也还在区域内；长按则避免误触。
   */
  static uint32_t cornerHoldStart = 0;
  if (touching && tx < 60 && ty > SCR_H - 40) {
    if (cornerHoldStart == 0) cornerHoldStart = millis();
    else if (millis() - cornerHoldStart > 3000) {
      cornerHoldStart = 0;
      Serial.println("[touch] long-press corner -> recalibrate");
      touchClearCalibration();
      touchBegin(tft, /*force=*/true);
      uiForceFullRedraw();
      g_lastDrawMs = 0;
    }
    return;
  }
  cornerHoldStart = 0;

  if (!touching) return;

  // 简单去抖：两次触摸至少间隔 250ms
  static uint32_t lastTouchMs = 0;
  const uint32_t now = millis();
  if (now - lastTouchMs < 250) return;
  lastTouchMs = now;

  if (uiHitTest(hitPagePrev, tx, ty)) {
    if (g_page > 0) { g_page--; g_lastDrawMs = 0; }
  } else if (uiHitTest(hitPageNext, tx, ty)) {
    g_page++; g_lastDrawMs = 0;   // 上界由 render() 夹
  }
}

/** 组装模型并画一帧。 */
static void render() {
  ScreenModel m{};
  netFillModel(m);

  // ★ API.md §7 第 4 条：每帧夹一次 page 范围。
  //   会话数会随时变化（SessionEnd / TTL 删除），原本 3 页可能突然
  //   只剩 1 页；不夹范围就会渲染出空白屏，看起来像设备坏了。
  if (g_page > m.pages - 1) g_page = m.pages - 1;
  if (g_page < 0) g_page = 0;
  m.page = g_page;

  // 时钟：来自 NTP。未对上时 clockValid=false，底栏会画 "--:--"。
  // 绝不拿开机时长冒充真实时间（理由见 net.h 的 NTP 小节）。
  m.clockValid = netTimeNow(m.hh, m.mm);

  uiDraw(tft, m);
  g_lastDrawMs = millis();
}

void setup() {
  /* ★★ 必须在 Serial.begin() 【之前】调用，否则无效。
   *   （框架源码 HardwareSerial.cpp:526 明确报错
   *    "RX Buffer can't be resized when Serial is already running"，
   *    但那是 log_e 不是崩溃 —— 顺序写错只会静默失效，很难发现。）
   *
   * ★ 为什么必须调大：默认只有 256 字节（HardwareSerial.cpp:72
   *   `_rxBufferSize(256)`），而串口通道一帧 JSON 早就超过它了。
   *
   *   115200 波特下每字节 10 bit ≈ 86.8µs，装满 256B 只需 22ms ——
   *   也就是说 loop() 每圈必须快于 22ms，否则硬件缓冲溢出、字节被丢。
   *   而 render() 重绘 480×320 要几十到上百 ms，【必然】超时。
   *
   *   ⚠️ 危险之处在于症状很隐蔽：丢字节后约【一半】的破损帧仍是合法
   *   JSON（实测 200 次随机丢字节，107 次能解析成功），于是屏幕会
   *   显示【残缺但看似正常】的内容 —— 标题变 Untitled、项目名消失，
   *   下一帧又恢复。表现为闪烁，而不是明显的报错。
   *
   * ★ 8192 是怎么定的（上限 18 会话，见服务端 MAX_SESSIONS）：
   *     实测单会话平均 168B、最大 260B  → 18 会话约 3.0~4.7KB
   *     理论最坏单会话 ≈ 465B：
   *       标题 80 字符上限（types.ts cleanTitle）× 3 字节/汉字 = 240B
   *       + uuid 36 + 字段名/引号/逗号 50 + 项目/detail 各约 60
   *     → 18 × 465 + 外层 ≈ 8.4KB
   *   取 8192 覆盖到「实测最坏」的近 2 倍，且留出 JSON 转义的余量。
   *   代价只是 8KB RAM —— 当前 RAM 才用 17.7%，完全不敏感。
   *
   *   ⚠️ 极端理论值 8.4KB 仍会超。但那要求 18 个会话【同时】把标题
   *   顶满 80 个汉字，现实里不会发生；真发生了也只是丢帧不是崩溃
   *   （固件保留上一帧）。彻底根治要在协议层加校验和，见 TODO。
   */
  const size_t rxWant = 8192;
  const size_t rxGot  = Serial.setRxBufferSize(rxWant);

  Serial.begin(115200);
  delay(200);   // 给 USB 串口枚举时间，否则开头几行会丢

  // 返回 0 表示设置失败（多半是被挪到了 begin() 之后）。
  // 打出来而不是静默 —— 否则又会退化成难查的闪烁问题。
  if (rxGot != rxWant) {
    Serial.printf("[serial] ⚠️ RX 缓冲设置异常: 期望 %u 实得 %u\n",
                  (unsigned)rxWant, (unsigned)rxGot);
  }

  Serial.println();
  Serial.println("=====================================");
  Serial.println(" ESP32 Agent Dashboard");
  Serial.printf ("  driver : %s\n", driverName());
  Serial.printf ("  build  : %s %s\n", __DATE__, __TIME__);
  Serial.printf ("  server : %s\n",
                 SERVER_BASE_URL[0] ? SERVER_BASE_URL : "(mDNS 自动发现)");
  Serial.printf ("  token  : %s\n", SERVER_TOKEN[0] ? "已配置" : "未配置");
  Serial.printf ("  heap   : %u bytes\n", ESP.getFreeHeap());
  Serial.println("=====================================");

  // 背光：CYD 是高电平点亮。接反的表现是"程序在跑但屏幕全黑"，
  // 极易被误判成屏幕损坏。
  pinMode(TFT_BL, OUTPUT);
  digitalWrite(TFT_BL, TFT_BACKLIGHT_ON);

  tft.init();
  // 1 = 横屏 480x320。实测过 0/1/2/3，只有 1 同时满足
  // “横屏 + 文字正立 + 左上角在左上”（见 HARDWARE.md）。
  tft.setRotation(1);
  uiInitPalette(tft);

  // 中文字体（LittleFS 上的 cn16.vlw）。必须在任何绘制之前——
  // 内置点阵字体只有 ASCII，不加载它中文会整个丢字。
  // 失败不阻断启动：会自动回落到内置字体，只是中文看不见。
  uiLoadFont(tft);

  /* 离屏 Sprite（消闪烁）。必须在 uiLoadFont 之后 —— 每个 Sprite
   * 要各自 loadFont 一次，Sprite 不继承 tft 的字体状态。
   *
   * ★ 与字体不同，这里【失败就停机】，不降级。
   *   字体缺失只是"中文看不见"，功能仍可用，降级是合理的；
   *   而 Sprite 分配失败意味着内存已经紧张到危险，即便退回直接绘制
   *   也随时可能在别处 OOM 重启。与其让它半死不活地闪着跑，
   *   不如卡在这里把 heap 数字打出来 —— 早暴露早优化。
   */
  if (!uiInitSprites(tft)) {
    tft.fillScreen(TFT_BLACK);
    tft.setTextDatum(TL_DATUM);
    tft.setTextColor(TFT_RED, TFT_BLACK);
    tft.drawString("SPRITE ALLOC FAILED", 10, 10, 4);
    tft.setTextColor(PAL.fgDim, TFT_BLACK);
    tft.drawString("out of heap - see serial log", 10, 44, 2);
    Serial.println("[boot] halted: sprite alloc failed");
    while (true) delay(1000);   // 停在这里，不进主循环
  }

  drawBootScreen();

  // 触摸校准：首次开机会引导点四个角，之后从 NVS 直接读。
  // 放在联网之前：它不需要网络，而且校准时用户本来就在看着屏幕。
  touchBegin(tft);

  /* 串口接收通道。
   *
   * ★ 放在 netBegin() 【之前】：netBegin 是阻塞的，连不上要等满 20 秒
   *   （WiFi 不可用时就是这种情况）。先把 RX 打开，这 20 秒里宿主发来的数据
   *   就已经能进缓冲区，开机即有画面，不用干等 WiFi 失败。
   */
  serialLinkBegin();

  netBegin(WIFI_SSID, WIFI_PASS);

  // 发起 NTP 对时（非阻塞，后台 1~3 秒完成）。
  // 必须在 WiFi 连上之后调用。
  netTimeBegin(TZ_OFFSET_SEC, TZ_DST_SEC);

  // 访问令牌：必须在首次 netPoll() 之前设好，否则头一次请求
  // 会因缺凭据拿到 401，屏上白闪一下 "auth failed"。
  netSetToken(SERVER_TOKEN);

  /* 发现服务端地址（先 mDNS，失败回落写死 IP）。
   *
   * ⚠️ 【阻塞】最多 3 秒。放在 setup 里无妨 —— 此时屏上是开机自检画面，
   *    本来就在等联网，多等几秒不影响体验；而放进 loop 会每轮卡顿。
   *    后续地址失效时由 netPoll 内部的“连续失败→重发现”机制兜底。
   */
  netDiscover(SERVER_BASE_URL, MDNS_INSTANCE);

  // 自检画面与校准界面都是绕过 uiDraw 直接画的，
  // 必须告诉绘制层下一帧全重画，否则局部重绘会留下残影。
  uiForceFullRedraw();

  // 立刻拉一次，避免开机后空等一个轮询周期
  netPoll();
  render();
}

void loop() {
  handleTouch();

  /* ── 双通道取数：串口优先，WiFi 兜底 ──
   *
   * ★ 规则极简：【谁送到就用谁的】（last-writer-wins）。
   *   两条通道送的是完全相同的一份 JSON，所以不需要通道协商，
   *   也没有“当前处于哪个模式”这种状态 —— 没有状态就没有状态机的
   *   边界情况。这是本方案刻意保持简单的地方。
   *
   * ★ 串口活跃时【跳过 HTTP 轮询】的理由：
   *   netPoll() 是同步阻塞的，连不上时每轮要卡满 5 秒超时。
   *   在 WiFi 必然失败的环境下，那 5 秒会拖垮触摸响应和重绘。
   *   串口既然已经在正常供数，就没必要再去撞那堵墙。
   *
   * ★ 反过来，拔掉 USB 后 SERIAL_QUIET_MS(6s) 内 serialLinkActive()
   *   自动转 false，WiFi 轮询无缝接管 —— 不需要任何显式切换代码。
   */
  const bool fromSerial = serialPoll();
  const bool fromWifi   = serialLinkActive() ? false : netPoll();
  const bool refreshed  = fromSerial || fromWifi;

  if (refreshed || millis() - g_lastDrawMs >= REDRAW_INTERVAL_MS) {
    render();
  }

  // 心跳日志，证明主循环没卡死
  static uint32_t lastLog = 0;
  if (millis() - lastLog >= 10000) {
    lastLog = millis();
    const NetStats& st = netStats();
    // 把地址来源（mdns=1/0）也打出来：排障时第一个要确认的就是
    // “现在连的到底是哪个地址、是自动发现的还是写死的”。
    // src= 是数据【实际来自哪条通道】，排障时第二重要 ——
    // 屏幕有数但网是断的，看这个字段一眼就明白。
    // clk= 是【时钟是否有效】，不是「NTP 是否成功」—— 串口通道下时钟
    // 由帧里的 ts 设置，NTP 从没跑过。叫 ntp= 会误导排查方向。
    Serial.printf("[loop] up=%lus heap=%u src=%s wifi=%d clk=%d ok=%lu fail=%lu http=%d mdns=%d url=%s\n",
                  millis() / 1000, ESP.getFreeHeap(),
                  serialLinkActive() ? "usb" : "wifi", st.wifiUp,
                  netTimeSynced(), st.okCount, st.failCount, st.lastHttpCode,
                  netUsingMdns(), netServerUrl());
  }

  delay(20);   // 让出 CPU 给 WiFi 协议栈，别把 loop 跑满
}
