import fs from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import http from 'node:http'
import https from 'node:https'
import dns from 'node:dns'
import { spawn } from 'node:child_process'
import { config, getWinPass } from './config.js'
import { reviewEditAllowed } from './policy.js'
import { t } from './i18n/index.js'
import * as screen from './screen.js'
import { PS_PREFIX, createTracker, startJob, jobStatus, stopJob, listJobs, turnContext } from './jobs.js'
import { useSkill } from './skills.js'
import { memSearch, memLs, memRead, memWrite } from './memcenter.js'

import { substituteSecrets, redactSecrets } from './secrets.js'
import { phoneState, sendToPhone, addNote } from './phonelink.js'

// Замена значений секретов во всех строках результата (строки, массивы, объекты).
export function redactDeep(v) {
  if (typeof v === 'string') return redactSecrets(v)
  if (Array.isArray(v)) return v.map(redactDeep)
  if (v && typeof v === 'object') {
    const o = {}
    for (const [k, x] of Object.entries(v)) o[k] = redactDeep(x)
    return o
  }
  return v
}

function clip(value) {
  if (typeof value !== 'string') return value
  return value.length > config.maxOutputChars
    ? value.slice(0, config.maxOutputChars) + `\n... (truncated, ${value.length} chars)`
    : value
}

const readFile = ({ path: target, offset, limit }, signal, ctx, base) => {
  try {
    const text = fs.readFileSync(path.resolve(base, target), 'utf8')
    const lines = text.split(/\r?\n/)
    if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
    const total = lines.length
    let start = Math.floor(Number(offset))
    if (!Number.isFinite(start) || start < 1) start = 1
    let count = Math.floor(Number(limit))
    if (!Number.isFinite(count) || count < 1) count = 400
    count = Math.min(count, 2000)
    if (start > total && total > 0) {
      return { content: '', startLine: start, endLine: start - 1, totalLines: total, error: `offset ${start} больше числа строк (${total})` }
    }
    const slice = lines.slice(start - 1, start - 1 + count)
    const endLine = start - 1 + slice.length
    const result = { content: clip(slice.join('\n')), startLine: start, endLine, totalLines: total }
    if (endLine < total) result.more = `есть ещё строки, вызови с offset=${endLine + 1}`
    return result
  } catch (err) {
    return { error: String(err.message || err) }
  }
}

const editFile = ({ path: target, old_text: oldText, new_text: newText, replace_all: replaceAll }, signal, ctx, base) => {
  try {
    if (typeof target !== 'string' || !target) return { error: 'path обязателен' }
    if (typeof oldText !== 'string' || oldText === '') return { error: 'old_text не должен быть пустым' }
    if (typeof newText !== 'string') return { error: 'new_text обязателен (строка)' }
    const file = path.resolve(base, target)
    const review = ctx && ctx.turnMode === 'review'
    if (review) {
      const chk = reviewEditAllowed(target, base, oldText, newText)
      if (!chk.ok) return { error: 'review: edit not allowed (' + chk.reason + '); use review_propose' }
    }
    const original = fs.readFileSync(file, 'utf8')
    let from = oldText
    let to = newText
    let n = original.split(from).length - 1
    if (n === 0 && original.includes('\r\n') && from.includes('\n') && !from.includes('\r\n')) {
      from = from.replace(/\n/g, '\r\n')
      to = to.replace(/\r?\n/g, '\r\n')
      n = original.split(from).length - 1
    }
    if (n === 0) return { error: 'old_text не найден', hint: 'прочитай нужные строки через read_file и скопируй текст точно' }
    if (n > 1 && replaceAll !== true) return { error: `old_text встречается ${n} раз; добавь соседние строки или replace_all=true` }
    const updated = replaceAll === true ? original.split(from).join(to) : original.replace(from, () => to)
    if (review && ctx.reviewBackup && ctx.reviewBackup.dir) {
      const rel = path.relative(path.resolve(base), file)
      const saved = ctx.reviewBackup.saved instanceof Set ? ctx.reviewBackup.saved : (ctx.reviewBackup.saved = new Set())
      if (!saved.has(rel)) {
        const dest = path.join(ctx.reviewBackup.dir, rel)
        if (!fs.existsSync(dest)) {
          fs.mkdirSync(path.dirname(dest), { recursive: true })
          fs.copyFileSync(file, dest)
        }
        saved.add(rel)
      }
    }
    fs.writeFileSync(file, updated, 'utf8')
    return { ok: true, path: target, replacements: replaceAll === true ? n : 1 }
  } catch (err) {
    return { error: String(err.message || err) }
  }
}

const writeFile = ({ path: target, content, append }, signal, ctx, base) => {
  try {
    const file = path.resolve(base, target)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    if (append === true) fs.appendFileSync(file, content, 'utf8')
    else fs.writeFileSync(file, content, 'utf8')
    return { ok: true, path: target, bytes: Buffer.byteLength(content, 'utf8'), append: append === true }
  } catch (err) {
    return { error: String(err.message || err) }
  }
}

const listDir = ({ path: target }, signal, ctx, base) => {
  try {
    return {
      entries: fs.readdirSync(path.resolve(base, target), { withFileTypes: true })
        .map((entry) => (entry.isDirectory() ? `${entry.name} [dir]` : entry.name))
    }
  } catch (err) {
    return { error: String(err.message || err) }
  }
}

const MAX_CAPTURE = 1024 * 1024

// Асинхронный запуск PowerShell: не блокирует event loop, отслеживает потомков,
// по таймауту/сигналу убивает всё дерево и всех отслеженных потомков.
function runPowershell(command, signal, timeoutMs, cwd) {
  return runProcess('powershell.exe', ['-NoProfile', '-Command', PS_PREFIX + command], { timeoutMs, signal, cwd })
}

// decode: необязательная функция Buffer -> string (по умолчанию utf8); cwd: рабочая папка процесса
function runProcess(exe, args, { timeoutMs, signal, decode, cwd, input, track = true } = {}) {
  const hasInput = typeof input === 'string'
  const limit = timeoutMs || config.commandTimeoutMs
  const dec = decode || ((b) => b.toString('utf8'))
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(exe, args, {
        cwd: cwd || process.cwd(),
        windowsHide: true,
        stdio: [hasInput ? 'pipe' : 'ignore', 'pipe', 'pipe']
      })
    } catch (err) {
      resolve({ error: String(err.message || err) })
      return
    }
    if (hasInput) {
      child.stdin.on('error', () => {})
      child.stdin.end(input)
    }

    const out = []
    const errs = []
    let outSize = 0
    let errSize = 0
    let killed = null
    let finished = false
    let exitCode = null
    let exited = false
    let exitTimer = null
    let killCap = null
    const tracker = track === false
      ? { start() {}, stop() {}, async killAll() { try { child.kill() } catch { /* ignore */ } } }
      : createTracker(child.pid)
    tracker.start()

    const collect = (list, chunk, size) => {
      if (size >= MAX_CAPTURE) return size
      list.push(chunk)
      return size + chunk.length
    }
    child.stdout.on('data', (c) => { outSize = collect(out, c, outSize) })
    child.stderr.on('data', (c) => { errSize = collect(errs, c, errSize) })

    const done = (extraErr) => {
      if (finished) return
      finished = true
      tracker.stop()
      clearTimeout(timer)
      clearTimeout(exitTimer)
      clearTimeout(killCap)
      if (signal) signal.removeEventListener('abort', onAbort)
      try { child.stdout.destroy() } catch { /* ignore */ }
      try { child.stderr.destroy() } catch { /* ignore */ }
      const result = {
        stdout: clip(dec(Buffer.concat(out))),
        stderr: clip(dec(Buffer.concat(errs)) + (extraErr || '')),
        status: exitCode
      }
      if (killed) result.killed = killed
      resolve(result)
    }

    const kill = async (reason) => {
      if (finished || killed) return
      killed = reason
      killCap = setTimeout(() => done(), 2000)
      await tracker.killAll()
      done()
    }

    const timer = setTimeout(() => kill('timeout'), limit)
    const onAbort = () => kill('stopped')
    if (signal) {
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }

    child.on('error', (err) => done(String(err.message || err)))
    child.on('exit', (code) => {
      exited = true
      exitCode = code
      // даём дочитать оставшийся вывод; не ждём 'close' (его держат потомки)
      exitTimer = setTimeout(() => { if (!killed) done() }, 500)
    })
    child.on('close', () => { if (exited && !killed) done() })
  })
}

const runCommand = ({ command, timeout_sec: timeoutSec }, signal, ctx, base) => {
  let ms
  const n = Math.floor(Number(timeoutSec))
  if (Number.isFinite(n) && n > 0) ms = Math.min(n, 3600) * 1000
  return runPowershell(String(command ?? ''), signal, ms, base)
}

// Значение как буквальная строка PowerShell в одинарных кавычках (в т.ч. «умные» кавычки удваиваются).
export const psQuote = (v) => "'" + String(v ?? '').replace(/(['\u2018\u2019\u201A\u201B])/g, '$1$1') + "'"

const searchFiles = async ({ pattern, path: target }, signal, ctx, base) => {
  const command =
    `Get-ChildItem -LiteralPath ${psQuote(target)} -Recurse -File | Select-String -Pattern ${psQuote(pattern)} | ` +
    `Select-Object -First 50 | ForEach-Object { $_.Path + ':' + $_.LineNumber + ':' + $_.Line }`
  const r = await runPowershell(command, signal, undefined, base)
  if (r.error) return r
  const result = { matches: r.stdout, stderr: r.stderr, status: r.status }
  if (r.killed) result.killed = r.killed
  return result
}

// ---------- сеть ----------
const oemDecoder = (() => {
  try { return new TextDecoder('ibm866') } catch { return null }
})()
const decodeOem = (buf) => (oemDecoder ? oemDecoder.decode(buf) : buf.toString('utf8'))

export function parsePing(text) {
  const out = { sent: 0, received: 0, lossPercent: 100, avgMs: null }
  const m = /=\s*(\d+)\s*,[^=\r\n]*=\s*(\d+)\s*,[^=\r\n]*=\s*(\d+)\s*\(\s*(\d+)\s*%/.exec(text)
  if (m) {
    out.sent = Number(m[1])
    out.received = Number(m[2])
    out.lossPercent = Number(m[4])
  }
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  // «Destination host unreachable» / «Заданный узел недоступен» / TTL expired от локальной машины — не ответ цели
  const bad = lines.filter((l) => /unreachable|недоступен|TTL expired|TTL\s+(?:transit|истек)|время жизни|срок жизни/i.test(l) && !/^(?:statistics|статистика)/i.test(l)).length
  if (m && bad > 0) {
    out.received = Math.max(0, out.received - bad)
    out.lossPercent = out.sent > 0 ? Math.round(((out.sent - out.received) / out.sent) * 100) : 100
  }
  const last = lines[lines.length - 1] || ''
  const a = /=\s*(\d+)\s*\S*\s*$/.exec(last)
  if (a && (last.match(/=/g) || []).length === 3) out.avgMs = Number(a[1])
  out.hasReply = out.received > 0 && lines.some((l) => /TTL\s*[=:]/i.test(l) && !/unreachable|недоступен|expired/i.test(l))
  return out
}

const pingTool = async ({ host, count }, signal, ctx, base) => {
  if (typeof host !== 'string' || !/^[\w.\-:]+$/.test(host)) return { error: 'host некорректен' }
  let c = Math.floor(Number(count))
  if (!Number.isFinite(c) || c < 1) c = 4
  c = Math.min(c, 20)
  const r = await runProcess('ping.exe', ['-n', String(c), '-w', '1000', host], { timeoutMs: (c * 2 + 5) * 1000, signal, decode: decodeOem, cwd: base, track: ctx?.track !== false })
  if (r.error) return r
  const p = parsePing(r.stdout)
  const result = {
    host,
    reachable: p.received > 0 && p.hasReply,
    sent: p.sent,
    received: p.received,
    lossPercent: p.lossPercent,
    avgMs: p.avgMs,
    raw: r.stdout.slice(0, 1500)
  }
  if (r.killed) result.killed = r.killed
  return result
}

const checkPort = ({ host, port, timeout_ms: timeoutMs }, signal) => new Promise((resolve) => {
  const portNum = Math.floor(Number(port))
  if (typeof host !== 'string' || !host) return resolve({ error: 'host обязателен' })
  if (!Number.isFinite(portNum) || portNum < 1 || portNum > 65535) return resolve({ error: 'port должен быть 1..65535' })
  let t = Math.floor(Number(timeoutMs))
  if (!Number.isFinite(t) || t < 1) t = 3000
  t = Math.min(t, 30000)
  const started = Date.now()
  const socket = net.connect({ host, port: portNum })
  let settled = false
  const finish = (open, error) => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    if (signal) signal.removeEventListener('abort', onAbort)
    socket.destroy()
    const r = { host, port: portNum, open, ms: Date.now() - started }
    if (error) r.error = error
    resolve(r)
  }
  const timer = setTimeout(() => finish(false, 'timeout'), t)
  const onAbort = () => finish(false, 'stopped')
  if (signal) {
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  socket.once('connect', () => finish(true))
  socket.once('error', (err) => finish(false, err.code || String(err.message || err)))
})

// ---------- http_check ----------
// Один запрос без редиректов; самоподписанные сертификаты принимаются, cert_days_left считается всегда.
// expect_ip (внутренний аргумент, модели не показывается): имя разрешается заранее и должно дать этот IP.
export function httpCheck(args, signal) {
  return new Promise((resolve) => {
    let u
    try { u = new URL(String(args?.url ?? '')) } catch { return resolve({ error: 'url некорректен' }) }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return resolve({ error: 'только http/https' })
    const method = String(args?.method || 'GET').toUpperCase() === 'HEAD' ? 'HEAD' : 'GET'
    let tmo = Math.floor(Number(args?.timeout_ms))
    if (!Number.isFinite(tmo) || tmo < 1) tmo = 5000
    tmo = Math.min(tmo, 30000)
    const started = Date.now()
    const mod = u.protocol === 'https:' ? https : http
    let settled = false
    let req = null
    const finish = (r) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
      try { req?.destroy() } catch { /* ignore */ }
      resolve(r)
    }
    const timer = setTimeout(() => finish({ error: 'timeout', ms: Date.now() - started }), tmo)
    const onAbort = () => finish({ error: 'stopped', ms: Date.now() - started })
    if (signal) {
      if (signal.aborted) return onAbort()
      signal.addEventListener('abort', onAbort, { once: true })
    }
    const host = u.hostname.replace(/^\[|\]$/g, '')
    const go = (ip) => {
      if (settled) return
      const opts = {
        method, protocol: u.protocol, hostname: host, port: u.port || undefined, path: u.pathname + u.search,
        headers: { 'user-agent': 'local-agent-duty', accept: '*/*' }, agent: false,
        lookup: ip ? (h, o, cb) => (o && o.all ? cb(null, [{ address: ip, family: ip.includes(':') ? 6 : 4 }]) : cb(null, ip, ip.includes(':') ? 6 : 4)) : undefined
      }
      if (u.protocol === 'https:') { opts.rejectUnauthorized = false; if (!net.isIP(host)) opts.servername = host }
      req = mod.request(opts, (res) => {
        let certDays
        try {
          const cert = res.socket?.getPeerCertificate?.()
          if (cert && cert.valid_to) certDays = Math.floor((new Date(cert.valid_to).getTime() - Date.now()) / 86400000)
        } catch { /* ignore */ }
        const status = res.statusCode
        const chunks = []
        let bytes = 0
        res.on('data', (c) => { bytes += c.length; if (chunks.length < 4 && method === 'GET') chunks.push(c) })
        res.on('error', (e) => finish({ error: e.code || String(e.message || e), ms: Date.now() - started }))
        res.on('end', () => {
          const r = { status, ms: Date.now() - started, bytes }
          if (certDays !== undefined && Number.isFinite(certDays)) r.cert_days_left = certDays
          if (status >= 300 && status < 400 && res.headers.location) r.location = String(res.headers.location).slice(0, 300)
          if (!(status >= 200 && status < 400) && method === 'GET') r.body = Buffer.concat(chunks).toString('utf8').slice(0, 300)
          finish(r)
        })
        res.on('close', () => { if (!settled) finish({ status, ms: Date.now() - started, bytes }) })
      })
      req.on('error', (e) => finish({ error: e.code || String(e.message || e), ms: Date.now() - started }))
      req.end()
    }
    if (args?.expect_ip) {
      dns.lookup(host, { family: 0 }, (err, addr) => {
        if (err) return finish({ error: err.code || String(err.message || err), ms: Date.now() - started })
        if (addr !== String(args.expect_ip)) return finish({ error: 'dns_mismatch', ip: addr, ms: Date.now() - started })
        go(addr)
      })
    } else go(null)
  })
}
const httpCheckTool = (args, signal) => httpCheck(args, signal)

// ---------- ssh ----------
const SSH_EXE = 'C:\\WINDOWS\\System32\\OpenSSH\\ssh.exe'

export function resolveSshHost(host) {
  const key = String(host ?? '').trim().replace(/^\./, '')
  if (!key) return null
  const hit = config.sshHosts.find((h) => h.alias === key) || config.sshHosts.find((h) => h.host === key)
  return hit ? hit.host : null
}

const sshTool = async ({ host, command, timeout_sec: timeoutSec }, signal, ctx, base) => {
  if (!config.sshHosts.length) return { error: 'SSH-хосты не настроены: добавьте их в Настройках' }
  const ip = resolveSshHost(host)
  if (!ip) return { error: 'хост не в списке: ' + config.sshHosts.map((h) => h.alias).join(' ') }
  if (typeof command !== 'string' || !command.trim()) return { error: 'command обязателен' }
  let sec = Math.floor(Number(timeoutSec))
  if (!Number.isFinite(sec) || sec < 1) sec = 60
  sec = Math.min(sec, 600)
  if (!config.sshKey || !fs.existsSync(config.sshKey)) return { error: 'SSH-ключ не найден: ' + config.sshKey + '; укажите путь в Настройках' }
  const args = [
    '-i', config.sshKey,
    '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', '-o', 'ServerAliveInterval=10',
    `${config.sshUser}@${ip}`, command
  ]
  const r = await runProcess(SSH_EXE, args, { timeoutMs: sec * 1000, signal, cwd: base })
  if (r.error) return r
  return { host: ip, ...r }
}

// ---------- remote_ps: PowerShell на Windows-хостах (WinRM или SSH) ----------
const WINRM_SCRIPT = [
  "$ErrorActionPreference='Continue'",
  '[Console]::OutputEncoding=[Text.Encoding]::UTF8',
  '$j=[Console]::In.ReadToEnd()|ConvertFrom-Json',
  '$sec=ConvertTo-SecureString $j.p -AsPlainText -Force',
  '$cred=New-Object System.Management.Automation.PSCredential($j.u,$sec)',
  // Неостанавливающие ошибки не обрывают вывод: он печатается целиком, ошибки собираются в $ev.
  '$ev=@(); $o=$null',
  'try { $o=Invoke-Command -ComputerName $j.h -Credential $cred -ScriptBlock ([scriptblock]::Create($j.c)) -ErrorAction SilentlyContinue -ErrorVariable ev } catch { $ev=@($_) }',
  'if ($o) { [Console]::Out.Write(($o | Out-String -Width 200)) }',
  // Ошибкой подключения считаются только транспортные ошибки и PSSessionStateBroken; остальное идёт в stderr как есть.
  'foreach ($e in $ev) { if (($e.Exception -is [System.Management.Automation.Remoting.PSRemotingTransportException]) -or ([string]$e.FullyQualifiedErrorId -like "*PSSessionStateBroken") -or ([string]$e.FullyQualifiedErrorId -match "CannotUseIPAddress|WinRMOperationTimeout")) { [Console]::Error.WriteLine("REMOTE_PS_ERR|" + $e.FullyQualifiedErrorId + "|" + $e.CategoryInfo.Category); exit 1 } }',
  'foreach ($e in $ev) { [Console]::Error.WriteLine(([string]($e | Out-String)).Trim()) }'
].join('; ')

function winrmErrorText(fqid, category) {
  const id = String(fqid || '')
  const cat = String(category || '')
  if (/CannotUseIPAddress/i.test(id)) {
    return 'WinRM: к хосту по IP-адресу в рабочей группе без HTTPS подключиться нельзя. Владельцу нужно добавить хост в TrustedHosts (или настроить HTTPS) самому; агент этого не делает.'
  }
  if (/AccessDenied/i.test(id) || /AccessDenied|PermissionDenied/i.test(cat)) {
    return 'WinRM: доступ запрещён. Проверьте имя пользователя и пароль в Настройках (учётная запись должна быть в группе администраторов или «Remote Management Users»).'
  }
  if (/WinRMOperationTimeout/i.test(id) || /OperationTimeout/i.test(id)) {
    return 'WinRM: хост не ответил вовремя. Проверьте, что он включён, служба WinRM запущена и порт 5985 открыт.'
  }
  return 'WinRM: ' + (id || 'ошибка') + (cat ? ' (' + cat + ')' : '')
}

const remotePsTool = async ({ host, command, timeout_sec: timeoutSec }, signal, ctx, base) => {
  if (!config.winHosts.length) return { error: 'Windows-хосты не настроены: добавьте их в Настройках' }
  const key = String(host ?? '').trim()
  const entry = config.winHosts.find((h) => h.alias === key)
  if (!entry) return { error: 'хост не в списке: ' + config.winHosts.map((h) => h.alias).join(' ') }
  if (typeof command !== 'string' || !command.trim()) return { error: 'command обязателен' }
  let sec = Math.floor(Number(timeoutSec))
  if (!Number.isFinite(sec) || sec < 1) sec = 60
  sec = Math.min(sec, 600)

  if (entry.transport === 'ssh') {
    if (!config.sshKey || !fs.existsSync(config.sshKey)) return { error: 'SSH-ключ не найден: ' + config.sshKey + '; укажите путь в Настройках' }
    const encoded = Buffer.from(PS_PREFIX + command, 'utf16le').toString('base64')
    const args = [
      '-i', config.sshKey,
      '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', '-o', 'ServerAliveInterval=10',
      `${entry.user}@${entry.host}`,
      'powershell -NoProfile -EncodedCommand ' + encoded
    ]
    const r = await runProcess(SSH_EXE, args, { timeoutMs: sec * 1000, signal, cwd: base })
    if (r.error) return r
    return { host: entry.alias, ...r }
  }

  const pass = await getWinPass(entry.alias)
  if (!pass) return { error: 'Для хоста ' + entry.alias + ' не сохранён пароль: введите его в Настройках' }
  // не-ASCII экранируем, чтобы кодировка консольного ввода PowerShell не искажала пароль
  const payload = JSON.stringify({ p: pass, c: command, h: entry.host, u: entry.user })
    .replace(/[\u0080-￿]/g, (ch) => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'))
  const r = await runProcess('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WINRM_SCRIPT], {
    timeoutMs: sec * 1000, signal, cwd: base, input: payload
  })
  if (r.error) return r
  const m = /REMOTE_PS_ERR\|([^|\r\n]*)\|([^|\r\n]*)/.exec(r.stderr || '')
  if (m) return { error: winrmErrorText(m[1], m[2]) }
  return { host: entry.alias, ...r }
}

// ---------- экран ВМ (консоль Proxmox) ----------
const screenShotTool = async ({ host }, signal, ctx) => {
  if (ctx && ctx.vision === false) return { error: 'у активного подключения нет vision: включите «Модель видит изображения» в настройках подключения или выберите другое' }
  const png = await screen.screenshot(String(host ?? '').trim(), signal)
  const size = screen.lastSize(String(host ?? '').trim())
  return {
    host: String(host).trim(), width: size.w, height: size.h,
    note: 'Скриншот передан изображением. Координаты screen_click считаются в пикселях этого снимка.',
    image: 'data:image/png;base64,' + png.toString('base64')
  }
}
const screenClickTool = ({ host, x, y, button, double }, signal) => screen.click(String(host ?? '').trim(), x, y, button, double === true, signal)
const screenTypeTool = ({ host, text }, signal) => screen.typeText(String(host ?? '').trim(), text, signal)
const screenKeyTool = ({ host, keys }, signal) => screen.key(String(host ?? '').trim(), keys, signal)

// ---------- todo / ask_user ----------
const NO_CTX = { error: 'недоступно в этом режиме, спроси текстом' }

const todoTool = ({ items }, signal, ctx) => {
  if (!Array.isArray(items) || items.length < 1 || items.length > 12) return { error: 'items: от 1 до 12 пунктов' }
  const clean = []
  for (const it of items) {
    const text = typeof it === 'string' ? it : it?.text
    if (typeof text !== 'string' || !text.trim()) return { error: 'у каждого пункта нужен text' }
    clean.push({ text: text.trim().slice(0, 200), done: typeof it === 'object' && it.done === true })
  }
  if (!ctx || typeof ctx.onTodo !== 'function') return NO_CTX
  ctx.onTodo(clean)
  return { ok: true, remaining: clean.filter((i) => !i.done).length }
}

const askUserTool = async ({ question, options, allow_text: allowText }, signal, ctx) => {
  if (typeof question !== 'string' || !question.trim()) return { error: 'question обязателен' }
  if (!Array.isArray(options) || options.length < 2 || options.length > 5 || options.some((o) => typeof o !== 'string' || !o.trim())) {
    return { error: 'options: от 2 до 5 непустых строк' }
  }
  if (!ctx || typeof ctx.askUser !== 'function') return NO_CTX
  const answer = await ctx.askUser(question.trim(), options.map((o) => o.trim()), allowText !== false)
  if (answer && typeof answer === 'object' && answer.error) return { error: answer.error }
  return { answer }
}

// ---------- memory ----------
function readMemoryLines() {
  try {
    return fs.readFileSync(config.memoryFile, 'utf8').split(/\r?\n/).filter((l) => l.trim())
  } catch {
    return []
  }
}

function writeMemoryLines(lines) {
  fs.mkdirSync(path.dirname(config.memoryFile), { recursive: true })
  fs.writeFileSync(config.memoryFile, lines.length ? lines.join('\n') + '\n' : '', 'utf8')
}

export function memoryBlock() {
  let text = ''
  try { text = fs.readFileSync(config.memoryFile, 'utf8').trim() } catch { return '' }
  if (!text) return ''
  if (text.length > 4000) text = text.slice(-4000)
  return 'Заметки (memory):\n' + text
}

const memoryAdd = ({ note }) => {
  if (typeof note !== 'string') return { error: 'note обязателен' }
  const clean = note.replace(/\s+/g, ' ').trim().slice(0, 300)
  if (!clean) return { error: 'note пустой' }
  const lines = readMemoryLines()
  if (lines.some((l) => l.replace(/^- \d{4}-\d{2}-\d{2}: /, '') === clean)) return { ok: true, duplicate: true }
  const d = new Date()
  const stamp = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  lines.push(`- ${stamp}: ${clean}`)
  writeMemoryLines(lines)
  return { ok: true, total: lines.length }
}

const memoryRemove = ({ text }) => {
  if (typeof text !== 'string' || !text.trim()) return { error: 'text обязателен' }
  const lines = readMemoryLines()
  const hits = lines.filter((l) => l.includes(text.trim()))
  if (hits.length !== 1) {
    return { error: hits.length === 0 ? 'совпадений нет' : `совпадений ${hits.length}; уточни text`, candidates: (hits.length ? hits : lines).slice(0, 20) }
  }
  writeMemoryLines(lines.filter((l) => l !== hits[0]))
  return { ok: true, removed: hits[0] }
}

const jobStart = ({ command, title }, signal, ctx, base) => {
  if (!command || typeof command !== 'string') return { error: 'command обязателен' }
  try {
    const chatId = (ctx && typeof ctx.chatId === 'string' && ctx.chatId) || turnContext.getStore()?.chatId || null
    return startJob(command, base, { chatId, title: typeof title === 'string' ? title : '' })
  } catch (err) {
    return { error: String(err.message || err) }
  }
}
const jobStatusTool = ({ id }) => jobStatus(id)
const jobStopTool = ({ id }) => stopJob(id)
const jobListTool = () => ({ jobs: listJobs().map((j) => ({ id: j.id, status: j.status, elapsedSec: j.elapsedSec, command: j.command.slice(0, 120) })) })

const baseToolDefinitions = [
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Прочитать текстовый файл. Большие файлы читай частями: read_file {path, offset:401, limit:200}. offset — номер первой строки с 1, limit — число строк (по умолчанию 400, максимум 2000). Возвращает content, startLine, endLine, totalLines и more, если есть продолжение. Номера строк в content не вставлены.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Absolute or relative file path.' },
          offset: { type: 'integer', description: 'Номер первой строки (с 1).' },
          limit: { type: 'integer', description: 'Сколько строк прочитать (по умолчанию 400, максимум 2000).' }
        },
        required: ['path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'edit_file',
      description: 'Точечно заменить текст в файле, не переписывая его целиком. Пример: edit_file {path:"a.js", old_text:"const x = 1", new_text:"const x = 2"}. old_text копируй из read_file точно, без номеров строк; если он встречается несколько раз — добавь соседние строки или replace_all=true.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Путь к файлу.' },
          old_text: { type: 'string', description: 'Точный фрагмент, который нужно заменить (не пустой).' },
          new_text: { type: 'string', description: 'Новый текст.' },
          replace_all: { type: 'boolean', description: 'Заменить все вхождения (по умолчанию false).' }
        },
        required: ['path', 'old_text', 'new_text']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'ping',
      description: 'Проверить доступность хоста пингом. Пример: ping {host:"8.8.8.8"} или ping {host:"8.8.8.8", count:2}. Возвращает reachable, sent, received, lossPercent, avgMs.',
      parameters: {
        type: 'object',
        properties: {
          host: { type: 'string', description: 'IP или имя хоста.' },
          count: { type: 'integer', description: 'Число пакетов (по умолчанию 4).' }
        },
        required: ['host']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'check_port',
      description: 'Проверить, открыт ли TCP-порт. Пример: check_port {host:"192.168.1.10", port:22}. Возвращает open true/false и время в мс.',
      parameters: {
        type: 'object',
        properties: {
          host: { type: 'string', description: 'IP или имя хоста.' },
          port: { type: 'integer', description: 'TCP-порт 1..65535.' },
          timeout_ms: { type: 'integer', description: 'Таймаут в мс (по умолчанию 3000).' }
        },
        required: ['host', 'port']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'http_check',
      description: 'Один HTTP-запрос без редиректов (самоподписанные сертификаты принимаются). Пример: http_check {url:"https://192.168.1.10:8090/", method:"GET"}. Возвращает status, ms, bytes, cert_days_left; тело — только первые 300 символов при коде не 2xx/3xx.',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'http(s)-адрес.' },
          method: { type: 'string', enum: ['GET', 'HEAD'], description: 'GET (по умолчанию) или HEAD.' },
          timeout_ms: { type: 'integer', description: 'Таймаут в мс (по умолчанию 5000, максимум 30000).' }
        },
        required: ['url']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'ssh',
      description: 'Выполнить команду по SSH на настроенном хосте. Пример: ssh {host:"<alias>", command:"uptime"}. Только диагностика; ничего не устанавливай на хосты.',
      parameters: {
        type: 'object',
        properties: {
          host: { type: 'string', description: 'Alias хоста из Настроек или его адрес.' },
          command: { type: 'string', description: 'Команда Linux (одна строка).' },
          timeout_sec: { type: 'integer', description: 'Таймаут в секундах (по умолчанию 60).' }
        },
        required: ['host', 'command']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'remote_ps',
      description: 'Выполнить команду PowerShell на настроенном Windows-хосте. Пример: remote_ps {host:"<alias>", command:"Get-Service | select -First 5"}. Только диагностика.',
      parameters: {
        type: 'object',
        properties: {
          host: { type: 'string', description: 'Alias Windows-хоста из Настроек.' },
          command: { type: 'string', description: 'Команда PowerShell.' },
          timeout_sec: { type: 'integer', description: 'Таймаут в секундах (по умолчанию 60, максимум 600).' }
        },
        required: ['host', 'command']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'screen_shot',
      description: 'Снимок экрана Windows-ВМ через консоль Proxmox (хосты с pve/vmid). Пример: screen_shot {host:"<alias>"}.',
      parameters: { type: 'object', properties: { host: { type: 'string', description: 'Alias Windows-хоста.' } }, required: ['host'] }
    }
  },
  {
    type: 'function',
    function: {
      name: 'screen_click',
      description: 'Клик мышью по экрану ВМ. x, y — пиксели последнего снимка (сначала screen_shot). Требует подтверждения владельца. После действия сделай новый screen_shot.',
      parameters: {
        type: 'object',
        properties: {
          host: { type: 'string', description: 'Alias Windows-хоста.' },
          x: { type: 'integer', description: 'X в пикселях снимка.' },
          y: { type: 'integer', description: 'Y в пикселях снимка.' },
          button: { type: 'string', description: 'left (по умолчанию), right или middle.' },
          double: { type: 'boolean', description: 'Двойной клик.' }
        },
        required: ['host', 'x', 'y']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'screen_type',
      description: 'Набрать ASCII-текст на экране ВМ (раскладка US, до 500 символов). Никогда не вводи пароли и секреты. Для не-ASCII используй remote_ps. Требует подтверждения владельца.',
      parameters: {
        type: 'object',
        properties: { host: { type: 'string', description: 'Alias Windows-хоста.' }, text: { type: 'string', description: 'Текст.' } },
        required: ['host', 'text']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'screen_key',
      description: 'Нажать клавиши на экране ВМ: комбинации через пробел, например "ctrl-alt-delete", "win-r", "Enter", "Tab", "F5". Требует подтверждения владельца.',
      parameters: {
        type: 'object',
        properties: { host: { type: 'string', description: 'Alias Windows-хоста.' }, keys: { type: 'string', description: 'Комбинации клавиш.' } },
        required: ['host', 'keys']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'todo',
      description: 'Вести план задачи (для задач из 3+ шагов). Каждый вызов заменяет весь план целиком (1–12 пунктов). Пример: todo {items:[{text:"Прочитать конфиг", done:true},{text:"Исправить порт", done:false}]}.',
      parameters: {
        type: 'object',
        properties: {
          items: {
            type: 'array',
            description: 'Весь план: пункты с text и done.',
            items: {
              type: 'object',
              properties: { text: { type: 'string' }, done: { type: 'boolean' } },
              required: ['text', 'done']
            }
          }
        },
        required: ['items']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'ask_user',
      description: 'Задать пользователю вопрос с вариантами ответа, когда не хватает выбора (какой хост, какой контейнер). Пример: ask_user {question:"На каком хосте?", options:["host-a", "host-b"]}. 2–5 вариантов.',
      parameters: {
        type: 'object',
        properties: {
          question: { type: 'string', description: 'Вопрос.' },
          options: { type: 'array', items: { type: 'string' }, description: '2–5 вариантов ответа.' },
          allow_text: { type: 'boolean', description: 'Разрешить свой ответ текстом (по умолчанию true).' }
        },
        required: ['question', 'options']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'memory_add',
      description: 'Запомнить устойчивый факт между чатами (до 300 символов). Пример: memory_add {note:"Проект лежит в D:/work/site"}. Не сохраняй одноразовые результаты.',
      parameters: {
        type: 'object',
        properties: { note: { type: 'string', description: 'Короткая заметка одной строкой.' } },
        required: ['note']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'memory_remove',
      description: 'Удалить одну заметку из памяти по подстроке. Если совпадений не одно — вернёт список кандидатов.',
      parameters: {
        type: 'object',
        properties: { text: { type: 'string', description: 'Подстрока заметки.' } },
        required: ['text']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'mem_search',
      description: 'Поиск в центре памяти (общая память с Claude): факты и прошлые диалоги. Пример: mem_search {query:"медиастек", limit:6}.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Что искать.' },
          limit: { type: 'integer', description: 'Сколько результатов (1..10, по умолчанию 6).' }
        },
        required: ['query']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'use_skill',
      description: 'Загрузить навык (инструкцию) по имени из блока «Навыки» системного промпта: вернёт текст SKILL.md и список файлов навыка (их читай read_file). Пример: use_skill {name:"ponytail"}.',
      parameters: {
        type: 'object',
        properties: { name: { type: 'string', description: 'Имя навыка.' } },
        required: ['name']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'mem_ls',
      description: 'Список файлов центра памяти с краткими описаниями. Пример: mem_ls {prefix:"Тема"}.',
      parameters: {
        type: 'object',
        properties: { prefix: { type: 'string', description: 'Префикс пути (необязательно).' } }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'mem_read',
      description: 'Прочитать файл центра памяти по пути. Пример: mem_read {path:"Тема-Что.md"}.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: 'Путь файла из mem_ls.' } },
        required: ['path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'mem_write',
      description: 'Записать проверенный вывод или инструкцию в центр памяти (.md, без паролей и ключей). Существующий файл L2 (см. mem_ls) обновляется; новый путь сохраняется в диалоги Центра. Пример: mem_write {path:"Тема-Что.md", content:"...", summary:"кратко"}. Требует подтверждения владельца.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Короткий путь вида Тема-Что.md.' },
          content: { type: 'string', description: 'Текст файла (Markdown).' },
          summary: { type: 'string', description: 'Краткое описание файла.' }
        },
        required: ['path', 'content']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Write content to a file, creating parent directories if needed. For big files write the first part, then call again with append: true.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Absolute or relative file path.' },
          content: { type: 'string', description: 'Full file content to write.' },
          append: { type: 'boolean', description: 'Append content to the end of the file instead of overwriting. Use it to write big files in parts.' }
        },
        required: ['path', 'content']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'list_dir',
      description: 'List the entries of a directory. Subdirectories are marked with [dir].',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Directory path.' }
        },
        required: ['path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'run_command',
      description: 'Run a PowerShell command and return stdout, stderr and exit status.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'PowerShell command line to execute.' },
          timeout_sec: {
            type: 'integer',
            description: 'Таймаут в секундах (по умолчанию 120, максимум 3600). Для долгих задач (массовые проверки, загрузки) укажи timeout_sec; не запускай фоновые процессы через Start-Process / Start-Job — они будут убиты.'
          }
        },
        required: ['command']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'job_start',
      description: 'Запустить фоновую задачу PowerShell и сразу вернуть id. Используй для всего, что может идти дольше ~1 минуты (массовые проверки URL, загрузки, сканирования). После запуска ответь пользователю, что задача запущена; статус смотри через job_status не чаще раза в ~30 с. Не жди в цикле через Start-Sleep: завершай ход и предложи пользователю спросить статус позже.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Команда PowerShell.' },
          title: { type: 'string', description: 'Короткое человеческое название задачи (до 80 символов), например «Проверка ссылок каталога». Показывается владельцу вместо сырой команды.' }
        },
        required: ['command']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'job_status',
      description: 'Статус фоновой задачи: running/done/failed/stopped, время, код выхода и последние 40 строк вывода.',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string', description: 'Id задачи, например j1.' } },
        required: ['id']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'job_stop',
      description: 'Остановить фоновую задачу вместе со всеми её процессами.',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string', description: 'Id задачи.' } },
        required: ['id']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'job_list',
      description: 'Список фоновых задач с их статусами.',
      parameters: { type: 'object', properties: {} }
    }
  },
  {
    type: 'function',
    function: {
      name: 'search_files',
      description: 'Search files recursively for a pattern; returns up to 50 path:line:text matches.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Regex or literal pattern for Select-String.' },
          path: { type: 'string', description: 'Root directory to search.' }
        },
        required: ['pattern', 'path']
      }
    }
  }
]

// Список инструментов для модели: ssh только если в Настройках есть хосты; alias подставляются в описание.
const PHONE_TOOLS = new Set(['phone_send', 'phone_note'])
const phoneReady = () => { const st = phoneState(); return st.enabled && Boolean(st.relayUrl) }

const phoneSendTool = async ({ text }) => {
  if (!phoneReady()) return { error: 'phone link is disabled or not configured' }
  const msg = String(text ?? '').trim().slice(0, 2000)
  if (!msg) return { error: 'text is empty' }
  await sendToPhone({ type: 'reply', chatId: null, text: msg })
  return { ok: true }
}

const phoneNoteTool = async ({ text }) => {
  if (!phoneReady()) return { error: 'phone link is disabled or not configured' }
  await addNote(String(text ?? '').slice(0, 2000))
  return { ok: true }
}

const phoneToolDefs = [
  { type: 'function', function: { name: 'phone_send', description: 'Отправить короткое сообщение на телефон владельца. Пример: phone_send {text:"Готово: бэкап сделан"}.', parameters: { type: 'object', properties: { text: { type: 'string', description: 'Текст сообщения.' } }, required: ['text'] } } },
  { type: 'function', function: { name: 'phone_note', description: 'Дописать общую заметку, видимую на телефоне (до 2000 символов). Пример: phone_note {text:"Купить SSD"}.', parameters: { type: 'object', properties: { text: { type: 'string', description: 'Текст заметки.' } }, required: ['text'] } } }
]

export function getToolDefinitions() {
  const hosts = config.sshHosts
  const winList = config.winHosts.map((h) => h.alias).join(', ')
  return [...baseToolDefinitions, ...(phoneReady() ? phoneToolDefs : [])]
    .filter((t) => t.function.name !== 'ssh' || hosts.length > 0)
    .filter((t) => t.function.name !== 'remote_ps' || config.winHosts.length > 0)
    .filter((t) => !screen.SCREEN_TOOLS.has(t.function.name) || screen.hasScreenHosts())
    .map((t) => {
      if (t.function.name === 'remote_ps') {
        return {
          ...t,
          function: {
            ...t.function,
            description: t.function.description + ' Доступные хосты (alias): ' + winList + '.',
            parameters: {
              ...t.function.parameters,
              properties: {
                ...t.function.parameters.properties,
                host: { type: 'string', description: 'Alias Windows-хоста (' + winList + ').' }
              }
            }
          }
        }
      }
      if (t.function.name !== 'ssh') return t
      const list = hosts.map((h) => h.alias).join(', ')
      return {
        ...t,
        function: {
          ...t.function,
          description: t.function.description + ' Доступные хосты (alias): ' + list + '.',
          parameters: {
            ...t.function.parameters,
            properties: {
              ...t.function.parameters.properties,
              host: { type: 'string', description: 'Alias хоста (' + list + ') или его адрес.' }
            }
          }
        }
      }
    })
}

const implementations = {
  read_file: readFile,
  edit_file: editFile,
  ping: pingTool,
  check_port: checkPort,
  http_check: httpCheckTool,
  ssh: sshTool,
  remote_ps: remotePsTool,
  screen_shot: screenShotTool,
  screen_click: screenClickTool,
  screen_type: screenTypeTool,
  screen_key: screenKeyTool,
  todo: todoTool,
  ask_user: askUserTool,
  memory_add: memoryAdd,
  mem_search: memSearch,
  mem_ls: memLs,
  mem_read: memRead,
  use_skill: useSkill,
  mem_write: memWrite,
  memory_remove: memoryRemove,
  write_file: writeFile,
  list_dir: listDir,
  run_command: runCommand,
  phone_send: phoneSendTool,
  phone_note: phoneNoteTool,
  search_files: searchFiles,
  job_start: jobStart,
  job_status: jobStatusTool,
  job_stop: jobStopTool,
  job_list: jobListTool
}

export async function executeTool(name, args, signal, ctx) {
  const impl = implementations[name]
  if (!impl) return { error: 'unknown tool' }
  const base = (ctx && ctx.cwd) || process.cwd()
  let result
  let substituted = false
  try {
    // {{secret:имя}} подставляется только здесь, прямо перед запуском; в историю уходит исходный текст
    if ((name === 'run_command' || name === 'remote_ps') && typeof args?.command === 'string' && args.command.includes('{{secret:')) {
      args = { ...args, command: await substituteSecrets(args.command) }
      substituted = true
    }
    result = await impl(args || {}, signal, ctx, base)
  } catch (err) {
    result = { error: String(err.message || err) }
  }
  if (substituted) result = redactDeep(result)
  // результаты удалённых инструментов помечаются, чтобы модель не путала их с этим ПК
  if ((name === 'remote_ps' || screen.SCREEN_TOOLS.has(name)) && result && typeof result === 'object') {
    const entry = config.winHosts.find((h) => h.alias === String(args?.host ?? '').trim())
    if (entry) return { remote: t('ui.remoteMarker', { alias: entry.alias, host: entry.host }), ...result }
  }
  return result
}