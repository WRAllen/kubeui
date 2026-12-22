'use strict';

const { app, BrowserWindow, dialog, ipcMain, Menu } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createLogStream } = require('./log-stream.cjs');
const { productName, version: appVersion } = require('../package.json');

const demo = process.argv.includes('--demo');
const smoke = demo && process.argv.includes('--smoke');
const mac = process.platform === 'darwin';
const page = path.resolve(__dirname, '../ui/index.html');
const pageURL = pathToFileURL(page).href;
const uiRoot = new URL('.', pageURL).href;
const inherited = process.env.KUBECONFIG;
const kubieClient = demo ? null : require('./kubie.cjs').createKubie();
const requests = new Map();
const watched = new Set();
let win, kube, customPath, changeTimer, active, kubieSession, themeFile, languageFile;
let nextLogId = 0;
let uiLanguage = 'zh-CN';
let contexts = new Set();
let configSignature = '';

function stopLog() {
  active?.stream.stop();
  active = undefined;
}

function invalidate() {
  stopLog();
  for (const controller of requests.values()) controller.abort();
  requests.clear();
  contexts.clear();
  configSignature = '';
}

function changed(current, previous) {
  // watchFile also notifies once when an initially absent file is registered.
  if (!current.nlink && !previous.nlink) return;
  // A late change to the old file must not override an explicit GUI switch.
  if (requests.has('switchKubie')) return;
  invalidate();
  clearTimeout(changeTimer);
  changeTimer = setTimeout(() => {
    if (!win.isDestroyed() && !win.webContents.isCrashed()) {
      win.webContents.send('kube:configChanged');
    }
  }, 150);
}

function releaseConfig() {
  invalidate();
  clearTimeout(changeTimer);
  for (const file of watched) fs.unwatchFile(file, changed);
  watched.clear();
  kubieSession?.dispose();
  kubieSession = undefined;
}

function dispose() {
  releaseConfig();
  kubieClient?.dispose();
}

function useConfig(file, session) {
  releaseConfig();
  if (demo) {
    kube = require('./demo.cjs').createDemo();
    return;
  }
  customPath = file;
  kubieSession = session;
  // Never change global process.env or write to the inherited kubeconfig.
  const env = session?.env ?? (file ? { ...process.env, KUBECONFIG: file } : process.env);
  kube = require('./kube.cjs').createKube({ env });
  const source = file || inherited || path.join(os.homedir(), '.kube', 'config');
  for (const name of source.split(path.delimiter).filter(Boolean)) watched.add(path.resolve(name));
  for (const name of watched) fs.watchFile(name, { interval: 1500, persistent: false }, changed);
}

async function request(kind, run) {
  requests.get(kind)?.abort();
  const controller = new AbortController();
  requests.set(kind, controller);
  try {
    const result = await run(controller.signal);
    controller.signal.throwIfAborted();
    return result;
  } finally {
    if (requests.get(kind) === controller) requests.delete(kind);
  }
}

function verifyContext(context) {
  if (!contexts.has(context)) throw new Error('集群上下文已失效，请刷新配置。');
}

function verifyId(id) {
  if (!Number.isSafeInteger(id) || id < 1) throw new Error('日志会话无效。');
}

// Keep the browser session in memory. Store only the two display preferences.
function savePreference(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, value, { mode: 0o600 });
}

const handlers = {
  getLanguage() {
    try { uiLanguage = fs.readFileSync(languageFile, 'utf8') === 'en' ? 'en' : 'zh-CN'; }
    catch { /* First launch or no access to the preferences directory. */ }
    return uiLanguage;
  },

  setLanguage(language) {
    if (language !== 'zh-CN' && language !== 'en') throw new Error('界面语言无效。');
    uiLanguage = language;
    savePreference(languageFile, language);
  },

  getDarkLogs() {
    try { return fs.readFileSync(themeFile, 'utf8') === 'dark'; }
    catch { return false; }
  },

  setDarkLogs(dark) {
    if (typeof dark !== 'boolean') throw new Error('日志配色无效。');
    savePreference(themeFile, dark ? 'dark' : 'light');
  },

  async config() {
    if (requests.has('switchKubie')) throw new Error('正在切换 Kubie 上下文，请稍后刷新。');
    const result = await request('config', signal => kube.config({ signal }));
    const signature = JSON.stringify(result);
    if (configSignature && configSignature !== signature) invalidate();
    configSignature = signature;
    contexts = new Set(result.contexts.map(c => c.name));
    const kubie = !!kubieSession || (!demo && !customPath && !!inherited && inherited === process.env.KUBIE_KUBECONFIG);
    return { ...result, custom: !!customPath, kubie };
  },

  kubieContexts() {
    if (demo) return [];
    return request('kubieContexts', signal => kubieClient.contexts({ signal }));
  },

  async switchKubie(name) {
    if (demo) return false;
    clearTimeout(changeTimer);
    invalidate();
    let next;
    try {
      await request('switchKubie', async signal => {
        next = await kubieClient.select(name, { signal });
      });
      useConfig(next.file, next);
      return true;
    } finally {
      if (next !== kubieSession) next?.dispose();
    }
  },

  version(context) {
    verifyContext(context);
    return request('version', signal => kube.version({ context, signal }));
  },

  list({ context, kind, namespace, node = '' }) {
    verifyContext(context);
    if (!['pods', 'nodes', 'namespaces'].includes(kind)) throw new Error('不支持此资源类型。');
    return request(kind, signal => kube.list({ context, kind, namespace, node, signal }));
  },

  events({ context, namespace, uid }) {
    verifyContext(context);
    return request('events', signal => kube.events({ context, namespace, uid, signal }));
  },

  metrics({ context, kind, namespace }) {
    verifyContext(context);
    if (!['pods', 'nodes'].includes(kind)) throw new Error('不支持此资源类型。');
    return request('metrics', signal => kube.metrics({ context, kind, namespace, signal }));
  },

  startLogs({ context, namespace, pod, container, previous = false, tail = 500 }) {
    verifyContext(context);
    if (typeof previous !== 'boolean' || ![100, 500, 1000, 2000].includes(tail) ||
        ![namespace, pod, container].every(v => typeof v === 'string' && v.length && v.length <= 253)) {
      throw new Error('日志参数无效。');
    }
    stopLog();
    const child = kube.logs({ context, namespace, pod, container, previous, tail });
    active = { id: ++nextLogId, stream: createLogStream(child, previous) };
    return active.id;
  },

  pullLogs(id) {
    verifyId(id);
    if (active?.id !== id) return { lines: [], done: true, dropped: false, error: '' };
    const result = active.stream.pull(uiLanguage);
    if (result.done) active = undefined;
    return result;
  },

  stopLogs(id) {
    verifyId(id);
    if (active?.id === id) stopLog();
  },

  async chooseConfig() {
    if (demo) return false;
    const english = uiLanguage === 'en';
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      title: english ? 'Choose a trusted kubeconfig file' : '选择可信的 kubeconfig 文件',
      message: english ? 'Only open files you trust. A kubeconfig can run local authentication programs.'
        : '配置可能运行本地认证程序，请仅使用来源可信的文件。',
      properties: ['openFile'], buttonLabel: english ? 'Use this configuration' : '使用此配置',
    });
    if (canceled || !filePaths.length || win.isDestroyed()) return false;
    if (filePaths[0].includes(path.delimiter)) throw new Error('文件路径包含配置列表分隔符，请更换路径。');
    useConfig(filePaths[0]);
    return true;
  },

  resetConfig() {
    if (demo) return false;
    useConfig();
    return true;
  },
};

function installIPC() {
  for (const [name, handle] of Object.entries(handlers)) {
    ipcMain.handle('kube:' + name, async (event, input) => {
      try {
        if (win.isDestroyed() || event.sender !== win.webContents ||
            event.senderFrame !== win.webContents.mainFrame || event.senderFrame.url !== pageURL) {
          throw new Error('仅允许主窗口访问集群。');
        }
        return { ok: true, value: await handle(input) };
      } catch (error) {
        // Return only our short, localized messages, never native paths or a stack.
        let message = '操作失败，请刷新后重试。';
        if (error.name === 'AbortError') message = '请求已取消。';
        else if (/^[\p{Script=Han}A-Za-z0-9 ，、]{1,120}。$/u.test(error.message)) message = error.message;
        return { ok: false, message };
      }
    });
  }
}

async function start() {
  if (!mac) Menu.setApplicationMenu(null);
  const preferences = smoke ? fs.mkdtempSync(path.join(os.tmpdir(), 'kubeui-smoke-')) : app.getPath('userData');
  themeFile = path.join(preferences, 'log-theme');
  languageFile = path.join(preferences, 'language');
  const icon = path.resolve(__dirname, '../ui/app-icon.png');
  if (mac && fs.existsSync(icon)) app.dock?.setIcon(icon);
  win = new BrowserWindow({
    title: productName, width: 1320, height: 850, minWidth: 940, minHeight: 620,
    ...(mac && { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 16, y: 14 } }),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false,
      additionalArguments: [`--kubeui-version=${appVersion}`, ...(demo ? ['--kubeui-demo'] : [])],
      partition: 'kubeui',
    },
  });
  const contents = win.webContents;
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-frame-navigate', event => event.preventDefault());
  contents.on('will-attach-webview', event => event.preventDefault());
  contents.session.webRequest.onBeforeRequest(({ url }, respond) => {
    respond({ cancel: !url.startsWith(uiRoot) && !url.startsWith('data:') });
  });
  const allowCopy = (sender, permission) => sender === contents && permission === 'clipboard-sanitized-write';
  contents.session.setPermissionCheckHandler(allowCopy);
  contents.session.setPermissionRequestHandler((sender, permission, respond) => respond(allowCopy(sender, permission)));
  contents.on('did-start-navigation', event => {
    if (event.isMainFrame && !event.isSameDocument) invalidate();
  });
  contents.on('render-process-gone', invalidate);
  win.on('closed', dispose);
  useConfig();
  installIPC();
  await win.loadFile(page);
  if (smoke) {
    try { await require('../test/smoke.cjs')(win); }
    finally {
      fs.rmSync(languageFile, { force: true });
      fs.rmSync(themeFile, { force: true });
      fs.rmdirSync(preferences);
    }
    console.log('KubeUI smoke passed');
    dispose();
    app.exit(0);
  }
}

app.setName(productName);
if (mac) {
  app.setAboutPanelOptions({ applicationName: productName, applicationVersion: appVersion, version: '' });
}
app.on('before-quit', dispose);
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, () => app.quit());
app.on('window-all-closed', () => app.quit());
app.whenReady().then(start).catch(error => {
  dispose();
  if (smoke) console.error('KubeUI smoke failed', error);
  else console.error('KubeUI 启动失败，请检查应用文件。');
  app.exit(1);
});
