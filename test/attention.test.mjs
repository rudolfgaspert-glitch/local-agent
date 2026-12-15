import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { decide, isReviewCommand, reviewEditAllowed } from '../src/policy.js'
import { executeTool } from '../src/tools.js'
import { runAgentTurn } from '../src/agent.js'
import { migrateConnections } from '../src/config.js'

// Проекты теста лежат во временной папке (внутри настоящего LOCALAPPDATA); для проверки AppData подменяем переменные.
process.env.LOCALAPPDATA = path.join(os.tmpdir(), 'la-fake-localappdata')
process.env.APPDATA = path.join(os.tmpdir(), 'la-fake-appdata')

function mkProj() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la-review-'))
  fs.mkdirSync(path.join(dir, 'test'))
  fs.writeFileSync(path.join(dir, 'a.js'), 'const a = 1\nconst b = 2\n')
  fs.writeFileSync(path.join(dir, 'package.json'), '{}\n')
  fs.writeFileSync(path.join(dir, 'test', 'a.test.mjs'), 'x\n')
  return dir
}
const lines = (n) => Array.from({ length: n }, (_, i) => 'l' + i).join('\n')
const dr = (cwd, name, args) => decide(name, args, 'full', cwd, [], 'review')

test('review: decide table under global full', () => {
  const cwd = mkProj()
  try {
    assert.equal(dr(cwd, 'read_file', { path: 'a.js' }), 'allow')
    assert.equal(dr(cwd, 'read_file', { path: path.join(os.tmpdir(), '..', 'x.txt') }), 'ask')
    assert.equal(dr(cwd, 'edit_file', { path: 'a.js', old_text: lines(2), new_text: lines(3) }), 'allow')
    assert.equal(dr(cwd, 'edit_file', { path: 'a.js', old_text: lines(20), new_text: lines(20) }), 'ask')
    assert.equal(dr(cwd, 'edit_file', { path: 'package.json', old_text: 'a', new_text: 'b' }), 'ask')
    assert.equal(dr(cwd, 'edit_file', { path: path.join('test', 'a.test.mjs'), old_text: 'x', new_text: 'y' }), 'ask')
    assert.equal(dr(cwd, 'edit_file', { path: 'missing.js', old_text: 'x', new_text: 'y' }), 'ask')
    assert.equal(dr(cwd, 'write_file', { path: 'n.js', content: 'x' }), 'ask')
    assert.equal(dr(cwd, 'run_command', { command: 'node --test' }), 'allow')
    assert.equal(dr(cwd, 'run_command', { command: 'node --check a.js' }), 'allow')
    assert.equal(dr(cwd, 'run_command', { command: 'npm test' }), 'ask')
    assert.equal(dr(cwd, 'run_command', { command: 'node --test; Remove-Item x' }), 'ask')
    assert.equal(dr(cwd, 'run_command', { command: 'type C:\\x' }), 'ask')
    for (const n of ['memory_add', 'ssh', 'ask_user', 'worker_start', 'job_start']) assert.equal(dr(cwd, n, { command: 'ls' }), 'ask', n)
    assert.equal(isReviewCommand('node --test x | cat'), false)
    assert.equal(reviewEditAllowed('a.js', cwd, 'a', 'b').ok, true)
  } finally { fs.rmSync(cwd, { recursive: true, force: true }) }
})

function fakeLlm(calls) {
  let n = 0
  const seen = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      try { seen.push((JSON.parse(body).tools || []).map((x) => x.function.name)) } catch { seen.push([]) }
      const i = n
      n += 1
      const msg = i < calls.length
        ? { role: 'assistant', content: null, tool_calls: [{ id: 'c' + i, type: 'function', function: { name: calls[i][0], arguments: JSON.stringify(calls[i][1]) } }] }
        : { role: 'assistant', content: 'ok' }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: msg, finish_reason: i < calls.length ? 'tool_calls' : 'stop' }] }))
    })
  })
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, seen, conn: { id: '', baseUrl: 'http://127.0.0.1:' + server.address().port, model: 'x' } })))
}

test('runAgentTurn review: approve sees read_file/write_file, ask-results blocked, deferred handled, worker tools hidden', async () => {
  const cwd = mkProj()
  const { server, seen, conn } = await fakeLlm([
    ['read_file', { path: path.join(os.tmpdir(), 'nope-outside.txt') }],
    ['write_file', { path: 'n.js', content: 'x' }],
    ['read_file', { path: 'a.js' }],
    ['todo', { items: [] }],
    ['worker_start', {}]
  ])
  const asked = []
  const approve = async (name, args) => {
    asked.push(name)
    const r = decide(name, args, 'full', cwd, [], 'review')
    return r === 'allow' ? true : 'deferred'
  }
  const extraTools = [
    { type: 'function', function: { name: 'worker_start', description: 'w', parameters: { type: 'object', properties: {} } } },
    { type: 'function', function: { name: 'review_report', description: 'r', parameters: { type: 'object', properties: {} } } }
  ]
  try {
    const hist = []
    await runAgentTurn('hi', hist, { conn, cwd, turnMode: 'review', approve, extraTools, extraExec: async () => ({ ok: true }), idleMs: 20000 })
    assert.deepEqual(asked, ['read_file', 'write_file', 'read_file', 'worker_start'])
    const tools = hist.filter((m) => m.role === 'tool').map((m) => m.content)
    assert.match(tools[0], /deferred/)
    assert.match(tools[1], /deferred/)
    assert.match(tools[2], /content/)
    assert.ok(!fs.existsSync(path.join(cwd, 'n.js')))
    assert.ok(seen[0].includes('read_file') && seen[0].includes('review_report'))
    assert.ok(!seen[0].includes('worker_start'))
  } finally { server.close(); fs.rmSync(cwd, { recursive: true, force: true }) }
})

test('review backup: first edit copies original, second does not overwrite; limits enforced in tool', async () => {
  const cwd = mkProj()
  const backup = { dir: path.join(cwd, '.la-review-backup', 's1'), saved: new Set() }
  const ctx = { cwd, turnMode: 'review', reviewBackup: backup }
  try {
    const r1 = await executeTool('edit_file', { path: 'a.js', old_text: 'const a = 1', new_text: 'const a = 10' }, undefined, ctx)
    assert.equal(r1.ok, true, JSON.stringify(r1))
    const copy = path.join(backup.dir, 'a.js')
    assert.equal(fs.readFileSync(copy, 'utf8'), 'const a = 1\nconst b = 2\n')
    const r2 = await executeTool('edit_file', { path: 'a.js', old_text: 'const b = 2', new_text: 'const b = 20' }, undefined, ctx)
    assert.equal(r2.ok, true)
    assert.equal(fs.readFileSync(copy, 'utf8'), 'const a = 1\nconst b = 2\n')
    assert.match(fs.readFileSync(path.join(cwd, 'a.js'), 'utf8'), /a = 10[\s\S]*b = 20/)
    // новая серия с тем же файлом: существующая копия не перезаписывается
    const ctx2 = { cwd, turnMode: 'review', reviewBackup: { dir: backup.dir, saved: new Set() } }
    await executeTool('edit_file', { path: 'a.js', old_text: 'const b = 20', new_text: 'const b = 21' }, undefined, ctx2)
    assert.equal(fs.readFileSync(copy, 'utf8'), 'const a = 1\nconst b = 2\n')
    // запреты внутри инструмента
    const big = await executeTool('edit_file', { path: 'a.js', old_text: 'const a = 10', new_text: lines(40) }, undefined, ctx)
    assert.match(big.error, /review/)
    const pk = await executeTool('edit_file', { path: 'package.json', old_text: '{}', new_text: '{"a":1}' }, undefined, ctx)
    assert.match(pk.error, /review/)
    assert.equal(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8'), '{}\n')
    // вне review запретов нет
    const free = await executeTool('edit_file', { path: 'package.json', old_text: '{}', new_text: '{"a":1}' }, undefined, { cwd })
    assert.equal(free.ok, true)
  } finally { fs.rmSync(cwd, { recursive: true, force: true }) }
})

test('connection field local is preserved, default false', () => {
  const m = migrateConnections({ connections: [{ id: 'a', baseUrl: 'http://127.0.0.1:1/v1', model: 'm', local: true }, { id: 'b', baseUrl: 'http://x/v1', model: 'm' }], activeConnection: 'a' })
  assert.equal(m.connections[0].local, true)
  assert.equal(m.connections[1].local, false)
})
