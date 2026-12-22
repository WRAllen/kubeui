import { englishErrors } from './errors.js'

let current = await window.kube.getLanguage().catch(() => 'zh-CN')
export const language = () => current
export const t = (zh, en) => current === 'en' ? en : zh
export const translateError = message => t(message, englishErrors.get(message) || message)

const listeners = new Set()
export function onLanguageChange(fn) { listeners.add(fn) }

// Bind only the app's static labels. Names, Kubernetes labels and log data
// received after startup must never be passed through a translation table.
const bindings = []
for (const [attribute, property] of [
  ['data-en', 'textContent'], ['data-en-title', 'title'],
  ['data-en-aria', 'ariaLabel'], ['data-en-placeholder', 'placeholder']
]) {
  for (const element of document.querySelectorAll('[' + attribute + ']')) {
    const zh = element[property], en = element.getAttribute(attribute)
    bindings.push(() => { element[property] = t(zh, en) })
  }
}

export function applyLanguage(next) {
  current = next === 'en' ? 'en' : 'zh-CN'
  document.documentElement.lang = current
  document.getElementById('language').value = current
  for (const apply of bindings) apply()
  for (const render of listeners) render()
}
applyLanguage(current)
