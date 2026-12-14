/**
 * Agent Dashboard Collector —— Electron 主进程。
 *
 * 职责：
 *   1. 单实例锁：防止两个 app 抢同一个 :8788 端口。
 *   2. 菜单栏托盘：左键迷你看板、右键菜单，图标反映采集状态。
 *   3. 托管 collector：app.whenReady → loadConfig → startCollector；
 *      before-quit → collector.stop()。collector 逻辑全部 inline 进本 bundle。
 *   4. 配置热重启：renderer 改配置 → 写盘 → stop 旧 collector → 重新 loadConfig+start。
 *   5. 日志转发：collector 的 log 转发给 renderer 的日志面板（实时）。
 *
 * 单窗 + 左侧 tab 整合（看板 / 设备 / 设置）：
 *   · 主窗 BrowserWindow 自身的 webContents = 设置壳（file:// + preload，带 IPC），
 *     同时渲染左侧 nav + 右侧设置内容。
 *   · 看板 / 设备管理 用 WebContentsView 叠在右侧区域，各持自己的 origin、无
 *     preload——与原先独立窗等价（看板连远端 centerUrl、设备管理连本机 collector）。
 *   · tab 切换「切走即销毁、切回重建」：切走 destroy 当前 view（断 SSE），切回
 *     重建（重连）。藏窗同理销毁叠层，重开重建上次 tab。
 *   · 不用 iframe：file:// 壳嵌 http 会撞 Electron 混合内容限制；WebContentsView
 *     是独立 webContents，无此问题，看板页 IS_LOCAL 仍按 location.hostname 判定。
 */

import { app, BrowserWindow, Tray, Menu, ipcMain, nativeImage, WebContentsView, shell } from 'electron';
import { appendFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
// __dirname 由 esbuild 的 CJS 输出注入（CommonJS 原生全局），无需 import.meta。
import { loadConfig } from '../../../collector/src/config.ts';
import {
  startCollector,
  type CollectorHandle,
  type CollectorStatus,
  type CollectorLogger,
} from '../../../collector/src/collector.ts';
import { readEditableConfig, writeEditableConfig, type EditableConfig } from './config-store.ts';
import { installHooks } from './hooks.ts';
import { isDevMode } from './is-dev.ts';
import { TrayDashboard } from './tray-dashboard.ts';
import { PetWindow } from './pet-window.ts';
import { resolveDeviceId } from '../../../collector/src/device.ts';
import {
  startLocalServer as startLocalServerFallback,
  stopLocalServer as stopLocalServerFallback,
  restartLocalServer as restartLocalServerFallback,
  isLocalServerRunning,
  getLocalServerStatus,
  probeLocalServerStatus,
  patchConfigForLocal,
  patchConfigForCloud,
  saveCloudUrl,
  getSavedCloudUrl,
  LOCAL_SERVER_URL,
} from './server-manager.ts';
import {
  checkForUpdates,
  performUpdate,
  readUpdateToken,
  writeUpdateToken,
  type UpdateInfo,
} from './updater.ts';

// ── 全局状态 ──
const petPreview = process.argv.includes('--pet-preview');
if (petPreview) {
  app.setPath('userData', join(__dirname, 'pet-preview-data'));
  app.setName('Agent Dashboard — Pet Preview');
}
type Tab = 'dashboard' | 'devices' | 'settings';
let tray: Tray | null = null;
let trayMenu: Menu | null = null;
let trayDashboard: TrayDashboard | null = null;
let petWindow: PetWindow | null = null;
let mainWin: BrowserWindow | null = null; // 统一主窗（host：file:// + preload = 设置壳 + nav）
let overlayView: WebContentsView | null = null; // 当前右侧叠层（看板/设备管理）；settings tab 时为 null
let activeTab: Tab = 'dashboard'; // 当前逻辑 tab
let collector: CollectorHandle | null = null;
let updateToken = '';
let pendingUpdate: UpdateInfo | null = null;

/** 左侧 nav 宽度（叠层从这里往右铺，nav 永远不被叠层盖住）。 */
const NAV_W = 176;

/** 日志环形缓冲：renderer 打开后回灌最近 N 条，避免错过启动期日志。 */
const LOG_BUF: string[] = [];
const LOG_BUF_MAX = 500;
const LOG_FILE = join(homedir(), 'Library', 'Logs', 'agent-dashboard-app', 'collector.log');
let logFileEnsured = false;
async function ensureLogFile(): Promise<void> {
  if (logFileEnsured) return;
  logFileEnsured = true;
  try {
    await mkdir(dirname(LOG_FILE), { recursive: true });
  } catch {
    /* ignore */
  }
}
function pushLog(level: string, msg: string): void {
  const line = `${new Date().toISOString().slice(11, 19)} ${level} ${msg}`;
  LOG_BUF.push(line);
  if (LOG_BUF.length > LOG_BUF_MAX) LOG_BUF.shift();
  mainWin?.webContents.send('collector:log', line);
  if (petPreview) { console.log(line); return; }
  // 同步追加到文件，便于 open 启动时排查（collector 启动失败时 console 看不到）
  void ensureLogFile().then(() =>
    appendFile(LOG_FILE, line + '\n', 'utf8').catch(() => {}),
  );
}

const collectorLog: CollectorLogger = {
  info: (m: string): void => pushLog('INFO ', m),
  warn: (m: string): void => pushLog('WARN ', m),
};

// ── collector 生命周期 ──

async function startCollectorInstance(): Promise<void> {
  if (petPreview || collector) return;
  const cfg = loadConfig();
  try {
    collector = await startCollector(cfg, {
      log: collectorLog,
      onStatus: (s: CollectorStatus) => {
        sendStatus(s);
        updateTray(s);
      },
    });
  } catch (err) {
    pushLog('ERROR', `collector 启动失败：${String(err)}`);
    updateTray(null);
  }
}

async function stopCollectorInstance(): Promise<void> {
  if (!collector) return;
  const c = collector;
  collector = null;
  try {
    await c.stop();
  } catch (err) {
    pushLog('WARN ', `collector 关闭异常：${String(err)}`);
  }
}

/** 配置热重启：写盘 → stop → 重新 loadConfig + start。 */
async function restartCollectorWith(next: EditableConfig): Promise<void> {
  if (petPreview) throw new Error('桌宠预览不修改采集配置，请在正式 app 中设置。');
  trayDashboard?.hide();
  await writeEditableConfig(next);
  petWindow?.refreshConnection();
  pushLog('INFO ', '配置已保存，重启 collector…');
  await stopCollectorInstance();
  await startCollectorInstance();
}

// ── 托盘 ──

// 36x36（18pt @2x）灰度 PNG 模板图标，基于 App 图标的“中心汇聚 + 四节点”轮廓。
// Electron 的 nativeImage 不支持 SVG buffer，因此将矢量母版导出为 PNG 后内联。
// setTemplateImage(true) 让 macOS 自动适配菜单栏深浅主题；运行状态用中心状态点
// 和扫描弧区分，避免依赖颜色，也比原来的实心/空心圆更有品牌识别度。
const ICON_RUNNING = nativeImage.createFromBuffer(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAACQAAAAkCAYAAADhAJiYAAAAAXNSR0IArs4c6QAAAERlWElmTU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAJKADAAQAAAABAAAAJAAAAAAqDuP8AAADWUlEQVRYCe2Xu2sUURTGxwcJio8YUeyWCIJg5fomtWgjVhbabe9/YOEWwUYlChYWKiSg26WxMf9AFGUxjVgIWklE8Q2Ciq7fb9jjHo8zOzO7aZR88O09957HPffBmb1JsoJ/bAdWDZDvGvnsEw+KE+KYSJy34jPxkbgodsRlwYiiXBHfdYnMGIlcEt+ITNaPS9JfFGuiIS+u6XPbq9LEyUjqTMZ4tIv9b/KZFjeIeXGl6iHryNiZLT2TVHqv39PiPTf+QfIT8bVInB3iHnGjGPFcA9vEqCPueDSOfRKKK/2usU3iKfGceEDMWgzHOineFPHxcX6GPjrmKgTH4wOZfF/jJFUWu2U4L5p/VstchRiVBYZkH1dZNSkW8FL0ybBTHDdzcNErgYAk4QPOVoiArfc1eSYvRtY9iLYkxdYf7ipIkAt+QtwqxhhMSk26K7bEIyJgx+0CY0MteywOBJJitQtiU/wq2mrzWmywxQffCZGjMvvbkodGTRHKJGOTYouPYUqC6b5IXm8Ka1ebULLlmKpcRGzxMdwyQe068ajrp2LVhLgzf6FerycwB96HAvnU2R1ycipWTShe4KTVaiXtdjslcgaiz6KzoVYVghVdFqnIa4N1U327Ax3tSgc0Go2UyIx5G8n4eJxVx2z8EaY2cUIG+Uo3Um2SfFR7rSsvV3NdgTaLlIALZYLOychWcCc4NJ0utdExsTEpkKNefXyGAllbYL7mHufVMd3vlmPKOCrT4zMUTsrbgtFS0Az+/L1NPxmfoUCxomjZJFMuWk3yMIXRhaomUtYtIco9u0T5XxCbYpmksMEWH3z5/BQi1ghz2CuhLZrefxgH/bg+ULxj4idxIMzIy3bJt6y2LLD1viym1E75CUbU4c8TR8WfKR+QP1tVAmJLEj4Gf/rYceZgrkJkvQ58wHlFKFXyuzNlJWXxSKoQZG8O1sadYpU3xEmRP/YR3D0eAnx+eBiQFD4Wz1rm+gN2af0gRvEZ9FljPBB3esOujI4C+kpkou0iz6Ex0XBcQkuMcUs9g9hGW4G1jPHYmxZ5/Nl42ZZHZl5cqfpjVGqc2SmI7C9fTX0+wEtiUULsKrYca1FcmfTqTNqp+MNxU6/2i7tE+yPGMbwQH4rUsh/iCv7fHfgFQ42aReQeMkMAAAAASUVORK5CYII=',
    'base64',
  ),
  { scaleFactor: 2 },
);
const ICON_STOPPED = nativeImage.createFromBuffer(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAACQAAAAkCAYAAADhAJiYAAAAAXNSR0IArs4c6QAAAERlWElmTU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAJKADAAQAAAABAAAAJAAAAAAqDuP8AAADCUlEQVRYCe2XPWtUQRSG1w8MgjEBCytdiB9YGCQBQf0DwcLCwkZIm0r0D6hJZyGCUX9BIlhZWcUinZsfoIUIEZQ0ggYigopifJ64c51M7t2du0kKJS+8O2fOnHPm7Nxz78w0Gjv4x1ZgV4/5NvE7BQ/DvfALfA9ftWWarcM+Qt2Hy20qq9sD78IluFrBn+hb8AbshzGq4sY2pfI02nRCk7paok/t4v4n7G/B/VBUxf0z2uHXlYkDK6sbK9F/Q+fErkzqE/o+xmFYFZehzihz/IHLQXgF3oQX4SAMsI6OwQk4B0Myof2Krixp5+oKH08IFLcL6E0qByMYzcPYv0x2rq7ow0JDs3dl4kB1ktqN7yT8lcQwprGdw0KvBVfEJOKkZmpE0Db2VX4BTbYUPvtO+MzgGLQuzrUNj9M24SV4CKbfMie10J9BbVNcQHEZPk0H7HdLSJuQ1CNkJ3gO38Buy30PmztQvIVn4Gk7wMe4JXBlvkNXIYfa6iOOwIfwOkxXFVVvuIZbTiKxjT7ZyHlkcTBrZh0GBgYa4+Pja7rZ2dnGysrKunE6G3xSg830p3Au/j3JrC4uLq4GKKuLbZD1yUbl65cTwZUZGhoqTJXDahXKmsKmEqo517aYTxG1eCTb8cjqFrXJFLCAR0dHi8dUUdTrfArnLRK2/bXvlKcfLz9iD6AfNdGEvX4Y1wJs5sf9JtTLS+THsAWnYE5S2mirzwx0o+6KTjUUv4HuQTLgJELO5voEu/NtnqB1o3Zv7Akm5FEhrFJo/be50Db42S7ArJWKJ3AXrzqguUtPwtzN0clNIk6q9gFtOgkQBwvyPDYjMAdlSYU4WUfYZWYJDqH1gO5BPfRDO4duAnrAj+txkL4XAS8EXgxMKj0OG8O5uqIsIXXD0CtNSCZtTfoj9GqUjlnMVXEZ+ov4TQrasqJV56t/Ft6GZf/Mm61HjT6YQn1V3NR2Q9+AoaidWNlCj9FPx+tyC5bdt8IKLTHu9dtkc+Jmvy3Eq8QBRvxGHYXKJvgBvobv4A7+7xX4DT2zicHm9mCvAAAAAElFTkSuQmCC',
    'base64',
  ),
  { scaleFactor: 2 },
);
ICON_RUNNING.setTemplateImage(true);
ICON_STOPPED.setTemplateImage(true);

function makeTrayIcon(connected: boolean): Electron.NativeImage {
  return connected ? ICON_RUNNING : ICON_STOPPED;
}

function updateTray(status: CollectorStatus | null): void {
  if (!tray) return;
  const running = status?.running ?? false;
  tray.setImage(makeTrayIcon(running));
  const agents = status?.agents ?? [];
  const onCount = agents.filter((a: { enabled: boolean; present: boolean }) => a.enabled && a.present).length;
  const stateText = petPreview ? '桌宠预览 · 复用现有采集' : running ? `采集中（${onCount} 个 agent）` : '未运行';
  tray.setToolTip(`Agent Dashboard Collector — ${stateText}`);

  trayMenu = Menu.buildFromTemplate([
    { label: stateText, enabled: false },
    { type: 'separator' },
    {
      label: '显示桌宠', type: 'checkbox', checked: petWindow?.enabled ?? false,
      click: item => petWindow?.setEnabled(item.checked),
    },
    {
      label: '打开主窗',
      click: () => showMainWindow(),
    },
    {
      label: status?.running ? '重启采集' : '启动采集',
      enabled: !petPreview,
      click: async () => {
        if (collector) await stopCollectorInstance();
        await startCollectorInstance();
      },
    },
    { type: 'separator' },
    {
      label: pendingUpdate
        ? `检查更新… · 有新版本 ${pendingUpdate.latestVersion}`
        : '检查更新…',
      enabled: !petPreview,
      click: async () => {
        // 展开到「设置」tab，结果/一键更新都在那里的更新面板
        showMainWindow('settings');
        if (pendingUpdate) {
          mainWin?.webContents.send('update:info', pendingUpdate);
        } else {
          await refreshUpdate(true);
        }
      },
    },
    { type: 'separator' },
    {
      label: '退出',
      click: () => app.quit(),
    },
  ]);
  // macOS setContextMenu would consume left-clicks as well. Open it explicitly on right-click.
  // Linux status-notifier implementations may not deliver click events, so keep the native menu there.
  if (process.platform === 'linux') tray.setContextMenu(trayMenu);
}

// ── 主窗 ──

function showMainWindow(tab?: Tab): void {
  if (petPreview) {
    const cfg = loadConfig();
    const url = buildDashboardUrl(cfg.centerUrl, cfg.token);
    if (/^https?:\/\//.test(url)) void shell.openExternal(url);
    return;
  }
  trayDashboard?.hide();
  if (!mainWin) {
    createMainWindow(tab ?? 'dashboard');
    return;
  }
  mainWin.show();
  mainWin.focus();
  if (tab) {
    switchTab(tab);
  } else if (activeTab !== 'settings' && !overlayView) {
    // 藏窗时叠层已销毁；重开若仍停在非设置 tab，重建叠层
    switchTab(activeTab);
  }
}

function createMainWindow(initialTab: Tab): void {
  mainWin = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 960,
    minHeight: 600,
    title: 'Agent Dashboard Collector',
    resizable: true,
    show: false,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  const win = mainWin;
  win.loadFile(join(__dirname, 'renderer', 'index.html'));
  win.once('ready-to-show', () => {
    win.show();
    // 打开后回灌日志缓冲 + 当前状态 + 待更新信息
    for (const line of LOG_BUF) win.webContents.send('collector:log', line);
    if (collector) sendStatus(collector.getStatus());
    if (pendingUpdate) win.webContents.send('update:info', pendingUpdate);
    // renderer 已就绪，切到初始 tab（此时 tab:changed 不会丢）
    switchTab(initialTab);
  });
  win.on('resize', () => layoutOverlay());
  // 关闭=隐藏（复用 host，日志/配置态不丢）；叠层销毁断流。
  // 真退出走 before-quit → app.exit(0)，不触发 close，故此处无需判 quitting。
  win.on('close', (e: Electron.Event) => {
    e.preventDefault();
    hideMainWindow();
  });
}

function hideMainWindow(): void {
  destroyOverlay(); // 切走即销毁：藏窗同时断 SSE
  mainWin?.hide();
}

// ── tab 切换 ──

/** 切到指定 tab：先销毁当前叠层（断流），再按目标 tab 重建（设置 tab 不建叠层）。 */
function switchTab(name: Tab): void {
  const overlayAlive = overlayView !== null;
  // 已在该 tab 且叠层状态一致：不重复重建（避免点当前 tab 重载闪屏）
  const inSync = name === activeTab && (name === 'settings' ? !overlayAlive : overlayAlive);
  if (inSync) return;

  destroyOverlay();
  activeTab = name;
  if (name === 'dashboard') {
    const cfg = loadConfig();
    createOverlayView(buildDashboardUrl(cfg.centerUrl, cfg.token), '看板');
  } else if (name === 'devices') {
    const cfg = loadConfig();
    createOverlayView(buildDevicesUrl(cfg.port), '设备管理');
  }
  // settings：无叠层，host 自身的设置内容可见
  mainWin?.webContents.send('tab:changed', name);
}

function createOverlayView(url: string, label: string): void {
  if (!mainWin) return;
  const view = new WebContentsView({
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  overlayView = view;
  mainWin.contentView.addChildView(view);
  layoutOverlay();
  // 外链交给系统浏览器，不在 app 内开新窗
  view.webContents.setWindowOpenHandler(({ url: u }) => {
    if (u.startsWith('http:') || u.startsWith('https:')) void shell.openExternal(u);
    return { action: 'deny' };
  });
  // 加载失败（中心/collector 不可达）打日志 + 兜底错误页（带重试）。
  // -3 = ERR_ABORTED：导航取消，非真错误，忽略；仅主框架失败才换错误页。
  view.webContents.on(
    'did-fail-load',
    (_e, errorCode: number, errorDescription: string, validatedURL: string, isMainFrame: boolean) => {
      if (errorCode === -3) return;
      if (!isMainFrame) return;
      pushLog('WARN ', `${label}页加载失败（${errorCode} ${errorDescription}）：${validatedURL}`);
      loadErrorPage(view, label, url, `${errorCode} ${errorDescription}`);
    },
  );
  view.webContents.loadURL(url);
}

function destroyOverlay(): void {
  const v = overlayView;
  overlayView = null;
  if (!v || !mainWin) return;
  try {
    mainWin.contentView.removeChildView(v);
  } catch {
    /* 已不在树中 */
  }
  try {
    v.webContents.close(); // 销毁 webContents，立即断 SSE
  } catch {
    /* ignore */
  }
}

function layoutOverlay(): void {
  if (!mainWin || !overlayView) return;
  // getContentSize() 按 array 类型返回，noUncheckedIndexedAccess 下解构为 number|undefined，给默认值兜底
  const [w = 0, h = 0] = mainWin.getContentSize();
  overlayView.setBounds({ x: NAV_W, y: 0, width: Math.max(0, w - NAV_W), height: h });
}

// ── 看板 URL（中心模拟器页）──

// 把中心地址 + token 拼成模拟器 URL。模拟器是 origin-relative 的纯静态页，
// 从中心 origin 加载就能正常连 /stream、/api/snapshot；token 走 query
// （auth.ts 支持的浏览器路径）。centerUrl 末尾的斜杠统一去掉再拼，避免 //。
function buildDashboardUrl(centerUrl: string, token: string): string {
  const base = centerUrl.replace(/\/+$/, '');
  return token ? `${base}/?token=${encodeURIComponent(token)}` : `${base}/`;
}

// ── 设备管理 URL（本机 collector /control.html）──

// 用 /control.html（fastify-static 直接发静态文件）而非 /control：serial 关闭时
// collector 不挂控制路由，/control 会 404，而 /control.html 仍能发页（烧录照常、
// 桥接显示「未启用」）。页面内 fetch('/api/control/*') 是 origin-relative，与
// 落地是 /control 还是 /control.html 无关。端口每次切回重读，改配置即生效。
function buildDevicesUrl(port: number): string {
  return `http://127.0.0.1:${port}/control.html`;
}

// ── 叠层加载失败的兜底错误页（data: URL，无 preload，靠 location.href 重试）──

const escHtml = (s: string): string =>
  String(s ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string,
  );

function loadErrorPage(view: WebContentsView, label: string, url: string, err: string): void {
  const hint =
    label === '设备管理'
      ? '确认 collector 已在本机运行，且「设置」里的「本地端口」一致；改完切回本 tab 重试。'
      : '确认「设置」里的「中心地址」可达；改完切回本 tab 重试。';
  const html =
    '<!doctype html><html lang="zh"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<style>body{background:#0d0d0f;color:#ddd;margin:0;padding:40px;font:13px/1.6 ui-monospace,Menlo,monospace}' +
    'h2{margin:0 0 8px;font-size:15px}p{color:#888;margin:6px 0}code{color:#7aa6c2;word-break:break-all}' +
    'button{margin-top:14px;background:#1b1b1f;color:#ccc;border:1px solid #333;border-radius:4px;padding:8px 18px;font:13px ui-monospace,monospace;cursor:pointer}' +
    'button:hover{border-color:#7aa6c2;color:#ddd}</style></head>' +
    `<body data-url="${escHtml(url)}">` +
    `<h2>${escHtml(label)} 暂不可用</h2>` +
    `<p>加载失败：<code>${escHtml(url)}</code></p>` +
    `<p>原因：<code>${escHtml(err)}</code></p>` +
    `<p>${escHtml(hint)}</p>` +
    '<button id="r">重试</button>' +
    '<script>document.getElementById("r").onclick=function(){location.href=document.body.dataset.url;};</script>' +
    '</body></html>';
  // A tray dismissal can abort even this local error-page navigation.
  void view.webContents.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html)).catch(() => {});
}

function sendStatus(status: CollectorStatus): void {
  mainWin?.webContents.send('collector:status', status);
}

// ── IPC ──

ipcMain.handle('config:read', async () => readEditableConfig());

ipcMain.handle('config:save', async (_e, next: EditableConfig) => {
  await restartCollectorWith(next);
  return { ok: true };
});

ipcMain.handle('status:get', async () => collector?.getStatus() ?? null);

// ── 本地兜底 server ──
// 云端不可达时，用户在设置 tab 点「启动本地兜底」：
//   1. 启动进程内 server（与 CLI 同套路由，无 mDNS / control）
//   2. 保存当前云端 centerUrl
//   3. 把 config.centerUrl 切到 127.0.0.1:8787
//   4. 热重启 collector（停 → 重新读 config → 起）
//   5. 如果当前在看板 tab，重建叠层加载本地 server 页
//
// 关闭时反向：停 server → 恢复 centerUrl → 热重启 → 重建叠层。
function sendLocalServerStatus(): void {
  // 用内存态（快），不阻塞 IPC——live probe 由 renderer 主动调 server:status
  mainWin?.webContents.send('server:status', getLocalServerStatus());
}

ipcMain.handle('server:start', async () => {
  if (isLocalServerRunning()) return { ok: true as const, url: LOCAL_SERVER_URL, mode: 'in-process' };
  try {
    // 启动前保存当前云端地址（从配置文件读，确保拿到的是已保存的值）
    const cfg = await readEditableConfig();
    if (cfg.centerUrl !== LOCAL_SERVER_URL) {
      saveCloudUrl(cfg.centerUrl);
    }

    const result = await startLocalServerFallback({
      info: (m: string): void => pushLog('INFO ', m),
      warn: (m: string): void => pushLog('WARN ', m),
      error: (m: string): void => pushLog('ERROR', m),
    });

    // 切 centerUrl 到本地 + 热重启 collector
    // ★ startLocalServerFallback 内部已 save/restore env，这里 loadConfig 不会受 PORT 泄漏影响
    const localCfg = patchConfigForLocal(cfg);
    await restartCollectorWith(localCfg);

    // 如果当前在看板 tab，重建叠层加载本地 server 页
    if (activeTab === 'dashboard') {
      switchTab('dashboard');
    }

    sendLocalServerStatus();
    return { ok: true as const, url: LOCAL_SERVER_URL, mode: result.mode };
  } catch (err) {
    pushLog('ERROR', `本地兜底 server 启动失败：${String(err)}`);
    sendLocalServerStatus();
    throw err;
  }
});

ipcMain.handle('server:restart', async () => {
  try {
    // 保存云端地址（如果还没保存过）
    const cfg = await readEditableConfig();
    if (cfg.centerUrl !== LOCAL_SERVER_URL) {
      saveCloudUrl(cfg.centerUrl);
    }

    pushLog('INFO ', '重启本地兜底 server：杀掉 8787 占用进程 + 起全新本进程内 server…');
    await restartLocalServerFallback({
      info: (m: string): void => pushLog('INFO ', m),
      warn: (m: string): void => pushLog('WARN ', m),
      error: (m: string): void => pushLog('ERROR', m),
    });

    // 确认 centerUrl 指向本地 + 热重启 collector
    const localCfg = patchConfigForLocal(cfg);
    await restartCollectorWith(localCfg);

    if (activeTab === 'dashboard') {
      switchTab('dashboard');
    }

    sendLocalServerStatus();
    return { ok: true as const, url: LOCAL_SERVER_URL, mode: 'in-process' as const };
  } catch (err) {
    pushLog('ERROR', `本地兜底 server 重启失败：${String(err)}`);
    sendLocalServerStatus();
    throw err;
  }
});

ipcMain.handle('server:stop', async () => {
  if (!isLocalServerRunning()) {
    // 本进程内没起，但可能处于 external 模式——仍要恢复云端
    sendLocalServerStatus();
    return { ok: true as const };
  }
  try {
    await stopLocalServerFallback({
      info: (m: string): void => pushLog('INFO ', m),
      warn: (m: string): void => pushLog('WARN ', m),
      error: (m: string): void => pushLog('ERROR', m),
    });

    // 恢复云端 centerUrl + 热重启 collector
    const cfg = await readEditableConfig();
    const cloudUrl = getSavedCloudUrl() || cfg.centerUrl;
    if (cloudUrl && cloudUrl !== LOCAL_SERVER_URL) {
      const cloudCfg = patchConfigForCloud(cfg, cloudUrl);
      await restartCollectorWith(cloudCfg);
    }

    // 重建看板叠层
    if (activeTab === 'dashboard') {
      switchTab('dashboard');
    }

    sendLocalServerStatus();
    return { ok: true as const };
  } catch (err) {
    pushLog('ERROR', `本地兜底 server 关闭失败：${String(err)}`);
    sendLocalServerStatus();
    throw err;
  }
});

// status 改为 live probe：能探到外部常驻 server
ipcMain.handle('server:status', async () => {
  return probeLocalServerStatus();
});

// 安装 / 重装 agent hooks（Claude / Codex 指向本机 collector）。用户在设置 tab 点按钮触发。
ipcMain.handle('hooks:install', async () => {
  pushLog('INFO ', '开始安装 agent hooks…');
  try {
    const r = await installHooks();
    pushLog(
      'INFO ',
      `hooks 完成：Claude=${r.claude.action} Codex=${r.codex.action} reporter=${r.reporter.refreshed ? '已刷新' : '未变'}${r.errors.length ? ' ' + r.errors.join('; ') : ''}`,
    );
    return r;
  } catch (e) {
    pushLog('ERROR', `hooks 安装异常：${String(e)}`);
    throw e;
  }
});

// Only the local tray toolbar may request these two navigation actions.
ipcMain.on('tray:open', (event, tab: unknown) => {
  if (!trayDashboard?.owns(event.sender)) return;
  if (tab === 'dashboard' || tab === 'settings') showMainWindow(tab);
});
ipcMain.on('tray:show-pet', event => {
  if (!trayDashboard?.owns(event.sender) || event.senderFrame !== event.sender.mainFrame) return;
  trayDashboard.hide();
  petWindow?.setEnabled(true);
});

// 左侧 nav 点 tab → 展开主窗并切到该 tab
ipcMain.on('tab:switch', (_e, tab: unknown) => {
  if (tab === 'dashboard' || tab === 'devices' || tab === 'settings') showMainWindow(tab as Tab);
});

// ── 自动更新 ──

/** 跑一次更新检查；interactive=true 时即使无更新/出错也打日志。结果广播给主窗 + 刷新托盘。 */
async function refreshUpdate(interactive: boolean): Promise<UpdateInfo> {
  let info: UpdateInfo;
  try {
    info = await checkForUpdates(updateToken);
  } catch (e) {
    info = {
      hasUpdate: false,
      currentVersion: app.getVersion(),
      latestVersion: app.getVersion(),
      error: String(e),
    };
    if (interactive) pushLog('ERROR', `检查更新异常：${String(e)}`);
  }
  pendingUpdate = info.hasUpdate ? info : null;
  if (info.hasUpdate) {
    pushLog('INFO ', `发现新版本 ${info.latestVersion}（当前 ${info.currentVersion}），可在托盘「检查更新」处一键更新`);
  } else if (interactive) {
    pushLog('INFO ', info.error ? `检查更新：${info.error}` : `已是最新版本（${info.currentVersion}）`);
  }
  mainWin?.webContents.send('update:info', info);
  updateTray(collector?.getStatus() ?? null);
  return info;
}

/** 执行下载→校验→换装；performUpdate 返回（已 spawn 换装脚本）后定时退出重启。 */
async function doPerformUpdate(): Promise<void> {
  if (!pendingUpdate) return;
  if (isDevMode()) {
    pushLog('WARN ', '开发模式下不执行自动换装');
    mainWin?.webContents.send('update:status', { phase: 'error', error: '开发模式不支持' });
    return;
  }
  const info = pendingUpdate;
  try {
    mainWin?.webContents.send('update:status', { phase: 'downloading' });
    await performUpdate(
      updateToken,
      info,
      (received, total) => mainWin?.webContents.send('update:progress', { received, total }),
      (m) => pushLog('INFO ', m),
    );
    // performUpdate 返回 = 换装脚本已 detached 起来，本进程退出后它接管。
    pushLog('INFO ', '更新已就绪，3 秒后退出并重启…');
    mainWin?.webContents.send('update:status', { phase: 'restarting' });
    const t = setTimeout(() => app.exit(0), 3_000);
    t.unref?.();
  } catch (e) {
    pushLog('ERROR', `更新失败：${String(e)}`);
    mainWin?.webContents.send('update:status', { phase: 'error', error: String(e) });
  }
}

ipcMain.handle('update:get-version', () => app.getVersion());
ipcMain.handle('update:get-token', () => readUpdateToken());
ipcMain.handle('update:set-token', async (_e, t: string) => {
  updateToken = typeof t === 'string' ? t.trim() : '';
  await writeUpdateToken(updateToken);
  return { ok: true };
});
ipcMain.handle('update:check', async () => refreshUpdate(true));
ipcMain.handle('update:do', async () => {
  await doPerformUpdate();
  return { ok: true };
});

// ── app 生命周期 ──

// 单实例锁：第二个实例启动时聚焦已有主窗，不重复起 collector 抢端口。
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => showMainWindow());

  app.whenReady().then(async () => {
    tray = new Tray(makeTrayIcon(false));
    tray.setToolTip('Agent Dashboard Collector — 启动中…');
    updateTray(null);
    trayDashboard = new TrayDashboard({
      anchor: () => tray?.getBounds() ?? null,
      url: () => {
        const cfg = loadConfig();
        const url = buildDashboardUrl(cfg.centerUrl, cfg.token);
        return `${url}${url.includes('?') ? '&' : '?'}tray=1`;
      },
      preloadPath: join(__dirname, 'tray-preload.cjs'),
      pagePath: join(__dirname, 'renderer', 'tray.html'),
      showError: (view, url, error) => {
        pushLog('WARN ', `迷你看板加载失败：${error}`);
        loadErrorPage(view, '看板', url, error);
      },
    });
    if (process.platform === 'darwin') tray.setIgnoreDoubleClickEvents(true);
    tray.on('click', () => trayDashboard?.toggle());
    tray.on('right-click', () => {
      trayDashboard?.hide();
      if (trayMenu) tray?.popUpContextMenu(trayMenu);
    });

    // 纯菜单栏 app：不显示 Dock 图标（LSUIElement 已在 plist 设，dev 兼容）
    if (process.platform === 'darwin') app.dock?.hide();

    petWindow = new PetWindow({
      pagePath: join(__dirname, 'renderer', 'pet.html'),
      preloadPath: join(__dirname, 'pet-preload.cjs'),
      preferencesPath: join(app.getPath('userData'), 'pet-preferences.json'),
      config: () => {
        const cfg = loadConfig();
        return { centerUrl: cfg.centerUrl, token: cfg.token, deviceId: resolveDeviceId(cfg.deviceName) };
      },
      openDashboard: () => showMainWindow('dashboard'),
      onEnabledChange: () => updateTray(collector?.getStatus() ?? null),
      log: message => pushLog('WARN ', message),
    });
    petWindow.start();
    updateTray(collector?.getStatus() ?? null);
    if (petPreview) return;

    await startCollectorInstance();

    // 启动后静默检查一次更新（带令牌才有意义；失败不打扰用户）
    updateToken = await readUpdateToken();
    void refreshUpdate(false);
  });

  // macOS 关窗不退出；真正退出走托盘「退出」或 Cmd+Q
  app.on('window-all-closed', () => {});

  // 退出流程：preventDefault 一次 → 给 stop 最多 3s drain（flush 发不出去会落盘
  // 队列，下次启动回放）→ app.exit(0) 强制退出。绝不让残留连接 / 不可达中心把
  // 退出卡死——这正是「点退出后托盘图标不消失」的根因。app.exit 直接终结进程，
  // 不再依赖 before-quit 的异步二次触发（Electron 该路径不稳）。
  let quitting = false;
  app.on('before-quit', (e) => {
    petWindow?.dispose();
    trayDashboard?.dispose();
    // 第二次进入（stop 已完成或被超时兜底）或 collector 未在跑：放行退出。
    if (quitting || !collector) return;
    quitting = true;
    e.preventDefault();
    void (async () => {
      try {
        // 如果本地兜底 server 在跑，一并关闭（3s 超时兜底）。
        await Promise.race([
          stopLocalServerFallback({
            info: (m: string): void => pushLog('INFO ', m),
            warn: (m: string): void => pushLog('WARN ', m),
            error: (m: string): void => pushLog('ERROR', m),
          }).catch(() => {}),
          new Promise<void>((r) => setTimeout(r, 3_000).unref?.()),
        ]);
        await Promise.race([
          stopCollectorInstance(),
          new Promise<void>((r) => setTimeout(r, 3_000).unref?.()),
        ]);
      } catch {
        /* ignore */
      }
      app.exit(0);
    })();
  });
}
