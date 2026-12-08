import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { profile } from './profile.js'

// Клиент центра памяти (необязательный сервис долгосрочной памяти). Выключен, пока не задан адрес:
// в файле конфигурации (поле base) или в профиле сборки (memBase). Файл: env LOCAL_AGENT_MEM_CONFIG > profile.memConfig > ~/.local-agent/memcenter.json.
const CFG_FILE = process.env.LOCAL_AGENT_MEM_CONFIG
  || profile.memConfig
  || path.join(os.homedir(), '.local-agent', 'memcenter.json')

function loadCfg() {
  try { return JSON.parse(fs.readFileSync(CFG_FILE, 'utf8')) } catch { return null }
}

const cfg = loadCfg()
const BASE = cfg?.base || profile.memBase || ''
const ENABLED = !!cfg && !!BASE
const IDS = { team_id: cfg?.team_id, agent_id: cfg?.agent_id, user_id: cfg?.user_id }
const DISABLED = 'отключён (не задан адрес центра памяти)'
const MAX_BRIEF = 8000
const RULES = 'Правила работы с центром памяти: перед работой по теме ищи mem_search; инструкции (L2) читай mem_read, список смотри в mem_ls; проверенные устойчивые выводы и инструкции записывай через mem_write (короткий путь вида Тема-Что.md, без паролей и ключей); память общая с Claude — не удаляй и не переписывай чужое без просьбы владельца.'

let briefText = ''
let briefAt = 0
let lastError = ''
let failAt = 0

async function api(p, body = {}, timeoutMs = 15000) {
  if (!ENABLED) throw new Error(DISABLED)
  const res = await fetch(BASE + p, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-tdai-service-id': 'default', Authorization: 'Bearer ' + (cfg.gateway_key || 'local') },
    body: JSON.stringify({ ...IDS, ...body }),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const j = await res.json().catch(() => ({ code: res.status, message: 'non-json response' }))
  if (j.code !== 0) throw new Error(`${p}: ${j.code} ${j.message}`)
  return j.data
}

const fail = (err) => ({ error: 'Центр памяти: ' + String(err?.message || err) })

export async function refreshBrief() {
  if (!ENABLED) return
  try {
    const core = await api('/v3/core/read')
    const ls = await api('/v3/scenario/ls')
    const at = await api('/v3/atomic/query', { limit: 20 })
    const coreSec = core?.content ? '## Ядро (L3)\n' + String(core.content).trim() : ''
    const scenes = (ls?.entries || []).filter((e) => !e.path.endsWith('/'))
      .map((e) => `- ${e.path} [${(e.updated_at || '').slice(0, 10)}] ${e.summary || ''}`.trimEnd())
    const sceneSec = scenes.length ? '## Сцены (L2)\n' + scenes.join('\n') : ''
    const facts = (at?.items || []).map((a) => `- [${a.type}] ${a.content}`)
    const build = () => [coreSec, sceneSec, facts.length ? '## Последние факты (L1)\n' + facts.join('\n') : ''].filter(Boolean).join('\n\n')
    let text = build()
    while (text.length > MAX_BRIEF && facts.length) { facts.pop(); text = build() }
    briefText = text.slice(0, MAX_BRIEF)
    briefAt = Date.now()
    lastError = ''
    failAt = 0
  } catch (err) {
    lastError = String(err?.message || err)
    failAt = Date.now()
  }
}

export async function ensureBrief(maxAgeMs = 10 * 60000) {
  if (!ENABLED) return
  if (Date.now() - briefAt < maxAgeMs) return
  if (failAt && Date.now() - failAt < 60000) return
  let timer
  const limit = new Promise((resolve) => { timer = setTimeout(resolve, 8000) })
  try {
    await Promise.race([refreshBrief(), limit])
  } catch { /* ignore */ } finally {
    clearTimeout(timer)
  }
}

export function centerBlock() {
  if (!ENABLED) return ''
  if (briefText) return 'Центр памяти (общая долгосрочная память):\n' + briefText + '\n' + RULES
  if (lastError) return 'Центр памяти недоступен (' + lastError + '). Скажи об этом владельцу и работай по локальным заметкам.'
  return ''
}

export async function memSearch({ query, limit } = {}) {
  try {
    const q = String(query ?? '').trim()
    if (!q) return { error: 'Центр памяти: нужен query' }
    let n = Math.floor(Number(limit))
    if (!Number.isFinite(n) || n < 1) n = 6
    n = Math.min(n, 10)
    const a = await api('/v3/atomic/search', { query: q, limit: n })
    const c = await api('/v3/conversation/search', { query: q, limit: n })
    return {
      facts: (a?.items || []).map((x) => ({ type: x.type, content: x.content })),
      dialogs: (c?.messages || []).map((m) => ({
        date: (m.timestamp || m.recorded_at || '').slice(0, 10),
        role: m.role,
        text: String(m.content || '').slice(0, 500)
      }))
    }
  } catch (err) {
    return fail(err)
  }
}

export async function memLs({ prefix } = {}) {
  try {
    const ls = await api('/v3/scenario/ls', prefix ? { path_prefix: String(prefix) } : {})
    return {
      files: (ls?.entries || []).filter((e) => !e.path.endsWith('/'))
        .map((e) => ({ path: e.path, updated: (e.updated_at || '').slice(0, 10), summary: e.summary || '' }))
    }
  } catch (err) {
    return fail(err)
  }
}

export async function memRead({ path: p } = {}) {
  try {
    const target = String(p ?? '').trim()
    if (!target) return { error: 'Центр памяти: нужен path' }
    const r = await api('/v3/scenario/read', { path: target })
    if (r?.content == null) return { error: 'нет такого файла' }
    return { path: target, content: String(r.content).slice(0, 30000) }
  } catch (err) {
    return fail(err)
  }
}

// Новый путь L2 сервер не создаёт: текст уходит в диалоги Центра (L0) и находится через mem_search.
async function storeL0(target, text, summary) {
  const sid = 'doc-local-agent-' + target.replace(/\.md$/i, '').toLowerCase().replace(/\s+/g, '-')
  const ts = new Date().toISOString()
  const msgs = [{ role: 'user', content: 'Запомни документ «' + target + '»' + (summary ? ': ' + summary : '') + '. Это проверенная запись локального агента.', timestamp: ts }]
  for (let i = 0; i < text.length; i += 7500) msgs.push({ role: 'assistant', content: '[' + target + ']\n' + text.slice(i, i + 7500), timestamp: ts })
  await api('/v3/conversation/add', { session_id: sid, messages: msgs })
  return { ok: true, stored: 'L0', path: target, note: 'Нового файла L2 нет: текст сохранён в диалоги Центра и найдётся через mem_search; L2 создаёт конвейер Центра.' }
}

export async function memWrite({ path: p, content, summary } = {}) {
  try {
    const target = String(p ?? '').trim()
    if (!target) throw new Error('нужен path')
    if (target.includes('..')) throw new Error('путь не должен содержать ..')
    if (!target.endsWith('.md')) throw new Error('путь должен заканчиваться на .md')
    const text = typeof content === 'string' ? content : ''
    if (!text.trim()) throw new Error('content пустой')
    const body = { path: target, content: text }
    if (summary) body.summary = String(summary)
    let r
    try {
      r = await api('/v3/scenario/write', body)
    } catch (err) {
      if (!/not found/i.test(String(err?.message || err))) throw err
      return await storeL0(target, text, summary)
    }
    return { ok: true, path: r?.path ?? target, version: r?.version }
  } catch (err) {
    return fail(err)
  }
}

// Пишет ход диалога в L0; не бросает исключений, ошибки уходят в lastError.
export function logTurn(sessionId, userText, assistantText) {
  return (async () => {
    try {
      if (!ENABLED) return
      const msgs = []
      const add = (role, raw) => {
        const c = String(raw ?? '').trim().replace(/^\[screenshot\]\s*/, '').trim()
        if (!c) return
        const ts = new Date().toISOString()
        for (let i = 0; i < c.length; i += 7500) msgs.push({ role, content: c.slice(i, i + 7500), timestamp: ts })
      }
      add('user', userText)
      add('assistant', assistantText)
      if (!msgs.length) return
      await api('/v3/conversation/add', { session_id: sessionId, messages: msgs })
    } catch (err) {
      lastError = String(err?.message || err)
    }
  })()
}

if (ENABLED) refreshBrief().catch(() => {})
