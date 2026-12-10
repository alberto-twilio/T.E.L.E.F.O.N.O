const { contextBridge, ipcRenderer } = require('electron');

const invoke = (channel) => (...args) => ipcRenderer.invoke(channel, ...args);
const subscribe = (channel) => (cb) => {
  const listener = (_e, payload) => cb(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
};

contextBridge.exposeInMainWorld('api', {
  info: invoke('app:info'),
  listProfiles: invoke('profiles:list'),
  saveProfile: invoke('profiles:save'),
  getProfileSid: invoke('profiles:sid'),
  openConsole: invoke('profiles:console'),
  describeProfile: invoke('profiles:describe'),
  deleteProfile: invoke('profiles:delete'),
  duplicateProfile: invoke('profiles:duplicate'),
  exportProfiles: invoke('transfer:export'),
  inspectImport: invoke('transfer:inspect'),
  importProfiles: invoke('transfer:import'),
  cancelImport: invoke('transfer:cancel'),
  listRuns: invoke('runs:list'),
  getRun: invoke('runs:get'),
  deleteRuns: invoke('runs:delete'),
  clearRuns: invoke('runs:clear'),
  startRun: invoke('run:start'),
  stopRun: invoke('run:stop'),
  onRunLog: subscribe('run:log'),
  onRunUpdate: subscribe('run:update'),
  onRunProgress: subscribe('run:progress'),
});
