# Collector macOS App（Electron 菜单栏）

> 状态：**已实现并验证**。collector 内嵌进 Electron 主进程，托盘 + 配置窗 + 热重启 + node:sqlite 全部验证通过，打包 .app 从 /Applications 正常启动。
> 范围：app 只管 collector 托管 + 配置 UI，center 永远独立（本机 launchd 或云端 VPS）。
> 最后核对：2026-08-25

---

## 1. 为什么是 Electron 而非 Tauri

- **SQLite 用 `node:sqlite`（Node 22.5+ 内置），不是第三方 native 模块。** Electron 最大的痛点——native 模块要 `electron-rebuild` 对 ABI——这里不存在。collector 依赖只有 `fastify`（纯 JS）。实测 Electron 43 自带 Node 支持 `node:sqlite`。
- **collector 逻辑量大（9 shared + 11 collector 文件）。** 全是已跑通的 TS。Tauri 后端是 Rust，要么重写（易引入 bug）要么 sidecar（node+rust 两运行时，bundled node 签名麻烦）。不划算。
- **代价可接受。** ~280MB 体积、100-200MB 常驻内存对托盘小工具偏重，但本机同时在跑多个 agent，相对开销可接受。结论：不重写已验证逻辑 > 省内存。

---

## 2. 架构：collector 内嵌进主进程

```
┌─────────────── Electron app（单进程托管）───────────────┐
│  主进程（dist/main.cjs）                                  │
│  ┌──────────────────────────────────────────────────┐   │
│  │  app.whenReady → loadConfig → startCollector()   │   │
│  │  before-quit    → collector.stop()               │   │
│  │  ┌──────────┐  ┌──────────┐  ┌────────────┐     │   │
│  │  │ Tray 托盘│  │ 配置窗   │  │ collector  │     │   │
│  │  │ PNG 图标 │  │ Browser  │  │ (内嵌)     │     │   │
│  │  └──────────┘  │ Window   │  │ :8788 http │     │   │
│  │                └────┬─────┘  │ 插件/enrich │     │   │
│  │                     │ IPC    │ forwarder   │     │   │
│  │                ┌────▼─────┐  └──────┬─────┘     │   │
│  │                │ preload  │         │           │   │
│  │                │ .cjs     │         ▼           │   │
│  │                └──────────┘   POST /events      │   │
│  └──────────────────────────────────┼──────────────┘   │
│                                     │  → 中心 server     │
│  渲染进程（renderer/index.html）    │   （独立，本机/云） │
└─────────────────────────────────────┼───────────────────┘
                   hook 打 127.0.0.1:8788/ingest/:agent
```

**内嵌而非 sidecar**：主进程直接 import collector 逻辑（esbuild inline 进 main.cjs），fastify :8788 在主进程跑，hook 照旧打本地端口。一个进程、一个运行时。app 启动即启动 collector，app 退出即停止——用户要的"随 app 启动启动、关闭关闭"已实现。

**边界**：app 只管 collector，不管 center。center 仍是独立服务，app 的 `centerUrl` 指向它。

---

## 3. 目录结构

```
app/
  package.json              # type: module；scripts: dev/build/package/typecheck
  tsconfig.json             # moduleResolution: bundler（跨包 import collector/shared）
  esbuild.config.mjs        # bundle main/preload → dist/*.cjs + 复制 renderer
  electron-builder.json     # mac dir target；LSUIElement=true（纯菜单栏）
  scripts/package-manual.sh # 手动打包脚本（electron-builder 网络超时时的备选，见 §6）
  src/
    main/
      index.ts              # 主进程：单实例锁/托盘/配置窗/startCollector/IPC/自动更新/退出
      config-store.ts       # 读写 ~/.agent-dashboard-collector/config.json（原子+0600）
      updater.ts            # in-app 自动更新器：检查/下载/校验/换装（见 §8）
    preload/
      index.ts              # contextBridge 暴露 window.collector API（含更新相关）
    renderer/
      index.html            # 配置 UI + 更新 + 日志面板（深色 monospace）
  dist/                     # 构建产物（gitignore）
  release/                  # 打包产物（gitignore）
```

collector 重构新增的 `collector/src/collector.ts`（`startCollector()`）是 app 与 CLI 共用的编排核心；`main.ts` 退化为薄 CLI 入口。

---

## 4. 关键实现点

**4.1 `startCollector()` 抽离。** collector 编排逻辑从 main.ts 抽到 `collector/src/collector.ts`，参数化配置与日志，返回 `{ stop(), getStatus() }`，不调 `process.exit`。CLI（main.ts/launchd）与 Electron 主进程共用同一份逻辑。

**4.2 `loadConfig()` 函数化。** 原模块级 `export const config` 只求值一次无法热重启重读，改成 `loadConfig()` 每次重读 json+env。保留 `export const config = loadConfig()` 兼容旧 import。

**4.3 配置热重启。** renderer 改配置 → IPC `config:save` → `writeEditableConfig`（原子 tmp+rename，0600）→ `collector.stop()` → `loadConfig()` → `startCollector()`。

**4.4 esbuild bundle + external 策略（重点，踩过坑）。** 主进程 bundle 把 `collector/src/` + `shared/` + `fastify`（纯 JS）全 inline 进 `dist/main.cjs`。external 只保留两类：`node:*`（Node 内置模块，如 `node:sqlite` 走 dynamic import）和 **`electron`**。⚠️ **electron 模块必须 external**——它的 index.js 是给 Node 用的二进制定位器（会 spawn `install.js` 触发 "Downloading Electron binary"），运行时应由 Electron 框架自己注入。若被 esbuild inline，运行时会执行定位器而非框架注入的模块，collector 起不来。配置见 `esbuild.config.mjs` 的 `external: ['node:*', 'electron']`。

**4.5 CJS 输出 + ESM 源码。** Electron 主进程要 CJS（`.cjs`），源码是 ESM。解法：`package.json` 设 `"type": "module"`（TS 按 ESM 检查），esbuild 输出 `format: 'cjs'`（`.cjs` 强制 CJS）。源码用 `__dirname`（esbuild CJS 注入），不用 `import.meta`。

**4.6 tsconfig bundler 解析。** 跨包 import `../../../collector/src/*.ts` 在 NodeNext 下因目标包 type 不匹配报错，改用 `moduleResolution: bundler` + `allowImportingTsExtensions`。

**4.7 托盘图标（PNG 模板，非 SVG）。** `nativeImage.createFromBuffer` 不支持 SVG buffer，必须用 PNG。用两个 16x16 灰度 PNG（base64 内联，`setTemplateImage(true)`）：实心圆=运行中，空心圆=未运行。模板图标让 macOS 按菜单栏深/浅色自动适配。颜色状态改由 tooltip + 菜单文字反映。

**4.8 纯菜单栏 app。** `electron-builder.json` 的 `LSUIElement = true` 不占 Dock。主进程 `app.dock?.hide()` 兜底。配置窗关窗 `hide()` 不 `destroy()`，点托盘复用。

**4.9 单实例锁。** `app.requestSingleInstanceLock()` 防止两个 app 抢 :8788。

**4.10 日志。** collector 的 log 进主进程环形缓冲（500 条）+ 转发 renderer + **追加写文件** `~/Library/Logs/agent-dashboard-app/collector.log`（`open` 启动时排查用，collector 启动失败时 console 看不到）。

**4.11 hook 安装（app 内等价实现）。** 配置窗「安装 / 重装 agent hooks」按钮走
`src/main/hooks.ts`（Node 重写，与 `scripts/install-hooks.sh` 行为一致：幂等、备份、
Codex 标记块逐字相同）。装 reporter + Claude + Codex + **pi 扩展**（`installPiExtension`
复制到 `~/.pi/agent/extensions/`，与脚本幂等互认）。⚠️ 两份实现靠约定同步，
新增采集端资源时两边都要改（坑见 [FINDINGS.md](FINDINGS.md) §1.8）。

---

## 5. 验证状态（2026-08-22）

打包后 .app 从 /Applications 用 `open` 启动，实测：

- app 内嵌 collector 占 :8788（Electron 进程 LISTEN），`/health {"ok":true}`
- collector 日志完整：deviceId、三插件、backfill、就绪
- backfill + 转发中心：5 会话，状态与标题均正常
- title/tokens 全由 app 的 collector 供给
- tsc 全绿（app + collector）

> agent 沙箱限制：Electron GUI 与 `launchctl bootstrap` 在 agent bash 会话受限（sandbox/ EIO），验证用 `--no-sandbox` 跑主进程逻辑，或 `open` 走系统启动。用户终端直接 `pnpm dev` 或 `open` 不受影响。

---

## 6. 开发与打包

```bash
cd app
pnpm install          # 首次（electron 二进制走 ELECTRON_MIRROR，见下）
pnpm typecheck        # tsc --noEmit
pnpm build            # esbuild bundle + 复制 renderer → dist/
pnpm dev              # build && electron .（用户终端，需 GUI）
```

**Electron 二进制下载**（国内，必设否则 postinstall 下不下来）：
```bash
export ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
export ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/
```

⚠️ **electron postinstall 可能静默失败**：`node_modules/electron/dist` 只剩 stub（33KB Electron + LICENSES.chromium.html），缺完整 Electron.app。症状是启动一直 "Downloading Electron binary"。验证：`du -sh node_modules/electron/dist` 应 ~300MB，且 `dist/Electron.app/Contents/Frameworks/Electron Framework.framework/.../Electron Framework` 应 ~190MB。修复：手动下 zip 解压：
```bash
curl -L -o ~/Library/Caches/electron/electron-v43.4.1-darwin-arm64.zip \
  https://npmmirror.com/mirrors/electron/43.4.1/electron-v43.4.1-darwin-arm64.zip
rm -rf node_modules/electron/dist && mkdir node_modules/electron/dist
unzip -q ~/Library/Caches/electron/electron-v43.4.1-darwin-arm64.zip -d node_modules/electron/dist
```

**打包**（两种方式）：
- `bash scripts/package-manual.sh` —— 推荐，不依赖网络。复制 Electron.app 模板 + asar 打包 + 改 plist。产物 `release/mac-arm64/Agent Dashboard Collector.app`，另产出 `Agent-Dashboard-Collector-<ver>.zip` + `latest.json`（供 §8 自动更新发版用，见脚本末尾打印的 `gh release create` 命令）。⚠️ **实际分发走这条路径**，要塞进 `.app/Contents/Resources/` 的文件（report-event.sh、pi-extension.ts）靠脚本里的 cp 列表——加新文件必须改这里（`electron-builder.json` 的 extraResources 是另一条路径，当前网络环境基本不用，但也要同步改以防将来切回）。
- `pnpm package`（electron-builder）—— 会联网下载，当前网络环境易 ETIMEDOUT。正式签名/公证分发时用。

**发版**：bump `app/package.json` 的版本号 → 跑 `bash scripts/package-manual.sh` 打包 →
把 zip 与 `latest.json` 传到 GitHub Release。发版后必做装版启动验证（看
collector.log 出现「collector 就绪」且无 Cannot find module）。

**安装**：把 .app 拖到 /Applications，`xattr -cr` 清隔离属性（未签名），`open` 启动。

---

## 7. launchd 切换

app 接管 collector 后，**必须 bootout collector launchd 服务**，否则两个 collector 抢 :8788：
```bash
launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/io.github.skyhan.agent-dashboard-collector.plist
```
center 的 launchd（`io.github.skyhan.agent-dashboard`）**不动**。

当前状态：collector launchd 已 bootout，collector 由 app 托管。app 退出后 collector 也停。

---

## 8. 自动更新（in-app 更新器，不签名可用）

自写更新器（非 electron-updater，后者 macOS 要签名才跑得起来），代码 `src/main/updater.ts`，零 npm 依赖（Node 内置 + macOS 自带 ditto/xattr/open）。面向 GitHub Releases（`skyhan/agent-dashboard`），不依赖签名、贴合现有「拷 .app + xattr -cr」模型。

**原理**：公开 release 资产可匿名下载，所以默认**不需要任何令牌**；只有把仓库改为私有时才需要配一个 fine-grained PAT（只读、仅本仓库 Contents:Read），存在 `~/.agent-dashboard-collector/update-token.json`（0600，与 collector config.json 解耦），请求时带 Bearer。启动静默检查 → `GET releases/latest` → `tag_name` 跟 `app.getVersion()` 比 → 有新版才下 `latest.json` 资产拿 sha256/notes → 流式下 zip（带进度）→ 校验 sha256 → ditto 解压 → spawn detached 换装脚本：等旧进程退出 → 删旧 .app → 移新 .app → `xattr -cr` → `open` 启动 → 自删。换装只在 `app.isPackaged` 执行（dev 下 execPath 指向 node_modules 的 Electron，拒绝覆盖）。资产下载走 asset API url + `Accept: application/octet-stream`，GitHub 302 到预签名 `objects.githubusercontent.com`（签名在 query），绕开跨域丢 Authorization 的坑。

**发版侧**（每次发版）：bump `app/package.json` 的 `version` → `bash scripts/package-manual.sh`（多产出 `Agent-Dashboard-Collector-<ver>.zip` + `latest.json`）→ 用脚本末尾打印的 `gh release create v<ver> <zip> <latest.json> --title v<ver>` 挂到 release（tag 与 version 对齐）。

**客户端侧**：公开仓无需配置，装了新版后托盘菜单会出现「检查更新… · 有新版本 X」，点「立即更新」即下载→校验→退出→换装→重启，全程不拷文件。仓库若改为私有，再在配置窗「GitHub 更新令牌」填 fine-grained PAT（Developer settings → Fine-grained tokens → 只选本仓库、Contents:Read）。换装日志 `~/Library/Logs/agent-dashboard-app/updater-swap.log`。

**验证**（2026-08-22）：esbuild 通过、`tsc --noEmit` exit 0、package-manual.sh 语法 OK、换装脚本端到端 dry-run 成功（等进程退出→删旧→移新→清临时目录全对）。首次真正自更新建议先在测试机跑一轮验证整条链路。

---

## 9. 剩余工作（接手项）

- **签名/公证**：当前 `dir` target 不签名，未签名 .app 首次打开要 `xattr -cr` 或右键→打开。分发需 Apple Developer ID 签名 + 公证（`hardenedRuntime` 已开）。注：§8 自动更新用自写更新器、不依赖签名即可工作。
- **开机自启**：`SMAppService` 注册 Login Item，未实现。目前 app 退出 collector 即停。
- **deviceId 设备维度**：见 [DEPLOYMENT.md](DEPLOYMENT.md) §3.2。collector 已发 deviceId，app 配置窗已有 deviceName 字段，等中心 store 加维度。
- **配置窗「仅重启采集」按钮**：UI 有按钮（`#restart`），但 main 进程只接了 `config:save`（带配置重启），没接无 config 的 `collector:restart` IPC。接手补一个 `ipcMain.handle('collector:restart')` 调 `stopCollectorInstance()` + `startCollectorInstance()` 即可。
- **托盘 app 图标资源**：当前用 base64 内联的 16x16 PNG 圆点。若要更精致，准备 `build/icon.png`（512x512）+ `icon.icns`，在 `electron-builder.json` 配 `mac.icon`，`package-manual.sh` 里替换 `electron.icns`。
- **HTTPS/云端**：center 上公网时 app 的 centerUrl 改 https，需 center 侧配证书 + 强 token。
