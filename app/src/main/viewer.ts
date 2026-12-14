/** Display-only desktop entry: no collector, local server, agent discovery or serial imports. */
import { app, BrowserWindow, Tray, Menu, ipcMain, nativeImage, powerMonitor, screen } from 'electron';
import { join } from 'node:path';
import { PetWindow } from './pet-window.ts';
import { PetStateBridge, type PetSnapshot } from './pet-state.ts';
import { trayDashboardBounds } from './tray-dashboard.ts';
import { readViewerConfig, writeViewerConfig, EMPTY_VIEWER_CONFIG, type ViewerConfig } from './viewer-config.ts';
import { checkViewerUpdate, installViewerUpdate, readViewerUpdateToken, writeViewerUpdateToken, type ViewerUpdate } from './viewer-updater.ts';

app.setName('Agent Dashboard Viewer');
// Separate storage and single-instance lock from Collector, including development runs.
app.setPath('userData', join(app.getPath('appData'), 'agent-dashboard-viewer'));
if (process.platform === 'win32') app.setAppUserModelId('io.github.skyhan.agent-dashboard-viewer');
const configPath = join(app.getPath('userData'), 'config.json');
let config: ViewerConfig = { ...EMPTY_VIEWER_CONFIG };
let mainWindow: BrowserWindow | null = null;
let popup: BrowserWindow | null = null;
let tray: Tray | null = null;
let pet: PetWindow | null = null;
let quitting = false;
let suspended = false;
let updating = false;
let checking = false;
let saving = false;
let popupBlur: ReturnType<typeof setTimeout> | undefined;
let pending: ViewerUpdate | null = null;
let updateError = '';
let updateStatus: { phase: string; percent?: number; error?: string } = { phase: 'idle' };
let snapshot: PetSnapshot = emptySnapshot();
const bridge = new PetStateBridge(next => { snapshot = next; publish(); });

function emptySnapshot(): PetSnapshot {
  return { connection: 'offline', state: 'OFFLINE', scope: 'all', deviceId: '', total: 0, activeCount: 0,
    counts: { busy: 0, waiting: 0, error: 0, idle: 0 }, sessions: [] };
}
function viewState() {
  return { snapshot, configured: !!config.centerUrl, petEnabled: pet?.enabled ?? false,
    version: app.getVersion(), update: pending, updateError, updateStatus };
}
function publish(): void {
  if (quitting) return;
  for (const win of [mainWindow, popup]) if (win && !win.isDestroyed()) win.webContents.send('viewer:state', viewState());
  pet?.setSnapshot(snapshot);
  updateTray();
}
function reconnect(): void {
  bridge.stop();
  snapshot = emptySnapshot();
  publish();
  if (config.centerUrl && !suspended) bridge.start({ ...config, scope: 'all', deviceId: '' });
}
function trayIcon() {
  // Raw BGRA bitmap avoids platform-specific macOS template images and external image files.
  const size = 32;
  const bytes = Buffer.alloc(size * size * 4);
  const rgb = snapshot.connection !== 'online' ? [144, 144, 144]
    : snapshot.state === 'WAITING' ? [240, 173, 78] : snapshot.state === 'ERROR' ? [232, 104, 104] : [104, 195, 158];
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const r = Math.hypot(x - 15.5, y - 15.5);
    if (r < 13 && (r > 9 || Math.abs(x - 15.5) < 3 || Math.abs(y - 15.5) < 3)) {
      const i = (y * size + x) * 4;
      bytes[i] = rgb[2]!; bytes[i + 1] = rgb[1]!; bytes[i + 2] = rgb[0]!; bytes[i + 3] = 255;
    }
  }
  return nativeImage.createFromBitmap(bytes, { width: size, height: size, scaleFactor: 1 });
}
function updateTray(): void {
  if (!tray) return;
  const status = !config.centerUrl ? '请配置中心' : snapshot.connection === 'online'
    ? `已连接 · ${snapshot.total} 个会话` : snapshot.connection === 'connecting' ? '正在连接中心' : '中心断线 · 自动重连';
  tray.setImage(trayIcon());
  tray.setToolTip(`Agent Dashboard Viewer — ${status}`);
}
function menu(): Electron.Menu {
  return Menu.buildFromTemplate([
    { label: '打开看板', click: () => showMain('sessions') },
    { label: '配置中心', click: () => showMain('settings') },
    { label: '显示桌宠', type: 'checkbox', checked: pet?.enabled ?? false, click: item => { pet?.setEnabled(item.checked); publish(); } },
    { label: '检查更新', enabled: !updating, click: () => { showMain('settings'); void checkUpdate(); } },
    { type: 'separator' }, { label: '退出', click: () => app.quit() },
  ]);
}
function closePopup(): void {
  clearTimeout(popupBlur);
  popupBlur = undefined;
  const previous = popup;
  popup = null;
  previous?.destroy();
}
function createWindow(isPopup: boolean): BrowserWindow {
  const bounds = isPopup && tray ? trayDashboardBounds(tray.getBounds(), screen.getDisplayMatching(tray.getBounds()).workArea) : {};
  const win = new BrowserWindow({ width: 880, height: 660, minWidth: isPopup ? 0 : 680, minHeight: isPopup ? 0 : 500,
    ...bounds, title: 'Agent Dashboard Viewer', show: false, frame: !isPopup, resizable: !isPopup,
    skipTaskbar: isPopup, alwaysOnTop: isPopup, backgroundColor: '#0d1117', autoHideMenuBar: true,
    webPreferences: { preload: join(__dirname, 'viewer-preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', event => event.preventDefault());
  win.webContents.on('will-attach-webview', event => event.preventDefault());
  win.once('ready-to-show', () => { if (!win.isDestroyed()) { win.show(); publish(); } });
  void win.loadFile(join(__dirname, 'renderer', 'viewer.html'), { hash: isPopup ? 'tray' : 'main' }).catch(() => {
    if (win.isDestroyed()) return;
    if (isPopup) closePopup();
    else win.setTitle('Agent Dashboard Viewer — 页面加载失败，请重新启动');
  });
  return win;
}
function showMain(tab: 'settings' | 'sessions' = 'settings'): void {
  closePopup();
  if (!mainWindow) {
    mainWindow = createWindow(false);
    const win = mainWindow;
    win.webContents.once('did-finish-load', () => win.webContents.send('viewer:tab', config.centerUrl ? tab : 'settings'));
    win.on('close', event => { if (!quitting) { event.preventDefault(); win.hide(); } });
    win.on('closed', () => { if (mainWindow === win) mainWindow = null; });
  } else {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show(); mainWindow.focus(); mainWindow.webContents.send('viewer:tab', config.centerUrl ? tab : 'settings');
  }
}
function togglePopup(): void {
  if (popup) { closePopup(); return; }
  if (!config.centerUrl) { showMain(); return; }
  popup = createWindow(true);
  const win = popup;
  win.on('blur', () => {
    clearTimeout(popupBlur);
    popupBlur = setTimeout(() => { if (popup === win) closePopup(); }, 150);
  });
  win.on('focus', () => { clearTimeout(popupBlur); popupBlur = undefined; });
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown' && input.key === 'Escape') { event.preventDefault(); closePopup(); }
  });
  win.on('closed', () => { if (popup === win) { clearTimeout(popupBlur); popupBlur = undefined; popup = null; } });
}
function trusted(event: Electron.IpcMainInvokeEvent): boolean {
  return [mainWindow, popup].some(win => win && !win.isDestroyed()
    && event.sender === win.webContents && event.senderFrame === win.webContents.mainFrame);
}
function handle(channel: string, fn: (...args: any[]) => unknown, mainOnly = false): void {
  ipcMain.handle(channel, (event, ...args: unknown[]) => {
    if (!trusted(event) || (mainOnly && event.sender !== mainWindow?.webContents)) throw new Error('不允许此窗口执行该操作');
    return fn(...args);
  });
}
async function checkUpdate(): Promise<void> {
  if (updating || checking) return;
  checking = true;
  try {
    pending = await checkViewerUpdate(await readViewerUpdateToken());
    updateError = '';
    updateStatus = { phase: pending ? 'available' : 'current' };
  } catch (error) {
    pending = null;
    updateError = error instanceof Error ? error.message : '检查更新失败';
  } finally { checking = false; }
  publish();
}
handle('viewer:state', () => viewState());
handle('viewer:config', () => config, true);
handle('viewer:save', async (input: unknown) => {
  if (saving) throw new Error('正在保存配置，请稍候');
  saving = true;
  try { config = await writeViewerConfig(configPath, input); reconnect(); pet?.start(); return config; }
  finally { saving = false; }
}, true);
handle('viewer:open', (tab: unknown) => showMain(tab === 'sessions' ? 'sessions' : 'settings'));
handle('viewer:pet', (enabled: unknown) => { if (typeof enabled === 'boolean') { pet?.setEnabled(enabled); publish(); } });
handle('viewer:update-token', () => readViewerUpdateToken(), true);
handle('viewer:save-update-token', async (value: unknown) => {
  if (typeof value !== 'string' || value.length > 8192 || /[\u0000-\u001f\u007f]/.test(value)) throw new Error('更新令牌格式无效');
  await writeViewerUpdateToken(value.trim());
}, true);
handle('viewer:check-update', checkUpdate, true);
handle('viewer:install-update', async () => {
  if (updating || !pending) return;
  updating = true;
  updateStatus = { phase: 'downloading', percent: 0 }; publish();
  try {
    await installViewerUpdate(await readViewerUpdateToken(), pending, percent => {
      updateStatus = { phase: 'downloading', percent }; publish();
    });
    updateStatus = { phase: 'installing' }; publish();
    app.quit();
  } catch (error) {
    updating = false;
    updateStatus = { phase: 'error', error: error instanceof Error ? error.message : '安装更新失败' }; publish();
  }
}, true);

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) app.quit();
else {
  app.on('second-instance', () => { if (app.isReady()) showMain('sessions'); });
  app.on('window-all-closed', () => {});
  app.on('before-quit', () => { quitting = true; bridge.stop(); pet?.dispose(); closePopup(); tray?.destroy(); });
  app.whenReady().then(async () => {
    config = await readViewerConfig(configPath);
    if (quitting) return;
    tray = new Tray(trayIcon());
    tray.on('click', togglePopup);
    tray.on('right-click', () => { closePopup(); tray?.popUpContextMenu(menu()); });
    pet = new PetWindow({ pagePath: join(__dirname, 'renderer', 'pet.html'), preloadPath: join(__dirname, 'pet-preload.cjs'),
      preferencesPath: join(app.getPath('userData'), 'pet-preferences.json'), config: () => ({ ...config, deviceId: '' }),
      lockedScope: 'all', externalState: true, openDashboard: () => showMain('sessions'),
      onEnabledChange: publish, log: message => { console.warn(message); },
    });
    reconnect();
    if (config.centerUrl) pet.start();
    else showMain();
    const pause = () => { suspended = true; bridge.stop(); snapshot = emptySnapshot(); publish(); closePopup(); };
    const resume = () => { suspended = false; reconnect(); };
    powerMonitor.on('suspend', pause); powerMonitor.on('lock-screen', pause);
    powerMonitor.on('resume', resume); powerMonitor.on('unlock-screen', resume);
    screen.on('display-metrics-changed', closePopup); screen.on('display-removed', closePopup);
    // A missing token is normal on first launch. Never open authentication UI automatically.
    if (await readViewerUpdateToken()) void checkUpdate();
  });
}
