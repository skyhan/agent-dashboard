import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('trayDashboard', {
  open: (tab: 'dashboard' | 'settings'): void => ipcRenderer.send('tray:open', tab),
  showPet: (): void => ipcRenderer.send('tray:show-pet'),
});
