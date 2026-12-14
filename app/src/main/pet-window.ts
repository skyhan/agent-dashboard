import { BrowserWindow, ipcMain, screen, powerMonitor } from 'electron';
import { readFileSync, mkdirSync, writeFileSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';
import { PetStateBridge, type PetSnapshot, type PetScope } from './pet-state.ts';

type Point = { x: number; y: number };
type Preferences = { enabled: boolean; scope: PetScope; reducedMotion: boolean; sound: boolean; size: number; position?: Point };
export type PetUiState = { snapshot: PetSnapshot; expanded: boolean; reducedMotion: boolean; sound: boolean; size: number; completionInset: number; scopeLocked?: boolean };
type Options = {
  pagePath: string;
  preloadPath: string;
  preferencesPath: string;
  config: () => { centerUrl: string; token: string; deviceId: string };
  lockedScope?: PetScope;
  externalState?: boolean;
  openDashboard: () => void;
  onEnabledChange?: () => void;
  log: (message: string) => void;
};
const DEFAULT_SIZE = 124;
const MIN_SIZE = 80;
const MAX_SIZE = 280;
const TOPMOST_INTERVAL_MS = 1_000;
const COMPLETION_INSET = 88;

function normalizeSize(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(MIN_SIZE, Math.min(MAX_SIZE, Math.round(value))) : DEFAULT_SIZE;
}

export function petWindowSize(expanded: boolean, size = DEFAULT_SIZE): { width: number; height: number } {
  size = normalizeSize(size);
  return { width: expanded ? Math.max(520, size + 60) : size + 60, height: size + 44 + (expanded ? 484 : 0) };
}

export function clampPetBounds(bounds: Electron.Rectangle, area: Electron.Rectangle): Electron.Rectangle {
  const width = Math.min(bounds.width, area.width);
  const height = Math.min(bounds.height, area.height);
  return {
    width, height,
    x: Math.round(Math.max(area.x, Math.min(bounds.x, area.x + area.width - width))),
    y: Math.round(Math.max(area.y, Math.min(bounds.y, area.y + area.height - height))),
  };
}

/** Coordinates store the compact window, so expanding the list does not move the pet. */
export function resizePetBounds(bounds: Electron.Rectangle, expanded: boolean, size = DEFAULT_SIZE): Electron.Rectangle {
  const dimensions = petWindowSize(expanded, size);
  return { x: bounds.x + bounds.width - dimensions.width, y: bounds.y + bounds.height - dimensions.height, ...dimensions };
}

function equalBounds(a: Electron.Rectangle | null, b: Electron.Rectangle): boolean {
  return a !== null && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

function fitBounds(bounds: Electron.Rectangle, expanded: boolean, size: number, area: Electron.Rectangle) {
  // Only the compact avatar constrains its saved size; the expanded panel adapts in CSS.
  const fittedSize = Math.max(MIN_SIZE, Math.min(normalizeSize(size), Math.floor(area.width) - 60,
    Math.floor(area.height) - 44));
  const compact = resizePetBounds(bounds, false, size);
  const fitted = resizePetBounds({ ...compact, ...petWindowSize(false, fittedSize) }, expanded, fittedSize);
  // Clamp the native window when the full panel cannot fit, without shrinking the avatar.
  return { size: fittedSize, bounds: clampPetBounds(fitted, area) };
}

export class PetWindow {
  private win: BrowserWindow | null = null;
  private preferences: Preferences;
  private savedPreferences: string;
  // All anchors, gestures and saved coordinates exclude the temporary completion inset.
  private logicalBounds: Electron.Rectangle | null = null;
  private expanded = false;
  private completionVisible = false;
  private completionInset = 0;
  private interactive = true;
  private suspended = false;
  private disposed = false;
  private snapshot: PetSnapshot;
  private bridge: PetStateBridge;
  private drag: { cursor: Point; bounds: Electron.Rectangle; size: number; moved: boolean } | null = null;
  private dragTimer: ReturnType<typeof setInterval> | null = null;
  private dragDeadline: ReturnType<typeof setTimeout> | null = null;
  private resize: { cursor: Point; anchor: Point; size: number } | null = null;
  private resizeTimer: ReturnType<typeof setInterval> | null = null;
  private resizeDeadline: ReturnType<typeof setTimeout> | null = null;
  private topmostTimer: ReturnType<typeof setInterval> | null = null;
  private readonly channels: string[] = [];

  constructor(private readonly options: Options) {
    this.preferences = this.readPreferences();
    this.savedPreferences = JSON.stringify(this.preferences);
    this.snapshot = this.emptySnapshot();
    this.bridge = new PetStateBridge(snapshot => { this.snapshot = snapshot; this.sendState(); });
    this.handle('pet:get-state', () => this.state());
    this.handle('pet:expanded', (value: unknown) => { if (typeof value === 'boolean') this.setExpanded(value); });
    this.handle('pet:completion-visible', (value: unknown) => { if (typeof value === 'boolean') this.setCompletionVisible(value); });
    this.handle('pet:scope', (value: unknown) => {
      if (this.options.lockedScope) return;
      if (value !== 'local' && value !== 'all') return;
      if (value === this.preferences.scope) return;
      this.preferences.scope = value;
      this.savePreferences();
      this.refreshConnection();
    });
    this.handle('pet:motion', (value: unknown) => {
      if (typeof value !== 'boolean') return;
      this.preferences.reducedMotion = value;
      this.savePreferences();
      this.sendState();
    });
    this.handle('pet:sound', (value: unknown) => {
      if (typeof value !== 'boolean' || value === this.preferences.sound) return;
      this.preferences.sound = value;
      this.savePreferences();
      this.sendState();
    });
    this.handle('pet:hide', () => this.setEnabled(false));
    this.handle('pet:open-dashboard', () => { this.setExpanded(false); this.options.openDashboard(); });
    this.handle('pet:interactive', (value: unknown) => {
      if (typeof value === 'boolean' && !this.drag && !this.resize) this.setInteractive(value);
    });
    this.handle('pet:drag-start', () => this.startDrag());
    this.handle('pet:drag-end', () => this.endDrag());
    this.handle('pet:resize-start', () => this.startResize());
    this.handle('pet:resize-end', () => this.endResize());
    this.handle('pet:set-size', (value: unknown) => this.setSize(value));
    screen.on('display-removed', this.reposition);
    screen.on('display-metrics-changed', this.reposition);
    powerMonitor.on('suspend', this.suspend);
    powerMonitor.on('resume', this.resume);
    powerMonitor.on('lock-screen', this.suspend);
    powerMonitor.on('unlock-screen', this.resume);
  }

  get enabled(): boolean { return this.preferences.enabled; }

  start(): void { if (this.enabled) this.show(); }

  setEnabled(value: boolean): void {
    if (this.disposed) return;
    this.preferences.enabled = value;
    // Closing a gesture persists its final size/position and enabled flag in one write.
    if (!value) this.destroyWindow();
    this.savePreferences();
    if (value) this.show();
    this.options.onEnabledChange?.();
  }

  /** A display-only host may share its single read-only stream with the pet. */
  setSnapshot(snapshot: PetSnapshot): void {
    if (!this.options.externalState || this.disposed) return;
    this.snapshot = snapshot;
    this.sendState();
  }

  refreshConnection(): void {
    if (this.options.externalState) { this.sendState(); return; }
    if (!this.win || this.suspended) return;
    this.snapshot = this.emptySnapshot();
    this.sendState();
    this.bridge.start({ ...this.options.config(), scope: this.preferences.scope });
  }

  private emptySnapshot(): PetSnapshot {
    return {
      connection: 'connecting', state: 'OFFLINE', scope: this.preferences.scope,
      deviceId: this.options.config().deviceId, total: 0, activeCount: 0,
      counts: { busy: 0, waiting: 0, error: 0, idle: 0 }, sessions: [],
    };
  }

  private state(): PetUiState {
    return { snapshot: this.snapshot, expanded: this.expanded, reducedMotion: this.preferences.reducedMotion,
      sound: this.preferences.sound, size: this.preferences.size, completionInset: this.completionInset,
      ...(this.options.lockedScope ? { scopeLocked: true } : {}) };
  }

  private handle(channel: string, callback: (...args: unknown[]) => unknown): void {
    this.channels.push(channel);
    ipcMain.handle(channel, (event, ...args: unknown[]) => {
      if (!this.win || this.win.isDestroyed() || event.sender !== this.win.webContents || event.senderFrame !== this.win.webContents.mainFrame) return;
      return callback(...args);
    });
  }

  private sendState(): void {
    const contents = this.win?.webContents;
    if (contents && !contents.isDestroyed()) contents.send('pet:state', this.state());
  }

  private sendLayout(resizing?: boolean): void {
    const contents = this.win?.webContents;
    if (contents && !contents.isDestroyed()) contents.send('pet:layout', {
      size: this.preferences.size, expanded: this.expanded, completionInset: this.completionInset,
      ...(resizing === undefined ? {} : { resizing }),
    });
  }

  private setCompletionVisible(value: boolean): void {
    if (!this.win || this.win.isDestroyed() || !this.logicalBounds) return;
    // A late completion must not alter a gesture, revive a hidden window, or add panel padding.
    if (value && (this.expanded || this.drag || this.resize || this.suspended || this.disposed || !this.win.isVisible())) return;
    if (this.completionVisible === value) return;
    this.completionVisible = value;
    this.applyNativeBounds(screen.getDisplayMatching(this.logicalBounds).workArea);
    // Visibility is ephemeral: no preference write, focus/connection work or snapshot refresh.
    this.sendLayout();
  }

  private applyNativeBounds(area: Electron.Rectangle): boolean {
    if (!this.win || this.win.isDestroyed() || !this.logicalBounds) return false;
    const bounds = this.logicalBounds;
    // Take only available space above the logical window. Never shift the pet down to fit a bubble.
    const inset = this.completionVisible && !this.expanded
      ? Math.min(COMPLETION_INSET, Math.max(0, Math.floor(bounds.y - area.y))) : 0;
    const changed = inset !== this.completionInset;
    this.completionInset = inset;
    const nativeBounds = { ...bounds, y: bounds.y - inset, height: bounds.height + inset };
    if (!equalBounds(this.win.getBounds(), nativeBounds)) this.win.setBounds(nativeBounds);
    return changed;
  }

  private applyBounds(bounds: Electron.Rectangle, expanded: boolean, size: number,
    area = screen.getDisplayMatching(bounds).workArea): void {
    if (!this.win || this.win.isDestroyed()) return;
    const fitted = fitBounds(bounds, expanded, size, area);
    const layoutChanged = this.expanded !== expanded || this.preferences.size !== fitted.size;
    this.expanded = expanded;
    if (expanded) this.completionVisible = false;
    this.preferences.size = fitted.size;
    this.logicalBounds = fitted.bounds;
    const insetChanged = this.applyNativeBounds(area);
    if (layoutChanged || insetChanged) this.sendLayout();
  }

  private canRestoreTopmost(win: BrowserWindow): boolean {
    // moveTop() uses SWP_SHOWWINDOW on Windows: never call it for a hidden/stale window.
    return process.platform === 'win32' && this.win === win && !this.disposed
      && !this.suspended && this.enabled && !win.isDestroyed() && win.isVisible();
  }

  private restoreTopmost(win: BrowserWindow): void {
    if (!this.canRestoreTopmost(win)) return;
    // Windows maps the default "floating" level behind the taskbar. screen-saver
    // avoids that placement; it is not a separate, higher Windows topmost band.
    win.setAlwaysOnTop(true, 'screen-saver');
    // Reasserting the same level alone may be a no-op. Raise within the topmost
    // band without activation (SWP_NOACTIVATE), even if the pet was already blurred.
    win.moveTop();
  }

  private startTopmostGuard(win: BrowserWindow): void {
    if (!this.canRestoreTopmost(win)) return;
    this.restoreTopmost(win);
    if (this.topmostTimer !== null) return;
    // Another app can cover an already-inactive pet without generating a blur.
    // Keep this low-frequency check Windows-only and tied to window visibility.
    const timer = setInterval(() => {
      if (this.topmostTimer === timer) this.restoreTopmost(win);
    }, TOPMOST_INTERVAL_MS);
    this.topmostTimer = timer;
    timer.unref?.();
  }

  private stopTopmostGuard(): void {
    if (this.topmostTimer !== null) clearInterval(this.topmostTimer);
    this.topmostTimer = null;
  }

  private show(): void {
    if (this.disposed || this.suspended) return;
    if (this.win) { this.win.showInactive(); return; }
    this.expanded = false;
    this.completionVisible = false;
    this.completionInset = 0;
    const area = screen.getPrimaryDisplay().workArea;
    const saved = this.preferences.position;
    const dimensions = petWindowSize(false, this.preferences.size);
    const initial = { x: saved?.x ?? area.x + area.width - dimensions.width - 28,
      y: saved?.y ?? area.y + area.height - dimensions.height - 24, ...dimensions };
    const fitted = fitBounds(initial, false, this.preferences.size, screen.getDisplayMatching(initial).workArea);
    const adjusted = fitted.size !== this.preferences.size || (saved && (saved.x !== fitted.bounds.x || saved.y !== fitted.bounds.y));
    this.preferences.size = fitted.size;
    this.logicalBounds = fitted.bounds;
    if (adjusted) this.persistPosition();
    const win = new BrowserWindow({
      ...fitted.bounds,
      frame: false, transparent: true, backgroundColor: '#00000000',
      show: false, resizable: false, movable: false, minimizable: false,
      maximizable: false, fullscreenable: false, skipTaskbar: true,
      hasShadow: false, alwaysOnTop: true,
      ...(process.platform === 'darwin' ? { type: 'panel' as const } : {}),
      title: 'Agent Dashboard — 桌宠',
      // Completion chimes are triggered by remote events, not clicks, so audio must not wait for a gesture.
      webPreferences: { preload: this.options.preloadPath, contextIsolation: true, nodeIntegration: false, sandbox: true,
        autoplayPolicy: 'no-user-gesture-required' },
    });
    this.win = win;
    this.interactive = true;
    if (process.platform === 'darwin') {
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    }
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', event => event.preventDefault());
    win.webContents.on('will-attach-webview', event => event.preventDefault());
    win.webContents.on('preload-error', () => this.options.log('桌宠连接接口加载失败，请关闭后重新开启。'));
    win.webContents.on('render-process-gone', () => {
      if (this.win !== win) return;
      this.options.log('桌宠渲染进程已退出，请从托盘重新开启。');
      this.destroyWindow();
    });
    win.webContents.on('did-finish-load', () => { if (this.win === win) this.sendState(); });
    win.webContents.on('before-input-event', (event, input) => {
      if (this.win === win && input.type === 'keyDown' && input.key === 'Escape') { event.preventDefault(); this.setExpanded(false); }
    });
    win.on('show', () => this.startTopmostGuard(win));
    win.on('hide', () => {
      if (this.win !== win) return;
      this.stopTopmostGuard();
      this.setCompletionVisible(false);
    });
    win.once('ready-to-show', () => {
      if (this.win !== win || this.suspended) return;
      win.showInactive();
      this.sendState();
    });
    win.on('blur', () => {
      if (this.win !== win) return;
      this.setExpanded(false);
      this.restoreTopmost(win);
    });
    win.on('close', event => { if (this.win === win) { event.preventDefault(); this.setEnabled(false); } });
    win.on('closed', () => {
      if (this.win !== win) return;
      this.stopTopmostGuard();
      this.win = null;
      // Native contents are already gone; finish from cached geometry without querying Electron.
      this.endDrag(true, false);
      this.endResize(true, false);
      this.logicalBounds = null;
      this.completionVisible = false;
      this.completionInset = 0;
      this.bridge.stop();
    });
    void win.loadFile(this.options.pagePath).catch(() => {
      if (this.win !== win) return;
      this.options.log('桌宠页面加载失败，请重新开启桌宠。');
      this.destroyWindow();
    });
    this.refreshConnection();
  }

  private setExpanded(value: boolean): void {
    if (!this.win || !this.logicalBounds) return;
    const moved = this.endDrag(false);
    const resized = this.endResize(false);
    if (this.expanded === value) {
      if (moved || resized) this.persistPosition();
      return;
    }
    const size = this.preferences.size;
    const compact = resizePetBounds(this.logicalBounds, false, size);
    this.applyBounds(resizePetBounds(this.logicalBounds, value, size), value, size);
    const next = resizePetBounds(this.logicalBounds, false, this.preferences.size);
    if (moved || resized || !equalBounds(compact, next)) this.persistPosition();
    this.setInteractive(true);
    if (value) this.win.focus();
    this.sendState();
  }

  private setInteractive(value: boolean): void {
    if (!this.win || value === this.interactive) return;
    this.interactive = value;
    this.win.setIgnoreMouseEvents(!value, { forward: true });
  }

  private startDrag(): void {
    if (!this.win || this.win.isDestroyed() || !this.logicalBounds || this.drag || this.suspended || this.disposed) return;
    this.endResize();
    this.setCompletionVisible(false);
    this.setInteractive(true);
    this.drag = { cursor: screen.getCursorScreenPoint(), bounds: this.logicalBounds, size: this.preferences.size, moved: false };
    const gesture = this.drag;
    this.dragTimer = setInterval(() => { if (this.drag === gesture) this.moveDrag(); }, 32);
    this.dragTimer.unref?.();
    // A lost pointer-up must not leave the pet following the cursor forever.
    this.dragDeadline = setTimeout(() => { if (this.drag === gesture) this.endDrag(); }, 30_000);
    this.dragDeadline.unref?.();
  }

  private moveDrag(): void {
    if (!this.win || this.win.isDestroyed() || !this.drag) return;
    const cursor = screen.getCursorScreenPoint();
    const dx = cursor.x - this.drag.cursor.x;
    const dy = cursor.y - this.drag.cursor.y;
    if (!this.drag.moved && Math.hypot(dx, dy) < 4) return;
    this.drag.moved = true;
    const bounds = { ...this.drag.bounds, x: this.drag.bounds.x + dx, y: this.drag.bounds.y + dy };
    this.applyBounds(bounds, this.expanded, this.drag.size, screen.getDisplayNearestPoint(cursor).workArea);
  }

  private endDrag(persist = true, sample = true): boolean {
    if (sample) this.moveDrag();
    const moved = this.drag?.moved ?? false;
    this.clearDrag();
    if (moved && persist) this.persistPosition();
    return moved;
  }

  private clearDrag(): void {
    if (this.dragTimer !== null) clearInterval(this.dragTimer);
    if (this.dragDeadline !== null) clearTimeout(this.dragDeadline);
    this.dragTimer = null;
    this.dragDeadline = null;
    this.drag = null;
  }

  private startResize(): void {
    if (!this.win || this.win.isDestroyed() || !this.logicalBounds || this.resize || this.suspended || this.disposed) return;
    this.endDrag();
    this.setCompletionVisible(false);
    this.setInteractive(true);
    const { x, y } = resizePetBounds(this.logicalBounds, false, this.preferences.size);
    this.resize = { cursor: screen.getCursorScreenPoint(), anchor: { x, y }, size: this.preferences.size };
    const gesture = this.resize;
    this.resizeTimer = setInterval(() => { if (this.resize === gesture) this.moveResize(); }, 32);
    this.resizeTimer.unref?.();
    this.resizeDeadline = setTimeout(() => { if (this.resize === gesture) this.endResize(); }, 30_000);
    this.resizeDeadline.unref?.();
    this.sendLayout(true);
  }

  private applySize(size: number, anchor: Point): void {
    const compact = { ...anchor, ...petWindowSize(false, size) };
    this.applyBounds(resizePetBounds(compact, this.expanded, size), this.expanded, size);
  }

  private moveResize(): void {
    if (!this.win || this.win.isDestroyed() || !this.resize) return;
    const cursor = screen.getCursorScreenPoint();
    const delta = ((cursor.x - this.resize.cursor.x) + (cursor.y - this.resize.cursor.y)) / 2;
    this.applySize(normalizeSize(this.resize.size + delta), this.resize.anchor);
  }

  private endResize(persist = true, sample = true): boolean {
    if (sample) this.moveResize();
    const gesture = this.resize;
    const compact = this.logicalBounds && resizePetBounds(this.logicalBounds, false, this.preferences.size);
    const changed = !!gesture && !!compact && (gesture.size !== this.preferences.size
      || gesture.anchor.x !== compact.x || gesture.anchor.y !== compact.y);
    if (this.resizeTimer !== null) clearInterval(this.resizeTimer);
    if (this.resizeDeadline !== null) clearTimeout(this.resizeDeadline);
    this.resizeTimer = null;
    this.resizeDeadline = null;
    this.resize = null;
    if (gesture) this.sendLayout(false);
    if (changed && persist) this.persistPosition();
    return changed;
  }

  private setSize(value: unknown): void {
    if (typeof value !== 'number' || !Number.isFinite(value) || !this.win || !this.logicalBounds || this.suspended) return;
    const before = { size: this.preferences.size, bounds: this.logicalBounds };
    // Combine an interrupted gesture and keyboard/reset action into one final persisted layout.
    const moved = this.endDrag(false);
    const resized = this.endResize(false);
    const anchor = resizePetBounds(this.logicalBounds, false, this.preferences.size);
    this.applySize(normalizeSize(value), anchor);
    if (moved || resized || before.size !== this.preferences.size || !equalBounds(before.bounds, this.logicalBounds)) this.persistPosition();
  }

  private persistPosition(): void {
    if (!this.logicalBounds) return;
    const { x, y } = resizePetBounds(this.logicalBounds, false, this.preferences.size);
    this.preferences.position = { x, y };
    this.savePreferences();
  }

  private reposition = (): void => {
    if (!this.win || !this.logicalBounds) return;
    // A changed display can warp cursor coordinates; do not interpret that warp as a gesture.
    this.endDrag(false, false);
    this.endResize(false, false);
    this.applyBounds(this.logicalBounds, this.expanded, this.preferences.size);
    this.persistPosition();
    this.restoreTopmost(this.win);
  };

  private suspend = (): void => {
    this.suspended = true;
    this.stopTopmostGuard();
    this.bridge.stop();
    this.endDrag();
    this.endResize();
    this.setCompletionVisible(false);
    this.win?.hide();
  };

  private resume = (): void => {
    this.suspended = false;
    if (!this.enabled) return;
    if (!this.win) this.show();
    else { this.refreshConnection(); this.win.showInactive(); }
  };

  private readPreferences(): Preferences {
    const defaults: Preferences = { enabled: true, scope: this.options.lockedScope ?? 'local', reducedMotion: false, sound: true, size: DEFAULT_SIZE };
    try {
      const raw = JSON.parse(readFileSync(this.options.preferencesPath, 'utf8'));
      return {
        enabled: typeof raw.enabled === 'boolean' ? raw.enabled : defaults.enabled,
        scope: this.options.lockedScope ?? (raw.scope === 'all' ? 'all' : 'local'),
        reducedMotion: raw.reducedMotion === true,
        sound: typeof raw.sound === 'boolean' ? raw.sound : defaults.sound,
        size: normalizeSize(raw.size),
        ...(Number.isFinite(raw.position?.x) && Number.isFinite(raw.position?.y)
          ? { position: { x: raw.position.x, y: raw.position.y } } : {}),
      };
    } catch { return defaults; }
  }

  private savePreferences(): void {
    const serialized = JSON.stringify(this.preferences);
    if (serialized === this.savedPreferences) return;
    try {
      mkdirSync(dirname(this.options.preferencesPath), { recursive: true });
      const tmp = `${this.options.preferencesPath}.tmp`;
      writeFileSync(tmp, serialized, { mode: 0o600 });
      renameSync(tmp, this.options.preferencesPath);
      this.savedPreferences = serialized;
    } catch { this.options.log('桌宠偏好未能保存，本次设置仍然生效。'); }
  }

  private destroyWindow(): void {
    this.stopTopmostGuard();
    this.endDrag();
    this.endResize();
    this.bridge.stop();
    const win = this.win;
    this.win = null;
    this.logicalBounds = null;
    this.expanded = false;
    this.completionVisible = false;
    this.completionInset = 0;
    if (win && !win.isDestroyed()) win.destroy();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.destroyWindow();
    for (const channel of this.channels) ipcMain.removeHandler(channel);
    screen.removeListener('display-removed', this.reposition);
    screen.removeListener('display-metrics-changed', this.reposition);
    powerMonitor.removeListener('suspend', this.suspend);
    powerMonitor.removeListener('resume', this.resume);
    powerMonitor.removeListener('lock-screen', this.suspend);
    powerMonitor.removeListener('unlock-screen', this.resume);
  }
}
