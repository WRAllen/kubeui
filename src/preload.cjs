'use strict';

const { contextBridge, ipcRenderer } = require('electron');

async function invoke(name, input) {
  let reply;
  try {
    reply = await ipcRenderer.invoke('kube:' + name, input);
  } catch {
    throw new Error('无法连接应用主进程，请重启应用。');
  }
  if (!reply.ok) throw new Error(reply.message);
  return reply.value;
}

contextBridge.exposeInMainWorld('kube', {
  platform: process.platform,
  demo: process.argv.includes('--kubeui-demo'),
  appVersion: process.argv.findLast(arg => arg.startsWith('--kubeui-version='))?.split('=')[1] || '',
  config: () => invoke('config'),
  kubieContexts: () => invoke('kubieContexts'),
  switchKubie: name => invoke('switchKubie', name),
  version: context => invoke('version', context),
  list: options => invoke('list', options),
  events: options => invoke('events', options),
  metrics: options => invoke('metrics', options),
  getLanguage: () => invoke('getLanguage'),
  setLanguage: language => invoke('setLanguage', language),
  getDarkLogs: () => invoke('getDarkLogs'),
  setDarkLogs: dark => invoke('setDarkLogs', dark),
  startLogs: options => invoke('startLogs', options),
  pullLogs: id => invoke('pullLogs', id),
  stopLogs: id => invoke('stopLogs', id),
  chooseConfig: () => invoke('chooseConfig'),
  resetConfig: () => invoke('resetConfig'),
  onConfigChanged(callback) {
    if (typeof callback !== 'function') throw new Error('配置监听回调无效。');
    const listener = () => callback();
    ipcRenderer.on('kube:configChanged', listener);
    return () => ipcRenderer.removeListener('kube:configChanged', listener);
  },
});
