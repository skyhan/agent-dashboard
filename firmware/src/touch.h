/**
 * touch.h —— XPT2046 电阻触摸：校准 + 持久化
 *
 * ★ 为什么必须校准
 *
 *   XPT2046 是【电阻式】触摸屏。它读回来的不是屏幕坐标，而是分压后的
 *   原始 ADC 值（0~4095）。这个值到「第几个像素」的映射系数，
 *   取决于触摸膜的贴合、走线电阻、批次公差 —— **每块板都不一样**，
 *   没有出厂标定，必须实测。
 *
 *   不校准的表现：点左上角，程序以为你点了屏幕中间偏右。
 *   翻页按钮基本点不中。
 *
 * ★ 为什么要持久化
 *
 *   校准要用触摸笔依次点四个角，是个需要人参与的过程。
 *   如果每次上电都来一遍，这块屏就没法当"插上就用"的桌面摆件了。
 *   所以系数存进 NVS（板载 flash 的一块键值区，掉电不丢），
 *   之后每次开机直接读出来用。
 *
 *   NVS = Non-Volatile Storage，ESP32 官方的键值存储。
 *   Arduino 层封装成 Preferences 库，用法类似一个持久化的 Map。
 */

#pragma once
#include <Arduino.h>
#include <TFT_eSPI.h>

/**
 * TFT_eSPI 的校准数据固定是 5 个 uint16。
 * 前 4 个是 x/y 的原始值范围，第 5 个是旋转/镜像标志位。
 */
static constexpr size_t TOUCH_CAL_LEN = 5;

/**
 * 载入校准数据；没有存过则引导用户现场校准，并把结果存起来。
 *
 * @param force true = 忽略已存数据，强制重新校准
 * @return true 表示触摸可用（无论是读出来的还是刚校准的）
 */
bool touchBegin(TFT_eSPI& tft, bool force = false);

/** 清除已保存的校准数据。下次开机会重新引导校准。 */
void touchClearCalibration();

/** 是否已完成校准（校准过才应该信任 getTouch 的坐标）。 */
bool touchIsCalibrated();
