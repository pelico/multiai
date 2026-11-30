const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  listSites: () => ipcRenderer.invoke('sites:list'),
  saveSite: (patch) => ipcRenderer.invoke('site:save', patch),
  addSite: (s) => ipcRenderer.invoke('site:add', s),
  getConfig: () => ipcRenderer.invoke('config:get'),
  saveConfig: (patch) => ipcRenderer.invoke('config:save', patch),
  deleteSite: (id) => ipcRenderer.invoke('site:delete', id),
  syncViews: (map) => ipcRenderer.invoke('views:sync', map),
  reloadView: (id) => ipcRenderer.invoke('view:reload', id),
  openSettings: () => ipcRenderer.invoke('settings:open'),
  closeSettings: () => ipcRenderer.invoke('settings:close'),
  openSchedule: (payload) => ipcRenderer.invoke('sched:open', payload),
  getSchedDraft: () => ipcRenderer.invoke('sched:draft'),
  closeSchedule: () => ipcRenderer.invoke('sched:close'),
  confirmSchedule: (sendAt) => ipcRenderer.invoke('sched:confirm', { sendAt }),
  sendNow: (siteIds, text) => ipcRenderer.invoke('send:now', { siteIds, text }),
  queueList: () => ipcRenderer.invoke('queue:list'),
  queueCancel: (id) => ipcRenderer.invoke('queue:cancel', id),
  queueDelete: (id) => ipcRenderer.invoke('queue:delete', id),
  queueRetry: (id) => ipcRenderer.invoke('queue:retry', id),
  queueResched: (id) => ipcRenderer.invoke('queue:resched', id),
  winMin: () => ipcRenderer.invoke('win:minimize'),
  winMax: () => ipcRenderer.invoke('win:maximize'),
  winClose: () => ipcRenderer.invoke('win:close'),
  onPush: (cb) => ipcRenderer.on('push', (e, msg) => cb(msg))
});
