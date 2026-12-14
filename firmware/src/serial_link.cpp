/**
 * serial_link.cpp —— USB 串口接收实现。设计说明见 serial_link.h。
 */

#include "serial_link.h"
#include "net.h"

/** 行缓冲。攒到 '\n' 才算一帧。 */
static char     g_buf[SERIAL_LINE_MAX];
static size_t   g_len       = 0;

/** 本帧是否已超长。超长后【丢弃到行尾】，不截断（理由见 .h）。 */
static bool     g_overflow  = false;

static uint32_t g_lastOkMs  = 0;
static uint32_t g_okCount   = 0;
static uint32_t g_badCount  = 0;

void serialLinkBegin() {
  g_len      = 0;
  g_overflow = false;

  /*
   * ★ 不调用 Serial.begin() —— main.cpp 的 setup() 里已经调过了。
   *   重复调用会重置 UART，把还在发送队列里的日志冲掉。
   *   这里只负责【接收】，发送（日志）继续由各处的 Serial.printf 用。
   */
  Serial.printf("[serial] RX 通道就绪，等待 NDJSON（最大 %u 字节/帧）\n",
                (unsigned)SERIAL_LINE_MAX);
}

/**
 * 处理攒满的一行。
 *
 * @return true 表示这是一帧合法数据且已应用
 */
static bool handleLine() {
  // 去掉行尾的 '\r'（宿主若用 CRLF 换行）
  while (g_len > 0 && (g_buf[g_len - 1] == '\r' || g_buf[g_len - 1] == ' ')) {
    g_len--;
  }
  g_buf[g_len] = '\0';

  // 跳过空行
  if (g_len == 0) return false;

  /*
   * ★ 只认 '{' 开头 —— 这道门槛防的是【线上噪声】而非日志：
   *   插拔 USB 瞬间的电平抖动、波特率未稳时的乱码字节，
   *   都可能在 RX 上凭空冒出几个字符。
   *   （日志是板子往外发的，根本不会出现在 RX 上，见 .h 的说明。）
   *
   *   静默丢弃，不打日志 —— 噪声可能连续出现，打日志反而会刷屏，
   *   而且日志本身要占 TX 带宽。
   */
  if (g_buf[0] != '{') return false;

  // 复用 HTTP 路径的解析器，数据契约零重复
  if (netApplyJson(String(g_buf))) {
    g_lastOkMs = millis();
    g_okCount++;
    return true;
  }

  /*
   * 解析失败：netApplyJson 内部已保留上一帧（绝不清空，避免屏幕闪空态）。
   * 这里只计数并打一行诊断 —— 与噪声不同，'{' 开头却解析失败
   * 说明宿主真的发了坏数据，值得让人看见。
   */
  g_badCount++;
  Serial.printf("[serial] JSON 解析失败（第 %u 次），保留上一帧\n",
                (unsigned)g_badCount);
  return false;
}

bool serialPoll() {
  bool refreshed = false;

  /*
   * ★ 非阻塞：只处理【当前已到达】的字节，绝不 while(!Serial.available()) 等。
   *   loop() 里还要跑触摸和重绘，卡在这里会让屏幕失去响应。
   *
   * ★ 为什么用 while 而不是 if：115200 下 2KB 约 178ms 才发完，
   *   单次 loop 通常只能看到一部分字节。while 把已到的一次吃干净，
   *   避免缓冲区堆积（ESP32 的 UART RX 硬件缓冲只有 128 字节，
   *   吃得不够快会直接丢字节，表现为偶发解析失败）。
   */
  while (Serial.available() > 0) {
    const int c = Serial.read();
    if (c < 0) break;

    if (c == '\n') {
      if (g_overflow) {
        // 超长帧到此结束，整帧丢弃并复位
        Serial.println("[serial] 帧超长，已丢弃");
        g_overflow = false;
      } else if (handleLine()) {
        refreshed = true;
      }
      g_len = 0;
      continue;
    }

    if (g_overflow) continue;   // 丢弃到行尾

    // 留一字节给 '\0'
    if (g_len >= SERIAL_LINE_MAX - 1) {
      g_overflow = true;
      g_len      = 0;
      continue;
    }

    g_buf[g_len++] = (char)c;
  }

  return refreshed;
}

bool serialLinkActive() {
  if (g_lastOkMs == 0) return false;
  return (millis() - g_lastOkMs) < SERIAL_QUIET_MS;
}

uint32_t serialLastOkMs() {
  return g_lastOkMs;
}
