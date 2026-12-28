const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('tracker', {
  getState: () => ipcRenderer.invoke('get-state'),
  saveConfig: (url, key) => ipcRenderer.invoke('save-config', { url, key }),
  login: (email, password, create) => ipcRenderer.invoke('login', { email, password, create }),
  logout: () => ipcRenderer.invoke('logout'),
  start: () => ipcRenderer.invoke('start'),
  pause: () => ipcRenderer.invoke('pause'),
  clockOut: () => ipcRenderer.invoke('clockout'),
  report: () => ipcRenderer.invoke('report'),
  openReset: () => ipcRenderer.invoke('open-reset'),
  leaveList: () => ipcRenderer.invoke('leave-list'),
  leaveCreate: (data) => ipcRenderer.invoke('leave-create', data),
  leaveCancel: (id) => ipcRenderer.invoke('leave-cancel', id),
  onState: (fn) => ipcRenderer.on('state', (_e, s) => fn(s)),
});
