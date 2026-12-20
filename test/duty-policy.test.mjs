import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import path from 'node:path'
import { decide, isWatchLinux, isWatchPs } from '../src/policy.js'
import { runAgentTurn, WATCH_TOOLS, WATCH_EXTRA } from '../src/agent.js'
import { httpCheck } from '../src/tools.js'

const DUTY = path.join('C:', 'duty', 'chat1')
const CTX = {
  dutyDir: DUTY,
  hosts: ['pve1.lan'],
  urls: ['https://192.168.1.41:8080/', 'http://192.168.1.50/status?x=1'],
  readFiles: ['/var/lib/proxmox-monitor/status.json'],
  sshHosts: ['pve1'],
  winHosts: ['dc1']
}
const w = (name, args) => decide(name, args, 'full', DUTY, [], 'watch', CTX)
const ssh = (command) => w('ssh', { host: 'pve1', command })
const ps = (command) => w('remote_ps', { host: 'dc1', command })

test('acceptance 1: watch ssh/remote_ps allow list under global full', () => {
  for (const c of ['zpool status -x', 'journalctl --no-pager -n 100 -u pveproxy', 'df -h | grep -i -c "sda"', 'cat /var/lib/proxmox-monitor/status.json', 'tail -n 50 /var/log/syslog | head -n 5', 'ping -c 3 pve1.lan', 'ping -c 2 192.168.1.1']) {
    assert.equal(ssh(c), 'allow', c)
  }
  for (const c of ['repadmin /replsummary', 'Get-Printer | Select-Object Name,PrinterStatus', 'Get-WinEvent -LogName System -MaxEvents 50', 'Get-Service Spooler | Where-Object Status -eq Running', 'Get-ADUser x -Properties Name,Mail']) {
    assert.equal(ps(c), 'allow', c)
  }
})

test('acceptance 1: watch ssh ask list', () => {
  const bad = ['cat /etc/shadow', 'cat /etc/shado?', 'cat /etc/[s]hadow', "awk 'BEGIN{system(\"id\")}' /dev/null", 'ps auxe', 'grep -r PASSWORD /etc',
    'journalctl -f', 'journalctl --no-pager', 'systemctl restart x', 'uptime; reboot', 'ip vrf exec default systemctl restart pveproxy',
    'ip netns exec n1 systemctl stop corosync', 'cat /var/lib/proxmox-monitor/status.json > /tmp/x', 'uptime && reboot', 'uptime `id`', 'echo {{secret:x}}',
    'tail -n 900 /var/log/syslog', 'tail -n 5 /etc/passwd', 'df -h | sed s/a/b/', 'df -h | grep -r x /etc', 'df -h | awk x', "df -h | grep ''x", 'cat /root/x', 'ping -c 3 abc.evil.tld']
  for (const c of bad) assert.equal(ssh(c), 'ask', c)
  assert.equal(w('ssh', { host: 'other', command: 'uptime' }), 'ask')
  assert.equal(isWatchLinux('uptime', {}), true)
})

test('acceptance 1: watch remote_ps ask list', () => {
  const bad = ['Get-Service Spooler | ForEach-Object Stop', 'Get-Process x | ForEach-Object -MemberName Kill', 'Get-WindowsUpdate -Install -AcceptAll -AutoReboot',
    'Get-ChildItem env:', "Get-ItemProperty 'HKLM:\\SOFTWARE\\Winlogon'", 'Select-String -Path C:\\x\\web.config -Pattern pwd',
    'Get-ADComputer x -Properties ms-Mcs-AdmPwd', 'Get-ADUser x -Properties *', 'Get-WinEvent -LogName System', 'Get-WinEvent -LogName System -MaxEvents 9000',
    'Get-Service | % { $_ }', 'Get-Service | Where-Object { $_.Status -eq 1 }', 'Get-Content C:\\x.txt', 'Get-Service; Restart-Service x', 'Get-CimInstance Win32_UserAccount',
    'Test-Connection x', 'Get-Counter -Continuous', 'repadmin /syncall', 'Get-Service | Out-File x.txt', 'Get-Service {{secret:x}}']
  for (const c of bad) assert.equal(ps(c), 'ask', c)
  assert.equal(w('remote_ps', { host: 'nope', command: 'Get-Service' }), 'ask')
  assert.equal(isWatchPs('Get-Service'), true)
})

test('acceptance 1: other tools in watch', () => {
  assert.equal(w('read_file', { path: '.duty\\state.json' }), 'ask')
  assert.equal(w('read_file', { path: path.join(DUTY, '.duty', 'state.json') }), 'ask')
  assert.equal(w('read_file', { path: 'WATCH.md' }), 'allow')
  assert.equal(w('read_file', { path: 'C:\\Windows\\win.ini' }), 'ask')
  assert.equal(w('search_files', { pattern: 'x', path: '.' }), 'ask')
  assert.equal(w('ping', { host: 'abc.evil.tld' }), 'ask')
  assert.equal(w('ping', { host: '192.168.1.200' }), 'allow')
  assert.equal(w('check_port', { host: 'pve1.lan', port: 22 }), 'allow')
  for (const n of ['write_file', 'edit_file', 'run_command', 'memory_add', 'worker_start', 'use_skill', 'phone_send']) assert.equal(w(n, { command: 'x', path: 'a' }), 'ask', n)
  assert.equal(w('read_file', { path: 'a{{secret:x}}' }), 'ask')
})

function fakeLlm(script, seen) {
  let n = 0
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      try { seen.push(JSON.parse(body)) } catch { seen.push({}) }
      const calls = script[Math.min(n, script.length - 1)]
      n += 1
      const msg = Array.isArray(calls)
        ? { role: 'assistant', content: null, tool_calls: calls.map(([name, args], i) => ({ id: 'c' + n + '_' + i, type: 'function', function: { name, arguments: JSON.stringify(args) } })) }
        : { role: 'assistant', content: calls }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: msg, finish_reason: Array.isArray(calls) ? 'tool_calls' : 'stop' }] }))
    })
  })
  return server
}

test('acceptance 2: runAgentTurn watch: approve for ping/read_file, unknown tools not executed', async () => {
  const seen = []
  const server = fakeLlm([[['ping', { host: '192.168.1.1' }], ['read_file', { path: 'WATCH.md' }], ['worker_start', { task: 'x' }], ['write_file', { path: 'a.txt', content: 'x' }],
    ['ask_user', { question: 'q' }], ['use_skill', { name: 's' }], ['duty_fact', { text: 'f' }]], 'done'], seen)
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const conn = { id: '', baseUrl: 'http://127.0.0.1:' + server.address().port, model: 'x' }
  const asked = []
  const extra = []
  const approve = async (name, args, meta) => { asked.push(name); return decide(name, args, 'full', DUTY, [], 'watch', meta?.watchCtx) === 'allow' ? false : 'deferred' }
  const defs = (n) => ['duty_report', 'duty_propose', 'duty_fact', 'write_file'].map((x) => ({ type: 'function', function: { name: x, description: x, parameters: { type: 'object', properties: {} } } }))
  try {
    const hist = []
    const r = await runAgentTurn('tick', hist, {
      conn, cwd: DUTY, turnMode: 'watch', approve, watchCtx: CTX, idleMs: 20000,
      extraTools: defs(), extraExec: async (n) => { extra.push(n); return { ok: true } }, dutyPrompt: 'DUTY-PROMPT-MARK'
    })
    assert.equal(r.text, 'done')
    assert.deepEqual(asked, ['ping', 'read_file'])
    assert.deepEqual(extra, ['duty_fact'])
    const offered = seen[0].tools.map((x) => x.function.name)
    for (const bad of ['write_file', 'worker_start', 'ask_user', 'use_skill', 'phone_send', 'run_command']) assert.ok(!offered.includes(bad), bad)
    for (const o of offered) assert.ok(WATCH_TOOLS.has(o) || WATCH_EXTRA.has(o), o)
    assert.ok(offered.includes('duty_report') && offered.includes('http_check'))
    assert.match(seen[0].messages[0].content, /DUTY-PROMPT-MARK/)
    const tools = hist.filter((m) => m.role === 'tool').map((m) => m.content)
    assert.equal(tools.filter((c) => /not available in duty mode/.test(c)).length, 4)
  } finally { server.close() }
})

test('acceptance 2: maxToolCalls limits watch turn', async () => {
  const seen = []
  const server = fakeLlm([[['ping', { host: '1.1.1.1' }], ['ping', { host: '1.1.1.2' }], ['ping', { host: '1.1.1.3' }]], 'done'], seen)
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const conn = { id: '', baseUrl: 'http://127.0.0.1:' + server.address().port, model: 'x' }
  const asked = []
  try {
    const hist = []
    await runAgentTurn('tick', hist, { conn, cwd: DUTY, turnMode: 'watch', approve: async (n) => { asked.push(n); return false }, maxToolCalls: 2, idleMs: 20000 })
    assert.equal(asked.length, 2)
    assert.match(hist.filter((m) => m.role === 'tool')[2].content, /limit/)
  } finally { server.close() }
})

test('acceptance 3: http_check allow/ask by exact URL; redirect not followed', async () => {
  assert.equal(w('http_check', { url: 'https://192.168.1.41:8080/' }), 'allow')
  assert.equal(w('http_check', { url: 'https://192.168.1.41:8080/', method: 'HEAD' }), 'allow')
  assert.equal(w('http_check', { url: 'http://192.168.1.50/status?x=1' }), 'allow')
  assert.equal(w('http_check', { url: 'http://192.168.1.50/status?x=2' }), 'ask')
  assert.equal(w('http_check', { url: 'http://192.168.1.50/status' }), 'ask')
  assert.equal(w('http_check', { url: 'http://192.168.1.50/relay/0?turn=off' }), 'ask')
  assert.equal(w('http_check', { url: 'https://192.168.1.41:8080/', method: 'POST' }), 'ask')
  assert.notEqual(decide('http_check', { url: 'http://x/' }, 'safe', DUTY, [], '', null), 'allow')

  let target = 0
  const server = http.createServer((req, res) => {
    if (req.url === '/redir') { res.writeHead(302, { location: '/target' }); res.end(); return }
    if (req.url === '/target') target += 1
    if (req.url === '/bad') { res.writeHead(503); res.end('x'.repeat(1000)); return }
    res.writeHead(200); res.end('hello')
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = 'http://127.0.0.1:' + server.address().port
  try {
    const r = await httpCheck({ url: base + '/redir' })
    assert.equal(r.status, 302)
    assert.equal(r.location, '/target')
    assert.equal(target, 0)
    const ok = await httpCheck({ url: base + '/', method: 'GET' })
    assert.equal(ok.status, 200)
    assert.equal(ok.body, undefined)
    const bad = await httpCheck({ url: base + '/bad' })
    assert.equal(bad.status, 503)
    assert.equal(bad.body.length, 300)
    const mm = await httpCheck({ url: base + '/', expect_ip: '10.9.9.9' })
    assert.ok(mm.error)
  } finally { server.close() }
})

test('round 2: isWatchPs colon params, abbreviated properties, hosts', () => {
  const c = { hosts: ['dc1.lan'] }
  for (const x of ['Get-ADUser x -Prop ms-Mcs-AdmPwd', 'Get-ADUser x -Property ms-Mcs-AdmPwd', 'Get-ADUser x -Properties:ms-Mcs-AdmPwd', 'Get-ADComputer x -Pro LAPS',
    'Get-Service -Name:x', 'Resolve-DnsName evil.tld', 'Resolve-DnsName -Name evil.tld', 'Test-NetConnection evil.tld', 'Test-Connection evil.tld -Count 2',
    'Get-Service -ComputerName evil.tld', 'Get-ADUser x -Server evil.tld', 'Test-NetConnection -ComputerName evil.tld']) assert.equal(isWatchPs(x, c), false, x)
  for (const x of ['Resolve-DnsName 10.0.0.1', 'Resolve-DnsName dc1.lan', 'Resolve-DnsName -Name DC1.LAN', 'Test-NetConnection 192.168.1.5', 'Test-Connection dc1.lan -Count 2',
    'Get-Service -ComputerName 10.0.0.2', 'Get-ADUser x -Properties Enabled']) assert.equal(isWatchPs(x, c), true, x)
  assert.equal(ps('Get-ADUser x -Prop ms-Mcs-AdmPwd'), 'ask')
  assert.equal(ps('Resolve-DnsName evil.tld'), 'ask')
})

test('round 3: isWatchPs numeric param values before host target', () => {
  const c = { hosts: ['dc1'] }
  assert.equal(isWatchPs('Test-Connection -Count 1 192.168.1.200', c), true)
  assert.equal(isWatchPs('Test-NetConnection dc1 -Port 445', c), true)
  assert.equal(isWatchPs('Test-Connection -Count 1 x.evil.tld', c), false)
  assert.equal(isWatchPs('Test-Connection -Quiet x.evil.tld', c), false)
  assert.equal(isWatchPs('Test-NetConnection dc1 -Port abc', c), false)
})

test('round 2: http_check is watch-only', () => {
  for (const m of ['safe', 'ask_all', 'full']) assert.notEqual(decide('http_check', { url: 'http://x/' }, m, DUTY, [], '', null), 'allow', m)
  assert.equal(w('http_check', { url: 'https://192.168.1.41:8080/' }), 'allow')
})
