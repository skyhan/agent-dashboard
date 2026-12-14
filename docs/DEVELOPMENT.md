# 开发流程

> **接手本项目的第一份必读文档。**
> 本文说明「改动应该按什么顺序做」，照做能避开绝大多数返工。

---

## ⚠️ 铁律：改 UI 必须先改模拟器

**`server/public/index.html` 是屏幕渲染的唯一权威**（[API.md](API.md) §4 明文规定）。
固件 `firmware/src/ui.cpp` 是它的移植品。

```
     ①改模拟器  →  ②浏览器验证  →  ③同步固件  →  ④编译  →  ⑤烧录实机
     （秒级）      （所见即所得）    （抄数值）    （10s）    （30s）
```

**为什么这个顺序不能颠倒**：

| | 模拟器 | 实机 |
|---|---|---|
| 一次迭代 | **刷新页面，1 秒** | 编译+烧录，约 40 秒 |
| 造测试数据 | 点按钮即可 | 要等真实 agent 活动 |
| 看中间态 | 可暂停、可改参数 | 只能重烧 |

在硬件上调 UI 是**几十倍的时间浪费**。

> 若只改服务端逻辑（适配器、状态机、接口），不涉及绘制，可跳过本节。

### 两边必须同步的东西

改了模拟器的这些值，**必须同步到 `firmware/src/ui.cpp`**：

| 模拟器 (`layout()`) | 固件 (`namespace L`) |
|---|---|
| `padX` `footerH` `gap` | 同名常量 |
| `iconR` `cellPad` `iconGap` `footPadX` | 同名常量 |
| `fName/fState/fProj/fSub/fFoot/fClock` | `F_TITLE/F_STATE/F_SUB/F_FOOT/F_CLOCK` |
| 配色 `COLOR` / `AGENT_COLOR` | `uiInitPalette()` |
| `drawCell()` 的三行 y 比例 | `drawCell()` 同名 |

**核对方法**（改完跑一次）：

```bash
python3 - <<'EOF'
W,H=480,320
padX=2; footerH=22; gap=6
print("colW =", (W-padX*2-gap)//2, " rowH =", (H-footerH)//3)
EOF
```
把结果和固件里注释的实际值对一下，不一致就是漏同步了。

### ⚠️ 模拟器与实机的两个已知差异（不是 bug）

1. **1× 下模拟器看起来大约 1.5 倍** ——
   实机 165 PPI，Mac 屏约 110 PPI，物理密度差异，消除不了。
2. **模拟器比实机更早触发文字截断** ——
   Canvas 等宽字体比 TFT_eSPI 字体更宽。
   **模拟器上看到截断时，实机不一定截断，以实机为准。**
   （中文部分现在两边都是 16px 等宽方块字，差异比纯 ASCII 时小，
   但仍不保证逐像素一致。）

---

## 新增一个 agent plugin 的完整清单

以 pi 接入（2026-08）为参考，改动点分散在五层，漏一处就会「某台机器上永远 OFFLINE」：

**shared 层**：① `shared/types.ts` 的 `AGENT_IDS` / `AGENT_LABELS` 加项；
② 新建 `shared/<agent>.ts`（raw payload → AgentEvent 翻译器）；
③ `titles.ts` / `tokens.ts` / `backfill.ts` 加富信息分支。

**collector 层**：④ `collector/src/plugins/<agent>.ts`（discover 探测 + 注册 parser）；
⑤ `collector/src/collector.ts` 加候选、`collector/src/config.ts` 加开关。

**安装层（双实现，必须同步改）**：⑥ push 型 agent 的采集端资源
（pi 是扩展源码 `collector/assets/`，Claude/Codex 是 hook 配置）：
`scripts/install-hooks.sh` + `uninstall-hooks.sh`，**以及 `app/src/main/hooks.ts`**
（app 内等价 Node 实现，只改脚本不改它，app 用户就装不上）。

**打包层（双路径，必须同步改）**：⑦ 若新增了要塞进 `.app/Contents/Resources/`
的文件：`app/electron-builder.json` 的 extraResources **和**
`app/scripts/package-manual.sh` 的 cp 列表都要加。⚠️ 实际分发走 package-manual.sh
（electron-builder 在当前网络环境基本不用），只改前者是无效的。

**展示层**：⑧ `server/public/index.html`（图标 + 筛选 + demo seed，先改模拟器）；
⑨ `firmware/src/ui.cpp` 同步图标；⑩ 配置 UI 的开关
（`app/src/renderer/index.html` + `config-store.ts` + `collector/public/control.html`）。

**验收**：collector 启动日志「<Agent> 已启用」→ 真实 agent 对话 → 本地 8788 收到事件 →
中心 `/events` 落地 → 看板/固件显示。发版用 collector-release skill。

---

## 常用命令

### 服务端

```bash
cd server
pnpm dev          # 开发（带热重载），http://localhost:8787/
pnpm typecheck    # ★ 改完必跑（注意：这个不产出 dist/）
pnpm build        # 编译到 dist/（tsconfig 是 noEmit，必须走这条）
pnpm start:dist   # 按 launchd 的方式跑产物，复测生产形态
```

> ⚠️ **改了控制台 / 桥接相关代码，只测 `pnpm dev` 是不够的。**
> 服务端有两种运行形态（源码 `src/` 与产物 `dist/`），
> spawn 子进程时的路径推导**不一样** —— 踩过一次：开发下正常，
> 装成服务后点「启动桥接」报 `Cannot find module .../dist/serial/bridge.ts`。
> 见 FINDINGS §4.3 / §4.4。改完请 `pnpm build && pnpm start:dist` 再验一遍。

### 控制台（Web 界面）

`http://localhost:8787/` 现在是一个分 tab 的控制台，模拟器是其中第一个 tab：

| Tab | 作用 |
|---|---|
| 屏幕模拟器 | 原有功能，**未做任何改动**，仍是 UI 的唯一权威 |
| 串口桥接 | 启停桥接进程、看实时输出（替代手动 `pnpm serial:bridge`） |
| 固件烧录 | 仅编译 / 烧固件 / 烧字体 / 整片擦除，实时输出 pio 日志 |
| Agent 数据 | 会话明细、agent 聚合、**原始上报流**、两个 diag 端点的可视化 |
| 服务端 | 进程、监听与鉴权、mDNS、launchd、板子连接、TTL 配置，以及**重启服务** |

支持用 hash 直接打开某一页：`http://localhost:8787/#flash`。

> ⚠️ **控制类接口（启停桥接、烧录）只允许 `localhost` 访问**，
> 与 `AUTH_TOKEN` 配没配无关 —— 服务端默认监听 `0.0.0.0`，
> 而这些接口能 spawn 进程、擦板子，不是「防误入」级别的 token 能兜住的风险。
> 非本机打开页面时按钮会自动禁用并给出提示。需要远程操作请走 SSH。

**「原始上报流」解决的问题**：store 只保留结论，出问题时分不清是
「agent 没上报」还是「上报了但适配器没解析出来」。这个面板把两者区分开 ——
没记录 = 前者（查 hook 配置），有记录但 `parsed=✗` = 后者（查适配器）。

> 命令行方式仍然可用，两者等价：`pnpm serial:bridge`、`pio run -t upload`。

### 造测试数据（不需要真实 agent）

> 开了鉴权的话，下面所有 curl 都要加 `-H "X-Auth-Token: $TOKEN"`，
> 否则拿到 401。令牌看 `./scripts/agent-dashboard url`。

```bash
# 单条
curl -XPOST localhost:8787/debug/emit -H 'content-type: application/json' \
  -d '{"agent":"claude","state":"WAITING","sessionId":"s1","cwd":"/tmp/demo"}'

# 清空
curl -XPOST localhost:8787/debug/reset
```

模拟器页面上也有「造状态」面板和「演示」按钮，一键铺满 6 格。

### 固件

```bash
cd firmware
pio run -e cyd35                 # 编译（不需要插板子）
pio run -e cyd35 -t upload       # 烧录固件
pio device monitor -e cyd35      # 串口 115200
```

> **首次需要配置**：`cp src/config.example.h src/config.h`，
> 只需填 WiFi 与时区 —— 服务端地址由 mDNS 自动发现。该文件不入库。

#### ⚠️ 烧什么，取决于你改了什么

固件、中文字体、分区表是**三份独立烧录**的东西。
`-t upload` **只烧固件**，不会带上字体。按改动对照：

| 你改了什么 | 需要执行 |
|---|---|
| `src/*.cpp` `.h`、`platformio.ini` 编译选项 | `upload` |
| `data/cn16.vlw`（换字号/字体/补字） | `uploadfs` + `upload` |
| `partitions.csv` | `erase` + `uploadfs` + `upload` |

```bash
pio run -e cyd35 -t upload       # 固件   1.0MB
pio run -e cyd35 -t uploadfs     # 字体   2.4MB，1~2 分钟
pio run -e cyd35 -t erase        # 整片擦除
```

三点说明：

**改字体为什么要连固件一起烧** —— `ui.cpp` 里的字体名与字号约定和字体
文件是配套的，只烧字体不烧固件，改了字号时会布局错乱。

**改分区表为什么必须先 `erase`** —— 旧分区表残留会让固件按错误的偏移去找
文件系统，表现是挂载失败、中文消失。

**`erase` 有副作用，别顺手加** —— 它会清空 NVS，而触摸校准参数存在那里
（`touch.cpp` 用 Preferences），擦完开机会重新引导点四个角。

#### 中文字体

屏幕上的中文由 `firmware/data/cn16.vlw` 提供（完整 GB2312，6888 字，1.8MB），
**不在固件里**，位于独立的 LittleFS 分区。

**该文件不入库**（见 `.gitignore`）——字形取自 macOS 自带的 Hiragino Sans GB，
属商业授权字体，不适合随开源仓库分发。**首次构建必须自己生成一次**：

```bash
cd tools && npm install     # 首次：装 opentype.js
./build-font.sh             # 产出 firmware/data/cn16.vlw
cd ../firmware && pio run -e cyd35 -t uploadfs && pio run -e cyd35 -t upload
```

生成一次即可长期使用。换字号、换字体或发现缺字时再重新生成。
非 macOS 平台，或想换成开源字体（如 SIL OFL 授权的 Noto Sans SC），
用环境变量指定字体来源：

```bash
TTC=/path/to/NotoSansSC.ttf ./tools/build-font.sh
TTC=/path/to/Collection.ttc FACE=1 ./tools/build-font.sh   # ttc 选第几个字面
```

**怎么判断字体丢了**：串口日志一看便知。

```
[font]   cn16.vlw found -> will load into cell sprite only   ← 正常
[sprite] after cell loadFont   free= 135456  maxAlloc= ...   ← 字体真的装上了
[font]   ... -> fallback to builtin font                     ← 字体没烧上/挂载失败
```

回落时**不会白屏也不会崩**，只是退化成内置点阵字体——中文整字消失
（「Esp32硬件使用」显示成 `Esp32`），ASCII 和布局仍正常。
看到中文突然变回 ASCII 残渣，补烧一次 `uploadfs` 即可。

⚠️ **中文字体【只装在卡片 Sprite 一个实例上】**，底栏与 `tft` 用的都是
内置点阵字体。字形元数据是每实例各存一份的（实测 87720 字节/份），
装三份会直接把堆吃穿并 panic。想在底栏显示中文前务必先读
[docs/FINDINGS.md](FINDINGS.md) §2.5.1。

> 为什么中文非要额外一个字体文件、为什么砍掉 OTA 分区、
> 为什么用 LittleFS 而不是 SPIFFS —— 见 [FINDINGS.md](FINDINGS.md) §2.7。

---

## 板子连不上服务端

先看串口（`pio device monitor -e cyd35`），心跳日志每 10 秒一行，
`mdns=` 与 `url=` 直接告诉你**当前用的是哪个地址、怎么来的**：

```
[loop] up=42s heap=... src=wifi clk=1 ok=9 fail=0 http=200 mdns=1 url=http://192.168.1.23:8787
```

`src=` 是数据**实际来自哪条通道**（`wifi` / `usb`）—— 见下节。
`clk=` 是**时钟是否有效**，注意它**不等于「NTP 成功」**：串口通道下
时钟由帧里的 `ts` 设置，NTP 可能压根没跑过（那时 `wifi=0` 但 `clk=1`）。

| 现象 | 含义 | 处理 |
|---|---|---|
| `[mdns] no service found` | 没查到广播 | 服务端跑了吗？`dns-sd -B _agentdash._tcp` 验证 |
| `mdns=0` 且 `url=` 是写死的 IP | 回落到兜底地址了 | 若该 IP 已过期，屏幕会一直 offline |
| `mdns=0 url=`（空） | 既没查到也没兜底 | 在 `config.h` 填 `SERVER_BASE_URL` |
| `http=401`，屏幕显示 `auth failed` | 令牌不对 | 见下 |

**mDNS 查不到的常见原因**：它是链路本地协议，不跨路由。
板子与电脑不在同一个二层网络（跨 VLAN / 走了访客网络）、
AP 开了「客户端隔离」时必然查不到 —— 这时只能在 `config.h` 里写死
`SERVER_BASE_URL`。两者是互补关系，填了也仍然优先走 mDNS。

**`auth failed · check token`**：这是**鉴权**问题，不是网络问题
（所以底栏刻意**不显示** `offline`，别去查路由器）。
`config.h` 的 `SERVER_TOKEN` 要与服务端一致：

令牌就是你启动服务端时设的 `AUTH_TOKEN`。用 systemd 部署时
`install-systemd.sh --token auto` 会生成并打印，之后存在 `/etc/agent-dashboard.env`。

> 服务端开了鉴权、而固件没配 token 时，串口在发现阶段就会警告：
> `⚠️ 服务端已开启鉴权，但固件未配置 SERVER_TOKEN`。
> 这个提示来自 mDNS 的 TXT 记录（只广播「需不需要 token」，**不含 token 本身**），
> 所以在第一次 HTTP 请求之前就能看到。

---

## USB 串口通道（WiFi 连不上时用）

有些网络环境下 WiFi 这条路走不通：企业办公网常见 **WPA2 Enterprise**
（802.1X 要用户名+密码，两参数的 `WiFi.begin()` 传不了凭据），
访客网络则常开**客户端隔离**（能拿到 IP 但 TCP 连不通同网段的 Mac，
现象是 `HTTP -1` 且服务端收到 0 个请求，写死 IP 也没用）。

这时用 USB 线送数据 —— 线本来就插着，不需要任何额外硬件。

```bash
cd server && pnpm serial:bridge     # 每 2 秒往串口推一帧
```

> 也可以在控制台的「串口桥接」页点按钮启停，两者等价（见上文）。

> ⚠️ **服务端必须已经在跑**（`pnpm dev` 或 launchd 服务）。桥接脚本是
> 从 `127.0.0.1:8787/api/screen` **拉**数据再转发的，不是自己算的 ——
> 因为 store 是**进程内存**状态（无磁盘持久化），由 hook 事件 POST 到
> 那个运行中的服务端进程里累积。另起一个进程 `import store` 只会拿到
> 一个**全新的空 store**，屏幕就会一直显示 `no active sessions`。

板子侧规则是**谁送到就用谁的**：脚本开着就走串口，
Ctrl-C 关掉后 6 秒内自动回落 WiFi。两边都不用改配置、不用重烧。
心跳日志的 `src=usb` / `src=wifi` 告诉你当前实际在用哪条。

**板子侧不依赖 HTTP**：串口是点对点的，没有寻址问题，
所以板子那边 mDNS / URL / 超时 / 401 整套都不需要了。
传的 JSON 与 `GET /api/screen` 的响应体**逐字节相同**（桥接脚本
原样转发，不解析不重组），固件两条通道也共用同一个 `netApplyJson()` 解析
—— 所以不可能出现「插着线正常、拔了线就出问题」这类分歧。

> ⚠️ **串口同一时刻只能被一个程序占用**。桥接脚本跑着的时候，
> `pio device monitor` 看不了日志、`pio run -t upload` 也烧不了固件
> （报 `multiple access`）。**烧录前先 Ctrl-C 停掉脚本。**
> 好在脚本会把板子的日志透传到自己的控制台，平时不用另开 monitor。
>
> 走控制台的话这一步是**自动的**：服务端有一把串口锁，桥接开着时点烧录
> 会直接被拦下并告诉你该去哪停，不会真去抢端口（烧录中途被抢占可能把板子写成砖）。
> 例外是「仅编译」，它不碰串口，桥接跑着也能用。

> ⚠️ **屏幕内容闪烁（标题变 Untitled、项目名忽有忽无）= UART 缓冲溢出。**
> ESP32 的硬件 RX 缓冲**默认只有 256 字节**，而一帧 JSON 上千字节。
> 115200 波特下装满 256B 只需 **22ms**，`loop()` 里 `render()` 重绘一次就
> 远超这个时间 —— 溢出的字节被硬件直接丢掉。
> 阴险之处：实测随机丢字节 200 次，**107 次仍是合法 JSON**，于是屏幕
> 显示「残缺但看似正常」的内容，而不是明显报错。
> 修法是 `Serial.setRxBufferSize(8192)`，**必须在 `Serial.begin()` 之前**
> 调用（之后调用只会静默失效）。推导过程见 `main.cpp` setup() 的注释。

**为什么打开串口不会把板子搞重启**：CH340 的 DTR 接 GPIO0、RTS 接 EN，
烧录工具正是靠拉这两根线模拟「按住 BOOT 再点 RST」。但电路里的两级三极管
**看的是两根线的"差异"而非电平** —— 两根保持一致时芯片完全无感。
所以 `openNoReset()` 用 `autoOpen:false` + `hupcl:false`，
打开后立刻把 DTR/RTS 设成相同值。细节见 `server/src/serial/port.ts`。

排障用只读探针（不发送任何字节，只验证「开端口不重启」）：

```bash
cd server && pnpm serial:probe
```

> 若报 `Operation not permitted`，这是 **macOS 权限问题不是代码问题**
> （底层 `tcsetattr` 被拒，特征是 `tcgetattr` 读得动、写不动；
> 同一台机器上 `pio device monitor` 会报同样的错）。
> 去「系统设置 → 隐私与安全性 → 完全磁盘访问权限」勾上终端 App，
> 然后**完全退出终端再重开**。

---

## 烧录失败排查（按概率排序）

**① 串口被占用**（最常见）

```
A serial exception error occurred: ... multiple access on port?
```
上一次的 `pio device monitor` 还在后台跑。

```bash
pkill -f "pio device monitor"
```

**养成习惯**：monitor 用完 `Ctrl+C` 退出再烧录，
不要把 `upload && monitor` 串成一条命令反复执行。

**② 连不上（卡在 `Connecting......`）**

手动进下载模式：按住 **BOOT** → 按一下 **RST** → 松开 RST →
看到 `Connecting` 有反应后松开 BOOT。

**③ 用了纯充电线**

板子会亮，但电脑看不到 `/dev/cu.usbserial-*`。换数据线。

**④ `termios.error: (1, 'Operation not permitted')`**

```
termios.tcsetattr(fd, termios.TCSANOW, ...)
termios.error: (1, 'Operation not permitted')
```

**这不是串口被占用，也不是权限位问题**——设备是 `crw-rw-rw-`，
`open()` 和 `tcgetattr()` 都成功，只有设置波特率的 `tcsetattr()` 被拒。
这是 macOS 的 TCC 授权：当前进程没有被授予访问 USB 设备的权限。

解决：系统设置 → 隐私与安全性 → **完全磁盘访问权限**（或「App 管理」），
把你的终端 App 加进去，然后**重启终端**。

> ⚠️ **AI agent 通常无法自行绕过这一步**（加 `sudo` 或关沙箱都没用），
> 需要由用户在自己的终端里执行烧录。排查时可用这段确认是不是 TCC：
>
> ```bash
> PORT=$(ls /dev/cu.usbserial-* | head -1)
> python3 -c "
> import termios,os,sys
> fd=os.open(sys.argv[1],os.O_RDWR|os.O_NOCTTY|os.O_NONBLOCK)
> a=termios.tcgetattr(fd); a[4]=a[5]=termios.B115200
> try: termios.tcsetattr(fd,termios.TCSANOW,a); print('OK 可以烧录')
> except Exception as e: print('被 TCC 拦截:',e)
> " "$PORT"
> ```
>
> 另外别改用 `/dev/tty.usbserial-*`：那个会阻塞等载波信号，
> `cu.*` 才是烧录该用的节点。

---

## 提交前检查

```bash
cd server && pnpm typecheck        # 服务端类型
cd ../firmware && pio run          # 两个 env 都编译
```

改了 UI 的话，额外确认模拟器与固件的布局常量已同步。

---

## 项目当前状态

| 部分 | 状态 |
|---|---|
| 服务端（统一 AgentEvent 契约，不感知 agent 类型） | ✅ 已实测验证 |
| 适配器（claude / codex / pi / workbuddy） | ✅ 仅 collector 侧引用 |
| Web 模拟器 | ✅ 480×320 |
| 数据契约 | ✅ 已冻结（[API.md](API.md)） |
| 固件 | ✅ 实机运行中 |
| 硬件参数 | ✅ 全部实测（[HARDWARE.md](../firmware/HARDWARE.md)） |
| USB 串口通道 | ✅ 实机验证（WiFi 不通时的兜底，已迁入 collector 进程内） |
| collector Electron app + 自动更新 | ✅ 实机运行（[APP.md](APP.md)） |

**后续主要是显示效果的持续优化。**
可选增强见 [PLAN.md](PLAN.md) §6。
