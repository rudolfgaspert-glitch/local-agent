// Связь с телефоном через релей (relay/server.mjs): только исходящие запросы, шифрование K (AES-256-GCM).
// Формат конверта — общий модуль relay/public/crypto.js (его же использует PWA).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { seal, open, importKey, b64u } from '../relay/public/crypto.js'
import { redactSecrets } from './secrets.js'

const SEEN_TTL = 7 * 24 * 3600 * 1000
const TS_PAST = 10 * 60 * 1000
const TS_FUTURE = 2 * 60 * 1000
const BACKOFF = [5000, 10000, 30000, 60000]
const NOTE_MAX = 2000

// ---------- тексты уведомлений (ru / en; язык берётся из settings.language) ----------
const NOTICES = {
  ru: {
    accepted: 'Принято',
    queued: 'В очереди ({n})',
    done: 'Готово',
    error: 'Ошибка: {msg}',
    onlyPhoneChat: 'Только чат «Телефон» или новый'
  },
  en: {
    accepted: 'Accepted',
    queued: 'Queued ({n})',
    done: 'Done',
    error: 'Error: {msg}',
    onlyPhoneChat: 'Only the Phone chat or a new one'
  }
}

export function phoneNotice(key, lang, vars = {}) {
  const table = NOTICES[lang === 'ru' ? 'ru' : 'en']
  const tpl = table[key] ?? NOTICES.en[key] ?? key
  return tpl.replace(/\{(\w+)\}/g, (_m, k) => String(vars[k] ?? ''))
}

// ---------- защита от повтора ----------
// seen: { [msgId]: время первого приёма }. Возвращает 'ok' | 'old' | 'future' | 'dup'.
export function checkReplay(seen, msgId, ts, now = Date.now()) {
  const t = Number(ts)
  if (!Number.isFinite(t)) return 'old'
  if (t < now - TS_PAST) return 'old'
  if (t > now + TS_FUTURE) return 'future'
  if (Object.prototype.hasOwnProperty.call(seen, msgId)) return 'dup'
  return 'ok'
}

export function pruneSeen(seen, now = Date.now()) {
  for (const id of Object.keys(seen)) if (!(seen[id] > now - SEEN_TTL)) delete seen[id]
  return seen
}

// ---------- хранилище ключей (DPAPI по умолчанию, в тестах подменяется) ----------
async function defaultStoreFactory() {
  const c = await import('./config.js')
  const file = (name) => path.join(c.keysDir, name + '.key')
  return {
    get: (name) => c.dpapiReadFile(file(name)),
    set: (name, value) => c.dpapiWriteFile(file(name), value),
    dataDir: c.appDataDir
  }
}

const S = {
  opts: null,
  store: null,
  gen: 0,
  abort: null,
  K: null, // Uint8Array
  key: null, // CryptoKey
  token: '',
  connected: false,
  lastOkAt: 0,
  lastError: '',
  fails: 0,
  devices: [],
  seen: null,
  seenFile: '',
  lastStatusJson: '',
  lastStatusAt: 0,
  debounce: null,
  kick: null
}

const logf = (line) => { try { S.opts?.log?.(line) } catch { /* ignore */ } }

async function getStore() {
  if (S.store) return S.store
  S.store = S.opts?.store || (await defaultStoreFactory())
  return S.store
}

function relayBase() {
  return String(S.opts?.relayUrl || '').trim().replace(/\/+$/, '')
}

async function loadK(create) {
  if (S.K) return S.K
  const st = await getStore()
  let enc = await st.get('phone-link')
  if (!enc && create) {
    const K = randomBytes(32)
    enc = b64u.encode(K)
    await st.set('phone-link', enc)
  }
  if (!enc) return null
  const K = b64u.decode(enc)
  if (K.length !== 32) return null
  S.K = K
  S.key = await importKey(K)
  return K
}

async function loadToken() {
  if (S.token) return S.token
  S.token = String((await (await getStore()).get('phone-relay')) || '').trim()
  return S.token
}

export async function savePhoneRelayKey(value) {
  const v = String(value ?? '').trim()
  if (!v) throw new Error('Пустой ключ')
  await (await getStore()).set('phone-relay', v)
  S.token = v
}

export async function hasPhoneRelayKey() {
  try { return Boolean(await loadToken()) } catch { return false }
}

// ---------- HTTP ----------
async function http(method, p, body, { timeoutMs = 15000 } = {}) {
  const base = relayBase()
  if (!base) throw new Error('relay url is not set')
  const token = await loadToken()
  if (!token) throw new Error('relay key is not set')
  const f = S.opts?.fetch || globalThis.fetch
  const signals = [AbortSignal.timeout(timeoutMs)]
  if (S.abort) signals.push(S.abort.signal)
  const r = await f(base + p, {
    method,
    headers: { authorization: 'Bearer ' + token, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.any(signals)
  })
  const text = await r.text()
  let json = null
  try { json = JSON.parse(text) } catch { json = null }
  if (!r.ok) {
    const e = new Error(`relay ${method} ${p.split('?')[0]}: HTTP ${r.status}${json?.code ? ' ' + json.code : ''}`)
    e.status = r.status
    throw e
  }
  return json || {}
}

function markOk() {
  S.connected = true
  S.lastOkAt = Date.now()
  S.lastError = ''
  S.fails = 0
}

function markFail(e) {
  S.connected = false
  S.lastError = String(e?.message || e).slice(0, 200)
  S.fails++
}

const backoffMs = () => BACKOFF[Math.min(Math.max(S.fails, 1), BACKOFF.length) - 1]

// ---------- шифрование исходящих ----------
function redactDeep(v) {
  if (typeof v === 'string') return redactSecrets(v)
  if (Array.isArray(v)) return v.map(redactDeep)
  if (v && typeof v === 'object') {
    const o = {}
    for (const [k, x] of Object.entries(v)) o[k] = redactDeep(x)
    return o
  }
  return v
}

async function sealOut(type, payloadObj) {
  const K = await loadK(false)
  if (!K) throw new Error('phone key is not created yet')
  return seal(S.key, { type, deviceId: 'pc', payloadObj: redactDeep(payloadObj) })
}

// ---------- статус ----------
async function pushStatus(force) {
  if (!S.opts?.getStatus) return
  if (!(await loadK(false))) return
  const st = await S.opts.getStatus()
  const cmp = JSON.stringify({ ...st, at: 0 })
  const stale = Date.now() - S.lastStatusAt >= (S.opts.statusIntervalMs ?? 15000) - 500
  if (!force && cmp === S.lastStatusJson && !stale) return
  const env = await sealOut('status', { v: 1, at: Date.now(), ...st })
  await http('PUT', '/agent/status', env)
  S.lastStatusJson = cmp
  S.lastStatusAt = Date.now()
  markOk()
}

export function statusChanged() {
  if (!S.opts || S.debounce) return
  S.debounce = setTimeout(() => {
    S.debounce = null
    S.kick?.()
  }, S.opts.debounceMs ?? 1000)
  S.debounce.unref?.()
}

function sleep(ms, signal, kickable) {
  return new Promise((resolve) => {
    const t = setTimeout(done, ms)
    t.unref?.()
    function done() { clearTimeout(t); if (kickable && S.kick === done) S.kick = null; resolve() }
    if (kickable) S.kick = done
    signal?.addEventListener('abort', done, { once: true })
  })
}

async function statusLoop(gen, sig) {
  while (S.gen === gen) {
    try {
      await pushStatus(false)
      await sleep(S.opts.statusIntervalMs ?? 15000, sig, true)
    } catch (e) {
      if (S.gen !== gen) return
      markFail(e)
      await sleep(backoffMs(), sig, true)
    }
  }
}

// ---------- входящие ----------
function loadSeen() {
  try {
    const j = JSON.parse(fs.readFileSync(S.seenFile, 'utf8'))
    if (j && typeof j === 'object' && !Array.isArray(j)) return pruneSeen(Object.assign(Object.create(null), j))
  } catch { /* нет файла */ }
  return Object.create(null)
}

function saveSeen() {
  try {
    fs.mkdirSync(path.dirname(S.seenFile), { recursive: true })
    const tmp = S.seenFile + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(pruneSeen(S.seen)), 'utf8')
    fs.renameSync(tmp, S.seenFile)
  } catch (e) {
    logf('phone: не удалось записать phone-seen.json: ' + (e?.message || e))
  }
}

async function handleItem(item) {
  if (!item || item.type !== 'inbox' || typeof item.msgId !== 'string' || !/^[A-Za-z0-9_-]{16,32}$/.test(item.msgId) || !item.deviceId || item.deviceId === 'pc') return
  let msg
  try {
    msg = await open(S.key, item) // AAD и тег проверяются внутри
  } catch {
    logf('phone: сообщение отброшено (не расшифровалось)')
    return
  }
  const verdict = checkReplay(S.seen, item.msgId, item.ts)
  if (verdict !== 'ok') { logf('phone: сообщение отброшено (' + verdict + ')'); return }
  S.seen[item.msgId] = Date.now()
  saveSeen()
  if (!msg || typeof msg !== 'object') return
  try {
    if (msg.type === 'task' && typeof msg.text === 'string' && msg.text.trim()) {
      const chatId = typeof msg.chatId === 'string' && msg.chatId ? msg.chatId : null
      await S.opts.onTask?.({ chatId, text: msg.text.slice(0, 8000), deviceId: item.deviceId, msgId: item.msgId })
    } else if (msg.type === 'answer' && typeof msg.askId === 'string') {
      await S.opts.onAnswer?.({ askId: msg.askId, value: String(msg.value ?? '').slice(0, 2000), deviceId: item.deviceId })
    }
  } catch (e) {
    logf('phone: ошибка обработки сообщения: ' + (e?.message || e))
  }
}

async function inboxLoop(gen, sig) {
  while (S.gen === gen) {
    try {
      if (!(await loadK(false)) || !(await loadToken()) || !relayBase()) { await sleep(5000, sig, false); continue }
      const wait = S.opts.pollWaitSec ?? 25
      const r = await http('GET', `/agent/inbox?wait=${wait}`, undefined, { timeoutMs: (wait + 10) * 1000 })
      markOk()
      const items = Array.isArray(r.items) ? r.items : []
      if (items.length === 0) continue
      for (const it of items) await handleItem(it)
      await http('POST', '/agent/inbox/ack', { ids: items.map((i) => i.id).filter(Boolean) })
    } catch (e) {
      if (S.gen !== gen) return
      markFail(e)
      await sleep(backoffMs(), sig, false)
    }
  }
}

// ---------- публичное API ----------
export function initPhoneLink(opts) {
  stopPhoneLink()
  S.opts = opts || {}
  S.gen++
  S.abort = new AbortController()
  S.K = null
  S.key = null
  S.token = ''
  S.store = S.opts.store || null
  S.fails = 0
  S.lastError = ''
  S.lastStatusJson = ''
  S.lastStatusAt = 0
  const gen = S.gen
  const sig = S.abort.signal
  ;(async () => {
    try {
      const st = await getStore()
      S.seenFile = path.join(S.opts.dataDir || st.dataDir || os.tmpdir(), 'phone-seen.json')
      S.seen = loadSeen()
      await loadK(false)
      await loadToken()
    } catch (e) {
      markFail(e)
    }
    if (S.gen !== gen) return
    S.seen ||= Object.create(null)
    statusLoop(gen, sig).catch(() => {})
    inboxLoop(gen, sig).catch(() => {})
  })()
}

export function stopPhoneLink() {
  S.gen++
  try { S.abort?.abort() } catch { /* ignore */ }
  S.abort = null
  if (S.debounce) { clearTimeout(S.debounce); S.debounce = null }
  S.kick = null
  S.connected = false
}

export function phoneState() {
  return {
    enabled: Boolean(S.abort),
    relayUrl: relayBase(),
    connected: S.connected,
    lastOkAt: S.lastOkAt || null,
    lastError: S.lastError,
    keySet: Boolean(S.K),
    devices: S.devices
  }
}

export async function createPairLink() {
  await loadK(true)
  const r = await http('POST', '/agent/pair-code', {})
  if (!r.code) throw new Error('relay returned no code')
  const url = `${relayBase()}/#pair=${r.code}&k=${b64u.encode(S.K)}&n=${encodeURIComponent(os.hostname())}`
  statusChanged()
  S.kick?.()
  return { url, expiresAt: r.expiresAt }
}

export async function listDevices() {
  const r = await http('GET', '/agent/sessions')
  S.devices = (Array.isArray(r.sessions) ? r.sessions : []).map((s) => ({
    id: s.id, deviceId: s.deviceId, deviceName: s.deviceName, createdAt: s.createdAt, expiresAt: s.expiresAt, lastSeenAt: s.lastSeenAt
  }))
  return S.devices
}

export async function revokeDevice(id) {
  await http('DELETE', '/agent/sessions/' + encodeURIComponent(String(id)))
  S.devices = S.devices.filter((d) => d.id !== id)
}

export async function rotateKey() {
  const st = await getStore()
  const K = randomBytes(32)
  await st.set('phone-link', b64u.encode(K))
  S.K = K
  S.key = await importKey(K)
  S.lastStatusJson = ''
  let list = []
  try { list = await listDevices() } catch (e) { markFail(e) }
  for (const d of list) {
    try { await revokeDevice(d.id) } catch { /* уже отозвано */ }
  }
  S.devices = []
  statusChanged()
}

export async function sendToPhone({ type, chatId, text }) {
  if (type !== 'reply' && type !== 'notice') throw new Error('bad message type')
  const env = await sealOut('outbox', { v: 1, type, chatId: chatId ?? null, text: String(text ?? ''), at: Date.now() })
  await http('POST', '/agent/outbox', env)
  markOk()
}

export async function addNote(text) {
  const t = String(text ?? '').slice(0, NOTE_MAX)
  if (!t.trim()) throw new Error('empty note')
  const env = await sealOut('note', { v: 1, text: t, at: Date.now(), from: 'pc' })
  await http('POST', '/notes', env)
}
