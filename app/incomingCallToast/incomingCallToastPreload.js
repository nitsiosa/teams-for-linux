const { contextBridge, ipcRenderer } = require('electron');
let toastGeneration = null;

contextBridge.exposeInMainWorld('incomingCallApi', {
    onIncomingCallToastInit: (callback) => {
        ipcRenderer.on('incoming-call-toast-init', (event, data) => {
            toastGeneration = data?.toastGeneration;
            if (typeof (callback) === 'function') {
                callback(data);
            }
            ipcRenderer.send('incoming-call-toast-ready', toastGeneration);
        });
    },
    sendIncomingCallAction: (action) => {
        ipcRenderer.send('incoming-call-action', action, toastGeneration);
    }
});