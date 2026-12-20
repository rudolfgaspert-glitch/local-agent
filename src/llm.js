import fs from 'node:fs'
import path from 'node:path'
import { config, getApiKey, getConnection, getConnKey, appDataDir, connVision } from './config.js'
import { t } from './i18n/index.js'

const NETWORK_ERRORS = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN',
  'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'ECONNABORTED'
])

function isRetryable(err) {
  if (!err) return false
  if (err.name === 'TimeoutError' || err.name === 'AbortError') return true
  const code = err.cause?.code || err.code
  if (code && NETWORK_ERRORS.has(code)) return true
  return /fetch failed|network|socket hang up/i.test(String(err.message || err))
}

async function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// Для модели без vision: image_url-части заменяются текстом «[изображение]» (копия, история не меняется).
export function stripImages(messages) {
  return messages.map((m) => {
    if (!m || !Array.isArray(m.content)) return m
    const parts = m.content.map((p) => (p && p.type === 'image_url' ? { type: 'text', text: t('ui.imagePlaceholder') } : p))
    const onlyText = parts.every((p) => p && p.type === 'text')
    return { ...m, content: onlyText ? parts.map((p) => p.text).join('\n') : parts }
  })
}

function prepareMessages(messages, conn) {
  return connVision(conn) ? messages : stripImages(messages)
}

function resolveConn(conn) {
  if (conn) return conn
  const active = getConnection('')
  if (active) return active
  return { id: '', baseUrl: config.baseUrl, model: config.model }
}

function serverLabel(conn) {
  if (conn.name) return conn.name
  try {
    return new URL(conn.baseUrl).host
  } catch {
    return conn.baseUrl || ''
  }
}

export function friendlyError(status, bodyText, conn) {
  const c = resolveConn(conn)
  const server = serverLabel(c)
  const text = String(bodyText || '')
  let key
  const vars = { server }
  if (status === 404 && /model/i.test(text)) {
    key = 'ui.errModelMissing'
    vars.model = c.model
  } else if (status === 404) {
    key = 'ui.errNoApi'
  } else if (status === 401 || status === 403) {
    key = 'ui.errKey'
  } else if (status === 429) {
    key = 'ui.errRateLimit'
  } else {
    key = 'ui.errServer'
    vars.status = status
  }
  const err = new Error(t(key, vars))
  err.status = status
  err.detail = text.slice(0, 300)
  return err
}

function linkError(err, conn) {
  if (!isRetryable(err) || err.status !== undefined) return err
  if (err.name === 'AbortError' || err.name === 'TimeoutError') return err
  const e = new Error(t('ui.errNoLink', { server: serverLabel(conn) }))
  e.code = err.code ?? err.cause?.code
  e.cause = err.cause ?? err
  return e
}

function usageFile() {
  return path.join(appDataDir, 'usage.json')
}

function localDay(d = new Date()) {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function readUsage() {
  try {
    return JSON.parse(fs.readFileSync(usageFile(), 'utf8')) || {}
  } catch {
    return {}
  }
}

export function usageToday(connId) {
  const data = readUsage()
  return data[localDay()]?.[connId] || 0
}

function countUsage(conn) {
  try {
    const data = readUsage()
    const today = localDay()
    const day = data[today] || {}
    day[conn.id] = (day[conn.id] || 0) + 1
    data[today] = day
    const cutoff = localDay(new Date(Date.now() - 7 * 24 * 60 * 60 * 1000))
    for (const k of Object.keys(data)) {
      if (k < cutoff) delete data[k]
    }
    fs.mkdirSync(appDataDir, { recursive: true })
    fs.writeFileSync(usageFile(), JSON.stringify(data, null, 2))
  } catch { /* ignore */ }
}

function checkDailyLimit(conn) {
  if (!(conn.dailyLimit > 0)) return
  if (usageToday(conn.id) >= conn.dailyLimit) {
    const err = new Error(t('ui.errDailyLimit', { server: serverLabel(conn), limit: conn.dailyLimit }))
    err.code = 'DAILY_LIMIT'
    throw err
  }
}

async function authHeaders(conn) {
  const key = conn.id ? await getConnKey(conn.id) : await getApiKey()
  const headers = { 'Content-Type': 'application/json' }
  if (key) headers.Authorization = `Bearer ${key}`
  return headers
}

export async function chatCompletion(messages, tools, signal, conn) {
  conn = resolveConn(conn)
  checkDailyLimit(conn)
  const headers = await authHeaders(conn)
  const body = {
    model: conn.model,
    messages: prepareMessages(messages, conn),
    stream: false,
    max_tokens: config.maxOutputTokens
  }
  if (tools) body.tools = tools

  const maxAttempts = 3
  let lastError
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const response = await fetch(`${conn.baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(300000)]) : AbortSignal.timeout(300000)
      })

      if (!response.ok) {
        const text = (await response.text()).slice(0, 500)
        throw friendlyError(response.status, text, conn)
      }
      countUsage(conn)

      return await response.json()
    } catch (err) {
      lastError = err
      if (signal?.aborted) throw err
      if (attempt < maxAttempts && isRetryable(err)) {
        await sleep(1000 * attempt)
        continue
      }
      throw linkError(err, conn)
    }
  }
  throw lastError
}

export function extractToolCalls(response) {
  return response?.choices?.[0]?.message?.tool_calls || []
}

export function extractText(response) {
  return response?.choices?.[0]?.message?.content || ''
}

export function extractReasoning(response) {
  return response?.choices?.[0]?.message?.reasoning_content || ''
}

export function extractFinishReason(response) {
  return response?.choices?.[0]?.finish_reason || ''
}
// baseUrl серверов, которые отвергли stream_options: дальше шлём без него
const noStreamUsage = new Set()

export async function chatCompletionStream(messages, tools, signal, onDelta, conn) {
  conn = resolveConn(conn)
  checkDailyLimit(conn)
  const headers = await authHeaders(conn)
  const body = {
    model: conn.model,
    messages: prepareMessages(messages, conn),
    stream: true,
    max_tokens: config.maxOutputTokens
  }
  if (tools) body.tools = tools
  const withUsage = !noStreamUsage.has(conn.baseUrl)

  const maxAttempts = 3
  let lastError
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let gotChunk = false
    let content = ''
    // idle-таймаут вместо общего: 120 с до первого чанка, 60 с между чанками
    const idle = new AbortController()
    let idleFired = false
    let idleTimer = null
    const armIdle = (ms) => {
      clearTimeout(idleTimer)
      idleTimer = setTimeout(() => { idleFired = true; idle.abort() }, ms)
    }
    armIdle(config.llmFirstChunkMs)
    try {
      const response = await fetch(`${conn.baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify(withUsage ? { ...body, stream_options: { include_usage: true } } : body),
        signal: signal ? AbortSignal.any([signal, idle.signal]) : idle.signal
      })

      if (!response.ok) {
        const text = (await response.text()).slice(0, 500)
        if (withUsage && response.status === 400 && text.includes('stream_options')) {
          // сервер не понимает stream_options: помним его и повторяем попытку без него
          noStreamUsage.add(conn.baseUrl)
          clearTimeout(idleTimer)
          attempt -= 1
          continue
        }
        throw friendlyError(response.status, text, conn)
      }
      countUsage(conn)

      let reasoning = ''
      let finishReason = ''
      let usage
      const calls = []
      const decoder = new TextDecoder()
      let buffer = ''

      const handleLine = (line) => {
        line = line.trim()
        if (!line.startsWith('data:')) return
        const payload = line.slice(5).trim()
        if (!payload || payload === '[DONE]') return
        let chunk
        try {
          chunk = JSON.parse(payload)
        } catch {
          return
        }
        if (chunk?.usage) usage = chunk.usage
        const choice = chunk?.choices?.[0]
        if (!choice) return
        const delta = choice.delta || {}
        if (delta.reasoning_content) {
          reasoning += delta.reasoning_content
          if (typeof onDelta === 'function') onDelta({ type: 'reasoning', text: delta.reasoning_content })
        }
        if (delta.content) {
          content += delta.content
          if (typeof onDelta === 'function') onDelta({ type: 'text', text: delta.content })
        }
        for (const tc of delta.tool_calls || []) {
          const idx = tc.index ?? 0
          const slot = calls[idx] || (calls[idx] = { id: '', type: 'function', function: { name: '', arguments: '' } })
          if (tc.id) slot.id = tc.id
          if (tc.function?.name) slot.function.name += tc.function.name
          if (tc.function?.arguments) slot.function.arguments += tc.function.arguments
          if (tc.function?.arguments && typeof onDelta === 'function') onDelta({ type: 'tool_args', text: '' })
        }
        if (choice.finish_reason) finishReason = choice.finish_reason
      }

      for await (const part of response.body) {
        gotChunk = true
        armIdle(config.llmIdleMs)
        buffer += decoder.decode(part, { stream: true })
        let nl
        while ((nl = buffer.indexOf('\n')) >= 0) {
          handleLine(buffer.slice(0, nl))
          buffer = buffer.slice(nl + 1)
        }
      }
      buffer += decoder.decode()
      if (buffer) handleLine(buffer)

      const toolCalls = calls.filter(Boolean).map((c, i) => ({ ...c, id: c.id || `call_${i}` }))
      const message = { role: 'assistant', content, reasoning_content: reasoning }
      if (toolCalls.length > 0) message.tool_calls = toolCalls
      clearTimeout(idleTimer)
      return { choices: [{ message, finish_reason: finishReason }], usage }
    } catch (err) {
      clearTimeout(idleTimer)
      if (idleFired && !signal?.aborted) {
        err = new Error(gotChunk ? 'LLM перестала отвечать (нет данных ' + config.llmIdleMs / 1000 + ' с)' : 'LLM не ответила за ' + config.llmFirstChunkMs / 1000 + ' с')
        err.code = 'ETIMEDOUT'
      }
      lastError = err
      if (signal?.aborted) {
        try { err.partialText = content } catch { /* ignore */ }
        throw err
      }
      if (!gotChunk && attempt < maxAttempts && isRetryable(err)) {
        await sleep(1000 * attempt)
        continue
      }
      throw idleFired ? err : linkError(err, conn)
    }
  }
  throw lastError
}
