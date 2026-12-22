import { $, el, icon, toast, searchTerm } from './common.js'
import { applyLanguage, onLanguageChange, t, translateError } from './i18n.js'
import { resetTable, display, tablePosition, setMetrics } from './resources.js'
import { closeLogs } from './logs.js'

const kube = window.kube
const state = {context:'',kind:'pods',namespace:'default',node:''}
let nodeOrigin
let config, identity, spaces = [], epoch = 0, configEpoch = 0, poll, fetching = false
let manualNamespace = false
let switching = false, blocked = '', waitingFor = '', previousSource = ''
const picker = $('picker')
document.body.classList.toggle('mac',kube.platform === 'darwin')
$('appVersion').textContent = 'v' + kube.appVersion
$('language').onchange = async event => {
  const next = event.target.value
  applyLanguage(next)
  try { await kube.setLanguage(next) }
  catch { toast(t('语言已切换，未能保存偏好', 'Language changed, but the preference could not be saved.')) }
}
$('identity').onclick = () => $('identity').classList.toggle('expanded')
let serverVersion = '—'
function renderVersion() {
  $('serverVersion').textContent = serverVersion || t('不可用', 'Unavailable')
  $('serverVersion').title = serverVersion || t('无法获取服务端版本', 'Server version unavailable')
}
function sidebarText() {
  $('identity').title = t('点击展开完整信息', 'Click to expand or collapse cluster details')
  $('source').textContent = kube.demo ? t('演示','Demo') : config?.kubie ? 'Kubie' : config?.custom ? t('自选配置','Custom') : ''
  $('contextName').textContent = identity?.name || waitingFor || t('选择集群','Choose cluster')
  $('context').title = 'Context · ' + $('contextName').textContent
  $('notice').textContent = $('context').classList.contains('busy')
    ? t('正在核对目标…','Checking context…') : t('读取失败 · 已清空数据','Load failed · Data cleared')
  renderVersion()
}
function connection(mode) {
  $('context').className = 'select ' + mode
  $('notice').hidden = mode === 'connected'
  sidebarText()
  $('context').disabled = switching
  $('namespace').disabled = !identity || switching || !!blocked
  $('refresh').disabled = switching
}
function labels(current) {
  for (const key of ['cluster','user','server']) {
    const value = current?.[key] || '—'
    $(key).textContent = key === 'server' ? value.replace(/^https:\/\//, '') : value
    $(key).title = value
  }
  serverVersion = current ? '…' : '—'
}
function later() {
  clearTimeout(poll)
  const delay = Number($('interval').value)
  if (identity && delay && !blocked && !switching) poll = setTimeout(load,delay * 1000)
}
$('interval').onchange = later

async function loadMetrics(snapshot, token) {
  try {
    const metrics = await kube.metrics({
      context: snapshot.context, kind: snapshot.kind, namespace: snapshot.namespace
    })
    if (token === epoch) setMetrics(metrics)
  } catch (err) {
    if (token === epoch) setMetrics(null, err.message)
  }
}

function stopView() {
  epoch++
  fetching = false
  clearTimeout(poll)
  $('refresh').classList.remove('busy')
  closeLogs()
}
function invalidate() {
  stopView()
  identity = null
  spaces = []
  manualNamespace = false
  state.context = ''
  state.namespace = 'default'
  if (state.node) state.kind = 'nodes'
  state.node = ''
  nodeOrigin = null
  labels(null)
  connection('busy')
  resetTable(state, drill)
}
function rejectTarget(message) {
  blocked = message
  invalidate()
  connection('failed')
  display([], message)
}
function drill(namespace,node) {
  if (node) nodeOrigin = {namespace:state.namespace, table:tablePosition()}
  state.kind = 'pods'
  state.namespace = namespace
  state.node = node
  refreshView()
}
function refreshView(position) {
  stopView()
  resetTable(state,drill,position)
  if (blocked || !identity) {
    display([],blocked || (() => t('请先选择集群。','Choose a cluster first.')))
    return
  }
  load()
}

function renderIdentity(next) {
  identity = next
  state.context = next.name
  state.namespace = next.namespace || 'default'
  spaces = [state.namespace]
  labels(next)
  connection('busy')
  kube.version(next.name).then(v => {
    if (identity === next) {
      serverVersion = v
      renderVersion()
    }
  }).catch(() => {
    if (identity === next) { serverVersion = ''; renderVersion() }
  })
}

async function namespaces(token) {
  try {
    const list = await kube.list({kind:'namespaces', context:state.context})
    if (token !== epoch) return
    spaces = list.map(n => n.name)
    manualNamespace = false
  } catch {
    // A namespace-only account may still have list access to its own pods.
    if (token !== epoch) return
    spaces = [identity.namespace]
    manualNamespace = true
  }
  if (pickerKind === 'namespace' && picker.matches(':popover-open')) renderOptions()
}

async function load() {
  if (fetching || !identity || blocked || switching) return
  const token = ++epoch
  const snapshot = {...state}
  fetching = true
  clearTimeout(poll)
  $('refresh').classList.add('busy')
  if (state.kind === 'pods') namespaces(token)
  try {
    const data = await kube.list(snapshot)
    if (token !== epoch) return
    // A late response must never appear under the next selection.
    if (waitingFor) {
      const after = await kube.config()
      if (token !== epoch) return
      const target = after.contexts.find(c => c.name === waitingFor)
      if (!target || JSON.stringify(identity) !== JSON.stringify(target) ||
          (after.kubie && after.current !== waitingFor)) {
        rejectTarget(() => t('无法核对目标集群，已停止显示。请重新选择集群。', 'Could not verify the target cluster. Select the cluster again.'))
        return
      }
      if (previousSource && previousSource !== waitingFor) toast(t('已切换到 ', 'Switched to ') + waitingFor)
      waitingFor = ''
    }
    if (state.kind === 'namespaces') spaces = data.map(row => row.name)
    connection('connected')
    display(data)
    if (snapshot.kind !== 'namespaces') loadMetrics(snapshot, token)
  } catch (err) {
    if (token !== epoch) return
    closeLogs()
    $('details').close()
    connection('failed')
    const target = waitingFor
    display([], () => (target ? t('未能验证 ' + target + '。', 'Could not verify ' + target + '. ') : '') + translateError(err.message))
  } finally {
    if (token === epoch) {
      fetching = false
      $('refresh').classList.remove('busy')
      later()
    }
  }
}

// Switching has an explicit blank state. A failed Kubie selection can only be
// retried or replaced by a deliberate selection, never the previous cluster.
let retry = null
async function change({action, name = '', keep = false} = {}) {
  if (switching && action) return
  const seq = ++configEpoch
  const old = identity
  const oldSource = config?.current
  if (!keep) {
    previousSource = old?.name || ''
    waitingFor = name
    switching = true
    blocked = ''
    invalidate()
    if (picker.matches(':popover-open')) picker.hidePopover()
  }
  try {
    if (action) await action()
    if (seq !== configEpoch) return
    const result = await kube.config()
    if (seq !== configEpoch) return
    const selected = name || (keep && old && oldSource === result.current ? old.name : result.current)
    const target = result.contexts.find(c => c.name === selected)
    config = result
    switching = false
    retry = null
    if (!target || (name && result.kubie && name !== result.current)) {
      rejectTarget(() => name
        ? t('目标上下文与 Kubie 的结果不一致，已停止显示。', 'The selected context does not match the one returned by Kubie. No data is shown.')
        : t('未找到当前上下文，请点击左侧集群选择配置。', 'No current context. Choose a configuration in the cluster picker.'))
      return
    }
    if (keep && old && JSON.stringify(old) === JSON.stringify(target) && !blocked) {
      if (!fetching) load()
      return
    }
    if (keep) invalidate()
    blocked = ''
    waitingFor = target.name
    renderIdentity(target)
    refreshView()
  } catch (err) {
    if (seq !== configEpoch) return
    switching = false
    retry = action ? () => change({action,name}) : null
    rejectTarget(() => (name ? t('未能切换到 ' + name + '。', 'Could not switch to ' + name + '. ') : '') + translateError(err.message))
  }
}
$('refresh').onclick = () => {
  if (!fetching) retry ? retry() : change({keep:!!identity})
}
kube.onConfigChanged(() => {
  if (!blocked || !retry) change()
})
function navigate(kind) {
  if (switching || (state.kind === kind && !state.node)) return
  let position
  if (nodeOrigin) {
    if (kind === 'nodes') position = nodeOrigin.table
    state.namespace = nodeOrigin.namespace
    state.node = ''
    nodeOrigin = null
  }
  state.kind = kind
  refreshView(position)
}
$('backNodes').onclick = () => navigate('nodes')
document.querySelectorAll('nav button').forEach(button => {
  button.onclick = () => navigate(button.dataset.kind)
})

let pickerKind, provider, kubieNames, pickerId = 0
function choice(text,value,selected,handler,disabled=false) {
  const item = el('button','',selected?'chosen':'')
  item.append(el('span',text))
  item.title = value
  item.setAttribute('role','option')
  item.setAttribute('aria-selected',String(selected))
  if (selected) item.append(icon('check'))
  item.disabled = disabled
  item.onclick = () => { picker.hidePopover(); handler(value) }
  $('options').append(item)
}
function pickCluster(name) {
  if (provider === 'kubie') {
    const action = async () => {
      if (!await kube.switchKubie(name)) throw new Error('Kubie 未返回目标配置。')
    }
    change({name,action})
  } else change({name})
}
function pickNamespace(ns) {
  if (ns === state.namespace) return
  state.namespace = ns
  refreshView()
}
function renderOptions() {
  const keyword = searchTerm($('pickerSearch'))
  $('options').replaceChildren()
  const cluster = pickerKind === 'context'
  if (provider === 'kubie' && !kubieNames) {
    $('options').append(el('div',t('正在读取 Kubie 上下文…','Loading Kubie contexts…'),'hint'))
    return
  }
  let values = cluster ? (provider === 'kubie' ? kubieNames : config?.contexts.map(c => c.name) || [])
    : ['*',...new Set([...spaces,identity?.namespace,state.namespace].filter(n => n && n !== '*'))]
  const selected = cluster ? state.context : state.namespace
  const counts = new Map()
  for (const value of values) counts.set(value,(counts.get(value)||0)+1)
  for (const [value,count] of counts) {
    const label = value === '*' && !cluster ? t('全部命名空间','All namespaces') : value
    if (!label.toLowerCase().includes(keyword)) continue
    choice(label + (count > 1 ? t(' · 重名，已禁用',' · Duplicate, disabled') : ''), value, value === selected,
      cluster ? pickCluster : pickNamespace, count > 1)
  }
  if (!cluster && manualNamespace && !counts.has(keyword) && /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/.test(keyword)) {
    choice(t('直接查询 ', 'Query namespace ') + keyword, keyword, false, pickNamespace)
  }
  if (!$('options').children.length) $('options').append(el('div',t('没有匹配项','No matches'),'hint'))
}
async function setProvider(value) {
  const seq = ++pickerId
  provider = value
  $('local').classList.toggle('chosen',provider === 'local')
  $('kubie').classList.toggle('chosen',provider === 'kubie')
  $('files').hidden = pickerKind !== 'context' || kube.demo || provider === 'kubie'
  $('resetConfig').hidden = !config?.custom
  $('pickerSearch').value = ''
  $('pickerSearch').focus()
  if (value !== 'kubie') return renderOptions()
  kubieNames = null
  renderOptions()
  try {
    const names = await kube.kubieContexts()
    if (seq !== pickerId) return
    kubieNames = names
    renderOptions()
  } catch (err) {
    if (seq === pickerId) $('options').replaceChildren(el('div',translateError(err.message),'hint'))
  }
}
function openPicker(which) {
  pickerKind = which
  const button = $(which).getBoundingClientRect()
  $('providers').hidden = which !== 'context' || kube.demo
  pickerText()
  Object.assign(picker.style,{top:button.bottom+6+'px',left:button.left+'px',width:Math.max(315,button.width)+'px'})
  picker.showPopover()
  setProvider(which === 'context' && config?.kubie && !kube.demo ? 'kubie' : 'local')
}
function pickerText() {
  $('pickerSearch').placeholder = pickerKind === 'context'
    ? t('搜索上下文','Search contexts') : t('搜索或输入命名空间','Search or enter a namespace')
}
onLanguageChange(() => {
  sidebarText()
  if (picker.matches(':popover-open')) { pickerText(); renderOptions() }
})
$('local').onclick = () => setProvider('local')
$('kubie').onclick = () => setProvider('kubie')
$('context').onclick = () => openPicker('context')
$('namespace').onclick = () => openPicker('namespace')
$('pickerSearch').oninput = () => {
  renderOptions()
  $('options').scrollTop = 0
}
$('pickerSearch').onkeydown = e => {
  if (e.key === 'Enter' && !e.isComposing) $('options').querySelector('button:not(:disabled)')?.click()
}
$('chooseConfig').onclick = async () => {
  picker.hidePopover()
  try { if (await kube.chooseConfig()) change() } catch (err) { toast(translateError(err.message)) }
}
$('resetConfig').onclick = () => change({action:() => kube.resetConfig()})
change()
