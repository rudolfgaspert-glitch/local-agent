import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  freshState, applyResults, runPhaseA, parseWatch, shouldTickNow, tickCounts, tickNoteText, tickNoteContent, TICK_MARK_RE,
  noteTurnOutcome, noteSkippedB, deferGate, deferBind, deferKey, resetDeferGate, addFact, validateDutySetting, dutyCfg,
  watchDiffText, checksSignature, critRecheckMs, buildTickDetails, DUTY_SETTING_KEYS
} from '../src/duty.js'
import { sanitizeReport, buildTurnMessage } from '../src/duty-tools.js'

const T = (h, m = 0) => new Date(2026, 11, 16, h, m, 0).getTime()
const mk = (id, status, severity = 'warn') => ({ id, kind: 'port', severity, isAd: false, status, value: 'v ' + status })

test('shouldTickNow: интервал, первый тик, перевод часов назад', () => {
  assert.equal(shouldTickNow(0, T(10), 10), true)
  assert.equal(shouldTickNow(T(10), T(10, 9), 10), false)
  assert.equal(shouldTickNow(T(10), T(10, 10), 10), true)
  // часы переведены назад на час: |разность| >= интервала — тик идёт
  assert.equal(shouldTickNow(T(10), T(9), 10), true)
  assert.equal(shouldTickNow(T(10), T(9, 55), 10), false)
})

test('текст тика и метка со временем', () => {
  const counts = tickCounts([mk('a', 'ok'), mk('b', 'ok'), mk('c', 'bad'), mk('d', 'unknown'), mk('e', 'pending')])
  assert.deepEqual(counts, { ok: 2, bad: 1, unknown: 1, pending: 1 })
  assert.equal(tickNoteText(T(14, 20), counts), 'Дежурство 14:20 · 2 ok · 1 bad · 1 ?')
  const content = tickNoteContent(T(14, 20), counts)
  const m = TICK_MARK_RE.exec(content)
  assert.equal(Number(m[1]), T(14, 20))
  assert.equal(content.replace(TICK_MARK_RE, ''), 'Дежурство 14:20 · 2 ok · 1 bad · 1 ?')
})

test('crit: первый отличающийся результат даёт перепроверку, второй (partial) подтверждает', () => {
  const st = freshState()
  const cfg = { dutyConfirmTicks: 2, dutyConfirmCrit: 2, dutyCritRecheckSec: 60 }
  // стартовое состояние ok (две одинаковых подряд)
  applyResults(st, [mk('p', 'ok', 'crit'), mk('w', 'ok', 'warn')], cfg, T(10))
  applyResults(st, [mk('p', 'ok', 'crit'), mk('w', 'ok', 'warn')], cfg, T(10, 1))
  const r = applyResults(st, [mk('p', 'bad', 'crit'), mk('w', 'bad', 'warn')], cfg, T(10, 10))
  assert.deepEqual(r.recheck, ['p']) // warn ждёт следующего тика
  assert.equal(r.transitions.length, 0)
  assert.equal(critRecheckMs(cfg), 60000)
  const re = applyResults(st, [mk('p', 'bad', 'crit')], cfg, T(10, 11), { partial: true })
  assert.equal(re.transitions.length, 1)
  assert.equal(re.transitions[0].type, 'open')
  assert.equal(re.transitions[0].id, 'p')
  assert.equal(st.checks.p.state, 'bad')
  assert.equal(st.checks.w.state, 'ok') // warn ещё не подтверждён
  assert.equal(st.digest.ticks, 3) // перепроверка не считается тиком
})

test('crit: перепроверка отличается снова — перемигивание не подтверждается', () => {
  const st = freshState()
  const cfg = { dutyConfirmCrit: 2 }
  applyResults(st, [mk('p', 'ok', 'crit')], cfg, T(10))
  applyResults(st, [mk('p', 'ok', 'crit')], cfg, T(10, 1))
  applyResults(st, [mk('p', 'bad', 'crit')], cfg, T(10, 10))
  const re = applyResults(st, [mk('p', 'ok', 'crit')], cfg, T(10, 11), { partial: true })
  assert.equal(re.transitions.length, 0)
  assert.equal(st.checks.p.state, 'ok')
})

test('модель недоступна 3 тика — тревога, после восстановления — закрытие', () => {
  const st = freshState()
  assert.equal(noteTurnOutcome(st, { modelOk: false }, T(10)).length, 0)
  assert.equal(noteTurnOutcome(st, { modelOk: false }, T(10, 10)).length, 0)
  const t3 = noteTurnOutcome(st, { modelOk: false }, T(10, 20))
  assert.equal(t3.length, 1)
  assert.equal(t3[0].type, 'open')
  assert.equal(noteTurnOutcome(st, { modelOk: false }, T(10, 30)).length, 0) // повторно не открывается
  const back = noteTurnOutcome(st, { modelOk: true }, T(10, 40))
  assert.equal(back.length, 1)
  assert.equal(back[0].type, 'close')
  assert.equal(st.modelDown, 0)
  assert.equal(st.openAlerts.length, 0)
})

test('3 хода без duty_report — тревога; отчёт сбрасывает счётчик и закрывает', () => {
  const st = freshState()
  const turn = (reported) => noteTurnOutcome(st, { modelOk: true, turned: true, reported }, T(11))
  assert.equal(turn(false).length, 0)
  assert.equal(turn(false).length, 0)
  assert.equal(turn(false).length, 1)
  assert.equal(st.openAlerts.some((a) => a.id === 'sys-noreport'), true)
  const ok = turn(true)
  assert.equal(ok[0].type, 'close')
  assert.equal(st.noReport, 0)
  // два хода без отчёта, потом отчёт — тревоги нет
  turn(false); turn(false); turn(true)
  assert.equal(st.openAlerts.length, 0)
})

test('пропуск хода: приоритет после 3 подряд пропусков с изменениями', () => {
  const st = freshState()
  assert.equal(noteSkippedB(st, true), false)
  assert.equal(noteSkippedB(st, true), false)
  assert.equal(noteSkippedB(st, false), false) // нет изменений — без приоритета
  assert.equal(noteSkippedB(st, true), true)
  assert.equal(st.skippedB, 4)
  st.skipStreak = 0
  assert.equal(noteSkippedB(st, true), false)
})

test('«На утро»: повтор сливается в ×N, лимит за период, сброс при смене периода', () => {
  const st = freshState()
  const key = deferKey('ssh', { host: 'PVE1', command: 'rm -rf /' })
  assert.equal(key, 'ssh|pve1')
  assert.equal(deferGate(st, key, 2).action, 'add')
  deferBind(st, key, 'm1')
  const m = deferGate(st, key, 2)
  assert.deepEqual([m.action, m.count, m.itemId], ['merge', 2, 'm1'])
  assert.equal(deferGate(st, 'ping|x', 2).action, 'add')
  assert.equal(deferGate(st, 'ping|y', 2).action, 'limit') // лимит 2 пункта за период
  assert.equal(deferGate(st, key, 2).action, 'merge') // слияние лимит не расходует
  assert.equal(deferKey('http_check', { url: 'https://Host.lan:8080/x' }), 'http_check|host.lan')
  resetDeferGate(st)
  assert.equal(deferGate(st, 'ping|y', 2).action, 'add')
})

test('факты: <=10 за период, <=300 символов, секреты маскируются, дубль не считается', () => {
  const st = freshState()
  const long = 'x'.repeat(500)
  const r = addFact(st, long, ['a', 'b'], T(12))
  assert.equal(r.ok, true)
  assert.equal(r.fact.text.length, 300)
  assert.equal(r.file, 'Дежурство-2026-12-16.md')
  assert.match(r.content, /^# Дежурство 2026-12-16/)
  assert.equal(addFact(st, long, [], T(12)).duplicate, true)
  assert.equal(addFact(st, '', [], T(12)).error, 'text is empty')
  for (let i = 0; i < 9; i++) assert.equal(addFact(st, 'факт ' + i, [], T(12)).ok, true)
  assert.match(addFact(st, 'лишний', [], T(12)).error, /limit/)
  assert.equal(st.digest.facts.length, 10)
  assert.equal(st.factsPeriod.n, 10)
})

test('настройки дежурства: границы и значения', () => {
  assert.deepEqual(validateDutySetting('dutyCritRecheckSec', 60), { value: 60 })
  assert.ok(validateDutySetting('dutyCritRecheckSec', 5).error)
  assert.ok(validateDutySetting('dutyCritRecheckSec', 601).error)
  assert.deepEqual(validateDutySetting('dutyQuietTurnMin', 2), { value: 2 })
  assert.ok(validateDutySetting('dutyQuietTurnMin', 1).error)
  assert.ok(validateDutySetting('dutyAlertTurnMin', 121).error)
  assert.ok(validateDutySetting('dutyIntervalMin', 1).error)
  assert.ok(validateDutySetting('dutyIntervalMin', 'abc').error)
  assert.ok(validateDutySetting('dutyPeriodDays', 3).error)
  assert.deepEqual(validateDutySetting('dutyPeriodDays', 5), { value: 5 })
  assert.deepEqual(validateDutySetting('dutyNtfyTopic', ''), { value: '' })
  assert.ok(validateDutySetting('dutyNtfyTopic', 'a/b').error)
  assert.deepEqual(validateDutySetting('dutyNtfyUrl', 'https://ntfy.sh/'), { value: 'https://ntfy.sh' })
  assert.ok(validateDutySetting('dutyNtfyUrl', 'ftp://x').error)
  assert.deepEqual(validateDutySetting('dutyNightHours', ''), { value: '' })
  assert.ok(validateDutySetting('dutyNightHours', '23-07').error)
  assert.ok(validateDutySetting('dutyDigestTime', '25:00').error)
  assert.deepEqual(validateDutySetting('dutyNotify', { phone: false, ntfy: true }), { value: { phone: false, ntfy: true } })
  for (const k of ['dutyCritRecheckSec', 'dutyQuietTurnMin', 'dutyAlertTurnMin']) assert.ok(DUTY_SETTING_KEYS.includes(k), k)
  assert.equal(dutyCfg({}).dutyQuietTurnMin, 10)
  assert.equal(dutyCfg({ dutyIntervalMin: 5 }).dutyIntervalMin, 5)
})

test('WATCH.md: сводка изменений замеров', () => {
  const a = parseWatch('```checks\nid | вид | цель | норма | важность\na | ping | 1.1.1.1 | потери 0 | crit\nb | port | h:80 | открыт | warn\n```')
  const b = parseWatch('```checks\nid | вид | цель | норма | важность\na | ping | 1.1.1.1 | потери 0 | crit\nc | port | h:81 | открыт | warn\nd | port | h:82 | открыт | warn\n```')
  assert.equal(watchDiffText(checksSignature(a.checks), checksSignature(a.checks)), '')
  assert.equal(watchDiffText(checksSignature(a.checks), checksSignature(b.checks)), 'WATCH.md изменён: +2 замера, −1')
})

test('фаза А читает реальные формы результатов ping/check_port/http_check/ssh/remote_ps и не отслеживает процесс для сетевых замеров', async () => {
  const w = parseWatch([
    '```checks', 'id | вид | цель | норма | важность',
    'pg | ping | 10.0.0.1 | потери 0, ≤50 мс | crit',
    'pt | port | 10.0.0.1:53 | открыт | crit',
    'hp | http | http://10.0.0.2:8080 | 200, ≤3000 мс | warn',
    'sh | ssh | pve :: zpool status -x | содержит "healthy" | crit',
    'ps | ps | dc1 :: Get-Service | код выхода 0 | warn', '```'
  ].join('\n'))
  assert.equal(w.errors.length, 0)
  const seen = {}
  const exec = async (name, args, o) => {
    seen[name] = o
    if (name === 'ping') return { host: '10.0.0.1', reachable: true, sent: 4, received: 4, lossPercent: 0, avgMs: 12, raw: '' }
    if (name === 'check_port') return { host: '10.0.0.1', port: 53, open: true, ms: 3 }
    if (name === 'http_check') return { status: 200, ms: 40, bytes: 12 }
    if (name === 'ssh') return { host: '1.2.3.4', stdout: 'all pools are healthy\n', stderr: '', status: 0 }
    return { remote: 'x', stdout: 'Running', stderr: '', status: 0 }
  }
  const res = await runPhaseA(w.checks, { exec, isAllowedCmd: () => true, cwd: 'C:\\duty' })
  assert.deepEqual(res.map((r) => r.status), ['ok', 'ok', 'ok', 'ok', 'ok'])
  assert.equal(seen.ping.track, false)
  assert.equal(seen.check_port.track, false)
  assert.equal(seen.http_check.track, false)
  assert.equal(seen.ssh.track, true)
  assert.equal(seen.remote_ps.track, true)
  assert.equal(seen.ping.cwd, 'C:\\duty')
  // реальные ошибки инструментов -> unknown / bad
  const bad = async (name) => (name === 'ping' ? { lossPercent: 100, avgMs: null } : name === 'check_port' ? { open: false, ms: 5, error: 'ECONNREFUSED' } : name === 'http_check' ? { error: 'timeout', ms: 10000 } : { error: 'хост не в списке' })
  const res2 = await runPhaseA(w.checks, { exec: bad, isAllowedCmd: () => true })
  assert.deepEqual(res2.map((r) => r.status), ['bad', 'bad', 'bad', 'unknown', 'unknown'])
})

test('duty_report: чужие id отбрасываются; текст ограничен', () => {
  const r = sanitizeReport({ observations: [{ id: 'obs-1', status: 'ok', text: 'норма', evidence: 'cmd' }, { id: 'obs-9', status: 'bad', text: 'чужой' }, { id: 'obs-2', status: 'weird', text: 'x' }], summary: 'z'.repeat(5000) }, ['obs-1', 'obs-2'])
  assert.deepEqual(r.observations.map((o) => o.id), ['obs-1'])
  assert.equal(r.dropped, 2)
  assert.equal(r.summary.length, 1500)
})

test('сообщение хода: изменения фазы А идут первыми, id наблюдений перечислены', () => {
  const results = [mk('a', 'ok'), mk('b', 'bad')]
  const msg = buildTurnMessage({ summary: 'была сводка', results, changes: [{ id: 'b' }], obs: [{ id: 'obs-1', text: 'журналы' }], now: T(10) })
  assert.ok(msg.indexOf('* b [bad]') < msg.indexOf('  a [ok]'))
  assert.match(msg, /obs-1: журналы/)
  const d = buildTickDetails({ ts: T(10), results, transitions: [{ type: 'open', id: 'b', state: 'bad', severity: 'warn', text: 't' }], turn: null })
  assert.equal(d.counts.bad, 1)
  assert.equal(d.phaseA.length, 2)
  assert.equal(d.changes[0].id, 'b')
})

test('parsePing: unreachable replies from local host count as lost', async () => {
  const { parsePing } = await import('../src/tools.js')
  const txt = ['Pinging 10.9.9.9 with 32 bytes of data:', 'Reply from 192.168.1.2: Destination host unreachable.', 'Reply from 192.168.1.2: Destination host unreachable.',
    'Reply from 192.168.1.2: Destination host unreachable.', 'Reply from 192.168.1.2: Destination host unreachable.', '',
    'Ping statistics for 10.9.9.9:', '    Packets: Sent = 4, Received = 4, Lost = 0 (0% loss),'].join('\r\n')
  const p = parsePing(txt)
  assert.equal(p.lossPercent, 100)
  assert.equal(p.received, 0)
  assert.equal(p.hasReply, false)
})
