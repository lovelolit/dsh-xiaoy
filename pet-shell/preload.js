// 小Y 桌宠窗口的预加载脚本：只暴露必要的三件事
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('pet', {
  drag: (dx, dy) => ipcRenderer.send('pet:drag', { dx, dy }),
  dragstart: () => ipcRenderer.send('pet:dragstart'),
  dragend: () => ipcRenderer.send('pet:dragend'),
  click: () => ipcRenderer.send('pet:click'),
  menu: () => ipcRenderer.send('pet:menu'),
  ready: () => ipcRenderer.send('pet:ready'),
  onAnims: (fn) => ipcRenderer.on('host:anims', (_e, d) => fn(d)),
  onMsg: (fn) => ipcRenderer.on('host:msg', (_e, m) => fn(m)),
});
