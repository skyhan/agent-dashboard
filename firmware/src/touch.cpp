/**
 * touch.cpp —— 触摸校准与持久化实现
 *
 * 见 touch.h 文件头关于"为什么要校准/为什么要持久化"的说明。
 */

#include "touch.h"
#include "ui.h"
#include <Preferences.h>

// TFT_eSPI 只有在编译期见到 TOUCH_CS 时才会把 getTouch/calibrateTouch
// 编进来。少了它，报的是一串晦涩的"未定义引用"，很难定位到根因，
// 所以这里提前拦住并说清楚该改哪。
#ifndef TOUCH_CS
  #error "TOUCH_CS 未定义 —— 触摸功能不会被编译进 TFT_eSPI。请检查 platformio.ini 里的 -D TOUCH_CS=33"
#endif

/** NVS 命名空间与键名。改名会导致已有校准数据读不出来（等于重新校准）。 */
static const char* NVS_NS  = "agentdash";
static const char* NVS_KEY = "touchcal";

static bool g_calibrated = false;

bool touchIsCalibrated() { return g_calibrated; }

void touchClearCalibration() {
  Preferences p;
  if (p.begin(NVS_NS, /*readOnly=*/false)) {
    p.remove(NVS_KEY);
    p.end();
    Serial.println("[touch] calibration cleared");
  }
  g_calibrated = false;
}

/**
 * 现场校准引导。
 *
 * TFT_eSPI 的 calibrateTouch() 会在四角依次画标记，等用户点击。
 * 它是【阻塞】的 —— 用户不点就一直等，这里可以接受：
 * 校准只在首次开机发生，且此时也没有别的事可做。
 */
static void runCalibration(TFT_eSPI& tft, uint16_t* out) {
  tft.fillScreen(PAL.bg);

  tft.setTextDatum(MC_DATUM);
  tft.setTextColor(PAL.fg, PAL.bg);
  tft.drawString("Touch Calibration", SCR_W / 2, 70, 4);

  tft.setTextColor(PAL.fgDim, PAL.bg);
  tft.drawString("Tap the arrow at each corner", SCR_W / 2, 105, 2);
  tft.drawString("use the stylus for accuracy",  SCR_W / 2, 125, 2);

  // 电阻屏用指甲/触摸笔比指腹准得多，提示一下
  tft.setTextColor(PAL.waiting, PAL.bg);
  tft.drawString("(only needed once)", SCR_W / 2, 152, 2);

  delay(1200);   // 让用户来得及读完再开始

  tft.calibrateTouch(out, PAL.fgProj, PAL.bg, 15);

  tft.fillScreen(PAL.bg);
  tft.setTextDatum(MC_DATUM);
  tft.setTextColor(PAL.busy, PAL.bg);
  tft.drawString("Calibration saved", SCR_W / 2, SCR_H / 2, 4);
  delay(900);
}

bool touchBegin(TFT_eSPI& tft, bool force) {
  uint16_t cal[TOUCH_CAL_LEN] = {0};
  bool haveStored = false;

  Preferences p;
  if (p.begin(NVS_NS, /*readOnly=*/true)) {
    // getBytes 返回实际读到的字节数；长度对不上就当没存过
    const size_t want = sizeof(uint16_t) * TOUCH_CAL_LEN;
    if (p.getBytesLength(NVS_KEY) == want) {
      p.getBytes(NVS_KEY, cal, want);
      haveStored = true;
    }
    p.end();
  }

  if (haveStored && !force) {
    tft.setTouch(cal);
    g_calibrated = true;
    Serial.printf("[touch] loaded calibration: %u %u %u %u %u\n",
                  cal[0], cal[1], cal[2], cal[3], cal[4]);
    return true;
  }

  // 没存过（或强制重校）：现场引导
  Serial.println("[touch] no stored calibration, starting guided calibration");
  runCalibration(tft, cal);
  tft.setTouch(cal);
  g_calibrated = true;

  if (p.begin(NVS_NS, /*readOnly=*/false)) {
    p.putBytes(NVS_KEY, cal, sizeof(uint16_t) * TOUCH_CAL_LEN);
    p.end();
    Serial.printf("[touch] saved calibration: %u %u %u %u %u\n",
                  cal[0], cal[1], cal[2], cal[3], cal[4]);
  } else {
    // 存不进去不是致命错误 —— 本次仍可用，只是下次开机要重校
    Serial.println("[touch] WARN: failed to persist calibration");
  }
  return true;
}
