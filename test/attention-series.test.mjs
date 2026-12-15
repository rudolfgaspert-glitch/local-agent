import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'la-series-'))
process.env.LOCALAPPDATA = tmp
const W = await import('../src/workers.js')
const { shouldStartReview, newSeries, addProposal, resolveMorning, listMorning, initWorkers, applyRoundResult, buildReviewPrompt, REVIEW_MARK } = W

const proj = path.join(tmp, 'proj')
fs.mkdirSync(proj, { recursive: true })
const ENV = { userProfile: 'C:\\Users\\nobody', execPath: 'C:\\app\\la.exe', srcRoot: '' }
const base = (over = {}) => ({
  series: newSeries('c1', proj), turnKind: 'owner', level: 'continuous', conn: { local: true }, chatOrigin: '', cwd: proj, env: ENV,
  failed: false, aborted: false, runningWorkers: 0, pendingReports: 0, pendingApprovals: 0, pendingAnswers: 0, phoneQueue: 0,
  budgetMin: 120, maxRounds: 20, now: Date.now(), ...over
})

test('shouldStartReview: happy path and every blocker', () => {
  assert.equal(REVIEW_MARK, '[review] ')
  assert.equal(shouldStartReview(base()), true)
  assert.equal(shouldStartReview(base({ level: 'normal' })), false)
  assert.equal(shouldStartReview(base({ conn: { local: false } })), false)
  assert.equal(shouldStartReview(base({ conn: undefined })), false)
  assert.equal(shouldStartReview(base({ chatOrigin: 'phone' })), false)
  // папка чата проверку не блокирует (даже корень диска и домашняя папка)
  assert.equal(shouldStartReview(base({ cwd: 'C:\\' })), true)
  assert.equal(shouldStartReview(base({ cwd: ENV.userProfile })), true)
  assert.equal(shouldStartReview(base({ failed: true })), false)
  assert.equal(shouldStartReview(base({ aborted: true })), false)
  assert.equal(shouldStartReview(base({ runningWorkers: 1 })), false)
  assert.equal(shouldStartReview(base({ pendingReports: 1 })), false)
  assert.equal(shouldStartReview(base({ pendingApprovals: 1 })), false)
  assert.equal(shouldStartReview(base({ pendingAnswers: 1 })), false)
  assert.equal(shouldStartReview(base({ phoneQueue: 2 })), false)
  assert.equal(shouldStartReview(base({ turnKind: 'phone' })), false)
  // ход REPORT_MARK без начатой владельцем серии серию не начинает
  assert.equal(shouldStartReview(base({ turnKind: 'report', series: null })), false)
  assert.equal(shouldStartReview(base({ turnKind: 'report' })), true) // серия уже начата ходом владельца
})

test('shouldStartReview: heightened = one round', () => {
  const s = newSeries('c1', proj)
  assert.equal(shouldStartReview(base({ level: 'heightened', series: s })), true)
  s.rounds = 1
  assert.equal(shouldStartReview(base({ level: 'heightened', series: s, turnKind: 'review' })), false)
})

test('shouldStartReview: continuous limits', () => {
  const s = newSeries('c1', proj)
  s.rounds = 3; s.idleRounds = 1
  assert.equal(shouldStartReview(base({ series: s, turnKind: 'review' })), true)
  s.idleRounds = 2
  assert.equal(shouldStartReview(base({ series: s, turnKind: 'review' })), false)
  s.idleRounds = 0
  assert.equal(shouldStartReview(base({ series: s, now: s.startedAt + 120 * 60000 })), false)
  assert.equal(shouldStartReview(base({ series: s, now: s.startedAt + 119 * 60000 })), true)
  assert.equal(shouldStartReview(base({ series: s, maxRounds: 3 })), false)
  s.errorStreak = 2
  assert.equal(shouldStartReview(base({ series: s })), false)
})

test('applyRoundResult: empty round without report counts as idle', () => {
  const s = newSeries('c1', proj)
  applyRoundResult(s, { report: null })
  assert.equal(s.idleRounds, 1)
  applyRoundResult(s, { report: { new_findings: 0, fixed: 1, proposed: 0, fixedList: ['typo'] } })
  assert.equal(s.idleRounds, 0)
  assert.equal(s.fixed, 1)
  applyRoundResult(s, { report: { new_findings: 0, fixed: 0, proposed: 0 }, failed: true })
  applyRoundResult(s, { report: null, failed: true })
  assert.equal(s.errorStreak, 2)
  assert.equal(s.idleRounds, 2)
})

test('buildReviewPrompt: topic rotation and lists', () => {
  const s = newSeries('c1', proj)
  s.fixedList = ['fixed typo']
  const p1 = buildReviewPrompt({ round: 1, continuous: true, series: s, rejected: ['nope'], proposedTitles: ['prop A'] })
  const p2 = buildReviewPrompt({ round: 2, continuous: true, series: s })
  assert.match(p1, /fixed typo/); assert.match(p1, /nope/); assert.match(p1, /prop A/)
  assert.match(p1, /review_report/); assert.match(p1, /30/)
  assert.notEqual(p1.split('\n')[1], p2.split('\n')[1])
})

test('review_propose: repeat title and rejected title are not added', () => {
  const a = addProposal({ chatId: 'c1', title: 'Rename  Config.', details: 'd', evidence: 'src/a.js:1' }, [])
  assert.equal(a.added, true)
  assert.equal(a.item.kind, 'proposal')
  const b = addProposal({ chatId: 'c1', title: 'rename config', details: 'd', evidence: 'e' }, [])
  assert.equal(b.added, false); assert.equal(b.reason, 'duplicate')
  const c = addProposal({ chatId: 'c1', title: 'Old idea', details: '', evidence: '' }, ['old idea'])
  assert.equal(c.added, false); assert.equal(c.reason, 'rejected')
  // другой чат — отдельный список
  assert.equal(addProposal({ chatId: 'c2', title: 'Rename config', details: '', evidence: '' }, []).added, true)
  assert.equal(listMorning().filter((m) => m.chatId === 'c1').length, 1)
})

test('resolveMorning: deferred item with chatId is executed, not dropped', async () => {
  const notes = []; const rejected = []
  initWorkers({ chatNote: (id, text) => notes.push([id, text]), chatReject: (id, title) => rejected.push([id, title]) })
  fs.writeFileSync(path.join(proj, 'marker.txt'), 'x')
  const item = W.addDeferred({ chatId: 'c9', cwd: proj, tool: 'list_dir', args: { path: '.' } }).item
  const r = await resolveMorning(item.id, true)
  assert.equal(r.ok, true); assert.equal(r.chatId, 'c9')
  assert.equal(notes.length, 1)
  assert.match(notes[0][1], /list_dir/)
  assert.match(notes[0][1], /marker\.txt/)
  assert.equal(listMorning().some((m) => m.id === item.id), false)
  // отклонение: без выполнения и без записи в чат
  const it2 = W.addDeferred({ chatId: 'c9', cwd: proj, tool: 'list_dir', args: { path: '.' } }).item
  const r2 = await resolveMorning(it2.id, false)
  assert.equal(r2.ok, true); assert.equal(notes.length, 1)
  // предложение: принять -> текст для поля ввода; отклонить -> заголовок в reviewRejected
  const p = addProposal({ chatId: 'c9', title: 'Add tests', details: 'for foo', evidence: 'x' }, []).item
  const r3 = await resolveMorning(p.id, true)
  assert.equal(r3.prefill, 'Сделай: Add tests\nfor foo')
  const p2 = addProposal({ chatId: 'c9', title: 'Drop X', details: '', evidence: '' }, []).item
  await resolveMorning(p2.id, false)
  assert.deepEqual(rejected, [['c9', 'Drop X']])
})

test('failed review round does not block by itself; errorStreak stops', () => {
  const s = newSeries('c1', proj)
  s.rounds = 1; s.errorStreak = 1
  assert.equal(shouldStartReview(base({ series: s, turnKind: 'review', failed: true })), true)
  s.errorStreak = 2
  assert.equal(shouldStartReview(base({ series: s, turnKind: 'review', failed: true })), false)
  assert.equal(shouldStartReview(base({ turnKind: 'owner', failed: true })), false)
})

test('round prompt demands one command per call', () => {
  assert.match(buildReviewPrompt({ round: 1, continuous: true, series: newSeries('c1', proj) }), /One command per run_command call/)
})

test('policy: review/phone search_files injection -> ask; node --test target limited', async () => {
  const { decide, isReviewCommand } = await import('../src/policy.js')
  const { psQuote } = await import('../src/tools.js')
  for (const mode of ['review', 'phone']) {
    assert.equal(decide('search_files', { pattern: 'x; Start-Process calc #', path: '.' }, 'full', proj, [], mode), 'ask')
    assert.equal(decide('search_files', { pattern: 'x', path: '. | calc' }, 'full', proj, [], mode), 'ask')
    assert.equal(decide('search_files', { pattern: 'TODO', path: 'src' }, 'full', proj, [], mode), 'allow')
  }
  assert.equal(psQuote("a'b; calc"), "'a''b; calc'")
  assert.equal(isReviewCommand('node --test src/gui.js', proj), false)
  assert.equal(isReviewCommand('node --test package.json', proj), false)
  assert.equal(isReviewCommand('node --test test', proj), true)
  assert.equal(isReviewCommand('node --test test/a.test.mjs', proj), true)
  assert.equal(isReviewCommand('node --test', proj), true)
  assert.equal(isReviewCommand('node --check src/gui.js', proj), true)
  const { reviewEditAllowed } = await import('../src/policy.js')
  fs.writeFileSync(path.join(proj, 'test-run.js'), 'x')
  fs.writeFileSync(path.join(proj, 'a_test.js'), 'x')
  assert.equal(reviewEditAllowed('test-run.js', proj, 'a', 'b').ok, false)
  assert.equal(reviewEditAllowed('a_test.js', proj, 'a', 'b').ok, false)
})

test('review edits: home as cwd is fine, sensitive places are refused', async () => {
  const { reviewEditAllowed, decide } = await import('../src/policy.js')
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'la-home-'))
  for (const d of ['.ssh', '.git', 'proj', '.config/x']) fs.mkdirSync(path.join(home, d), { recursive: true })
  for (const f of ['.ssh/config', 'proj/a.js', 'proj/id_rsa', 'proj/x.pem', 'proj/known_hosts', 'proj/.env.local', '.config/x/y.js']) fs.writeFileSync(path.join(home, f), 'a')
  assert.equal(shouldStartReview(base({ cwd: home })), true)
  assert.equal(reviewEditAllowed('.ssh/config', home, 'a', 'b').ok, false)
  assert.equal(reviewEditAllowed('.config/x/y.js', home, 'a', 'b').ok, false)
  assert.equal(reviewEditAllowed('proj/a.js', home, 'a', 'b').ok, true)
  for (const f of ['proj/id_rsa', 'proj/x.pem', 'proj/known_hosts', 'proj/.env.local']) assert.equal(reviewEditAllowed(f, home, 'a', 'b').ok, false, f)
  assert.equal(decide('edit_file', { path: '.ssh/config', old_text: 'a', new_text: 'b' }, 'full', home, [], 'review'), 'ask')
  assert.equal(decide('edit_file', { path: 'proj/a.js', old_text: 'a', new_text: 'b' }, 'full', home, [], 'review'), 'allow')
  const ad = process.env.LOCALAPPDATA
  fs.writeFileSync(path.join(ad, 'z.js'), 'a')
  assert.equal(reviewEditAllowed('z.js', ad, 'a', 'b').ok, false)
})

test('cleanup', () => { fs.rmSync(tmp, { recursive: true, force: true }) })
