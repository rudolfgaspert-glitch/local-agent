import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { profile, expandEnv } from './profile.js'
import { LANGS, DEFAULT_LANG, applyLanguage } from './i18n/index.js'

const appData = path.join(process.env.LOCALAPPDATA || process.env.TEMP || '.', 'local-agent')
export const appDataDir = appData
export const settingsFile = path.join(appData, 'settings.json')
export const apiKeyFile = path.join(appData, 'api.key')
export const keysDir = path.join(appData, 'keys')

// Встроенные навыки лежат рядом с exe (<папка exe>\skills); добавляются к путям профиля, только если папка есть.
function withExeSkills(dirs) {
  const list = Array.isArray(dirs) ? [...dirs] : []
  try {
    const dir = path.join(path.dirname(process.execPath), 'skills')
    if (fs.existsSync(dir) && !list.some((d) => String(d).toLowerCase() === dir.toLowerCase())) list.push(dir)
  } catch { /* нет доступа */ }
  return list
}

export const defaults = {
  baseUrl: profile.baseUrl,
  model: profile.model,
  sshHosts: profile.sshHosts,
  winHosts: normalizeWinHosts(profile.winHosts),
  sshUser: profile.sshUser,
  sshKey: profile.sshKey,
  networkHint: profile.networkHint,
  skillDirs: withExeSkills(profile.skillDirs).concat(path.join(appData, 'skills'))
}

export const config = {
  baseUrl: defaults.baseUrl,
  model: defaults.model,
  apiKey: process.env.LOCAL_AGENT_API_KEY || '',
  keyFile: process.env.LOCAL_AGENT_KEY_FILE || path.join(process.env.USERPROFILE || '', '.local-agent.key'),
  maxIterations: 40,
  maxOutputChars: 4000,
  commandTimeoutMs: 120000,
  llmFirstChunkMs: 120000,
  llmIdleMs: 300000,
  turnIdleMs: 330000,
  maxOutputTokens: 16384,
  sshHosts: defaults.sshHosts,
  winHosts: defaults.winHosts,
  sshUser: defaults.sshUser,
  sshKey: defaults.sshKey,
  networkHint: defaults.networkHint,
  // Папки навыков (строки, переменные раскрываются при сканировании) и имена выключенных навыков.
  skillDirs: defaults.skillDirs,
  disabledSkills: [],
  memoryFile: path.join(appData, 'memory.md'),
  // Задаются в Настройках и в мастере установки; пусто = значение по умолчанию из src/i18n/<язык>.json
  // (встроенный промпт, правила выбора инструментов, образцы поведения).
  systemPrompt: '',
  toolRules: '',
  behaviourExamples: '',
  language: DEFAULT_LANG,
  // Подключения (список) и id активного подключения; заполняются из settings.json в applyConnection.
  connections: [],
  activeConnection: ''
}

// Нормализация адреса: пробелы, хвостовые слэши и суффикс /v1 убираются.
export function normalizeBaseUrl(u) {
  let s = String(u ?? '').trim().replace(/\/+$/, '')
  s = s.replace(/\/v1$/i, '').replace(/\/+$/, '')
  return s
}

function hostOf(u) {
  try {
    return new URL(u).hostname || 'Local'
  } catch {
    return 'Local'
  }
}

// Видит ли модель изображения: явный флаг vision, иначе по имени модели (vl / vision).
export function connVision(conn) {
  const o = conn && typeof conn === 'object' ? conn : {}
  if (typeof o.vision === 'boolean') return o.vision
  return /vl|vision/i.test(String(o.model ?? ''))
}

function normalizeConnection(c) {
  const o = c && typeof c === 'object' ? c : {}
  const posInt = (v, def) => {
    const n = Math.floor(Number(v))
    return Number.isFinite(n) && n > 0 ? n : def
  }
  const nonNegInt = (v) => {
    const n = Math.floor(Number(v))
    return Number.isFinite(n) && n >= 0 ? n : 0
  }
  const baseUrl = normalizeBaseUrl(o.baseUrl)
  return {
    id: String(o.id ?? '').trim(),
    name: String(o.name ?? '').trim() || hostOf(baseUrl),
    baseUrl,
    model: String(o.model ?? '').trim(),
    contextTokens: posInt(o.contextTokens, 32768),
    dailyLimit: nonNegInt(o.dailyLimit),
    vision: connVision(o),
    local: o.local === true
  }
}

// Миграция подключений: список из settings.json или одно подключение из старых полей baseUrl/model.
export function migrateConnections(saved) {
  const s = saved && typeof saved === 'object' ? saved : {}
  if (Array.isArray(s.connections) && s.connections.length > 0) {
    const connections = s.connections.map(normalizeConnection).filter((c) => c.baseUrl)
    const ids = connections.map((c) => c.id)
    const activeConnection = ids.includes(s.activeConnection) ? s.activeConnection : (ids[0] || '')
    return { connections, activeConnection, changed: false }
  }
  const baseUrl = normalizeBaseUrl(s.baseUrl || profile.baseUrl)
  if (!baseUrl) return { connections: [], activeConnection: '', changed: false }
  const connection = {
    id: 'c1',
    name: hostOf(baseUrl),
    baseUrl,
    model: s.model || profile.model,
    contextTokens: 32768,
    dailyLimit: baseUrl.startsWith('https://') ? 200 : 0
  }
  connection.vision = connVision(connection)
  return { connections: [connection], activeConnection: 'c1', changed: true }
}

// Порядок: переменная окружения > settings.json > значение по умолчанию.
export function applyConnection(saved) {
  const s = saved && typeof saved === 'object' ? saved : {}
  const pick = (env, val, def) => env || (typeof val === 'string' && val.trim() ? val.trim() : def)
  // Язык применяется первым: строки ниже (и системный промпт) должны быть на выбранном языке.
  config.language = applyLanguage(s)
  const mig = migrateConnections(s)
  config.connections = mig.connections
  config.activeConnection = mig.activeConnection
  // Адрес и модель берутся из активного подключения; если его нет — из старых полей.
  const active = getConnection('')
  config.baseUrl = pick(process.env.LOCAL_AGENT_URL, active ? active.baseUrl : s.baseUrl, defaults.baseUrl).replace(/\/+$/, '')
  config.model = pick(process.env.LOCAL_AGENT_MODEL, active ? active.model : s.model, defaults.model)
  config.sshKey = expandEnv(pick('', s.sshKey, defaults.sshKey))
  config.sshUser = pick('', s.sshUser, defaults.sshUser)
  config.sshHosts = Array.isArray(s.sshHosts) ? normalizeHosts(s.sshHosts) : defaults.sshHosts
  config.winHosts = Array.isArray(s.winHosts) ? normalizeWinHosts(s.winHosts) : defaults.winHosts
  config.networkHint = pick('', s.networkHint, defaults.networkHint)
  applyPrompt(s)
  applySkills(s)
  return config.language
}

// Папки навыков: settings.skillDirs (строка по строке или массив); не задано = умолчание профиля.
export function applySkills(saved) {
  const s = saved && typeof saved === 'object' ? saved : {}
  const dirs = normalizeSkillDirs(s.skillDirs)
  config.skillDirs = dirs.length ? dirs : defaults.skillDirs
  config.disabledSkills = Array.isArray(s.disabledSkills) ? [...new Set(s.disabledSkills.map((x) => String(x).trim()).filter(Boolean))] : []
}

export function normalizeSkillDirs(v) {
  const lines = Array.isArray(v) ? v : typeof v === 'string' ? v.split(/\r?\n/) : []
  return lines.map((x) => String(x).trim()).filter(Boolean)
}

// Системный промпт, правила выбора инструментов и образцы поведения.
// Порядок: переменная окружения > settings.json > пусто (тогда агент берёт значение по умолчанию из i18n).
// Пробелы по краям убираются; образцы хранятся как есть — пробелы в них значимы.
export function applyPrompt(saved) {
  const s = saved && typeof saved === 'object' ? saved : {}
  config.systemPrompt = String(process.env.LOCAL_AGENT_PROMPT || (typeof s.systemPrompt === 'string' ? s.systemPrompt : '') || '').trim()
  config.toolRules = String(process.env.LOCAL_AGENT_TOOL_RULES || (typeof s.toolRules === 'string' ? s.toolRules : '') || '').trim()
  config.behaviourExamples = String(process.env.LOCAL_AGENT_EXAMPLES ?? (typeof s.behaviourExamples === 'string' ? s.behaviourExamples : '') ?? '')
  return { systemPrompt: config.systemPrompt, toolRules: config.toolRules, behaviourExamples: config.behaviourExamples }
}

// Язык интерфейса и ответов агента: env LOCAL_AGENT_LANG > settings.json > 'ru'.
// Обновляет и i18n-модуль, и config.language — иначе /api/prompt и строки интерфейса
// показывают разные языки (мастер установки вызывает эту функцию отдельно от applyConnection).
export function applySavedLanguage(saved) {
  config.language = applyLanguage(saved)
  return config.language
}

export function isLang(code) {
  return LANGS.includes(code)
}

// Список хостов: [{alias, host}]; alias без ведущей точки, пустые строки отбрасываются.
export function normalizeHosts(list) {
  const out = []
  for (const h of Array.isArray(list) ? list : []) {
    const host = String(h?.host ?? '').trim()
    if (!host || /\s/.test(host)) continue
    const alias = String(h?.alias ?? '').trim().replace(/^\./, '') || host
    out.push({ alias, host })
  }
  return out
}

// Windows-хосты: [{alias, host, user, transport, pve?, vmid?}]; невалидные записи отбрасываются.
export function normalizeWinHosts(list) {
  const out = []
  for (const h of Array.isArray(list) ? list : []) {
    const alias = String(h?.alias ?? '').trim()
    const host = String(h?.host ?? '').trim()
    const user = String(h?.user ?? '').trim()
    const transport = h?.transport === undefined || h?.transport === '' ? 'winrm' : String(h.transport).trim()
    if (!/^[a-z0-9_-]{1,28}$/.test(alias) || !host || /\s/.test(host) || !user) continue
    if (transport !== 'winrm' && transport !== 'ssh') continue
    if (out.some((x) => x.alias === alias)) continue
    const entry = { alias, host, user, transport }
    const pve = String(h?.pve ?? '').trim().replace(/^\./, '')
    const vmid = String(h?.vmid ?? '').trim()
    if (/^[A-Za-z0-9_.-]{1,40}$/.test(pve) && /^\d{1,9}$/.test(vmid)) { entry.pve = pve; entry.vmid = vmid }
    out.push(entry)
  }
  return out
}

// Читает settings.json (BOM в начале отбрасывается). parsed=false, если файл есть, но не разобран.
function readSettingsState() {
  let raw
  try {
    raw = fs.readFileSync(settingsFile, 'utf8')
  } catch {
    return { data: {}, exists: false, parsed: false }
  }
  try {
    const data = JSON.parse(raw.replace(/^\uFEFF/, ''))
    return { data: data && typeof data === 'object' ? data : {}, exists: true, parsed: true }
  } catch {
    return { data: {}, exists: true, parsed: false }
  }
}

export function readSavedSettings() {
  return readSettingsState().data
}

// Подключение по id; пустой или неизвестный id = активное подключение; null, если подключений нет.
export function getConnection(id) {
  const list = config.connections || []
  const want = String(id ?? '').trim()
  if (want) {
    const found = list.find((c) => c.id === want)
    if (found) return found
  }
  return list.find((c) => c.id === config.activeConnection) || null
}

export function activeConnection() {
  return getConnection('')
}

// Загрузка при старте: применяем настройки, при миграции дописываем подключения в settings.json,
// api.key копируем в keys\c1.key (сам api.key не трогаем). Ошибки не пробрасываются.
const loadState = readSettingsState()
const savedAtLoad = loadState.data
applyConnection(savedAtLoad)
try {
  const m = migrateConnections(savedAtLoad)
  // Пишем только если файл разобран, либо его нет вовсе; нечитаемый файл не перезаписываем.
  const mayWrite = loadState.parsed || (!loadState.exists && m.connections.length > 0)
  if (m.changed && mayWrite) {
    fs.mkdirSync(appData, { recursive: true })
    const next = { ...savedAtLoad, connections: m.connections, activeConnection: m.activeConnection }
    fs.writeFileSync(settingsFile, JSON.stringify(next, null, 2), 'utf8')
  }
} catch {
  // не удалось записать миграцию — работаем в памяти
}
try {
  const c1Key = path.join(keysDir, 'c1.key')
  if (fs.existsSync(apiKeyFile) && !fs.existsSync(c1Key)) {
    fs.mkdirSync(keysDir, { recursive: true })
    fs.copyFileSync(apiKeyFile, c1Key)
  }
} catch {
  // копирование ключа не удалось — старый api.key остаётся на месте
}

// ---------- ключ API: DPAPI через скрытый PowerShell, значение только через stdin ----------
export function runPs(script, input) {
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    })
    let out = ''
    let err = ''
    const timer = setTimeout(() => { child.kill(); reject(new Error('PowerShell: таймаут')) }, 20000)
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { err += d })
    child.on('error', (e) => { clearTimeout(timer); reject(e) })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve(out.trim())
      else reject(new Error('PowerShell завершился с кодом ' + code + (err ? ': ' + err.trim().slice(0, 200) : '')))
    })
    child.stdin.on('error', () => {})
    child.stdin.end(input)
  })
}

export const PS_PROTECT = '$k=[Console]::In.ReadToEnd().Trim(); ConvertTo-SecureString $k -AsPlainText -Force | ConvertFrom-SecureString'
export const PS_UNPROTECT = '$e=[Console]::In.ReadToEnd().Trim(); $s=ConvertTo-SecureString $e; $b=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($s); try { [Console]::Out.Write([Runtime.InteropServices.Marshal]::PtrToStringBSTR($b)) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }'

// Общие помощники DPAPI для произвольных файлов (секреты, ключи связи с телефоном).
export async function dpapiWriteFile(file, value) {
  const v = String(value ?? '')
  if (!v) throw new Error('Пустое значение')
  const encrypted = await runPs(PS_PROTECT, v)
  if (!encrypted) throw new Error('Не удалось зашифровать значение')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, encrypted, 'utf8')
}

export async function dpapiReadFile(file) {
  try {
    if (!fs.existsSync(file)) return ''
    return await runPs(PS_UNPROTECT, fs.readFileSync(file, 'utf8'))
  } catch {
    return ''
  }
}

const CONN_ID_RE = /^[a-z0-9_-]{1,32}$/i
const connKeyCache = new Map()

function checkConnId(id) {
  const value = String(id ?? '')
  if (!CONN_ID_RE.test(value)) throw new Error('Некорректный id подключения')
  return value
}

function connKeyFile(id) {
  return path.join(keysDir, checkConnId(id) + '.key')
}

export async function saveConnKey(id, key) {
  const connId = checkConnId(id)
  const value = String(key ?? '').trim()
  if (!value) throw new Error('Пустой ключ')
  const encrypted = await runPs(PS_PROTECT, value)
  if (!encrypted) throw new Error('Не удалось зашифровать ключ')
  fs.mkdirSync(keysDir, { recursive: true })
  fs.writeFileSync(connKeyFile(connId), encrypted, 'utf8')
  connKeyCache.set(connId, value)
}

// ---------- пароли Windows-хостов (remote_ps): keys\win-<alias>.key, DPAPI ----------
const WIN_ALIAS_RE = /^[a-z0-9_-]{1,28}$/
// Пароли без Trim и без зависимости от кодовой страницы консоли: туда и обратно идёт base64 от UTF-8.
const PS_PROTECT_WIN = '$b=[Console]::In.ReadToEnd().Trim(); $p=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b)); ConvertTo-SecureString $p -AsPlainText -Force | ConvertFrom-SecureString'
const PS_UNPROTECT_WIN = '$e=[Console]::In.ReadToEnd().Trim(); $s=ConvertTo-SecureString $e; $b=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($s); try { $p=[Runtime.InteropServices.Marshal]::PtrToStringBSTR($b) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }; [Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($p)))'

function winPassFile(alias) {
  const a = String(alias ?? '')
  if (!WIN_ALIAS_RE.test(a)) throw new Error('Некорректный alias Windows-хоста')
  return path.join(keysDir, 'win-' + a + '.key')
}

export async function saveWinPass(alias, password) {
  const file = winPassFile(alias)
  if (!config.winHosts.some((h) => h.alias === alias)) throw new Error('Windows-хост не найден в настройках')
  const value = String(password ?? '')
  if (!value) throw new Error('Пустой пароль')
  const encrypted = await runPs(PS_PROTECT_WIN, Buffer.from(value, 'utf8').toString('base64'))
  if (!encrypted) throw new Error('Не удалось зашифровать пароль')
  fs.mkdirSync(keysDir, { recursive: true })
  fs.writeFileSync(file, encrypted, 'utf8')
}

export function hasWinPass(alias) {
  try {
    return fs.existsSync(winPassFile(alias))
  } catch {
    return false
  }
}

export async function getWinPass(alias) {
  try {
    const file = winPassFile(alias)
    if (!fs.existsSync(file)) return ''
    const b64 = await runPs(PS_UNPROTECT_WIN, fs.readFileSync(file, 'utf8'))
    return Buffer.from(b64, 'base64').toString('utf8')
  } catch {
    return ''
  }
}

export async function saveApiKey(key) {
  const value = String(key ?? '').trim()
  if (!value) throw new Error('Пустой ключ')
  const encrypted = await runPs(PS_PROTECT, value)
  if (!encrypted) throw new Error('Не удалось зашифровать ключ')
  fs.mkdirSync(appData, { recursive: true })
  fs.writeFileSync(apiKeyFile, encrypted, 'utf8')
  const active = activeConnection()
  if (active) {
    fs.mkdirSync(keysDir, { recursive: true })
    fs.writeFileSync(connKeyFile(active.id), encrypted, 'utf8')
    connKeyCache.set(active.id, value)
  }
}

async function readStoredKey() {
  if (fs.existsSync(apiKeyFile)) {
    try {
      const value = await runPs(PS_UNPROTECT, fs.readFileSync(apiKeyFile, 'utf8'))
      if (value) return value
    } catch {
      // повреждённый файл или другой пользователь — ищем дальше
    }
  }
  if (fs.existsSync(config.keyFile)) {
    const value = fs.readFileSync(config.keyFile, 'utf8').trim()
    if (value) return value
  }
  return ''
}

export async function getConnKey(id) {
  const conn = getConnection(id)
  if (!conn) return config.apiKey || await readStoredKey()
  const isActive = activeConnection()?.id === conn.id
  if (isActive && config.apiKey) return config.apiKey
  if (connKeyCache.has(conn.id)) return connKeyCache.get(conn.id)
  const file = connKeyFile(conn.id)
  if (fs.existsSync(file)) {
    try {
      const value = await runPs(PS_UNPROTECT, fs.readFileSync(file, 'utf8'))
      if (value) { connKeyCache.set(conn.id, value); return value }
    } catch {
      // повреждённый файл — пробуем запасной источник для активного подключения
    }
  }
  if (isActive) {
    const value = await readStoredKey()
    if (value) connKeyCache.set(conn.id, value)
    return value
  }
  return ''
}

export async function hasConnKey(id) {
  return Boolean(await getConnKey(id))
}

export function deleteConnKey(id) {
  const connId = checkConnId(id)
  connKeyCache.delete(connId)
  const file = connKeyFile(connId)
  if (fs.existsSync(file)) fs.rmSync(file)
}

export async function hasApiKey() {
  return hasConnKey('')
}

export async function getApiKey() {
  return getConnKey('')
}
