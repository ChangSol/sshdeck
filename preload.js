'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const invoke = (channel) => (...args) => ipcRenderer.invoke(channel, ...args);
const EVENTS = ['term:data', 'term:status', 'term:closed', 'sftp:progress', 'op:log', 'ui:prompt', 'ui:error', 'menu:cmd'];

contextBridge.exposeInMainWorld('api', {
  store: {
    get: invoke('store:get'),
    saveSession: invoke('store:saveSession'),
    duplicateSession: invoke('store:duplicateSession'),
    deleteSession: invoke('store:deleteSession'),
    addFolder: invoke('store:addFolder'),
    deleteFolder: invoke('store:deleteFolder'),
    saveSnippet: invoke('store:saveSnippet'),
    deleteSnippet: invoke('store:deleteSnippet'),
    importSshConfig: invoke('store:importSshConfig'),
    pickKey: invoke('store:pickKey'),
  },
  ssh: {
    connect: invoke('ssh:connect'),
    cwd: invoke('ssh:cwd'),
    input: (paneId, data, binary) => ipcRenderer.send('ssh:input', paneId, data, !!binary),
    resize: (paneId, cols, rows) => ipcRenderer.send('ssh:resize', paneId, cols, rows),
    close: (paneId) => ipcRenderer.send('ssh:close', paneId),
  },
  sftp: {
    list: invoke('sftp:list'),
    mkdir: invoke('sftp:mkdir'),
    rename: invoke('sftp:rename'),
    remove: invoke('sftp:remove'),
    download: invoke('sftp:download'),
    upload: invoke('sftp:upload'),
    pickUpload: invoke('sftp:pickUpload'),
  },
  clip: {
    write: (text) => ipcRenderer.send('clip:write', text),
  },
  confirm: invoke('ui:confirm'),
  promptReply: (id, value) => ipcRenderer.send('ui:promptReply', id, value),
  pathForFile: (file) => webUtils.getPathForFile(file),
  on(channel, fn) {
    if (!EVENTS.includes(channel)) throw new Error(`unknown channel: ${channel}`);
    ipcRenderer.on(channel, (_e, ...args) => fn(...args));
  },
});
