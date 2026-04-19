import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('electronAPI', {
    objects: {
        getAll: () => ipcRenderer.invoke('objects:getAll'),
        getById: (id: number) => ipcRenderer.invoke('objects:getById', id),
    },
});
