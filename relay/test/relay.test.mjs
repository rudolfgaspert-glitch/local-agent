import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRelay } from '../server.mjs';

const AGENT = 'agent-test-token-0001';
const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const START = Date.parse('2026-12-15T10:00:00Z');
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

async function boot(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la-relay-'));
  const clock = { t: START };
  const ctx = { dir, clock, server: null, base: '' };
  ctx.start = async (extra = {}) => {
    ctx.server = createRelay({ dataDir: dir, agentToken: AGENT, now: () => clock.t, ...extra });
    await new Promise((resolve) => ctx.server.listen(0, '127.0.0.1', resolve));
    ctx.base = `http://127.0.0.1:${ctx.server.address().port}`;
    return ctx;
  };
  ctx.stop = async () => {
    if (!ctx.server) return;
    ctx.server.closeAllConnections?.();
    await new Promise((resolve) => ctx.server.close(resolve));
    ctx.server = null;
  };
  t.after(async () => {
    await ctx.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return ctx;
}

async function call(base, method, p, { token, body, headers = {} } = {}) {
  const h = { ...headers };
  if (token) h.authorization = `Bearer ${token}`;
  let payload;
  if (body !== undefined) {
    payload = typeof body === 'string' ? body : JSON.stringify(body);
    h['content-type'] = 'application/json';
  }
  const r = await fetch(base + p, { method, headers: h, body: payload });
  const text = await r.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: r.status, json, text, headers: r.headers };
}

const pairCode = async (base) => (await call(base, 'POST', '/agent/pair-code', { token: AGENT })).json.code;

async function pairPhone(base, deviceId = 'phone-1', code) {
  const c = code ?? (await pairCode(base));
  return call(base, 'POST', '/pair', { body: { code: c, deviceId, deviceName: 'Test phone' } });
}

test('pair code: 12 base32 chars, lives 5 min, reuse and expiry → 400', async (t) => {
  const ctx = await (await boot(t)).start();
  const code = await pairCode(ctx.base);
  assert.match(code, /^[A-Z2-7]{12}$/);
  ctx.clock.t += 4 * MIN;
  assert.equal((await pairPhone(ctx.base, 'd1', code)).status, 200);
  assert.equal((await pairPhone(ctx.base, 'd2', code)).status, 400);
  const late = await pairCode(ctx.base);
  ctx.clock.t += 5 * MIN;
  const r = await pairPhone(ctx.base, 'd3', late);
  assert.equal(r.status, 400);
});

test('6th /pair per minute from one IP → 429', async (t) => {
  const ctx = await (await boot(t)).start();
  for (let i = 0; i < 5; i++) {
    const r = await call(ctx.base, 'POST', '/pair', { body: { code: 'AAAAAAAAAAAA', deviceId: 'x' } });
    assert.equal(r.status, 400);
  }
  const r6 = await call(ctx.base, 'POST', '/pair', { body: { code: 'AAAAAAAAAAAA', deviceId: 'x' } });
  assert.equal(r6.status, 429);
});

test('X-Forwarded-For is ignored unless the peer is TRUSTED_PROXY', async (t) => {
  const ctx = await (await boot(t)).start();
  for (let i = 1; i <= 6; i++) {
    const r = await call(ctx.base, 'POST', '/pair', {
      body: { code: 'AAAAAAAAAAAA', deviceId: 'x' },
      headers: { 'x-forwarded-for': `10.0.0.${i}` },
    });
    if (i < 6) assert.equal(r.status, 400);
    else assert.equal(r.status, 429);
  }
});

test('X-Forwarded-For is honoured from TRUSTED_PROXY', async (t) => {
  const ctx = await (await boot(t)).start({ trustedProxy: '127.0.0.1' });
  for (let i = 0; i < 6; i++) {
    await call(ctx.base, 'POST', '/pair', {
      body: { code: 'AAAAAAAAAAAA', deviceId: 'x' },
      headers: { 'x-forwarded-for': '10.0.0.1' },
    });
  }
  const blocked = await call(ctx.base, 'POST', '/pair', {
    body: { code: 'AAAAAAAAAAAA', deviceId: 'x' },
    headers: { 'x-forwarded-for': '10.0.0.1' },
  });
  assert.equal(blocked.status, 429);
  const other = await call(ctx.base, 'POST', '/pair', {
    body: { code: 'AAAAAAAAAAAA', deviceId: 'x' },
    headers: { 'x-forwarded-for': '10.0.0.2' },
  });
  assert.equal(other.status, 400);
});

test('re-pairing the same deviceId revokes the old token', async (t) => {
  const ctx = await (await boot(t)).start();
  const tokA = (await pairPhone(ctx.base, 'dev-A')).json.sessionToken;
  const tokB = (await pairPhone(ctx.base, 'dev-A')).json.sessionToken;
  const oldRes = await call(ctx.base, 'GET', '/status', { token: tokA });
  assert.equal(oldRes.status, 401);
  assert.equal(oldRes.json.code, 'UNAUTHORIZED');
  assert.equal((await call(ctx.base, 'GET', '/status', { token: tokB })).status, 200);
});

test('refresh: no extension with >7 days left; extension capped by hardExpiresAt', async (t) => {
  const ctx = await (await boot(t)).start();
  const p = (await pairPhone(ctx.base, 'dev-R')).json;
  let tok = p.sessionToken;
  assert.equal(p.expiresAt, START + 30 * DAY);
  assert.equal(p.hardExpiresAt, START + 90 * DAY);

  const r1 = await call(ctx.base, 'POST', '/session/refresh', { token: tok });
  assert.equal(r1.status, 200);
  assert.equal(r1.json.refreshed, false);
  assert.equal(r1.json.expiresAt, START + 30 * DAY);
  assert.equal((await call(ctx.base, 'GET', '/status', { token: tok })).status, 200);

  const steps = [
    [25 * DAY, START + 55 * DAY],
    [50 * DAY, START + 80 * DAY],
    [75 * DAY, START + 90 * DAY],
  ];
  for (const [offset, expected] of steps) {
    ctx.clock.t = START + offset;
    const prev = tok;
    const r = await call(ctx.base, 'POST', '/session/refresh', { token: tok });
    assert.equal(r.json.refreshed, true);
    assert.equal(r.json.expiresAt, expected);
    assert.ok(r.json.expiresAt <= r.json.hardExpiresAt);
    tok = r.json.sessionToken;
    assert.equal((await call(ctx.base, 'GET', '/status', { token: prev })).status, 401);
  }
  assert.equal((await call(ctx.base, 'GET', '/status', { token: tok })).status, 200);
});

test('expired token → 401 SESSION_EXPIRED; revoked PC session → 401 at once', async (t) => {
  const ctx = await (await boot(t)).start();
  const tokE = (await pairPhone(ctx.base, 'dev-E')).json.sessionToken;
  ctx.clock.t += 31 * DAY;
  const expired = await call(ctx.base, 'GET', '/status', { token: tokE });
  assert.equal(expired.status, 401);
  assert.equal(expired.json.code, 'SESSION_EXPIRED');

  const tokV = (await pairPhone(ctx.base, 'dev-V')).json.sessionToken;
  const list = await call(ctx.base, 'GET', '/agent/sessions', { token: AGENT });
  const id = list.json.sessions.find((s) => s.deviceId === 'dev-V').id;
  const del = await call(ctx.base, 'DELETE', `/agent/sessions/${id}`, { token: AGENT });
  assert.equal(del.status, 200);
  const revoked = await call(ctx.base, 'GET', '/status', { token: tokV });
  assert.equal(revoked.status, 401);
  assert.equal(revoked.json.code, 'UNAUTHORIZED');
});

test('sessions.json and pairing.json hold no plaintext tokens or codes', async (t) => {
  const ctx = await (await boot(t)).start();
  const code = await pairCode(ctx.base);
  const tok = (await pairPhone(ctx.base, 'dev-P', code)).json.sessionToken;
  const pending = await pairCode(ctx.base);
  const text = ['sessions.json', 'pairing.json']
    .map((f) => fs.readFileSync(path.join(ctx.dir, f), 'utf8'))
    .join('\n');
  assert.ok(!text.includes(tok));
  assert.ok(!text.includes(code));
  assert.ok(!text.includes(pending));
  assert.ok(text.includes(sha256(tok)));
  assert.ok(text.includes(sha256(pending)));
});

test('phone token rejected on /agent/*; AGENT_TOKEN rejected on phone endpoints', async (t) => {
  const ctx = await (await boot(t)).start();
  const tok = (await pairPhone(ctx.base, 'dev-S')).json.sessionToken;
  const agentOnly = [
    ['GET', '/agent/sessions'],
    ['GET', '/agent/inbox?wait=0'],
    ['PUT', '/agent/status', { blob: 'x' }],
    ['POST', '/agent/outbox', { blob: 'x' }],
    ['POST', '/agent/pair-code'],
  ];
  for (const [m, p, body] of agentOnly) {
    assert.equal((await call(ctx.base, m, p, { token: tok, body })).status, 401, `${m} ${p}`);
  }
  const phoneOnly = [
    ['GET', '/status'],
    ['POST', '/inbox', { blob: 'x' }],
    ['GET', '/outbox?wait=0'],
    ['POST', '/session/refresh'],
  ];
  for (const [m, p, body] of phoneOnly) {
    assert.equal((await call(ctx.base, m, p, { token: AGENT, body })).status, 401, `${m} ${p}`);
  }
});

test('body > 64 KB → 413; blob > 8 KB → 413', async (t) => {
  const ctx = await (await boot(t)).start();
  const tok = (await pairPhone(ctx.base, 'dev-L')).json.sessionToken;
  const huge = await call(ctx.base, 'POST', '/inbox', {
    token: tok,
    body: JSON.stringify({ blob: 'a'.repeat(70 * 1024) }),
  });
  assert.equal(huge.status, 413);
  const big = await call(ctx.base, 'POST', '/inbox', { token: tok, body: { blob: 'a'.repeat(8 * 1024 + 1) } });
  assert.equal(big.status, 413);
  const exact = await call(ctx.base, 'POST', '/inbox', { token: tok, body: { blob: 'a'.repeat(8 * 1024) } });
  assert.equal(exact.status, 200);
  const outbig = await call(ctx.base, 'POST', '/agent/outbox', { token: AGENT, body: { blob: 'a'.repeat(8 * 1024 + 1) } });
  assert.equal(outbig.status, 413);
});

test('audit has pair, revoke, 401, 429 and writes, without content or full tokens', async (t) => {
  const ctx = await (await boot(t)).start();
  const code = await pairCode(ctx.base);
  const tok = (await pairPhone(ctx.base, 'dev-AU', code)).json.sessionToken;
  const list = await call(ctx.base, 'GET', '/agent/sessions', { token: AGENT });
  await call(ctx.base, 'DELETE', `/agent/sessions/${list.json.sessions[0].id}`, { token: AGENT });
  assert.equal((await call(ctx.base, 'GET', '/status', { token: tok })).status, 401);
  await call(ctx.base, 'POST', '/inbox', { token: AGENT, body: { blob: 'SECRET-PAYLOAD-123' } });
  const tok2 = (await pairPhone(ctx.base, 'dev-AU2')).json.sessionToken;
  await call(ctx.base, 'POST', '/inbox', { token: tok2, body: { blob: 'SECRET-PAYLOAD-123' } });
  let got429 = false;
  for (let i = 0; i < 10 && !got429; i++) {
    const r = await call(ctx.base, 'POST', '/pair', { body: { code: 'AAAAAAAAAAAA', deviceId: 'x' } });
    if (r.status === 429) got429 = true;
  }
  assert.ok(got429);
  const text = fs.readFileSync(path.join(ctx.dir, 'audit.jsonl'), 'utf8');
  for (const ev of ['pair', 'revoke', '401', '429', 'write']) {
    assert.ok(text.includes(`"ev":"${ev}"`), ev);
  }
  assert.ok(!text.includes(tok));
  assert.ok(!text.includes(code));
  assert.ok(!text.includes('SECRET-PAYLOAD'));
});

test('after restart sessions, queues and notes are kept', async (t) => {
  const ctx = await (await boot(t)).start();
  const tok = (await pairPhone(ctx.base, 'dev-RS')).json.sessionToken;
  await call(ctx.base, 'POST', '/inbox', { token: tok, body: { blob: 'in-1' } });
  await call(ctx.base, 'POST', '/agent/outbox', { token: AGENT, body: { blob: 'out-1' } });
  await call(ctx.base, 'POST', '/notes', { token: tok, body: { blob: 'note-1' } });
  await call(ctx.base, 'PUT', '/agent/status', {
    token: AGENT,
    body: { type: 'status', msgId: 'm-1', deviceId: 'pc', ts: 1700000000000, blob: 'st-1' },
  });
  await ctx.stop();
  await ctx.start();
  const st = await call(ctx.base, 'GET', '/status', { token: tok });
  assert.equal(st.status, 200);
  assert.equal(st.json.envelope.blob, 'st-1');
  assert.equal(st.json.envelope.msgId, 'm-1');
  assert.equal(st.json.envelope.ts, 1700000000000);
  assert.equal(st.json.envelope.type, 'status');
  assert.equal(st.json.envelope.deviceId, 'pc');
  const inbox = await call(ctx.base, 'GET', '/agent/inbox?wait=0', { token: AGENT });
  assert.equal(inbox.json.items.length, 1);
  assert.equal(inbox.json.items[0].blob, 'in-1');
  const outbox = await call(ctx.base, 'GET', '/outbox?wait=0', { token: tok });
  assert.equal(outbox.json.items[0].blob, 'out-1');
  const notes = await call(ctx.base, 'GET', '/notes', { token: tok });
  assert.equal(notes.json.items[0].blob, 'note-1');
});

test('long-poll resolves early when a new item arrives', async (t) => {
  const ctx = await (await boot(t)).start();
  const tok = (await pairPhone(ctx.base, 'dev-LP')).json.sessionToken;
  const started = Date.now();
  const pending = call(ctx.base, 'GET', '/agent/inbox?wait=1', { token: AGENT });
  await new Promise((resolve) => setTimeout(resolve, 100));
  await call(ctx.base, 'POST', '/inbox', { token: tok, body: { blob: 'ping' } });
  const r = await pending;
  assert.equal(r.json.items.length, 1);
  assert.ok(Date.now() - started < 900);
});

test('inbox ack removes items; outbox after= returns only newer items', async (t) => {
  const ctx = await (await boot(t)).start();
  const tok = (await pairPhone(ctx.base, 'dev-Q')).json.sessionToken;
  await call(ctx.base, 'POST', '/inbox', { token: tok, body: { blob: 'a' } });
  await call(ctx.base, 'POST', '/inbox', { token: tok, body: { blob: 'b' } });
  const inbox = await call(ctx.base, 'GET', '/agent/inbox?wait=0', { token: AGENT });
  assert.equal(inbox.json.items.length, 2);
  await call(ctx.base, 'POST', '/agent/inbox/ack', { token: AGENT, body: { ids: [inbox.json.items[0].id] } });
  const left = await call(ctx.base, 'GET', '/agent/inbox?wait=0', { token: AGENT });
  assert.equal(left.json.items.length, 1);
  assert.equal(left.json.items[0].blob, 'b');

  await call(ctx.base, 'POST', '/agent/outbox', { token: AGENT, body: { blob: 'o1' } });
  await call(ctx.base, 'POST', '/agent/outbox', { token: AGENT, body: { blob: 'o2' } });
  const out = await call(ctx.base, 'GET', '/outbox?wait=0', { token: tok });
  assert.equal(out.json.items.length, 2);
  const newer = await call(ctx.base, 'GET', `/outbox?wait=0&after=${out.json.items[0].id}`, { token: tok });
  assert.equal(newer.json.items.length, 1);
  assert.equal(newer.json.items[0].blob, 'o2');
});

test('notes: phone appends; only the PC deletes', async (t) => {
  const ctx = await (await boot(t)).start();
  const tok = (await pairPhone(ctx.base, 'dev-N')).json.sessionToken;
  const add = await call(ctx.base, 'POST', '/notes', { token: tok, body: { blob: 'n1' } });
  assert.equal(add.status, 200);
  const list = await call(ctx.base, 'GET', '/notes', { token: tok });
  assert.equal(list.json.items.length, 1);
  const phoneDel = await call(ctx.base, 'DELETE', `/agent/notes/${add.json.id}`, { token: tok });
  assert.equal(phoneDel.status, 401);
  const pcDel = await call(ctx.base, 'DELETE', `/agent/notes/${add.json.id}`, { token: AGENT });
  assert.equal(pcDel.status, 200);
  const after = await call(ctx.base, 'GET', '/notes', { token: tok });
  assert.equal(after.json.items.length, 0);
});

test('every response has CSP and nosniff; missing and traversal paths → 404', async (t) => {
  const ctx = await (await boot(t)).start();
  const health = await call(ctx.base, 'GET', '/health');
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);
  assert.equal(health.headers.get('content-security-policy'), "default-src 'self'");
  assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
  const missing = await call(ctx.base, 'GET', '/missing.html');
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get('content-security-policy'), "default-src 'self'");
  const traversal = await call(ctx.base, 'GET', '/..%2frelay.test.mjs');
  assert.equal(traversal.status, 404);
});
