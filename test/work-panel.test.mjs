import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// Данные приложения — во временной папке; переменные задаются до загрузки модулей.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'la-workpanel-'))
process.env.LOCALAPPDATA = tmp
const { turnContext, listJobs, clearFinishedJobs, stopJob, killAllJobs, defaultJobTitle } = await import('../src/jobs.js')
const { executeTool } = await import('../src/tools.js')
const W = await import('../src/workers.js')

after(() => { try { killAllJobs() } catch { /* ignore */ } try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* ignore */ } })

const HOUR = 3600000
const wait = async (cond, ms = 20000) => {
  const t0 = Date.now()
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timeout')
    await new Promise((r) => setTimeout(r, 100))
  }
}
const cwd = process.cwd()
const runJob = (chatId, args) => turnContext.run({ chatId }, () => executeTool('job_start', { command: 'Write-Output ok', ...args }, undefined, { cwd }))
const byId = (id) => listJobs({ all: true }).find((j) => j.id === id)

// ----- 1. chatId и title у задач -----
test('job_start: chatId from turn, title, default title, worker parentChatId', async () => {
  const a = await runJob('chatA', { title: 'Проверка ссылок' })
  assert.equal(byId(a.id).chatId, 'chatA')
  assert.equal(byId(a.id).title, 'Проверка ссылок')
  const long = 'Write-Output ' + 'x'.repeat(200)
  const b = await runJob('chatA', { command: long })
  assert.equal(byId(b.id).title, defaultJobTitle(long))
  assert.ok(byId(b.id).title.length <= 51)
  // из исполнителя: контекст хода несёт parentChatId
  const w = await runJob('parentChat', {})
  assert.equal(byId(w.id).chatId, 'parentChat')
  // без чата
  const n = await executeTool('job_start', { command: 'Write-Output ok' }, undefined, { cwd })
  assert.equal(byId(n.id).chatId, null)
  const longTitle = await runJob('chatA', { title: 'я'.repeat(200) })
  assert.equal(byId(longTitle.id).title.length, 80)
  const defs = (await import('../src/tools.js')).getToolDefinitions().find((d) => d.function.name === 'job_start')
  assert.ok(defs.function.parameters.properties.title)
  for (const id of [a.id, b.id, w.id, n.id, longTitle.id]) await wait(() => byId(id).status !== 'running')
})

// ----- 2. скрытие через час -----
test('jobs finished over an hour ago are hidden unless all=1; clear hides per chat', async () => {
  const j = await runJob('chatH', { title: 'old' })
  await wait(() => byId(j.id).status !== 'running')
  assert.ok(listJobs().some((x) => x.id === j.id && x.hidden === false))
  const later = Date.now() + 2 * HOUR
  assert.ok(!listJobs({ now: later }).some((x) => x.id === j.id))
  const hiddenView = listJobs({ all: true, now: later }).find((x) => x.id === j.id)
  assert.equal(hiddenView.hidden, true)
  // очистка по чату
  const k1 = await runJob('chatX', {})
  const k2 = await runJob('chatY', {})
  await wait(() => byId(k1.id).status !== 'running' && byId(k2.id).status !== 'running')
  clearFinishedJobs('chatX')
  assert.ok(!listJobs().some((x) => x.id === k1.id))
  assert.ok(listJobs().some((x) => x.id === k2.id))
  assert.equal(byId(k1.id).hidden, true)
})

// ----- 3. архив исполнителей -----
function seedWorker(id, extra) {
  const dir = path.join(tmp, 'local-agent', 'workers', id)
  fs.mkdirSync(dir, { recursive: true })
  const w = { id, title: id, task: 't', connectionId: '', cwd: tmp, status: 'done', createdAt: '2026-12-10T10:00:00.000Z', updatedAt: '2026-12-10T10:00:00.000Z', parentChatId: 'chatA', summary: '', ...extra }
  fs.writeFileSync(path.join(dir, 'worker.json'), JSON.stringify(w))
  fs.writeFileSync(path.join(dir, 'history.json'), '[]')
  fs.writeFileSync(path.join(dir, 'inbox.json'), '[]')
}
const NOW = new Date(2026, 11, 15, 14, 0, 0).getTime() // 15.12 14:00 местного
const iso = (y, mo, d, h, mi = 0) => new Date(y, mo, d, h, mi, 0).toISOString()
const get = (id) => W.listWorkers().find((w) => w.id === id)

test('worker archive at local midnight (fake clock)', () => {
  seedWorker('wYesterday', { status: 'done', finishedAt: iso(2026, 11, 14, 22) })
  seedWorker('wToday', { status: 'done', finishedAt: iso(2026, 11, 15, 9) })
  seedWorker('wRunning', { status: 'running', finishedAt: null })
  seedWorker('wWaiting', { status: 'waiting', finishedAt: iso(2026, 11, 10, 9) })
  seedWorker('wStopped', { status: 'stopped', finishedAt: iso(2026, 11, 13, 9) })
  seedWorker('wFailed', { status: 'failed', finishedAt: iso(2026, 11, 13, 9) })
  W.initWorkers({})
  assert.equal(get('wYesterday').archived, false) // до проверки флаг есть, но ложный
  const done = W.archiveSweep(NOW)
  assert.deepEqual(done.sort(), ['wStopped', 'wYesterday'])
  assert.equal(get('wYesterday').archived, true)
  assert.ok(get('wYesterday').archivedAt)
  assert.equal(get('wToday').archived, false)
  assert.equal(get('wToday').archivedAt, null)
  for (const id of ['wRunning', 'wWaiting', 'wFailed']) assert.equal(get(id).archived, false)
  // «завтра»: сегодняшний уходит в архив после следующей полуночи, работающий и ждущий — нет
  W.archiveSweep(NOW + 24 * HOUR)
  assert.equal(get('wToday').archived, true)
  assert.equal(get('wRunning').archived, false)
  assert.equal(get('wWaiting').archived, false)
  assert.equal(get('wFailed').archived, false)
  // архив хранится на диске
  const saved = JSON.parse(fs.readFileSync(path.join(tmp, 'local-agent', 'workers', 'wYesterday', 'worker.json'), 'utf8'))
  assert.ok(saved.archivedAt)
})

test('restart of an archived worker clears archivedAt', () => {
  assert.equal(get('wYesterday').archived, true)
  W.resumeWorker('wYesterday')
  // статус зависит от наличия LLM-подключения: с ним 'running', без него 'failed' сразу — оба не 'done'
  assert.notEqual(get('wYesterday').status, 'done')
  assert.equal(get('wYesterday').archived, false)
  assert.equal(get('wYesterday').archivedAt, null)
  if (get('wYesterday').status !== 'failed') {
    W.stopWorker('wYesterday')
    assert.equal(get('wYesterday').status, 'stopped')
    assert.equal(get('wYesterday').archived, false) // свежая остановка — сегодня
  }
})

test('clear archives finished workers now, per chat', () => {
  seedWorker('wC1', { status: 'done', parentChatId: 'chatC', finishedAt: new Date().toISOString() })
  seedWorker('wC2', { status: 'done', parentChatId: 'chatD', finishedAt: new Date().toISOString() })
  seedWorker('wC3', { status: 'running', parentChatId: 'chatC' })
  W.initWorkers({})
  const r = W.archiveFinishedWorkers('chatC')
  assert.deepEqual(r.removed, ['wC1'])
  assert.equal(get('wC1').archived, true)
  assert.equal(get('wC2').archived, false)
  assert.equal(get('wC3').archived, false)
  assert.ok(get('wC1')) // не скрыт, остаётся в списке
})

// ----- 4. счётчики чата -----
test('chat counts: working, attention, doneToday', () => {
  const workers = [
    { id: 'a', status: 'running', parentChatId: 'c1' },
    { id: 'b', status: 'running', parentChatId: 'c1' },
    { id: 'c', status: 'waiting', parentChatId: 'c1' },
    { id: 'd', status: 'done', parentChatId: 'c1', finishedAt: iso(2026, 11, 15, 8) },
    { id: 'e', status: 'done', parentChatId: 'c1', finishedAt: iso(2026, 11, 14, 8) },
    { id: 'f', status: 'done', parentChatId: 'c1', finishedAt: iso(2026, 11, 15, 8), archivedAt: iso(2026, 11, 15, 9) },
    { id: 'g', status: 'running', parentChatId: 'c2' }
  ]
  const jobs = [
    { id: 'j1', status: 'running', chatId: 'c1', hidden: false },
    { id: 'j2', status: 'done', chatId: 'c1', hidden: false, endedAt: NOW - HOUR / 2 },
    { id: 'j3', status: 'done', chatId: 'c1', hidden: true, endedAt: NOW - HOUR / 2 },
    { id: 'j4', status: 'running', chatId: null, hidden: false }
  ]
  const attention = [{ kind: 'morning', id: 'm1', chatId: 'c1', text: 'x' }, { kind: 'ask', id: 'q', chatId: 'c2', text: 'y' }]
  const c1 = W.computeChatCounts('c1', { workers, jobs, attention, now: NOW })
  assert.deepEqual(c1, { working: 3, attention: 2, doneToday: 2 }) // 2 исполнителя + 1 задача; ждущий + «На утро»; готовый исполнитель + готовая задача
  assert.deepEqual(W.computeChatCounts('c2', { workers, jobs, attention, now: NOW }), { working: 1, attention: 1, doneToday: 0 })
  // «На утро» исполнителя без chatId попадает в attention чата через parentChatId (см. collectAttention)
  assert.equal(W.computeChatCounts('c1', { workers: [], jobs: [], attention: [{ kind: 'morning', id: 'm', chatId: 'c1' }], now: NOW }).attention, 1)
})

// ----- 5. список для колокольчика -----
test('attention-all: items of all chats and without chat', () => {
  const workers = [
    { id: 'w1', title: 'W1', status: 'waiting', parentChatId: 'c1' },
    { id: 'w2', title: 'W2', status: 'failed', parentChatId: '' },
    { id: 'w3', title: 'W3', status: 'running', parentChatId: 'c1' }
  ]
  const jobs = [
    { id: 'j1', title: 'run', status: 'running', chatId: null, hidden: false },
    { id: 'j2', title: 'bad', status: 'failed', chatId: null, hidden: false },
    { id: 'j3', title: 'done', status: 'done', chatId: null, hidden: false },
    { id: 'j4', title: 'chat job', status: 'running', chatId: 'c1', hidden: false }
  ]
  const attention = [
    { kind: 'ask', id: 'q', chatId: 'c1', text: '?' },
    { kind: 'approve', id: 'p', chatId: 'c2', text: 'run' },
    { kind: 'morning', id: 'm', chatId: null, text: 'later' }
  ]
  const r = W.buildAttentionAll({ workers, jobs, attention })
  assert.equal(r.total, r.items.length)
  assert.equal(r.total, 7)
  assert.ok(r.items.find((i) => i.kind === 'ask' && i.chatId === 'c1'))
  assert.ok(r.items.find((i) => i.kind === 'approve' && i.chatId === 'c2'))
  assert.ok(r.items.find((i) => i.kind === 'morning' && i.chatId === null))
  assert.ok(r.items.find((i) => i.kind === 'worker' && i.id === 'w1' && i.workerId === 'w1' && i.chatId === 'c1'))
  assert.ok(r.items.find((i) => i.kind === 'worker' && i.id === 'w2' && i.chatId === null))
  assert.ok(r.items.find((i) => i.kind === 'job' && i.id === 'j1' && i.chatId === null))
  assert.ok(r.items.find((i) => i.kind === 'job' && i.id === 'j2'))
  assert.ok(!r.items.find((i) => i.id === 'j3' || i.id === 'j4' || i.id === 'w3'))
})

test('worker with a pending approval is not counted twice (bell and chat counts)', () => {
  const workers = [{ id: 'w1', title: 'W1', status: 'waiting', parentChatId: 'c1' }, { id: 'w2', title: 'W2', status: 'waiting', parentChatId: 'c1' }]
  const attention = [{ kind: 'approve', id: 'p', chatId: 'c1', workerId: 'w1', text: 'run' }]
  const r = W.buildAttentionAll({ workers, jobs: [], attention })
  assert.equal(r.total, 2)
  assert.ok(r.items.find((i) => i.kind === 'approve' && i.workerId === 'w1'))
  assert.ok(!r.items.find((i) => i.kind === 'worker' && i.id === 'w1'))
  assert.ok(r.items.find((i) => i.kind === 'worker' && i.id === 'w2'))
  assert.equal(W.computeChatCounts('c1', { workers, jobs: [], attention, now: NOW }).attention, 2)
})
