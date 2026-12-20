import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'la-long-'))
process.env.LOCALAPPDATA = tmp
const { nextLocalMidnight, dailyCapReached, localDayKey } = await import('../src/workers.js')

test('nextLocalMidnight returns local 00:00 of the next day', () => {
  const at14 = new Date(2026, 11, 17, 14, 0).getTime()
  const at2359 = new Date(2026, 11, 17, 23, 59).getTime()
  const expected = new Date(2026, 11, 18, 0, 0, 0, 0).getTime()
  assert.equal(nextLocalMidnight(at14), expected)
  assert.equal(nextLocalMidnight(at2359), expected)
})

test('localDayKey formats local date as YYYY-MM-DD', () => {
  assert.equal(localDayKey(new Date(2026, 0, 5, 10, 0).getTime()), '2026-01-05')
  assert.equal(localDayKey(new Date(2026, 11, 17, 23, 59).getTime()), '2026-12-17')
})

test('dailyCapReached', () => {
  const now = new Date(2026, 11, 17, 12, 0).getTime()
  const today = localDayKey(now)
  assert.equal(dailyCapReached({ dailyTurns: 0, turnsDay: { day: today, n: 5 } }, now), false)
  assert.equal(dailyCapReached({ dailyTurns: 3, turnsDay: { day: '2026-12-16', n: 3 } }, now), false)
  assert.equal(dailyCapReached({ dailyTurns: 3, turnsDay: { day: today, n: 2 } }, now), false)
  assert.equal(dailyCapReached({ dailyTurns: 3, turnsDay: { day: today, n: 3 } }, now), true)
  assert.equal(dailyCapReached({ dailyTurns: 3, turnsDay: null }, now), false)
})
