import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseWatch, evalNorm, runPhaseA, approvedHash, applyResults, applyObservations, loadState, saveState, freshState, appendPeriodLog } from '../src/duty.js'

const SAMPLE = [
  '# Дежурство',
  'Интервал: 10 мин',
  '## Замеры',
  '```checks',
  'id          | вид   | цель                                   | норма                       | важность',
  'pve1      | ping  | 192.168.1.200                        | потери 0, ≤50 мс            | crit',
  'dns         | port  | 192.168.1.5:53                       | открыт                      | crit',
  'pmon        | http  | https://192.168.1.41:8090            | 200, ≤3000 мс               | warn',
  'pve1-zfs  | ssh   | pve1 :: zpool status -x              | содержит "all pools are healthy" | crit',
  'dc1-repl    | ps    | dc1 :: repadmin /replsummary           | не содержит "fails"         | crit',
  'print1      | port  | 192.168.1.50:9100                    | открыт                      | warn',
  'print-queue | ps    | printsrv :: Get-PrintJob -PrinterName P1 | число строк ≤ 20          | warn',
  'кривая строка без колонок',
  '```',
  '## Что смотреть глазами',
  '- Журналы Proxmox Monitor',
  '## AD',
  '- События 4740'
].join('\n')

test('parseWatch: 7 замеров, кривая строка в errors, остальные работают', () => {
  const w = parseWatch(SAMPLE)
  assert.equal(w.checks.length, 7)
  assert.equal(w.errors.length, 1)
  assert.equal(w.errors[0].line, 13)
  assert.equal(w.intervalMin, 10)
  assert.equal(w.isTemplate, false)
  assert.equal(w.checks[3].host, 'pve1')
  assert.equal(w.checks[3].command, 'zpool status -x')
  assert.equal(w.checks[1].port, 53)
  assert.equal(w.checks.find((c) => c.id === 'dc1-repl').isAd, true)
  assert.equal(w.obs.length, 2)
  assert.equal(w.obs[0].id, 'obs-1')
  assert.equal(w.obs[1].isAd, true)
})

test('parseWatch: шаблон не запускает дежурство', () => {
  assert.equal(parseWatch('<!-- шаблон -->\n# x').isTemplate, true)
  const w = parseWatch('```checks\na | ping | 1.1.1.1 | потери 0 | боевая\n```')
  assert.equal(w.checks.length, 0)
  assert.equal(w.errors.length, 1)
})

const ck = (line) => parseWatch('```checks\n' + line + '\n```').checks[0]

test('evalNorm: потери и мс', () => {
  const c = ck('p | ping | 1.1.1.1 | потери 0, ≤50 мс | crit')
  assert.equal(evalNorm(c, { loss: 0, ms: 10 }), 'ok')
  assert.equal(evalNorm(c, { loss: 25, ms: 10 }), 'bad')
  assert.equal(evalNorm(c, { loss: 0, ms: 80 }), 'bad')
  assert.equal(evalNorm(c, { timedOut: true }), 'unknown')
})

test('evalNorm: содержит / не содержит / строки / выход', () => {
  const s = ck('s | ssh | h :: zpool status -x | содержит "all pools are healthy" | crit')
  assert.equal(evalNorm(s, { exitCode: 0, text: 'all pools are healthy\n' }), 'ok')
  assert.equal(evalNorm(s, { exitCode: 0, text: 'pool degraded' }), 'bad')
  assert.equal(evalNorm(s, { error: 'ssh: no route' }), 'unknown')
  assert.equal(evalNorm(s, { exitCode: 255, text: '' }), 'unknown')
  const n = ck('n | ps | h :: repadmin /replsummary | не содержит "fails" | crit')
  assert.equal(evalNorm(n, { exitCode: 0, text: 'ok all' }), 'ok')
  assert.equal(evalNorm(n, { exitCode: 0, text: '2 fails' }), 'bad')
  const l = ck('l | ps | h :: Get-PrintJob | число строк ≤ 2 | warn')
  assert.equal(evalNorm(l, { exitCode: 0, text: 'a\nb\n' }), 'ok')
  assert.equal(evalNorm(l, { exitCode: 0, text: 'a\nb\nc' }), 'bad')
  const e = ck('e | ssh | h :: uptime | код выхода 0 | warn')
  assert.equal(evalNorm(e, { exitCode: 0, text: '' }), 'ok')
  assert.equal(evalNorm(e, { exitCode: 3, text: '' }), 'bad')
  const o = ck('o | port | h:22 | открыт | warn')
  assert.equal(evalNorm(o, { open: true }), 'ok')
  assert.equal(evalNorm(o, { open: false, error: 'timeout' }), 'bad')
})

test('runPhaseA: pending не выполняется, после утверждения выполняется, смена команды снова pending', async () => {
  const c = ck('z | ssh | h1 :: zpool status -x | содержит "healthy" | crit')
  const calls = []
  const exec = async (name, args, o) => { calls.push({ name, args, o }); return { stdout: 'all healthy', status: 0 } }
  let r = await runPhaseA([c], { exec, isApproved: () => false, isAllowedCmd: () => false })
  assert.equal(r[0].status, 'pending')
  assert.equal(calls.length, 0)
  const approved = new Set([approvedHash('ssh', 'h1', 'zpool status -x')])
  r = await runPhaseA([c], { exec, isApproved: (h) => approved.has(h), isAllowedCmd: () => false })
  assert.equal(r[0].status, 'ok')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].o.track, true)
  const other = { ...c, host: 'h2' }
  r = await runPhaseA([other], { exec, isApproved: (h) => approved.has(h), isAllowedCmd: () => false })
  assert.equal(r[0].status, 'pending')
  const changed = { ...c, command: 'zpool status -x ' }
  r = await runPhaseA([changed], { exec, isApproved: (h) => approved.has(h), isAllowedCmd: () => false })
  assert.equal(r[0].status, 'pending')
  assert.notEqual(approvedHash('ssh', 'h1', 'a'), approvedHash('ps', 'h1', 'a'))
})

test('runPhaseA: ping/port без track, максимум 4 параллельно, тайм-аут = unknown', async () => {
  const checks = parseWatch(
    '```checks\n' + Array.from({ length: 8 }, (_, i) => `p${i} | ping | 10.0.0.${i} | потери 0 | warn`).join('\n') + '\nq | port | 10.0.0.9:80 | открыт | warn\n```'
  ).checks
  let cur = 0
  let max = 0
  let trackSeen = null
  const exec = async (name, args, o) => {
    if (name === 'check_port') trackSeen = o.track
    cur++; max = Math.max(max, cur)
    await new Promise((r) => setTimeout(r, 20))
    cur--
    return name === 'ping' ? { lossPercent: 0, avgMs: 1 } : { open: true, ms: 1 }
  }
  const r = await runPhaseA(checks, { exec })
  assert.equal(r.length, 9)
  assert.ok(max <= 4)
  assert.equal(trackSeen, false)
  assert.ok(r.every((x) => x.status === 'ok'))
  const slow = await runPhaseA([checks[0]], { exec: () => new Promise(() => {}), perCheckMs: 30 })
  assert.equal(slow[0].status, 'unknown')
})

const mkRes = (id, status, severity = 'warn') => ({ id, kind: 'port', severity, isAd: false, status, value: status })

test('подтверждение: один bad между ok — без смены; два подряд — одна тревога; ok дважды — закрытие', () => {
  const st = freshState()
  const cfg = {}
  const run = (s) => applyResults(st, [mkRes('a', s)], cfg, Date.now())
  run('ok'); run('ok')
  assert.equal(st.checks.a.state, 'ok')
  let r = run('bad')
  assert.equal(r.transitions.length, 0)
  r = run('ok')
  assert.equal(r.transitions.length, 0)
  run('bad')
  r = run('bad')
  assert.equal(r.transitions.length, 1)
  assert.equal(r.transitions[0].type, 'open')
  assert.equal(st.openAlerts.length, 1)
  r = run('bad')
  assert.equal(r.transitions.length, 0)
  run('ok')
  r = run('ok')
  assert.equal(r.transitions[0].type, 'close')
  assert.equal(st.openAlerts.length, 0)
})

test('crit: первый отличающийся результат даёт recheck, пере-замер считается вторым', () => {
  const st = freshState()
  applyResults(st, [mkRes('c', 'ok', 'crit')], {}, 1000)
  applyResults(st, [mkRes('c', 'ok', 'crit')], {}, 2000)
  const r1 = applyResults(st, [mkRes('c', 'bad', 'crit')], {}, 3000)
  assert.deepEqual(r1.recheck, ['c'])
  assert.equal(r1.transitions.length, 0)
  const r2 = applyResults(st, [mkRes('c', 'bad', 'crit')], {}, 63000, { partial: true })
  assert.equal(r2.transitions.length, 1)
  assert.equal(r2.recheck.length, 0)
  assert.equal(st.checks.c.state, 'bad')
})

test('applyObservations: warn 2 хода открывает, закрытие только явным ok 2 хода, чужой id отброшен', () => {
  const st = freshState()
  const allowed = ['obs-1']
  const w = (status) => applyObservations(st, [{ id: 'obs-1', status, text: 't' }, { id: 'evil', status: 'bad', text: 'x' }], allowed, 5000)
  assert.equal(w('warn').transitions.length, 0)
  assert.equal(w('bad').transitions.length, 1)
  assert.equal(st.openAlerts.length, 1)
  applyObservations(st, [], allowed, 6000)
  assert.equal(st.openAlerts.length, 1)
  assert.equal(w('ok').transitions.length, 0)
  const r = w('ok')
  assert.equal(r.transitions[0].type, 'close')
  assert.equal(st.openAlerts.length, 0)
})

test('state.json: атомарная запись, испорченный файл переименовывается', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'duty-st-'))
  const st = freshState()
  st.skippedB = 3
  saveState(dir, st)
  assert.equal(fs.existsSync(path.join(dir, '.duty', 'state.json.tmp')), false)
  assert.equal(loadState(dir).skippedB, 3)
  fs.writeFileSync(path.join(dir, '.duty', 'state.json'), '{oops')
  const s2 = loadState(dir)
  assert.ok(s2.resetReason)
  assert.equal(s2.skippedB, 0)
  assert.ok(fs.readdirSync(path.join(dir, '.duty')).some((f) => f.startsWith('state.json.bad-')))
  assert.equal(loadState(path.join(dir, 'нет')).resetReason, undefined)
})

test('appendPeriodLog пишет jsonl строкой', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'duty-pl-'))
  appendPeriodLog(dir, { ts: 1, a: 'x' })
  appendPeriodLog(dir, { ts: 2 })
  const lines = fs.readFileSync(path.join(dir, '.duty', 'period.jsonl'), 'utf8').trim().split('\n')
  assert.equal(lines.length, 2)
  assert.equal(JSON.parse(lines[0]).ts, 1)
})
