// Работа двух коллег по этапам (логик + инженер). Никто никому не начальник.
// См. docs/prd/2026-12-16-local-agent-peer-flow.md. Этапы: 0 кому задача, 1 изучение (параллельно),
// 2 обсуждение -> план, 3 выполнение, 4 проверка, 5 доработка/финиш.
// Коллеги — любые подключения: логик = opts.conn, инженер = opts.peerConn (оба могут быть облачными или локальными).
import { runAgentTurn } from './agent.js'
import { t } from './i18n/index.js'

export const PEER_MAX_REWORK = 2
export const PEER_LIMITS = { study: 12, ask: 6, review: 8 }
export const PEER_PLAN_EXCHANGES = 2
export const PEER_SUMMARY_MAX = 1500
export const PEER_FIT_GAP = 3

// Инструмент инженера (и дежурного): вопрос коллеге, ответ — подсказка. Коллега только читает.
export const ASK_COLLEAGUE_TOOL = {
  type: 'function',
  function: {
    name: 'ask_colleague',
    description: 'Ask your colleague for advice (logic, plan, check). The colleague only reads and answers; they do not run anything.',
    parameters: {
      type: 'object',
      properties: { question: { type: 'string', description: 'What you need to know and what is already known.' } },
      required: ['question']
    }
  }
}

const clip = (v, n) => String(v ?? '').slice(0, n)

// {"fit": 0-10, "tools": bool, "simple": bool}; JSON может быть в ``` или с текстом вокруг. Ошибка разбора = fit 5, tools true, simple false.
export function parseFit(text) {
  const out = { fit: 5, tools: true, simple: false }
  const m = String(text ?? '').match(/\{[\s\S]*?\}/)
  if (!m) return out
  let j
  try { j = JSON.parse(m[0]) } catch { return out }
  if (!j || typeof j !== 'object') return out
  const f = Number(j.fit)
  if (Number.isFinite(f)) out.fit = Math.max(0, Math.min(10, f))
  if (j.tools === false || j.tools === 'false') out.tools = false
  if (j.simple === true || j.simple === 'true') out.simple = true
  return out
}

// Ведущий: у кого fit выше на 3 и больше; иначе случайно (на экран не выводится). Возвращает 'logic' | 'engineer'.
export function pickLeader(logicFit, engineerFit, random = Math.random) {
  const diff = logicFit - engineerFit
  if (diff >= PEER_FIT_GAP) return 'logic'
  if (diff <= -PEER_FIT_GAP) return 'engineer'
  return random() < 0.5 ? 'logic' : 'engineer'
}

const MARKERS = {
  agree: /^[^\p{L}]*(СОГЛАСЕН|AGREED)(?![\p{L}])/imu,
  done: /^[^\p{L}]*(ГОТОВО|DONE)(?![\p{L}])/imu,
  risk: /^[^\p{L}]*(РИСК|RISK)(?![\p{L}])/imu
}
// Строка начинается с СОГЛАСЕН/AGREED (kind 'agree'), ГОТОВО/DONE (kind 'done') или РИСК/RISK (kind 'risk').
export function hasMarker(text, kind) {
  return MARKERS[kind].test(String(text ?? ''))
}

// Вопрос коллеге с инструментами чтения. history — постоянная история коллеги (хранится у вызывающего),
// context — вводный текст, который уходит с первым вопросом. Возвращает { answer } или { error }.
// Для переиспользования в дежурстве: ask_colleague там тоже строится на этой функции.
export async function askColleague({ conn, question, history, context = '', signal, base = {}, maxCalls = PEER_LIMITS.ask }) {
  const h = Array.isArray(history) ? history : []
  const q = (h.length === 0 && context ? context + '\n\n' : '') + String(question ?? '')
  const r = await runAgentTurn(q, h, {
    ...quietOpts(base, signal),
    conn,
    readOnly: true,
    maxToolCalls: maxCalls,
    systemExtra: t('prompt.peerAsk')
  })
  const answer = clip(r?.text, 3000).trim()
  return answer ? { answer } : { error: 'colleague did not answer' }
}

// Параметры тихого хода (без показа на экране, без подтверждений и вопросов пользователю).
function quietOpts(base, signal) {
  const o = { signal, turnMode: '', origin: base.origin || 'local', idleMs: base.idleMs, onWatchdog: base.onWatchdog, cwd: base.cwd }
  for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k]
  return o
}

// Ответ владельца «да» целиком (одно слово из списка, допускается точка/восклицательный знак).
const OWNER_YES = /^\s*(да|ага|ок|ok|okay|yes|y|go|давай|выполняй|поехали|oui|sí|si|ja|はい|हाँ|हां)\s*[.!]*\s*$/iu
export function isOwnerYes(text) {
  return OWNER_YES.test(String(text ?? ''))
}

export async function runPeerFlow(message, history, opts = {}) {
  const { signal } = opts
  const logicConn = opts.conn
  const engConn = opts.peerConn
  const random = typeof opts.random === 'function' ? opts.random : Math.random
  const phase = (p) => { if (!signal?.aborted) opts.onPhase?.(p) }
  const speak = (who) => opts.onSpeaker?.(who)
  const connOf = (who) => (who === 'engineer' ? engConn : logicConn)
  const role = (who) => t(who === 'engineer' ? 'prompt.peerRoleEngineer' : 'prompt.peerRoleLogic')
  const other = (who) => (who === 'logic' ? 'engineer' : 'logic')
  const label = (key, text) => t('ui.' + key) + ' ' + text
  const stopped = (r) => (r && r.watchdog ? r : { text: t('ui.stopping'), reasoning: '', iterations: 0 })
  const halted = (...rs) => !!signal?.aborted || rs.some((r) => r && r.watchdog)
  const haltResult = (...rs) => stopped(rs.find((r) => r && r.watchdog))
  let iterations = 0
  const count = (r) => { iterations += Number(r?.iterations) || 0 }

  // тихий ход коллеги на копии общей истории (в общую попадает только то, что вызывающий положит сам)
  const quiet = async (who, instruction, extra = {}) => {
    const r = await runAgentTurn(instruction, history.slice(), { ...quietOpts(opts, signal), conn: connOf(who), systemExtra: role(who), ...extra })
    count(r)
    return r
  }
  // видимый ход коллеги на копии общей истории: стрим и метка говорящего
  const shown = async (who, instruction, extra = {}) => {
    speak(who)
    const r = await runAgentTurn(instruction, history.slice(), {
      ...quietOpts(opts, signal),
      conn: connOf(who),
      systemExtra: role(who),
      onIteration: opts.onIteration,
      onDelta: opts.onDelta,
      onTool: opts.onTool,
      onToolResult: opts.onToolResult,
      ...extra
    })
    count(r)
    return r
  }

  const resume = opts.resume && typeof opts.resume === 'object' ? opts.resume : null
  let task = message
  let leader
  let studies
  let plan
  let r
  if (resume) {
    task = String(resume.task ?? message)
    leader = resume.leader === 'engineer' ? 'engineer' : 'logic'
    studies = (Array.isArray(resume.studies) ? resume.studies : []).concat(['', '']).slice(0, 2).map((x) => ({ text: String(x ?? '') }))
    plan = String(resume.plan ?? '')
  } else {
    // Этап 0: оценка пригодности, параллельно, без инструментов
    const fitReplies = await Promise.all(['logic', 'engineer'].map((who) => quiet(who, t('prompt.peerFit', { task: message }), { noTools: true })))
    if (halted(...fitReplies)) return haltResult(...fitReplies)
    const fits = fitReplies.map((r) => parseFit(r.text))
    leader = pickLeader(fits[0].fit, fits[1].fit, random)
    if ((!fits[0].tools && !fits[1].tools) || (fits[0].simple && fits[1].simple)) {
      speak(leader)
      const { peerConn, onPhase, onSpeaker, random: _r, ...plain } = opts
      return runAgentTurn(message, history, { ...plain, conn: connOf(leader) })
    }

    history.push({ role: 'user', content: message })

    // Этап 1: изучение, параллельно, отдельные истории, только чтение
    phase('study')
    studies = await Promise.all(['logic', 'engineer'].map((who) =>
      quiet(who, t('prompt.peerStudy'), { readOnly: true, maxToolCalls: PEER_LIMITS.study })))
    if (halted(...studies)) return haltResult(...studies)
    history.push({ role: 'assistant', content: label('peerStudyLogic', clip(studies[0].text, PEER_SUMMARY_MAX)) })
    history.push({ role: 'assistant', content: label('peerStudyEngineer', clip(studies[1].text, PEER_SUMMARY_MAX)) })

    // Этап 2: обсуждение -> план (без инструментов), до двух обменов
    phase('discuss')
    const second = other(leader)
    r = await shown(leader, t('prompt.peerPlan'), { noTools: true })
    if (halted(r)) return haltResult(r)
    plan = clip(r.text, 6000).trim()
    for (let i = 0; i < PEER_PLAN_EXCHANGES; i += 1) {
      const reply = await shown(second, t('prompt.peerPlanReview', { plan }), { noTools: true })
      if (halted(reply)) return haltResult(reply)
      if (hasMarker(reply.text, 'agree')) break
      if (i === PEER_PLAN_EXCHANGES - 1) break // принимается последняя версия ведущего
      const rev = await shown(leader, t('prompt.peerPlanRevise', { plan, reply: clip(reply.text, 3000) }), { noTools: true })
      if (halted(rev)) return haltResult(rev)
      plan = clip(rev.text, 6000).trim() || plan
    }
    if (!plan) plan = message
    history.push({ role: 'assistant', content: label('peerPlan', plan) })
    // Решение владельца: согласие коллег его не заменяет. Гейт всегда в безопасном режиме;
    // в режиме Полный доступ гейт только для плана с пометкой РИСК.
    if (opts.mode !== 'full' || hasMarker(plan, 'risk')) {
      phase('await')
      const gate = t('prompt.peerGate')
      history.push({ role: 'assistant', content: gate })
      return { text: gate, reasoning: '', iterations, pending: { task: message, leader, studies: [clip(studies[0].text, PEER_SUMMARY_MAX), clip(studies[1].text, PEER_SUMMARY_MAX)], plan } }
    }
  }

  // Этап 3: выполнение инженером в общей истории, все инструменты, подтверждения как обычно
  const colleagueHist = []
  const colleagueContext = () => t('prompt.peerAskContext', {
    task,
    logic: clip(studies[0].text, PEER_SUMMARY_MAX),
    engineer: clip(studies[1].text, PEER_SUMMARY_MAX),
    plan
  })
  const { peerConn, onPhase, onSpeaker, random: _r, ...flowless } = opts
  const execute = async (instruction) => {
    speak('engineer')
    const idx = history.length
    const res = await runAgentTurn(instruction, history, {
      ...flowless,
      conn: engConn,
      systemExtra: [opts.systemExtra, role('engineer')].filter(Boolean).join('\n\n'),
      extraTools: [...(Array.isArray(opts.extraTools) ? opts.extraTools : []), ASK_COLLEAGUE_TOOL],
      extraExec: async (name, args) => {
        if (name === 'ask_colleague') {
          return askColleague({ conn: logicConn, question: args?.question, history: colleagueHist, context: colleagueContext(), signal, base: opts })
        }
        return typeof opts.extraExec === 'function' ? opts.extraExec(name, args) : { error: 'unknown tool' }
      }
    })
    count(res)
    // служебная реплика этапа в общую историю не нужна
    if (history[idx]?.role === 'user' && history[idx].content === instruction) history.splice(idx, 1)
    return res
  }

  phase('exec')
  let exec = await execute(t('prompt.peerExec', { plan }))
  if (halted(exec)) return haltResult(exec)

  // Этапы 4–5: проверка логиком, доработка (не больше PEER_MAX_REWORK кругов), финиш
  let leftover = false
  for (let round = 0; ; round += 1) {
    phase('review')
    const v = await shown('logic', t('prompt.peerReview'), { readOnly: true, maxToolCalls: PEER_LIMITS.review })
    if (halted(v)) return haltResult(v)
    const verdict = clip(v.text, 4000).trim()
    history.push({ role: 'assistant', content: label('peerReviewLogic', verdict) })
    if (hasMarker(verdict, 'done')) break
    if (round >= PEER_MAX_REWORK) { leftover = true; break }
    // инженер может возразить одним сообщением
    const obj = await shown('engineer', t('prompt.peerObject'), { noTools: true })
    if (halted(obj)) return haltResult(obj)
    const objText = clip(obj.text, 3000).trim()
    if (objText && !hasMarker(objText, 'agree')) history.push({ role: 'assistant', content: label('peerObjection', objText) })
    phase('rework')
    exec = await execute(t('prompt.peerRework', { list: verdict }))
    if (halted(exec)) return haltResult(exec)
  }

  // Финиш: ведущий пишет ответ пользователю
  phase('finish')
  const fin = await shown(leader, t('prompt.peerFinish', { left: leftover ? t('prompt.peerLeft') : '' }), { noTools: true })
  if (halted(fin)) return haltResult(fin)
  const text = clip(fin.text, 20000).trim() || t('ui.iterationLimit')
  history.push({ role: 'assistant', content: text })
  return { text, reasoning: '', iterations }
}

// Дежурство: ask_colleague предлагается, только если у чата дежурства задан второй коллега и его подключение локальное.
// Возвращает подключение или null (тогда инструмента нет; при смене на нелокальное дежурство не останавливается).
export function dutyPeerConn(peerId, connections) {
  const id = String(peerId ?? '').trim()
  if (!id) return null
  const c = (connections || []).find((x) => x.id === id)
  return c && c.local === true ? c : null
}
