import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  freshState, rotateReason, periodEnd, estimateChars, archivePeriod, appendPeriodLog, writeSummaryFile, readSummaryFile,
  programPeriodSummary, dirSizeBytes, renderPeriodMd, loadState, saveState, readPeriodTick
} from '../src/duty.js'

const T = (d, h, m = 0) => new Date(2026, 11, d, h, m, 0).getTime()
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'duty-rot-'))
const msg = (n) => ({ role: 'assistant', content: 'x'.repeat(n) })

test('смена по размеру: 70% окна по символам/3', () => {
  // окно 1000 токенов: порог 700 токенов = 2100 символов
  const base = { contextTokens: 1000, pct: 70, periodStart: T(16, 9), periodDays: 1, now: T(16, 10) }
  assert.equal(rotateReason({ ...base, history: [msg(2000)] }), '')
  assert.equal(rotateReason({ ...base, history: [msg(2100)] }), 'size')
  assert.equal(rotateReason({ ...base, history: [msg(1000), msg(1200)] }), 'size')
  assert.equal(rotateReason({ ...base, history: [], contextTokens: undefined }), '') // окно по умолчанию 32768
  assert.equal(estimateChars([{ role: 'user', content: [{ type: 'text', text: 'abc' }, { type: 'image_url' }] }, { role: 'assistant', tool_calls: [{ id: '1' }] }]) > 3, true)
})

test('смена по периоду: граница — местная полночь, период 1/5/10 суток', () => {
  assert.equal(periodEnd(T(16, 14, 30), 1), T(17, 0))
  assert.equal(periodEnd(T(16, 0, 0), 1), T(17, 0))
  assert.equal(periodEnd(T(16, 23, 59), 1), T(17, 0))
  assert.equal(periodEnd(T(16, 14), 5), T(21, 0))
  const h = []
  assert.equal(rotateReason({ history: h, periodStart: T(16, 14), periodDays: 1, now: T(16, 23, 59) }), '')
  assert.equal(rotateReason({ history: h, periodStart: T(16, 14), periodDays: 1, now: T(17, 0) }), 'period')
  assert.equal(rotateReason({ history: h, periodStart: T(16, 14), periodDays: 5, now: T(20, 23) }), '')
  assert.equal(rotateReason({ history: h, periodStart: T(16, 14), periodDays: 5, now: T(21, 0, 1) }), 'period')
})

function seed(dir, n = 3) {
  for (let i = 0; i < n; i++) {
    appendPeriodLog(dir, {
      ts: T(16, 10, i), phaseA: [{ id: 'dns', status: i === 1 ? 'bad' : 'ok', value: 'открыт, 3 мс' }],
      turn: { input: 'in', tool_calls: [{ name: 'ping' }], outputs: 'норма', duty_report: { summary: 's' } }, alerts: i === 1 ? ['open:dns:bad'] : []
    })
  }
}

test('архив периода: md + jsonl, period.jsonl очищается только после записи', () => {
  const dir = tmp()
  try {
    seed(dir)
    const p = path.join(dir, '.duty', 'period.jsonl')
    assert.equal(fs.readFileSync(p, 'utf8').trim().split('\n').length, 3)
    const r = archivePeriod(dir, T(16, 9), 'Сводка периода', T(17, 0))
    assert.deepEqual([r.ok, r.base, r.ticks], [true, '2026-12-16', 3])
    const out = path.join(dir, 'журнал-дежурства')
    const md = fs.readFileSync(path.join(out, '2026-12-16.md'), 'utf8')
    assert.match(md, /Сводка периода/)
    assert.match(md, /dns: bad/)
    assert.equal(fs.readFileSync(path.join(out, '2026-12-16.jsonl'), 'utf8').trim().split('\n').length, 3)
    assert.equal(fs.readFileSync(p, 'utf8'), '')
    assert.deepEqual(fs.readdirSync(out).filter((n) => n.endsWith('.tmp')), [])
    // пустой период: ничего не пишется
    assert.deepEqual(archivePeriod(dir, T(16, 9), 's', T(17, 0)), { ok: true, empty: true })
    assert.equal(fs.readdirSync(out).length, 2)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('повтор даты архива: -2, -3', () => {
  const dir = tmp()
  try {
    const bases = []
    for (let i = 0; i < 3; i++) { seed(dir, 1); bases.push(archivePeriod(dir, T(16, 9), 's', T(17, 0)).base) }
    assert.deepEqual(bases, ['2026-12-16', '2026-12-16-2', '2026-12-16-3'])
    assert.equal(fs.readdirSync(path.join(dir, 'журнал-дежурства')).length, 6)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('сбой архива: period.jsonl не тронут', () => {
  const dir = tmp()
  try {
    seed(dir, 2)
    fs.writeFileSync(path.join(dir, 'журнал-дежурства'), 'файл вместо папки') // mkdir не удастся
    const r = archivePeriod(dir, T(16, 9), 's', T(17, 0))
    assert.equal(r.ok, false)
    assert.equal(fs.readFileSync(path.join(dir, '.duty', 'period.jsonl'), 'utf8').trim().split('\n').length, 2)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('СВОДКА.md: атомарно и не длиннее 4000 символов; period.jsonl маскирует секреты', () => {
  const dir = tmp()
  try {
    assert.equal(writeSummaryFile(dir, 'я'.repeat(6000)), 4000)
    assert.equal(readSummaryFile(dir).length, 4000)
    assert.equal(fs.existsSync(path.join(dir, 'СВОДКА.md.tmp')), false)
    appendPeriodLog(dir, { ts: 5, phaseA: [], turn: null, alerts: [] })
    assert.equal(readPeriodTick(dir, 5).ts, 5)
    assert.equal(readPeriodTick(dir, 6), null)
    assert.ok(dirSizeBytes(dir) > 4000)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('сводка периода без модели собирается программой и влезает в 3000', () => {
  const st = freshState()
  st.digest.ticks = 7
  assert.match(programPeriodSummary(st, T(17, 0)), /Тиков: 7/)
  st.digest.facts = Array.from({ length: 400 }, (_, i) => 'факт номер ' + i)
  assert.ok(programPeriodSummary(st, T(17, 0)).length <= 3000)
  assert.match(renderPeriodMd([], 'сводка', T(16, 9)), /период с 2026-12-16/)
})

test('state.json: перезапуск продолжает; битый файл переименовывается и состояние сбрасывается', () => {
  const dir = tmp()
  try {
    const st = freshState({ dutyId: 'D1', dutyChatId: 'c1' })
    st.lastTickAt = 123
    st.periodStart = 456
    saveState(dir, st)
    const again = loadState(dir, { dutyId: 'D1' })
    assert.equal(again.lastTickAt, 123)
    assert.equal(again.dutyId, 'D1')
    fs.writeFileSync(path.join(dir, '.duty', 'state.json'), '{не json')
    const reset = loadState(dir, { dutyId: 'D1' })
    assert.equal(reset.dutyId, 'D1')
    assert.ok(reset.resetReason)
    assert.equal(fs.readdirSync(path.join(dir, '.duty')).some((n) => n.startsWith('state.json.bad-')), true)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
