import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { createRelay } from '../relay/server.mjs'
import { seal, open, importKey, b64u } from '../relay/public/crypto.js'
import { redactSecrets, _setSecretCacheForTests } from '../src/secrets.js'
import { initPhoneLink, stopPhoneLink, checkReplay, pruneSeen, phoneState, createPairLink, sendToPhone } from '../src/phonelink.js'

const AGENT = 'agent-test-token-0001'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(fn, ms = 8000) {
  const end = Date.now() + ms
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() > end) throw new Error('timeout')
    await sleep(50)
  }
}

test('redactSecrets: longest first, values shorter than 6 ignored', () => {
  _setSecretCacheForTests(['abcdef', 'abcdefghij', 'xyz12'])
  assert.equal(redactSecrets('key=abcdefghij and abcdef and xyz12'), 'key=*** and *** and xyz12')
  _setSecretCacheForTests([])
  assert.equal(redactSecrets('abcdefghij'), 'abcdefghij')
})

test('checkReplay: window and duplicates', () => {
  const now = 1_000_000_000_000
  const seen = {}
  assert.equal(checkReplay(seen, 'a', now, now), 'ok')
  assert.equal(checkReplay(seen, 'a', now - 11 * 60000, now), 'old')
  assert.equal(checkReplay(seen, 'a', now + 3 * 60000, now), 'future')
  seen.a = now
  assert.equal(checkReplay(seen, 'a', now, now), 'dup')
  seen.b = now - 8 * 86400000
  pruneSeen(seen, now)
  assert.ok(seen.a && !seen.b)
})

test('integration: status reaches phone, task delivered exactly once', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la-phone-'))
  const server = createRelay({ dataDir: path.join(dir, 'relay'), agentToken: AGENT })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  t.after(async () => {
    stopPhoneLink()
    await sleep(1500) // дать relay закончить long-poll до удаления папки
    server.closeAllConnections?.()
    await new Promise((r) => server.close(r))
    fs.rmSync(dir, { recursive: true, force: true })
  })
  _setSecretCacheForTests(['topsecret-value'])
  const mem = new Map([['phone-relay', AGENT]])
  const store = { get: async (n) => mem.get(n) || '', set: async (n, v) => { mem.set(n, v) } }
  const tasks = []
  initPhoneLink({
    relayUrl: base, store, dataDir: dir, pollWaitSec: 1, statusIntervalMs: 300, debounceMs: 50,
    getStatus: () => ({ mode: 'safe', busy: false, phoneChatId: null, chats: [{ id: 'c1', title: 'has topsecret-value', state: 'idle' }], workers: [], attention: [] }),
    onTask: (m) => { tasks.push(m) },
    onAnswer: () => {},
    log: () => {}
  })

  const { url } = await createPairLink()
  const m = /#pair=([A-Z2-7]{12})&k=([\w-]+)&n=/.exec(url)
  assert.ok(m)
  const K = b64u.decode(m[2])
  const key = await importKey(K)
  const pr = await fetch(base + '/pair', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: m[1], deviceId: 'ph1', deviceName: 'T' }) })
  assert.equal(pr.status, 200)
  const { sessionToken } = await pr.json()
  const auth = { authorization: 'Bearer ' + sessionToken, 'content-type': 'application/json' }

  const st = await until(async () => {
    const j = await (await fetch(base + '/status', { headers: auth })).json()
    return j.envelope ? j : null
  })
  const status = await open(key, st.envelope)
  assert.equal(status.mode, 'safe')
  assert.equal(status.chats[0].title, 'has ***')
  assert.ok(phoneState().keySet)

  const env = await seal(key, { type: 'inbox', deviceId: 'ph1', payloadObj: { v: 1, type: 'task', chatId: null, text: 'do it' } })
  for (let i = 0; i < 2; i++) {
    const r = await fetch(base + '/inbox', { method: 'POST', headers: auth, body: JSON.stringify(env) })
    assert.equal(r.status, 200)
  }
  await until(() => tasks.length >= 1)
  await sleep(1500)
  assert.equal(tasks.length, 1)
  assert.equal(tasks[0].text, 'do it')

  // ответ на телефон расшифровывается тем же K
  await sendToPhone({ type: 'notice', chatId: null, text: 'ok topsecret-value' })
  const ob = await (await fetch(base + '/outbox?after=&wait=1', { headers: auth })).json()
  const reply = await open(key, ob.items[0])
  assert.equal(reply.text, 'ok ***')
})
