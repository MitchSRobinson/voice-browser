import { contextBridge, ipcRenderer } from "electron";
import { IPC, type PreloadApi } from "../shared/ipc";

const api: PreloadApi = {
  onSnapshot: (listener) => {
    ipcRenderer.on(IPC.snapshot, (_event, snapshot) => listener(snapshot));
  },
  onUiEvent: (listener) => {
    ipcRenderer.on(IPC.ui, (_event, uiEvent) => listener(uiEvent));
  },
  command: (command) => ipcRenderer.invoke(IPC.command, command),
  reportSlots: (slots) => ipcRenderer.send(IPC.slots, slots),
  setViewsSuspended: (isSuspended) => ipcRenderer.send(IPC.suspendViews, isSuspended),
  ready: () => ipcRenderer.send(IPC.ready),
  sendAudio: (chunk) => ipcRenderer.send(IPC.audio, chunk),
};

contextBridge.exposeInMainWorld("vb", api);
