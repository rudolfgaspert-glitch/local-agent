import os from 'node:os'
import { config, connVision, getConnection } from './config.js'
import { hasScreenHosts, SCREEN_ACTIONS, SCREEN_ACTION_LIMIT } from './screen.js'
import { t, languageName } from './i18n/index.js'
import { chatCompletion, chatCompletionStream, extractToolCalls, extractText, extractReasoning } from './llm.js'
import { getToolDefinitions, executeTool, memoryBlock, redactDeep } from './tools.js'
import { redactSecrets } from './secrets.js'
import { skillsBlock } from './skills.js'
import { ensureBrief, centerBlock } from './memcenter.js'

// Значения по умолчанию хранятся в src/i18n/<язык>.json — на языке интерфейса:
//   prompt.builtIn        — встроенный системный промпт;
//   prompt.defaultRules   — правила выбора инструментов (defaults/default-rules.txt);
//   prompt.defaultExamples— образцы поведения (defaults/default-examples.md).
function builtInPrompt() {
  return t('prompt.builtIn')
}
// Строка «Отвечай на <языке>» — на языке самого промпта.
function languageLine() {
  return t('prompt.languageLine', { lang: languageName(config.language, config.language) })
}
// Правила по умолчанию. В значениях есть плейсхолдер {langLine} — последняя строка правил,
// на которой стоит строка языка; она подставляется один раз, в конце правил.
export function defaultToolRules() {
  return t('prompt.defaultRules', { langLine: languageLine() })
}
function defaultExamples() {
  return t('prompt.defaultExamples')
}

// Ход с телефона: решение политики запрашивается для КАЖДОГО инструмента, кроме этих внутренних.
const PHONE_NO_APPROVE = new Set(['todo', 'ask_user', 'use_skill', 'mem_search', 'mem_ls', 'mem_read'])
const REVIEW_NO_APPROVE = new Set(['todo', 'use_skill', 'mem_search', 'mem_ls', 'mem_read', 'review_propose', 'review_report'])
const REVIEW_EXTRA = new Set(['review_propose', 'review_report'])
const REVIEW_HIDDEN = /^(worker_|job_|screen_|phone_)/
const APPROVAL_TOOLS =new Set(['run_command', 'write_file', 'edit_file', 'ssh', 'remote_ps', 'memory_add', 'memory_remove', 'mem_write', 'job_start', 'job_stop', 'screen_click', 'screen_type', 'screen_key', 'phone_send', 'phone_note'])

// Системный промпт запроса к модели. Порядок блоков: промпт → правила выбора инструментов →
// строка языка → образцы поведения → SSH-хосты → сеть пользователя → память.
// Пустое поле настроек = значение по умолчанию (встроенный промпт, правила, образцы).
// Результат уходит в messages[0] = { role: 'system', content: buildSystemPrompt() } (см. runTurn).
export function buildSystemPrompt(extra = '') {
  const parts = [config.systemPrompt.trim() || builtInPrompt()]
  // Правила: свои или по умолчанию. В значениях по умолчанию плейсхолдер {langLine} уже заменён
  // на строку языка, поэтому отдельная строка языка добавляется только для пользовательских правил.
  const rules = config.toolRules.trim()
  parts.push(rules ? `${rules}\n\n${languageLine()}` : defaultToolRules())
  const examples = (config.behaviourExamples ?? '').trim() || defaultExamples()
  if (examples) parts.push(`${t('prompt.examplesHead')}\n${examples}`)
  if (config.sshHosts.length > 0) {
    const list = config.sshHosts.map((h) => `${h.alias} → ${h.host}`).join(', ')
    parts.push(`${t('ui.sshRule')} (${list})${t('ui.sshRuleBody')}`)
  }
  let me = ''
  try { me = os.userInfo().username } catch { /* ignore */ }
  parts.push(t('ui.thisPc', { host: os.hostname(), user: me }))
  if (config.winHosts.length > 0) {
    parts.push(t('ui.remoteWinRule', { list: config.winHosts.map((h) => `${h.alias} -> ${h.host}`).join(', ') }))
  }
  if (hasScreenHosts()) parts.push(t('ui.screenRule'))
  if (config.networkHint) parts.push(`${t('ui.userNetwork')} ${config.networkHint}`)
  parts.push(skillsBlock())
  let prompt = parts.filter(Boolean).join('\n\n')
  const center = centerBlock()
  if (center) prompt += '\n\n' + center
  const mem = memoryBlock()
  if (mem) prompt += '\n\n' + mem
  return extra ? prompt + '\n\n' + extra : prompt
}

// Сторожок: ход прерывается, если нет активности (дельты LLM, старт/конец инструмента) turnIdleMs.
// Пока работает инструмент или ждёт подтверждения пользователь — тишина не считается.
export async function runAgentTurn(userMessage, history, optsOrOnIteration, legacyOnTool) {
  const base = typeof optsOrOnIteration === 'function'
    ? { onIteration: optsOrOnIteration, onTool: legacyOnTool }
    : (optsOrOnIteration || {})
  const idleMs = base.idleMs || config.turnIdleMs
  const ac = new AbortController()
  const userSignal = base.signal
  const forward = () => ac.abort()
  if (userSignal) {
    if (userSignal.aborted) ac.abort()
    else userSignal.addEventListener('abort', forward, { once: true })
  }
  let last = Date.now()
  let busyTools = 0
  let fired = false
  const touch = () => { last = Date.now() }
  const opts = {
    ...base,
    signal: ac.signal,
    onIteration: (i) => { touch(); base.onIteration?.(i) },
    onTool: (n, a, id) => { busyTools += 1; touch(); base.onTool?.(n, a, id) },
    onToolResult: (n, r, id) => { busyTools = Math.max(0, busyTools - 1); touch(); base.onToolResult?.(n, r, id) },
    approve: base.approve
      ? async (n, a) => { busyTools += 1; try { return await base.approve(n, a) } finally { busyTools = Math.max(0, busyTools - 1); touch() } }
      : undefined,
    askUser: base.askUser
      ? async (q, o, t) => { busyTools += 1; try { return await base.askUser(q, o, t) } finally { busyTools = Math.max(0, busyTools - 1); touch() } }
      : undefined
  }
  if (typeof base.onDelta === 'function') opts.onDelta = (d) => { touch(); base.onDelta(d) }
  const poll = Math.max(50, Math.min(5000, Math.floor(idleMs / 4)))
  const timer = setInterval(() => {
    if (busyTools === 0 && Date.now() - last > idleMs && !ac.signal.aborted) {
      fired = true
      base.onWatchdog?.()
      ac.abort()
    }
  }, poll)
  try {
    try { await ensureBrief() } catch { /* центр памяти не должен ломать ход */ }
    const result = await runTurn(userMessage, history, opts)
    if (fired) {
      const text = t('ui.interrupted', { sec: Math.round(idleMs / 1000) })
      history.push({ role: 'assistant', content: text })
      return { ...result, text, watchdog: true }
    }
    return result
  } catch (err) {
    if (fired) {
      const text = t('ui.interrupted', { sec: Math.round(idleMs / 1000) })
      history.push({ role: 'assistant', content: text })
      return { text, reasoning: '', iterations: 0, watchdog: true }
    }
    throw err
  } finally {
    clearInterval(timer)
    if (userSignal) userSignal.removeEventListener('abort', forward)
  }
}

const SHOT_TAG = '[screenshot]'
// Оставляет в истории только последние keep сообщений со скриншотами, старые заменяет текстом (экономия контекста).
function dropOldShots(history, keep) {
  const idx = []
  history.forEach((m, i) => { if (m && m.role === 'user' && Array.isArray(m.content) && m.content[0]?.text?.startsWith(SHOT_TAG)) idx.push(i) })
  for (const i of idx.slice(0, Math.max(0, idx.length - keep))) history[i] = { role: 'user', content: t('ui.imagePlaceholder') }
}

// Аргументы вызова инструмента должны быть валидным JSON, иначе сервер модели отвечает 500 на всю историю.
export function argsValid(a) {
  if (a === undefined || a === null) return true
  if (typeof a !== 'string') return false
  if (a.trim() === '') return false
  try { JSON.parse(a); return true } catch { return false }
}

// Заменяет невалидные arguments в assistant.tool_calls на "{}". Возвращает число исправлений.
export function sanitizeHistory(history) {
  let n = 0
  for (const m of history || []) {
    if (m?.role !== 'assistant' || !Array.isArray(m.tool_calls)) continue
    for (const tc of m.tool_calls) {
      if (!tc?.function) continue
      if (!argsValid(tc.function.arguments) || tc.function.arguments == null) { tc.function.arguments = '{}'; n += 1 }
    }
  }
  return n
}

const BAD_ARGS_ERROR = 'invalid JSON in tool arguments (probably cut off). Send the call again with shorter content; for big files write in parts (write_file then edit_file / append).'

async function runTurn(userMessage, history, opts) {
  const { onIteration, onTool, onToolResult, onDelta, approve, signal } = opts
  const isReview = opts.turnMode === 'review'
  const ctx = { askUser: opts.askUser, onTodo: opts.onTodo, cwd: opts.cwd, vision: connVision(opts.conn || getConnection('')) }
  if (isReview) { ctx.turnMode = 'review'; ctx.reviewBackup = opts.reviewBackup }
  let screenActions = 0
  // круг проверки: без исполнителей, фоновых задач, экрана и телефона; из дополнительных — только review_*
  const extraTools = (Array.isArray(opts.extraTools) ? opts.extraTools : []).filter((x) => !isReview || REVIEW_EXTRA.has(x?.function?.name))
  const extraNames = new Set(extraTools.map((x) => x?.function?.name))
  const baseDefs = () => (isReview ? getToolDefinitions().filter((x) => !REVIEW_HIDDEN.test(x?.function?.name || '')) : getToolDefinitions())
  const toolDefs = () => (extraTools.length ? [...baseDefs(), ...extraTools] : baseDefs())
  const stopped = (reasoning, iterations) => ({ text: t('ui.stopping'), reasoning, iterations })

  history.push({ role: 'user', content: userMessage })

  let reasoning = ''

  for (let iteration = 1; iteration <= config.maxIterations; iteration += 1) {
    if (signal?.aborted) return stopped(reasoning, iteration - 1)
    if (typeof onIteration === 'function') onIteration(iteration)

    sanitizeHistory(history)
    const messagesWithSystem = [{ role: 'system', content: buildSystemPrompt(opts.systemExtra) }, ...history]
    let response
    try {
      response = typeof onDelta === 'function'
        ? await chatCompletionStream(messagesWithSystem, toolDefs(), signal, onDelta, opts.conn)
        : await chatCompletion(messagesWithSystem, toolDefs(), signal, opts.conn)
    } catch (err) {
      if (signal?.aborted) {
        const partial = typeof err?.partialText === 'string' ? err.partialText : ''
        if (partial.trim()) {
          const full = partial + '\n\n' + t('ui.stopping')
          history.push({ role: 'assistant', content: full })
          return { text: full, reasoning, iterations: iteration }
        }
        return stopped(reasoning, iteration)
      }
      throw err
    }
    const toolCalls = extractToolCalls(response)
    const text = extractText(response)
    reasoning = extractReasoning(response)

    if (toolCalls.length > 0) {
      const badArgs = new Set()
      for (const tc of toolCalls) {
        if (tc?.function && (typeof tc.function.arguments !== 'string' || !argsValid(tc.function.arguments) || tc.function.arguments.trim() === '')) {
          if (typeof tc.function.arguments === 'string' && tc.function.arguments.trim() === '') { /* пустые аргументы = {} */ tc.function.arguments = '{}'; continue }
          badArgs.add(tc.id)
          tc.function.arguments = '{}'
        }
      }
      history.push({ role: 'assistant', content: text || null, tool_calls: toolCalls })
      const pendingShots = []

      for (const toolCall of toolCalls) {
        if (signal?.aborted) {
          history.push({ role: 'tool', tool_call_id: toolCall.id, content: JSON.stringify({ error: t('ui.stoppingTool') }) })
          continue
        }
        const name = toolCall.function.name
        if (badArgs.has(toolCall.id)) {
          const r = { error: BAD_ARGS_ERROR }
          if (typeof onTool === 'function') onTool(name, {}, toolCall.id)
          if (typeof onToolResult === 'function') onToolResult(name, r, toolCall.id, null)
          history.push({ role: 'tool', tool_call_id: toolCall.id, content: JSON.stringify(r) })
          continue
        }
        let args = {}
        try {
          args = JSON.parse(toolCall.function.arguments)
        } catch (err) {
          args = {}
        }
        if (typeof onTool === 'function') onTool(name, args, toolCall.id)

        let result
        let allowed = true
        const isExtra = extraNames.has(name) && typeof opts.extraExec === 'function'
        const overLimit = SCREEN_ACTIONS.has(name) && (screenActions += 1) > SCREEN_ACTION_LIMIT
        if (!isExtra && !overLimit && typeof approve === 'function' && (APPROVAL_TOOLS.has(name) || (opts.turnMode === 'phone' && !PHONE_NO_APPROVE.has(name)) || (isReview && !REVIEW_NO_APPROVE.has(name)))) {
          allowed = await approve(name, args)
        }
        const noApprover = SCREEN_ACTIONS.has(name) && typeof approve !== 'function'
        if (noApprover) {
          result = { error: t('ui.approvalDenied') }
        } else if (overLimit) {
          result = { error: t('ui.screenLimit', { max: SCREEN_ACTION_LIMIT }) }
        } else if (isExtra) {
          try { result = await opts.extraExec(name, args) } catch (err) { result = { error: String(err?.message || err) } }
        } else if (allowed === 'deferred') {
          result = { deferred: t('worker.deferred') }
        } else if (allowed) {
          result = await executeTool(name, args, signal, ctx)
        } else {
          result = { error: t('ui.approvalDenied') }
        }
        // скриншот: картинка уходит в UI и модели отдельным user-сообщением, а не в JSON результата
        let shot = null
        if (result && typeof result === 'object' && typeof result.image === 'string') {
          shot = result.image
          result = { ...result }
          delete result.image
        }
        // ход с телефона: модель и история видят только замаскированный результат
        if (opts.turnMode === 'phone') result = redactDeep(result)
        if (typeof onToolResult === 'function') onToolResult(name, result, toolCall.id, shot)
        history.push({
          role: 'tool',
          tool_call_id: toolCall.id,
          content: JSON.stringify(result)
        })
        if (shot) pendingShots.push(shot)
      }
      if (pendingShots.length > 0) {
        dropOldShots(history, 1)
        history.push({
          role: 'user',
          content: [{ type: 'text', text: SHOT_TAG + ' ' + t('ui.screenShotNote') }, ...pendingShots.map((url) => ({ type: 'image_url', image_url: { url } }))]
        })
        pendingShots.length = 0
      }

      if (signal?.aborted) return stopped(reasoning, iteration)
      continue
    }

    const outText = opts.turnMode === 'phone' ? redactSecrets(text) : text
    history.push({ role: 'assistant', content: outText })
    return { text: outText, reasoning, iterations: iteration }
  }

  // Лимит шагов: финальный вызов без инструментов, чтобы получить текстовую сводку.
  const finalMessages = [
    { role: 'system', content: buildSystemPrompt(opts.systemExtra) },
    ...history,
    { role: 'user', content: t('ui.iterationLimitTail') }
  ]
  try {
    const response = typeof onDelta === 'function'
      ? await chatCompletionStream(finalMessages, null, signal, onDelta, opts.conn)
      : await chatCompletion(finalMessages, null, signal, opts.conn)
    const text = extractText(response) || t('ui.iterationLimit')
    history.push({ role: 'assistant', content: text })
    return { text, reasoning: extractReasoning(response) || reasoning, iterations: config.maxIterations }
  } catch (err) {
    if (signal?.aborted) return stopped(reasoning, config.maxIterations)
    history.push({ role: 'assistant', content: t('ui.iterationLimit') })
    return { text: t('ui.iterationLimit'), reasoning, iterations: config.maxIterations }
  }
}
