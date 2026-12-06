// The incoming call card's buttons → the app.
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('card', { choose: (id, action) => ipcRenderer.send('call:choose', { id, action }) });
