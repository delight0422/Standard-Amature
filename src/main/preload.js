'use strict';
// 렌더러(화면)에 꼭 필요한 기능만 window.api 로 내보낸다.
const { contextBridge, ipcRenderer, webUtils } = require('electron');

async function call(channel, ...args) {
  const res = await ipcRenderer.invoke(channel, ...args);
  if (res && res.ok) return res.value;
  const err = new Error((res && res.error) || '알 수 없는 오류');
  if (res) {
    err.detail = res.detail;
    err.log = res.log;
    err.cancelled = !!res.cancelled;
  }
  throw err;
}

function on(channel) {
  return (fn) => {
    const listener = (_e, payload) => fn(payload);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  };
}

contextBridge.exposeInMainWorld('api', {
  openMediaDialog: () => call('dialog:open-media'),
  probeMedia: (path) => call('media:probe', path),
  mediaExists: (path) => call('media:exists', path),
  thumbnail: (path, timeSec, height) => call('media:thumb', path, timeSec, height),
  waveform: (path) => call('media:wave', path),
  existingProxy: (path, audioOnly) => call('media:proxy-existing', path, audioOnly),
  makeProxy: (path, opts) => call('media:proxy', path, opts),
  cancelProxy: (path) => call('media:proxy-cancel', path),
  deleteProxy: (path) => call('media:proxy-delete', path),
  locateMedia: (oldPath) => call('media:locate', oldPath),
  pathForFile: (file) => webUtils.getPathForFile(file),

  saveProject: (filePath, json, saveAs) => call('project:save', filePath, json, saveAs),
  openProject: (filePath) => call('project:open', filePath),
  startupFile: () => call('project:startup-file'),

  chooseExportPath: (defaultPath) => call('export:choose', defaultPath),
  exportDefaultDir: () => call('export:default-dir'),
  encoders: () => call('export:encoders'),
  startExport: (project, options) => call('export:start', project, options),
  cancelExport: () => call('export:cancel'),

  showInFolder: (path) => call('shell:show', path),
  openPath: (path) => call('shell:open', path),
  setAppState: (state) => call('app:state', state),
  closeNow: () => call('app:close-now'),
  confirm: (opts) => call('app:confirm', opts),

  checkForUpdate: () => call('update:check'),
  restartToUpdate: () => call('update:restart'),
  cancelUpdateRestart: () => call('update:cancel-restart'),
  onUpdateReady: on('update:ready'),
  onUpdateError: on('update:error'),

  onMenu: on('menu'),
  onProxyProgress: on('media:proxy-progress'),
  onExportProgress: on('export:progress'),
  onOpenProjectFile: on('open-project-file'),
});
