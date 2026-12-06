// The screen picker window: list what can be shared, send back the choice.
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('picker', {
  sources: () => ipcRenderer.invoke('picker:sources'),
  done: (choice) => ipcRenderer.send('picker:done', choice),
});
