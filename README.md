# Agent Dashboard

**English summary** — A self-hosted dashboard for local AI coding agents (Claude Code, Codex,
Pi, WorkBuddy). It shows what each session is actually doing — busy, waiting on you, or failed —
on three surfaces that share one state stream: an ESP32 screen, a desktop pet, or the web
console. Not "is the process alive": the real working state, updated in under a second.

---

把本机 AI Agent（Claude Code / Codex / Pi / WorkBuddy）的**真实工作状态**——在忙、在等你、
还是报错了——同步到任意一块屏幕上：**ESP32 彩屏、桌面端的托盘 app 与桌宠、浏览器里的
Web 控制台**。

不是「进程在不在」—— 那种做法屏幕上永远是一排绿灯，没有信息量。

> **ESP32 只是展示方式之一。** 三个展示端消费同一份状态数据，看到的是同一件事；
> 换块屏幕只换渲染层，采集与状态机完全不动。

**当前状态：已完工并在实机运行**，后续主要是显示效果的持续优化。

---

## 界面

浏览器里的控制台同时是**屏幕模拟器**——那块 480×320 的 canvas 就是 ESP32 固件逐像素复刻的对象：

![Web 控制台](docs/screenshots/dashboard.png)

桌面端带一只桌宠，点开就是同一份会话列表：

<img src="docs/screenshots/pet.png" width="380" alt="桌面端桌宠">

> 以上截图使用**全 mock 数据**，与任何真实会话无关。

---

## 部署形态

系统分三层：

| 层 | 职责 | 部署位置 |
|---|---|---|
| **collector** | 本机采集（插件解析 hook / 扩展事件）、富信息解析、转发中心、串口桥 | 每台装了 agent 的机器 |
| **中心 server** | 纯状态机 + HTTP/SSE API，不碰任何本机文件 | 一台云主机或局域网机器 |
| **展示层** | 把同一份 `/api/screen` 渲染成 ESP32 彩屏、桌面 app / 桌宠、Web 控制台 | 各自设备 |

![系统架构](docs/architecture.svg)

下文 `cd server && pnpm dev` 是**本地开发 / 云不通时的兜底**；正式拓扑、上云细节、冻结设计决策见 [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)。

串口桥接 / 固件烧录的入口在 **collector 的「设备管理」页**（托盘菜单打开，`http://127.0.0.1:8788/control`），不在云端看板页里。

## 文档导航

| 我想… | 看这份 |
|---|---|
| **改代码**（第一份必读） | [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) |
| 了解代码结构与数据流 | [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) |
| 部署 / 架构 / 冻结决策 / 云端运维 | [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) |
| 写固件 / 对接数据 | [docs/API.md](docs/API.md) |
| 知道哪些坑已经踩过 | [docs/FINDINGS.md](docs/FINDINGS.md) |
| 知道为什么这样设计 | [docs/PLAN.md](docs/PLAN.md) |
| 硬件引脚与实测参数 | [firmware/HARDWARE.md](firmware/HARDWARE.md) |
| 装 hook | [docs/HOOKS-SETUP.md](docs/HOOKS-SETUP.md) |
| 开机自启 / 令牌管理 | [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) |
| 板子连不上服务端 | [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md#板子连不上服务端) |

> ⚠️ **改屏幕显示必须先改模拟器再同步固件**，
> 原因与同步清单见 [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)。

---

## 快速开始

要求 **Node ≥ 20**。

```bash
cd server
pnpm install
pnpm dev
```

浏览器打开 <http://localhost:8787/> 是**控制台**：第一个 tab 是屏幕模拟器
（480×320，固件照此复刻），另有串口桥接、固件烧录、Agent 数据、服务端四页。
控制类操作（启停桥接、烧录）**仅限本机访问**，详见
[docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)。

四个 agent 都需要手动装 hook（或扩展）才能上报状态，见
[docs/HOOKS-SETUP.md](docs/HOOKS-SETUP.md)。没装的 agent 在屏幕上显示 `OFFLINE`。

固件：

```bash
# 首次：生成中文字体（产物不入库，字形取自系统字体）
cd tools && npm install && ./build-font.sh && cd ..

cd firmware
cp src/config.example.h src/config.h    # 只需填 WiFi 与时区（地址自动发现）
                                        # ⚠️ 企业网连不上时改用 USB 串口，见模板顶部
pio run -e cyd35 -t erase               # 首次：本项目用了自定义分区表
pio run -e cyd35 -t uploadfs            # 首次：烧中文字体（约 1~2 分钟）
pio run -e cyd35 -t upload              # 烧固件
```

> 后续改固件代码只需最后一条。**中文字体是独立烧录的**，`-t upload`
> 不会带上它——屏幕若只显示 ASCII（`Esp32硬件使用` 变成 `Esp32`），
> 就是字体没烧。完整对照表见 [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)。
>
> 字体默认取 macOS 自带的 Hiragino Sans GB，属商业授权字体故不随仓库分发。
> 其它平台或想换开源字体（如 Noto Sans SC）：
> `TTC=/path/to/font.ttf ./tools/build-font.sh`

---

## 桌宠

桌面端（macOS 的 Collector 与 Windows 的 Viewer）带一只**桌宠**，把同一份状态数据
以更轻的方式摆在桌面上——不用抬头看板子。

**形象只有一个：喵**。它是一段**内联 SVG**（`app/src/renderer/pet.html` 的
`#pet-cat`），没有位图资源，因此任意尺寸都清晰，动画也精确到部件——
`#cat-body` 做位移、`#cat-tail` 摆尾、`#cat-eyes` / `#cat-sleepy-eyes` 随状态切换。

| 交互 | 行为 |
|---|---|
| 拖动 | 挪位置，松手时持久化 |
| 拖右下角 | 缩放（默认 124px），双击恢复，方向键微调 |
| 点一下 | 展开会话面板：480×320 canvas 实时复刻屏幕内容，带翻页与计数 |
| 状态联动 | `BUSY` 干活、`ERROR` 抖动、`IDLE` / `OFFLINE` 眯眼睡着 |
| 完成提示 | 一轮结束弹「已完成」卡片 + 可选提示音，点击跳转 |
| 范围切换 | 只看本机，或全部设备 |
| 静态模式 | 关掉所有动画（也自动尊重系统的「减弱动态效果」） |

托盘菜单可随时隐藏 / 显示。位置、尺寸、静态模式、提示音等偏好保存在
`app.getPath('userData')` 下，换版不丢。

只想看外观、不连真实服务端：

```bash
cd app && pnpm install && pnpm run preview:pet
```

代码在 `app/src/main/pet-window.ts`（窗口与偏好）、`pet-state.ts`（SSE 桥与快照）、
`app/src/renderer/pet.{html,js,css}`（渲染）；注意窗口是透明无边框、且只有
`#pet` 这块可点，其余区域鼠标穿透。

---

## 服务端发现与鉴权

### 不再写死 IP

服务端启动时在局域网广播 `_agentdash._tcp`，固件开机按**服务类型**查询，
拿回当场解析的 IP 与端口。换网络、路由器重启、DHCP 换号都**不用重新烧录**。

```bash
dns-sd -B _agentdash._tcp      # 验证服务端确实在广播
# → Add ... agent-dashboard-MBP-7F3K2M9Q
```

实例名默认**带上机器名**，因为两台电脑同时跑服务时重名会让 Bonjour 在
**运行时**自动改名（`agent-dashboard (2)`），而改谁取决于启动顺序——
固件里写死的实例名于是时灵时不灵。单机使用不受影响，固件不指定实例名即可。

> ⚠️ mDNS 是**链路本地**协议，不跨路由。跨 VLAN、AP 开了「客户端隔离」、
> 组播被交换机过滤时都会查不到 —— 此时在 `config.h` 填 `SERVER_BASE_URL` 兜底。
> 两者是**互补**而非二选一：填了也仍优先走 mDNS。

板子未成功发现时，串口会打印 `[mdns] no service found`，
且心跳日志里的 `mdns=0 url=...` 能直接看出当前用的是哪个地址。

> 但网络本身**封了 TCP** 时（部分企业办公网 / 访客网络会做客户端隔离），
> 写死 IP 也救不了 ——
> 现象是 `HTTP -1` 且服务端收到的请求数为 0。这种情况改用 **USB 串口通道**：
> `cd server && pnpm serial:bridge`，详见
> [DEVELOPMENT.md](docs/DEVELOPMENT.md#usb-串口通道wifi-连不上时用)。

### Token 鉴权

默认**不开**，保持开箱即用。开启：

```bash
AUTH_TOKEN=你的令牌 pnpm dev
```

Linux 上也可以用 `sudo ./scripts/install-systemd.sh --token auto` 一键生成随机令牌
并注册成 systemd 服务（见 [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)）。

把令牌填进 `firmware/src/config.h` 的 `SERVER_TOKEN`；hook 脚本从环境变量
`AUTH_TOKEN` 读取，collector 侧在配置窗「中心鉴权 Token」里填一次即可；
浏览器看模拟器用 `http://localhost:8787/?token=你的令牌`。

| 写法 | 用于 |
|------|------|
| `Authorization: Bearer <token>` | curl / 脚本 |
| `X-Auth-Token: <token>` | ESP32 固件 |
| `?token=<token>` | 浏览器（SSE 无法设自定义请求头）|

`/health` 始终免鉴权 —— 否则「服务挂了」与「token 配错了」两个问题会纠缠不清。
固件 token 配错时，屏幕底栏显示 `auth failed · check token`（**不是** `offline`）。

> **⚠️ 这是「防误入」，不是安全边界。**
> 明文 HTTP，token 在线上裸奔，同网段抓包即可获取，无重放保护也无过期机制。
> 它挡的是「同一个 Wi-Fi 下有人顺手扫端口」，不是定向攻击。
> 接口会返回**会话标题**（prompt 原文）与 **cwd**（本机目录名）；
> 真要严防，用 `HOST=127.0.0.1 pnpm dev` 或防火墙限制来源网段，
> 而不是把 token 加长。

---

## 硬件

**ESP32-035**（3.5" CYD，480×320，XPT2046 电阻触摸，仅 Type-C 口）。

引脚、驱动、背光等**全部为实测值**，见
[firmware/HARDWARE.md](firmware/HARDWARE.md)。
⚠️ 与常见的 2.8" ESP32-2432S028 差异很大，**不要套用 2.8" 的资料**。

---

## 状态含义

| 状态 | 含义 |
|------|------|
| `BUSY` | 正在生成 / 执行工具 |
| `WAITING` | **卡着等你回答**（权限确认 / 选项提问）—— 真正需要你介入 |
| `ERROR` | 工具失败 / 权限拒绝 |
| `IDLE` | 回合正常结束或长时间无活动 |
| `OFFLINE` | 从未上报（多半是没装 hook） |

> ⚠️ `WAITING` 不是「回合结束」。普通的答完一轮是 `IDLE`；
> 只有 agent **真的阻塞着等人回答**才算 `WAITING`。
>
> 这是实测后重定义过的：最初把「回合结束」也算 `WAITING`，结果满屏黄灯、
> 毫无区分度 —— 真正需要你回应的会话反而被淹没了。

---

## 接口

完整契约见 [docs/API.md](docs/API.md)。

| 路径 | 用途 |
|------|------|
| `GET /api/screen` | **给 ESP32 的主接口**（会话维度、字段短、已排好序） |
| `GET /api/snapshot` | 完整快照，供 Web 控制台 |
| `GET /stream` | SSE 实时推送 |
| `GET /api/agents` | ⚠️ 兼容保留的 agent 聚合视图，**固件勿用** |
| `GET /api/diag/backfill` | 各 agent 会话汇聚与回填诊断 |
| `POST /ingest/:agent` | hook 上报入口 |
| `POST /debug/emit` | 手动注入事件（调 UI 时不需要真实 agent） |
| `POST /debug/reset` | 清空所有会话 |
| `/api/control/*` | server 侧已用 `CONTROL_ENABLED=1` 门控（云端默认关，本地 dev 开）；桥接/烧录的常驻入口在 collector「设备管理」页 |

```bash
curl -XPOST localhost:8787/debug/emit -H 'content-type: application/json' \
  -d '{"agent":"codex","state":"BUSY","sessionId":"s1","cwd":"/tmp/demo"}'
```

开了鉴权则再加 `-H "X-Auth-Token: $TOKEN"`（`/health` 除外）。

---

## 配置

全部通过环境变量，见 `server/src/config.ts`：

| 变量 | 默认 | 说明 |
|------|------|------|
| `PORT` | 8787 | 监听端口 |
| `AUTH_TOKEN` | — | 访问令牌。**空 = 不开鉴权**（`/health` 始终免鉴权）|
| `MDNS_ENABLED` | 1 | 设 `0` 关掉 mDNS 广播 |
| `MDNS_NAME` | `agent-dashboard-<机器名>` | mDNS 实例名。默认带机器名以保证多机不重名 |
| `TTL_BUSY_SEC` | 90 | BUSY 多久无事件降级为 **IDLE** |
| `TTL_IDLE_SEC` | 57600 | IDLE 多久后会话被删除（16h）。**同时就是历史会话扫描窗口** |
| `TTL_ERROR_SEC` | 300 | ERROR → **IDLE** |
| `TTL_WAITING_SEC` | — | ⚠️ **已废弃**。WAITING 重定义后刻意不再衰减 |
| `MAX_SESSIONS` | 18 | `/api/screen` 最多返回几条（= 3 页 × 6 格） |
| `MAX_AGENTS` | 8 | `/api/agents` 最多返回几个 agent |
| `SWEEP_INTERVAL_SEC` | 1 | TTL 扫描间隔（纯内存遍历，微秒级）|
| `CONTROL_ENABLED` | 0 | 设 `1` 开启控制端点（桥接/烧录/重启/sysinfo）。本机 dev 开，云端默认关 |
| `LOG_REQUESTS` | — | 设 `1` 打开每请求日志（常驻时默认关闭） |
| `PROBE` | — | 设 `1` 把所有原始上报落盘到 `probe-output/` |

> server 是纯状态机，**不扫盘**——它只收 collector 转发来的已解析事件。
> collector 启动 / 重连时会扫盘**回填** Claude / Codex 最近 16h 的历史会话再推中心，
> 所以 collector 接上后 `/api/screen` 的 `n` 才会涨到几十量级（绝大多数 `IDLE`，属正常）。
>
> 扫描窗口取 collector 的 `TTL_IDLE_SEC`（与 server 同名同默认 16h）。
> 想看更长的历史，改 `TTL_IDLE_SEC` 一个变量即可（必要时同步调大 `MAX_SESSIONS`）。

---

## 许可证与贡献

[MIT](LICENSE)。改动前请先看 [CONTRIBUTING.md](CONTRIBUTING.md)；
安全相关问题见 [SECURITY.md](SECURITY.md)（**不要**开公开 issue）。
