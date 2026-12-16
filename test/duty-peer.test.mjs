import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { runAgentTurn } from '../src/agent.js'
import { _setSecretCacheForTests } from '../src/secrets.js'
import { dutyPeerConn, askColleague, ASK_COLLEAGUE_TOOL } from '../src/peer-flow.js'

async function fakeLlm(script) {
  const seen = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      const j = JSON.parse(body || '{}')
      seen.push(j)
      const step = script(j, seen.length)
      const msg = step.calls
        ? { role: 'assistant', content: null, tool_calls: step.calls.map((c, i) => ({ id: 'c' + seen.length + '_' + i, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) } })) }
        : { role: 'assistant', content: step.text }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: msg, finish_reason: step.calls ? 'tool_calls' : 'stop' }] }))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return { seen, url: 'http://127.0.0.1:' + server.address().port, close: () => { server.closeAllConnections?.(); server.close() } }
}
const names = (req) => (req.tools || []).map((x) => x.function.name)
const APPROVAL = ['run_command', 'write_file', 'edit_file', 'ssh', 'remote_ps', 'mem_write', 'job_start', 'job_stop', 'screen_click']

test('dutyPeerConn: only a local peer connection', () => {
  const conns = [{ id: 'a', local: true }, { id: 'b', local: false }, { id: 'c' }]
  assert.equal(dutyPeerConn('a', conns).id, 'a')
  assert.equal(dutyPeerConn('b', conns), null)
  assert.equal(dutyPeerConn('c', conns), null)
  assert.equal(dutyPeerConn('zzz', conns), null)
  assert.equal(dutyPeerConn('', conns), null)
  assert.equal(dutyPeerConn(undefined, conns), null)
})

test('watch turn: ask_colleague returns the peer answer; peer got read-only tools; tool absent without it', async () => {
  _setSecretCacheForTests(['sk-abcdefghijklmnopqrstuvwxyz123456'])
  const peer = await fakeLlm(() => ({ text: 'peer hint: PORT 8080 secret=sk-abcdefghijklmnopqrstuvwxyz123456' }))
  const duty = await fakeLlm((req) => (req.messages[req.messages.length - 1].role === 'tool' ? { text: 'duty done' } : { calls: [{ name: 'ask_colleague', args: { question: 'which port?' } }] }))
  const plain = await fakeLlm(() => ({ text: 'ok' }))
  try {
    const peerConn = { id: 'p', name: 'peer', baseUrl: peer.url, model: 'pm', local: true }
    const hist = []
    const r = await runAgentTurn('tick', [], {
      turnMode: 'watch', idleMs: 20000,
      conn: { id: 'd', name: 'duty', baseUrl: duty.url, model: 'dm' },
      extraTools: [ASK_COLLEAGUE_TOOL],
      extraExec: (n, a) => askColleague({ conn: peerConn, question: a.question, history: hist }),
      approve: async () => { throw new Error('ask_colleague must not need approval') }
    })
    assert.equal(r.text, 'duty done')
    assert.ok(names(duty.seen[0]).includes('ask_colleague'))
    const toolMsg = duty.seen[1].messages[duty.seen[1].messages.length - 1].content
    assert.ok(toolMsg.includes('peer hint') && toolMsg.includes('8080'))
    assert.ok(!toolMsg.includes('sk-abcdefghijklmnopqrstuvwxyz123456'), 'watch results are redacted')
    assert.ok(peer.seen.length >= 1)
    for (const q of peer.seen) assert.ok(!names(q).some((n) => APPROVAL.includes(n)))
    // без инструмента модель дежурства его не видит
    await runAgentTurn('tick', [], { turnMode: 'watch', idleMs: 20000, conn: { id: 'x', name: 'x', baseUrl: plain.url, model: 'm' }, extraTools: [], approve: async () => false })
    assert.ok(!names(plain.seen[0]).includes('ask_colleague'))
  } finally { _setSecretCacheForTests([]); peer.close(); duty.close(); plain.close() }
})
