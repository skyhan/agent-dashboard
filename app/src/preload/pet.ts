import { contextBridge, ipcRenderer } from 'electron';
import type { PetUiState } from '../main/pet-window.ts';

const send = (channel: string, value?: unknown): void => {
  void ipcRenderer.invoke(channel, value).catch(() => {});
};
contextBridge.exposeInMainWorld('pet', {
  getState: (): Promise<PetUiState> => ipcRenderer.invoke('pet:get-state'),
  onState: (callback: (state: PetUiState) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, state: PetUiState): void => callback(state);
    ipcRenderer.on('pet:state', listener);
    return () => ipcRenderer.removeListener('pet:state', listener);
  },
  onLayout: (callback: (layout: { size: number; expanded: boolean; completionInset: number; resizing?: boolean }) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, layout: { size: number; expanded: boolean; completionInset: number; resizing?: boolean }): void => callback(layout);
    ipcRenderer.on('pet:layout', listener);
    return () => ipcRenderer.removeListener('pet:layout', listener);
  },
  startResize: (): void => send('pet:resize-start'),
  endResize: (): Promise<void> => ipcRenderer.invoke('pet:resize-end').catch(() => {}),
  setSize: (value: number): void => send('pet:set-size', value),
  setExpanded: (value: boolean): void => send('pet:expanded', value),
  setCompletionVisible: (value: boolean): void => send('pet:completion-visible', value),
  setScope: (value: 'local' | 'all'): void => send('pet:scope', value),
  setReducedMotion: (value: boolean): void => send('pet:motion', value),
  setSound: (value: boolean): void => send('pet:sound', value),
  hide: (): void => send('pet:hide'),
  openDashboard: (): void => send('pet:open-dashboard'),
  setInteractive: (value: boolean): void => send('pet:interactive', value),
  startDrag: (): void => send('pet:drag-start'),
  endDrag: (): Promise<boolean> => ipcRenderer.invoke('pet:drag-end').catch(() => true),
});
