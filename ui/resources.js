import { $, el, icon, copy, searchTerm } from './common.js'
import { active, openLogs } from './logs.js'
import { t, language, onLanguageChange, translateError } from './i18n.js'

const grid = $('grid'), table = grid.querySelector('table'), body = table.tBodies[0]
const overscan = 12
let rows = [], filtered = [], order = '', ascending = true
let cols = [], first = 0, last = 0, rowHeight = 0
let scrollTop = 0, scrollLeft = 0
let searchFields = []
let kind, context, namespace, node, browse, error, busy, restore, detailRow
let metrics = null, metricsError = ''
let detailContainer = '', detailView = 'overview', detailEvents = null, detailEventsToken = 0, overviewScroll = 0
let contentWidths = {}
let layoutWidth = 0
const columnOverrides = {}
let columnLayout
const compare = new Intl.Collator(undefined, { numeric:true })

function title() {
  if (kind === 'nodes') return t('节点', 'Nodes')
  if (kind === 'namespaces') return t('命名空间', 'Namespaces')
  return 'Pods'
}

function age(timestamp) {
  let s = Math.floor((Date.now() - new Date(timestamp).getTime()) / 1000)
  if (!Number.isFinite(s)) return '—'
  if (s < 60) return Math.max(0,s) + 's'
  if (s < 3600) return Math.floor(s/60) + 'm'
  if (s < 86400) return Math.floor(s/3600) + 'h ' + Math.floor(s%3600/60) + 'm'
  return Math.floor(s/86400) + 'd ' + Math.floor(s%86400/3600) + 'h'
}
function tone(status) {
  if (['Ready','Running','Active'].includes(status)) return 'good'
  if (['Succeeded','Completed'].includes(status)) return 'neutral'
  if (/Pending|Creating|Initializing|Terminating|^Init:\d/.test(status)) return 'wait'
  return 'bad'
}
function state(row) {
  const text = row.status + (row.unschedulable ? t(' · 禁调度', ' · Cordoned') : '')
  const node = el('span','','status ' + tone(row.status))
  node.title = text
  node.append(el('span', text))
  return node
}
function notReady(row) {
  return row.ready !== row.total && tone(row.status) !== 'neutral'
}
function action(label,handler,cls='',symbol='') {
  const button = el('button','',cls)
  if (symbol) button.append(icon(symbol))
  if (label) button.append(el('span',label))
  button.onclick = event => { event.stopPropagation(); handler() }
  return button
}

function showLogs(row,container) {
  $('details').close()
  openLogs(context, row, container)
  // Opening the log panel can shrink the table below the clicked row.
  body.querySelector('.selected')?.classList.remove('selected')
  const index = filtered.findIndex(active)
  if (index < 0) return
  body.rows[index - first]?.classList.add('selected')
  grid.scrollTop = Math.min(index * rowHeight,
    Math.max(grid.scrollTop, (index + 2) * rowHeight - grid.clientHeight))
}

function showPods(row) {
  $('details').close()
  if (kind === 'namespaces') browse(row.name, '')
  else browse('*',row.name)
}

function openRow(row) {
  if (kind === 'nodes') showPods(row)
  else details(row)
}

function formatTime(value) {
  if (!value) return ''
  const date = new Date(value)
  return Number.isFinite(+date) ? date.toLocaleString(language()) : ''
}

function fieldList(fields) {
  const list = el('dl')
  for (const [label, value, copyable] of fields) {
    if (value == null || value === '') continue
    const dd = el('dd', String(value))
    if (copyable) {
      const btn = action('', () => copy(value), 'plain', 'copy')
      btn.title = t('复制' + label, 'Copy ' + (label === 'IP' ? label : label.toLowerCase()))
      btn.setAttribute('aria-label', btn.title)
      dd.append(btn)
    }
    list.append(el('dt', label), dd)
  }
  return list
}

function containerTypeLabel(type) {
  if (type === 'init') return t('初始化容器', 'Init container')
  if (type === 'ephemeral') return t('临时容器', 'Ephemeral container')
  if (type === 'app') return t('应用容器', 'App container')
  return type || t('容器', 'Container')
}

function restartText(count) {
  return t(`重启 ${count} 次`, count === 1 ? '1 restart' : `${count} restarts`)
}

function usageWithPercent(value, percent) {
  if (!value) return ''
  return percent == null ? value : `${value} (${percent}%)`
}

function exactMemory(row) {
  if (row.memUsageRaw) return row.memUsageRaw
  // Pod totals are computed from individual containers, before rounding.
  const bytes = row.memUsageBytes
  if (!Number.isFinite(bytes) || bytes === 0) return row.memUsage
  return bytes % (1024 ** 2) === 0 ? bytes / (1024 ** 2) + 'Mi' : bytes + 'B'
}

function memoryDetail(row) {
  const value = row.memUsage
  if (!value) return ''
  const raw = exactMemory(row)
  const extra = []
  if (raw && raw !== value) extra.push(raw)
  if (row.memoryPercent != null) extra.push(row.memoryPercent + '%')
  return extra.length ? `${value} (${extra.join(', ')})` : value
}

function baseFields(row) {
  const fields = [
    [t('名称','Name'), row.name, true],
    [t('上下文','Context'), context],
    [t('命名空间','Namespace'), row.namespace],
    [t('状态','Status'), row.status],
    [t('节点','Node'), row.node, true],
    ['IP', row.ip, true],
    [t('所有者','Owner'), row.owner],
    [t('重启次数','Restarts'), row.restarts],
    [t('角色','Roles'), row.roles],
    [t('可调度','Schedulable'), row.unschedulable == null ? null : row.unschedulable ? t('否','No') : t('是','Yes')],
    [t('系统','OS'), row.os],
    [t('架构','Architecture'), row.arch],
    ['Kubelet', row.version],
    [t('内核','Kernel'), row.kernel],
    [t('容器运行时','Container runtime'), row.runtime],
    [t('CPU 容量','CPU capacity'), row.cpu],
    [t('内存容量','Memory capacity'), row.memory],
    [t('可分配 CPU','Allocatable CPU'), row.allocatableCpu],
    [t('可分配内存','Allocatable memory'), row.allocatableMemory],
    [t('可分配 Pods','Allocatable Pods'), row.allocatablePods],
    [t('Pod 容量','Pod capacity'), row.capacityPods],
  ]
  if (kind === 'pods' || kind === 'nodes') {
    fields.push(
      [t('CPU 用量','CPU usage'), usageWithPercent(row.cpuUsage, row.cpuPercent)],
      [t('内存用量','Memory usage'), memoryDetail(row)],
    )
  }
  fields.push([t('创建于','Created'), row.created && new Date(row.created).toLocaleString(language())])
  return fields
}

function labelsSection(row) {
  const entries = Object.entries(row.labels || {})
  if (!entries.length) return null
  const section = el('div', '', 'details-section')
  section.append(el('h3', t('标签','Labels')))
  const items = el('div', '', 'label-list')
  items.setAttribute('role', 'region')
  items.setAttribute('aria-label', t('标签','Labels'))
  for (const [key, value] of entries) items.append(el('div', key + (value ? '=' + value : ''), 'fact'))
  section.append(items)
  return section
}

function conditionsSection(conditions) {
  const section = el('div', '', 'details-section')
  section.append(el('h3', t('条件','Conditions')))
  const list = el('div', '', 'condition-list')
  for (const condition of conditions) {
    const card = el('div', '', 'condition')
    const head = el('div', '', 'condition-head')
    head.append(el('b', condition.type || '—'))
    const status = String(condition.status || 'Unknown')
    head.append(el('span', status, 'condition-status ' +
      (status === 'True' ? 'good' : status === 'False' ? 'bad' : 'wait')))
    const time = formatTime(condition.lastTransitionTime)
    if (time) head.append(el('time', time, 'condition-time'))
    card.append(head)
    const detail = [condition.reason, condition.message].filter(Boolean).join(' · ')
    if (detail) card.append(el('div', detail, 'condition-detail'))
    list.append(card)
  }
  section.append(list)
  return section
}

function taintsSection(taints) {
  const section = el('div', '', 'details-section')
  section.append(el('h3', t('污点','Taints')))
  const list = el('div', '', 'taint-list')
  for (const taint of taints) {
    list.append(el('div', taint.key + (taint.value ? '=' + taint.value : '') + ':' + taint.effect, 'taint'))
  }
  section.append(list)
  return section
}

function stateFieldList(status) {
  const fields = []
  if (!status) return fields
  if (status.waiting) {
    fields.push([t('等待原因','Waiting reason'), status.waiting])
    if (status.waitingMessage) fields.push([t('等待消息','Waiting message'), status.waitingMessage])
  }
  if (status.terminated) {
    fields.push([t('终止原因','Termination reason'), status.reason || t('已终止','Terminated')])
    if (status.message) fields.push([t('消息','Message'), status.message])
    fields.push([t('退出码','Exit code'), status.exit])
    if (status.signal > 0) fields.push([t('信号','Signal'), status.signal])
    const finished = formatTime(status.finishedAt)
    if (finished) fields.push([t('结束时间','Finished'), finished])
  }
  if (status.running) {
    const started = formatTime(status.startedAt)
    if (started) fields.push([t('开始时间','Started'), started])
  }
  return fields
}

function containerFields(container) {
  const fields = [
    [t('名称','Name'), container.name, true],
    [t('镜像','Image'), container.image, true],
    [t('类型','Type'), containerTypeLabel(container.type)],
    [t('状态','Status'), container.state],
    [t('就绪','Ready'), container.ready ? t('是','Yes') : t('否','No')],
    [t('重启次数','Restarts'), container.restarts],
    [t('重启策略','Restart policy'), container.restartPolicy],
    [t('CPU 用量','CPU usage'), container.cpuUsage],
    [t('内存用量','Memory usage'), memoryDetail(container)],
    [t('CPU 请求','CPU request'), container.requests?.cpu],
    [t('CPU 限制','CPU limit'), container.limits?.cpu],
    [t('内存请求','Memory request'), container.requests?.memory],
    [t('内存限制','Memory limit'), container.limits?.memory],
  ]
  return fields
}

function containerStateSection(container) {
  const section = el('div', '', 'details-section')
  const status = container.status || null
  let current = stateFieldList(status)
  if (!current.length) current = [[t('状态','Status'), container.state || t('未知','Unknown')]]
  section.append(el('h3', t('当前状态','Current state')), fieldList(current))
  const last = stateFieldList(status?.lastState)
  if (last.length) section.append(el('h3', t('上次运行','Previous run')), fieldList(last))
  return section
}

function containersSection(row) {
  const containers = row.containers || []
  const section = el('div', '', 'details-section')
  section.append(el('h3', t('容器','Containers') + ' · ' + containers.length))
  if (!containers.length) {
    section.append(el('div', t('没有容器信息。','No container information.'), 'hint'))
    return section
  }
  const list = el('div', '', 'container-list')
  for (const container of containers) {
    const item = el('div', '', 'container-item')
    item.dataset.container = container.name
    const open = el('button', '', 'container-open')
    open.type = 'button'
    open.title = t('查看容器详情', 'View container details')
    open.onclick = () => openContainer(container.name)
    const text = el('span', '', 'container-text')
    const heading = el('span', '', 'container-title')
    heading.append(el('b', container.name), el('span', containerTypeLabel(container.type), 'container-type'))
    const meta = el('span', '', 'container-meta')
    meta.append(el('span', container.state || 'Unknown', 'container-state ' + tone(container.state)))
    meta.append(el('span', ' · ' + restartText(container.restarts) + ' · ' +
      (container.ready ? t('已就绪','Ready') : t('未就绪','Not ready')), 'container-meta-rest'))
    text.append(heading, meta, el('span', container.image || '', 'container-image'))
    open.append(text, icon('right'))
    const logs = action(t('日志','Logs'), () => showLogs(row, container.name), 'container-logs', 'logs')
    item.append(open, logs)
    list.append(item)
  }
  section.append(list)
  return section
}

function readinessTable(row) {
  const summary = el('div', '', 'ready-summary')
  const count = el('span', t('就绪','Ready'), 'ready-count')
  count.append(el('b', row.ready + '/' + row.total, notReady(row) ? 'bad' : ''))
  summary.append(el('span', row.namespace), el('span', '/', 'slash'), el('strong', row.name), count)

  const list = el('table', '', 'ready-table')
  list.setAttribute('aria-labelledby', 'detailTitle')
  const header = list.createTHead().insertRow()
  for (const label of [t('容器名称','Container'), t('状态','Status'), t('就绪','Ready'),
    t('重启','Restarts'), 'CPU', t('内存','Memory'), t('操作','Actions')]) {
    header.append(el('th', label))
  }
  const items = list.createTBody()
  for (const container of row.containers) {
    if (!container.countsForReady) continue
    const tr = items.insertRow()
    const open = () => openContainer(container.name)
    tr.onclick = open
    const name = action(container.name, open, 'ready-name')
    name.title = container.name
    tr.insertCell().append(name)
    tr.insertCell().append(state({ status: container.state }))
    tr.insertCell().append(container.ready
      ? el('span', t('已就绪','Ready'), 'ready-label good')
      : el('span', t('未就绪','Not ready'), 'ready-label bad'))
    tr.append(cell(container, 'restarts'), cell(container, 'cpuUsage'), cell(container, 'memUsage'))
    tr.insertCell().append(action(t('日志','Logs'), () => showLogs(row, container.name), 'logs', 'logs'))
  }
  return [summary, list]
}

function eventDate(event) {
  const times = [event.seriesLast, event.last, event.eventTime, event.first]
    .map(value => Date.parse(value)).filter(Number.isFinite)
  return times.length ? new Date(Math.max(...times)) : null
}

function eventContent() {
  if (!detailEvents || detailEvents.state === 'loading') {
    return el('div', t('正在读取事件…','Loading events…'), 'hint')
  }
  if (detailEvents.state === 'error') {
    return el('div', (t('无法读取事件。','Could not load events.') + ' ' +
      translateError(detailEvents.message || '')).trim(), 'hint')
  }
  if (!detailEvents.items.length) return el('div', t('没有最近的事件。','No recent events.'), 'hint')
  const list = el('div', '', 'event-list')
  for (const item of detailEvents.items) {
    const card = el('div', '', 'event')
    const top = el('div', '', 'event-top')
    const type = String(item.type || 'Normal')
    top.append(el('span', type, 'event-type ' + (type.toLowerCase() === 'warning' ? 'warning' : 'normal')))
    top.append(el('b', item.reason || type))
    if (Number(item.count) > 1) top.append(el('span', '×' + item.count, 'event-count'))
    const time = eventDate(item)
    if (time) top.append(el('time', time.toLocaleString(language()), 'event-time'))
    card.append(top)
    if (item.message) card.append(el('div', item.message, 'event-message'))
    list.append(card)
  }
  return list
}

function paintEvents() {
  const target = document.getElementById('detail-events')
  if (target) target.replaceChildren(eventContent())
}

function eventsSection() {
  const section = el('div', '', 'details-section event-section')
  section.append(el('h3', t('事件','Events')))
  const body = el('div', '', 'event-body')
  body.id = 'detail-events'
  body.append(eventContent())
  section.append(body)
  return section
}

async function loadEvents(row) {
  const token = ++detailEventsToken
  detailEvents = { state: 'loading', items: [], message: '' }
  paintEvents()
  try {
    const items = await window.kube.events({ context, namespace: row.namespace, uid: row.uid })
    if (token !== detailEventsToken || detailRow !== row) return
    detailEvents = { state: 'ready', items, message: '' }
    paintEvents()
  } catch (err) {
    if (token !== detailEventsToken || detailRow !== row) return
    detailEvents = { state: 'error', items: [], message: err.message || '' }
    paintEvents()
  }
}

function openContainer(name) {
  if (!detailRow) return
  overviewScroll = $('facts').scrollTop
  detailContainer = name
  renderDetails()
  $('facts').scrollTop = 0
}

function backToOverview() {
  detailContainer = ''
  renderDetails()
  $('facts').scrollTop = overviewScroll
}

function backToPodDetails() {
  detailContainer = ''
  detailView = 'overview'
  renderDetails()
  $('facts').scrollTop = 0
}

function containerDetail(row, container) {
  const root = el('div', '', 'container-detail')
  const back = el('button', detailView === 'containers'
    ? t('‹ 返回容器列表','‹ Back to containers') : t('‹ 返回 Pod','‹ Back to Pod'), 'detail-back')
  back.type = 'button'
  back.onclick = backToOverview
  root.append(back)
  if (!container) {
    root.append(el('div', t('没有找到该容器。','That container was not found.'), 'hint'))
    return root
  }
  const head = el('div', '', 'container-head')
  head.append(el('h3', container.name))
  head.append(action(t('日志','Logs'), () => showLogs(row, container.name), 'container-logs', 'logs'))
  root.append(head)
  root.append(fieldList(containerFields(container)))
  root.append(containerStateSection(container))
  return root
}

function renderDetails() {
  const root = el('div', '', 'detail-content')
  const row = detailRow
  if (!row) return $('facts').replaceChildren()
  const heading = $('detailTitle')
  const showReadiness = detailView === 'containers' && !detailContainer
  $('details').classList.toggle('readiness', showReadiness)
  heading.textContent = t('资源详情','Resource details')
  if (showReadiness) {
    heading.replaceChildren(icon('cube'), t('容器列表','Containers'))
    root.append(...readinessTable(row))
  } else if (detailView === 'events') {
    heading.textContent = t('Pod 事件','Pod events')
    const back = el('button', t('‹ 查看 Pod 详情','‹ View pod details'), 'detail-back')
    back.type = 'button'
    back.onclick = backToPodDetails
    root.append(back)
    root.append(fieldList([
      [t('Pod','Pod'), row.name, true],
      [t('命名空间','Namespace'), row.namespace],
      [t('状态','Status'), row.status],
    ]))
    root.append(eventsSection())
  } else if (kind === 'pods' && detailContainer) {
    heading.textContent = t('容器详情','Container details')
    const container = (row.containers || []).find(item => item.name === detailContainer)
    root.append(containerDetail(row, container))
  } else {
    root.append(fieldList(baseFields(row)))
    if (kind === 'pods') {
      root.append(containersSection(row))
      if (row.conditions?.length) root.append(conditionsSection(row.conditions))
    } else if (kind === 'nodes') {
      if (row.conditions?.length) root.append(conditionsSection(row.conditions))
      if (row.taints?.length) root.append(taintsSection(row.taints))
    } else if (kind === 'namespaces') {
      root.append(action(t('查看 Pods','View Pods'), () => showPods(row), 'detail-action'))
    }
    const labels = labelsSection(row)
    if (labels) root.append(labels)
  }
  $('facts').replaceChildren(root)
}

function details(row, view = 'overview') {
  const dialog = $('details')
  const same = dialog.open && detailRow === row
  const previousScroll = same ? $('facts').scrollTop : 0
  if (!same) {
    detailRow = row
    detailContainer = ''
    detailView = view
    overviewScroll = 0
    detailEventsToken++
    detailEvents = kind === 'pods' && !row.uid
      ? { state: 'error', items: [], message: 'Pod 标识无效。' } : null
  }
  renderDetails()
  if (!dialog.open) dialog.showModal()
  $('facts').scrollTop = previousScroll
  if (!same && detailView === 'events' && row.uid) loadEvents(row)
}

$('dismiss').onclick = () => $('details').close()
$('details').addEventListener('close', () => {
  if (!$('details').open) {
    detailRow = null
    detailContainer = ''
    detailView = 'overview'
    $('facts').replaceChildren()
    detailEvents = null
    detailEventsToken++
    overviewScroll = 0
  }
})

function columns() {
  const english = language() === 'en'
  const name = ['name',t('名称','Name'),0], status = ['status',t('状态','Status'),175]
  const age = t('存活时间','Age'), actions = t('操作','Actions')
  const created = ['created',age,93]
  if (kind === 'nodes') return [name,status,['roles',t('角色','Roles'),112],['ip','IP',130],
    ['version','Kubelet',109],created,['',actions,english ? 166 : 142]]
  if (kind === 'namespaces') return [name,status,created,['',actions,110]]
  // Reserve room for names in compact windows, and use spare width for node addresses.
  return [name,...(namespace === '*' ? [['namespace',t('命名空间','Namespace'),english ? 118 : 105,9.5,180]] : []),
    ['status',t('状态','Status'),140,10.5,168],
    ['ready',t('就绪','Ready'),english ? 56 : 44,4,english ? 72 : 58],
    ['restarts',t('重启','Restarts'),english ? 62 : 44,4.5,english ? 84 : 58],
    ['cpuUsage','CPU',48,3.5,60],
    ['memUsage',t('内存','Memory'),english ? 60 : 48,4.5,english ? 78 : 60],
    node ? ['ip','Pod IP',110,10,150] : ['node',t('节点','Node'),90,7,140],
    ['created',age,80,5.5,92],
    ['',actions,english ? 144 : 122,english ? 9.5 : 9,english ? 168 : 134]]
}

let measureHost
function measureTextLines(lines, size = 13, weight = 400) {
  if (!lines.length) return 0
  if (!measureHost) {
    measureHost = document.createElement('span')
    measureHost.style.cssText = 'position:absolute;left:-99999px;top:0;visibility:hidden;pointer-events:none;white-space:pre;font-variant-numeric:tabular-nums'
    document.body.append(measureHost)
  }
  const style = getComputedStyle(table)
  measureHost.style.fontFamily = style.fontFamily
  measureHost.style.fontSize = size + 'px'
  measureHost.style.fontWeight = weight
  measureHost.textContent = lines.map(text => String(text).replace(/\n/g, ' ')).join('\n')
  const width = measureHost.getBoundingClientRect().width
  measureHost.textContent = ''
  return width
}

function measureContentWidths(rows) {
  const widths = {
    name: 0, status: 0, ready: 0, restarts: 0, cpuUsage: 0, memUsage: 0,
    node: 0, ip: 0, created: 0, namespace: 0, roles: 0, version: 0,
  }
  if (!rows.length) return widths
  const values = Object.fromEntries(Object.keys(widths).map(key => [key, new Set()]))
  for (const row of rows) {
    if (typeof row.name === 'string') values.name.add(row.name)
    values.status.add(String(row.status ?? '') + (row.unschedulable ? t(' · 禁调度', ' · Cordoned') : ''))
    if (typeof row.ready === 'number' && typeof row.total === 'number') values.ready.add(row.ready + '/' + row.total)
    values.restarts.add(row.restarts ?? '')
    values.cpuUsage.add(row.cpuUsage || '—')
    values.memUsage.add(row.memUsage || '—')
    values.node.add(row.node ?? '')
    values.ip.add(row.ip ?? '')
    if (row.created) values.created.add(age(row.created))
    values.namespace.add(row.namespace ?? '')
    values.roles.add(row.roles ?? '')
    values.version.add(row.version ?? '')
  }
  for (const key of Object.keys(widths)) {
    widths[key] = measureTextLines([...values[key]], key === 'name' ? 14 : 13)
  }
  return widths
}

function allocateColumnWidths(cols, needs, floors, available) {
  const overrides = (kind && columnOverrides[kind]) || {}
  const manual = new Set()
  const widths = needs.slice()
  for (let i = 0; i < cols.length; i++) {
    const value = overrides[cols[i][0]]
    if (Number.isFinite(value)) {
      widths[i] = Math.max(Math.ceil(floors[i]), Math.round(value))
      manual.add(i)
    }
  }
  const total = widths.reduce((sum, value) => sum + value, 0)
  if (total <= available) {
    // Extra room goes to columns that are still automatic.
    const recipients = manual.size ? cols.map((_, i) => i).filter(i => !manual.has(i)) : cols.map((_, i) => i)
    if (recipients.length) {
      let extra = available - total
      const share = Math.floor(extra / recipients.length)
      for (const i of recipients) widths[i] += share
      extra -= share * recipients.length
      for (let i = 0; i < extra; i++) widths[recipients[i]]++
    }
  } else {
    const fixed = i => !cols[i][0] || cols[i][0] === 'name' || manual.has(i)
    const flexible = cols.map((_, i) => i).filter(i => !fixed(i))
    const budget = available - cols.reduce((sum, _, i) => sum + (fixed(i) ? widths[i] : 0), 0)
    const floorTotal = flexible.reduce((sum, i) => sum + floors[i], 0)
    if (budget <= floorTotal) {
      for (const i of flexible) widths[i] = floors[i]
    } else {
      // Give the most compact columns their full content first, then share the
      // remaining room among the columns that still need more space.
      let low = 0
      let high = Math.max(1, ...flexible.map(i => Math.max(0, needs[i] - floors[i])))
      for (let round = 0; round < 40; round++) {
        const mid = (low + high) / 2
        const used = flexible.reduce((sum, i) => sum + Math.min(needs[i], floors[i] + mid), 0)
        if (used <= budget) low = mid
        else high = mid
      }
      let used = 0
      for (const i of flexible) {
        widths[i] = Math.min(needs[i], floors[i] + low)
        used += widths[i]
      }
      let left = budget - used
      for (const i of flexible) {
        if (left <= 0) break
        const add = Math.min(needs[i] - widths[i], left)
        widths[i] += add
        left -= add
      }
    }
  }
  const rounded = widths.map(Math.floor)
  const rounding = Math.round(widths.reduce((sum, value) => sum + value, 0)) -
    rounded.reduce((sum, value) => sum + value, 0)
  const fractions = widths.map((value, i) => [value - Math.floor(value), i]).sort((a, b) => b[0] - a[0])
  for (let i = 0; i < rounding; i++) rounded[fractions[i % rounded.length][1]]++
  return rounded
}

function applyColumnWidths(widths) {
  const group = table.querySelector('colgroup')
  let totalWidth = 0
  for (let i = 0; i < widths.length; i++) {
    group.children[i].style.width = widths[i] + 'px'
    totalWidth += widths[i]
  }
  table.style.minWidth = totalWidth + 'px'
  return totalWidth
}

function relayoutColumns() {
  if (!columnLayout) return
  const { cols, needs, floors, available } = columnLayout
  columnLayout.widths = allocateColumnWidths(cols, needs, floors, available)
  applyColumnWidths(columnLayout.widths)
}

function beginColumnResize(event, key) {
  if (event.button !== 0 || !columnLayout) return
  const index = columnLayout.cols.findIndex(([column]) => column === key)
  if (index < 0) return
  event.stopPropagation()
  const handle = event.currentTarget
  const pointerId = event.pointerId
  const startX = event.clientX
  const startWidth = columnLayout.widths[index]
  const minWidth = Math.max(48, Math.ceil(columnLayout.floors[index] || 0))
  let active = true
  try { handle.setPointerCapture(pointerId) } catch { /* synthetic test events have no active pointer */ }
  handle.classList.add('dragging')
  document.body.classList.add('col-resizing')
  const move = event => {
    if (!active || event.pointerId !== pointerId) return
    const width = Math.max(minWidth, Math.round(startWidth + event.clientX - startX))
    const layer = columnOverrides[kind] || (columnOverrides[kind] = {})
    layer[key] = width
    relayoutColumns()
  }
  const stop = event => {
    if (!active || event.pointerId !== pointerId) return
    active = false
    window.removeEventListener('pointermove', move)
    window.removeEventListener('pointerup', stop)
    window.removeEventListener('pointercancel', stop)
    handle.classList.remove('dragging')
    document.body.classList.remove('col-resizing')
    try {
      if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId)
    } catch { /* capture may already be gone */ }
  }
  window.addEventListener('pointermove', move)
  window.addEventListener('pointerup', stop)
  window.addEventListener('pointercancel', stop)
}

function renderHeader(cols) {
  const group = table.querySelector('colgroup')
  const header = el('tr')
  group.replaceChildren()
  // Horizontal cell padding from the table stylesheet (15+10 for the name).
  const padding = key => key === 'name' ? 25 : 20
  const needs = [], floors = []
  for (const [key,label,size] of cols) {
    if (!key) {
      needs.push(size)
      floors.push(size)
      continue
    }
    const arrow = key === order ? ascending ? ' ↑' : ' ↓' : ''
    const headerNeed = Math.ceil(measureTextLines([label + arrow], 13, 550)) + padding(key)
    let need = Math.ceil(contentWidths[key] || 0) + padding(key) + (key === 'status' ? 15 : 0)
    if (key === 'name') need = Math.max(need, language() === 'en' ? 156 : 192)
    need = Math.max(need, headerNeed)
    needs.push(need)
    floors.push(headerNeed)
  }

  const available = grid.clientWidth || innerWidth
  layoutWidth = available
  columnLayout = { cols, needs, floors, available, widths: allocateColumnWidths(cols, needs, floors, available) }

  for (const index of cols.keys()) {
    const [key,label] = cols[index]
    const col = el('col'), th = el('th')
    if (key) {
      const chosen = key === order
      th.append(action(label + (chosen ? ascending ? ' ↑' : ' ↓' : ''), () => {
        ascending = order !== key ? !['restarts','cpuUsage','memUsage'].includes(key) : !ascending
        order = key
        filter(true)
      }))
      th.title = key === 'cpuUsage' || key === 'memUsage'
        ? (metricsError ? t('资源用量不可用（需要 metrics server）','Resource usage unavailable (requires metrics server)')
          : t('来自 metrics server 的用量，点击排序','Usage from metrics server. Click to sort'))
        : t('按' + label + '排序', 'Sort by ' + label)
      th.setAttribute('aria-sort',!chosen ? 'none' : ascending ? 'ascending' : 'descending')
    } else th.textContent = label
    const handle = el('span', '', 'col-resize')
    handle.dataset.key = key
    handle.title = t('拖动调整列宽，双击恢复自动', 'Drag to resize, double-click to reset')
    handle.addEventListener('pointerdown', event => beginColumnResize(event, key))
    handle.addEventListener('dblclick', event => {
      event.preventDefault()
      event.stopPropagation()
      if (columnOverrides[kind]) delete columnOverrides[kind][key]
      draw()
    })
    th.append(handle)
    group.append(col)
    header.append(th)
  }
  table.tHead.replaceChildren(header)
  applyColumnWidths(columnLayout.widths)
}

function cell(row,key) {
  const td = el('td')
  switch (key) {
    case 'name': {
      const button = action(row.name, () => openRow(row), 'name')
      button.title = row.name
      td.append(button)
      break
    }
    case 'status': td.append(state(row)); break
    case 'ready': {
      const count = row.ready + '/' + row.total
      if (row.total > 0 && row.containers?.length) {
        const button = action(count, () => details(row, 'containers'), 'ready-link')
        button.title = t('查看容器列表','View containers')
        button.setAttribute('aria-label', row.name + ' · ' + button.title + ' · ' + count)
        td.append(button)
      } else td.textContent = count
      break
    }
    case 'created': td.textContent = age(row.created); break
    case '':
      if (kind === 'pods') {
        const actions = el('div', '', 'pod-actions')
        actions.append(
          action(t('事件','Events'), () => details(row, 'events'), 'events', 'events'),
          action(t('日志','Logs'), () => showLogs(row), 'logs', 'logs'))
        td.append(actions)
      }
      else if (kind === 'nodes') {
        const actions = el('div','','node-actions')
        actions.append(action(t('查看 Pods','View Pods'),() => showPods(row)), action(t('详情','Details'),() => details(row),'details'))
        td.append(actions)
      } else td.append(action(t('查看 Pods','View Pods'),() => showPods(row)))
      break
    default: td.textContent = row[key] || row[key] === 0 ? row[key] : '—'
  }
  if (key === 'restarts' && row.restarts >= 3) td.className = 'restarted'
  if (key === 'ready' && notReady(row)) td.className = 'not-ready'
  if (key === 'created') td.title = new Date(row.created).toLocaleString(language())
  else if (key === 'memUsage') td.title = exactMemory(row) || td.textContent
  else if (key) td.title = td.textContent
  return td
}

function compareRows(a, b) {
  if (order === 'cpuUsage' || order === 'memUsage') {
    const left = order === 'cpuUsage' ? a.cpuUsageMilli : a.memUsageBytes
    const right = order === 'cpuUsage' ? b.cpuUsageMilli : b.memUsageBytes
    if (left == null && right == null) return 0
    if (left == null) return 1
    if (right == null) return -1
    return (left - right) * (ascending ? 1 : -1)
  }
  return compare.compare(a[order] ?? '', b[order] ?? '') * (ascending ? 1 : -1)
}

function batch(start, end) {
  const fragment = document.createDocumentFragment()
  for (let i = start; i < end; i++) {
    const row = filtered[i]
    const tr = el('tr')
    tr.setAttribute('aria-rowindex', i + 2)
    if (active(row)) tr.className = 'selected'
    tr.onclick = () => openRow(row)
    for (const [key] of cols) tr.append(cell(row,key))
    fragment.append(tr)
  }
  return fragment
}

// Rows in [first, last) are mounted. Reserve the omitted rows' heights so the
// scroll thumb can jump anywhere, even before the user scrolls for the first time.
function setGaps() {
  body.style.setProperty('--above', first * rowHeight + 'px')
  body.style.setProperty('--below', (filtered.length - last) * rowHeight + 'px')
}

function renderWindow() {
  const height = table.tHead.offsetHeight
  if (!height || busy || error) return // hidden while the log panel is expanded
  if (height !== rowHeight || restore) {
    const position = restore || scrollPosition()
    rowHeight = height
    setGaps()
    // Prefer the same resource after inserts/removals. If it disappeared,
    // retain the old index and let the browser clamp it to the new range.
    const index = position.name ? filtered.findIndex(row =>
      row.name === position.name && row.namespace === position.namespace) : -1
    grid.scrollTo(position.left, ((index < 0 ? position.index : index) + position.fraction) * height)
    restore = null
  }
  scrollTop = grid.scrollTop
  scrollLeft = grid.scrollLeft
  const from = Math.max(0, Math.floor(scrollTop / height) - overscan)
  const to = Math.min(filtered.length, Math.ceil((scrollTop + grid.clientHeight) / height) + overscan)
  if (from === first && to === last) return
  if (from >= last || to <= first) {
    body.replaceChildren(batch(from, to))
  } else {
    // Keep overlapping rows (including their focus and click handlers) in place.
    while (first < from) { body.firstElementChild.remove(); first++ }
    while (last > to) { body.lastElementChild.remove(); last-- }
    if (from < first) body.prepend(batch(from, first))
    if (to > last) body.append(batch(last, to))
  }
  first = from
  last = to
  setGaps()
}
grid.addEventListener('scroll', renderWindow)
const resize = new ResizeObserver(renderWindow)
resize.observe(grid)
resize.observe(table.tHead)
const widthResize = new ResizeObserver(() => {
  if (!kind || !grid.clientWidth || grid.clientWidth === layoutWidth) return
  if (!restore && !busy && !error) restore = scrollPosition()
  draw()
})
widthResize.observe(grid)

function scrollPosition() {
  const offset = rowHeight ? scrollTop / rowHeight : 0
  const index = Math.floor(offset)
  const anchor = filtered[index]
  return {index, fraction:offset - index, name:anchor?.name, namespace:anchor?.namespace, left:scrollLeft}
}

function emptyMessage() {
  if (error) return typeof error === 'function' ? error() : translateError(error)
  if (busy) return t('正在读取…','Loading…')
  if (rows.length) return t('没有匹配的资源','No matching resources')
  if (node) return t('此节点在当前范围内没有 Pods','No Pods on this node in the selected scope')
  return t('当前范围内没有' + title(), `No ${kind === 'pods' ? 'Pods' : kind} in the selected scope`)
}

function draw() {
  cols = columns()
  renderHeader(cols)
  const total = filtered.length
  table.setAttribute('aria-rowcount', total + 1)
  first = last = 0
  body.replaceChildren()
  setGaps()
  $('count').textContent = busy || error ? '' : total === rows.length ? total : total + ' / ' + rows.length
  $('empty').hidden = !!total
  if (total) return renderWindow()
  $('empty').textContent = emptyMessage()
  if (error) $('empty').append(action(t('重新加载','Reload'),() => $('refresh').click()))
  else if (!busy && rows.length) $('empty').append(action(t('清除筛选','Clear filters'),() => {
    $('search').value = $('status').value = ''
    if (kind === 'pods') $('exclude').value = ''
    filter(true)
  }))
}
// Build the search fields once per refresh, not once per keystroke.
// Keep fields separate so a phrase can't span two unrelated columns.
function indexRow(row) {
  const fields = [row.ip, row.node, row.namespace, row.roles, row.version, row.status]
  for (const [key, value] of Object.entries(row.labels || {})) {
    // The automatic metadata.name label would make "kube" match every namespace.
    if (key !== 'kubernetes.io/metadata.name') fields.push(key + '=' + value)
  }
  return {name:row.name.toLowerCase(), fields:fields.filter(Boolean).map(value => value.toLowerCase())}
}
function filter(reset = false) {
  const needle = searchTerm($('search'))
  const excluded = kind === 'pods' ? searchTerm($('exclude')).split(/[\s,，]+/).filter(Boolean) : []
  const status = $('status').value
  filtered = rows.filter((row,index) => {
    if (status === '?') {
      const healthy = tone(row.status) === 'good' && row.ready === row.total && !row.unschedulable
      if (healthy || tone(row.status) === 'neutral') return false
    } else if (status && row.status !== status) return false
    const { name, fields } = searchFields[index]
    if (excluded.some(term => name.includes(term))) return false
    return !needle || name.includes(needle) || fields.some(field => field.includes(needle))
  })
  if (order) filtered.sort(compareRows)
  if (reset) { restore = null; scrollTop = grid.scrollTop = 0 }
  draw()
}
$('search').oninput = $('exclude').oninput = () => filter(true)
$('status').onchange = () => filter(true)

function statuses(current = $('status').value) {
  const names = new Set(rows.map(row => row.status))
  if (current && current !== '?') names.add(current)
  $('status').replaceChildren(new Option(t('全部状态','All statuses'),''), new Option(t('仅异常','Issues only'),'?'),
    ...[...names].sort().map(s => new Option(s,s)))
  $('status').value = current
}
function localizeView() {
  document.querySelector('h1').textContent = title()
  $('nsName').textContent = namespace === '*' ? t('全部','All') : namespace
  $('nsName').title = $('nsName').textContent
  $('search').placeholder = node ? t('搜索此节点的 Pod、IP 或标签','Pod name, IP or label') :
    kind === 'pods' ? t('搜索名称、IP、节点或标签','Name, IP, node or label') :
    kind === 'nodes' ? t('搜索名称、IP 或角色','Search name, IP or role') :
    t('搜索命名空间或标签','Search namespace or label')
}
onLanguageChange(() => {
  if (!kind) return
  // Repaint just the mounted rows. Keep the active filters, sort, scroll anchor
  // and log session, even when a refresh or a return to Nodes is pending.
  if (!restore && !busy && !error) restore = scrollPosition()
  localizeView()
  contentWidths = measureContentWidths(rows)
  statuses()
  draw()
  if ($('details').open && detailRow) details(detailRow)
})

let resizeTimer
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer)
  resizeTimer = setTimeout(() => {
    if (!kind || !grid.clientWidth) return
    if (!restore && !busy && !error) restore = scrollPosition()
    draw()
  }, 100)
})

function clearRowMetrics(row) {
  row.cpuUsage = ''
  row.memUsage = ''
  row.cpuUsageMilli = null
  row.memUsageBytes = null
  row.cpuPercent = null
  row.memoryPercent = null
  for (const container of row.containers || []) {
    container.cpuUsage = ''
    container.memUsage = ''
    container.memUsageRaw = ''
  }
}

function attachMetrics() {
  for (const row of rows) clearRowMetrics(row)
  if (!metrics) return
  if (kind === 'pods') {
    const values = new Map((metrics.pods || []).map(item => [item.namespace + '\u0000' + item.name, item]))
    for (const row of rows) {
      const item = values.get(row.namespace + '\u0000' + row.name)
      if (!item) continue
      row.cpuUsage = item.cpu
      row.memUsage = item.memory
      row.cpuUsageMilli = item.cpuMilli ?? null
      row.memUsageBytes = item.memoryBytes ?? null
      for (const container of row.containers || []) {
        const usage = (item.containers || []).find(entry => entry.name === container.name)
        if (!usage) continue
        container.cpuUsage = usage.cpu
        container.memUsage = usage.memory
        container.memUsageRaw = usage.memoryRaw
      }
    }
  } else if (kind === 'nodes') {
    const values = new Map((metrics.nodes || []).map(item => [item.name, item]))
    for (const row of rows) {
      const item = values.get(row.name)
      if (!item) continue
      row.cpuUsage = item.cpu
      row.memUsage = item.memory
      row.cpuUsageMilli = item.cpuMilli ?? null
      row.memUsageBytes = item.memoryBytes ?? null
      row.cpuPercent = item.cpuPercent ?? null
      row.memoryPercent = item.memoryPercent ?? null
    }
  }
}

export function setMetrics(next, message = '') {
  metrics = next || null
  metricsError = metrics ? '' : (message || '')
  attachMetrics()
  if (!kind) return
  contentWidths = measureContentWidths(rows)
  if (!restore && !busy && !error) restore = scrollPosition()
  draw()
  if ($('details').open && detailRow) details(detailRow)
}

export function tablePosition() {
  return {search:$('search').value, status:$('status').value, order, ascending, ...scrollPosition()}
}
export function resetTable(state, drill, position) {
  if (state.context !== context) $('exclude').value = ''
  const sameScope = kind === state.kind && context === state.context &&
    namespace === state.namespace && (node || '') === (state.node || '')
  if (!sameScope) {
    metrics = null
    metricsError = ''
  }
  ;({kind,context,namespace,node} = state)
  browse = drill
  $('details').close()
  $('nodePath').hidden = !node
  $('nodeName').textContent = $('nodeName').title = node
  localizeView()
  const section = node ? 'nodes' : kind
  for (const button of document.querySelectorAll('nav button')) button.classList.toggle('active',button.dataset.kind === section)
  $('namespace').hidden = kind !== 'pods'
  $('excludeBox').hidden = kind !== 'pods'
  $('search').value = position?.search || ''
  order = position?.order || ''
  ascending = position?.ascending ?? true
  rows = []
  contentWidths = {}
  searchFields = []
  busy = true
  error = ''
  statuses(position?.status || '')
  filter(true)
  restore = position
  scrollLeft = grid.scrollLeft = 0
}
export function display(data, message = '') {
  if (!restore && !busy && !error) restore = scrollPosition()
  error = message
  busy = false
  rows = node ? data.filter(row => row.node === node) : data
  contentWidths = measureContentWidths(rows)
  searchFields = rows.map(indexRow)
  attachMetrics()
  if ($('details').open && detailView === 'containers') {
    // Never silently switch an open list to a replacement Pod with the same name.
    const current = rows.find(row => row.uid && row.uid === detailRow.uid)
    if (current) {
      detailRow = current
      details(current)
    } else $('details').close()
  }
  statuses()
  filter()
}
