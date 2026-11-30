// 悬浮框的 preload：只给页面两个能力——按屏幕位移拖动窗口、直接挪到某点。
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("shell", {
  dragBy: (dx, dy) => ipcRenderer.send("shell:drag", dx, dy),
  moveTo: (x, y) => ipcRenderer.send("shell:move", x, y),
  setInteractive: (v) => ipcRenderer.send("shell:interactive", !!v),
  onProbe: (cb) => ipcRenderer.on("shell:probe", (e, pt) => cb(pt)),
  reportHit: (on) => ipcRenderer.send("shell:hit", !!on),
});
