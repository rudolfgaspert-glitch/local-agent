// Языки интерфейса и ответов агента. Словари — static import из src/i18n/<код>.json, поэтому
// esbuild вшивает их в бандл (а сборка SEA — в exe): читать файлы во время работы не нужно.
// Файлы должны иметь одинаковый набор ключей (проверка: node src/i18n/check.mjs).
// Порядок выбора языка: LOCAL_AGENT_LANG > settings.json > 'ru'. applyLanguage вызывается при старте
// и при сохранении настроек.
import ru from './ru.json' with { type: 'json' }
import de from './de.json' with { type: 'json' }
import en from './en.json' with { type: 'json' }
import zh from './zh.json' with { type: 'json' }
import es from './es.json' with { type: 'json' }
import pt from './pt.json' with { type: 'json' }
import it from './it.json' with { type: 'json' }
import fr from './fr.json' with { type: 'json' }
import hi from './hi.json' with { type: 'json' }
import ja from './ja.json' with { type: 'json' }

export const LANGS = ['ru', 'de', 'en', 'zh', 'es', 'pt', 'it', 'fr', 'hi', 'ja']
export const DEFAULT_LANG = 'ru'

const DICTS = { ru, de, en, zh, es, pt, it, fr, hi, ja }

// Строка с подстановкой плейсхолдеров: t('setup.installTitle', { version: '1.0.0' })
function fill(text, vars) {
  return String(text).replace(/\{(\w+)\}/g, (m, name) => (vars && vars[name] != null ? String(vars[name]) : m))
}

function lookup(dict, key) {
  return key.split('.').reduce((acc, part) => (acc && typeof acc === 'object' ? acc[part] : undefined), dict)
}

// Текущий язык. applyLanguage обновляет его при старте и при сохранении настроек.
let current = DEFAULT_LANG

export function applyLanguage(saved) {
  const fromEnv = String(process.env.LOCAL_AGENT_LANG || '').trim().toLowerCase()
  const fromFile = saved && typeof saved === 'object' ? String(saved.language || '').trim().toLowerCase() : ''
  current = LANGS.includes(fromEnv) ? fromEnv : LANGS.includes(fromFile) ? fromFile : DEFAULT_LANG
  return current
}

export function currentLang() {
  return current
}

// Строка интерфейса или промпта. Пропущенный ключ возвращается как есть — сразу видно, где нет перевода.
export function t(key, vars) {
  const value = lookup(DICTS[current], key) ?? lookup(DICTS[DEFAULT_LANG], key)
  return value == null ? key : fill(value, vars)
}

// Название языка для строки «Отвечай на <языке>» в системном промпте (на языке самого промпта).
export function languageName(code, uiLang) {
  const dict = lookup(DICTS[uiLang || current] || DICTS[DEFAULT_LANG], 'prompt.languageNames') || {}
  return dict[code] || code
}

// Плоский словарь { 'ui.save': 'Сохранить', ... } — его получает браузер (__I18N__ и /api/i18n).
export function dict(code) {
  const out = {}
  const walk = (node, prefix) => {
    for (const [k, v] of Object.entries(node || {})) {
      const next = prefix ? prefix + '.' + k : k
      if (v && typeof v === 'object') walk(v, next)
      else out[next] = v
    }
  }
  walk(DICTS[LANGS.includes(code) ? code : DEFAULT_LANG], '')
  return out
}

// Плоский список ключей языка — для скрипта сравнения наборов ключей.
export function keySet(code) {
  const out = []
  const walk = (node, prefix) => {
    for (const [k, v] of Object.entries(node || {})) {
      const next = prefix ? prefix + '.' + k : k
      if (v && typeof v === 'object') walk(v, next)
      else out.push(next)
    }
  }
  walk(DICTS[LANGS.includes(code) ? code : DEFAULT_LANG], '')
  return out.sort()
}