import { test } from 'node:test'
import assert from 'node:assert/strict'
import { decide } from '../src/policy.js'
import { redactSecrets, _setSecretCacheForTests, saveSecret, deleteSecret, substituteSecrets } from '../src/secrets.js'
import { redactDeep, executeTool } from '../src/tools.js'
import { phoneNotice } from '../src/phonelink.js'
import { runAgentTurn } from '../src/agent.js'
import http from 'node:http'
import path from 'node:path'

const CWD = 'C:\\Users\\test\\proj'
const EXTRA = ['dir', 'echo hello']
const d = (name, args) => decide(name, args, 'full', CWD, EXTRA, 'phone')

test('phone: read_file ~/.ssh/id_* -> ask', () => {
  assert.equal(d('read_file', { path: '~/.ssh/id_ed25519' }), 'ask')
  assert.equal(d('read_file', { path: 'C:\\Users\\test\\.ssh\\id_rsa' }), 'ask')
})

test('phone: read_file outside cwd -> ask, inside -> allow', () => {
  assert.equal(d('read_file', { path: 'C:\\other\\a.txt' }), 'ask')
  assert.equal(d('read_file', { path: '..\\x.txt' }), 'ask')
  assert.equal(d('read_file', { path: 'src\\a.js' }), 'allow')
  assert.equal(d('list_dir', {}), 'allow')
  assert.equal(d('search_files', { pattern: 'x', path: 'C:\\Windows' }), 'ask')
})

test('phone: dangerous commands -> ask', () => {
  assert.equal(d('run_command', { command: 'dir env:' }), 'ask')
  assert.equal(d('run_command', { command: 'type C:\\x.txt' }), 'ask')
  assert.equal(d('run_command', { command: 'echo {{secret:test}}' }), 'ask')
  assert.equal(d('run_command', { command: 'echo hello' }), 'ask') // allowCommands не действует
  assert.equal(d('run_command', { command: 'dir' }), 'ask')
  assert.equal(d('ssh', { host: 'pve', command: 'cat /etc/pve/priv/x' }), 'ask')
  assert.equal(d('remote_ps', { host: 'w', command: 'Get-ChildItem env:' }), 'ask')
  assert.equal(d('run_command', { command: 'ping 192.168.1.1 | cat' }), 'ask')
})

test('phone: narrow safe list -> allow', () => {
  assert.equal(d('run_command', { command: 'ping 192.168.1.1' }), 'allow')
  assert.equal(d('run_command', { command: 'git status' }), 'allow')
  assert.equal(d('ssh', { host: 'pve', command: 'systemctl status nginx' }), 'allow')
  assert.equal(d('ssh', { host: 'pve', command: 'df -h' }), 'allow')
})

test('phone: any argument with {{secret: -> ask; usual tools unchanged', () => {
  assert.equal(d('read_file', { path: 'a{{secret:x}}' }), 'ask')
  assert.equal(d('mem_search', { q: 'x' }), 'allow')
  assert.equal(d('ask_user', { question: 'q' }), 'allow')
  assert.equal(d('todo', {}), 'allow')
})

test('local turns unaffected by phone mode', () => {
  assert.equal(decide('run_command', { command: 'type C:\\x.txt' }, 'full', CWD, []), 'allow')
  assert.equal(decide('run_command', { command: 'echo hello' }, 'safe', CWD, ['echo hello']), 'allow')
})

test('redactSecrets masks tool result, redactDeep recurses', () => {
  _setSecretCacheForTests(['hunter2-secret'])
  assert.equal(redactSecrets('pw=hunter2-secret!'), 'pw=***!')
  const r = redactDeep({ output: 'x hunter2-secret y', list: ['hunter2-secret'], n: 1 })
  assert.deepEqual(r, { output: 'x *** y', list: ['***'], n: 1 })
  _setSecretCacheForTests([])
})

test('{{secret:name}} is substituted before run_command, result is masked', async () => {
  const name = 'zz-phone-mode-test'
  await saveSecret(name, 'Sup3rSecretValue')
  try {
    assert.equal(await substituteSecrets('echo {{secret:' + name + '}}'), 'echo Sup3rSecretValue')
    const args = { command: 'echo {{secret:' + name + '}}' }
    const r = await executeTool('run_command', args, undefined, { cwd: process.cwd() })
    assert.equal(args.command, 'echo {{secret:' + name + '}}') // исходные аргументы не изменены
    const out = JSON.stringify(r)
    assert.ok(!out.includes('Sup3rSecretValue'), out)
    assert.ok(out.includes('***'), 'значение было подставлено и замаскировано: ' + out)
    const r2 = await executeTool('run_command', { command: 'echo {{secret:no-such-secret-zz}}' }, undefined, { cwd: process.cwd() })
    assert.ok(r2.error, 'неизвестный секрет — ошибка')
  } finally {
    await deleteSecret(name)
  }
})

test('phone notices ru/en', () => {
  assert.equal(phoneNotice('queued', 'ru', { n: 2 }), 'В очереди (2)')
  assert.equal(phoneNotice('queued', 'de', { n: 2 }), 'Queued (2)')
})

test('phone: injection and argument abuse -> ask (run_command and ssh)', () => {
  const bad = [
    'ping (Remove-Item -Recurse C:\\x)', 'ping (iex "calc")', 'ping @(gc C:\\a)', 'ipconfig /release',
    'nvidia-smi --gpu-reset', 'hostname evil', 'git log --output=C:\\x', 'ping 1.1.1.1 & calc', 'ping 1.1.1.1; whoami',
    'ping $x', 'df -h /etc', 'docker ps -q', 'systemctl status a b', 'ping -t 1.1.1.1'
  ]
  for (const c of bad) {
    assert.equal(d('run_command', { command: c }), 'ask', c)
    assert.equal(d('ssh', { host: 'h', command: c }), 'ask', c)
  }
  for (const c of ['ping 192.168.1.1', 'ping -n 2 192.168.1.1', 'ipconfig /all', 'nvidia-smi -L', 'git log --oneline -5', 'docker ps -a', 'uptime']) {
    assert.equal(d('run_command', { command: c }), 'allow', c)
  }
})

test('phone: writes to appData ask, other tools as safe', async () => {
  const { appDataDir } = await import('../src/config.js')
  const work = path.join(appDataDir, 'phone-work')
  assert.equal(decide('write_file', { path: path.join(appDataDir, 'settings.json') }, 'full', work, [], 'phone'), 'ask')
  assert.equal(decide('write_file', { path: 'a.txt' }, 'full', work, [], 'phone'), 'allow')
})

test('runAgentTurn in phone mode asks approval for read_file outside cwd', async () => {
  let n = 0
  const server = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      n += 1
      const msg = n === 1
        ? { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'C:\\Windows\\win.ini' }) } }] }
        : { role: 'assistant', content: 'ok' }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: msg, finish_reason: n === 1 ? 'tool_calls' : 'stop' }] }))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const conn = { id: '', baseUrl: 'http://127.0.0.1:' + server.address().port, model: 'x' }
  const asked = []
  const approve = async (name, args) => { asked.push(name); return decide(name, args, 'full', CWD, [], 'phone') === 'allow' }
  try {
    const hist = []
    await runAgentTurn('hi', hist, { conn, cwd: CWD, turnMode: 'phone', approve, idleMs: 20000 })
    assert.deepEqual(asked, ['read_file'])
    const toolMsg = hist.find((m) => m.role === 'tool')
    assert.match(toolMsg.content, /error/)
    assert.ok(!/\[fonts\]|\[extensions\]/i.test(toolMsg.content), 'file content must not reach the model')
  } finally {
    server.close()
  }
})

test('phone: explicit allowlist, everything else asks', () => {
  for (const n of ['memory_add', 'memory_remove', 'mem_write', 'job_stop', 'job_start', 'screen_shot', 'job_status', 'unknown_tool']) {
    assert.equal(d(n, { command: 'ping 1.1.1.1', text: 'x' }), 'ask', n)
  }
  for (const n of ['todo', 'ask_user', 'use_skill', 'mem_search', 'mem_read', 'phone_send', 'phone_note']) assert.equal(d(n, {}), 'allow', n)
  assert.equal(decide('phone_send', {}, 'ask_all', CWD, [], 'phone'), 'ask')
})

test('phone: nvidia-smi flags are case-sensitive', () => {
  assert.equal(d('run_command', { command: 'nvidia-smi -l' }), 'ask')
  assert.equal(d('run_command', { command: 'nvidia-smi -L' }), 'allow')
  assert.equal(d('run_command', { command: 'nvidia-smi -q' }), 'allow')
  assert.equal(d('run_command', { command: 'nvidia-smi -Q' }), 'ask')
})
