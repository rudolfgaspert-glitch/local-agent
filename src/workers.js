// Исполнители в фоне: каждый — отдельный цикл ходов агента в процессе GUI (см. PRD foreman, этап 2).
// Хранилище: <appData>/workers/<id>/{worker.json,history.json,inbox.json,log.txt}, <appData>/morning.json.
// Любая ошибка цикла перехватывается: исполнитель получает статус failed, сервер не падает.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { appDataDir, getConnection, getConnKey, config } from './config.js'
import { t } from './i18n/index.js'
import { chatCompletion, extractText } from './llm.js'
import { runAgentTurn, sanitizeHistory } from './agent.js'
import { decide } from './policy.js'
import { executeTool } from './tools.js'
import { turnContext } from './jobs.js'

const workersDir = () => path.join(appDataDir, 'workers')
const morningFile = () => path.join(appDataDir, 'morning.json')

const MAX_AUTO_TURNS = 200
const BACKOFF_MIN = [1, 2, 5, 10]
const NET_CODES = new Set(['ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH'])
const TAIL_MESSAGES = 6
const PROGRESS_LIMIT = 8000

let hooks = {
  log: () => {},
  emit: () => {},
  getPolicy: () => ({ mode: 'safe', allowCommands: [], nightMode: { enabled: false, from: '23:00', to: '07:00' } }),
  requestApproval: async () => false,
  chatNote: () => {}, // дописать строку в историю чата (элементы «На утро» с chatId)
  chatReject: () => {}, // отклонённое предложение: заголовок в chat.reviewRejected
  onFinished: () => {} // отчёт исполнителя: вызывается один раз при переходе в done/failed (только если есть parentChatId)
}
const MAX_AUTO_REVIEWS = 5

const records = new Map() // id -> { w, history, inbox, gen, ac, started, finished, lastAfter }

const FINISH_TOOL = {
  type: 'function',
  function: {
    name: 'worker_finish',
    description: 'Call when the whole task is fully finished. Ends the work.',
    parameters: {
      type: 'object',
      properties: { summary: { type: 'string', description: 'Short summary of what was done.' } },
      required: ['summary']
    }
  }
}

// ---------- файлы ----------
function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + '.tmp'
  const text = JSON.stringify(data, null, 2)
  try {
    fs.writeFileSync(tmp, text, 'utf8')
    fs.renameSync(tmp, file)
  } catch {
    try { fs.writeFileSync(file, text, 'utf8') } catch { /* диск недоступен — работаем в памяти */ }
  }
}

function readJson(file, def) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''))
  } catch {
    return def
  }
}

const dirOf = (id) => path.join(workersDir(), id)

function persist(rec, { history = true } = {}) {
  rec.w.updatedAt = new Date().toISOString()
  writeJson(path.join(dirOf(rec.w.id), 'worker.json'), rec.w)
  if (history) writeJson(path.join(dirOf(rec.w.id), 'history.json'), rec.history)
}

function persistInbox(rec) {
  writeJson(path.join(dirOf(rec.w.id), 'inbox.json'), rec.inbox)
}

function logLine(rec, text) {
  const line = `${new Date().toISOString()} ${text}`
  try {
    fs.mkdirSync(dirOf(rec.w.id), { recursive: true })
    fs.appendFileSync(path.join(dirOf(rec.w.id), 'log.txt'), line + '\n', 'utf8')
  } catch { /* ignore */ }
  try { hooks.log(`[${rec.w.id}] ${text}`) } catch { /* ignore */ }
  try { hooks.emit('worker_event', { id: rec.w.id, line }) } catch { /* ignore */ }
}

function clip(v, n) {
  const s = typeof v === 'string' ? v : JSON.stringify(v) ?? ''
  return s.length > n ? s.slice(0, n) + '…' : s
}

function readProgress(cwd) {
  try {
    return fs.readFileSync(path.join(cwd, 'PROGRESS.md'), 'utf8').slice(0, PROGRESS_LIMIT)
  } catch {
    return ''
  }
}

function readMorning() {
  const list = readJson(morningFile(), [])
  return Array.isArray(list) ? list : []
}

function writeMorning(list) {
  writeJson(morningFile(), list)
}

// ---------- представление ----------
function view(rec) {
  return { ...rec.w, archived: Boolean(rec.w.archivedAt), archivedAt: rec.w.archivedAt || null, pending: rec.inbox.length }
}

function setStatus(rec, status, extra = {}) {
  const prev = rec.w.status
  rec.w.status = status
  Object.assign(rec.w, extra)
  if (status === 'running' || status === 'waiting') rec.w.hidden = false
  if (['done', 'failed', 'stopped'].includes(status)) {
    if (prev !== status || !rec.w.finishedAt) rec.w.finishedAt = new Date().toISOString()
  } else {
    rec.w.finishedAt = null
    rec.w.archivedAt = null // повторный запуск снимает архив
  }
  persist(rec, { history: false })
  try { hooks.emit('worker_update', view(rec)) } catch { /* ignore */ }
  if ((status === 'done' || status === 'failed') && prev !== status) fireFinished(rec)
}

// Отчёт наверх: только у исполнителя с родителем; не больше MAX_AUTO_REVIEWS автоматических проверок.
function fireFinished(rec) {
  if (!rec.w.parentChatId) return
  rec.w.reviews = (Number(rec.w.reviews) || 0) + 1
  persist(rec, { history: false })
  try {
    hooks.onFinished({ ...view(rec), autoReview: rec.w.reviews <= MAX_AUTO_REVIEWS, reviews: Math.min(rec.w.reviews, MAX_AUTO_REVIEWS), maxAutoReviews: MAX_AUTO_REVIEWS })
  } catch (err) {
    try { hooks.log(`onFinished: ${String(err?.message || err)}`) } catch { /* ignore */ }
  }
}

// Сброс счётчика автоматических проверок: вызывается, когда владелец пишет в чат.
export function resetReviews(parentChatId) {
  for (const rec of records.values()) {
    if (rec.w.parentChatId !== parentChatId || !rec.w.reviews) continue
    rec.w.reviews = 0
    persist(rec, { history: false })
  }
}

// ---------- ночной режим ----------
function toMin(s) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s ?? '').trim())
  return m ? Number(m[1]) * 60 + Number(m[2]) : null
}

export function nightActive(cfg, date = new Date()) {
  if (!cfg || !cfg.enabled) return false
  const from = toMin(cfg.from)
  const to = toMin(cfg.to)
  if (from == null || to == null || from === to) return false
  const now = date.getHours() * 60 + date.getMinutes()
  return from < to ? now >= from && now < to : now >= from || now < to
}

// ---------- история ----------
// Ответы на tool_calls, которых нет (прерывание на середине хода), дописываются с ошибкой.
function repairHistory(history) {
  sanitizeHistory(history)
  const out = []
  for (let i = 0; i < history.length; i += 1) {
    const m = history[i]
    out.push(m)
    if (m?.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const have = new Set()
      let j = i + 1
      while (j < history.length && history[j]?.role === 'tool') {
        have.add(history[j].tool_call_id)
        out.push(history[j])
        j += 1
      }
      for (const tc of m.tool_calls) {
        if (!have.has(tc.id)) {
          out.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify({ error: 'прервано перезапуском программы' }) })
        }
      }
      i = j - 1
    }
  }
  return out
}

const historySize = (history) => JSON.stringify(history).length

function historyAsText(history) {
  const parts = []
  for (const m of history) {
    if (m.role === 'tool') {
      parts.push(`[tool result] ${clip(m.content ?? '', 1500)}`)
      continue
    }
    let s = `[${m.role}] ${typeof m.content === 'string' ? clip(m.content, 3000) : ''}`
    if (Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) s += `\n  -> ${tc.function?.name} ${clip(tc.function?.arguments ?? '', 600)}`
    }
    parts.push(s)
  }
  return parts.join('\n')
}

function tailOf(history) {
  let start = Math.max(0, history.length - TAIL_MESSAGES)
  while (start < history.length) {
    const m = history[start]
    if (m.role === 'user' || (m.role === 'assistant' && !(Array.isArray(m.tool_calls) && m.tool_calls.length))) break
    start += 1
  }
  return history.slice(start)
}

async function compactHistory(rec, conn, signal) {
  const before = historySize(rec.history)
  try {
    const maxChars = Math.floor(0.5 * conn.contextTokens * 3)
    let text = historyAsText(rec.history)
    if (text.length > maxChars) text = text.slice(text.length - maxChars)
    const response = await chatCompletion(
      [{ role: 'system', content: t('worker.compactPrompt') }, { role: 'user', content: text }],
      null, signal, conn
    )
    const summary = extractText(response).trim()
    if (!summary) throw new Error('пустая сводка')
    const progress = readProgress(rec.w.cwd)
    const first = `${rec.w.task}\n\n${summary}` + (progress ? `\n\nPROGRESS.md:\n${progress}` : '')
    rec.history = [
      { role: 'user', content: first },
      { role: 'assistant', content: t('worker.compactAck') },
      ...tailOf(rec.history)
    ]
    const after = historySize(rec.history)
    rec.lastAfter = after
    logLine(rec, `сжато: было ${before}, стало ${after} символов`)
    persist(rec)
  } catch (err) {
    if (signal?.aborted) return
    rec.lastAfter = before
    logLine(rec, `сжатие не удалось: ${String(err?.message || err)}; продолжаю со старой историей`)
  }
}

// ---------- лестница моделей ----------
const LADDER_STATUSES = new Set([401, 402, 403, 429])
const LADDER_RETRY_MS = 15 * 60000

export function httpStatusOf(err) {
  if (typeof err?.status === 'number') return err.status
  const m = /\b(401|402|403|429)\b/.exec(String(err?.message || ''))
  return m ? Number(m[1]) : 0
}

// Подключения ниже текущего в лестнице (порядок config.connections, 0 = сильнейшее).
export function connectionsBelow(connections, id) {
  const list = Array.isArray(connections) ? connections : []
  const i = list.findIndex((c) => c.id === id)
  return i < 0 ? [] : list.slice(i + 1)
}

// Первое живое подключение ниже текущего; health(conn) -> Promise<boolean>.
export async function nextBelowAlive(connections, id, health) {
  for (const c of connectionsBelow(connections, id)) {
    let ok = false
    try { ok = await health(c) } catch { ok = false }
    if (ok) return c
  }
  return null
}

async function healthCheck(conn) {
  try {
    const key = await getConnKey(conn.id)
    const headers = key ? { Authorization: `Bearer ${key}` } : {}
    const r = await fetch(`${conn.baseUrl}/v1/models`, { headers, signal: AbortSignal.timeout(5000) })
    return r.status === 200
  } catch {
    return false
  }
}

function scheduleLadderRetry(rec) {
  if (rec.retryTimer) clearTimeout(rec.retryTimer)
  rec.retryTimer = setTimeout(async () => {
    rec.retryTimer = null
    if (rec.w.status !== 'paused') return
    const conn = getConnection(rec.w.connectionId)
    if (conn && await healthCheck(conn)) {
      if (rec.w.status === 'paused') resumeWorker(rec.w.id)
    } else if (rec.w.status === 'paused') {
      scheduleLadderRetry(rec)
    }
  }, LADDER_RETRY_MS)
  rec.retryTimer.unref?.()
}

// ---------- ошибки ----------
function isNetworkError(err) {
  return NET_CODES.has(err?.code) || NET_CODES.has(err?.cause?.code)
}

function isTransientHttp(err) {
  const s = err?.status
  return s === 408 || s === 429 || (s >= 500 && s < 600)
}

function sleepAbortable(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    signal?.addEventListener('abort', done, { once: true })
  })
}

function raceAbort(promise, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return resolve(false)
    const onAbort = () => resolve(false)
    signal?.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (v) => { signal?.removeEventListener('abort', onAbort); resolve(v) },
      (e) => { signal?.removeEventListener('abort', onAbort); reject(e) }
    )
  })
}

// ---------- цикл ----------
function newMorningId() {
  return 'm' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5)
}

function startLoop(rec) {
  rec.gen = (rec.gen || 0) + 1
  rec.started = true
  rec.finished = false
  rec.ac = new AbortController()
  const gen = rec.gen
  loop(rec, gen).catch((err) => {
    if (rec.gen !== gen) return
    logLine(rec, `ошибка цикла: ${String(err?.message || err)}`)
    setStatus(rec, 'failed', { error: String(err?.message || err) })
  }).finally(() => {
    if (rec.gen === gen) rec.started = false
  })
}

async function loop(rec, gen) {
  const alive = () => rec.gen === gen && rec.w.status === 'running'
  let auto = 0
  let attempt = 0
  let retryMsg = null
  let fiveHundreds = 0
  while (alive()) {
    if (dailyCapReached(rec.w)) {
      logLine(rec, `дневная норма ${rec.w.dailyTurns} ходов выполнена, продолжу после 00:00`)
      persist(rec)
      setStatus(rec, 'paused', { resumeAt: new Date(nextLocalMidnight()).toISOString(), error: '' })
      return
    }
    // сообщение хода
    let msg
    if (retryMsg != null) {
      msg = retryMsg
    } else if (rec.inbox.length > 0) {
      msg = rec.inbox.map((m) => `[${m.from}] ${m.text}`).join('\n\n')
      rec.inbox = []
      persistInbox(rec)
      auto = 0
      rec.deferStreak = 0
      if (rec.history.length === 0) msg = `${rec.w.task}\n\n${msg}`
    } else if (rec.history.length === 0) {
      msg = rec.w.task
    } else {
      if (auto >= MAX_AUTO_TURNS && !(rec.w.dailyTurns > 0)) {
        logLine(rec, `пауза: ${MAX_AUTO_TURNS} ходов подряд без сообщений`)
        setStatus(rec, 'paused')
        return
      }
      auto += 1
      msg = t('worker.continue')
    }

    const conn = getConnection(rec.w.connectionId)
    if (!conn) {
      logLine(rec, 'нет подключения к модели')
      setStatus(rec, 'failed', { error: 'нет подключения к модели' })
      return
    }

    // сжатие
    const size = historySize(rec.history)
    if (size / 3 > 0.7 * conn.contextTokens && !(rec.lastAfter && size < rec.lastAfter * 1.5)) {
      await compactHistory(rec, conn, rec.ac.signal)
      if (!alive()) return
    }

    const turnAc = new AbortController()
    const signal = AbortSignal.any([rec.ac.signal, turnAc.signal])
    const lenBefore = rec.history.length
    try {
      await turnContext.run({ chatId: rec.w.parentChatId || null }, () => runAgentTurn(msg, rec.history, {
        conn,
        cwd: rec.w.cwd,
        turnMode: rec.w.turnMode || '',
        signal,
        idleMs: 330000,
        systemExtra: t('prompt.workerRules') + (rec.w.taskFile ? ' ' + t('prompt.workerTaskFile', { file: rec.w.taskFile }) : ''),
        extraTools: [FINISH_TOOL],
        extraExec: async (name, args) => {
          if (name !== 'worker_finish') return { error: 'unknown tool' }
          rec.w.summary = String(args?.summary ?? '')
          const progressFile = path.join(rec.w.cwd, 'PROGRESS.md')
          if (!fs.existsSync(progressFile)) {
            try {
              const body = `# PROGRESS\n\n- Задача: ${rec.w.task}\n- Итог: ${rec.w.summary}\n- Дата: ${new Date().toISOString().slice(0, 10)}\n`
              fs.writeFileSync(progressFile, body, 'utf8')
              logLine(rec, 'PROGRESS.md создан автоматически')
            } catch (e) {
              logLine(rec, `PROGRESS.md: ${e.message}`)
            }
          }
          rec.finished = true
          turnAc.abort()
          return { ok: true }
        },
        approve: (name, args) => approve(rec, gen, signal, name, args),
        askUser: async () => ({ answer: t('worker.noUser') }),
        onTool: (name, args) => logLine(rec, `инструмент: ${name} ${clip(args, 200)}`),
        onToolResult: (name, result) => logLine(rec, `результат: ${name} ${clip(result, 200)}`),
        onTodo: (todo) => logLine(rec, `todo: ${clip(todo, 200)}`)
      }))
      attempt = 0
      if (rec.w.dailyTurns > 0) {
        const today = localDayKey()
        if (rec.w.turnsDay?.day !== today) rec.w.turnsDay = { day: today, n: 0 }
        rec.w.turnsDay.n += 1
      }
      fiveHundreds = 0
      retryMsg = null
      if (rec.gen !== gen) return
      persist(rec)
      if (rec.finished) {
        logLine(rec, `готово: ${clip(rec.w.summary, 300)}`)
        setStatus(rec, 'done')
        return
      }
      if (rec.w.status !== 'running') return
      persist(rec, { history: false })
      try { hooks.emit('worker_update', view(rec)) } catch { /* ignore */ }
    } catch (err) {
      if (rec.gen !== gen) return
      if (rec.finished) {
        persist(rec)
        logLine(rec, `готово: ${clip(rec.w.summary, 300)}`)
        setStatus(rec, 'done')
        return
      }
      if (rec.w.status !== 'running') return
      const msgText = String(err?.message || err)
      if (err?.code === 'DAILY_LIMIT') {
        logLine(rec, `пауза: ${msgText}; продолжу после 00:00`)
        persist(rec)
        setStatus(rec, 'paused', { error: msgText, resumeAt: new Date(nextLocalMidnight()).toISOString() })
        return
      }
      const hs = httpStatusOf(err)
      if (LADDER_STATUSES.has(hs)) {
        if (rec.history.length > lenBefore) rec.history.length = lenBefore
        const curConn = getConnection(rec.w.connectionId)
        const next = await nextBelowAlive(config.connections || [], rec.w.connectionId, healthCheck)
        if (!alive()) return
        if (next) {
          const oldName = curConn?.name || rec.w.connectionId
          rec.w.connectionId = next.id
          logLine(rec, `${oldName} → ${next.name || next.id}: ${hs}`)
          persist(rec)
          try { hooks.emit('worker_update', view(rec)) } catch { /* ignore */ }
          retryMsg = rec.history.length === 0 ? msg : t('worker.continue')
          attempt = 0
          continue
        }
        logLine(rec, `пауза: ${hs}, нет рабочей ступени ниже; повтор через 15 мин`)
        persist(rec)
        setStatus(rec, 'paused', { error: msgText })
        scheduleLadderRetry(rec)
        return
      }
      if (err?.status === 404) {
        logLine(rec, `ошибка ${err.status}: ${msgText}`)
        persist(rec)
        setStatus(rec, 'failed', { error: msgText })
        return
      }
      if (err?.status === 500) {
        fiveHundreds += 1
        const fixed = sanitizeHistory(rec.history)
        if (fixed) logLine(rec, `история: исправлено невалидных аргументов инструментов: ${fixed}`)
        if (fiveHundreds === 3) {
          // откат хвоста истории до последней границы user / результат инструмента
          let i = rec.history.length
          while (i > 0 && rec.history[i - 1]?.role === 'assistant') i -= 1
          if (i < rec.history.length) {
            rec.history.length = i
            logLine(rec, 'ошибка 500 три раза подряд: отброшен хвост ответов ассистента, повтор')
          }
          fiveHundreds = 3
          retryMsg = msg
          persist(rec)
          continue
        }
        if (fiveHundreds > 3) {
          logLine(rec, 'ошибка 500 не проходит после отката истории; пауза')
          persist(rec)
          setStatus(rec, 'paused', { error: msgText })
          return
        }
      }
      if (isNetworkError(err) || isTransientHttp(err)) {
        // ход не состоялся: убираем висящее пользовательское сообщение, чтобы повторить его же
        if (rec.history.length > lenBefore) rec.history.length = lenBefore
        const min = BACKOFF_MIN[Math.min(attempt, BACKOFF_MIN.length - 1)]
        attempt += 1
        logLine(rec, `нет связи с моделью (${msgText}); повтор через ${min} мин`)
        retryMsg = msg
        persist(rec)
        await sleepAbortable(min * 60000, rec.ac.signal)
        continue
      }
      logLine(rec, `ошибка: ${msgText}`)
      persist(rec)
      setStatus(rec, 'failed', { error: msgText })
      return
    }
  }
}

const MAX_DEFER_STREAK = 3

async function approve(rec, gen, signal, name, args) {
  const policy = hooks.getPolicy() || {}
  const verdict = decide(name, args, policy.mode, rec.w.cwd, policy.allowCommands, rec.w.turnMode || '')
  if (verdict === 'allow') { rec.deferStreak = 0; return true }
  if (nightActive(policy.nightMode) && name.startsWith('screen_')) {
    logLine(rec, `отказ: ${name} недоступен в ночном режиме`)
    return false
  }
  if (nightActive(policy.nightMode)) {
    const list = readMorning()
    const key = JSON.stringify(args ?? null)
    const dup = list.some((x) => x.workerId === rec.w.id && x.tool === name && JSON.stringify(x.args ?? null) === key)
    if (!dup) {
      list.push({ id: newMorningId(), workerId: rec.w.id, tool: name, args, at: new Date().toISOString() })
      writeMorning(list)
      logLine(rec, `отложено до утра: ${name} ${clip(args, 200)}`)
      try { hooks.emit('morning_update', {}) } catch { /* ignore */ }
    } else {
      logLine(rec, `уже отложено, повтор не добавлен: ${name} ${clip(args, 200)}`)
    }
    // подряд отложенные вызовы без другого прогресса: после лимита рабочий встаёт на паузу до утра
    rec.deferStreak = (rec.deferStreak || 0) + 1
    if (rec.deferStreak >= MAX_DEFER_STREAK && rec.w.status === 'running') {
      const msgText = t('worker.pausedDeferred')
      logLine(rec, `пауза: ${msgText}`)
      rec.w.pausedDeferred = true
      setStatus(rec, 'paused', { error: msgText })
      try { rec.ac?.abort() } catch { /* ignore */ }
    }
    return 'deferred'
  }
  setStatus(rec, 'waiting')
  try {
    return await raceAbort(Promise.resolve(hooks.requestApproval(view(rec), name, args)), signal)
  } finally {
    if (rec.gen === gen && rec.w.status === 'waiting') setStatus(rec, 'running')
  }
}

// ---------- публичный API ----------
export function initWorkers(h = {}) {
  hooks = { ...hooks, ...h }
  try {
    fs.mkdirSync(workersDir(), { recursive: true })
    for (const name of fs.readdirSync(workersDir())) {
      if (records.has(name)) continue
      const w = readJson(path.join(dirOf(name), 'worker.json'), null)
      if (!w || !w.id) continue
      const history = readJson(path.join(dirOf(name), 'history.json'), [])
      const inbox = readJson(path.join(dirOf(name), 'inbox.json'), [])
      records.set(w.id, {
        w,
        history: Array.isArray(history) ? history : [],
        inbox: Array.isArray(inbox) ? inbox : [],
        gen: 0,
        started: false
      })
    }
  } catch (err) {
    try { hooks.log(`workers: не удалось прочитать папку: ${String(err?.message || err)}`) } catch { /* ignore */ }
  }
}

// Чистая логика выбора подключения для исполнителя из чата.
// -> { id } | { ask: true } | { fallback: true }
export function resolveWorkerConnection(requested, defaultId, connections, chatConnId = '') {
  const list = Array.isArray(connections) ? connections : []
  const known = (x) => { const v = String(x ?? '').trim(); return v && list.some((c) => c.id === v) ? v : '' }
  const a = known(requested)
  if (a) return { id: a }
  const d = known(defaultId)
  if (d) return { id: d }
  const below = connectionsBelow(list, String(chatConnId ?? ''))
  if (below.length) return { id: below[0].id, ladder: true }
  if (list.length >= 2) return { ask: true }
  return { fallback: true }
}

function pickConnectionId(id) {
  const want = String(id ?? '').trim()
  if (want) {
    const c = getConnection(want)
    if (c && c.id === want) return c.id
  }
  const local = (config.connections || []).find((c) => String(c.baseUrl).startsWith('http://'))
  if (local) return local.id
  return getConnection('')?.id || ''
}

// Текст задачи в рабочей папке: TASK.md, а если там уже чужой TASK.md — TASK-<id>.md. Ошибка не мешает созданию.
function writeTaskFile(rec) {
  try {
    const body = `# ${rec.w.title}\n\n- Worker: ${rec.w.id}\n- Date: ${rec.w.createdAt.slice(0, 10)}\n\n${rec.w.task}\n`
    let name = 'TASK.md'
    const main = path.join(rec.w.cwd, name)
    if (fs.existsSync(main)) {
      let same = false
      try { same = fs.readFileSync(main, 'utf8') === body } catch { /* ignore */ }
      if (!same) name = `TASK-${rec.w.id}.md`
    }
    fs.writeFileSync(path.join(rec.w.cwd, name), body, 'utf8')
    rec.w.taskFile = name
  } catch (err) {
    logLine(rec, `TASK.md: ${String(err?.message || err)}`)
  }
}

export function createWorker({ title, task, cwd, connectionId, foreman = false, parentChatId = '', turnMode = '', dailyTurns = 0 } = {}) {
  const id = 'w' + Date.now().toString(36)
  const dir = path.resolve(String(cwd || '').trim() || process.cwd())
  fs.mkdirSync(dir, { recursive: true })
  const now = new Date().toISOString()
  const rec = {
    w: {
      id,
      title: String(title || '').trim() || String(task || '').trim().slice(0, 60) || id,
      task: String(task || ''),
      connectionId: pickConnectionId(connectionId),
      cwd: dir,
      status: 'running',
      createdAt: now,
      updatedAt: now,
      foreman: Boolean(foreman),
      parentChatId: typeof parentChatId === 'string' ? parentChatId : '',
      turnMode: turnMode === 'phone' ? 'phone' : '',
      reviews: 0,
      lastCheckAt: null,
      summary: '',
      dailyTurns: Number.isInteger(+dailyTurns) && +dailyTurns > 0 ? +dailyTurns : 0,
      turnsDay: null,
      resumeAt: null
    },
    history: [],
    inbox: [],
    gen: 0,
    started: false
  }
  records.set(id, rec)
  writeTaskFile(rec)
  persist(rec)
  persistInbox(rec)
  logLine(rec, `создан: ${rec.w.title}`)
  try { hooks.emit('worker_update', view(rec)) } catch { /* ignore */ }
  startLoop(rec)
  return view(rec)
}

const FINISHED = ['done', 'failed', 'stopped']

// Скрыть из списка только завершённого исполнителя; папка и логи остаются, флаг hidden хранится в worker.json.
export function hideWorker(id) {
  const rec = records.get(id)
  if (!rec) return { error: 'not found', notFound: true }
  if (!FINISHED.includes(rec.w.status)) return { error: 'not finished', running: true }
  rec.w.hidden = true
  persist(rec, { history: false })
  return { ok: true, removed: [id] }
}

export function hideFinishedWorkers() {
  const removed = []
  for (const rec of records.values()) {
    if (rec.w.hidden || !FINISHED.includes(rec.w.status)) continue
    rec.w.hidden = true
    persist(rec, { history: false })
    removed.push(rec.w.id)
  }
  return { ok: true, removed }
}

// ---------- архив: готовые исполнители уходят в архив в 00:00 по местному времени ----------
const ARCHIVABLE = ['done', 'stopped'] // accepted = done с acceptedAt

export function localMidnight(now = Date.now()) {
  const d = new Date(now)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

// Местная дата 'YYYY-MM-DD'.
export function localDayKey(now = Date.now()) {
  const d = new Date(now)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

// Ближайшая местная 00:00 строго после now (через setDate, чтобы не ломаться на переходе DST).
export function nextLocalMidnight(now = Date.now()) {
  const d = new Date(localMidnight(now))
  d.setDate(d.getDate() + 1)
  return d.getTime()
}

// Дневная норма ходов выполнена сегодня.
export function dailyCapReached(w, now = Date.now()) {
  return w.dailyTurns > 0 && w.turnsDay?.day === localDayKey(now) && w.turnsDay.n >= w.dailyTurns
}

function finishTimeOf(w) {
  return Date.parse(w.finishedAt || '') || Date.parse(w.acceptedAt || '') || Date.parse(w.updatedAt || '') || 0
}

// Архивирует готовых, завершившихся до последней местной полуночи. Работающие/ждущие/на паузе/упавшие — никогда.
export function archiveSweep(now = Date.now()) {
  const midnight = localMidnight(now)
  const archived = []
  for (const rec of records.values()) {
    const w = rec.w
    if (w.archivedAt || !ARCHIVABLE.includes(w.status)) continue
    if (finishTimeOf(w) >= midnight) continue
    w.archivedAt = new Date(now).toISOString()
    persist(rec, { history: false })
    archived.push(w.id)
    try { hooks.emit('worker_update', view(rec)) } catch { /* ignore */ }
  }
  return archived
}

let archiveTimer = null
export function startArchiveTimer(nowFn = Date.now) {
  try { archiveSweep(nowFn()) } catch (err) { try { hooks.log(`archive: ${String(err?.message || err)}`) } catch { /* ignore */ } }
  try { resumeDueWorkers(nowFn()) } catch (err) { try { hooks.log(`resume: ${String(err?.message || err)}`) } catch { /* ignore */ } }
  if (archiveTimer) clearInterval(archiveTimer)
  archiveTimer = setInterval(() => {
    try { archiveSweep(nowFn()) } catch (err) { try { hooks.log(`archive: ${String(err?.message || err)}`) } catch { /* ignore */ } }
    try { resumeDueWorkers(nowFn()) } catch (err) { try { hooks.log(`resume: ${String(err?.message || err)}`) } catch { /* ignore */ } }
  }, 60000)
  archiveTimer.unref?.()
  return archiveTimer
}

// «Очистить готовые»: архивировать готовых сразу (только этого чата, если задан chatId).
export function archiveFinishedWorkers(chatId = null, now = Date.now()) {
  const removed = []
  for (const rec of records.values()) {
    const w = rec.w
    if (w.hidden || w.archivedAt || !FINISHED.includes(w.status)) continue
    if (chatId && w.parentChatId !== chatId) continue
    w.archivedAt = new Date(now).toISOString()
    persist(rec, { history: false })
    removed.push(w.id)
    try { hooks.emit('worker_update', view(rec)) } catch { /* ignore */ }
  }
  return { ok: true, removed }
}

// ---------- счётчики чата и общий список «ждёт владельца» ----------
const COUNT_ATTN = ['waiting', 'paused', 'failed']

// Исполнители, у которых уже есть свой пункт ask/approve: отдельный пункт «worker» не нужен (без двойного счёта).
function pendingWorkerIds(attention) {
  const ids = new Set()
  for (const a of attention) if ((a.kind === 'ask' || a.kind === 'approve') && a.workerId) ids.add(a.workerId)
  return ids
}

// attention: пункты ask/approve/morning с chatId (см. gui.js collectAttention).
export function computeChatCounts(chatId, { workers = [], jobs = [], attention = [], now = Date.now() } = {}) {
  const midnight = localMidnight(now)
  let working = 0, attn = 0, doneToday = 0
  const blocked = pendingWorkerIds(attention)
  for (const w of workers) {
    if ((w.parentChatId || null) !== chatId) continue
    if (w.status === 'running') working += 1
    else if (COUNT_ATTN.includes(w.status)) { if (!blocked.has(w.id)) attn += 1 }
    else if (ARCHIVABLE.includes(w.status) && !w.archivedAt && finishTimeOf(w) >= midnight) doneToday += 1
  }
  for (const j of jobs) {
    if ((j.chatId || null) !== chatId || j.hidden) continue
    if (j.status === 'running') working += 1
    else if (j.endedAt && j.endedAt >= midnight) doneToday += 1
  }
  for (const a of attention) if ((a.chatId || null) === chatId) attn += 1
  return { working, attention: attn, doneToday }
}

export function buildAttentionAll({ workers = [], jobs = [], attention = [] } = {}) {
  const items = attention.map((a) => ({ kind: a.kind, id: a.id, chatId: a.chatId || null, text: String(a.text ?? ''), ...(a.workerId ? { workerId: a.workerId } : {}) }))
  const blocked = pendingWorkerIds(attention)
  for (const w of workers) {
    if (!COUNT_ATTN.includes(w.status) || blocked.has(w.id)) continue
    items.push({ kind: 'worker', id: w.id, workerId: w.id, chatId: w.parentChatId || null, text: `${w.title || w.id} (${w.status})` })
  }
  for (const j of jobs) {
    if (j.chatId || j.hidden || !['running', 'failed'].includes(j.status)) continue
    items.push({ kind: 'job', id: j.id, chatId: null, text: `${j.title || j.command} (${j.status})` })
  }
  return { total: items.length, items }
}

export function listWorkers() {
  return [...records.values()].filter((rec) => !rec.w.hidden).map(view).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
}

export function getWorker(id, { messages = 20 } = {}) {
  const rec = records.get(id)
  if (!rec) return null
  let logTail = []
  try {
    logTail = fs.readFileSync(path.join(dirOf(id), 'log.txt'), 'utf8').split('\n').filter(Boolean).slice(-30)
  } catch { /* нет лога */ }
  const n = Math.max(0, Number(messages) || 0)
  return {
    ...view(rec),
    messages: n ? rec.history.slice(-n) : [],
    progress: readProgress(rec.w.cwd),
    logTail
  }
}

export function sendMessage(id, text, from = 'user') {
  const rec = records.get(id)
  if (!rec) return null
  rec.inbox.push({ from, text: String(text ?? ''), at: new Date().toISOString() })
  persistInbox(rec)
  if (rec.w.hidden) { rec.w.hidden = false; persist(rec, { history: false }) }
  logLine(rec, `сообщение от ${from}: ${clip(text, 200)}`)
  if (['done', 'paused', 'stopped'].includes(rec.w.status)) return resumeWorker(id)
  try { hooks.emit('worker_update', view(rec)) } catch { /* ignore */ }
  return view(rec)
}

// Исполнители из чата, которым пора плановая проверка (running/waiting/paused, lastCheckAt старше minutes).
export function workersDueForCheck(minutes, now = Date.now()) {
  const m = Number(minutes)
  if (!(m > 0)) return []
  const out = []
  for (const rec of records.values()) {
    if (!rec.w.parentChatId || !['running', 'waiting', 'paused'].includes(rec.w.status)) continue
    const last = Date.parse(rec.w.lastCheckAt || '') || Date.parse(rec.w.createdAt || '') || 0
    if (now - last >= m * 60000) out.push(rec.w.id)
  }
  return out
}

export function workerLog(id, text) {
  const rec = records.get(id)
  if (rec) logLine(rec, text)
}

export function markChecked(id) {
  const rec = records.get(id)
  if (!rec) return
  rec.w.lastCheckAt = new Date().toISOString()
  persist(rec, { history: false })
}

export function stopWorker(id) {
  const rec = records.get(id)
  if (!rec) return null
  try { rec.ac?.abort() } catch { /* ignore */ }
  if (['running', 'waiting', 'paused'].includes(rec.w.status)) {
    rec.gen += 1 // старый цикл дальше ничего не пишет
    rec.started = false
    logLine(rec, 'остановлен')
    persist(rec)
    setStatus(rec, 'stopped', { resumeAt: null })
  }
  return view(rec)
}

export function resumeWorker(id) {
  const rec = records.get(id)
  if (!rec) return null
  if (!['stopped', 'paused', 'failed', 'done'].includes(rec.w.status)) return view(rec)
  rec.history = repairHistory(rec.history)
  rec.w.error = ''
  rec.w.pausedDeferred = false
  rec.deferStreak = 0
  rec.w.resumeAt = null
  logLine(rec, 'продолжен')
  setStatus(rec, 'running')
  startLoop(rec)
  return view(rec)
}

// Продолжает исполнителей на паузе, у которых наступило время resumeAt (после 00:00).
export function resumeDueWorkers(now = Date.now()) {
  const resumed = []
  for (const rec of records.values()) {
    const w = rec.w
    if (w.status !== 'paused' || !w.resumeAt || !(Date.parse(w.resumeAt) <= now)) continue
    logLine(rec, 'новый день: продолжаю')
    resumeWorker(w.id)
    resumed.push(w.id)
  }
  return resumed
}

export function acceptWorker(id, note) {
  const rec = records.get(id)
  if (!rec) return null
  if (note) rec.w.acceptNote = String(note)
  rec.w.acceptedAt = new Date().toISOString()
  logLine(rec, `принято${note ? ': ' + clip(note, 200) : ''}`)
  if (['running', 'waiting', 'paused', 'stopped', 'failed'].includes(rec.w.status)) {
    // принять = закончить: цикл останавливается, статус done без отчёта наверх (принимает сам родитель)
    try { rec.ac?.abort() } catch { /* ignore */ }
    rec.gen += 1
    rec.started = false
    persist(rec)
    rec.w.status = 'done'
    rec.w.finishedAt = new Date().toISOString()
    persist(rec, { history: false })
    try { hooks.emit('worker_update', view(rec)) } catch { /* ignore */ }
  } else {
    setStatus(rec, rec.w.status)
  }
  return view(rec)
}

export function resumeAllOnStart() {
  for (const rec of records.values()) {
    if (!['running', 'waiting'].includes(rec.w.status) || rec.started) continue
    rec.history = repairHistory(rec.history)
    logLine(rec, 'продолжение после перезапуска программы')
    setStatus(rec, 'running')
    persist(rec)
    startLoop(rec)
  }
}

export function activeCount() {
  let n = 0
  for (const rec of records.values()) if (['running', 'waiting'].includes(rec.w.status)) n += 1
  return n
}

export function listMorning() {
  return readMorning()
}

export async function resolveMorning(itemId, allow) {
  const list = readMorning()
  const item = list.find((x) => x.id === itemId)
  if (!item) return null
  writeMorning(list.filter((x) => x.id !== itemId))
  if (item.chatId && !item.workerId) {
    // элементы проверки бригадира: предложения и отложенные вызовы чата
    const kind = item.kind === 'proposal' ? 'proposal' : 'deferred'
    const out = { ok: true, kind, chatId: item.chatId }
    if (kind === 'proposal') {
      if (allow) out.prefill = `Сделай: ${item.title}\n${item.details || ''}`.trimEnd()
      else if (item.dutyId && typeof hooks.dutyReject === 'function') { try { hooks.dutyReject(item.dutyId, item.title) } catch { /* ignore */ } } else { try { hooks.chatReject(item.chatId, item.title) } catch { /* ignore */ } }
    } else if (allow) {
      const result = await executeTool(item.tool, item.args, undefined, { cwd: item.cwd || process.cwd(), chatId: item.chatId || null })
      const text = `утром разрешено: ${item.tool} → ${clip(result, 300)}`
      try { hooks.chatNote(item.chatId, text) } catch { /* ignore */ }
      out.text = text
    }
    try { hooks.emit('morning_update', {}) } catch { /* ignore */ }
    return out
  }
  const rec = records.get(item.workerId)
  if (rec) {
    let text
    if (allow) {
      const result = await executeTool(item.tool, item.args, undefined, { cwd: rec.w.cwd, chatId: rec.w.parentChatId || null })
      text = `Разрешено: ${item.tool} → ${clip(result, 2000)}`
    } else {
      text = `Отклонено: ${item.tool}`
    }
    rec.inbox.push({ from: 'system', text, at: new Date().toISOString() })
    persistInbox(rec)
    logLine(rec, text)
    // рабочий, вставший на паузу из-за отложенных команд, продолжает, когда его утренние пункты разобраны
    if (rec.w.status === 'paused' && rec.w.pausedDeferred && !readMorning().some((x) => x.workerId === rec.w.id)) resumeWorker(rec.w.id)
  }
  try { hooks.emit('morning_update', {}) } catch { /* ignore */ }
  return { ok: true }
}

// ---------- проверка бригадира (рычажок «Внимание») ----------
export const REVIEW_MARK = '[review] '
export const REVIEW_TOPICS = [
  "the workers' results versus the tasks they were given (if no workers were used: the owner's request versus the actual result in the folder)",
  'tests and checks (`node --check`, `node --test`; no npm, no builds)',
  'errors in log files inside the working folder',
  'code: bugs, indentation, typos, formatting',
  'security (secrets in files, unsafe input handling, permissions)',
  'design and usability',
  'documentation (README, comments, outdated instructions)'
]

export function normTitle(s) {
  return String(s ?? '').toLowerCase().replace(/\s+/g, ' ').replace(/[\s.,;:!?"'`«»()\-]+$/g, '').trim()
}

function normPath(p) {
  return path.resolve(String(p || '')).replace(/[\\/]+$/, '').toLowerCase()
}

export function newSeries(chatId, cwd, now = Date.now()) {
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-')
  return {
    chatId, startedAt: now, rounds: 0, idleRounds: 0, errorStreak: 0, fixed: 0, proposed: 0, deferred: 0,
    fixedList: [], proposedTitles: [], cur: null,
    backup: { dir: path.join(cwd, '.la-review-backup', stamp), saved: new Set() }
  }
}

// Причина остановки серии по ограничителям ('' = можно продолжать).
export function reviewStopReason(series, level, { budgetMin = 120, maxRounds = 20, now = Date.now() } = {}) {
  if (!series) return 'no series'
  if (level === 'heightened' && series.rounds >= 1) return 'one round done'
  if (level !== 'continuous' && level !== 'heightened') return 'level normal'
  if (level === 'continuous' && series.idleRounds >= 2) return 'two rounds in a row without findings'
  if (now - series.startedAt >= budgetMin * 60000) return 'time budget exhausted'
  if (series.rounds >= maxRounds) return 'round limit reached'
  if (series.errorStreak >= 2) return 'two rounds in a row failed'
  return ''
}

// Причина, по которой круг запускать нельзя ('' = можно). turnKind: owner | report | review | check | phone.
export function reviewBlockReason(a) {
  if (!a.series) return 'no series'
  if (a.turnKind === 'phone') return 'phone turn'
  if (a.level !== 'heightened' && a.level !== 'continuous') return 'level normal'
  if (a.conn?.local !== true) return 'connection is not local'
  if (a.chatOrigin === 'phone') return 'phone chat'
  if (a.failed && a.turnKind !== 'review') return 'turn failed' // упавший круг: решает errorStreak
  if (a.aborted) return 'turn stopped'
  if (a.runningWorkers > 0) return 'workers running'
  if (a.pendingReports > 0) return 'reports pending'
  if (a.pendingApprovals > 0 || a.pendingAnswers > 0) return 'approvals or questions pending'
  if (a.phoneQueue > 0) return 'phone queue not empty'
  return reviewStopReason(a.series, a.level, a)
}
export function shouldStartReview(a) {
  return reviewBlockReason(a) === ''
}

// Учёт результата круга. report = {new_findings, fixed, proposed} (числа) или null; added = предложений реально добавлено.
export function applyRoundResult(series, { report = null, failed = false, added = 0 } = {}) {
  series.errorStreak = failed ? series.errorStreak + 1 : 0
  let found = added
  if (report) {
    series.fixed += report.fixed
    found = report.new_findings + report.fixed + Math.max(report.proposed, added)
    series.fixedList.push(...(report.fixedList || []))
  }
  series.idleRounds = found === 0 ? series.idleRounds + 1 : 0
  series.cur = null
  return found
}

export function buildReviewPrompt({ round, continuous, series, rejected = [], proposedTitles = [], workerNote = '' }) {
  const topic = REVIEW_TOPICS[(round - 1) % REVIEW_TOPICS.length]
  const list = (a) => (a.length ? a.slice(-30).map((x) => '- ' + x).join('\n') : '- (none)')
  return [
    `Review round ${round}${continuous ? ' (continuous mode)' : ''}. The work you were asked to do is finished; now check it yourself. Reply in the language the user wrote in.`,
    `Topic of this round: ${topic}.`,
    workerNote,
    'Rules:',
    '- Every finding needs evidence: file:line, or a command and its output. No evidence, no finding.',
    '- Small things (code bugs, indentation, typos, formatting): fix them yourself with edit_file (at most 30 changed lines per edit, existing files in this folder only), then re-check (node --check / node --test).',
    '- Anything bigger, or anything needing the owner\'s decision: call review_propose({title, details, evidence}). Do not do it yourself.',
    '- One command per run_command call; never join commands with ; && or |. Allowed commands are only `node --check <file>` and `node --test [folder]`.',
    '- Do not start workers, background jobs, builds, npm scripts or remote commands. Actions outside the allowed set are deferred to the owner automatically.',
    '- Do not repeat what is listed below.',
    'Already fixed:', list(series.fixedList),
    'Already proposed:', list(proposedTitles),
    'Rejected by the owner:', list(rejected),
    'At the end you MUST call review_report({new_findings, fixed, proposed, summary}) with counts of what this round found, fixed and proposed (0 if nothing). Then give a one-paragraph answer.'
  ].filter((x) => x !== '').join('\n')
}

// Добавляет в «На утро» произвольный элемент проверки; id и время проставляются здесь.
export function addMorningItem(item) {
  const list = readMorning()
  const full = { id: newMorningId(), ...item, at: new Date().toISOString() }
  list.push(full)
  writeMorning(list)
  try { hooks.emit('morning_update', {}) } catch { /* ignore */ }
  return full
}

// review_propose: повтор по нормализованному title в чате и ранее отклонённые заголовки не добавляются.
export function addProposal({ chatId, title, details = '', evidence = '' }, rejected = [], known = []) {
  const clean = String(title ?? '').trim().slice(0, 200)
  if (!clean) return { added: false, reason: 'empty title' }
  const key = normTitle(clean)
  if (rejected.some((x) => normTitle(x) === key)) return { added: false, reason: 'rejected' }
  if (known.some((x) => normTitle(x) === key)) return { added: false, reason: 'duplicate' }
  if (readMorning().some((x) => x.chatId === chatId && x.kind === 'proposal' && normTitle(x.title) === key)) return { added: false, reason: 'duplicate' }
  const item = addMorningItem({ kind: 'proposal', chatId, title: clean, details: String(details ?? '').slice(0, 4000), evidence: String(evidence ?? '').slice(0, 2000) })
  return { added: true, item }
}

// Отложенный вызов круга; точный повтор в том же чате не дублируется.
export function addDeferred({ chatId, cwd, tool, args }) {
  const key = JSON.stringify(args ?? null)
  if (readMorning().some((x) => x.chatId === chatId && x.kind === 'deferred' && x.tool === tool && JSON.stringify(x.args ?? null) === key)) return { added: false }
  return { added: true, item: addMorningItem({ kind: 'deferred', chatId, cwd, tool, args }) }
}

// Дежурство: пункты «На утро» привязаны к dutyId (постоянный id дежурства), а не к чату.
export function updateMorningItem(id, patch) {
  const list = readMorning()
  const it = list.find((x) => x.id === id)
  if (!it) return null
  Object.assign(it, patch)
  writeMorning(list)
  try { hooks.emit('morning_update', {}) } catch { /* ignore */ }
  return it
}

export function listDutyMorning(dutyId) {
  return readMorning().filter((x) => x.dutyId && x.dutyId === dutyId)
}

// После смены чата дежурства пункты переезжают в новый чат.
export function repointDutyMorning(dutyId, chatId) {
  const list = readMorning()
  let n = 0
  for (const it of list) if (it.dutyId && it.dutyId === dutyId && it.chatId !== chatId) { it.chatId = chatId; n++ }
  if (n) { writeMorning(list); try { hooks.emit('morning_update', {}) } catch { /* ignore */ } }
  return n
}
