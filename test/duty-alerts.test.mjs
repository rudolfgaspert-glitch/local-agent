import { test } from 'node:test'
import assert from 'node:assert/strict'
import { freshState, applyResults, buildAlertMessage, planNotifications, buildDigest, shouldDigest, markDigest, isNight } from '../src/duty.js'
import { sendNtfy, sendNtfyWithRetry } from '../src/ntfy.js'

const mk = (id, status, severity = 'warn', isAd = false) => ({ id, kind: 'port', severity, isAd, status, value: 'значение ' + status })
const T = (h, m = 0) => new Date(2026, 11, 16, h, m, 0).getTime()

// два одинаковых результата подряд (подтверждение)
function confirm(st, results, now, cfg = { dutyConfirmCrit: 1 }) {
  const a = applyResults(st, results, cfg, now)
  const b = applyResults(st, results, cfg, now + 1)
  return { ...b, transitions: [...a.transitions, ...b.transitions] }
}

test('таблица переходов: bad -> unknown молча, тревога остаётся; unknown -> ok закрывает', () => {
  const st = freshState()
  confirm(st, [mk('h', 'ok')], T(12))
  let r = confirm(st, [mk('h', 'bad')], T(12, 10))
  assert.equal(r.transitions[0].type, 'open')
  r = confirm(st, [mk('h', 'unknown')], T(12, 20))
  assert.equal(r.transitions.length, 0)
  assert.equal(st.openAlerts.length, 1)
  r = confirm(st, [mk('h', 'ok')], T(12, 30))
  assert.equal(r.transitions[0].type, 'close')
})

test('ok -> unknown: жёлтая; unknown -> bad заменяет на красную', () => {
  const st = freshState()
  confirm(st, [mk('h', 'ok')], T(12))
  let r = confirm(st, [mk('h', 'unknown')], T(12, 10))
  assert.equal(r.transitions[0].state, 'unknown')
  r = confirm(st, [mk('h', 'bad')], T(12, 20))
  assert.equal(r.transitions[0].type, 'escalate')
  assert.equal(st.openAlerts.length, 1)
  assert.equal(st.openAlerts[0].state, 'bad')
})

test('при запуске уже плохо: одно сообщение; ok молча; pending без тревог', () => {
  const st = freshState()
  const res = [mk('a', 'bad'), mk('b', 'unknown'), mk('c', 'ok'), mk('d', 'pending')]
  const r = confirm(st, res, T(12), {})
  assert.equal(r.transitions.length, 2)
  assert.ok(r.transitions.every((t) => t.type === 'initial'))
  const msg = buildAlertMessage(r.transitions)
  assert.match(msg.title, /при запуске/)
  assert.equal(st.openAlerts.length, 2)
  // повтора после перезапуска нет: состояние из state.json
  const st2 = JSON.parse(JSON.stringify(st))
  const r2 = confirm(st2, res, T(12, 10), {})
  assert.equal(r2.transitions.length, 0)
})

test('удалённый замер закрывает тревогу', () => {
  const st = freshState()
  confirm(st, [mk('a', 'ok'), mk('b', 'ok')], T(12))
  confirm(st, [mk('a', 'bad'), mk('b', 'ok')], T(12, 10))
  const r = applyResults(st, [mk('b', 'ok')], {}, T(12, 20))
  assert.equal(r.transitions[0].type, 'removed')
  assert.equal(st.openAlerts.length, 0)
  assert.equal(st.checks.a, undefined)
})

test('AD: в сообщении только id и состояние', () => {
  const t = { type: 'open', id: 'ad-repl', kind: 'check', severity: 'crit', state: 'bad', isAd: true, text: 'user.name fails 5' }
  const m = buildAlertMessage([t], { adSafe: true })
  assert.ok(!m.body.includes('fails') && !m.title.includes('fails'))
  assert.match(m.body, /ad-repl: плохо/)
  const m2 = buildAlertMessage([{ ...t, isAd: false }])
  assert.ok(m2.body.includes('fails'))
  assert.equal(m.priority, 5)
  assert.equal(buildAlertMessage([{ ...t, severity: 'warn' }]).priority, 3)
  assert.equal(buildAlertMessage([]), null)
})

test('все смены одного тика — одно сообщение', () => {
  const st = freshState()
  confirm(st, [mk('a', 'ok'), mk('b', 'ok')], T(12))
  const r = confirm(st, [mk('a', 'bad'), mk('b', 'bad')], T(12, 10))
  const p = planNotifications(st, r.transitions, {}, T(12, 10))
  assert.equal(p.send.length, 1)
  assert.equal(p.send[0].body.split('\n').length, 2)
})

test('ограничитель: сверх лимита одна строка, молчание, потом сводка подавленного', () => {
  const st = freshState()
  const cfg = { dutyMaxAlertsPerHour: 2, dutyNightHours: '' }
  const t = (id) => ({ type: 'open', id, kind: 'check', severity: 'warn', state: 'bad', isAd: false, text: '' })
  const base = T(10)
  assert.equal(planNotifications(st, [t('a')], cfg, base).send.length, 1)
  assert.equal(planNotifications(st, [t('b')], cfg, base + 1000).send.length, 1)
  const p3 = planNotifications(st, [t('c')], cfg, base + 2000)
  assert.equal(p3.send.length, 1)
  assert.equal(p3.send[0].kind, 'limit')
  const p4 = planNotifications(st, [t('d')], cfg, base + 3000)
  assert.equal(p4.send.length, 0)
  const p5 = planNotifications(st, [], cfg, base + 61 * 60000)
  assert.equal(p5.send.length, 1)
  assert.equal(p5.send[0].kind, 'summary')
  assert.match(p5.send[0].body, /c:/)
  assert.match(p5.send[0].body, /d:/)
})

test('напоминания: через 1 ч и 4 ч, не больше двух', () => {
  const st = freshState()
  const cfg = { dutyNightHours: '' }
  const r = confirm(st, [mk('a', 'bad')], T(8), {})
  planNotifications(st, r.transitions, cfg, T(8))
  const open = st.openAlerts[0].since
  assert.equal(planNotifications(st, [], cfg, open + 30 * 60000).send.length, 0)
  assert.equal(planNotifications(st, [], cfg, open + 61 * 60000).send.length, 1)
  assert.equal(planNotifications(st, [], cfg, open + 2 * 3600000).send.length, 0)
  assert.equal(planNotifications(st, [], cfg, open + 4.1 * 3600000).send.length, 1)
  assert.equal(planNotifications(st, [], cfg, open + 9 * 3600000).send.length, 0)
})

test('ночь: crit сразу, warn и напоминания в 07:00 одним сообщением', () => {
  assert.equal(isNight('23:00-07:00', T(23, 30)), true)
  assert.equal(isNight('23:00-07:00', T(3)), true)
  assert.equal(isNight('23:00-07:00', T(7)), false)
  assert.equal(isNight('', T(3)), false)
  const st = freshState()
  const cfg = { dutyNightHours: '23:00-07:00', dutyConfirmCrit: 1 }
  confirm(st, [mk('w', 'ok', 'warn'), mk('c', 'ok', 'crit')], T(22, 50), cfg)
  const r = confirm(st, [mk('w', 'bad', 'warn'), mk('c', 'bad', 'crit')], T(2), cfg)
  const night = planNotifications(st, r.transitions, cfg, T(2))
  assert.equal(night.send.length, 1)
  assert.match(night.send[0].body, /c:/)
  assert.ok(!night.send[0].body.includes('w:'))
  assert.equal(planNotifications(st, [], cfg, T(5)).send.length, 0)
  const morning = planNotifications(st, [], cfg, T(7, 1))
  assert.ok(morning.send.length >= 1)
  const all = morning.send.map((m) => m.body).join('\n')
  assert.match(all, /w:/)
  assert.equal(planNotifications(st, [], cfg, T(7, 20)).send.length, 0)
})

test('сводка: собирается программой, раз в день', () => {
  const st = freshState()
  confirm(st, [mk('a', 'ok'), mk('ad-x', 'ok', 'crit', true)], T(12))
  const r = confirm(st, [mk('a', 'bad'), mk('ad-x', 'ok', 'crit', true)], T(12, 10))
  assert.equal(r.transitions.length, 1)
  const text = buildDigest(st, T(12, 20))
  assert.match(text, /Тиков: 4/)
  assert.match(text, /a:/)
  assert.match(text, /Открыты сейчас: a/)
  const cfg = { dutyDigestTime: '09:00' }
  assert.equal(shouldDigest(st, cfg, T(8, 59)), false)
  assert.equal(shouldDigest(st, cfg, T(9, 1)), true)
  markDigest(st, T(9, 1))
  assert.equal(shouldDigest(st, cfg, T(10)), false)
  assert.equal(shouldDigest(st, cfg, new Date(2026, 11, 17, 9, 5).getTime()), true)
})

test('ntfy: url, заголовки, пустая тема = skipped, токен', async () => {
  const calls = []
  const f = async (url, init) => { calls.push({ url, init }); return { ok: true, status: 200 } }
  const r = await sendNtfy({ url: 'http://n.local/', topic: 'my topic', token: 'tk', title: 'Дежурство', body: 'тело', priority: 5, tags: ['a', 'b'] }, f)
  assert.equal(r.ok, true)
  assert.equal(calls[0].url, 'http://n.local/my%20topic')
  assert.equal(calls[0].init.method, 'POST')
  assert.equal(calls[0].init.headers.Priority, '5')
  assert.equal(calls[0].init.headers.Tags, 'a,b')
  assert.equal(calls[0].init.headers.Authorization, 'Bearer tk')
  assert.match(calls[0].init.headers.Title, /^=\?UTF-8\?B\?/)
  assert.deepEqual(await sendNtfy({ url: 'http://n', topic: '  ' }, f), { skipped: true, reason: 'topic' })
  assert.equal(calls.length, 1)
})

test('ntfy: повторы через 1 и 5 минут, потом onGiveUp', async () => {
  let n = 0
  const f = async () => { n++; throw new Error('down') }
  const timers = []
  const setTimer = (fn, ms) => { timers.push({ fn, ms }); return { unref() {} } }
  let gaveUp = null
  const first = await sendNtfyWithRetry({ url: 'http://n', topic: 't' }, { fetchImpl: f, setTimer, onGiveUp: (r) => { gaveUp = r } })
  assert.equal(first.ok, false)
  assert.deepEqual(timers.map((t) => t.ms), [60000])
  await timers[0].fn()
  assert.deepEqual(timers.map((t) => t.ms), [60000, 300000])
  await timers[1].fn()
  assert.equal(n, 3)
  assert.ok(gaveUp && gaveUp.ok === false)
})
