// Sandboxed preload: the page gets these calls and nothing else from Node or Electron.
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('keeper', {
  info: () => ipcRenderer.invoke('app:info'),
  send: (text) => ipcRenderer.invoke('keeper:send', String(text)),
  stop: () => ipcRenderer.invoke('keeper:stop'),
  reset: () => ipcRenderer.invoke('keeper:reset'),
  file: (key, task) => ipcRenderer.invoke('linear:file', String(key), Number(task)),
  settings: () => ipcRenderer.invoke('settings:get'),
  pick: (what) => ipcRenderer.invoke('settings:pick', String(what)),
  save: (patch) => ipcRenderer.invoke('settings:set', patch),
  createTree: (mission, repos) => ipcRenderer.invoke('tree:create', String(mission), repos),
  syncRepos: () => ipcRenderer.invoke('workspace:sync'),
  onWorkspace: (fn) => ipcRenderer.on('workspace:event', (_e, ev) => fn(ev)),
  onEvent: (fn) => ipcRenderer.on('keeper:event', (_e, ev) => fn(ev)),
})
