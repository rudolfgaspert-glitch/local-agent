import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chatTree } from '../src/chats.js'

const pick = (list) => list.map((c) => [c.id, c.depth, c.kids])

test('chatTree: PRD example order, depth and kids', () => {
  const list = [
    { id: 'A', title: 'a', updated: '2026-12-20T10:00:00Z', handoffFrom: '' },
    { id: 'B', title: 'b', updated: '2026-12-20T11:00:00Z', handoffFrom: 'A' },
    { id: 'C', title: 'c', updated: '2026-12-20T12:00:00Z', handoffFrom: 'B' },
    { id: 'D', title: 'd', updated: '2026-12-20T11:30:00Z', handoffFrom: '' }
  ]
  assert.deepEqual(pick(chatTree(list)), [['A', 0, 1], ['B', 1, 1], ['C', 2, 0], ['D', 0, 0]])
})

test('chatTree: deleted parent makes the chat a root', () => {
  const list = [{ id: 'X', title: 'x', updated: '2026-12-20T10:00:00Z', handoffFrom: 'gone' }]
  assert.deepEqual(pick(chatTree(list)), [['X', 0, 0]])
})

test('chatTree: cycle A->B->A terminates and returns both chats', () => {
  const list = [
    { id: 'A', title: 'a', updated: '2026-12-20T10:00:00Z', handoffFrom: 'B' },
    { id: 'B', title: 'b', updated: '2026-12-20T11:00:00Z', handoffFrom: 'A' }
  ]
  const out = chatTree(list)
  assert.equal(out.length, 2)
  assert.deepEqual(out.map((c) => c.id).sort(), ['A', 'B'])
  assert.ok(out.every((c) => c.depth === 0))
})

test('chatTree: depth 3 and deeper', () => {
  const list = [
    { id: 'A', title: 'a', updated: '2026-12-20T10:00:00Z', handoffFrom: '' },
    { id: 'B', title: 'b', updated: '2026-12-20T11:00:00Z', handoffFrom: 'A' },
    { id: 'C', title: 'c', updated: '2026-12-20T12:00:00Z', handoffFrom: 'B' },
    { id: 'D', title: 'd', updated: '2026-12-20T13:00:00Z', handoffFrom: 'C' }
  ]
  assert.deepEqual(pick(chatTree(list)), [['A', 0, 1], ['B', 1, 1], ['C', 2, 1], ['D', 3, 0]])
})
