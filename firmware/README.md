# firmware —— ESP32 固件

板型 **ESP32-035**（3.5" CYD，480×320，XPT2046 电阻触摸）。

- 硬件引脚与实测参数 → [HARDWARE.md](HARDWARE.md)
- 数据契约 → [../docs/API.md](../docs/API.md)
- **改 UI 前必读** → [../docs/DEVELOPMENT.md](../docs/DEVELOPMENT.md)

---

## 环境搭建（macOS）

```bash
brew install platformio
pio --version        # PlatformIO Core, version 6.1.19
```

> 首次可能失败（Homebrew 装 Python 依赖时跨文件系统 rename 被拒），
> **直接重跑一次**即可。
>
> 备选：项目内 venv（`python3 -m venv .pio-venv` +
> `./.pio-venv/bin/pip install platformio`），两种装法功能等价。

### ⚠️ 首次构建会下载约 900MB 工具链，先确认网络通畅

实测速率差异极大：

| 网络条件 | 速率 | 240MB framework 耗时 |
|---|---|---|
| 不通畅时 | 17~19 KB/s | 约 4 小时 |
| 通畅时 | 2~5 MB/s | **约 1 分钟** |

差两个数量级。若速率停在几十 KB/s，**先解决网络再下载**，干等没意义。

完整踩坑（不断点续传、陈旧 lock、换网络后要重启进程）见
[../docs/FINDINGS.md](../docs/FINDINGS.md) §2.4。

**这是一次性成本**，缓存在 `~/.platformio`，之后每次编译只要 **10 秒**。

---

## 首次配置

```bash
cp src/config.example.h src/config.h
```

编辑 `src/config.h` 填三样：WiFi 名、WiFi 密码、服务端地址
（跑服务端那台机器的**局域网 IP**，`ipconfig getifaddr en0` 可查）。

> ⚠️ 板子和电脑必须在**同一个 WiFi**，且 **ESP32 只支持 2.4GHz**。
> `config.h` 含密码，已被 gitignore。

---

## 常用命令

```bash
pio run -e cyd35                 # 编译（不需要插板子）
pio run -e cyd35 -t upload       # 烧录
pio device monitor -e cyd35      # 串口 115200
pio run -t clean                 # 清理
```

**编译不需要板子。** 交叉编译在 Mac 上完成，语法错误、类型错误、
RAM/Flash 超限全在这一步暴露。

当前占用：**RAM 16.0%**（52KB / 320KB）、**Flash 75.6%**（990KB / 1.3MB）。

> Flash 剩余约 320KB，加功能时要留神。
> 逼近上限时优先砍 `platformio.ini` 里用不到的 `LOAD_FONT*`。

---

## 烧录失败排查

**① 串口被占用（最常见）**

```
A serial exception error occurred: ... multiple access on port?
```

上一次的 `pio device monitor` 还在后台：

```bash
pkill -f "pio device monitor"
```

**养成习惯**：monitor 用完 `Ctrl+C` 退出再烧，
不要把 `upload && monitor` 串成一条命令反复执行。

**② 卡在 `Connecting......`**

按住 **BOOT** → 按一下 **RST** → 松开 RST → 有反应后松开 BOOT。

**③ 电脑看不到 `/dev/cu.usbserial-*`**

多半用了纯充电线，换数据线。CH340 芯片 macOS 内置驱动，不用装。

---

## 两个 env

| env | 驱动 | 说明 |
|---|---|---|
| `cyd35` | ST7796 | ★ 默认，已实机验证 |
| `cyd35_ili` | ILI9488 | 备胎，显示异常时换它 |

探测阶段**没能确定型号真名**（读 ID 读不回、三色块两种都对、
16/18bit 两种都正常），但 ST7796 参数实测能正常显示就够了。
详见 [HARDWARE.md](HARDWARE.md)。

显示异常时的判断（看开机自检画面）：

| 现象 | 处理 |
|---|---|
| 颜色正常、最左色条是红 | 当前驱动正确 |
| 画面呈负片 | `pio run -e cyd35_ili -t upload` |
| 仅红蓝互换 | `TFT_RGB_ORDER` 改成 `TFT_RGB` |
| 全黑但串口在打日志 | 背光引脚问题，不是屏幕坏 |

---

## 代码结构

```
src/
├── main.cpp             入口、主循环、触摸翻页、长按重校准
├── ui.h / ui.cpp        屏幕绘制（★ 移植自 server/public/index.html）
├── net.h / net.cpp      WiFi + 退避重连 + NTP + 轮询 + JSON
├── touch.h / touch.cpp  触摸校准 + NVS 持久化
└── config.example.h     配置模板
```

### 触摸校准

XPT2046 是电阻屏，ADC 到像素的映射系数**每块板都不同，必须实测**。
首次开机会引导点四个角，结果存进 NVS，**只需校一次**。

> **重新校准：长按屏幕左下角 3 秒。**
> 校准歪了的话翻页箭头根本点不中，没有这个逃生舱就只能重烧。

### 时钟

ESP32 没有电池供电的 RTC，断电就忘记时间，开机后向 NTP 问一次。
**未对上时显示 `--:--`**，不拿开机时长冒充真实时间。
串口心跳里的 `ntp=1/0` 可确认是否对上。

### 底栏新鲜度（安全项）

设备断网时画面会**冻结在最后一帧**。若不提示，你会把陈旧状态当成实时的。

| 条件 | 显示 |
|---|---|
| < 90s | `● ok`（绿） |
| 连着但 > 90s 无数据 | `▲ stale`（橙） |
| 拉取失败 / WiFi 断 | `▲ offline`（橙），**要去查** |
