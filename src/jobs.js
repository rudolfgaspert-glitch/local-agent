import fs from 'node:fs'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { AsyncLocalStorage } from 'node:async_hooks'

export const PS_PREFIX =
  "$ProgressPreference = 'SilentlyContinue'; " +
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8; '

const SNAPSHOT_CMD = 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId),$($_.ParentProcessId)" }'

function parseRows(text) {
  const rows = []
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^(\d+),(\d+)$/.exec(line.trim())
    if (m) rows.push([Number(m[1]), Number(m[2])])
  }
  return rows
}

export function killTree(pid) {
  try {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
  } catch {
    // процесс мог уже завершиться
  }
}

// Снимок таблицы процессов [[pid, ppid], ...]; асинхронно, с ограничением по времени.
export function snapshotProcesses(limitMs) {
  return new Promise((resolve) => {
    let text = ''
    let done = false
    let child
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      try { child?.kill() } catch { /* ignore */ }
      resolve(parseRows(text))
    }
    const timer = setTimeout(finish, limitMs)
    try {
      child = spawn('powershell.exe', ['-NoProfile', '-Command', SNAPSHOT_CMD], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore']
      })
      child.stdout.on('data', (c) => { text += c.toString('utf8') })
      child.on('close', finish)
      child.on('error', finish)
    } catch {
      finish()
    }
  })
}

function snapshotProcessesSync() {
  try {
    const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', SNAPSHOT_CMD], {
      windowsHide: true, encoding: 'utf8', timeout: 4000
    })
    return parseRows(r.stdout || '')
  } catch {
    return []
  }
}

// Трекер потомков корневого процесса: накапливает pid, даже если родитель уже умер.
export function createTracker(rootPid) {
  const tracked = new Set([rootPid])
  let polling = false

  const add = (rows) => {
    let grew = true
    while (grew) {
      grew = false
      for (const [pid, ppid] of rows) {
        if (pid !== process.pid && !tracked.has(pid) && tracked.has(ppid)) {
          tracked.add(pid)
          grew = true
        }
      }
    }
  }
  const others = () => [...tracked].filter((p) => p !== rootPid)
  const killOthers = () => {
    const pids = others()
    if (pids.length === 0) return
    try {
      spawnSync('taskkill', ['/F', ...pids.flatMap((p) => ['/PID', String(p)])], { windowsHide: true, stdio: 'ignore' })
    } catch { /* ignore */ }
  }

  return {
    tracked,
    start() {
      if (polling) return
      polling = true
      ;(async () => {
        while (polling) {
          const rows = await snapshotProcesses(4000)
          if (!polling) break
          add(rows)
          await new Promise((r) => setTimeout(r, 1000))
        }
      })()
    },
    stop() { polling = false },
    // убить корень с деревом, затем свежий снимок и всех отслеженных
    async killAll() {
      polling = false
      killTree(rootPid)
      add(await snapshotProcesses(1200))
      killOthers()
    },
    killAllSync() {
      polling = false
      killTree(rootPid)
      add(snapshotProcessesSync())
      killOthers()
    }
  }
}

// ---------- фоновые задачи ----------
const jobs = new Map()
let counter = 0

function jobsDir() {
  return path.join(process.env.LOCALAPPDATA || process.env.TEMP || '.', 'local-agent', 'jobs')
}

function clipText(text, limit = 4000) {
  return text.length > limit ? '…' + text.slice(-limit) : text
}

function tailLines(file, n) {
  try {
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/)
    while (lines.length && lines[lines.length - 1] === '') lines.pop()
    return clipText(lines.slice(-n).join('\n'))
  } catch {
    return ''
  }
}

// Чат текущего хода: задаётся в gui.js / workers.js вокруг runAgentTurn; job_start берёт chatId отсюда.
export const turnContext = new AsyncLocalStorage()

const JOB_HIDE_AFTER_MS = 3600000

export function defaultJobTitle(command) {
  const text = String(command ?? '').split(PS_PREFIX).join('').replace(/\s+/g, ' ').trim()
  return text.length > 50 ? text.slice(0, 50) + '…' : text
}

export function startJob(command, cwd, { chatId = null, title = '' } = {}) {
  fs.mkdirSync(jobsDir(), { recursive: true })
  counter += 1
  const id = `j${counter}`
  const logFile = path.join(jobsDir(), `${id}.log`)
  const fd = fs.openSync(logFile, 'w')
  let child
  try {
    child = spawn('powershell.exe', ['-NoProfile', '-Command', PS_PREFIX + String(command)], {
      cwd: cwd || process.cwd(),
      windowsHide: true,
      detached: false,
      stdio: ['ignore', fd, fd]
    })
  } finally {
    fs.closeSync(fd)
  }
  const cleanTitle = String(title ?? '').replace(/\s+/g, ' ').trim().slice(0, 80) || defaultJobTitle(command)
  const job = {
    id, command: String(command), title: cleanTitle, chatId: typeof chatId === 'string' && chatId ? chatId : null, cleared: false, startedAt: Date.now(), endedAt: null,
    exitCode: null, status: 'running', logFile, child, tracker: createTracker(child.pid)
  }
  jobs.set(id, job)
  job.tracker.start()
  const end = (code) => {
    if (job.status !== 'running' && job.endedAt) return
    job.endedAt = Date.now()
    job.exitCode = code
    if (job.status === 'running') job.status = code === 0 ? 'done' : 'failed'
    job.tracker.stop()
  }
  child.on('exit', (code) => end(code))
  child.on('error', (err) => {
    try { fs.appendFileSync(logFile, `\nошибка запуска: ${err.message}\n`) } catch { /* ignore */ }
    end(-1)
  })
  return { id, status: job.status, title: job.title }
}

function isHidden(job, now) {
  if (job.status === 'running') return false
  return Boolean(job.cleared) || (Boolean(job.endedAt) && now - job.endedAt > JOB_HIDE_AFTER_MS)
}

function view(job, withLog, now = Date.now()) {
  const end = job.endedAt || now
  const v = {
    id: job.id,
    command: job.command,
    title: job.title || defaultJobTitle(job.command),
    chatId: job.chatId || null,
    hidden: isHidden(job, now),
    status: job.status,
    startedAt: job.startedAt,
    endedAt: job.endedAt,
    elapsedSec: Math.floor((end - job.startedAt) / 1000),
    exitCode: job.exitCode
  }
  if (withLog) v.log = tailLines(job.logFile, 40)
  return v
}

export function jobStatus(id) {
  const job = jobs.get(String(id))
  if (!job) return { error: 'Нет такой задачи: ' + id }
  return view(job, true)
}

export async function stopJob(id) {
  const job = jobs.get(String(id))
  if (!job) return { error: 'Нет такой задачи: ' + id }
  if (job.status === 'running') {
    job.status = 'stopped'
    await job.tracker.killAll()
    if (!job.endedAt) job.endedAt = Date.now()
  }
  return view(job, true)
}

// По умолчанию скрытые (завершены больше часа назад или очищены) не отдаются; { all: true } возвращает всё.
export function listJobs({ all = false, now = Date.now() } = {}) {
  const list = [...jobs.values()].map((j) => view(j, false, now))
  return all ? list : list.filter((j) => !j.hidden)
}

// Убрать из списка только завершённые (лог-файл остаётся на диске).
export function removeJob(id) {
  const job = jobs.get(String(id))
  if (!job) return { error: 'Нет такой задачи: ' + id }
  if (job.status === 'running') return { error: 'Задача ещё выполняется: ' + id, running: true }
  jobs.delete(job.id)
  return { ok: true, removed: [job.id] }
}

// Скрывает завершённые задачи (данные и лог остаются; видны через ?all=1). chatId: только задачи этого чата.
export function clearFinishedJobs(chatId = null) {
  const removed = []
  for (const [id, job] of jobs) {
    if (job.status === 'running' || job.cleared) continue
    if (chatId && job.chatId !== chatId) continue
    job.cleared = true
    removed.push(id)
  }
  return { ok: true, removed }
}

export function killAllJobs() {
  for (const job of jobs.values()) {
    if (job.status === 'running') {
      job.status = 'stopped'
      job.endedAt = Date.now()
      job.tracker.killAllSync()
    }
  }
}

let hooked = false
if (!hooked) {
  hooked = true
  process.on('exit', killAllJobs)
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK']) {
    try { process.on(sig, () => { killAllJobs(); process.exit(0) }) } catch { /* ignore */ }
  }
}

