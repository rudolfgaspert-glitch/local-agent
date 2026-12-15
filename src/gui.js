#!/usr/bin/env node
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { resolveTrayIcon, startTray } from './tray.js'
import { profile } from './profile.js'
import { config, applyConnection, applyPrompt, normalizeSkillDirs, normalizeHosts, normalizeWinHosts, saveWinPass, hasWinPass,settingsFile, saveApiKey, getApiKey, hasApiKey, isLang, normalizeBaseUrl, getConnection, connVision, saveConnKey, getConnKey, hasConnKey, deleteConnKey, appDataDir } from './config.js'
import { scanSkills } from './skills.js'
import { usageToday } from './llm.js'
import { LANGS, DEFAULT_LANG, t, dict } from './i18n/index.js'
import { runSetup, detectSetupMode } from './setup.js'
import { findAppBrowser, openAppWindow } from './browser.js'
import { runAgentTurn, defaultToolRules } from './agent.js'
import { decide } from './policy.js'
import { listJobs, jobStatus, stopJob, killAllJobs, removeJob, clearFinishedJobs, turnContext } from './jobs.js'
import { initWorkers, resetReviews, createWorker, listWorkers, getWorker, sendMessage, stopWorker, resumeWorker, resumeAllOnStart, activeCount, hideWorker, archiveFinishedWorkers, startArchiveTimer, computeChatCounts, buildAttentionAll, workersDueForCheck, markChecked, workerLog, acceptWorker, listMorning, resolveMorning, resolveWorkerConnection, REVIEW_MARK, shouldStartReview, reviewBlockReason, reviewStopReason, applyRoundResult, buildReviewPrompt, newSeries, addProposal, addDeferred, normTitle } from './workers.js'
import { newChat, saveChat, loadChat, listChats, trashChat } from './chats.js'
import { logTurn } from './memcenter.js'
import { saveSecret, deleteSecret, listSecrets, refreshSecretCache } from './secrets.js'
import { qrSvg } from './qr.js'
import { phoneNotice } from './phonelink.js'
import { redactSecrets } from './secrets.js'
import { initPhoneLink, stopPhoneLink, phoneState, createPairLink, listDevices, revokeDevice, rotateKey, sendToPhone, statusChanged, savePhoneRelayKey, hasPhoneRelayKey } from './phonelink.js'

const HOST = '127.0.0.1'
const PORT = Number(process.env.LOCAL_AGENT_PORT) || 8777
const URL_BASE = `http://${HOST}:${PORT}`
const ALLOWED_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`])
const ALLOWED_ORIGINS = new Set([`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`])
const NO_WINDOW = process.argv.includes('--no-window')
const TRAY_MODE = process.argv.includes('--tray')
let tray = null
const SETUP_MODE = detectSetupMode()
// В сборке __APP_VERSION__ подставляется строкой.
export const APP_VERSION = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : 'dev'
const RESULT_LIMIT = 2000
const PHONE_WORK = path.join(appDataDir, 'phone-work') // рабочая папка ходов и исполнителей с телефона

// В сборке (build.mjs) __UI_HTML__ подставляется строкой; в dev-режиме читаем файл.
// __LANG_CODE__, __APP_TITLE__ и __I18N__ заменяются на язык, выбранный в настройках.
export function getUiHtml() {
  let html
  if (typeof __UI_HTML__ !== 'undefined') html = __UI_HTML__
  else {
    const here = path.dirname(fileURLToPath(import.meta.url))
    html = fs.readFileSync(path.join(here, 'ui.html'), 'utf8')
  }
  const code = config.language
  const dictJson = JSON.stringify(dict(code)).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
  return html
    .split('__I18N__').join(dictJson)
    .split('__LANG_CODE__').join(code)
    .split('__APP_TITLE__').join(t('meta.title'))
}

// ---------- лог (консоли у exe нет) ----------
const logFile = path.join(process.env.LOCALAPPDATA || process.env.TEMP || '.', 'local-agent', 'gui.log')
function log(line) {
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true })
    try {
      if (fs.statSync(logFile).size > 1024 * 1024) fs.truncateSync(logFile, 0)
    } catch {
      // файла ещё нет
    }
    fs.appendFileSync(logFile, `${new Date().toISOString()} ${line}
`, 'utf8')
  } catch {
    // лог не должен ронять программу
  }
}
process.on('uncaughtException', (err) => log('uncaughtException: ' + (err?.stack || err)))
process.on('unhandledRejection', (err) => log('unhandledRejection: ' + (err?.stack || err)))
// трей должен исчезать при любом штатном завершении (повторный вызов безопасен)
let trayStopped = false
function stopTraySafe() {
  if (trayStopped) return
  trayStopped = true
  try { tray?.stop() } catch { /* ignore */ }
}
process.on('exit', stopTraySafe)
for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK']) {
  process.on(sig, () => { stopTraySafe(); process.exit(0) })
}

// ---------- настройки ----------
const MODES = ['ask_all', 'safe', 'full']
const settingsExisted = fs.existsSync(settingsFile)

function applyNight(next) {
  settings.nightMode = next
  saveSettings()
  try { tray?.setNight(next.enabled === true) } catch { /* трей не должен ронять */ }
}

function saveSettings() {
  try {
    fs.mkdirSync(path.dirname(settingsFile), { recursive: true })
    fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2), 'utf8')
  } catch {
    // не критично
  }
}

const SETTING_KEYS = ['baseUrl', 'model', 'sshKey', 'sshUser', 'phoneRelayUrl']
// Промпт, правила выбора инструментов и образцы поведения: хранятся в settings.json и
// применяются к следующему запросу. Пустое значение = значение по умолчанию из i18n.
const PROMPT_KEYS = ['systemPrompt', 'toolRules', 'behaviourExamples']
// Папки навыков (по строке на путь) и имена выключенных навыков — тоже в settings.json.
const SKILL_KEYS = ['skillDirs', 'disabledSkills']
// Промпт и правила обрезаются по краям; в образцах поведения отступы значимы — там только срезается
// пустая строка в конце файла.
const TRIM_KEYS = ['systemPrompt', 'toolRules']

// Windows-хосты для UI: без паролей, только признак hasPass.
function winHostsView() {
  return config.winHosts.map((h) => ({ ...h, hasPass: hasWinPass(h.alias) }))
}

function loadSettings() {
  let loaded = {}
  try {
    loaded = JSON.parse(fs.readFileSync(settingsFile, 'utf8').replace(/^\uFEFF/, ''))
    if (!loaded || typeof loaded !== 'object') loaded = {}
  } catch {
    loaded = {}
  }
  const result = {
    mode: MODES.includes(loaded.mode) ? loaded.mode : profile.defaultMode,
    allowCommands: Array.isArray(loaded.allowCommands) ? loaded.allowCommands.map(String) : [],
    commandTimeoutSec: Number.isFinite(loaded.commandTimeoutSec) && loaded.commandTimeoutSec > 0 ? Math.min(Math.floor(loaded.commandTimeoutSec), 3600) : 120
  }
  for (const k of SETTING_KEYS) {
    if (typeof loaded[k] === 'string' && loaded[k].trim()) result[k] = loaded[k].trim()
  }
  if (Array.isArray(loaded.sshHosts)) result.sshHosts = normalizeHosts(loaded.sshHosts)
  if (Array.isArray(loaded.winHosts)) result.winHosts = normalizeWinHosts(loaded.winHosts)
  // Язык интерфейса и ответов агента: только из списка поддерживаемых, иначе по умолчанию.
  result.language = LANGS.includes(loaded.language) ? loaded.language : DEFAULT_LANG
  for (const k of PROMPT_KEYS) {
    if (typeof loaded[k] !== 'string') continue
    const v = TRIM_KEYS.includes(k) ? loaded[k].trim() : loaded[k].replace(/\s+$/, '')
    if (v) result[k] = v
  }
  // Остальные ключи (connections, activeConnection, будущие nightMode/foreman/autostart) сохраняются как есть.
  return { ...loaded, ...result }
}

// Встроенные навыки: в сборке вшиты в бандл (__BUILTIN_SKILLS__), в dev читаются из skills\. Пишутся в <appData>\skills.
function installBuiltinSkills() {
  try {
    let skills = {}
    if (typeof __BUILTIN_SKILLS__ !== 'undefined') skills = __BUILTIN_SKILLS__
    else {
      const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'skills')
      for (const d of fs.existsSync(root) ? fs.readdirSync(root) : []) {
        const f = path.join(root, d, 'SKILL.md')
        if (fs.existsSync(f)) skills[d] = fs.readFileSync(f, 'utf8')
      }
    }
    for (const [name, text] of Object.entries(skills)) {
      if (!/^[\w-]+$/.test(name)) continue
      const file = path.join(appDataDir, 'skills', name, 'SKILL.md')
      let cur = null
      try { cur = fs.readFileSync(file, 'utf8') } catch { /* нет файла */ }
      if (cur === text) continue
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, text, 'utf8')
    }
  } catch (e) {
    log('встроенные навыки: ' + (e?.message || e))
  }
}

const settings = SETUP_MODE ? {} : loadSettings()
if (!SETUP_MODE) {
  installBuiltinSkills()
  if (!settingsExisted) saveSettings()
  config.commandTimeoutMs = settings.commandTimeoutSec * 1000
  // Язык и промпт применяются к текущему процессу: строки интерфейса и messages[0] строятся из них.
  // applyConnection обновляет и config.language, и i18n-модуль сразу (applyPrompt языка не трогает).
  applyConnection(settings)
  applyPrompt(settings)
}

// ---------- состояние ----------
let chat = SETUP_MODE ? null : openInitialChat()
let history = chat ? chat.history : []

function openInitialChat() {
  const list = listChats()
  if (list.length > 0) {
    try {
      const loaded = loadChat(list[0].id)
      if (loaded.cwd && fs.existsSync(loaded.cwd)) process.chdir(loaded.cwd)
      if (!Array.isArray(loaded.history)) loaded.history = []
      return loaded
    } catch {
      // падаем на новый чат
    }
  }
  return newChat(process.cwd())
}

function switchTo(next) {
  endSeries('chat switched')
  chat = next
  history = chat.history
  if (chat.cwd && fs.existsSync(chat.cwd)) {
    try {
      process.chdir(chat.cwd)
    } catch {
      // оставляем текущую папку
    }
  }
  chat.cwd = process.cwd()
  if (!Array.isArray(chat.pendingReports)) chat.pendingReports = []
  setTimeout(deliverPending, 300) // отчёты, ждавшие этот чат
  if (checkWaiting.has(chat.id)) setTimeout(() => { try { checkWorkersTick() } catch { /* ignore */ } }, 500)
}

function persist() {
  chat.cwd = process.cwd()
  try {
    saveChat(chat)
  } catch (err) {
    log('Не удалось сохранить чат: ' + (err?.message || err))
  }
}
let busy = false
let abortController = null
const pendingApprovals = new Map() // id -> resolve (запросы чата; их сбрасывает Стоп)
const workerApprovals = new Map() // id -> resolve (запросы исполнителей; Стоп чата их не трогает)
const pendingAnswers = new Map() // id -> resolve
const clients = new Set()
let everConnected = false
let noClientsSince = null
const startedAt = Date.now()

function send(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
}

// Текст вопросов и запросов подтверждения для статуса телефона (id -> данные); чистится по живым id в getStatus.
const attentionInfo = new Map()
const PHONE_EVENTS = new Set(['busy', 'ask_user', 'approve_request', 'reply', 'error', 'worker_update', 'morning_update'])

function broadcast(event, data) {
  if (event === 'ask_user' && data?.id) attentionInfo.set(data.id, { chatId: chat?.id || null, question: data.question, options: data.options, allowText: data.allowText })
  if (event === 'approve_request' && data?.id) attentionInfo.set(data.id, { chatId: chat?.id || null, name: data.name, args: data.args, workerId: data.workerId, workerTitle: data.workerTitle })
  for (const res of clients) send(res, event, data)
  if (PHONE_EVENTS.has(event)) statusChanged()
  if (event !== 'chat_state') { try { updateStates() } catch { /* состояние не должно ронять событие */ } }
}

// ---------- состояние чатов (для точек в списке и мигания трея) ----------
// uiFocused: окно в фокусе (POST /api/focus); без SSE-клиентов считается не в фокусе.
let uiFocused = false
const unseen = new Map() // chatId -> 'done' | 'attention': ход закончился, пока не смотрели
const reportChats = new Set() // не текущие чаты с ожидающими отчётами исполнителей
const checkWaiting = new Set() // не текущие чаты, где исполнителям пора на плановую проверку
let lastStates = new Map()
let workerPrev = new Map()
let workerFinishedUnseen = false

function isFocused() { return uiFocused && clients.size > 0 }

// working: текущий чат и busy без ожидающих вопросов/одобрений.
// attention: у текущего чата ждёт approve_request/ask_user, или есть pendingReports, или последний ход кончился ошибкой и не просмотрен.
// done: ход закончился при окне не в фокусе (или чат не текущий); снимается, когда чат текущий и окно в фокусе.
// idle: иначе.
function chatStateOf(id) {
  const cur = chat && chat.id === id
  if (cur && busy) return (pendingApprovals.size > 0 || pendingAnswers.size > 0) ? 'attention' : 'working'
  if (cur ? (Array.isArray(chat.pendingReports) && chat.pendingReports.length > 0) : reportChats.has(id)) return 'attention'
  if (!cur && checkWaiting.has(id)) return 'attention'
  return unseen.get(id) || 'idle'
}

function chatStates() {
  const ids = new Set([...unseen.keys(), ...reportChats, ...checkWaiting])
  if (chat) ids.add(chat.id)
  const out = new Map()
  for (const id of ids) out.set(id, chatStateOf(id))
  return out
}

function updateStates() {
  if (chat && isFocused() && !busy) unseen.delete(chat.id)
  const now = chatStates()
  for (const [id, st] of now) {
    if ((lastStates.get(id) || 'idle') !== st) { for (const res of clients) send(res, 'chat_state', { id, state: st }); statusChanged() }
  }
  for (const [id, st] of lastStates) {
    if (!now.has(id) && st !== 'idle') { for (const res of clients) send(res, 'chat_state', { id, state: 'idle' }); statusChanged() }
  }
  lastStates = now
}

const WORKER_ATTN = ['waiting', 'paused', 'failed']
const WORKER_ENDED = ['done', 'failed', 'stopped']
// needBlink = окно не в фокусе И (чат/исполнитель в attention, или непросмотренный done чата, или исполнитель закончил без пользователя).
function computeNeedBlink() {
  updateStates()
  const focused = isFocused()
  let attn = false
  const next = new Map()
  for (const w of listWorkers()) {
    next.set(w.id, w.status)
    const prev = workerPrev.get(w.id)
    if (!focused && prev && prev !== w.status && WORKER_ENDED.includes(w.status)) workerFinishedUnseen = true
    if (WORKER_ATTN.includes(w.status)) attn = true
  }
  workerPrev = next
  if (focused) { workerFinishedUnseen = false; return false }
  for (const st of lastStates.values()) if (st === 'attention' || st === 'done') attn = true
  return attn || workerFinishedUnseen
}

function setBusy(value) {
  busy = value
  broadcast('busy', value)
  if (!value) { flushEnded(); flushNotes(); setTimeout(deliverPending, 0); setTimeout(phoneDrain, 20) } // отчёты, пришедшие во время хода; очередь заданий с телефона
}

function clip(value) {
  let text
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value)
  } catch {
    text = String(value)
  }
  text = text ?? ''
  return text.length > RESULT_LIMIT ? text.slice(0, RESULT_LIMIT) + '…' : text
}

// Пакетная отправка дельт (раз в ~50 мс)
let deltaBuf = []
let deltaTimer = null
function flushDeltas() {
  if (deltaTimer) { clearTimeout(deltaTimer); deltaTimer = null }
  if (deltaBuf.length === 0) return
  const merged = []
  for (const d of deltaBuf) {
    const last = merged[merged.length - 1]
    if (last && last.type === d.type) last.text += d.text
    else merged.push({ type: d.type, text: d.text })
  }
  deltaBuf = []
  for (const d of merged) broadcast('delta', d)
}
function queueDelta(d) {
  deltaBuf.push(d)
  if (!deltaTimer) deltaTimer = setTimeout(flushDeltas, 50)
}

// ---------- исполнители (субагенты) ----------
const WORKER_TOOLS = [
  { type: 'function', function: { name: 'worker_start', description: 'Start a background worker agent (subagent) with a task. Returns its id.', parameters: { type: 'object', properties: { title: { type: 'string' }, task: { type: 'string', description: 'Full task text for the worker.' }, cwd: { type: 'string', description: 'Working folder (default: current).' }, connectionId: { type: 'string', description: 'Connection id for the worker. Prefer a cheaper/local model than your own.' } }, required: ['title', 'task'] } } },
  { type: 'function', function: { name: 'worker_list', description: 'List workers with status.', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'worker_view', description: 'Show a worker: status, progress, log tail, last messages.', parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } } },
  { type: 'function', function: { name: 'worker_message', description: 'Send a message to a worker.', parameters: { type: 'object', properties: { id: { type: 'string' }, text: { type: 'string' } }, required: ['id', 'text'] } } },
  { type: 'function', function: { name: 'worker_stop', description: 'Stop a worker.', parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } } },
  { type: 'function', function: { name: 'worker_accept', description: 'Accept a worker\'s result: marks the worker done and logs your note. Use only when the work is ready. To return work for fixes, use worker_message instead.', parameters: { type: 'object', properties: { id: { type: 'string' }, note: { type: 'string' } }, required: ['id'] } } }
]

function briefWorker(w) {
  return { id: w.id, title: w.title, status: w.status, cwd: w.cwd, connectionId: w.connectionId, updatedAt: w.updatedAt, summary: w.summary || '' }
}

function messageText(m) {
  if (typeof m.content === 'string') return m.content
  if (Array.isArray(m.content)) return m.content.map((p) => (p && p.type === 'text' ? p.text : '')).join(' ')
  try { return JSON.stringify(m.content ?? '') } catch { return '' }
}

function workerCheckMin() {
  const v = Number(settings.workerCheckMin)
  return Number.isFinite(v) && v >= 0 ? v : 10
}

function workerHint() {
  const cur = getConnection(chat?.connectionId)
  const lines = (config.connections || []).map((c) => `${c.id} — ${c.name} — ${c.model}` + (cur && c.id === cur.id ? ' ' + t('prompt.workerChatMark') : ''))
  const def = (config.connections || []).find((c) => c.id === settings.workerConnectionId)
  const chk = workerCheckMin()
  let out = t('prompt.chatWorkerHint', { checkLine: chk > 0 ? t('prompt.workerCheckOn', { workerCheckMin: chk }) : t('prompt.workerCheckOff') })
  if (lines.length) out += '\n' + t('prompt.workerListHead') + '\n' + lines.join('\n')
  const all = config.connections || []
  const idx = cur ? all.findIndex((c) => c.id === cur.id) : -1
  const below = idx >= 0 ? all[idx + 1] : null
  if (def) out += '\n' + t('prompt.workerDefaultLabel') + ' ' + `${def.id} — ${def.name} — ${def.model}`
  else if (below) out += '\n' + t('prompt.workerNextBelow') + ' ' + `${below.id} — ${below.name} — ${below.model}`
  else out += '\n' + t('prompt.workerDefaultLabel') + ' ' + t('prompt.workerDefaultNone')
  return out
}

async function execWorkerTool(name, args) {
  const a = args && typeof args === 'object' ? args : {}
  const phoneTurn = curTurnMode === 'phone'
  // ход с телефона видит и трогает только исполнителей, созданных в ходах с телефона
  if (phoneTurn && ['worker_view', 'worker_message', 'worker_accept', 'worker_stop'].includes(name)) {
    const pw = getWorker(String(a.id ?? ''), { messages: 0 })
    if (!pw || pw.turnMode !== 'phone') return { error: 'no such worker' }
  }
  if (name === 'worker_start') {
    const task = String(a.task ?? '').trim()
    if (!task) return { error: 'task is empty' }
    const conns = config.connections || []
    const pick = resolveWorkerConnection(a.connectionId, settings.workerConnectionId, conns, getConnection(chat?.connectionId)?.id || '')
    if (pick.ask) {
      return {
        error: 'need_connection',
        hint: t('prompt.workerNeedConn'),
        connections: conns.map((c) => ({ id: c.id, name: c.name, model: c.model, current: c.id === getConnection(chat?.connectionId)?.id }))
      }
    }
    return briefWorker(createWorker({ title: a.title, task, cwd: phoneTurn ? PHONE_WORK : (a.cwd || process.cwd()), connectionId: pick.id || a.connectionId, parentChatId: chat?.id || '', turnMode: curTurnMode }))
  }
  if (name === 'worker_list') return { workers: listWorkers().filter((w) => !phoneTurn || w.turnMode === 'phone').map(briefWorker) }
  const id = String(a.id ?? '')
  if (name === 'worker_view') {
    const w = getWorker(id, { messages: 6 })
    if (!w) return { error: 'no such worker' }
    return {
      ...briefWorker(w),
      progress: String(w.progress || '').slice(0, 1500),
      logTail: (w.logTail || []).slice(-10).map((l) => String(l).slice(0, 200)),
      messages: (w.messages || []).filter((m) => m.role === 'user' || m.role === 'assistant').map((m) => ({ role: m.role, text: messageText(m).slice(0, 400) }))
    }
  }
  if (name === 'worker_message') {
    const w = sendMessage(id, String(a.text ?? ''), 'chat')
    return w ? briefWorker(w) : { error: 'no such worker' }
  }
  if (name === 'worker_accept') {
    const w = acceptWorker(id, String(a.note ?? ''))
    return w ? briefWorker(w) : { error: 'no such worker' }
  }
  if (name === 'worker_stop') {
    const w = stopWorker(id)
    return w ? briefWorker(w) : { error: 'no such worker' }
  }
  return { error: 'unknown tool' }
}

function workerRequestApproval(w, name, args) {
  return new Promise((resolve) => {
    const id = randomUUID()
    workerApprovals.set(id, resolve)
    broadcast('approve_request', { id, name, args, workerId: w.id, workerTitle: w.title })
  })
}

function validHHMM(v) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(v ?? '').trim())
  return Boolean(m) && Number(m[1]) < 24 && Number(m[2]) < 60
}

function nightSettings() {
  const n = settings.nightMode && typeof settings.nightMode === 'object' ? settings.nightMode : {}
  return { enabled: n.enabled === true, from: validHHMM(n.from) ? n.from : '23:00', to: validHHMM(n.to) ? n.to : '07:00' }
}

// ---------- отчёты исполнителей наверх ----------
// Отчёт хранится в chat.pendingReports (переживает перезапуск). Доставка: автоход в текущем чате, когда он свободен.
export const CHECK_MARK = '[check] ' // плановая проверка исполнителя: UI её не рисует
const isAutoMark = (m) => typeof m === 'string' && (m.startsWith(REPORT_MARK) || m.startsWith(CHECK_MARK))
export const REPORT_MARK = '[report] ' // префикс сообщения в истории: UI рисует его как «Отчёт исполнителя»
const waitingReports = new Set() // workerId с недоставленным отчётом (для панели «Задачи»)

function workerWithFlag(w) {
  return w ? { ...w, reportPending: waitingReports.has(w.id) } : w
}

function notifyWorker(id) {
  const w = getWorker(id, { messages: 0 })
  if (w) broadcast('worker_update', workerWithFlag(w))
}

function loadWaitingReports() {
  try {
    for (const c of listChats()) {
      try {
        const loaded = loadChat(c.id)
        for (const r of Array.isArray(loaded.pendingReports) ? loaded.pendingReports : []) waitingReports.add(r.workerId)
        if (Array.isArray(loaded.pendingReports) && loaded.pendingReports.length > 0) reportChats.add(c.id)
      } catch { /* битый чат пропускаем */ }
    }
  } catch { /* нет папки чатов */ }
}

function enqueueReport(parentChatId, report) {
  waitingReports.add(report.workerId)
  if (chat && chat.id === parentChatId) {
    if (!Array.isArray(chat.pendingReports)) chat.pendingReports = []
    chat.pendingReports.push(report)
    persist()
    deliverPending()
  } else {
    // не текущий чат: читаем с диска, правим копию, пишем обратно; текущий объект не трогаем
    try {
      const other = loadChat(parentChatId)
      other.pendingReports = [...(Array.isArray(other.pendingReports) ? other.pendingReports : []), report]
      saveChat(other)
      reportChats.add(parentChatId)
    } catch (err) {
      waitingReports.delete(report.workerId)
      log('Отчёт исполнителя: чат ' + parentChatId + ' недоступен (' + (err?.message || err) + ')')
    }
  }
  notifyWorker(report.workerId)
}

function reportVars(r) {
  return {
    title: r.title, id: r.workerId, summary: r.summary || '—',
    status: t(r.status === 'failed' ? 'worker.statusFailed' : 'worker.statusDone'),
    n: r.reviews || 0, max: r.maxReviews || 0
  }
}

function deliverPending() {
  if (SETUP_MODE || busy || interrupting || !chat) return
  while (Array.isArray(chat.pendingReports) && chat.pendingReports.length > 0) {
    const r = chat.pendingReports.shift()
    if (chat.pendingReports.length === 0) reportChats.delete(chat.id)
    if (!chat.pendingReports.some((x) => x.workerId === r.workerId)) waitingReports.delete(r.workerId)
    const text = t(r.auto === false ? 'worker.reportNoTurn' : 'worker.report', reportVars(r))
    broadcast('report', { text, workerId: r.workerId, title: r.title, status: r.status })
    notifyWorker(r.workerId)
    if (r.auto === false) {
      history.push({ role: 'user', content: REPORT_MARK + text })
      persist()
      continue
    }
    persist() // очередь уже без этого отчёта
    busy = true // занять сразу, до первого await
    startTurn(REPORT_MARK + text)
    return
  }
}

// Плановая проверка исполнителей из чата: автоход в родительском чате, только если приложение свободно.
// Пока чат не открыт, он в checkWaiting (оранжевая точка); связь с моделью проверяется до хода.
let checkInFlight = false
export function checkWorkersTick() {
  if (SETUP_MODE || !chat) return false
  const min = workerCheckMin()
  if (min <= 0) { if (checkWaiting.size) { checkWaiting.clear(); updateStates() } return false }
  const due = workersDueForCheck(min).map((id) => getWorker(id, { messages: 0 })).filter(Boolean)
  // чаты, у которых есть просроченные проверки (кроме текущего)
  const waiting = new Set(due.filter((w) => w.parentChatId && w.parentChatId !== chat.id).map((w) => w.parentChatId))
  let changed = checkWaiting.size !== waiting.size
  for (const id of [...checkWaiting]) if (!waiting.has(id)) checkWaiting.delete(id)
  for (const id of waiting) if (!checkWaiting.has(id)) { checkWaiting.add(id); changed = true }
  if (changed) { try { updateStates() } catch { /* ignore */ } }
  if (busy || checkInFlight) return false
  const w = due.find((x) => x.parentChatId === chat.id)
  if (!w) return false
  checkInFlight = true
  const chatId = chat.id
  const conn = getConnection(chat.connectionId)
  llmHealth(conn).then((state) => {
    if (state === 'down') {
      markChecked(w.id) // повтор через интервал; исполнитель продолжает работать
      workerLog(w.id, t('worker.checkDeferred', { server: conn ? (conn.name || conn.baseUrl) : config.baseUrl }))
      return
    }
    if (busy || !chat || chat.id !== chatId) return // за время проверки связи ход занят или чат сменён: повтор на следующем тике
    markChecked(w.id)
    const view = JSON.stringify({ id: w.id, title: w.title, status: w.status, error: w.error || '', summary: w.summary || '', logTail: (w.logTail || []).slice(-15).map((l) => String(l).slice(0, 300)) })
    const text = t('worker.checkTurn', { id: w.id, title: w.title, view })
    busy = true // занять сразу, до первого await
    startTurn(CHECK_MARK + text)
  }).catch(() => {}).finally(() => { checkInFlight = false })
  return true
}

// ---------- ход агента ----------
let currentTurn = null
let curTurnMode = '' // режим прав текущего хода ('phone' для хода с телефона); settings.mode не меняется
export const STOP_GRACE_MS = 3000

async function startTurn(message, turnOpts = {}) {
  const turn = { settled: false, detached: false }
  // phone: ход с телефона и автоходы (отчёты, проверки) в чате телефона; обычный ввод владельца на ПК — локальный ход
  const turnKindIn = turnOpts.turnMode === 'review' ? 'review' : ''
  const turnMode = turnKindIn === 'review' ? 'review' : (turnOpts.turnMode === 'phone' || (chat.origin === 'phone' && isAutoMark(message))) ? 'phone' : ''
  const turnCwd = turnMode === 'phone' ? PHONE_WORK : process.cwd()
  if (turnMode === 'phone') { try { fs.mkdirSync(PHONE_WORK, { recursive: true }) } catch { /* ignore */ } }
  const phoneChat = turnMode === 'phone' ? chat.id : null
  const turnKind = turnMode === 'review' ? 'review' : turnMode === 'phone' ? 'phone' : isAutoMark(message) ? 'report' : 'owner'
  const isReviewTurn = turnMode === 'review'
  const turnSeries = isReviewTurn ? series : null
  const turnChatId = chat.id
  curTurnMode = turnMode
  currentTurn = turn
  setBusy(true)
  abortController = new AbortController()
  const { signal } = abortController
  const emit = (event, data) => { if (!turn.detached) broadcast(event, data) }
  let turnFailed = false
  try {
    const result = await turnContext.run({ chatId: turnChatId }, () => runAgentTurn(message, history, {
      signal,
      turnMode,
      ...(turnMode === 'phone' ? { cwd: PHONE_WORK } : {}),
      origin: turnOpts.origin || 'local',
      ...(isReviewTurn && turnSeries ? { reviewBackup: turnSeries.backup } : {}),
      conn: getConnection(chat.connectionId),
      onIteration: (i) => { if (turn.detached) return; flushDeltas(); broadcast('iteration', { iteration: i }) },
      onDelta: (d) => { if (!turn.detached && d.type !== 'tool_args') queueDelta(d) },
      systemExtra: isReviewTurn ? '' : workerHint(),
      extraTools: isReviewTurn ? REVIEW_TOOLS : WORKER_TOOLS,
      extraExec: isReviewTurn ? (n, a) => execReviewTool(n, a, turnChatId, turnSeries) : execWorkerTool,
      onWatchdog: () => log('watchdog: ход прерван, нет активности ' + (config.turnIdleMs / 1000) + ' с'),
      onTool: (name, args, id) => {
        if (turn.detached) return
        flushDeltas()
        broadcast('tool', {
          name, args, id,
          auto: decide(name, args, settings.mode, turnCwd, settings.allowCommands, turnMode) === 'allow'
        })
      },
      onToolResult: (name, r, id, shot) => emit('tool_result', { name, id, result: clip(r), ...(shot ? { shot } : {}) }),
      onTodo: (items) => {
        if (turn.detached) return
        chat.todo = items
        broadcast('todo', items)
      },
      askUser: (question, options, allowText) => {
        if (isReviewTurn) return Promise.resolve(deferQuestion(question, options, turnChatId, turnSeries))
        if (signal.aborted || turn.detached) return Promise.resolve({ error: t('ui.stoppingTool') })
        const id = randomUUID()
        return new Promise((resolve) => {
          pendingAnswers.set(id, resolve)
          broadcast('ask_user', { id, question, options, allowText })
        })
      },
      approve: async (name, args) => {
        if (isReviewTurn) {
          if (signal.aborted || turn.detached || series !== turnSeries) return false
          if (decide(name, args, settings.mode, turnCwd, settings.allowCommands, 'review') === 'allow') return true
          if (name === 'ask_user') { deferQuestion(args?.question, args?.options, turnChatId, turnSeries); return 'deferred' }
          const r = addDeferred({ chatId: turnChatId, cwd: turnCwd, tool: name, args })
          if (r.added) turnSeries.deferred += 1
          return 'deferred'
        }
        if (decide(name, args, settings.mode, turnCwd, settings.allowCommands, turnMode) === 'allow') return true
        if (signal.aborted || turn.detached) return false
        const id = randomUUID()
        return new Promise((resolve) => {
          pendingApprovals.set(id, resolve)
          broadcast('approve_request', { id, name, args })
        })
      }
    }))
    if (turn.detached) return
    flushDeltas()
    broadcast('reply', { text: result.text, reasoning: result.reasoning, iterations: result.iterations })
    logTurn('local-agent-' + chat.id, message, result.text)
    if (phoneChat) phoneSend('reply', phoneChat, result.text)
    if (phoneChat) phoneSend('notice', phoneChat, phoneNotice('done', settings.language))
  } catch (err) {
    if (turn.detached) return
    flushDeltas()
    turnFailed = true
    broadcast('error', { message: String(err?.message || err) })
    if (phoneChat) phoneSend('notice', phoneChat, phoneNotice('error', settings.language, { msg: String(err?.message || err).slice(0, 300) }))
  } finally {
    turn.settled = true
    if (!turn.detached) {
      if (turnFailed) unseen.set(chat.id, 'attention')
      else if (!isFocused()) unseen.set(chat.id, 'done')
      try { afterTurn(turnKind, { failed: turnFailed, aborted: signal.aborted, series: turnSeries }) } catch (e) { log('проверка бригадира: ' + (e?.message || e)) }
      persist()
      pendingApprovals.clear()
      resolveAllAnswers()
      abortController = null
      currentTurn = null
      curTurnMode = ''
      setBusy(false)
    }
  }
}

// Принудительно завершить «зависший» ход: его поздние результаты игнорируются.
function forceDetach(turn) {
  if (turn.detached || turn.settled || currentTurn !== turn) return
  turn.detached = true
  log('stop: ход принудительно отсоединён (завис дольше ' + STOP_GRACE_MS / 1000 + ' с)')
  deltaBuf = []
  if (deltaTimer) { clearTimeout(deltaTimer); deltaTimer = null }
  resolveAllApprovals(false)
  resolveAllAnswers()
  // отсоединённый ход продолжит писать в старый массив, который больше никем не используется
  history = chat.history = history.slice()
  history.push({ role: 'assistant', content: t('ui.stopForced') })
  flushEnded()
  persist()
  abortController = null
  currentTurn = null
  curTurnMode = ''
  broadcast('reply', { text: t('ui.stopForced'), reasoning: '', iterations: 0 })
  setBusy(false)
}

function resolveAllApprovals(value) {
  for (const resolve of pendingApprovals.values()) resolve(value)
  pendingApprovals.clear()
}

function resolveAllAnswers() {
  for (const resolve of pendingAnswers.values()) resolve({ error: t('ui.stoppingTool') })
  pendingAnswers.clear()
}


// ---------- проверка бригадира (рычажок «Внимание») ----------
export { REVIEW_MARK, shouldStartReview, reviewBlockReason, reviewStopReason }
const REVIEW_DELAY_MS = 5000
const REVIEW_TRANSIENT = new Set(['workers running', 'reports pending', 'approvals or questions pending', 'phone queue not empty'])
const REVIEW_TOOLS = [
  { type: 'function', function: { name: 'review_propose', description: 'Queue a finding that needs the owner\'s decision (goes to the morning list). Use for anything bigger than a small fix.', parameters: { type: 'object', properties: { title: { type: 'string' }, details: { type: 'string' }, evidence: { type: 'string', description: 'file:line, or a command and its output' } }, required: ['title', 'details', 'evidence'] } } },
  { type: 'function', function: { name: 'review_report', description: 'Mandatory last call of a review round: counts of what this round found, fixed and proposed.', parameters: { type: 'object', properties: { new_findings: { type: 'integer' }, fixed: { type: 'integer' }, proposed: { type: 'integer' }, summary: { type: 'string' } }, required: ['new_findings', 'fixed', 'proposed', 'summary'] } } }
]
let series = null // серия проверки текущего чата (в памяти)
let reviewTimer = null
let interrupting = false
let endedPending = null // серия, закончившаяся во время хода: итог пишется после хода
let pendingNotes = [] // строки в историю текущего чата, пришедшие во время хода
const attentionCache = new Map() // chatId -> уровень для закрытых чатов

const tr = (ru, en) => (config.language === 'ru' ? ru : en)
function attentionBudgetMin() {
  const v = Number(settings.attentionBudgetMin)
  return Number.isFinite(v) && v >= 1 ? v : 120
}
function attentionMaxRounds() {
  const v = Number(settings.attentionMaxRounds)
  return Number.isFinite(v) && v >= 1 ? v : 20
}
function chatLevel(c = chat) {
  return c && (c.attention === 'heightened' || c.attention === 'continuous') ? c.attention : 'normal'
}
function attentionOf(id) {
  if (chat && chat.id === id) return chatLevel()
  if (!attentionCache.has(id)) {
    let lvl = 'normal'
    try { lvl = chatLevel(loadChat(id)) } catch { /* битый чат */ }
    attentionCache.set(id, lvl)
  }
  return attentionCache.get(id)
}
function isReviewRound() { return busy && curTurnMode === 'review' }
function reviewPayload() {
  return { active: Boolean(series), running: isReviewRound(), round: series ? series.rounds : 0, chatId: chat ? chat.id : null }
}
// '' | not_local | phone_chat — почему у чата нельзя включить уровень выше «Обычно»
function attentionBlock(c, cwd) {
  if (!c) return 'not_local'
  if (getConnection(c.connectionId)?.local !== true) return 'not_local'
  if (c.origin === 'phone') return 'phone_chat'
  return ''
}
function attentionBlockText(code) {
  if (code === 'not_local') return tr('Подключение чата не отмечено как местное', 'The chat connection is not marked as local')
  if (code === 'phone_chat') return tr('В чате телефона проверка недоступна', 'Review is not available in the phone chat')
  return ''
}
function reviewInput(kind, extra = {}) {
  return {
    series, turnKind: kind, level: chatLevel(), conn: getConnection(chat.connectionId), chatOrigin: chat.origin, cwd: process.cwd(),
    runningWorkers: listWorkers().filter((w) => w.parentChatId === chat.id && ['running', 'waiting'].includes(w.status)).length,
    pendingReports: Array.isArray(chat.pendingReports) ? chat.pendingReports.length : 0,
    pendingApprovals: pendingApprovals.size, pendingAnswers: pendingAnswers.size,
    phoneQueue: phoneQueue.length + (phoneStarting ? 1 : 0),
    budgetMin: attentionBudgetMin(), maxRounds: attentionMaxRounds(), now: Date.now(), failed: false, aborted: false, ...extra
  }
}
function syncReview() {
  if (!series || !chat) return
  chat.review = { startedAt: new Date(series.startedAt).toISOString(), rounds: series.rounds, idleRounds: series.idleRounds, fixed: series.fixed, proposed: series.proposed, errors: series.errors || 0 }
  broadcast('review_state', reviewPayload())
}
function beginSeries() {
  endSeries('new owner message')
  if (!chat || chatLevel() === 'normal' || attentionBlock(chat, process.cwd())) return
  series = newSeries(chat.id, process.cwd())
  broadcast('review_state', reviewPayload())
}
const REASON_RU = {
  'one round done': 'круг выполнен (усиленный режим)', 'two rounds in a row without findings': '2 круга подряд без находок',
  'time budget exhausted': 'исчерпан бюджет времени', 'round limit reached': 'достигнут лимит кругов', 'two rounds in a row failed': '2 круга подряд с ошибкой',
  stopped: 'остановлено владельцем', 'interrupted': 'круг прерван сообщением владельца', 'new owner message': 'новое сообщение владельца',
  'phone task': 'задание с телефона', 'level changed': 'уровень изменён', 'chat switched': 'переход в другой чат',
  'turn failed': 'ошибка хода', 'turn stopped': 'ход остановлен', 'connection is not local': 'подключение не отмечено как местное',
  'phone chat': 'чат телефона'
}
function postSummary(s, reason) {
  const why = tr(REASON_RU[reason] || reason, reason)
  const text = tr(
    `Проверка завершена: кругов ${s.rounds}, исправлено ${s.fixed}, предложено ${s.proposed} (в «На утро»)${s.deferred ? `, отложено вызовов: ${s.deferred}` : ''}, причина: ${why}`,
    `Review finished: rounds ${s.rounds}, fixed ${s.fixed}, proposed ${s.proposed} (in "Morning")${s.deferred ? `, deferred calls: ${s.deferred}` : ''}, reason: ${why}`)
  chatNote(s.chatId, text, true)
  // сводка относится к чату серии: если он не текущий, chatNote уже записал её на диск и отправил chat_note с chatId
  if (chat && chat.id === s.chatId) broadcast('review_summary', { chatId: s.chatId, text })
  if (settings.phoneLinkEnabled === true && typeof settings.phoneChatId === 'string' && settings.phoneChatId) phoneSend('notice', settings.phoneChatId, redactSecrets(text).slice(0, 500))
}
function flushEnded() {
  if (!endedPending) return
  const e = endedPending
  endedPending = null
  postSummary(e.s, e.reason)
}
// Конец серии: таймер отменяется, идущий круг прерывается, итог (если были круги) пишется в чат.
function endSeries(reason) {
  if (reviewTimer) { clearTimeout(reviewTimer); reviewTimer = null }
  const s = series
  if (!s) return
  series = null
  if (isReviewRound()) {
    if (abortController) abortController.abort()
    resolveAllApprovals(false)
    resolveAllAnswers()
  }
  if (s.rounds > 0) {
    if (busy) endedPending = { s, reason } // итог — после того, как ход допишет историю
    else postSummary(s, reason)
  }
  try { broadcast('review_state', reviewPayload()) } catch { /* ignore */ }
}
async function interruptRound() {
  interrupting = true
  try {
    const turn = currentTurn
    endSeries('interrupted')
    const t0 = Date.now()
    while (busy && Date.now() - t0 < STOP_GRACE_MS) await new Promise((r) => setTimeout(r, 25))
    if (busy && turn && currentTurn === turn) forceDetach(turn)
  } finally { interrupting = false }
}
function scheduleReview() {
  if (reviewTimer) clearTimeout(reviewTimer)
  const id = chat.id
  reviewTimer = setTimeout(() => { reviewTimer = null; try { reviewTick(id) } catch (e) { log('проверка бригадира: ' + (e?.message || e)) } }, REVIEW_DELAY_MS)
  reviewTimer.unref?.()
}
export function reviewTick(chatId) {
  if (SETUP_MODE || !series || !chat || chat.id !== chatId || series.chatId !== chatId) return false
  if (busy || interrupting) return false // другой ход: его конец запланирует проверку заново
  const reason = reviewBlockReason(reviewInput('check'))
  if (reason) { if (!REVIEW_TRANSIENT.has(reason)) endSeries(reason); return false }
  busy = true // занять сразу, до первого await
  series.rounds += 1
  series.cur = { report: null, added: 0 }
  const prompt = buildReviewPrompt({
    round: series.rounds, continuous: chatLevel() === 'continuous', series,
    rejected: Array.isArray(chat.reviewRejected) ? chat.reviewRejected : [],
    proposedTitles: [...new Set([...series.proposedTitles, ...listMorning().filter((m) => m.chatId === chat.id && m.kind === 'proposal').map((m) => m.title)])]
  })
  syncReview()
  broadcast('review_round', { chatId: chat.id, round: series.rounds })
  startTurn(REVIEW_MARK + prompt, { turnMode: 'review' })
  return true
}
// Конец любого хода: учёт круга и планирование следующего (в finally startTurn, только если ход не отсоединён).
function afterTurn(kind, { failed, aborted, series: roundSeries }) {
  flushEnded()
  if (!series || series.chatId !== chat.id) return
  if (kind === 'review') {
    if (roundSeries !== series) return
    if (failed) series.errors = (series.errors || 0) + 1
    applyRoundResult(series, { report: series.cur?.report || null, failed, added: series.cur?.added || 0 })
    syncReview()
  }
  const reason = reviewBlockReason(reviewInput(kind, { failed, aborted }))
  if (reason === '') { scheduleReview(); return }
  if (!REVIEW_TRANSIENT.has(reason) && reason !== 'phone turn') endSeries(reason)
}
function intOf(v) {
  const n = Math.floor(Number(v))
  return Number.isFinite(n) && n > 0 ? Math.min(n, 1000) : 0
}
async function execReviewTool(name, args, turnChatId, turnSeries) {
  const a = args && typeof args === 'object' ? args : {}
  if (!series || series !== turnSeries) return { error: 'review is over' }
  if (name === 'review_propose') {
    const rejected = Array.isArray(chat.reviewRejected) ? chat.reviewRejected : []
    const r = addProposal({ chatId: turnChatId, title: a.title, details: a.details, evidence: a.evidence }, rejected, series.proposedTitles)
    if (!r.added) return { ok: true, skipped: r.reason }
    series.proposed += 1
    series.proposedTitles.push(r.item.title)
    if (series.cur) series.cur.added += 1
    syncReview()
    return { ok: true, queued: 'morning' }
  }
  if (name === 'review_report') {
    const fixedList = Array.isArray(a.fixed) ? a.fixed.map((x) => String(x).slice(0, 200)).slice(0, 50) : []
    if (series.cur) series.cur.report = { new_findings: intOf(a.new_findings), fixed: Array.isArray(a.fixed) ? fixedList.length : intOf(a.fixed), proposed: intOf(a.proposed), fixedList, summary: String(a.summary ?? '').slice(0, 1000) }
    return { ok: true }
  }
  return { error: 'unknown tool' }
}
// Вопрос модели в круге проверки: владельцу — предложение «На утро», модели — ответ «отложено».
function deferQuestion(question, options, turnChatId, turnSeries) {
  const q = String(question ?? '').trim()
  if (series && series === turnSeries && q) {
    const r = addProposal({ chatId: turnChatId, title: q.slice(0, 120), details: q + (Array.isArray(options) && options.length ? '\n' + options.join('\n') : ''), evidence: '' }, chat.reviewRejected || [], series.proposedTitles)
    if (r.added) { series.proposed += 1; series.proposedTitles.push(r.item.title); if (series.cur) series.cur.added += 1 }
  }
  return 'deferred until morning: the owner will decide. Continue without an answer.'
}
// Строка в историю чата (текущий — сразу или после хода; закрытый — через loadChat/saveChat).
function chatNote(chatId, text, program = false) {
  if (chat && chat.id === chatId) {
    if (busy && !program) { pendingNotes.push(text); return }
    history.push({ role: 'assistant', content: text })
    persist()
    return
  }
  try {
    const c = loadChat(chatId)
    if (!Array.isArray(c.history)) c.history = []
    c.history.push({ role: 'assistant', content: text })
    saveChat(c)
  } catch (e) { log('строка в чат ' + chatId + ': ' + (e?.message || e)) }
  broadcast('chat_note', { chatId, text })
}
function flushNotes() {
  if (!pendingNotes.length || !chat) return
  const notes = pendingNotes
  pendingNotes = []
  for (const text of notes) history.push({ role: 'assistant', content: text })
  persist()
  for (const text of notes) broadcast('chat_note', { chatId: chat.id, text })
}
function chatReject(chatId, title) {
  const upd = (c) => { c.reviewRejected = [...(Array.isArray(c.reviewRejected) ? c.reviewRejected : []), String(title)].filter((x, i, a) => a.findIndex((y) => normTitle(y) === normTitle(x)) === i).slice(-200) }
  if (chat && chat.id === chatId) { upd(chat); persist(); return }
  try { const c = loadChat(chatId); upd(c); saveChat(c) } catch (e) { log('отклонённое предложение: чат ' + chatId + ' недоступен') }
}

// ---------- связь с телефоном ----------
let chatListCache = { at: 0, list: [] }
function cachedChats() {
  if (Date.now() - chatListCache.at > 10000) chatListCache = { at: Date.now(), list: listChats().slice(0, 30) }
  return chatListCache.list
}

function clipText(v, n) {
  const s = typeof v === 'string' ? v : JSON.stringify(v ?? '')
  return s.length > n ? s.slice(0, n) + '…' : s
}

function getStatus() {
  const chats = cachedChats().map((c) => ({ id: c.id, title: c.title, state: chatStateOf(c.id) }))
  if (chat && !chats.some((c) => c.id === chat.id)) chats.unshift({ id: chat.id, title: chat.title || '', state: chatStateOf(chat.id) })
  const ws = listWorkers()
  const workers = ws
    .filter((w) => !['done', 'stopped'].includes(w.status))
    .slice(0, 30)
    .map((w) => ({ id: w.id, title: w.title, state: w.status, parentChatId: w.parentChatId || null }))
  const attention = collectAttention(ws)
  return { mode: settings.mode, busy, phoneChatId: typeof settings.phoneChatId === 'string' ? settings.phoneChatId : null, chats, workers, attention }
}

// Всё, что ждёт владельца: вопросы, подтверждения, пункты «На утро» (с chatId чата, у исполнителей — его parentChatId).
function collectAttention(ws) {
  const attention = []
  const live = new Set([...pendingAnswers.keys(), ...pendingApprovals.keys(), ...workerApprovals.keys()])
  for (const id of attentionInfo.keys()) if (!live.has(id)) attentionInfo.delete(id)
  for (const id of pendingAnswers.keys()) {
    const i = attentionInfo.get(id) || {}
    attention.push({ kind: 'ask', id, chatId: i.chatId || null, text: clipText(i.question ?? '', 1000), ...(Array.isArray(i.options) ? { options: i.options.map((o) => clipText(o, 200)).slice(0, 12) } : {}), phoneAllowed: true })
  }
  for (const id of [...pendingApprovals.keys(), ...workerApprovals.keys()]) {
    const i = attentionInfo.get(id) || {}
    const w = i.workerId ? ws.find((x) => x.id === i.workerId) : null
    attention.push({ kind: 'approve', id, chatId: w ? (w.parentChatId || null) : (i.chatId || null), text: clipText(`${i.name || ''} ${typeof i.args === 'string' ? i.args : JSON.stringify(i.args ?? '')}`.trim(), 500), ...(i.workerId ? { workerId: i.workerId } : {}), phoneAllowed: false })
  }
  for (const m of listMorning()) {
    const w = ws.find((x) => x.id === m.workerId)
    const mtext = m.kind === 'proposal' ? String(m.title || '') : `${m.tool || ''} ${typeof m.args === 'string' ? m.args : JSON.stringify(m.args ?? '')}`.trim()
    attention.push({ kind: 'morning', id: m.id, chatId: m.chatId || (w ? (w.parentChatId || null) : null), text: clipText(mtext, 500), phoneAllowed: false })
  }
  return attention
}

// ---------- счётчики чатов и общий список внимания (SSE chat_counts / attention_all) ----------
let lastCounts = new Map() // chatId -> JSON счётчиков
let lastAttentionTotal = -1

function countsInput() {
  const ws = listWorkers()
  return { workers: ws, jobs: listJobs(), attention: collectAttention(ws), now: Date.now() }
}

function countsFor(ids, input = countsInput()) {
  const out = new Map()
  for (const id of ids) out.set(id, computeChatCounts(id, input))
  return out
}

function updateCounts() {
  const input = countsInput()
  const ids = new Set([...cachedChats().map((c) => c.id), ...lastCounts.keys()])
  if (chat) ids.add(chat.id)
  const now = countsFor(ids, input)
  for (const [id, c] of now) {
    const key = JSON.stringify(c)
    const prev = lastCounts.get(id) || JSON.stringify({ working: 0, attention: 0, doneToday: 0 })
    if (key !== prev) for (const res of clients) send(res, 'chat_counts', { id, counts: c })
    lastCounts.set(id, key)
  }
  const total = buildAttentionAll(input).total
  if (total !== lastAttentionTotal) {
    if (lastAttentionTotal !== -1 || total > 0) for (const res of clients) send(res, 'attention_all', { total })
    lastAttentionTotal = total
  }
}

function phoneAnswer(askId, value) {
  const resolve = pendingAnswers.get(askId)
  if (!resolve) return false
  const answer = String(value ?? '').trim().slice(0, 2000)
  if (!answer) return false
  pendingAnswers.delete(askId)
  resolve(answer)
  broadcast('ask_answered', { id: askId, answer, from: 'phone' }) // окно убирает вопрос
  statusChanged()
  return true
}

// ---------- задания с телефона ----------
const PHONE_QUEUE_TTL = 10 * 60 * 1000
const PHONE_QUEUE_MAX = 50
const PHONE_QUEUE_FILE = path.join(appDataDir, 'phone-queue.json')
let phoneQueue = []
let phoneStarting = false
try {
  const q = JSON.parse(fs.readFileSync(PHONE_QUEUE_FILE, 'utf8'))
  if (Array.isArray(q)) phoneQueue = q.filter((x) => x && typeof x.text === 'string').slice(0, 50)
} catch { /* очереди нет */ }

function savePhoneQueue() {
  try {
    fs.mkdirSync(path.dirname(PHONE_QUEUE_FILE), { recursive: true })
    fs.writeFileSync(PHONE_QUEUE_FILE, JSON.stringify(phoneQueue), 'utf8')
  } catch { /* не критично */ }
}

function phoneSend(type, chatId, text) {
  sendToPhone({ type, chatId: chatId ?? null, text }).catch((e) => log('phone: не удалось отправить: ' + (e?.message || e)))
}

function ensurePhoneChat() {
  const id = typeof settings.phoneChatId === 'string' && settings.phoneChatId ? settings.phoneChatId : ''
  if (id && chat && chat.id === id) return chat
  if (id) {
    try {
      const c = loadChat(id)
      if (!Array.isArray(c.history)) c.history = []
      return c
    } catch { /* файла нет: пересоздаём с тем же id */ }
  }
  const c = newChat(process.cwd())
  if (id) c.id = id
  c.title = '📱 Телефон'
  c.origin = 'phone'
  settings.phoneChatId = c.id
  saveSettings()
  return c
}

function phoneRun(msg) {
  endSeries('phone task')
  const target = msg.chatId === null ? newChat(process.cwd()) : ensurePhoneChat()
  target.origin = 'phone'
  try { fs.mkdirSync(PHONE_WORK, { recursive: true }) } catch { /* ignore */ }
  if (!chat || chat.id !== target.id) switchTo(target) // как POST /api/chats/open
  broadcast('chat_opened', { id: chat.id, origin: 'phone' })
  resetReviews(chat.id)
  busy = true // занять сразу, до первого await
  phoneSend('notice', chat.id, phoneNotice('accepted', settings.language))
  startTurn('📱 ' + msg.text, { turnMode: 'phone', origin: 'phone' })
}

function phoneDrain() {
  if (SETUP_MODE || busy || interrupting || phoneStarting || phoneQueue.length === 0) return
  let msg = null
  while (phoneQueue.length > 0 && !msg) {
    const m = phoneQueue.shift()
    if (Date.now() - Number(m.at || 0) <= PHONE_QUEUE_TTL) msg = m // старше 10 мин — отбрасываем
  }
  savePhoneQueue()
  if (!msg) return
  phoneStarting = true
  try { phoneRun(msg) } catch (e) { log('phone: очередь: ' + (e?.message || e)) } finally { phoneStarting = false }
  statusChanged()
}

async function phoneTask(msg) {
  const lang = settings.language
  const pc = typeof settings.phoneChatId === 'string' && settings.phoneChatId ? settings.phoneChatId : null
  if (msg.chatId !== null && msg.chatId !== pc) {
    phoneSend('notice', msg.chatId, phoneNotice('onlyPhoneChat', lang))
    return
  }
  if (busy && isReviewRound()) await interruptRound() // задание с телефона останавливает круг проверки
  if (busy || phoneStarting || phoneQueue.length > 0) {
    if (phoneQueue.length >= PHONE_QUEUE_MAX) { phoneSend('notice', msg.chatId, phoneNotice('error', lang, { msg: 'queue full' })); return }
    phoneQueue.push({ chatId: msg.chatId, text: msg.text, msgId: msg.msgId, at: Date.now() })
    savePhoneQueue()
    phoneSend('notice', msg.chatId, phoneNotice('queued', lang, { n: phoneQueue.length }))
    return
  }
  phoneStarting = true
  try { phoneRun({ chatId: msg.chatId, text: msg.text }) } finally { phoneStarting = false }
}

function phoneApply() {
  if (SETUP_MODE) return
  if (settings.phoneLinkEnabled === true && settings.phoneRelayUrl) {
    try { ensurePhoneChat() } catch { /* чат создастся при первом задании */ }
    setTimeout(phoneDrain, 2000) // очередь, сохранённая до перезапуска
    initPhoneLink({
      relayUrl: settings.phoneRelayUrl,
      getStatus,
      onTask: (msg) => phoneTask(msg),
      onAnswer: (msg) => { phoneAnswer(msg.askId, msg.value) },
      log
    })
  } else stopPhoneLink()
}

function refreshSecrets() {
  refreshSecretCache().catch(() => {})
}

// ---------- HTTP ----------
function json(res, code, data) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(data))
}

const MAX_BODY = 40_000_000 // с запасом под до 6 картинок в data URL
const MAX_IMAGES = 6
const MAX_IMAGE_CHARS = 6_000_000

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY) {
        reject(new Error(t('setup.tooLarge')))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      if (!raw) return resolve({})
      try {
        resolve(JSON.parse(raw))
      } catch {
        reject(new Error(t('setup.badJson')))
      }
    })
    req.on('error', reject)
  })
}

async function llmHealth(conn) {
  try {
    const key = await getConnKey(conn ? conn.id : '')
    const headers = key ? { Authorization: `Bearer ${key}` } : {}
    const response = await fetch(`${conn ? conn.baseUrl : config.baseUrl}/v1/models`, { headers, signal: AbortSignal.timeout(3000) })
    if (response.status === 200) return 'ok'
    if (response.status === 401 || response.status === 403) return 'auth'
    return 'down'
  } catch {
    return 'down'
  }
}

// ---------- подключения ----------
// В settings всегда должен быть список подключений (если миграция не записалась — берём из config).
function ensureConnections() {
  if (!Array.isArray(settings.connections) || settings.connections.length === 0) {
    settings.connections = config.connections.map((c) => ({ ...c }))
    settings.activeConnection = config.activeConnection
  }
}

async function connectionsPayload() {
  const list = []
  for (const c of config.connections) {
    list.push({ ...c, hasKey: await hasConnKey(c.id), usageToday: usageToday(c.id) })
  }
  return { connections: list, activeConnection: config.activeConnection }
}

function hostLabel(base) {
  try { return new URL(base).host } catch { return base }
}

// Проверка подключения: GET <адрес>/v1/models, 5 с. Ключи в ответ не попадают.
async function probeConnection(baseUrl, model, key) {
  const base = normalizeBaseUrl(baseUrl)
  const empty = { ok: false, models: [], modelFound: false, similar: [] }
  if (!/^https?:\/\/\S+$/i.test(base)) return { ...empty, error: t('ui.badUrl') }
  const server = hostLabel(base)
  try {
    const response = await fetch(base + '/v1/models', {
      headers: key ? { Authorization: 'Bearer ' + key } : {},
      signal: AbortSignal.timeout(5000)
    })
    if (response.status === 401 || response.status === 403) return { ...empty, error: t('ui.errKey', { server }) }
    if (response.status === 404) return { ...empty, error: t('ui.errNoApi', { server }) }
    if (!response.ok) return { ...empty, error: t('ui.errServer', { server, status: response.status }) }
    const data = await response.json().catch(() => ({}))
    const entries = Array.isArray(data.data) ? data.data.filter((m) => m && m.id) : []
    const ids = entries.map((m) => String(m.id))
    const want = String(model || '').trim()
    const modelFound = Boolean(want) && ids.includes(want)
    const split = (v) => v.toLowerCase().split(/[\/_:.\-]/).filter((x) => x.length >= 3)
    const tokens = new Set(split(want))
    const others = ids.filter((id) => id !== want)
    const shares = others.filter((id) => split(id).some((x) => tokens.has(x)))
    const rest = others.filter((id) => !shares.includes(id))
    const out = { ok: true, models: ids, modelFound, similar: [...shares, ...rest].slice(0, 20) }
    const entry = entries.find((m) => String(m.id) === want)
    if (entry) {
      for (const k of ['max_model_len', 'context_length', 'context_window']) {
        const n = Math.floor(Number(entry[k]))
        if (Number.isFinite(n) && n > 0) { out.contextTokens = n; break }
      }
    }
    return out
  } catch {
    return { ...empty, error: t('ui.errNoLink', { server }) }
  }
}

async function handle(req, res) {
  if (!ALLOWED_HOSTS.has(String(req.headers.host || '').toLowerCase())) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end(t('ui.forbidden'))
    return
  }
  const origin = req.headers.origin
  if (origin && !ALLOWED_ORIGINS.has(origin)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end(t('ui.forbidden'))
    return
  }

  const url = new URL(req.url, URL_BASE)
  const route = `${req.method} ${url.pathname}`

  try {
    if (url.pathname === '/api/jobs' && req.method === 'GET') return json(res, 200, { jobs: listJobs({ all: url.searchParams.get('all') === '1' }) })
    if (url.pathname === '/api/jobs/clear' && req.method === 'POST') {
      const body = await readBody(req)
      return json(res, 200, clearFinishedJobs(typeof body.chatId === 'string' && body.chatId ? body.chatId : null))
    }
    if (url.pathname === '/api/workers/clear' && req.method === 'POST') {
      const body = await readBody(req)
      return json(res, 200, archiveFinishedWorkers(typeof body.chatId === 'string' && body.chatId ? body.chatId : null))
    }
    if (url.pathname === '/api/attention-all' && req.method === 'GET') return json(res, 200, buildAttentionAll(countsInput()))
    const jm = /^\/api\/jobs\/(\w+)(\/stop|\/remove)?$/.exec(url.pathname)
    if (jm) {
      if (jm[2] === '/remove' && req.method === 'POST') {
        const r = removeJob(jm[1])
        return json(res, r.error ? (r.running ? 409 : 404) : 200, r)
      }
      if (jm[2] === '/stop' && req.method === 'POST') return json(res, 200, await stopJob(jm[1]))
      if (!jm[2] && req.method === 'GET') {
        const st = jobStatus(jm[1])
        return json(res, st.error ? 404 : 200, st)
      }
    }
    const wm = /^\/api\/workers\/(\w+)(?:\/(message|stop|resume|hide))?$/.exec(url.pathname)
    if (wm) {
      const id = wm[1], act = wm[2]
      if (act === 'hide' && req.method === 'POST') {
        const r = hideWorker(id)
        return json(res, r.error ? (r.running ? 409 : 404) : 200, r)
      }
      if (!act && req.method === 'GET') {
        const w = getWorker(id, { messages: Math.min(200, Number(url.searchParams.get('messages')) || 50) })
        return w ? json(res, 200, w) : json(res, 404, { error: t('ui.workerNotFound') })
      }
      if (act && req.method === 'POST') {
        let w
        if (act === 'message') {
          const body = await readBody(req)
          const text = typeof body.text === 'string' ? body.text.trim() : ''
          if (!text) return json(res, 400, { error: t('ui.emptyMessage') })
          w = sendMessage(id, text, 'user')
        } else if (act === 'stop') w = stopWorker(id)
        else w = resumeWorker(id)
        return w ? json(res, 200, w) : json(res, 404, { error: t('ui.workerNotFound') })
      }
    }
    const mm = /^\/api\/morning\/(\w[\w-]*)$/.exec(url.pathname)
    if (mm && req.method === 'POST') {
      const body = await readBody(req)
      const r = await resolveMorning(mm[1], body.allow === true)
      return r ? json(res, 200, r) : json(res, 404, { error: t('ui.noSuchRequest') })
    }
    switch (route) {
      case 'GET /': {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(getUiHtml())
        return
      }
      case 'GET /api/i18n': {
        // Словарь для смены языка без перезагрузки страницы: /api/i18n?lang=de
        const want = String(url.searchParams.get('lang') || '').toLowerCase()
        if (want && !isLang(want)) return json(res, 400, { error: t('ui.badLanguage') })
        return json(res, 200, dict(want && isLang(want) ? want : config.language))
      }
      case 'GET /api/ping': {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end('local-agent')
        return
      }
      case 'GET /api/pending': {
        // ожидающие подтверждения и вопросы: окно показывает их заново после перезагрузки
        const asks = []
        const approvals = []
        for (const id of pendingAnswers.keys()) {
          const i = attentionInfo.get(id)
          if (i) asks.push({ id, question: i.question, options: i.options, allowText: i.allowText })
        }
        for (const id of [...pendingApprovals.keys(), ...workerApprovals.keys()]) {
          const i = attentionInfo.get(id)
          if (i) approvals.push({ id, name: i.name, args: i.args, ...(i.workerId ? { workerId: i.workerId, workerTitle: i.workerTitle } : {}) })
        }
        return json(res, 200, { asks, approvals })
      }
      case 'GET /api/status': {
        const conn = getConnection(chat.connectionId)
        const llmState = await llmHealth(conn)
        json(res, 200, { model: conn ? conn.model : config.model, baseUrl: conn ? conn.baseUrl : config.baseUrl, connectionId: conn ? conn.id : '', connectionName: conn ? conn.name : '', cwd: process.cwd(), llmOk: llmState === 'ok', llmState, mode: settings.mode, version: APP_VERSION, profile: profile.name, language: config.language, langs: LANGS, customPrompt: Boolean(config.systemPrompt || config.toolRules || config.behaviourExamples) })
        return
      }
      case 'GET /api/connections': {
        return json(res, 200, await connectionsPayload())
      }
      case 'POST /api/connections': {
        // activeConnection: id существующего подключения либо число — индекс в body.connections
        // (так выбирается новое подключение, у которого ещё нет id).
        const body = await readBody(req)
        if (!Array.isArray(body.connections) || body.connections.length === 0) return json(res, 400, { error: t('ui.badConnections') })
        ensureConnections()
        const oldIds = new Set(settings.connections.map((c) => c.id))
        const oldById = new Map(settings.connections.map((c) => [c.id, c]))
        let maxN = 0
        for (const c of settings.connections) { const m = /^c(\d+)$/.exec(c.id); if (m) maxN = Math.max(maxN, Number(m[1])) }
        const used = new Set()
        const items = []
        for (const raw of body.connections) {
          const r = raw && typeof raw === 'object' ? raw : {}
          const baseUrl = normalizeBaseUrl(r.baseUrl)
          const model = String(r.model ?? '').trim()
          if (!/^https?:\/\/\S+$/i.test(baseUrl)) return json(res, 400, { error: t('ui.badUrl') })
          if (!model) return json(res, 400, { error: t('ui.badModel') })
          let id = String(r.id ?? '').trim()
          if (!id || !oldIds.has(id) || used.has(id)) { do { maxN++; id = 'c' + maxN } while (oldIds.has(id) || used.has(id)) }
          used.add(id)
          const prev = oldById.get(id)
          const ctx = Math.floor(Number(r.contextTokens))
          const limGiven = r.dailyLimit !== undefined && r.dailyLimit !== null && r.dailyLimit !== ''
          const lim = Math.floor(Number(r.dailyLimit))
          items.push({
            conn: {
              id,
              name: String(r.name ?? '').trim() || hostLabel(baseUrl),
              baseUrl,
              model,
              contextTokens: Number.isFinite(ctx) && ctx > 0 ? ctx : (prev ? prev.contextTokens : 32768),
              dailyLimit: limGiven && Number.isFinite(lim) && lim >= 0 ? lim : (prev ? prev.dailyLimit : (baseUrl.startsWith('https://') ? 200 : 0)),
              vision: typeof r.vision === 'boolean' ? r.vision : (prev && typeof prev.vision === 'boolean' ? prev.vision : connVision({ model })),
              local: typeof r.local === 'boolean' ? r.local : (prev ? prev.local === true : false)
            },
            apiKey: typeof r.apiKey === 'string' ? r.apiKey.trim() : ''
          })
        }
        let active = items[0].conn.id
        if (typeof body.activeConnection === 'number' && items[body.activeConnection]) active = items[body.activeConnection].conn.id
        else if (typeof body.activeConnection === 'string' && items.some((i) => i.conn.id === body.activeConnection)) active = body.activeConnection
        for (const it of items) {
          if (it.apiKey) await saveConnKey(it.conn.id, it.apiKey)
        }
        for (const id of oldIds) {
          if (!used.has(id)) { try { deleteConnKey(id); refreshSecrets() } catch { /* ключа нет */ } }
        }
        settings.connections = items.map((i) => i.conn)
        settings.activeConnection = active
        const act = items.find((i) => i.conn.id === active).conn
        settings.baseUrl = act.baseUrl // старые поля держим в согласии с активным подключением
        settings.model = act.model
        saveSettings()
        applyConnection(settings)
        refreshSecrets()
        return json(res, 200, await connectionsPayload())
      }
      case 'POST /api/connections/test': {
        const body = await readBody(req)
        let key = typeof body.apiKey === 'string' ? body.apiKey.trim() : ''
        if (!key && body.id) { try { key = await getConnKey(String(body.id)) } catch { key = '' } }
        return json(res, 200, await probeConnection(body.baseUrl, body.model, key))
      }
      case 'POST /api/chats/connection': {
        const body = await readBody(req)
        if (busy) return json(res, 409, { error: t('ui.agentBusy') })
        const id = String(body.connectionId ?? '').trim()
        if (id && !config.connections.some((c) => c.id === id)) return json(res, 400, { error: t('ui.badConnection') })
        chat.connectionId = id
        if (chatLevel() !== 'normal' && getConnection(id)?.local !== true) { chat.attention = 'normal'; endSeries('level changed'); broadcast('chat_attention', { id: chat.id, level: 'normal' }) }
        persist()
        return json(res, 200, { ok: true, connectionId: id, attention: chat.attention || 'normal' })
      }
      case 'POST /api/chats/attention': {
        const body = await readBody(req)
        const level = String(body.level ?? '')
        if (!['normal', 'heightened', 'continuous'].includes(level)) return json(res, 400, { code: 'bad_level', error: t('ui.badField') + ' level' })
        const id = String(body.id ?? '')
        const cur = Boolean(chat && chat.id === id)
        let target = chat
        if (!cur) { try { target = loadChat(id) } catch { return json(res, 404, { error: t('ui.chatNotFound') }) } }
        if (level !== 'normal') {
          const block = attentionBlock(target, cur ? process.cwd() : target.cwd)
          if (block) return json(res, 400, { code: block, error: attentionBlockText(block) })
        }
        target.attention = level
        attentionCache.set(target.id, level)
        if (cur) { if (level === 'normal') endSeries('level changed'); persist() } else { try { saveChat(target) } catch { /* ignore */ } }
        broadcast('chat_attention', { id: target.id, level })
        return json(res, 200, { ok: true, id: target.id, level })
      }
      case 'GET /api/skills': {
        // ?dirs=<строки> — предпросмотр для ещё не сохранённого списка папок (окно Настроек)
        const q = url.searchParams.get('dirs')
        const dirs = q === null ? undefined : normalizeSkillDirs(q)
        return json(res, 200, { dirs: dirs || config.skillDirs, skills: scanSkills(dirs && dirs.length ? dirs : undefined) })
      }
      case 'GET /api/settings': {
        return json(res, 200, {
          baseUrl: config.baseUrl, model: config.model, sshKey: config.sshKey, sshUser: config.sshUser,
          sshHosts: config.sshHosts, winHosts: winHostsView(), hasKey: await hasApiKey(), version: APP_VERSION, profile: profile.name,
          phoneRelayUrl: settings.phoneRelayUrl || '', phoneLinkEnabled: settings.phoneLinkEnabled === true, phoneRelayKeySet: await hasPhoneRelayKey(),
          settingsExisted, autostart: settings.autostart === true, language: config.language, langs: LANGS,
          systemPrompt: config.systemPrompt, toolRules: config.toolRules, behaviourExamples: config.behaviourExamples,
          // Значения по умолчанию — чтобы показать их в подсказках полей и вернуть кнопкой «Сбросить».
          builtInPrompt: t('prompt.builtIn'),
          builtInToolRules: defaultToolRules(),
          builtInExamples: t('prompt.defaultExamples'),
          workerConnectionId: typeof settings.workerConnectionId === 'string' ? settings.workerConnectionId : '',
          workerCheckMin: workerCheckMin(),
          attentionBudgetMin: attentionBudgetMin(), attentionMaxRounds: attentionMaxRounds(),
          skillDirs: config.skillDirs.join('\n'), disabledSkills: config.disabledSkills, skills: scanSkills()
        })
      }
      case 'POST /api/settings': {
        const body = await readBody(req)
        const next = { ...settings }
        for (const k of SETTING_KEYS) {
          if (body[k] === undefined) continue
          if (typeof body[k] !== 'string') return json(res, 400, { error: t('ui.badField') + ' ' + k })
          const v = body[k].trim()
          if (v) next[k] = v
          else delete next[k]
        }
        if (body.sshHosts !== undefined) {
          if (!Array.isArray(body.sshHosts)) return json(res, 400, { error: t('ui.badField') + ' sshHosts' })
          const hosts = normalizeHosts(body.sshHosts)
          if (hosts.length) next.sshHosts = hosts
          else delete next.sshHosts
        }
        if (body.winHosts !== undefined) {
          if (!Array.isArray(body.winHosts)) return json(res, 400, { error: t('ui.badField') + ' winHosts' })
          const wh = normalizeWinHosts(body.winHosts)
          if (wh.length) next.winHosts = wh
          else delete next.winHosts
        }
        if (next.baseUrl && !/^https?:\/\/[^\s]+$/i.test(next.baseUrl)) {
          return json(res, 400, { error: t('ui.badUrl') })
        }
        if (next.phoneRelayUrl && !/^https?:\/\/[^\s]+$/i.test(next.phoneRelayUrl)) {
          return json(res, 400, { error: t('ui.badUrl') })
        }
        if (body.phoneLinkEnabled !== undefined && typeof body.phoneLinkEnabled !== 'boolean') return json(res, 400, { error: t('ui.badField') + ' phoneLinkEnabled' })
        if (body.language !== undefined) {
          if (typeof body.language !== 'string' || !isLang(body.language.trim())) return json(res, 400, { error: t('ui.badLanguage') })
          next.language = body.language.trim()
        }
        // Пустая строка = «сбросить по умолчанию»: ключ удаляется, агент берёт значение из i18n.
        for (const k of PROMPT_KEYS) {
          if (body[k] === undefined) continue
          if (typeof body[k] !== 'string') return json(res, 400, { error: t('ui.badField') + ' ' + k })
          // В образцах поведения отступы значимы: срезается только пустая строка в конце.
          const v = TRIM_KEYS.includes(k) ? body[k].trim() : body[k].replace(/\s+$/, '')
          if (v) next[k] = v
          else delete next[k]
        }
        if (body.workerConnectionId !== undefined) {
          if (typeof body.workerConnectionId !== 'string') return json(res, 400, { error: t('ui.badField') + ' workerConnectionId' })
          const wid = body.workerConnectionId.trim()
          if (wid && !config.connections.some((c) => c.id === wid)) return json(res, 400, { error: t('ui.badConnection') })
          if (wid) next.workerConnectionId = wid
          else delete next.workerConnectionId
        }
        if (body.workerCheckMin !== undefined) {
          const n = Number(body.workerCheckMin)
          if (!Number.isFinite(n) || n < 0 || n > 1440) return json(res, 400, { error: t('ui.badField') + ' workerCheckMin' })
          next.workerCheckMin = Math.round(n)
        }
        if (body.attentionBudgetMin !== undefined) {
          const n = Number(body.attentionBudgetMin)
          if (!Number.isFinite(n) || n < 1 || n > 1440) return json(res, 400, { error: t('ui.badField') + ' attentionBudgetMin' })
          next.attentionBudgetMin = Math.round(n)
        }
        if (body.attentionMaxRounds !== undefined) {
          const n = Number(body.attentionMaxRounds)
          if (!Number.isFinite(n) || n < 1 || n > 200) return json(res, 400, { error: t('ui.badField') + ' attentionMaxRounds' })
          next.attentionMaxRounds = Math.round(n)
        }
        if (body.skillDirs !== undefined) {
          if (typeof body.skillDirs !== 'string') return json(res, 400, { error: t('ui.badField') + ' skillDirs' })
          const dirs = normalizeSkillDirs(body.skillDirs)
          if (dirs.length) next.skillDirs = dirs
          else delete next.skillDirs
        }
        if (body.disabledSkills !== undefined) {
          if (!Array.isArray(body.disabledSkills)) return json(res, 400, { error: t('ui.badField') + ' disabledSkills' })
          const off = [...new Set(body.disabledSkills.map((x) => String(x).trim()).filter(Boolean))]
          if (off.length) next.disabledSkills = off
          else delete next.disabledSkills
        }
        if (typeof body.apiKey === 'string' && body.apiKey.trim()) { await saveApiKey(body.apiKey); refreshSecrets() }
        // Старые поля baseUrl/model относятся к активному подключению (иначе applyConnection их игнорирует).
        if (body.baseUrl !== undefined || body.model !== undefined) {
          ensureConnections()
          const act = settings.connections.find((c) => c.id === settings.activeConnection)
          if (act) {
            if (next.baseUrl) act.baseUrl = normalizeBaseUrl(next.baseUrl)
            if (next.model) act.model = next.model
          }
        }
        // 'language' — тоже сохраняемое поле settings.json, иначе выбор языка теряется.
        for (const k of [...SETTING_KEYS, 'sshHosts', 'winHosts', ...PROMPT_KEYS, ...SKILL_KEYS, 'language', 'workerConnectionId', 'workerCheckMin', 'attentionBudgetMin', 'attentionMaxRounds']) {
          if (next[k] === undefined) delete settings[k]
          else settings[k] = next[k]
        }
        const autoChanged = typeof body.autostart === 'boolean' && body.autostart !== (settings.autostart === true)
        if (typeof body.autostart === 'boolean') settings.autostart = body.autostart
        const phoneChanged = body.phoneRelayUrl !== undefined || typeof body.phoneLinkEnabled === 'boolean'
        if (typeof body.phoneLinkEnabled === 'boolean') settings.phoneLinkEnabled = body.phoneLinkEnabled
        saveSettings()
        if (phoneChanged) phoneApply()
        if (autoChanged) setAutostart(settings.autostart)
        applyConnection(settings)
        applyPrompt(settings)
        return json(res, 200, { ok: true, baseUrl: config.baseUrl, model: config.model, sshKey: config.sshKey, sshUser: config.sshUser, sshHosts: config.sshHosts, winHosts: winHostsView(), hasKey: await hasApiKey(), language: config.language, systemPrompt: config.systemPrompt, toolRules: config.toolRules, behaviourExamples: config.behaviourExamples, phoneRelayUrl: settings.phoneRelayUrl || '', phoneLinkEnabled: settings.phoneLinkEnabled === true, phoneRelayKeySet: await hasPhoneRelayKey() })
      }
      case 'GET /api/phone': {
        if (settings.phoneLinkEnabled === true && settings.phoneRelayUrl && await hasPhoneRelayKey()) { try { await listDevices() } catch { /* релей недоступен: показываем прежний список */ } }
        return json(res, 200, { ...phoneState(), enabled: settings.phoneLinkEnabled === true, relayUrl: settings.phoneRelayUrl || '', relayKeySet: await hasPhoneRelayKey() })
      }
      case 'POST /api/phone/relaykey': {
        const body = await readBody(req)
        if (typeof body.key !== 'string' || !body.key.trim()) return json(res, 400, { error: t('ui.badField') + ' key' })
        try { await savePhoneRelayKey(body.key) } catch { return json(res, 500, { error: t('ui.winPassFail') }) }
        refreshSecrets()
        return json(res, 200, { ok: true, phoneRelayKeySet: true })
      }
      case 'POST /api/phone/pair': {
        if (settings.phoneLinkEnabled !== true || !settings.phoneRelayUrl) return json(res, 400, { error: 'phone link is not enabled' })
        try { const pl = await createPairLink(); return json(res, 200, { ...pl, svg: qrSvg(pl.url) }) } catch (e) { return json(res, 502, { error: String(e?.message || e) }) }
      }
      case 'POST /api/phone/revoke': {
        const body = await readBody(req)
        if (typeof body.id !== 'string' || !body.id) return json(res, 400, { error: t('ui.badField') + ' id' })
        try { await revokeDevice(body.id); return json(res, 200, { ok: true, devices: await listDevices() }) } catch (e) { return json(res, 502, { error: String(e?.message || e) }) }
      }
      case 'POST /api/phone/rotate': {
        if (settings.phoneLinkEnabled !== true || !settings.phoneRelayUrl) return json(res, 400, { error: 'phone link is not enabled' })
        try { await rotateKey(); return json(res, 200, { ok: true }) } catch (e) { return json(res, 502, { error: String(e?.message || e) }) }
      }
      case 'GET /api/phone/secrets': {
        return json(res, 200, { names: await listSecrets() })
      }
      case 'POST /api/phone/secrets': {
        const body = await readBody(req)
        try { await saveSecret(body.name, body.value) } catch (e) { return json(res, 400, { error: String(e?.message || e) }) }
        return json(res, 200, { ok: true, names: await listSecrets() })
      }
      case 'POST /api/phone/secrets/delete': {
        const body = await readBody(req)
        try { await deleteSecret(body.name) } catch (e) { return json(res, 400, { error: String(e?.message || e) }) }
        return json(res, 200, { ok: true, names: await listSecrets() })
      }
      case 'POST /api/winpass': {
        const body = await readBody(req)
        const alias = typeof body.alias === 'string' ? body.alias.trim() : ''
        if (!alias || !config.winHosts.some((h) => h.alias === alias)) return json(res, 400, { error: t('ui.winUnknownAlias') })
        if (typeof body.password !== 'string' || !body.password) return json(res, 400, { error: t('ui.badField') + ' password' })
        try {
          await saveWinPass(alias, body.password)
          refreshSecrets()
        } catch {
          return json(res, 500, { error: t('ui.winPassFail') })
        }
        return json(res, 200, { ok: true, hasPass: hasWinPass(alias) })
      }
      case 'POST /api/settings/test': {
        const body = await readBody(req)
        const base = String(body.baseUrl || config.baseUrl).trim().replace(/\/+$/, '')
        if (!/^https?:\/\/[^\s]+$/i.test(base)) return json(res, 200, { ok: false, models: [], error: t('ui.badUrl') })
        let key = typeof body.apiKey === 'string' ? body.apiKey.trim() : ''
        if (!key) {
          try { key = await getApiKey() } catch { key = '' }
        }
        try {
          const response = await fetch(base + '/v1/models', {
            headers: key ? { Authorization: 'Bearer ' + key } : {},
            signal: AbortSignal.timeout(5000)
          })
          if (!response.ok) return json(res, 200, { ok: false, models: [], error: t('ui.authError', { status: response.status }) + ((response.status === 401 || response.status === 403) ? t('ui.wrongKey') : '') })
          const data = await response.json().catch(() => ({}))
          const models = Array.isArray(data.data) ? data.data.map((m) => String(m.id)).filter(Boolean) : []
          return json(res, 200, { ok: true, models })
        } catch (err) {
          return json(res, 200, { ok: false, models: [], error: t('ui.noLinkServer') + String(err?.cause?.code || err?.message || err) })
        }
      }
      case 'GET /api/events': {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-store',
          Connection: 'keep-alive'
        })
        res.write(': connected\n\n')
        clients.add(res)
        everConnected = true
        noClientsSince = null
        send(res, 'busy', busy)
        for (const [id, st] of lastStates) if (st !== 'idle') send(res, 'chat_state', { id, state: st })
        for (const [id, key] of lastCounts) { const c = JSON.parse(key); if (c.working || c.attention || c.doneToday) send(res, 'chat_counts', { id, counts: c }) }
        if (lastAttentionTotal > 0) send(res, 'attention_all', { total: lastAttentionTotal })
        send(res, 'todo', Array.isArray(chat.todo) ? chat.todo : [])
        setTimeout(deliverPending, 500) // недоставленные отчёты (например, после перезапуска)
        req.on('close', () => {
          clients.delete(res)
          if (clients.size === 0) noClientsSince = Date.now()
        })
        return
      }
      case 'POST /api/chat': {
        const body = await readBody(req)
        const message = typeof body.message === 'string' ? body.message.trim() : ''
        let images = []
        if (body.images !== undefined && body.images !== null) {
          if (!Array.isArray(body.images) || body.images.length > MAX_IMAGES ||
              !body.images.every((x) => typeof x === 'string' && /^data:image\/[\w.+-]+;base64,/i.test(x) && x.length <= MAX_IMAGE_CHARS)) {
            return json(res, 400, { error: t('ui.badImages', { max: MAX_IMAGES }) })
          }
          images = body.images
        }
        if (!message && images.length === 0) return json(res, 400, { error: t('ui.emptyMessage') })
        if (busy && isReviewRound()) await interruptRound() // сообщение владельца останавливает круг проверки
        if (busy) return json(res, 409, { error: t('ui.agentBusy') })
        if (images.length > 0 && !connVision(getConnection(chat.connectionId))) return json(res, 400, { error: t('ui.noVision') })
        resetReviews(chat.id)
        beginSeries() // до занятия busy: итог прошлой серии встаёт в историю раньше сообщения владельца
        busy = true // занять сразу, до первого await
        startTurn(images.length > 0
          ? [{ type: 'text', text: message }, ...images.map((url) => ({ type: 'image_url', image_url: { url } }))]
          : message)
        return json(res, 202, { ok: true })
      }
      case 'POST /api/approve': {
        const body = await readBody(req)
        const fromWorker = workerApprovals.has(body.id)
        const resolve = fromWorker ? workerApprovals.get(body.id) : pendingApprovals.get(body.id)
        if (!resolve) return json(res, 404, { error: t('ui.noSuchRequest') })
        ;(fromWorker ? workerApprovals : pendingApprovals).delete(body.id)
        resolve(body.allow === true)
        return json(res, 200, { ok: true })
      }
      case 'POST /api/answer': {
        const body = await readBody(req)
        const resolve = pendingAnswers.get(body.id)
        if (!resolve) return json(res, 404, { error: t('ui.noSuchQuestion') })
        const answer = typeof body.answer === 'string' ? body.answer.trim().slice(0, 2000) : ''
        if (!answer) return json(res, 400, { error: t('ui.emptyAnswerBody') })
        pendingAnswers.delete(body.id)
        resolve(answer)
        return json(res, 200, { ok: true })
      }
      case 'GET /api/workers': {
        return json(res, 200, { workers: listWorkers().map(workerWithFlag) })
      }
      case 'POST /api/workers': {
        const body = await readBody(req)
        const task = typeof body.task === 'string' ? body.task.trim() : ''
        if (!task) return json(res, 400, { error: t('ui.workerNoTask') })
        const cwd = typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : process.cwd()
        const w = createWorker({ title: typeof body.title === 'string' ? body.title : '', task, cwd, connectionId: body.connectionId })
        return json(res, 200, w)
      }
      case 'GET /api/morning': {
        return json(res, 200, { items: listMorning() })
      }
      case 'GET /api/night': {
        return json(res, 200, nightSettings())
      }
      case 'POST /api/night': {
        const body = await readBody(req)
        const cur = nightSettings()
        const next = { enabled: body.enabled === undefined ? cur.enabled : body.enabled === true, from: body.from === undefined ? cur.from : String(body.from).trim(), to: body.to === undefined ? cur.to : String(body.to).trim() }
        if (!validHHMM(next.from) || !validHHMM(next.to)) return json(res, 400, { error: t('ui.badTime') })
        applyNight(next)
        return json(res, 200, next)
      }
      case 'POST /api/mode': {
        const body = await readBody(req)
        if (!MODES.includes(body.mode)) return json(res, 400, { error: t('ui.unknownMode') })
        settings.mode = body.mode
        saveSettings()
        broadcast('mode', { mode: settings.mode })
        return json(res, 200, { mode: settings.mode })
      }
      case 'POST /api/stop': {
        const turn = currentTurn
        endSeries('stopped')
        if (abortController) abortController.abort()
        resolveAllApprovals(false)
        resolveAllAnswers()
        if (turn) {
          log('stop: запрошена остановка')
          setTimeout(() => forceDetach(turn), STOP_GRACE_MS)
        }
        return json(res, 200, { ok: true })
      }
      case 'GET /api/chats': {
        updateStates()
        const all = listChats()
        const counts = countsFor(all.map((c) => c.id))
        return json(res, 200, { chats: all.map((c) => ({ ...c, state: chatStateOf(c.id), attention: attentionOf(c.id), counts: counts.get(c.id) })), currentId: chat.id })
      }
      case 'POST /api/focus': {
        const body = await readBody(req)
        uiFocused = body.focused === true
        if (uiFocused) workerFinishedUnseen = false
        updateStates()
        return json(res, 200, { ok: true })
      }
      case 'GET /api/chats/current': {
        return json(res, 200, { ...chat, connectionId: chat.connectionId || '', history, todo: Array.isArray(chat.todo) ? chat.todo : [], attention: chatLevel(), review: chat.review || null, reviewState: reviewPayload(), local: getConnection(chat.connectionId)?.local === true, attentionBlock: attentionBlock(chat, process.cwd()) })
      }
      case 'POST /api/clear':
      case 'POST /api/chats/new': {
        if (busy && isReviewRound()) await interruptRound()
        if (busy) return json(res, 409, { error: t('ui.agentBusy') })
        switchTo(newChat(process.cwd()))
        return json(res, 200, { id: chat.id, cwd: process.cwd() })
      }
      case 'POST /api/plan/clear': {
        chat.todo = []
        persist()
        broadcast('todo', [])
        return json(res, 200, { ok: true })
      }
      case 'POST /api/chats/open': {
        const body = await readBody(req)
        if (busy && isReviewRound()) await interruptRound()
        if (busy) return json(res, 409, { error: t('ui.agentBusy') })
        let loaded
        try {
          loaded = loadChat(body.id)
        } catch {
          return json(res, 404, { error: t('ui.chatNotFound') })
        }
        if (!Array.isArray(loaded.history)) loaded.history = []
        switchTo(loaded)
        return json(res, 200, { id: chat.id, cwd: process.cwd() })
      }
      case 'POST /api/chats/delete': {
        const body = await readBody(req)
        if (busy) return json(res, 409, { error: t('ui.agentBusy') })
        const kids = listWorkers().filter((w) => w.parentChatId === body.id)
        const active = kids.filter((w) => ['running', 'waiting', 'paused'].includes(w.status))
        if (active.length > 0 && body.stopWorkers !== true) {
          return json(res, 409, { needConfirm: true, count: active.length, error: t('ui.confirmStopWorkers', { n: active.length }) })
        }
        for (const w of active) stopWorker(w.id) // running|waiting|paused -> stopped (синхронно)
        for (const w of kids) hideWorker(w.id)
        let ok
        try {
          ok = trashChat(body.id)
        } catch {
          return json(res, 400, { error: t('ui.badChatId') })
        }
        unseen.delete(body.id)
        reportChats.delete(body.id)
        checkWaiting.delete(body.id)
        if (body.id === chat.id) switchTo(newChat(process.cwd()))
        return json(res, 200, { ok, currentId: chat.id })
      }
      case 'POST /api/cwd': {
        const body = await readBody(req)
        const target = typeof body.path === 'string' ? body.path.trim() : ''
        if (!target) return json(res, 400, { error: t('ui.pathNotGiven') })
        let isDir = false
        try {
          isDir = fs.statSync(target).isDirectory()
        } catch {
          isDir = false
        }
        if (!isDir) return json(res, 400, { error: t('ui.folderNotFound') })
        process.chdir(target)
        persist()
        return json(res, 200, { cwd: process.cwd() })
      }
      default:
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end(t('ui.notFound'))
    }
  } catch (err) {
    if (!res.headersSent) json(res, 400, { error: String(err?.message || err) })
    else res.end()
  }
}

// ---------- автозапуск ----------
const RUN_KEY = process.env.LOCAL_AGENT_RUN_KEY || ['HKCU', 'Software', 'Microsoft', 'Windows', 'CurrentVersion', 'Run'].join(String.fromCharCode(92))
function autostartCommand() {
  const exe = process.execPath
  if (path.basename(exe).toLowerCase() === 'node.exe') return `"${exe}" "${process.argv[1]}" --tray`
  return `"${exe}" --tray`
}
function setAutostart(on) {
  try {
    const args = on
      ? ['add', RUN_KEY, '/v', 'LocalAgent', '/t', 'REG_SZ', '/d', autostartCommand(), '/f']
      : ['delete', RUN_KEY, '/v', 'LocalAgent', '/f']
    const p = spawn('reg.exe', args, { windowsHide: true, shell: false, stdio: 'ignore' })
    p.on('error', (e) => log('автозапуск: ' + e.message))
    p.on('exit', (code) => log(`автозапуск ${on ? 'включён' : 'выключен'}: reg код ${code}`))
  } catch (e) {
    log('автозапуск: ' + (e?.message || e))
  }
}

// ---------- окно ----------
function openWindow(pathSuffix = '') {
  if (NO_WINDOW) return
  const found = findAppBrowser()
  const base = path.join(process.env.LOCALAPPDATA || process.env.TEMP || '.', 'local-agent')
  const profile = path.join(base, found && found.name !== 'edge' ? `window-${found.name}` : 'edge')
  const name = openAppWindow(URL_BASE + pathSuffix, profile, '1000,800')
  log(`окно: браузер ${name}`)
}

// ---------- запуск ----------
const server = http.createServer((req, res) => {
  handle(req, res)
})

server.on('error', async (err) => {
  if (err.code === 'EADDRINUSE') {
    try {
      const response = await fetch(`${URL_BASE}/api/ping`, { signal: AbortSignal.timeout(2000) })
      if ((await response.text()).trim() === 'local-agent') {
        openWindow()
        setTimeout(() => process.exit(0), 500)
        return
      }
    } catch {
      // порт занят чужим процессом
    }
    log(`Порт ${PORT} занят другой программой`)
    process.exit(1)
  }
  log(String(err?.stack || err))
  process.exit(1)
})

if (SETUP_MODE) {
  runSetup(SETUP_MODE, { noWindow: NO_WINDOW, version: APP_VERSION, log })
} else server.listen(PORT, HOST, () => {
  log(`local-agent GUI: ${URL_BASE}`)
  loadWaitingReports()
  refreshSecrets()
  phoneApply()
  initWorkers({
    log,
    emit: (event, data) => broadcast(event, event === 'worker_update' ? workerWithFlag(data) : data),
    onFinished: (w) => {
      if (!w.parentChatId) return
      enqueueReport(w.parentChatId, { workerId: w.id, title: w.title, status: w.status, summary: String(w.summary || w.error || ''), at: new Date().toISOString(), auto: w.autoReview !== false, reviews: w.reviews, maxReviews: w.maxAutoReviews })
    },
    chatNote: (chatId, text) => chatNote(chatId, text),
    chatReject: (chatId, title) => chatReject(chatId, title),
    getPolicy: () => ({ mode: settings.mode, allowCommands: settings.allowCommands, nightMode: nightSettings() }),
    requestApproval: workerRequestApproval
  })
  resumeAllOnStart()
  startArchiveTimer()
  setInterval(() => { try { checkWorkersTick() } catch (e) { log('проверка исполнителей: ' + (e?.message || e)) } }, 60000).unref?.()
  if (!NO_WINDOW) {
    try {
      tray = startTray({
        iconPath: resolveTrayIcon(),
        labels: {
          tooltip: t('tray.tooltip'), open: t('tray.open'), tasks: t('tray.tasks'), night: t('tray.night'),
          quit: t('tray.quit'), confirmTitle: t('tray.confirmTitle'), confirm: t('tray.confirm'),
          attention: t('tray.attention'), settings: t('tray.settings'), aboutItem: t('tray.about'), aboutTitle: t('tray.aboutTitle'),
          about: String(t('tray.aboutText')).replace('{version}', APP_VERSION).replace('{profile}', profile.name)
        },
        night: nightSettings().enabled === true,
        onOpen: () => openWindow(),
        onSettings: () => openWindow('/#settings'),
        onNight: (on) => applyNight({ ...nightSettings(), enabled: on === true }),
        onQuit: () => {
          // статусы воркеров остаются на диске: resumeAllOnStart продолжит их при следующем запуске
          try { tray?.stop() } catch { /* ignore */ }
          killAllJobs()
          setTimeout(() => process.exit(0), 300)
        },
        log
      })
    } catch (e) {
      log('трей: ' + (e?.message || e))
      tray = null
    }
    if (!tray) log('трей недоступен, работаем без него')
  }
  if (!TRAY_MODE) openWindow()
  setInterval(() => { try { updateStates(); updateCounts() } catch { /* ignore */ } }, 1000).unref?.()
  if (tray) setInterval(() => { try { tray.setStatus(activeCount()); tray.setBlink(computeNeedBlink()) } catch { /* ignore */ } }, 1000).unref?.()
  if (!NO_WINDOW && !TRAY_MODE) {
    setInterval(() => {
      if (clients.size > 0) return
      const now = Date.now()
      const idle = everConnected ? now - (noClientsSince ?? now) : now - startedAt
      const limit = everConnected ? 15000 : 60000
      const keepAlive = activeCount() > 0 || listJobs().some((j) => j.status === 'running')
      if (idle >= limit && !keepAlive) { try { tray?.stop() } catch { /* ignore */ } killAllJobs(); process.exit(0) }
    }, 1000).unref?.()
  }
})
