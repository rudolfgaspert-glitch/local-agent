// Хранилище секретов (DPAPI, keys\secrets\<имя>.key) и замена значений на выходе.
// config.js подключается лениво: юнит-тесты redactSecrets не трогают настройки пользователя.
import fs from 'node:fs'
import path from 'node:path'

const NAME_RE = /^[a-z0-9_-]{1,40}$/
const MIN_LEN = 6

let cfgPromise = null
const cfg = () => (cfgPromise ||= import('./config.js'))

const values = new Map() // имя секрета -> значение (только секреты хранилища)
let cached = [] // все значения для замены, длинные первыми

function checkName(name) {
  const n = String(name ?? '')
  if (!NAME_RE.test(n)) throw new Error('Некорректное имя секрета (a-z, 0-9, _ и -, до 40 символов)')
  return n
}

async function secretsDir() {
  const { keysDir } = await cfg()
  return path.join(keysDir, 'secrets')
}

export async function saveSecret(name, value) {
  const n = checkName(name)
  const v = String(value ?? '')
  if (!v.trim()) throw new Error('Пустое значение')
  const { dpapiWriteFile } = await cfg()
  await dpapiWriteFile(path.join(await secretsDir(), n + '.key'), v)
  await refreshSecretCache()
}

export async function deleteSecret(name) {
  const n = checkName(name)
  const file = path.join(await secretsDir(), n + '.key')
  if (fs.existsSync(file)) fs.rmSync(file)
  await refreshSecretCache()
}

export async function listSecrets() {
  try {
    return fs.readdirSync(await secretsDir())
      .filter((f) => f.endsWith('.key') && NAME_RE.test(f.slice(0, -4)))
      .map((f) => f.slice(0, -4))
      .sort()
  } catch {
    return []
  }
}

export async function getSecret(name) {
  const n = checkName(name)
  const { dpapiReadFile } = await cfg()
  return dpapiReadFile(path.join(await secretsDir(), n + '.key'))
}

function setCache(list) {
  cached = [...new Set(list.filter((v) => typeof v === 'string' && v.length >= MIN_LEN))].sort((a, b) => b.length - a.length)
}

// Для тестов: подменить кэш значений без DPAPI.
export function _setSecretCacheForTests(list) {
  setCache(list)
}

// Загружает значения секретов, ключи подключений, пароли Windows и API-ключ в кэш в памяти.
export async function refreshSecretCache() {
  const all = []
  try {
    const c = await cfg()
    values.clear()
    for (const n of await listSecrets()) {
      const v = await getSecret(n)
      if (v) { values.set(n, v); all.push(v) }
    }
    for (const conn of c.config.connections || []) {
      try { all.push(await c.getConnKey(conn.id)) } catch { /* нет ключа */ }
    }
    for (const h of c.config.winHosts || []) {
      try { all.push(await c.getWinPass(h.alias)) } catch { /* нет пароля */ }
    }
    try { all.push(await c.getApiKey()) } catch { /* нет ключа */ }
  } catch {
    // кэш остаётся прежним, если конфигурация недоступна
    return
  }
  setCache(all)
}

export function redactSecrets(text) {
  let s = typeof text === 'string' ? text : String(text ?? '')
  for (const v of cached) {
    if (s.includes(v)) s = s.split(v).join('***')
  }
  return s
}

// {{secret:имя}} -> значение. Неизвестное имя — ошибка.
export async function substituteSecrets(str) {
  const s = String(str ?? '')
  const re = /\{\{secret:([^}]*)\}\}/g
  const names = new Set()
  for (const m of s.matchAll(re)) names.add(m[1].trim())
  if (names.size === 0) return s
  const got = new Map()
  for (const n of names) {
    let v = ''
    try { v = await getSecret(n) } catch { v = '' }
    if (!v) throw new Error('Неизвестный секрет: ' + n)
    got.set(n, v)
  }
  return s.replace(re, (_m, n) => got.get(n.trim()))
}
