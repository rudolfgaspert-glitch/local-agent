import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import path from 'node:path'
import { combineQueued, itemContent } from '../src/queue.js'

// память не должна писать в реальный центр: путь к несуществующему файлу, до импорта agent.js
process.env.LOCAL_AGENT_MEM_CONFIG = path.join(process.cwd(), 'no-such-dir', 'mem-config.json')
const { runAgentTurn } = await import('../src/agent.js')
const CWD = path.join(process.cwd(), 'test')

// фейковый LLM: отдаёт по одному ответу на запрос и запоминает тела запросов
async function fakeLlm(responses) {
  let n = 0
  const requests = []
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      try { requests.push(JSON.parse(raw)) } catch { requests.push(null) }
      const body = responses[Math.min(n, responses.length - 1)]
      n += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const conn = { id: '', baseUrl: 'http://127.0.0.1:' + server.address().port, model: 'x' }
  return { conn, requests, close: () => new Promise((r) => server.close(r)) }
}

const toolReply = { choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'list_dir', arguments: JSON.stringify({ path: CWD }) } }] }, finish_reason: 'tool_calls' }] }
const textReply = (s) => ({ choices: [{ message: { role: 'assistant', content: s }, finish_reason: 'stop' }] })

test('takeQueued after tool results: owner message is the last user message of the 2nd request, system prompt unchanged', async () => {
  const fake = await fakeLlm([toolReply, textReply('done')])
  let takes = 0
  const hist = []
  try {
    await runAgentTurn('start', hist, {
      conn: fake.conn, cwd: CWD, turnMode: 'phone', idleMs: 20000,
      approve: async () => true,
      takeQueued: () => { takes += 1; return takes === 1 ? ['сообщение владельца'] : [] }
    })
  } finally {
    await fake.close()
  }
  assert.equal(fake.requests.length, 2)
  const [r1, r2] = fake.requests
  assert.equal(r1.messages[0].role, 'system')
  assert.equal(r2.messages[0].content, r1.messages[0].content)
  const users2 = r2.messages.filter((m) => m.role === 'user')
  assert.equal(users2[users2.length - 1].content, 'сообщение владельца')
  assert.equal(r2.messages[r2.messages.length - 1].role, 'user')
  assert.ok(r2.messages.some((m) => m.role === 'tool'), 'tool result precedes the injected message')
  assert.equal(r1.messages.some((m) => m.content === 'сообщение владельца'), false)
  assert.equal(takes, 1)
})

test('takeQueued with several items: one user message each, in order', async () => {
  const fake = await fakeLlm([toolReply, textReply('done')])
  const img = [{ type: 'text', text: 'pic' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } }]
  let first = true
  try {
    await runAgentTurn('start', [], {
      conn: fake.conn, cwd: CWD, turnMode: 'phone', idleMs: 20000, approve: async () => true,
      takeQueued: () => { if (!first) return []; first = false; return ['one', img] }
    })
  } finally {
    await fake.close()
  }
  const msgs = fake.requests[1].messages
  const tail = msgs.slice(-2)
  assert.equal(tail[0].content, 'one')
  assert.ok(JSON.stringify(tail[1].content).includes('pic'), 'content item kept (llm layer may flatten images for non-vision models)')
})

test('text-only first reply never consumes the queue', async () => {
  const fake = await fakeLlm([textReply('hello')])
  let takes = 0
  try {
    const r = await runAgentTurn('start', [], {
      conn: fake.conn, cwd: CWD, turnMode: 'phone', idleMs: 20000,
      takeQueued: () => { takes += 1; return ['should not be taken'] }
    })
    assert.equal(r.text, 'hello')
  } finally {
    await fake.close()
  }
  assert.equal(takes, 0)
  assert.equal(fake.requests.length, 1)
})

test('no takeQueued option: turn works as before', async () => {
  const fake = await fakeLlm([toolReply, textReply('ok')])
  try {
    const r = await runAgentTurn('start', [], { conn: fake.conn, cwd: CWD, turnMode: 'phone', idleMs: 20000, approve: async () => true })
    assert.equal(r.text, 'ok')
  } finally {
    await fake.close()
  }
  assert.equal(fake.requests.length, 2)
})

test('combineQueued: texts joined by blank line, plain string without images', () => {
  assert.equal(combineQueued([{ text: 'a' }, { text: 'b', images: [] }, { text: 'c' }]), 'a\n\nb\n\nc')
  assert.equal(combineQueued([{ text: 'solo' }]), 'solo')
  assert.equal(combineQueued([]), '')
})

test('combineQueued: images from any item turn the result into a content array', () => {
  const out = combineQueued([{ text: 'a' }, { text: 'b', images: ['data:image/png;base64,A', 'data:image/png;base64,B'] }, { text: 'c', images: ['data:image/png;base64,C'] }])
  assert.deepEqual(out, [
    { type: 'text', text: 'a\n\nb\n\nc' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,A' } },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,B' } },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,C' } }
  ])
})

test('itemContent: string without images, content array with images', () => {
  assert.equal(itemContent({ text: 'x', images: [] }), 'x')
  assert.deepEqual(itemContent({ text: 'x', images: ['u'] }), [{ type: 'text', text: 'x' }, { type: 'image_url', image_url: { url: 'u' } }])
})
