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
  const node = el('span','','status ' + tone(row.status))
  node.append(el('span', row.status + (row.unschedulable ? t(' · 禁调度', ' · Cordoned') : '')))
  return node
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

function details(row) {
  const dialog = $('details')
  const infoScroll = dialog.open ? dialog.querySelector('.detail-info')?.scrollTop : 0
  const labelScroll = dialog.open ? dialog.querySelector('.label-list')?.scrollTop : 0
  detailRow = row
  const root = el('div', '', 'detail-info')
  const list = el('dl')
  const fields = [
    [t('名称','Name'),row.name,true], [t('上下文','Context'),context],
    [t('命名空间','Namespace'),row.namespace], [t('状态','Status'),row.status],
    [t('节点','Node'),row.node,true], ['IP',row.ip,true],
    [t('所有者','Owner'),row.owner], [t('重启次数','Restarts'),row.restarts],
    [t('角色','Roles'),row.roles],
    [t('可调度','Schedulable'),row.unschedulable == null ? null : row.unschedulable ? t('否','No') : t('是','Yes')],
    [t('系统','OS'),row.os], [t('架构','Architecture'),row.arch],
    ['Kubelet',row.version], ['CPU',row.cpu], [t('内存','Memory'),row.memory],
    [t('创建于','Created'),row.created && new Date(row.created).toLocaleString(language())]
  ]
  for (const [label,value,copyable] of fields) {
    if (value == null || value === '') continue
    const dd = el('dd',String(value))
    if (copyable) {
      const btn = action('',() => copy(value),'plain','copy')
      btn.title = t('复制' + label, 'Copy ' + (label === 'IP' ? label : label.toLowerCase()))
      btn.setAttribute('aria-label',btn.title)
      dd.append(btn)
    }
    list.append(el('dt',label),dd)
  }
  root.append(list)
  if (row.containers?.length) root.append(el('h3',t('容器','Containers')))
  for (const c of row.containers || []) {
    const item = el('div','','fact'), text = el('div')
    const type = {init:t('初始化 · ','Init · '),ephemeral:t('临时 · ','Ephemeral · '),app:''}[c.type]
    const restarts = t(`重启 ${c.restarts} 次`, c.restarts === 1 ? '1 restart' : `${c.restarts} restarts`)
    text.append(el('b',c.name), el('small',type + c.state + ' · ' + restarts),el('small',c.image))
    item.append(text, action(t('日志','Logs'),() => showLogs(row,c.name),'','logs'))
    root.append(item)
  }
  if (kind === 'namespaces') root.append(action(t('查看 Pods','View Pods'),() => showPods(row)))
  $('facts').replaceChildren(root)
  const labels = Object.entries(row.labels || {})
  if (labels.length) {
    const items = el('div', '', 'label-list')
    items.tabIndex = 0
    items.setAttribute('role', 'region')
    items.setAttribute('aria-label', t('标签','Labels'))
    for (const [key,value] of labels) items.append(el('div',key + (value ? '=' + value : ''),'fact'))
    $('facts').append(el('h3',t('标签','Labels')), items)
    if (labelScroll) items.scrollTop = labelScroll
  }
  if (infoScroll) root.scrollTop = infoScroll
  if (!dialog.open) dialog.showModal()
}
$('dismiss').onclick = () => $('details').close()
$('details').addEventListener('close', () => { if (!$('details').open) detailRow = null })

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
    ['status',t('状态','Status'),145,13,180],
    ['ready',t('就绪','Ready'),english ? 68 : 50,5,english ? 90 : 72],
    ['restarts',t('重启','Restarts'),english ? 81 : 50,5,english ? 104 : 72],
    node ? ['ip','Pod IP',110,10,150] : ['node',t('节点','Node'),105,12,220],
    ['created',age,80,7.5,98],['',actions,english ? 76 : 68,6,english ? 96 : 82]]
}

function renderHeader(cols) {
  const group = document.querySelector('colgroup')
  const header = el('tr')
  group.replaceChildren()
  let width = language() === 'en' ? 156 : 192
  for (const [key,label,size,vw,max] of cols) {
    const col = el('col'), th = el('th')
    if (size) col.style.width = vw ? `clamp(${size}px, ${vw}vw, ${max}px)` : size + 'px'
    width += size
    if (key) {
      const chosen = key === order
      th.append(action(label + (chosen ? ascending ? ' ↑' : ' ↓' : ''), () => {
        ascending = order !== key ? key !== 'restarts' : !ascending
        order = key
        filter(true)
      }))
      th.title = t('按' + label + '排序', 'Sort by ' + label)
      th.setAttribute('aria-sort',!chosen ? 'none' : ascending ? 'ascending' : 'descending')
    } else th.textContent = label
    group.append(col)
    header.append(th)
  }
  document.querySelector('thead').replaceChildren(header)
  document.querySelector('table').style.minWidth = width + 'px'
}

function cell(row,key) {
  const td = el('td')
  switch (key) {
    case 'name': td.append(action(row.name,() => openRow(row),'name')); break
    case 'status': td.append(state(row)); break
    case 'ready': td.textContent = row.ready + '/' + row.total; break
    case 'created': td.textContent = age(row.created); break
    case '':
      if (kind === 'pods') td.append(action(t('日志','Logs'),() => showLogs(row),'logs','logs'))
      else if (kind === 'nodes') {
        const actions = el('div','','node-actions')
        actions.append(action(t('查看 Pods','View Pods'),() => showPods(row)), action(t('详情','Details'),() => details(row),'details'))
        td.append(actions)
      } else td.append(action(t('查看 Pods','View Pods'),() => showPods(row)))
      break
    default: td.textContent = row[key] || row[key] === 0 ? row[key] : '—'
  }
  if (key === 'restarts' && row.restarts >= 3) td.className = 'restarted'
  if (key) td.title = key === 'created' ? new Date(row.created).toLocaleString(language()) : td.textContent
  return td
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
  if (order) filtered.sort((a,b) => compare.compare(a[order] ?? '', b[order] ?? '') * (ascending ? 1 : -1))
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
  statuses()
  draw()
  if ($('details').open && detailRow) details(detailRow)
})
export function tablePosition() {
  return {search:$('search').value, status:$('status').value, order, ascending, ...scrollPosition()}
}
export function resetTable(state, drill, position) {
  if (state.context !== context) $('exclude').value = ''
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
  searchFields = rows.map(indexRow)
  statuses()
  filter()
}
