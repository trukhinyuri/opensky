const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("marks", {
  on: (name, fn) => {
    if (["mark", "clear"].includes(name))
      ipcRenderer.on(name, (_, ...args) => fn(...args));
  },
  hover: (active) => ipcRenderer.send("markHover", active === true),
  dismiss: (empty) => ipcRenderer.send("markDismiss", empty === true),
});
