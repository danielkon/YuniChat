// Единственное, что страница получает от приложения: чтение и запись своих настроек.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('appSettings', {
    load: () => ipcRenderer.sendSync('settings:load'),
    save: (text) => ipcRenderer.sendSync('settings:save', text),
});
