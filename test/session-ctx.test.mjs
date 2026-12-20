import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import path from 'node:path'
import { ctxLevel, handoffMessage } from '../src/session-ctx.js'

// память не должна писать в реальный центр: путь к несуществующему файлу, до импорта agent.js
process.env.LOCAL_AGENT_MEM_CONFIG = path.join(process.cwd(), 'no-such-dir', 'mem-config.json')
const { runAgentTurn } = await import('../src/agent.js')
const { chatCompletionStream } = await import('../src/llm.js')
const CWD = path.join(process.cwd(), 'test')

// фейковый LLM: отдаёт по одному ответу на запрос из очереди
async function fakeLlm(responses) {
  let n = 0
  const server = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      const body = responses[Math.min(n, responses.length - 1)]
      n += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const conn = { id: '', baseUrl: 'http://127.0.0.1:' + server.address().port, model: 'x' }
  return { conn, close: () => new Promise((r) => server.close(r)) }
}

test('ctxLevel table', () => {
  const cases = [
    [59, 60, 'ok'], [60, 60, 'warn'], [84, 60, 'warn'], [85, 60, 'high'],
    [90, 80, 'warn'], [95, 80, 'high'], [99, 0, 'ok']
  ]
  for (const [pct, handoffPct, want] of cases) {
    assert.equal(ctxLevel(pct, handoffPct), want, `ctxLevel(${pct}, ${handoffPct})`)
  }
})

test('handoffMessage fills placeholders, empty branch/nextStep -> dash', () => {
  const out = handoffMessage({
    template: 'From «{oldTitle}» ({oldId}) in {cwd}, branch {branch}. {summary} Next: {nextStep}.',
    oldTitle: 'T', oldId: 'id1', summary: 'S', nextStep: '', branch: '', cwd: 'C:\\p'
  })
  assert.equal(out, 'From «T» (id1) in C:\\p, branch —. S Next: —.')
})

test('runAgentTurn reports usage from the response', async () => {
  const fake = await fakeLlm([{ choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 20 } }])
  const reports = []
  try {
    await runAgentTurn('hi', [], { conn: fake.conn, cwd: CWD, turnMode: 'phone', idleMs: 20000, onUsage: (u) => reports.push(u) })
  } finally {
    await fake.close()
  }
  assert.deepEqual(reports, [{ used: 120, estimated: false }])
})

test('runAgentTurn estimates usage when the server sends none', async () => {
  const fake = await fakeLlm([{ choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }])
  const reports = []
  try {
    await runAgentTurn('hi', [], { conn: fake.conn, cwd: CWD, turnMode: 'phone', idleMs: 20000, onUsage: (u) => reports.push(u) })
  } finally {
    await fake.close()
  }
  assert.equal(reports.length, 1)
  assert.equal(reports[0].estimated, true)
  assert.ok(reports[0].used > 0)
})

test('ctxNotice text once -> exactly one [session] user message after the user message', async () => {
  const fake = await fakeLlm([{ choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }])
  let calls = 0
  const hist = []
  try {
    await runAgentTurn('hi', hist, {
      conn: fake.conn, cwd: CWD, turnMode: 'phone', idleMs: 20000,
      ctxNotice: () => { calls += 1; return calls === 1 ? 'Notice text' : '' }
    })
  } finally {
    await fake.close()
  }
  const session = hist.filter((m) => typeof m.content === 'string' && m.content.startsWith('[session] '))
  assert.equal(session.length, 1)
  assert.equal(session[0].content, '[session] Notice text')
  assert.equal(hist[0].role, 'user')
  assert.equal(hist[1], session[0])
})

test('chatCompletionStream returns usage from the final SSE chunk', async () => {
  const server = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'hi' }, finish_reason: null }] }) + '\n\n')
      res.write('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }) + '\n\n')
      res.write('data: ' + JSON.stringify({ choices: [], usage: { prompt_tokens: 42, completion_tokens: 7 } }) + '\n\n')
      res.end('data: [DONE]\n\n')
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const conn = { id: '', baseUrl: 'http://127.0.0.1:' + server.address().port, model: 'x' }
  try {
    const result = await chatCompletionStream([{ role: 'user', content: 'hi' }], null, undefined, () => {}, conn)
    assert.equal(result.usage.prompt_tokens, 42)
    assert.equal(result.usage.completion_tokens, 7)
    assert.equal(result.choices[0].message.content, 'hi')
  } finally {
    await new Promise((r) => server.close(r))
  }
})

import { healHandoff } from '../src/session-ctx.js'
test('healHandoff: снимает acceptedTo, если чата нет', () => {
  assert.deepEqual(healHandoff({ summary: 's', acceptedTo: 'x' }, false), { summary: 's' })
  const keep = { summary: 's', acceptedTo: 'x' }
  assert.equal(healHandoff(keep, true), keep)
  assert.equal(healHandoff(null, false), null)
  const open = { summary: 's' }
  assert.equal(healHandoff(open, false), open)
})
