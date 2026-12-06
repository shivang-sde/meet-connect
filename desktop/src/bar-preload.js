// The control bar's Stop button and its size (full / pill) → the app.
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('bar', {
  stop: () => ipcRenderer.send('control:stop'),
  mode: (m) => ipcRenderer.send('control:bar-mode', m === 'pill' ? 'pill' : 'full'),
});
