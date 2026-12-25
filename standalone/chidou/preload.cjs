const { contextBridge, ipcRenderer } = require("electron")

contextBridge.exposeInMainWorld("chidouHost", {
  read: (source, refresh) => ipcRenderer.invoke("bean:read", source, refresh === true),
  float: on => ipcRenderer.invoke("bean:float", !!on),
  pass: on => ipcRenderer.send("bean:pass", !!on),
  minimize: () => ipcRenderer.send("bean:minimize"),
  close: () => ipcRenderer.send("bean:close"),
})
