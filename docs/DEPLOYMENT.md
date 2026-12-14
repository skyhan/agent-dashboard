# 部署、架构与设计决策

> 状态：中心 server 已部署到一台云主机，collector 收敛为每台机器上的菜单栏 app（内嵌串口桥），桥接/烧录作为独立设备管理入口。阶段 0–3b 完成。
> 剩余：阶段 4（TLS，按需）、阶段 5（多租户，暂缓）、ESP32 硬件联调（待板子）。
> 本文是 collector 架构 + 云端部署 + 运维 + 冻结决策的活参考。代码结构见 [ARCHITECTURE.md](ARCHITECTURE.md)，数据契约见 [API.md](API.md)，踩坑见 [FINDINGS.md](FINDINGS.md)。以源码为最终事实——行号/字段位置会随代码演进偏移，动手前请核对实际文件。

---

## 1. 架构现状

数据采集从「中心本地扫描」重构为「每台机器跑 collector、中心只收口」。collector 跑在每台 agent 机器上，负责本机全量采集（状态 + 标题 + token + WAITING 回查），把已解析事件转发中心。中心退化为**纯状态机 + 对外服务**，不碰任何本机文件，因此可部署到任意位置（现已上云）。

```
┌─────────────────────────────┐         ┌─────────────────────────────┐
│  设备 A (Mac)               │         │  设备 B                      │
│  Claude/Codex/Pi/     │     │         │  ...                         │
│  WorkBuddy ──hook/扩展│     │         │                             │
│        ▼              ▼     │         │                             │
│   ┌────────────────────┐   │         │   ┌────────────────────┐   │
│   │  collector         │   │         │   │  collector         │   │
│   │  本地 :8788        │   │         │   │  本地 :8788        │   │
│   │  - 插件采集        │   │         │   │  - 插件采集        │   │
│   │  - 富信息解析      │   │         │   │  - 富信息解析      │   │
│   │  - WAITING回查     │   │         │   │  - WAITING回查     │   │
│   │  - 离线队列/重连   │   │         │   │  - 离线队列/重连   │   │
│   │  - 串口桥(推ESP32) │   │         │   │  - 串口桥(推ESP32) │   │
│   └─────────┬──────────┘   │         │   └─────────┬──────────┘   │
└─────────────┼──────────────┘         └─────────────┼──────────────┘
              │ POST /events /enrich (Bearer token)    │
              └───────────────┬────────────────────────┘
                              ▼
                ┌──────────────────────────┐
                │ 中心 server（云端主机）  │
                │  - 纯状态机 store        │
                │  - /events /enrich 收口 │
                │  - /ingest 兼容旧 hook   │
                │  - SSE /api/screen       │
                │  - 不碰任何本机文件      │
                └─────────────┬────────────┘
                              ▼
                    ESP32 / Web 模拟器
```

**切分干净的验收标志**：`server/src` 里只 `import` shared 的 `types`，无任何读磁盘模块。完整目录结构见 [ARCHITECTURE.md](ARCHITECTURE.md)。collector 新增层：

```
collector/src/               # 本机采集 + 转发 + 串口桥
  main.ts                    # 启动 + onReconnect（重跑 backfill + resetPushed）
  config.ts device.ts http.ts
  forwarder.ts               # emit→POST /events；离线队列 + uptime 回退重连
  enricher.ts                # 2s tick：resolveTitle/resolveTokens diff → /enrich；WAITING 回查
  registry.ts                # 活跃会话表 + WAITING 观察表 + resetPushed()
  plugins/{types,claude,codex,pi,workbuddy}.ts
  serial/                    # port.ts + bridge.ts（进程内串口桥）
  control/                   # routes/flash/logbuf/killtree（设备管理页后端）
  paths.ts                   # 兼容 tsx 与 CJS bundle 的路径解析（见 §6）
```

---

## 2. 核心决策（已锁定）

1. **部署形态**：一台 Linux 云主机 + systemd 直部署，**不用 Docker**。glibc ≥ 2.34（RHEL 9 系），Node 20 官方预编译包原生可跑。
2. **TLS 路线**：先「档一 = 纯 IP + HTTP + 非标端口 8787」打通；需要加密时升「档二 = Cloudflare Tunnel」。**云端 server 始终跑纯 HTTP**，TLS 由最外层终结，故「先 HTTP 后 HTTPS」切换成本≈0。
3. **ESP32**：屏幕常插 USB，固件零改动，不走 WiFi/TLS。TLS 由串口桥（已迁入 collector）承担。
4. **控制类端点（串口/烧录/重启/sysinfo）**：云端用 `CONTROL_ENABLED` 门控下线；`serialport` 静态 import 改动态，云端不加载原生模块。
5. **串口桥归属**：迁入 collector（进程内模块），本机收敛为单进程。
6. **域名**：暂不接入自有域名。档一直接用 IP，档二用 `*.trycloudflare.com` 临时域名。
7. **多租户 / 隐私脱敏**：暂缓（单人单设备无需求）。

---

## 3. 冻结的设计决策（勿改）

以下决策已落地，接手时不要自行变更。

**3.1 collector 接管 push 类 agent 的本地收口。** Claude/Codex 的 hook 打 `http://127.0.0.1:8788/ingest/:agent`（collector 本地端口），localhost 零延迟零失败，collector 立即 202 ack 异步转发中心。云断了进本地队列。hook 保留「打不通就静默 exit 0」的退化逻辑，collector 没跑时和原「中心没跑」行为一致。

**3.2 deviceId 字段已备好但中心第一阶段不读。** collector 给每条事件带 `deviceId`（默认 `hostname` 清洗，config `deviceName` 可覆盖）。中心 store key 仍是 `Map<AgentId, Map<sessionId, SessionState>>`，deviceId 粘在 SessionState 上落地为展示字段。多设备维度已打通（SessionView.device + ScreenSession.dv），但 store key 仍是 agent+sessionId，多租户阶段才加 `ownerId`。

**3.3 状态与富信息解耦：快路径 + 慢路径。** 快路径：hook 事件→parser 翻译成裸 `AgentEvent`（不读文件）→立即转发 `/events`。慢路径：enricher 2s tick→`resolveTitle`/`resolveTokens`（mtime 短路）→发现变化发 `/enrich`。

**3.4 /enrich 独立端点而非扩 AgentEvent。** 元数据更新不伴随状态变化，塞不进 `AgentEvent`（state 必填）。`/enrich` 收 `{deviceId,agent,sessionId,title?,tokens?}`，`store.applyEnrich` 只合并粘性展示字段、不碰 state。

**3.5 四个内置插件编译进 collector。** claude / codex / pi / workbuddy 均为 push 类。插件接口 `AgentPlugin` 已定义，宿主可通过 `opts.plugins` 注入自己的插件。

**3.6 shared/ 对 config 零依赖。** `collectBackfillEvents` 等显式收 `ScanConfig{recentWindowMs}`。**关键约束**：`recentWindowMs` 必须等于各自的 `ttl.idleMs`（sweep 删 age>idleMs 的会话，扫描窗口>idleMs 会导致回填进来的会话被秒删）。

**3.7 重连重发用 uptime 回退检测（优于原始设计）。** forwarder 每 5s 探测中心 `/health`，用 `process.uptime()` 回退判定中心是否重启——uptime 单调递增、重启归零，回退是确定性重启信号，不依赖探测时机。检测到重启触发 `onReconnect`：main 重跑 `collectBackfillEvents` 补回历史 + `registry.resetPushed()` 强制 enricher 全量重推 title/tokens（否则 rememberPushed 缓存会让 enricher 误判「没变化」不重推）。纯网络抖动（中心没重启）uptime 不回退，不误触发，队列自己回放即可。

**3.8 中心三端点并存（2026-08-25 收敛：中心不再感知 agent 类型）。** `/ingest` + `/events` + `/enrich` 三端点保留，但 `/ingest` 不再携带 shared parser——body 只认统一 `AgentEvent`（与 `/events` 同构），raw hook payload 的翻译全部在 collector 侧完成。动机：pi 接入时云端旧中心因缺 parser 静默吞事件（见 FINDINGS.md）；收敛后**加新 agent 中心零变更零部署**（AGENT_IDS 是 shared/types.ts 里的数据表，随编译进来）。`/ingest` 收到旧 raw 格式会带 `raw-format-deprecated` 标记记入 raw 页但仍返回 202（容错原则不变：hook 关键路径绝不能被拖慢）。

**3.9 串口桥迁入 collector（进程内模块）。** 串口桥是「HTTP 拉 `/api/screen` + 写 USB」的独立逻辑，需要的三个前提——知道中心地址、持有中心 token、本机常驻——collector 全具备，故收敛为单进程。`SCREEN_URL = centerUrl + '/api/screen'`，零额外配置。串口桥常驻，设备管理页的「停止」=暂停（端口保持、空转不取数），「恢复」=resume。详见 §6。

---

## 4. 数据契约

**AgentEvent**（`shared/types.ts`）：

```typescript
interface AgentEvent {
  agent: AgentId;            // 'claude' | 'codex' | 'pi' | 'workbuddy'
  sessionId: string;
  state: AgentState | 'ENDED'; // BUSY|WAITING|ERROR|IDLE|OFFLINE|ENDED
  cwd?: string; title?: string; detail?: string;
  ts: number; rawEvent?: string;
  transcriptPath?: string;    // WAITING 时带，回查用
  toolUseId?: string;         // WAITING 时带，回查用
}
```

- `POST /events`：`AgentEvent` 或 `{ events: AgentEvent[], deviceId? }`。header `Authorization: Bearer <token>`。202。中心直接 `store.apply`。
- `POST /enrich`：`{ deviceId, agent, sessionId, title?, tokens? }`。202。中心 `store.applyEnrich`。
- `POST /ingest/:agent`：统一 `AgentEvent`（`agent` 字段以 body 为准，与 URL 段不一致时记 `agent-mismatch` 标记）。202。中心直接 `store.apply`。旧 raw hook 格式不再被解析（记 `raw-format-deprecated` 后丢弃）。
- hook 脚本 `scripts/report-event.sh` 打 `127.0.0.1:8788/ingest/:agent`（collector），本地这跳免鉴权，token 统一在 collector→中心那跳。

完整契约见 [API.md](API.md)。

---

## 5. 部署与运维（云主机）

> Linux 云主机（glibc ≥ 2.34，systemd）。以 root 或 sudo 权限运行。

### 首次部署

```bash
# ① 基础软件 + Node.js 20
sudo dnf update -y
sudo dnf install -y git curl
sudo dnf install -y nodejs && node -v          # 若 < v20：
curl -fsSL https://rpm.nodesource.com/setup_20.x | sudo bash -
sudo dnf install -y nodejs
node -v                                        # 应 ≥ v20

# ② pnpm +（可选）镜像
sudo npm install -g pnpm
pnpm config set registry https://registry.npmmirror.com   # 国内网络慢时

# ③ clone + 装 server 依赖
sudo mkdir -p /opt && sudo chown $USER /opt
cd /opt
git clone <你的仓库地址> agent-dashboard
cd agent-dashboard/server
pnpm install
# 仓库无 pnpm-workspace.yaml，各 package 独立。云主机只需 server，
# 不会误装 collector 的 serialport / app 的 electron。
# shared/ 零依赖，build 时随 server 一起编译进 dist/。

# ④ 一键部署（build + systemd unit + token + 启动）
cd /opt/agent-dashboard
sudo ./scripts/install-systemd.sh --token auto
# 脚本输出 token，记下。默认端口 8787（与本地一致），centerUrl 切云端只换 host 不换端口。
```

### 安全组

云厂商控制台 → 安全组 → 入方向放行 TCP 8787。用 IP + 高位端口直连即可，不需要域名。

### 验证（主机上）

```bash
sudo systemctl status agent-dashboard
curl http://127.0.0.1:8787/health                              # {"status":"ok"}
curl -o /dev/null -w "%{http_code}\n" \
  http://127.0.0.1:8787/api/control/bridge                     # 404（已门控下线）
sudo journalctl -u agent-dashboard -f                          # 实时日志
```

### 本机 collector 指向云端

collector 配置窗：`centerUrl` → `http://<公网IP>:8787`，token → 脚本输出的 token。端口与本地一致，只换 host。

验证：collector 日志 heartbeat/events 上云成功；看板（托盘「打开看板」）SSE 实时刷新；串口桥（迁入 collector）自动从 `/api/screen` 拉数据推 USB（需板子）。

### 更新代码

```bash
cd /opt/agent-dashboard && git pull
cd server && pnpm install          # 依赖有变时
sudo ./scripts/install-systemd.sh   # 不传 --token → 沿用 /etc/agent-dashboard.env 旧 token，仅重新 build + restart
```

---

## 6. collector 设备管理（桥接/烧录）

server 上云后远端看板页的控制台/烧录不可用（`IS_LOCAL` 判 hostname 非 localhost 自动禁用）。串口桥接、固件烧录作为**独立于看板的入口**迁入 collector：

- 后端控制路由：`collector/src/control/`（routes/flash/logbuf/killtree，从 server 移植，去 `serial-lock` 改 `isSerialBusy` 回调，去 `denyRemote()` 因 collector 只绑 127.0.0.1）。桥接 `bridge/start`=`resume`、`bridge/stop`=`pause`，保留常驻语义。
- `bridge.ts` 加 `pause()/resume()/state()/isSerialBusy()`：暂停时端口保持、循环空转不取数不写串口；pauseSignal 可重置支持多次 pause/resume。
- `http.ts` 注册 control 路由；control.html 不走 fastify-static，改 routes.ts 里 `readFileSync` + send（见下「页面加载」坑）。
- `collector.ts`：桥在 http 之前起，传 `control: { bridge, log, firmwareDir }`（serial 关闭时 bridge=null，页面仍可用：烧录照常，桥接显示「未启用」）。
- `collector/public/control.html`：独立页面，串口桥接/固件烧录/本机状态三 tab，SSE 日志流。
- 入口：`app/src/main/index.ts` 托盘菜单「设备管理…」→ 独立窗口 `http://127.0.0.1:PORT/control`（与看板窗区别：看板连远端 centerUrl，设备管理连本机 collector）。

**页面加载坑（asar 内 readFileSync）**：安装版 app 打成 asar 后，control.html 必须能从 asar 内读到。踩了两个坑：
1. **fastify-static 失效**：`existsSync(asar内目录)` 在 Electron 主进程对 asar 虚拟路径返回 false（asar 拦截对 existsSync 目录不可靠），导致 `publicDir=null`、static 没注册、`reply.sendFile` 不存在、页面退化成占位符。解法：control.html 不依赖 fastify-static，routes.ts 直接 `readFileSync` + `reply.send`（Electron 进程内 readFileSync 对 asar 内文件可靠）。
2. **files 白名单漏了 dist/public**：electron-builder.json 的 `files` 只列了 `dist/main.cjs`/`preload.cjs`/`renderer/**`，`dist/public/`（control.html）和 `dist/server-public/`（模拟器）根本没进 asar。已补 `dist/public/**/*` 和 `dist/server-public/**/*`。

**路径解析（paths.ts）**：`moduleDir()` 用 `typeof __dirname !== 'undefined' ? __dirname : null`（CJS bundle 原样保留裸 `__dirname`，运行时 Node 注入模块局部值；ESM/tsx 下 typeof 对未声明变量返回 'undefined' 不抛，退 `import.meta.url`）。`resolveDir()` 候选列表 + `existsSync` 校验 + 环境变量覆盖。

> ★ 踩过的三次坑：①`globalThis.__dirname` 永远 undefined（__dirname 是模块局部变量非 globalThis 属性）；②`new Function('return __dirname')()` 拿不到（new Function 有自己作用域，不继承外层模块包裹函数的局部变量）；③`@ts-expect-error` 在 typeof 形式下不触发会误报。最终用 `typeof __dirname` + `@ts-ignore`。

固件目录 `firmwareDir` 解析优先级（高→低）：
1. **config 配置**：`~/.agent-dashboard-collector/config.json` 的 `firmwareDir` 字段（打包安装版推荐此法）—— collector 启动时经 `setFirmwareDir()` 注入 flash.ts；
2. **环境变量 `FIRMWARE_DIR`**：resolveDir 第一优先级（适合 CLI/launchd）；
3. **开发态候选路径**：tsx 退 3 层、bundle 退 2 层自动找仓库里的 `firmware/`。

> ★ 打包安装版 app 不在仓库里，候选路径退不到固件目录，必须靠 1 或 2 指路。在配置窗或 config.json 填固件目录绝对路径即可，无需重新打包（新版 app 已支持 config 注入）。
>
> `FIRMWARE_DIR` / `COLLECTOR_PUBLIC_DIR` 环境变量仍可用于打包版手动指路。

`esbuild.config.mjs` 已加 `cpSync collector/public → dist/public`，设备管理页随包。

> ⚠️ 同类 bug 一并修复：`server/src/config.ts` 的 `probeDir` 原用 `new URL('../../probe-output/', import.meta.url)`，被打进 Electron 进程内兜底 server 时同样会崩，已改用 `resolveDir` + cwd 兜底。`collector/src/paths.ts` 原用 `typeof __dirname` 编译期判断在 tsx ESM 运行时不准（@types/node 让 typecheck 通过但运行时 __dirname 不存在），已改 `globalThis` 运行时实测。

---

## 7. 本机兜底（云不通时）

**结论：能，架构本就支持。** 改 `centerUrl` 这一个变量即可切换，看板 / 转发 / 串口桥三路同时改向。

**兜底步骤**：本机起一个 server（监听 8787）→ 配置窗把 `centerUrl` 改回 `http://localhost:8787` → 三路恢复。

**语义边界（重要预期管理）**：
- 兜底保的是「继续工作」，**不是「历史数据连续」**。本机 server 的 store 是内存 `Map`，刚起来为空，屏幕显示此刻往后的会话；云端攒的历史仍在云端，本地看不到。
- 唯一不丢的是切换期间 collector 没发出去的数据：`forwarder.ts` 离线队列落盘，云恢复或切本地后自动回放补发。时间线是「切换前在云、切换后接上」，中间采集不丢，但屏幕不回放切换前的历史帧。
- 当前切换是**手动**（改配置窗）。自动故障转移需新增探测逻辑且引入「数据进云还是进本地」歧义，**先不碰**。

---

## 8. TLS 路线图

| 阶段 | 形态 | server 改动 | token 安全 | 备注 |
|------|------|-----------|-----------|------|
| 档一 ✅ | 纯 IP + HTTP + 非标端口 | 无 | 明文（中间人可抓） | 已打通，先验证链路 |
| 档二 | Cloudflare Tunnel | 无（加 SSE 心跳） | 加密 | 主机无需开放入站端口，附带临时域名 |
| 将来 | Caddy + 自有域名 + 备案 | 无 | 加密 | 正式长期形态 |

核心：**server 三个阶段都跑纯 HTTP，TLS 始终由最外层终结**。加 HTTPS 不改变任何业务逻辑。

---

## 9. 剩余工作

- **阶段 4｜TLS 升级（档二，按需）**：主机装 `cloudflared` 配 tunnel 指向 `localhost:PORT`；`server/src/routes/stream.ts` 给 SSE 加 30s 心跳保活（Cloudflare 免费版空闲 100s 掐长连接）；collector `centerUrl` → `https://xxx.trycloudflare.com`。
- **阶段 5（远期，暂缓）**：多租户（`store.ts` key 加 `ownerId`，鉴权绑 owner）；隐私脱敏（collector 端 prompt 标题 / cwd 哈希后上云）。
- **ESP32 硬件联调（待板子）**：插上跑 collector 验证端到端推屏 + 烧录全链路。bundle 里 `pioPath` 已正确解析。
- **server 侧遗留清理**：`server/src/serial/bridge.ts` / `bridge-proc.ts` 随 control 门控下线但未删，待确认 collector 串口桥稳定后清理。

---

## 10. 已知限制与风险

- **离线回放乱序**：中心 `apply` 乱序保护仅 1s 容差（`now < prev.updatedAt - 1000` 丢弃）。中心断几分钟积压回放时旧状态可能晚到被打穿，短暂状态回退——下个真实事件纠正。v1 不做事务压缩，接受。根治需按 `(agent,sessionId)` 只留最新态但保留 ENDED 删除指令，逻辑复杂，暂不值得。forwarder.ts 注释已写明。
- **title/tokens 慢路径**：2s 节奏，新会话首次 title/tokens 最多延迟 2s，与改造前一致。
- **token 明文（档一）**：HTTP 下 collector 的 `X-Auth-Token` 明文可被抓取，威胁是伪造心跳灌脏数据 / 读到会话标题（含 prompt 原文，可能涉隐私）。档一为验证用，尽快升档二。
- **`/api/screen` 多设备汇聚视图**：云端 `/api/screen` 是所有设备会话混在一起。当前单设备无影响；多设备阶段需 `?device=xxx` 过滤或串口桥本地按 device 筛。
- **隐私（prompt / cwd 经第三方云）**：国内云主机数据不出境，但内容仍落第三方。可接受则用，不可接受走阶段 5 脱敏。
- **SSE 与 Cloudflare Tunnel**：档二才需处理 100s 掐断。
- **自动故障转移**：当前仅手动切换，不主动做。

---

## 11. 上手检查清单

开工前先读这些文件确认契约（路径相对仓库根）：

- `shared/types.ts` —— AgentEvent / SessionState / SessionView / 状态机定义（含 `tokens?`、`device`）
- `server/src/store.ts` —— apply / applyEnrich / sweep / snapshot / sessionSnapshot / screen
- `server/src/routes/{events,enrich,ingest}.ts` —— 三端点契约
- `server/src/index.ts` / `server/src/config.ts` —— 中心启动流程与配置（含 `controlEnabled` 门控）
- `shared/{backfill,titles,tokens,verify-waiting}.ts` —— 回填/富信息
- `collector/src/{forwarder,main,enricher,registry}.ts` —— 转发 + 离线队列 + uptime 重连 + 慢路径（重点读注释）
- `collector/src/serial/bridge.ts` —— 进程内串口桥（pause/resume/state/isSerialBusy）
- `collector/src/control/` —— 设备管理页后端（routes/flash/logbuf/killtree）
- `collector/src/paths.ts` —— tsx/CJS bundle 路径兼容（见 §6）
- `scripts/report-event.sh` / `install-hooks.sh` —— hook 安装
- [ARCHITECTURE.md](ARCHITECTURE.md) / [API.md](API.md) / [FINDINGS.md](FINDINGS.md) —— 架构、契约、踩坑

> 旧的 `server/src/types.ts`、`server/src/adapters/`、`server/src/titles.ts`、`server/src/tokens.ts` 已删除，内容搬到 `shared/`。若看到引用这些旧路径的文档/注释，以 shared/ 为准。

改造时以源码为准。每步验证后再进入下一步。
