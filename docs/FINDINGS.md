# 实测结论与踩坑记录

> **这些结论全部来自真实运行，不是推测。改动相关代码前请先读对应条目。**
>
> 新人入门请先看 [DEVELOPMENT.md](DEVELOPMENT.md)；
> 代码结构看 [ARCHITECTURE.md](ARCHITECTURE.md)。

---

## 铁律（违反会造成真实损害）

1. **绝不修改仓库外的任何文件。**
   `~/.claude/settings.json`、`~/.codex/config.toml` 只能由**用户手动**
   执行 `scripts/install-hooks.sh`。脚本可以写，安装动作由用户自己做。

2. **绝不让上报接口返回 4xx/5xx 或阻塞。**
   hook 是**同步阻塞 agent 执行**的。仪表盘再重要也不能拖慢用户干活。

3. **绝不使用递归删除命令**（`rm -rf` 等）。单文件删除要先确认存在。

4. **不要基于假设写状态逻辑。** 各 agent 的行为都已实测，见下文。

---

## 一、服务端

### 1.1 找 transcript 首条用户消息：不能截固定头部，也不能命中首条 user 就停

两个都踩过，都会让标题**静默变空**：

**其一，别读固定的前 N KB。** 直觉上首条用户消息就在开头，实测完全不成立：
60 个样本里首条 `user` 记录的字节偏移**中位数 337KB、最大 1.46MB**
（有个会话的首条 user 记录自身就有 1.46MB，粘了超大内容）。
固定窗口会把它整条截断 → 解析失败 → 标题永久为空。

**其二，扫到第一条 `user` 记录不能就返回。** 它常常整条都是注入块
（`<local-command-caveat>`、`<command-name>/reload-skills</command-name>`），
过滤后为空，真正的用户输入可能在第 7 条才出现。全量比对 134 个 transcript
时正是靠这个抓出 6 个回归。

**正解**：流式按行读，过滤后非空才停，并设一个扫描条数上限
（防止通篇注入的会话退化回全量读）。改造后实测快 **2.7×**
（2.49ms → 0.93ms/次），且行为与全量读**逐条一致**（134/134）。

### 1.1.1 标题缓存：靠 mtime 短路，而不是靠拉长 TTL

**四个 agent 都支持手动改名**，所以「标题几乎不变」这个假设是错的——
实测单个会话最多写过 **55 条** `custom-title` 记录。原来靠 30s TTL 压成本，
代价是改完名最坏要等半分钟。

正解是缓存里记一份 mtime，TTL 到期后先 `stat`：文件没动过就直接续期复用，
连读都不读。改名必然改 mtime（`custom-title` 是追加写入的），所以
mtime 没变 ⇒ 标题不可能变。`stat` 实测 0.012ms，比重新解析省 **77×**——
于是 TTL 可以放心压到 2s，成本反而比原来更低。

⚠️ mtime 要在**解析之后**取。若取解析前的 mtime、配上解析后的内容，
解析期间发生的追加就会被永久错过。

### 1.2 Claude 的 `Notification` 映射不能删

`claude.ts` 里有一条看似多余的 `Notification: 'IDLE'`。

**它必须保留。** `parseClaudeEvent()` 开头有：

```ts
let state = STATE_BY_EVENT[eventName];
if (!state) return null;      // ← 查不到映射的事件在这里就被丢弃
```

删掉它，后面按 `notification_type` 分流的代码**永远执行不到**，
`permission_prompt` / `elicitation_dialog` 再也不会点亮 WAITING。
表里的 `'IDLE'` 只是**默认值**，不是最终结论。

> 曾经真的这么删过一次，靠单测才发现。

### 1.3 WAITING 的全量触发源

各 agent 的问询工具**各叫各的名字**，照搬会让那一侧完全静默：

| 来源 | Claude | Codex | pi |
|---|---|---|---|
| 问询工具 | `AskUserQuestion`、`ExitPlanMode` | `request_user_input`、`request_permissions` | 扩展侧模式匹配（`question`/`ask*`/`*confirm*`，见 `shared/pi.ts` ASK_TOOL_PATTERNS） |
| 权限审批 | `PermissionRequest`、`Elicitation` | `permission_request` | — |
| 通知子类型 | `Notification` 的 `permission_prompt` / `elicitation_dialog` | — | — |

⚠️ pi 的问询工具由扩展自行注册（如官方示例的 `question`），没有官方白名单，
故用模式匹配而非固定名单——故意宽松，误判代价只是多亮一盏黄灯，漏判是用户干等没提醒。

⚠️ `EnterPlanMode` 实测**不阻塞**（延迟 0.0s），**切勿加入 `ASK_TOOLS`**。

**判定阻塞的量化方法**：统计 `tool_use → tool_result` 延迟中位数。
133 份真实 transcript 显示 `AskUserQuestion` 346.9s、`ExitPlanMode` 171.2s，
而 Bash 0.2s、Edit 1.1s、Read 0.0s —— **高出 2~3 个数量级，是干净的离群点**。

### 1.4 ESC 取消会让 WAITING 永久卡死

用户按 ESC 取消问询时，**不会产生任何事件**，会话会永远停在 WAITING。

**解法**：回查 transcript —— 若发现该 `tool_use` 之后已有新内容，
说明问询已被回答或取消，降级为 IDLE。见 `store.ts` 的 `verifyWaiting`。

### 1.5 WAITING 僵尸：`verifyWaiting` 兜不住的两种情况

§1.4 的回查有前置条件（`store.ts`）：

```ts
if (s.state === 'WAITING' && s.transcriptPath && s.toolUseId)
```

**没有 `transcriptPath` 的会话根本进不了这条兜底路径。** 实测踩到两种：

1. `/debug/emit` 造的测试数据 —— 没有 transcript 文件，回查无从查起；
2. 带 hook 的 agent 在 WAITING 时**进程被杀** —— 不发 `SessionEnd`，
   transcript 里那个 `tool_use` 也永远等不到 `tool_result`。

叠加上「WAITING 刻意不降级」，结果是**永久僵尸**：
实测两条假会话在屏幕上卡了 **17.5 小时**，还占着最高显示优先级。

**解法**：`sweep()` 里给 WAITING 加超长兜底删除（不是降级，是直接移除）。

⚠️ **阈值必须用 `TTL_IDLE_SEC`（默认 16h），不要用 `TTL_WAITING_SEC`（15min）。**
15min 正是 §1.3 论证过要否掉的方案，会误杀真实等待（`AskUserQuestion`
响应中位数 346.9s，长尾远不止）。十几小时远超任何真实等待，只兜「再也没人
来解除」的底，原设计意图完整保留。

**排查手法**：`/api/snapshot` 里 `sinceSec` 异常大（几万秒）且没有 `title`
的会话，基本就是这类僵尸。

### 1.6 启动回填

服务端重启后内存清空，屏幕上只剩 OFFLINE，会话数分母会突变。
启动时扫盘回填各 agent 近 16h 的历史会话。

⚠️ **扫描窗口不是独立常量，而是取 `TTL_IDLE_SEC`**（`config.recentWindowMs()`，
各端共用）。两者必须相等：扫描窗口大于 TTL 时，
回填进来的会话会在下一次 sweep（默认 1s）被立刻删掉，白扫一遍；
小于 TTL 则 hook 上报的会话能活 16h、回填的只能追溯更短，同一块屏幕
两套口径。早期两边各写一个 12h 常量，改一处忘一处的风险很高，故改为同源。

**冷启动后 `n` 是几十量级属正常**，不是重复计数 —— 它包含所有非 OFFLINE
会话（含 IDLE）。真正「在忙/在等你」的数量要看 `st` 字段自行统计。

### 1.6.1 ★ 回填的「活跃时间」不能用 mtime —— Claude 会批量回写文件

**现象**：重启服务后，屏幕上冒出一堆几天前的 Claude 对话，
且它们的 IDLE 时长**一模一样**（实测 8 条同为 `40m 58s`）。

**根因**：Claude Code 在自身启动 / 刷新会话列表时，会往一批 transcript 尾部
追加**客户端元数据记录**（`last-prompt`、`custom-title` —— 注意这类记录
**没有 `timestamp` 字段**）。这一下把一整批文件的 mtime 刷成同一时刻：

| 文件 mtime | 最后一条**真实对话** | 差距 |
|---|---|---|
| 08-05 14:48:03 | 2026-07-30T12:55:42Z | 6 天 |
| 08-05 14:48:03 | 2026-08-03T11:34:46Z | 2 天 |
| 08-05 14:48:04 | 2026-08-03T13:40:38Z | 2 天 |

于是两件事同时发生：扫描窗口把这些陈旧会话全放进来（因为 mtime 很新），
而 `ts = mtimeMs` 又让它们的 `since` 完全一致 —— 屏幕上就是一排
时长分毫不差的 IDLE。**时间戳一致本身就是「时间来自同一次批量写入」的铁证。**

**修法**（`backfill.ts`）：活跃时间取 **transcript 内最后一条带 `timestamp`
的真实对话记录**（`type` 为 `user`/`assistant` 且非 sidechain），
解析不到才退回 mtime。且扫描窗口要拿这个真实时间**再筛一次** ——
开头那道 mtime 预筛只为省 I/O，挡不住被 touch 过的陈旧会话。

取所有可解析 timestamp 的**最大值**而非直接取末条：超大文件走的是
「只读尾部」分支，截断后首条可能是半行，且不能假设记录严格单调递增。

> **一句话**：`mtime` 回答的是「文件何时被写过」，不是「人何时说过话」。
> 凡是要表达「最后活跃」的地方都不能用它。
> 反过来，`titles.ts` / `tokens.ts` 用 mtime 做**缓存失效**是正确的 ——
> 那里问的恰好就是「文件动没动过」。

实测修复前后：11 条（8 条假时间）→ 4 条，且时间各不相同。
`/api/diag/backfill` 现在同时返回 `ageSec`（真实）与 `mtimeAgeSec`，
**两者差很多就说明文件被 touch 过**，下次一眼可查。

### 1.7 Codex hook 需要手动信任

装完 hook 后，Codex 还要在「设置 > 钩子」或 `/hooks` 里**信任一次**，
否则 hook 不会执行，且没有任何报错。

### 1.8 ★ 双份实现/双份打包路径，改一半必现「某侧永远 OFFLINE」

hook 安装有**两份等价实现**（`scripts/install-hooks.sh` 与 `app/src/main/hooks.ts`），
app 打包有**两条路径**（`app/electron-builder.json` extraResources 与
`app/scripts/package-manual.sh` 的 cp 列表）。它们没有共享代码，靠约定同步。

pi 接入时只改了脚本侧：本机（跑仓库源码/脚本）一切正常，Mac mini
（装打包 app）上「Pi 未检测到」且 app 内安装报「扩展源不存在」——
package-manual.sh 是实际分发路径（electron-builder 因网络环境基本不用），
它没把 `pi-extension.ts` 塞进 Resources，app 内实现也就装不上。

> **一句话**：改任何「要装到用户机器上」的东西，清单见
> [DEVELOPMENT.md](DEVELOPMENT.md)「新增 agent plugin 清单」的⑥⑦两步，
改完必须在**打包产物**里验证（解 zip 看 Resources），本机 dev 环境验证不了这两步。

### 1.9 中心不感知 agent 类型，但 AGENT_IDS 仍随代码分发

2026-08-25 契约收敛后中心 `/ingest` 只认统一 AgentEvent，加新 agent 中心代码
零变更——但前提是**云端代码不旧于 shared/types.ts**：pi 接入时云端旧中心的
`AGENT_IDS` 不含 pi，`/events` 直接把它拒成 unknown-agent，事件静默丢。
现象是 collector 日志一切正常、看板就是没数据。所以「零部署」指的是第六个
agent 起；新 agent 首次上云仍需同步一次云端（`/api/control/raw` 页能看到
`unknown-agent` 拒绝记录，是定位这类问题的第一现场）。

---

## 二、固件 / 硬件

> 硬件参数（引脚、驱动、分辨率）见
> [../firmware/HARDWARE.md](../firmware/HARDWARE.md)，此处只记流程性的坑。

### 2.1 `build_flags` 里不能写行内注释

```ini
-D FOO=1 ; 说明        # ❌ 分号不在行首时不是注释，
                       #    整段会被当成 flag 传给编译器
```
必须把注释写在**独立行**。这个坑一次踩了 7 处。

### 2.2 `build_flags_extra` 不存在

PlatformIO 会警告并忽略，导致 C++17 静默失效。
正确写法是 `build_unflags = -std=gnu++11` 加上在 `build_flags` 里写
`-std=gnu++17`。

### 2.3 烧录失败：串口被占用（最常见）

```
A serial exception error occurred: ... multiple access on port?
```
上一次的 `pio device monitor` 还在后台。`pkill -f "pio device monitor"`。

### 2.4 工具链下载：网络环境决定成败

首次构建要拉约 900MB 工具链，**下载速度差异极大**，实测：

| 网络条件 | 速率 | 240MB framework 耗时 |
|---|---|---|
| 直连 `dl.registry.platformio.org` | **17~19 KB/s** | 约 4 小时 |
| 网络通畅时 | **2~5 MB/s** | **约 1 分钟** |

差了两个数量级。若发现速率停在几十 KB/s，**先解决网络再下载**，
干等没有意义。

> 注：GitHub Releases 与 jsdelivr 在部分网络下不可达，
> 换镜像源这条路未必走得通，需要实测。

**这是一次性成本**，下完缓存在 `~/.platformio`，之后每次编译只要 10 秒。

⚠️ 三个连带的坑：

1. 下载期间改 `platformio.ini` 会中止任务，**且不断点续传**（白扔过 95MB）
2. 中途 kill 留下陈旧 lock → `LockFileTimeoutError`，
   清理 `rm -f ~/.platformio/.cache/downloads/*.lock`
3. **网络条件改变后必须重启下载进程** —— 旧进程仍持有之前建立的连接，
   会一直卡在慢通道（实测新连接已达 2MB/s，旧进程仍只有 12KB/s）

### 2.5 消闪烁：脏检查不够，必须上离屏 Sprite

主循环每秒重绘让时长走字。最初的做法是「只重画变化的区域」——
每帧 `fillScreen()` 全屏刷会造成肉眼可见的 1Hz 闪烁（SPI 刷满屏要几十毫秒）。

**但只做脏检查是不够的，实机上仍然明显闪**，表现为两处：

| 现象 | 周期 | 成因 |
|------|------|------|
| 右下角时钟一直闪 | 1Hz | 底栏没参与脏检查，每帧无条件 `fillRect` 全擦重画 |
| 6 个格子分别闪 | 4~5s | 轮询周期到了数据变化，整格 `fillRect` 抹黑再重画 |

**根因不是"画得太多"，而是"擦和画之间有肉眼可见的时间差"。**
TFT_eSPI 的每个绘制调用都【立即】通过 SPI 推到屏幕，所以
「先擦背景、再画文字」这个过程本身就是可见的 —— 中间那几十毫秒屏幕真的是黑的。

**解法：离屏 Sprite。** 先在 RAM 里把一整块画完，再一次性 `pushSprite`。
抹黑发生在内存里，屏幕上不存在中间态。

```
cell   235x99 = 45.4KB   单个格子，6 格轮流复用（不是 6 份内存）
footer 480x22 = 20.6KB   底栏整条
```

整屏 Sprite 要 300KB（480×320×2），ESP32 装不下，所以按
**最小可独立重绘的单元**切块。

脏检查仍然保留，但职责变了 —— 两者正交：

- **Sprite** 解决「画的过程可见」→ 画了也不闪
- **脏检查** 解决「根本不用画」→ 连 `pushSprite` 都省

⚠️ **脏检查粒度刻意停在「一个格子 / 一条底栏」这一级，不下沉到单个元素。**
下沉能再省一点带宽，但代价是**每加一个 UI 元素都要同步加一条签名**，
漏加的现象是「该元素永远不刷新」——极其隐蔽。停在块级最坏只是多推一次
45KB，约 1~2ms，无所谓。

底栏签名里**时钟只放 `hh*60+mm` 不放秒**，这是「右下角每秒闪」的直接解药。
同理 `fresh.text`（`updated 37s ago`）不参与签名，否则又退回每秒重绘；
代价是离线时那行秒数不再逐秒跳，属于刻意取舍。

⚠️ **三个连带的坑：**

1. **横线会被 Sprite 覆盖。** 横线在 `y = r*rowH`，而第 r 行格子的 Sprite 占
   `[r*rowH, r*rowH+rowH)` —— 线正好落在 Sprite 顶边第一行像素上。
   旧代码用 `fillRect(x, y+1, ...)` 刻意跳过第一行来保住线，
   Sprite 是整块覆盖没这个余地，必须**推完格子后补画**。
2. **触摸命中盒要换算回屏幕绝对坐标。** 底栏画进 Sprite 后 `fy` 是
   Sprite 内坐标，而 `getTouch()` 给的是屏幕坐标，漏加 `footerY` 的现象是
   「点底栏没反应、点屏幕中间反而翻页」。
3. **静态内容也要 `if (full)` 守卫。** `no active sessions` 是静态的，
   但 `uiDraw` 每秒都跑，不加守卫就会每秒原地重画一次，
   变成一个新的闪烁源。

⚠️ **开机自检、触摸校准这类绕过 `uiDraw()` 直接画屏的操作之后，
必须调 `uiForceFullRedraw()`**，否则脏检查会以为"这格没变"而跳过，留下残影。

### 2.5.1 ★ VLW 字体是【每实例一份】的，装三份会崩

上面的 Sprite 方案第一版直接崩了，而且崩得很有迷惑性 ——
**先是每 4~5s 白屏一次，改到启动路径上后变成开机就 panic。**

```
Guru Meditation Error: Core 1 panic'ed (StoreProhibited)
EXCVADDR: 0x00000000
  #0 TFT_eSPI::loadMetrics() at Smooth_font.cpp:237
```

**根因**：`TFT_eSprite` 继承自 `TFT_eSPI`，而字形元数据表
（`gUnicode`/`gHeight`/`gWidth`/`gxAdvance`/`gdY`/`gdX`/`gBitmap` 七个数组）
是 **每个实例各存一份** 的。cn16.vlw 有 6888 字形，**实测一份 87720 字节**。

当时给 `tft`、`sprCell`、`sprFoot` 各 `loadFont()` 了一次 = 263KB，
而开机可用堆只有 290KB，再加 Sprite 像素 66KB 必然爆。

实测的分项账单（这就是为什么要在 `uiInitSprites` 里留 heap 日志）：

```
[font]   cost=87720            free=200860
[sprite] after cell sprite     free=153480  maxAlloc=65524
[sprite] after foot sprite     free=132340  maxAlloc=45044   ← free 够但连续块不够
                                            ↑ 再 loadFont 就崩
```

注意 `free=132340` 看起来还很宽裕，但 **`maxAlloc` 只剩 45044** ——
堆已经被切碎。`loadMetrics()` 连续申请 7 张表共 87.7KB，中途 `malloc`
返回 NULL，而**这个库不检查 malloc 返回值**，直接写空指针。

**解法：字体只装一份，按「谁真的需要中文」分配。**

| 实例 | 画什么 | 中文 |
|------|--------|------|
| `tft` | 开机自检、分隔线、`no active sessions`、崩溃提示 | 不需要 |
| `sprFoot` | `* ok` / `offline` / `1/3` / `12:34` | 不需要 |
| `sprCell` | 会话标题、项目名 | **需要** |

所以 `uiLoadFont()` 现在**只探测文件存在性、不装进 tft**，
由 `uiInitSprites()` 单独装进 `sprCell`。`useFont()` 也从「看全局 `fontOk`」
改成「按对象传 `hasVlw`」。

最终内存账（开机可用堆 290864）：

```
-46548  cell sprite
-21140  foot sprite
-87720  cell 中文字体（只装这一份）
------
135456  剩余 —— WiFi/HTTP/JSON 的临时分配够用
```

⚠️ **顺序不能换：必须先 `createSprite` 再 `loadFont`。**
Sprite 像素要一大块连续内存（46KB/21KB），字体那 7 张表是零碎小块。
先拿大块、后拿小块；反过来会把堆切碎，导致大块申请不到。

⚠️ **底栏以后要显示中文的话，不能简单加一行 `loadFont`** —— 会重现这次崩溃。
正确解法是给底栏做个**小字库**：底栏用词是封闭集合（十来个字），
单独生成几十字的 `.vlw`，元数据只要几百字节。

> 副作用（是好事）：`tft` 不再挂 VLW 后，`main.cpp`/`touch.cpp` 里那些
> `drawString(..., 4)` 的字号参数**才真正生效** —— 之前被 VLW 静默忽略，
> 全部按 16px 渲染。开机画面与校准界面的字号层次由此恢复。

### 2.6 未对上 NTP 时显示 `--:--`

ESP32 **没有电池供电的 RTC**，断电就忘记时间。
不能拿开机时长冒充真实时间 —— 显示 `02:15` 会被当成凌晨两点。
**错误的信息比没有信息更坏。**

### 2.7 中文显示：内置字体只有 ASCII，汉字是整字丢失

**症状**：屏幕上「修改web模拟器默认放大与去除三倍选项」显示成 `web`，
「Esp32硬件使用」显示成 `Esp32`。

**不是截断，是每个汉字都被丢弃**，剩下的恰好是 ASCII 残渣。
判定方法：把标题里 `ord(c) < 128` 的字符挑出来，若与屏幕显示完全一致，
就是这个问题。根因是 TFT_eSPI 的内置点阵字体（`LOAD_FONT2` 等）
**只有 ASCII 码表**，画不出任何多字节字符。

**解法**：改用 VLW 抗锯齿字体（`SMOOTH_FONT`），从文件系统加载。
`firmware/data/cn16.vlw`，完整 GB2312 6888 字，1.8MB。

踩到的四个连环坑：

**① 只收一级字库会缺字。** GB2312 一级 3755 字（1015KB）能塞进默认分区，
但拿真实会话标题一验就撞上「**浏**」（浏览器）—— 它在二级字库里。
缺字在屏幕上是**直接消失**，比字号小一号难看得多。必须收全 GB2312。

**② 完整字体放不进默认分区，得砍 OTA。** 1822KB > 默认 spiffs 的 1408KB。
本项目走 USB 烧录、代码里没有任何 `Update.h` / `ArduinoOTA` 引用，
所以 `partitions.csv` 砍掉了 OTA 备份分区 `app1`（1280KB），
把文件系统扩到 2432KB。**若将来要加 OTA，必须改回双 app 分区，
届时字体得缩到一级字库或更小字号。**

**③ SPIFFS 装不下这个单文件，换 LittleFS。** 同样的 2432KB 分区，
SPIFFS 写 1.8MB 单文件直接 `SPIFFS_write error(-10001): File system is full`
（对大文件的块分配效率很差）。换 `board_build.filesystem = littlefs` 一次通过。
`loadFont()` 接受任意 `fs::FS`，改动只是换个文件系统对象。

**④ `clipText()` 原来按字节截断，上中文后立刻暴露。**
原实现 `out[--len] = '\0'` 会把 3 字节的汉字从中间劈开，留下非法 UTF-8。
之前中文根本画不出来所以看不见，属于**被掩盖的 bug**。
必须按 UTF-8 字符边界回退（续字节高 2 位是 `10xxxxxx`）：

```cpp
do { len--; } while (len > 0 && (out[len] & 0xC0) == 0x80);
```

**降级设计**：字体文件缺失时 `fontOk=false`，全部回落内置点阵字体——
中文仍不可见，但**不白屏、不崩溃**，ASCII 与布局正常。
串口打 `[font] cn16.vlw found -> will load into cell sprite only`
或 `-> fallback`，一看便知。

⚠️ 字体**只装进卡片 Sprite 一个实例**（`tft` 与底栏都用内置字体）——
原因见 §2.5.1，那是踩出来的坑，不是随意的设计。

> 字体生成工具链见 `tools/`（`build-font.sh` 一键重建）。
> macOS 系统中文字体都是 `.ttc`，opentype.js 不认，需先用
> `ttc-extract.js` 抽出单体 `.ttf`；`.vlw` 格式无公开文档，
> 编码器是照 `TFT_eSPI/Extensions/Smooth_font.cpp` 的解析器逆向实现的。

---

## 三、契约层面容易写错的地方

### 3.1 页数要取 min

会话数 > 18 时服务端只下发 18 条，但 `n` 仍是真实总数。
直接用 `ceil(n/6)` 会翻出**空白页**，看起来像设备坏了。

```
pages = min(ceil(n/6), ceil(s.length/6))
```

### 3.2 时长必须本地自增

服务端的 `u` 是**快照那一刻**算好的秒数。直接显示会每 4 秒跳一次
（0s → 4s → 8s），中间三秒冻结，看起来像卡死。

换算成「状态起始时刻」存下来，本地每秒平滑自增。
**键必须用 `sessionId`**，不能用数组下标 —— 服务端每次按优先级重排序。

### 3.3 `offline` 与 `stale` 必须分开

| 条件 | 显示 | 含义 |
|---|---|---|
| < 90s | `● ok` | 正常 |
| 连着但 > 90s 无数据 | `▲ stale` | 可能只是没人干活 |
| 拉取失败 / WiFi 断 | `▲ offline` | **要去查** |

混为一谈会让人分不清要不要起身修。
判据用**本地上次成功拉取时刻**，不用响应里的 `ts` ——
拉不到数据时根本没有新 `ts`，而那正是最需要报警的时刻。

⚠️ 连带坑：WiFi 断开的早退分支里**也要更新 `lastHttpCode`**，
否则它停在上次成功的 200，`linkDown` 判据永远为假，
断网后会显示 `stale` 而不是 `offline`，**恰好掩盖了真正的故障**。

### 3.4 可选字段是真的缺席

`t` / `p` / `d` 不是 `null` 也不是空串，服务端**直接省略该 key**。
取值前必须兜底，否则空指针会让固件崩溃重启。

⚠️ **数值字段的兜底值要挑一个「不可能的值」，别顺手写 0。** 用量 `k` 的
`0` 是**合法值**（会话刚开始、还没消耗上下文），写成 `o["k"] | 0` 会把
「服务端没给」和「真的是 0」混为一谈：缺席的会话被显示成 `0k`，
新会话则永远看不出区别。固件用 `-1` 当哨兵，服务端侧同理——
`store.ts` 里是 `v.tokens !== undefined` 而不是 `v.tokens ?`。

---

## 四、控制台（进程托管）

### 4.1 ★ `tsx` 会再 fork 一层，只 kill 子进程会留下孤儿

**实测踩坑，不是理论推演。** 控制台把桥接做成了托管子进程，
第一版用的是教科书写法：

```ts
const child = spawn(node, [tsxBin, 'src/serial/bridge.ts']);
// 停止时
child.kill('SIGTERM');
```

看起来毫无问题，短测也「像是」好使的 —— 直到关掉服务端后去看进程表：

```
99179  node .../tsx/dist/cli.mjs src/serial/bridge.ts        ← 我们 spawn 的
99189  node --require .../preflight.cjs ... bridge.ts        ← 它 fork 的，真正干活的
```

**两个进程**，SIGTERM 之后仍然活着，最终 ppid 变成 1（被 init 收养）。

原因：`tsx` 不是「一个能跑 TS 的 node」，而是个**包装器** ——
自己先起一个进程，再 fork 出真正执行的那个。`child.pid` 是包装器的，
kill 它只掀掉外壳，**真正打开了串口的那个进程毫发无损**。

后果非常隐蔽：

> 服务端明明已经关了，烧录却还是报 `multiple access`。

而用户绝不会想到去找一个「已退出服务」的遗留孙子进程。

**解法**：spawn 时 `detached: true` 让子进程自成一个进程组，
kill 时用负 pid 发给**整个组**：

```ts
spawn(..., { detached: true });
process.kill(-child.pid, 'SIGTERM');   // 负号 = 整个进程组
```

⚠️ 两处是**配套的**：没有 `detached: true` 就用负 pid，
会把服务端自己所在的进程组一起杀掉 —— 那是自杀。改一处必须改另一处。

⚠️ 同理适用于 `pio`：它会 spawn `esptool` 等子工具，而**真正打开串口的是
esptool 不是 pio**。不成组的话「中止烧录」只干掉 pio，esptool 继续写
flash —— **写到一半被截断正是把板子变砖的典型原因**。

### 4.2 控制类接口不能沿用「token 可选」那套

读接口在 `AUTH_TOKEN` 未设置时是敞开的，最坏后果是泄漏会话标题。
但控制接口能 spawn 进程、擦板子，风险完全不是一个量级 ——
而 `AUTH_TOKEN` **默认不设置**，等于默认状态下同网段任何人
`curl` 一下就能擦掉你的板子。

所以控制接口做成了**结构性限制**而非可选加固：只认 loopback 来源，
与 token 配没配无关，也不提供放开的开关。

判定要认全三种写法 —— `127.0.0.1`、`::1`、`::ffff:127.0.0.1`。
只判第一种的话，会出现「Chrome 开 localhost 能用、Safari 开 127.0.0.1 却 403」
这种没人想得通的现象（双栈环境下 req.ip 的形式不固定）。

### 4.3 ★ 服务端有两种运行形态，spawn 子进程时必须区分

紧接着 4.1 的同一个功能，又踩了一个**只在生产暴露**的坑。

服务端跑起来有两种形态：

| 形态 | 命令 | 本模块位置 |
|---|---|---|
| 开发 | `tsx src/index.ts` | `src/control/` |
| 生产（launchd） | `node dist/index.js` | `dist/control/` |

第一版按开发形态写死：

```ts
const BRIDGE_ENTRY = fileURLToPath(new URL('../serial/bridge.ts', import.meta.url));
spawn(node, [tsxBin, BRIDGE_ENTRY]);
```

开发下完美，装成服务后点「启动桥接」直接报错：

```
Cannot find module '.../server/dist/serial/bridge.ts'
```

`dist/serial/bridge.**ts**` —— 一个**既不存在、本身也自相矛盾**的路径
（`dist/` 里只有编译产物 `.js`）。因为 `import.meta.url` 在生产指向 `dist/`。

更隐蔽的是**生产环境不该依赖 tsx**：它是 devDependency，
线上 `pnpm install --prod` 之后根本没有。

**解法**：按「自己是从哪跑起来的」分支：

```ts
const selfIsCompiled = import.meta.url.endsWith('.js');
// .js → node 跑同级 bridge.js；.ts → tsx 跑 bridge.ts
```

⚠️ **不是所有 `import.meta.url` 推导都有这个问题**。`flash.ts` 里的
`new URL('../../../firmware/', import.meta.url)` 就是安全的 ——
`src/control/` 与 `dist/control/` 目录深度相同，指向仓库固定位置时两者一致。
**只有引用「同级源文件」时才会出事**，因为深度虽同但扩展名不同。

### 4.4 `tsconfig.json` 是 `noEmit: true`，`tsc` 不产出 dist

排查 4.3 时被这个绊了一下：改完代码跑 `npx tsc`，退出码 0、
没有任何报错，但 `dist/` **纹丝未动**，于是复测时仍在跑旧产物，
误以为「修了没用」。

因为 `tsconfig.json` 里 `noEmit: true`（服务默认跑源码，
tsc 只用来类型检查）。出包必须显式覆盖：

```bash
pnpm build          # = tsc --outDir dist --noEmit false
pnpm start:dist     # = node dist/index.js，按 launchd 的方式复测
```

> **改了控制台 / 桥接相关代码后，只测 `pnpm start` 是不够的。**
> 源码模式与产物模式的路径推导不同，必须 `pnpm build && pnpm start:dist` 复测一遍。
