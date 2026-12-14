import { BrowserWindow, WebContentsView, screen } from 'electron';

const WIDTH = 504;
const HEIGHT = 384;
const TOOLBAR_HEIGHT = 40;
const MARGIN = 8;

// Older centers ignore ?tray=1. Keep local previews usable during a rolling update.
const LEGACY_TRAY_CSS = `
  html.tray-mode body { padding:12px; }
  html.tray-mode body > h1, html.tray-mode body > .sub, html.tray-mode #tabs,
  html.tray-mode #pane-sim > .sub, html.tray-mode .controls, html.tray-mode figcaption,
  html.tray-mode .tabpane:not(#pane-sim) { display:none; }
  html.tray-mode #pane-sim, html.tray-mode .wrap { display:block; }
  html.tray-mode .bezel { display:block; width:fit-content; padding:0; border:0; border-radius:0; box-shadow:none; }
`;

/** All coordinates are DIP, including displays to the left/above the primary display. */
export function trayDashboardBounds(anchor: Electron.Rectangle, workArea: Electron.Rectangle): Electron.Rectangle {
  const width = Math.min(WIDTH, workArea.width - MARGIN * 2);
  const height = Math.min(HEIGHT, workArea.height - MARGIN * 2);
  const below = anchor.y + anchor.height + MARGIN;
  const y = below + height <= workArea.y + workArea.height
    ? below
    : anchor.y - height - MARGIN;
  return {
    x: Math.round(Math.max(workArea.x + MARGIN, Math.min(
      anchor.x + anchor.width / 2 - width / 2,
      workArea.x + workArea.width - width - MARGIN,
    ))),
    y: Math.round(Math.max(workArea.y + MARGIN, Math.min(y, workArea.y + workArea.height - height - MARGIN))),
    width,
    height,
  };
}

type Options = {
  anchor: () => Electron.Rectangle | null;
  url: () => string;
  preloadPath: string;
  pagePath: string;
  showError: (view: WebContentsView, url: string, error: string) => void;
};

/** The local toolbar has IPC; the remote dashboard never receives a preload. */
export class TrayDashboard {
  private win: BrowserWindow | null = null;
  private view: WebContentsView | null = null;
  private blurTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly options: Options) {
    screen.on('display-metrics-changed', this.hide);
    screen.on('display-removed', this.hide);
  }

  owns(webContents: Electron.WebContents): boolean {
    return this.win?.webContents === webContents;
  }

  toggle = (): void => {
    // Also cancel a not-yet-visible window or a pending blur from clicking the tray again.
    if (this.win) {
      this.hide();
      return;
    }
    const anchor = this.options.anchor();
    if (!anchor) return;
    const bounds = trayDashboardBounds(anchor, screen.getDisplayMatching(anchor).workArea);
    const win = new BrowserWindow({
      ...bounds,
      frame: false,
      show: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      hasShadow: true,
      backgroundColor: '#0d0d0f',
      title: 'Agent Dashboard — 迷你看板',
      webPreferences: {
        preload: this.options.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    this.win = win;
    if (process.platform === 'darwin') {
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    }

    const view = new WebContentsView({
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    this.view = view;
    view.setBackgroundColor('#0d0d0f');
    view.setBounds({ x: 0, y: 0, width: bounds.width, height: bounds.height - TOOLBAR_HEIGHT });
    view.setVisible(false);
    win.contentView.addChildView(view);
    const alive = (): boolean => this.win === win && this.view === view && !view.webContents.isDestroyed();
    const url = this.options.url();

    // Neither the trusted toolbar nor the remote dashboard may open arbitrary windows.
    for (const contents of [win.webContents, view.webContents]) {
      contents.setWindowOpenHandler(() => ({ action: 'deny' }));
      contents.on('before-input-event', (event, input) => {
        if (input.type === 'keyDown' && input.key === 'Escape') {
          event.preventDefault();
          this.hide();
        }
      });
    }
    win.webContents.on('will-navigate', event => event.preventDefault());
    view.webContents.on('will-navigate', (event, nextUrl) => {
      // The generated error page can retry this exact URL; other navigation is not needed.
      if (nextUrl !== url) event.preventDefault();
    });
    view.webContents.setAudioMuted(true);
    view.webContents.on('did-finish-load', () => {
      void (async () => {
        if (!alive()) return;
        // Run only fixed presentation code, never server-provided code in the main process.
        const legacy = await view.webContents.executeJavaScript(`
          (() => {
            if (!document.getElementById('c320') || document.documentElement.classList.contains('tray-mode')) return false;
            window.switchTab?.('sim');
            document.getElementById('z1')?.click();
            document.documentElement.classList.add('tray-mode');
            return true;
          })()
        `);
        if (legacy && alive()) await view.webContents.insertCSS(LEGACY_TRAY_CSS);
      })().catch(() => {
        // Navigation may be cancelled by a tray dismissal; do not resurrect the window.
      }).finally(() => {
        if (!alive()) return;
        view.setVisible(true);
        if (win.isVisible()) view.webContents.focus();
      });
    });
    view.webContents.on('did-fail-load', (_event, code, description, _url, isMainFrame) => {
      if (!alive() || !isMainFrame || code === -3) return;
      this.options.showError(view, url, `${code} ${description}`);
    });

    win.once('ready-to-show', () => {
      if (this.win !== win) return;
      win.show();
      win.focus();
      if (view.getVisible()) view.webContents.focus();
    });
    win.on('blur', () => {
      this.clearBlurTimer();
      // macOS emits blur before the tray click; defer so the click closes rather than reopens.
      this.blurTimer = setTimeout(this.hide, 150);
    });
    win.on('focus', () => this.clearBlurTimer());
    win.on('close', event => {
      event.preventDefault();
      this.hide();
    });
    win.on('closed', () => {
      if (this.win === win) this.hide();
    });
    void win.loadFile(this.options.pagePath).catch(() => {
      if (this.win === win) this.hide();
    });
    // did-fail-load supplies the retry page. The rejection also fires when closed during load.
    void view.webContents.loadURL(url).catch(() => {});
  };

  hide = (): void => {
    this.clearBlurTimer();
    const win = this.win;
    const view = this.view;
    this.win = null;
    this.view = null;
    // WebContentsView is not automatically destroyed with its parent window.
    if (view && !view.webContents.isDestroyed()) view.webContents.close();
    if (win && !win.isDestroyed()) win.destroy();
  };

  dispose(): void {
    this.hide();
    screen.removeListener('display-metrics-changed', this.hide);
    screen.removeListener('display-removed', this.hide);
  }

  private clearBlurTimer(): void {
    if (this.blurTimer) clearTimeout(this.blurTimer);
    this.blurTimer = null;
  }
}
