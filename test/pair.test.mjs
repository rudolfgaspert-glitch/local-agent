import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runPeerFlow, isOwnerYes, parseFit, pickLeader, hasMarker, PEER_MAX_REWORK, ASK_COLLEAGUE_TOOL } from '../src/peer-flow.js'
import { t } from '../src/i18n/index.js'

// Поддельная LLM: step = script(запрос, номер) -> { text } | { calls } (+ delay мс); каждый запрос записывается.
async function fakeLlm(script) {
  const seen = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', async () => {
      const j = JSON.parse(body || '{}')
      seen.push(j)
      const step = script(j, seen.length)
      if (step.delay) await new Promise((r) => setTimeout(r, step.delay))
      const msg = step.calls
        ? { role: 'assistant', content: null, tool_calls: step.calls.map((c, i) => ({ id: 'c' + seen.length + '_' + i, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) } })) }
        : { role: 'assistant', content: step.text }
      try {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ choices: [{ message: msg, finish_reason: step.calls ? 'tool_calls' : 'stop' }] }))
      } catch { /* клиент ушёл */ }
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return { seen, url: 'http://127.0.0.1:' + server.address().port, close: () => { server.closeAllConnections?.(); server.close() } }
}
const names = (req) => (req.tools || []).map((x) => x.function.name)
const lastUser = (req) => {
  const m = [...(req.messages || [])].reverse().find((x) => x.role === 'user')
  return typeof m?.content === 'string' ? m.content : ''
}
// запрос относится к этапу: начало текста промпта этапа (до первой подстановки)
const is = (req, key) => lastUser(req).startsWith(t('prompt.' + key).split('{')[0].slice(0, 25))
const lastIsTool = (req) => req.messages[req.messages.length - 1]?.role === 'tool'
const APPROVAL = ['run_command', 'write_file', 'edit_file', 'ssh', 'remote_ps', 'memory_add', 'memory_remove', 'mem_write', 'job_start', 'job_stop', 'screen_click', 'screen_type', 'screen_key', 'phone_send', 'phone_note']

// Сценарий коллеги по умолчанию; over(req, n) может перекрыть ответ (вернуть шаг) или вернуть undefined.
function colleague(name, { fit = 5, tools = true, over, review = 'ГОТОВО' } = {}) {
  return (req, n) => {
    const o = over?.(req, n)
    if (o) return o
    if (is(req, 'peerFit')) return { text: '```json\n{"fit": ' + fit + ', "tools": ' + tools + '}\n```' }
    if (is(req, 'peerStudy')) return { text: name + ' study' }
    if (is(req, 'peerPlan')) return { text: name + ' PLAN' }
    if (is(req, 'peerPlanReview')) return { text: 'СОГЛАСЕН' }
    if (is(req, 'peerExec') || is(req, 'peerRework')) return { text: name + ' executed' }
    if (is(req, 'peerReview')) return { text: review }
    if (is(req, 'peerObject')) return { text: 'СОГЛАСЕН' }
    if (is(req, 'peerFinish')) return { text: 'FINAL-' + name }
    return { text: name + ' direct' }
  }
}

async function setup(logicScript, engScript) {
  const logic = await fakeLlm(logicScript)
  const eng = await fakeLlm(engScript)
  const base = {
    conn: { id: '', name: 'logic', baseUrl: logic.url, model: 'logic-model' },
    peerConn: { id: 'e', name: 'eng', baseUrl: eng.url, model: 'eng-model' },
    idleMs: 20000,
    events: [],
    close() { logic.close(); eng.close() }
  }
  return { logic, eng, base }
}
function flowOpts(base, extra = {}) {
  const phases = []
  const speakers = []
  return { opts: { conn: base.conn, peerConn: base.peerConn, idleMs: base.idleMs, onPhase: (p) => phases.push(p), onSpeaker: (s) => speakers.push(s), approve: async () => true, ...extra }, phases, speakers }
}

// Поток теперь всегда останавливается после плана; «да» владельца продолжает с этапа 3.
async function runApproved(message, hist, opts) {
  const first = await runPeerFlow(message, hist, opts)
  assert.ok(first.pending, 'flow must stop at the owner gate')
  return runPeerFlow('да', hist, { ...opts, resume: first.pending })
}

test('parseFit: fences, noise, failure', () => {
  assert.deepEqual(parseFit('{"fit": 7, "tools": false}'), { fit: 7, tools: false, simple: false })
  assert.deepEqual(parseFit('```json\n{"fit": 9, "tools": true}\n```'), { fit: 9, tools: true, simple: false })
  assert.deepEqual(parseFit('Sure! {"fit": 3} done'), { fit: 3, tools: true, simple: false })
  assert.deepEqual(parseFit('not json at all'), { fit: 5, tools: true, simple: false })
  assert.deepEqual(parseFit('{broken'), { fit: 5, tools: true, simple: false })
  assert.equal(parseFit('{"fit": 99}').fit, 10)
  assert.equal(parseFit('{"fit":7,"tools":true,"simple":true}').simple, true)
  assert.equal(parseFit('{"fit":7,"simple":"true"}').simple, true)
  assert.equal(parseFit('{"fit":7}').simple, false)
})

test('pickLeader: gap >= 3 wins, otherwise random', () => {
  assert.equal(pickLeader(8, 5), 'logic')
  assert.equal(pickLeader(2, 5), 'engineer')
  assert.equal(pickLeader(5, 6, () => 0.1), 'logic')
  assert.equal(pickLeader(5, 6, () => 0.9), 'engineer')
  assert.equal(pickLeader(5, 5, () => 0.9), 'engineer')
})

test('hasMarker: RU and EN markers on a line', () => {
  assert.ok(hasMarker('СОГЛАСЕН', 'agree'))
  assert.ok(hasMarker('Plan ok.\nAGREED, thanks', 'agree'))
  assert.ok(hasMarker('agreed', 'agree'))
  assert.ok(!hasMarker('Не согласен: нужно иначе', 'agree'))
  assert.ok(hasMarker('ГОТОВО', 'done'))
  assert.ok(hasMarker('**DONE**', 'done'))
  assert.ok(!hasMarker('Осталось: 1. тест', 'done'))
  assert.ok(hasMarker('РИСК: удаление', 'risk'))
  assert.ok(hasMarker('RISK: restart', 'risk'))
  assert.ok(!hasMarker('План: 1. ...', 'risk'))
})

test('full mode: non-risky plan runs without owner gate; safe mode keeps the gate', async () => {
  for (const [mode, gated] of [['full', false], ['safe', true]]) {
    const { base } = await setup(colleague('logic', { fit: 5 }), colleague('eng', { fit: 5 }))
    try {
      const { opts } = flowOpts(base, { mode, random: () => 0.1 })
      const r = await runPeerFlow('task', [], opts)
      assert.equal(!!r.pending, gated, mode)
    } finally { base.close() }
  }
})

test('stage 0: clear fit gap picks the leader (final answer comes from it)', async () => {
  for (const [lf, ef, who] of [[8, 2, 'logic'], [1, 9, 'eng']]) {
    const { base } = await setup(colleague('logic', { fit: lf }), colleague('eng', { fit: ef }))
    try {
      const { opts } = flowOpts(base, { random: () => (who === 'logic' ? 0.99 : 0.01) }) // случайность не должна влиять
      const r = await runApproved('task', [], opts)
      assert.equal(r.text, 'FINAL-' + who)
    } finally { base.close() }
  }
})

test('stage 0: tie -> random pick, either leader works', async () => {
  for (const [rnd, who] of [[0.1, 'logic'], [0.9, 'eng']]) {
    const { base } = await setup(colleague('logic', { fit: 5 }), colleague('eng', { fit: 6 }))
    try {
      const { opts } = flowOpts(base, { random: () => rnd })
      const r = await runApproved('task', [], opts)
      assert.equal(r.text, 'FINAL-' + who)
    } finally { base.close() }
  }
})

test('stage 0: both tools:false -> one direct answer, no study calls', async () => {
  const { logic, eng, base } = await setup(colleague('logic', { fit: 8, tools: false }), colleague('eng', { fit: 2, tools: false }))
  try {
    const { opts, phases } = flowOpts(base)
    const hist = []
    const r = await runPeerFlow('hi', hist, opts)
    assert.equal(r.text, 'logic direct')
    assert.deepEqual(phases, [])
    for (const s of [logic, eng]) assert.ok(s.seen.every((q) => !is(q, 'peerStudy')))
    assert.equal(eng.seen.length, 1) // только оценка
    assert.equal(logic.seen.length, 2) // оценка + прямой ответ
    assert.deepEqual(hist.map((m) => m.role), ['user', 'assistant'])
  } finally { base.close() }
})

test('full flow: parallel study, plan agreed, engineer write_file with approve, DONE, final from leader', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'peer-'))
  const target = path.join(dir, 'a.txt')
  const engOver = (req) => {
    if (is(req, 'peerExec')) return lastIsTool(req) ? { text: 'eng wrote the file' } : { calls: [{ name: 'write_file', args: { path: target, content: 'hi' } }] }
    return undefined
  }
  const { logic, eng, base } = await setup(colleague('logic', { fit: 9 }), colleague('eng', { fit: 3, over: engOver }))
  const asked = []
  try {
    const { opts, phases } = flowOpts(base, { approve: async (n) => { asked.push(n); return true } })
    const hist = []
    const r = await runApproved('make a.txt', hist, opts)
    assert.equal(r.text, 'FINAL-logic')
    assert.deepEqual(phases, ['study', 'discuss', 'await', 'exec', 'review', 'finish'])
    // оба сервера получили этап изучения, только инструменты чтения
    for (const s of [logic, eng]) {
      const st = s.seen.filter((q) => is(q, 'peerStudy'))
      assert.ok(st.length >= 1)
      for (const q of st) assert.ok(!names(q).some((n) => APPROVAL.includes(n)), 'study must be read-only')
    }
    assert.deepEqual(asked, ['write_file'])
    assert.equal(fs.readFileSync(target, 'utf8'), 'hi')
    // у инженера в выполнении есть write_file и ask_colleague
    const exec = eng.seen.find((q) => is(q, 'peerExec'))
    assert.ok(names(exec).includes('write_file') && names(exec).includes(ASK_COLLEAGUE_TOOL.function.name))
    // общая история: только положенное
    const users = hist.filter((m) => m.role === 'user')
    assert.equal(users.length, 1)
    const texts = hist.filter((m) => m.role === 'assistant' && typeof m.content === 'string').map((m) => m.content)
    assert.ok(texts.some((x) => x.startsWith(t('ui.peerStudyLogic'))))
    assert.ok(texts.some((x) => x.startsWith(t('ui.peerStudyEngineer'))))
    assert.ok(texts.some((x) => x.startsWith(t('ui.peerPlan')) && x.includes('logic PLAN')))
    assert.ok(texts.some((x) => x.startsWith(t('ui.peerReviewLogic')) && x.includes('ГОТОВО')))
    assert.ok(hist.some((m) => m.role === 'tool'))
    assert.equal(texts[texts.length - 1], 'FINAL-logic')
  } finally { base.close() }
})

test('rework cap: logic never says DONE -> exactly 2 rework rounds, then finish', async () => {
  const { logic, eng, base } = await setup(colleague('logic', { fit: 9, review: 'Осталось: 1. тест' }), colleague('eng', { fit: 2 }))
  try {
    const { opts, phases } = flowOpts(base)
    const r = await runApproved('task', [], opts)
    assert.equal(r.text, 'FINAL-logic')
    assert.equal(PEER_MAX_REWORK, 2)
    assert.equal(eng.seen.filter((q) => is(q, 'peerRework')).length, 2)
    assert.equal(eng.seen.filter((q) => is(q, 'peerExec')).length, 1)
    assert.equal(logic.seen.filter((q) => is(q, 'peerReview')).length, 3)
    assert.equal(phases.filter((p) => p === 'rework').length, 2)
    assert.equal(phases[phases.length - 1], 'finish')
    const fin = logic.seen.find((q) => is(q, 'peerFinish'))
    assert.ok(lastUser(fin).includes(t('prompt.peerLeft')))
  } finally { base.close() }
})

test('logic never receives approval tools; ask_colleague is answered read-only', async () => {
  const engOver = (req) => {
    if (is(req, 'peerExec')) return lastIsTool(req) ? { text: 'eng done' } : { calls: [{ name: 'ask_colleague', args: { question: 'is the plan sane?' } }] }
    return undefined
  }
  const { logic, eng, base } = await setup(colleague('logic', { fit: 9 }), colleague('eng', { fit: 2, over: engOver }))
  try {
    const { opts } = flowOpts(base)
    const r = await runApproved('task', [], opts)
    assert.equal(r.text, 'FINAL-logic')
    for (const q of logic.seen) assert.ok(!names(q).some((n) => APPROVAL.includes(n)), 'logic got an approval tool: ' + names(q).join(','))
    const ask = logic.seen.find((q) => lastUser(q).includes('is the plan sane?'))
    assert.ok(ask, 'logic must receive the question')
    assert.ok(lastUser(ask).includes('logic PLAN')) // контекст с первым вопросом
    const toolMsg = eng.seen.find((q) => lastIsTool(q) && is(q, 'peerExec'))
    assert.ok(toolMsg.messages[toolMsg.messages.length - 1].content.includes('logic direct')) // ответ логика вернулся инженеру
  } finally { base.close() }
})

test('abort during study stops both parallel runs and the whole flow', async () => {
  const slow = (name) => colleague(name, { fit: 5, over: (req) => (is(req, 'peerStudy') ? { text: 'late', delay: 8000 } : undefined) })
  const { logic, eng, base } = await setup(slow('logic'), slow('eng'))
  const ac = new AbortController()
  try {
    const { opts, phases } = flowOpts(base, { signal: ac.signal, random: () => 0.1 })
    const started = Date.now()
    const p = runPeerFlow('task', [], opts)
    while (!(logic.seen.some((q) => is(q, 'peerStudy')) && eng.seen.some((q) => is(q, 'peerStudy')))) await new Promise((r) => setTimeout(r, 20))
    ac.abort()
    const r = await p
    assert.ok(Date.now() - started < 5000, 'abort must not wait for the slow servers')
    assert.equal(r.text, t('ui.stopping'))
    assert.deepEqual(phases, ['study'])
    for (const s of [logic, eng]) assert.ok(!s.seen.some((q) => is(q, 'peerPlan') || is(q, 'peerExec')))
  } finally { base.close() }
})

test('owner gate: flow stops after the plan, stage 3 not called, pending returned', async () => {
  const { logic, eng, base } = await setup(colleague('logic', { fit: 9 }), colleague('eng', { fit: 2 }))
  try {
    const { opts, phases } = flowOpts(base)
    const hist = []
    const r = await runPeerFlow('task', hist, opts)
    assert.equal(r.text, t('prompt.peerGate'))
    assert.deepEqual(phases, ['study', 'discuss', 'await'])
    assert.equal(r.pending.task, 'task')
    assert.equal(r.pending.leader, 'logic')
    assert.deepEqual(r.pending.studies, ['logic study', 'eng study'])
    assert.equal(r.pending.plan, 'logic PLAN')
    for (const s of [logic, eng]) assert.ok(!s.seen.some((q) => is(q, 'peerExec')))
    assert.equal(hist[hist.length - 1].content, t('prompt.peerGate'))
  } finally { base.close() }
})

test('owner gate: resume skips stages 0-2 and does not duplicate history', async () => {
  const { logic, eng, base } = await setup(colleague('logic', { fit: 9 }), colleague('eng', { fit: 2 }))
  try {
    const { opts } = flowOpts(base)
    const hist = []
    const first = await runPeerFlow('task', hist, opts)
    const n0 = { logic: logic.seen.length, eng: eng.seen.length }
    const len = hist.length
    const res = flowOpts(base, { resume: first.pending })
    const r = await runPeerFlow('да', hist, res.opts)
    assert.equal(r.text, 'FINAL-logic')
    assert.deepEqual(res.phases, ['exec', 'review', 'finish'])
    for (const s of [logic, eng]) assert.ok(!s.seen.slice(s === logic ? n0.logic : n0.eng).some((q) => is(q, 'peerFit') || is(q, 'peerStudy') || is(q, 'peerPlan')))
    assert.equal(hist.filter((m) => m.role === 'user').length, 1)
    assert.ok(hist.slice(len).every((m) => !(m.role === 'assistant' && typeof m.content === 'string' && (m.content.startsWith(t('ui.peerPlan')) || m.content.startsWith(t('ui.peerStudyLogic'))))))
    const exec = eng.seen.find((q) => is(q, 'peerExec'))
    assert.ok(lastUser(exec).includes('logic PLAN'))
  } finally { base.close() }
})

test('isOwnerYes: whole message only', () => {
  for (const y of ['да', 'да.', 'Yes!', 'OK', 'ок', 'go', 'Давай', 'はい', 'हाँ', 'oui', 'sí', ' ja ']) assert.ok(isOwnerYes(y), y)
  for (const n of ['да, но поменяй шаг 2', 'нет', 'yes please change', '', 'yesterday']) assert.ok(!isOwnerYes(n), n)
})
