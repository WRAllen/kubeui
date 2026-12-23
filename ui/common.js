import { t, onLanguageChange } from './i18n.js'

export const $ = id => document.getElementById(id)
export const searchTerm = input => input.value.trim().toLowerCase()
const paths = {
  cube: 'M12 2 21 7v10l-9 5-9-5V7z M3 7l9 5 9-5M12 12v10',
  layers: 'm12 3 10 5-10 5L2 8z M2 12l10 5 10-5 M2 16l10 5 10-5',
  server: 'M4 3h16q2 0 2 2v4q0 2-2 2H4q-2 0-2-2V5q0-2 2-2Zm0 10h16q2 0 2 2v4q0 2-2 2H4q-2 0-2-2v-4q0-2 2-2ZM6 7h1M6 17h1',
  down:'m6 9 6 6 6-6', refresh:'M21 3v6h-6M3 21v-6h6M21 9a9.5 9.5 0 0 0-17.9-.5M3 15a9.5 9.5 0 0 0 17.9.5',
  search:'M17.5 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0z M16 16l5.5 5.5',
  shield:'M12 2 3.5 5v6q0 7.4 8.5 11 8.5-3.6 8.5-11V5z M8.5 11.5 11 14l5-5',
  globe:'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM3 12h18M12 3c-5 5-5 13 0 18 5-5 5-13 0-18Z',
  logs:'M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2Z M7 9l3 3-3 3M13 15h4',
  events:'M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9ZM10 21a2 2 0 0 0 4 0',
  clock:'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 7v5l3 2',
  history:'M3 4v5h5M3.5 9a9 9 0 1 1 0 6M12 7v5l3 2',
  wrap:'M3 5h18M3 11h13.5a3.5 3.5 0 0 1 0 7H12m3-3-3 3 3 3M3 18h4',
  moon:'M20.9 13.6A9 9 0 0 1 10.4 3.1a9 9 0 1 0 10.5 10.5Z',
  copy:'M9 8h10q2 0 2 2v9q0 2-2 2H9q-2 0-2-2v-9q0-2 2-2Z M16 5q0-2-2-2H5q-2 0-2 2v9q0 2 2 2',
  expand:'M14 3h7v7M21 3l-7 7M10 21H3v-7M3 21l7-7',
  contract:'M21 10h-7V3M14 10l7-7M3 14h7v7M10 14l-7 7',
  pause:'M8 5v14M16 5v14', play:'M6 4v16l13-8z', close:'m5 5 14 14M5 19 19 5',
  folder:'M2 6q0-2 2-2h5l3 3h8q2 0 2 2v9q0 2-2 2H4q-2 0-2-2Z',
  check:'m4 12 5 5L20 6', right:'m9 6 6 6-6 6'
}
export function el(tag, text = '', cls = '') {
  const node = document.createElement(tag)
  node.className = cls
  node.textContent = text
  return node
}
export function icon(name) {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  const path = document.createElementNS(ns, 'path')
  path.setAttribute('d', paths[name])
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  svg.append(path)
  return svg
}
document.querySelectorAll('[data-icon]').forEach(i => i.replaceWith(icon(i.dataset.icon)))
let timer
onLanguageChange(() => { $('toast').hidden = true })
export function toast(message) {
  clearTimeout(timer)
  $('toast').textContent = message
  $('toast').hidden = false
  timer = setTimeout(() => $('toast').hidden = true, 2300)
}
export async function copy(text) {
  if (!text) return toast(t('没有可复制的内容', 'Nothing to copy'))
  try {
    await navigator.clipboard.writeText(text)
    toast(t('已复制到剪贴板', 'Copied to clipboard'))
  } catch { toast(t('复制失败，请选中文本后复制', 'Copy failed. Select the text and copy it manually.')) }
}
