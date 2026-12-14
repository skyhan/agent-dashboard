import { contextBridge, ipcRenderer } from 'electron';
const listen = (channel: string, callback: (value: any) => void) => {
  const handler = (_event: Electron.IpcRendererEvent, value: unknown) => callback(value);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
};
contextBridge.exposeInMainWorld('viewer', {
  getState: () => ipcRenderer.invoke('viewer:state'),
  readConfig: () => ipcRenderer.invoke('viewer:config'),
  saveConfig: (input: unknown) => ipcRenderer.invoke('viewer:save', input),
  open: (tab: string) => ipcRenderer.invoke('viewer:open', tab),
  setPet: (enabled: boolean) => ipcRenderer.invoke('viewer:pet', enabled),
  getUpdateToken: () => ipcRenderer.invoke('viewer:update-token'),
  saveUpdateToken: (token: string) => ipcRenderer.invoke('viewer:save-update-token', token),
  checkUpdate: () => ipcRenderer.invoke('viewer:check-update'),
  installUpdate: () => ipcRenderer.invoke('viewer:install-update'),
  onState: (callback: (value: any) => void) => listen('viewer:state', callback),
  onTab: (callback: (value: string) => void) => listen('viewer:tab', callback),
});
