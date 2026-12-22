import { $, el, icon, copy, searchTerm, toast } from './common.js'
import { t, onLanguageChange, translateError } from './i18n.js'

const dock = $('dock'), viewport = $('viewport'), canvas = $('lines')
const main = document.querySelector('main')
const ROW = 25, MAX_ROWS = 5000, MAX_CHARS = 2 * 1024 * 1024
canvas.style.setProperty('--row', ROW + 'px')
let stream, session = 0, timer, paused = false, ended = false
let pod, context, rows = [], visible = [], chars = 0, query = '', notice = ''
let first = -1, last = -1, widest = 0
let wrap = false, timestamps = true, layoutWidth = 0
const offsets = [0]

function updateDarkTitle() {
  $('darkLogs').title = viewport.classList.contains('dark')
    ? t('切换到浅色日志', 'Switch to light logs')
    : t('切换到深色日志', 'Switch to dark logs')
}
function setDarkLogs(dark) {
  viewport.classList.toggle('dark', dark)
  $('darkLogs').setAttribute('aria-pressed', String(dark))
  updateDarkTitle()
}
window.kube.getDarkLogs().then(setDarkLogs).catch(() => {})
$('darkLogs').onclick = () => {
  const dark = !viewport.classList.contains('dark')
  setDarkLogs(dark)
  window.kube.setDarkLogs(dark).catch(() => toast(t('配色已切换，未能保存偏好', 'Log theme changed, but the preference could not be saved.')))
}

function formatLine(text) {
  const line = el('div', '', 'line')
  const stamp = text.match(/^(\d{4}-\d\d-\d\dT[\d:.]+Z) /)
  let message = text
  if (stamp) {
    const t = new Date(stamp[1])
    if (Number.isFinite(+t)) {
      if (timestamps) {
        const time = el('time', t.toTimeString().slice(0,8) + '.' + String(t.getMilliseconds()).padStart(3,'0'))
        time.title = stamp[1]
        line.append(time)
      }
      message = text.slice(stamp[0].length)
    }
  }

  // Keep the application's own timestamp and all other text intact.
  const body = el('span', '', 'message')
  const level = /\b(INFO|WARN(?:ING)?|ERROR|FATAL|DEBUG|TRACE)\b/i.exec(message)
  const type = level?.[0].toLowerCase()
  const cls = type === 'fatal' ? 'error' : type === 'trace' ? 'debug' : type === 'warning' ? 'warn' : type
  if (cls === 'warn') line.classList.add('warning')
  if (cls === 'error') line.classList.add('failure')
  const hit = query ? message.toLowerCase().indexOf(query) : -1
  if (hit >= 0) {
    body.append(message.slice(0, hit), el('mark', message.slice(hit, hit + query.length)), message.slice(hit + query.length))
  } else {
    const prefix = /^\[?\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:[.,]\d+)?Z?\]?/.exec(message)
    const start = prefix?.[0].length || 0
    if (start) body.append(el('span', prefix[0], 'prefix'))
    if (level) body.append(message.slice(start,level.index), el('span',level[0],cls), message.slice(level.index+level[0].length))
    else body.append(message.slice(start))
  }
  line.append(body)
  return line
}

// Unseen wrapped rows start at one line high. Keep the measured heights with
// their rows, so they expire along with the bounded scrollback.
function indexRows() {
  offsets.length = visible.length + 1
  for (let i = 0; i < visible.length; i++) {
    offsets[i+1] = offsets[i] + (wrap && visible[i].height || ROW)
  }
  canvas.style.height = (offsets[visible.length] || ROW) + 'px'
}

function rowAt(y) {
  let low = 0, high = visible.length
  while (low < high) {
    const mid = (low + high) >> 1
    if (offsets[mid+1] <= y) low = mid + 1
    else high = mid
  }
  return low
}

function emptyMessage() {
  if (query) return t('没有匹配的日志', 'No matching logs')
  if (ended) return t('没有日志', 'No logs')
  return paused ? t('已暂停', 'Paused') : t('正在等待日志…', 'Waiting for logs…')
}

// Only render the viewport plus a small overscan. Measure the entire batch
// together, then correct positions without moving the row the user is reading.
function paint(force = false, follow = false, reading = null) {
  if (dock.hidden) return
  const height = viewport.clientHeight
  const top = follow ? Math.max(0, offsets[visible.length] - height)
    : reading ? offsets[reading.index] : viewport.scrollTop
  const anchor = rowAt(top)
  const from = Math.max(0, anchor - 5)
  const to = Math.min(visible.length, rowAt(top + height) + 6)
  if (!force && first === from && last === to) return
  first = from
  last = to
  const fragment = document.createDocumentFragment()
  for (let i = from; i < to; i++) {
    const line = formatLine(visible[i].text)
    line.style.top = offsets[i] + 'px'
    fragment.append(line)
  }
  if (!visible.length) fragment.append(el('div', emptyMessage(), 'hint'))
  canvas.replaceChildren(fragment)
  if (wrap) {
    let changed = false
    for (let i = from; i < to; i++) {
      const h = canvas.children[i-from].offsetHeight
      if (h !== (visible[i].height || ROW)) changed = true
      visible[i].height = h
    }
    if (changed) {
      const within = top - offsets[anchor]
      indexRows()
      for (let i = from; i < to; i++) canvas.children[i-from].style.top = offsets[i] + 'px'
      if (!follow && !reading) viewport.scrollTop = offsets[anchor] + within
    }
  } else if (canvas.scrollWidth > widest && canvas.scrollWidth > viewport.clientWidth) {
    // Keep horizontal scrolling stable as a long line leaves the viewport.
    widest = canvas.scrollWidth
    canvas.style.width = widest + 'px'
  }
  if (follow) viewport.scrollTop = viewport.scrollHeight
  if (reading) {
    const height = offsets[anchor+1] - offsets[anchor]
    viewport.scrollTop = offsets[anchor] + Math.floor(reading.fraction * height / ROW) * ROW
  }
}

function updateMatches() {
  $('matches').textContent = query ? visible.length + t(' 行', visible.length === 1 ? ' line' : ' lines') : ''
}

function redraw() {
  updateMatches()
  indexRows()
  paint(true, true)
}

function append(lines) {
  let start = 0
  const incoming = lines.map(text => ({ text, height: 0 }))
  for (const row of incoming) {
    chars += row.text.length
    rows.push(row)
  }
  while (rows.length - start > MAX_ROWS || chars > MAX_CHARS) chars -= rows[start++].text.length
  if (start) rows.splice(0, start)
  if (query) {
    if (start) visible = rows.filter(matches)
    else visible.push(...incoming.filter(matches))
  } else visible = rows
  redraw()
}

function matches(row) { return row.text.toLowerCase().includes(query) }
function resetWidth() { widest = 0; canvas.style.removeProperty('width'); viewport.scrollLeft = 0 }
$('find').oninput = () => {
  query = searchTerm($('find'))
  visible = query ? rows.filter(matches) : rows
  resetWidth()
  redraw()
}

function layout() {
  if (dock.hidden) return
  const follow = (!paused && !ended) || viewport.scrollHeight - viewport.scrollTop <= viewport.clientHeight + 1
  // A single record can span many screens. Keep the position inside it until
  // its new height is measured, even if the estimated canvas temporarily shrinks.
  const index = rowAt(viewport.scrollTop)
  const reading = !follow && index < visible.length ? {
    index, fraction: (viewport.scrollTop - offsets[index]) / (offsets[index+1] - offsets[index])
  } : null
  layoutWidth = viewport.clientWidth
  for (const row of rows) row.height = 0
  resetWidth()
  indexRows()
  paint(true, follow, reading)
}
$('wrap').onclick = () => {
  wrap = !wrap
  $('wrap').setAttribute('aria-pressed', String(wrap))
  canvas.classList.toggle('wrap', wrap)
  layout()
}
$('timestamps').onclick = () => {
  timestamps = !timestamps
  $('timestamps').setAttribute('aria-pressed', String(timestamps))
  layout()
}
function updateBar() {
  const live = !paused && !ended && !$('previous').checked && !!stream
  $('live').classList.toggle('online', live)
  $('live').classList.toggle('paused', paused)
  $('logState').textContent = paused ? t('已暂停', 'Paused') : ended ? t('已结束', 'Ended')
    : live ? t('实时', 'Live') : t('读取中', 'Loading')
  $('pause').classList.toggle('resume', paused)
  const action = ended ? t('重载', 'Reload') : paused ? t('继续', 'Resume') : t('暂停', 'Pause')
  $('pause').replaceChildren(icon(ended ? 'refresh' : paused ? 'play' : 'pause'), action)
  $('note').hidden = !notice
  $('note').textContent = notice ? translateError(notice) : ''
  const hint = canvas.querySelector('.hint')
  if (hint) hint.textContent = emptyMessage()
}

function stop() {
  session++
  clearTimeout(timer)
  if (stream) window.kube.stopLogs(stream).catch(() => {})
  stream = null
}
function fail(err) {
  ended = true
  notice = err.message || '日志读取失败'
  stop()
  updateBar()
  paint(true)
}

async function poll(token, packet) {
  if (token !== session || ended || !stream) return
  try {
    if (!paused && !packet) packet = await window.kube.pullLogs(stream)
    if (token !== session) return
    // A pause can happen while the IPC call is pending. Hold that batch until
    // resume rather than pulling the reader back to the tail.
    if (!paused && packet) {
      if (packet.dropped) notice = '日志过多或单行过长，部分内容已跳过或截断。'
      if (packet.done) {
        ended = true
        stream = null
        if (packet.error) notice = packet.error
      }
      if (packet.dropped || packet.done) updateBar()
      if (packet.lines.length) append(packet.lines)
      else if (ended) paint(true)
      packet = null
    }
    if (!ended) timer = setTimeout(() => poll(token, packet), 120)
  } catch (err) { if (token === session) fail(err) }
}

async function restart() {
  stop()
  const token = session
  rows = []; visible = []; chars = 0
  ended = paused = false
  notice = ''
  resetWidth()
  updateBar()
  redraw()
  try {
    const id = await window.kube.startLogs({
      context, namespace: pod.namespace, pod: pod.name, container: $('container').value,
      previous: $('previous').checked, tail: Number($('tail').value)
    })
    if (session !== token) return window.kube.stopLogs(id)
    stream = id
    updateBar()
    poll(token)
  } catch (err) { if (session === token) fail(err) }
}
$('tail').onchange = $('previous').onchange = restart
$('container').onchange = () => { $('previous').checked = false; restart() }
$('copyLogs').onclick = () => copy(visible.map(row => row.text).join('\n'))
function pause(value) {
  if (ended || paused === value) return
  paused = value
  if (!paused) paint(true, true)
  updateBar()
}
$('pause').onclick = () => ended ? restart() : pause(!paused)
viewport.onscroll = () => {
  if (viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight > ROW) pause(true)
  paint()
}
viewport.onwheel = event => { if (event.deltaY < 0) pause(true) }
new ResizeObserver(() => {
  if (wrap && viewport.clientWidth !== layoutWidth) layout()
  else paint(true, !paused && !ended)
}).observe(viewport)

function updateExpandTitle() {
  $('expand').title = main.classList.contains('expanded')
    ? t('恢复分栏', 'Restore split view') : t('展开日志', 'Expand logs')
  $('expand').setAttribute('aria-label',$('expand').title)
}
function expand(on) {
  main.classList.toggle('expanded',on)
  $('expand').replaceChildren(icon(on ? 'contract' : 'expand'))
  updateExpandTitle()
}
$('expand').onclick = $('grip').ondblclick = () => expand(!main.classList.contains('expanded'))
function height(px) {
  const value = Math.min(innerHeight - 232, Math.max(226, px))
  main.style.setProperty('--panel', value / innerHeight * 100 + '%')
}
$('grip').onpointerdown = event => {
  if (event.button !== 0) return
  $('grip').setPointerCapture(event.pointerId)
  const origin = dock.offsetHeight + event.clientY
  $('grip').onpointermove = e => height(origin - e.clientY)
}
$('grip').onlostpointercapture = () => $('grip').onpointermove = null
$('grip').onkeydown = e => {
  if (e.key === 'ArrowUp') height(dock.offsetHeight + 30)
  if (e.key === 'ArrowDown') height(dock.offsetHeight - 30)
  if (e.key === 'Enter') $('expand').click()
}
export function closeLogs() {
  stop()
  expand(false)
  dock.hidden = true
  pod = null
  rows = []; visible = []; query = ''; chars = 0
  $('logNamespace').textContent = $('podTitle').textContent = $('find').value = ''
  $('container').replaceChildren()
  canvas.replaceChildren()
  document.querySelector('tr.selected')?.classList.remove('selected')
}
$('closeLog').onclick = closeLogs
document.addEventListener('keydown',event => {
  if (event.key === 'Escape' && !dock.hidden && !$('details').open &&
      !$('picker').matches(':popover-open') && !event.target.matches('input,select')) {
    if (main.classList.contains('expanded')) expand(false)
    else closeLogs()
  }
})
export function active(row) { return pod?.name === row.name && pod?.namespace === row.namespace }
function containerLabel(c) {
  return c.name + (c.type === 'init' ? t(' · 初始化', ' · Init') : '')
}
onLanguageChange(() => {
  updateDarkTitle()
  updateExpandTitle()
  if (!pod) return
  // Leave the stream, viewport and original log text untouched. A redraw would
  // move the reader to the tail and discard any text selection.
  updateBar()
  updateMatches()
  pod.containers.forEach((c, i) => {
    if (c.type === 'init') $('container').options[i].text = containerLabel(c)
  })
})
export function openLogs(cluster, row, container) {
  pod = row; context = cluster
  updateDarkTitle()
  updateExpandTitle()
  $('container').replaceChildren(...pod.containers.map(c => new Option(containerLabel(c), c.name)))
  $('container').value = container || pod.containers.find(c => c.type === 'app')?.name || pod.containers[0]?.name || ''
  $('logNamespace').textContent = $('logNamespace').title = pod.namespace
  $('podTitle').textContent = pod.name
  $('podTitle').title = cluster + ' / ' + pod.namespace + ' / ' + pod.name
  $('previous').checked = false
  $('find').value = query = ''
  dock.hidden = false
  restart()
}
