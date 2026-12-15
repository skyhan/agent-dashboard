# 架构与代码结构

> 描述**当前实现**。为什么这样设计见 [PLAN.md](PLAN.md)，
> 数据契约见 [API.md](API.md)。

---

## 数据流

系统分三层：**collector**（每台 agent 机器上的菜单栏 app，本机采集 + 转发 + 串口桥）→ **中心 server**（云端单机，纯状态机 + HTTP/SSE API）→ **展示层**（ESP32 固件、Electron 桌面 app 与桌宠、Web 控制台，三者消费同一份 `/api/screen`）。换展示端不动采集与状态机。

```
┌────────────────────────────────────┐        ┌────────────────────┐
│  本机 (Mac) — collector 菜单栏 app  │  HTTP  │   ESP32-035 3.5"   │
│                                    │  2s    │  480×320 彩屏      │
│  Claude Code ──hook──┐             │ 轮询   │  XPT2046 触摸      │
│  Codex       ──hook──┤             │ ─────► │                    │
│                      ▼             │        │                    │
│  Pi / WorkBuddy ──hook/扩展──►     │  USB   │                    │
│                                    │ ─────► │                    │
│   collector 本地 :8788             │ 串口桥 │  └─────────────────┘
│   - 插件采集→AgentEvent            │        ┌────────────────────┐
│   - 富信息解析 / WAITING回查        │ ◄──SSE─┤ 浏览器看板         │
│   - 离线队列 + uptime 重连         │        │ (loadURL centerUrl) │
└─────────────────┬──────────────────┘        └────────────────────┘
                  │ POST /events /enrich (Bearer token)
                  ▼
        ┌──────────────────────────┐
        │ 中心 server（云端主机）   │
        │  - 纯状态机 store        │
        │  - /events /enrich 收口 │
        │  - /ingest 兼容旧 hook   │
        │  - SSE /api/screen       │
        │  - 不碰任何本机文件      │
        └──────────────────────────┘
```

云不通时本机兜底起 server，改 collector 配置窗的 `centerUrl` 即切回，详见
[DEPLOYMENT.md](DEPLOYMENT.md) §7。串口桥接 / 固件烧录
的入口在 collector「设备管理」页（`/control`），不在云端看板页。

**四个 agent、两种机制，统一成同一套事件契约**：

| Agent | 机制 | 说明 |
|---|---|---|
| Claude Code | hook | 官方 hook，事件最全 |
| Codex | hook | 官方 hook，需在设置里信任一次 |
| Pi | 扩展 API | 装一个 .ts 扩展，向 collector POST 生命周期事件 |
| WorkBuddy | hook | 官方 hook，`Stop` 表示可续跑、`FinalStop` 才是回合结束 |

**⚠️ 状态与标题走的是两条独立链路，别混为一谈**：上表说的是**状态**。
**标题**的机制完全不同，且各 agent 之间也不一致：

| Agent | 标题来源 | 触发方式 | 改名后多久上屏 |
|---|---|---|---|
| Claude / Codex / Pi | 读 transcript 文件 | **惰性**：快照时按需读，带 mtime 短路 | ≤2s |
| WorkBuddy | 会话 JSONL + 会话 DB | **惰性**：绕过缓存直接问会话读取器 | ≤2s |

WorkBuddy 的手动改名可能只更新数据库、不改 JSONL mtime，所以它单独走一条
不依赖文件时间的路径；其余 agent 的标题就写在 transcript 里，随手读就有，
适合惰性。

> **四个 agent 都支持手动改名**，所以「标题几乎不变」这个假设是错的
> （实测单会话最多写过 55 条 `custom-title`）。两条链路的周期都是按
> 「改完名多久能看到」定的，不是按「省资源」定的。

**上下文用量是第三条链路**，与上面两条又都不同（`tokens.ts`）：

| Agent | 用量来源 | 更新时机 |
|---|---|---|
| Claude | transcript `message.usage` 四项相加 | 每条 assistant 消息 |
| Codex | rollout `payload.info.last_token_usage.total_tokens` | 每条有效 `event_msg/token_count` |
| Pi | 会话 jsonl 里的 usage 记录 | 每条 assistant 消息 |
| WorkBuddy | 会话 DB 的 token 字段 | 每条 assistant 消息 |

Codex 取最近一次模型请求用量作为上下文近似值，允许压缩后下降；不使用跨请求累计的
`total_token_usage`，也不重复加上已包含的缓存输入和推理输出。没有有效最近用量时不回退到累计值。

WorkBuddy 的用量与标题同源，都从它自己的会话存储里读；其余 agent 直接解析
transcript/rollout。

> ⚠️ 早先为某个桌面应用读过 SQLite（`node:sqlite`，需 Node 22.5+）。那条通道
> 已移除，现在不再依赖 `node:sqlite`，Node 20 即可。
> 只是这一项功能悄悄消失，排查时容易误判。

**固件怎么找到服务端**：不写死 IP。服务端启动时 mDNS 广播
`_agentdash._tcp`，固件开机按服务类型查询，拿回当场解析的 IP + 端口。
DHCP 换号不影响，查不到时回落到 `config.h` 里的兜底地址（见 [API.md](API.md) §8）。

---

## 目录结构

```
agent-dashboard/
├── shared/                 两端共享，对 config 零依赖
│   ├── types.ts            ★ 事件契约、状态枚举、AGENT_IDS（数据表）、SessionState
│   ├── claude.ts codex.ts pi.ts workbuddy.ts    各 parser（仅 collector 引用）
│   ├── backfill.ts         历史会话回填
│   └── titles.ts tokens.ts verify-waiting.ts   富信息解析 + WAITING 回查
│
├── server/                 中心 = 纯状态机 + 对外服务（上云跑单机）
│   ├── src/
│   │   ├── index.ts         入口（registerControl 门控）
│   │   ├── config.ts        环境变量配置（含 controlEnabled / mdnsEnabled）
│   │   ├── auth.ts          Token 鉴权（onRequest 钩子，/health 豁免）
│   │   ├── mdns.ts          mDNS 广播（仅本地模式）
│   │   ├── store.ts         内存状态机 + TTL 衰减 + 视图投影
│   │   ├── routes/          events / enrich / ingest / api / stream / control
│   │   └── control/ serial/ 控制端点 + 串口桥（门控下线，云端不加载 serialport）
│   └── public/index.html    ★ Web 模拟器（单文件，无构建）
│
├── collector/              每台 agent 机器上的采集 + 转发 + 串口桥
│   ├── src/
│   │   ├── main.ts collector.ts   启动 + onReconnect（backfill + resetPushed）
│   │   ├── config.ts device.ts http.ts
│   │   ├── forwarder.ts     emit→POST /events；离线队列 + uptime 重连
│   │   ├── enricher.ts      慢路径：resolveTitle/resolveTokens diff → /enrich；WAITING 回查
│   │   ├── registry.ts      活跃会话表 + WAITING 观察表
│   │   ├── plugins/         claude / codex / pi / workbuddy（均 push）
│   │   ├── serial/          port.ts + bridge.ts（进程内串口桥，pause/resume）
│   │   ├── control/         routes/flash/logbuf/killtree（设备管理页后端）
│   │   └── paths.ts         tsx/CJS bundle 路径兼容
│   └── public/control.html  ★ 设备管理页（串口桥接 / 固件烧录，独立入口）
│
├── app/                    Electron 菜单栏 app（内嵌 collector）
├── firmware/                ESP32 固件（PlatformIO）
│   ├── platformio.ini       ★ 引脚/驱动/字体全部配置
│   ├── partitions.csv       ★ 自定义分区（砍 OTA 给字体腾地方）
│   ├── data/cn16.vlw        中文字体 1.8MB（独立烧 -t uploadfs）
│   ├── HARDWARE.md          ★ 硬件实测参数
│   └── src/                 main/ui/net/serial_link/touch/config.example.h
│
├── scripts/
│   ├── install-hooks.sh     装 hook
│   ├── uninstall-hooks.sh   一键回滚
│   ├── report-event.sh      被 hook 调用的上报脚本（打本地 :8788）
│   └── install-systemd.sh   云端 systemd 部署脚本
│
├── tools/                   构建期工具（不参与运行时）
│   └── build-font.sh make-vlw.js ttc-extract.js
│
└── docs/
    ├── PLAN.md              设计决策记录（为什么这样做）
    ├── ARCHITECTURE.md      本文（现在是什么样）
    ├── DEPLOYMENT.md     部署 / 架构 / 冻结决策 / 云端运维
    ├── API.md               ★ 数据契约（固件按这个写）
    ├── DEVELOPMENT.md       ★ 开发流程（改 UI / 烧录必读）
    ├── FINDINGS.md          ★ 实测结论与踩坑记录
    └── HOOKS-SETUP.md       hook 安装说明
```

> server 的采集逻辑（旧 `adapters/` `titles.ts` `tokens.ts`）已删除并搬到 `shared/`。
> 2026-08-25 契约收敛后，中心只 `import` shared 的 `types.ts`（AGENT_IDS 是随
> 编译进来的数据表），所有 agent 专属 parser 仅 collector 侧引用——中心对
> agent 类型保持无知，加新 agent 时中心零变更、零部署，这是中心可上云的前提。

---

## 关键设计：适配器隔离

所有 agent 特有的逻辑**只存在于 `shared/` 里，且仅 collector 侧引用**。
适配器把各自的信号翻译成统一的 `AgentEvent`（边缘翻译一次），collector 拿到后转发中心，
之后链路完全共享——中心没有任何 agent 分支，收到什么就存什么：

```
shared/*.ts  →  AgentEvent  →  collector.forwarder  →  server store.apply()  →  三种视图投影
                                                                                ├─ /api/screen  (固件)
                                                                                ├─ /api/snapshot (模拟器)
                                                                                └─ SSE          (模拟器)
```

**新增一个 agent 只需要写一个适配器**（放 `shared/` + `collector/src/plugins/` 接入），不用碰 store、路由或固件。

---

## 状态机

五个状态，语义见 [API.md](API.md) §3。核心是 TTL 衰减：

| 迁移 | 阈值 | 环境变量 |
|---|---|---|
| BUSY → IDLE | 90s | `TTL_BUSY_SEC` |
| ERROR → IDLE | 5min | `TTL_ERROR_SEC` |
| IDLE → 删除 | 16h | `TTL_IDLE_SEC` |
| WAITING → 删除 | 16h | `TTL_IDLE_SEC`（兜底，非降级）|

> **为什么需要 TTL**：事件驱动有个固有缺陷 —— agent 崩溃时最后一个事件
> 停在 BUSY，屏幕会永远显示绿灯。TTL 是兜底。
>
> **WAITING 不做降级**（挂起 20 分钟是正常的，降级等于关掉提醒），
> 它靠回查 transcript 确认是否已被回答。但进程被杀等情况下回查也失效，
> 所以另有 **16h 兜底删除**（直接移除会话，不是降级）。
> 详见 [API.md](API.md) §5 与 [FINDINGS.md](FINDINGS.md) §1.5。
>
> **`TTL_IDLE_SEC` 还兼任历史会话扫描窗口**：`backfill.ts` 的启动回填与
> collector 的 `scan.recentWindowMs` 都取这个值。两者必须相等，否则扫进来的
> 会话会被 sweep 立刻删掉。调窗口只需改 `TTL_IDLE_SEC`，不用改代码。

---

## 服务端接口

| 接口 | 用途 |
|---|---|
| `GET /api/screen` | **固件主接口**，精简字段，会话维度 |
| `GET /api/snapshot` | 模拟器用，字段名完整可读 |
| `GET /stream` | SSE，模拟器实时更新 |
| `POST /ingest/:agent` | 统一 AgentEvent 兼容入口（旧 raw 直打时代的别名，正常链路 hook 打本机 collector） |
| `POST /debug/emit` | **造任意状态**，调 UI 时不需要真实 agent |
| `POST /debug/reset` | 清空所有会话 |
| `GET /health` | 存活探测。**唯一免鉴权的路径** |

设了 `AUTH_TOKEN` 时，除 `/health` 外全部需要凭据（`Bearer` / `X-Auth-Token` /
`?token=` 三种写法等价）。鉴权以 `onRequest` 全局钩子实现，
注册在所有路由**之前**，见 `server/src/auth.ts`。

完整契约见 [API.md](API.md)。

---

## 本地运行

```bash
cd server && pnpm install && pnpm dev
# → http://localhost:8787/  打开即模拟器
```

四个 agent 都需要装 hook 或扩展（见 [HOOKS-SETUP.md](HOOKS-SETUP.md)），
没装的在屏幕上显示 `OFFLINE`。
