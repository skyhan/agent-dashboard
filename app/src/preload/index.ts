/**
 * preload —— renderer 与主进程之间的安全桥梁。
 *
 * contextIsolation 开启，renderer 只能通过 window.collector 访问这几个
 * 显式暴露的方法，拿不到 Node 能力。
 */

import { contextBridge, ipcRenderer } from 'electron';
import type { EditableConfig } from '../main/config-store.ts';

const api = {
  /** 读当前配置。 */
  readConfig: (): Promise<EditableConfig> => ipcRenderer.invoke('config:read'),
  /** 保存配置（触发 collector 热重启）。 */
  saveConfig: (cfg: EditableConfig): Promise<{ ok: true }> => ipcRenderer.invoke('config:save', cfg),
  /** 取当前运行态。 */
  getStatus: (): Promise<unknown> => ipcRenderer.invoke('status:get'),
  /** 安装 / 重装 agent hooks（Claude / Codex 指向本机 collector）。 */
  installHooks: (): Promise<unknown> => ipcRenderer.invoke('hooks:install'),
  /** 订阅状态变化。 */
  onStatus: (cb: (status: unknown) => void): (() => void) => {
    const listener = (_e: unknown, status: unknown): void => cb(status);
    ipcRenderer.on('collector:status', listener);
    return () => ipcRenderer.removeListener('collector:status', listener);
  },
  /** 订阅日志行。 */
  onLog: (cb: (line: string) => void): (() => void) => {
    const listener = (_e: unknown, line: string): void => cb(line);
    ipcRenderer.on('collector:log', listener);
    return () => ipcRenderer.removeListener('collector:log', listener);
  },

  // ── 左侧 tab 切换 ──
  /** 点左侧 nav → 展开主窗并切到该 tab（主进程销毁旧叠层、重建新叠层）。 */
  switchTab: (tab: 'dashboard' | 'devices' | 'settings'): void =>
    ipcRenderer.send('tab:switch', tab),
  /** 订阅当前激活 tab 变化（用于高亮 nav）。 */
  onTabChanged: (cb: (tab: 'dashboard' | 'devices' | 'settings') => void): (() => void) => {
    const listener = (_e: unknown, tab: 'dashboard' | 'devices' | 'settings'): void => cb(tab);
    ipcRenderer.on('tab:changed', listener);
    return () => ipcRenderer.removeListener('tab:changed', listener);
  },

  // ── 本地兜底 server ──
  /** 启动进程内本地 server（云端不可达时的兜底）。返回 { ok, url, mode }。 */
  startLocalServer: (): Promise<{ ok: true; url: string; mode: 'in-process' | 'external' }> =>
    ipcRenderer.invoke('server:start'),
  /** 重启：杀掉 8787 占用进程 + 起全新本进程内 server。 */
  restartLocalServer: (): Promise<{ ok: true; url: string; mode: 'in-process' }> =>
    ipcRenderer.invoke('server:restart'),
  /** 关闭进程内本地 server，恢复云端 centerUrl。 */
  stopLocalServer: (): Promise<{ ok: true }> =>
    ipcRenderer.invoke('server:stop'),
  /** 实时探测本地 server 状态（含外部常驻进程）。返回 { running, mode }。 */
  getLocalServerStatus: (): Promise<{ running: boolean; mode: 'in-process' | 'external' | null }> =>
    ipcRenderer.invoke('server:status'),
  /** 订阅本地 server 状态变化（内存态推送，快）。 */
  onLocalServerStatus: (
    cb: (s: { running: boolean; mode: 'in-process' | 'external' | null }) => void,
  ): (() => void) => {
    const listener = (
      _e: unknown,
      s: { running: boolean; mode: 'in-process' | 'external' | null },
    ): void => cb(s);
    ipcRenderer.on('server:status', listener);
    return () => ipcRenderer.removeListener('server:status', listener);
  },

  // ── 自动更新 ──
  /** 当前 app 版本号（来自 app.asar 内 package.json）。 */
  getAppVersion: (): Promise<string> => ipcRenderer.invoke('update:get-version'),
  /** 读已存的 GitHub 更新令牌（回填输入框）。 */
  getUpdateToken: (): Promise<string> => ipcRenderer.invoke('update:get-token'),
  /** 保存更新令牌到本地（0600），不触发 collector 重启。 */
  setUpdateToken: (token: string): Promise<{ ok: true }> => ipcRenderer.invoke('update:set-token', token),
  /** 主动检查更新，返回 UpdateInfo。 */
  checkForUpdates: (): Promise<unknown> => ipcRenderer.invoke('update:check'),
  /** 触发下载+换装（成功后 app 会退出重启）。 */
  doUpdate: (): Promise<{ ok: true }> => ipcRenderer.invoke('update:do'),
  /** 订阅更新信息（检查结果 / 启动期回灌）。 */
  onUpdateInfo: (cb: (info: unknown) => void): (() => void) => {
    const listener = (_e: unknown, info: unknown): void => cb(info);
    ipcRenderer.on('update:info', listener);
    return () => ipcRenderer.removeListener('update:info', listener);
  },
  /** 订阅下载进度 {received,total}。 */
  onUpdateProgress: (cb: (p: { received: number; total: number }) => void): (() => void) => {
    const listener = (_e: unknown, p: { received: number; total: number }): void => cb(p);
    ipcRenderer.on('update:progress', listener);
    return () => ipcRenderer.removeListener('update:progress', listener);
  },
  /** 订阅更新状态 {phase:'downloading'|'restarting'|'error', error?}。 */
  onUpdateStatus: (cb: (s: { phase: string; error?: string }) => void): (() => void) => {
    const listener = (_e: unknown, s: { phase: string; error?: string }): void => cb(s);
    ipcRenderer.on('update:status', listener);
    return () => ipcRenderer.removeListener('update:status', listener);
  },
};

contextBridge.exposeInMainWorld('collector', api);
