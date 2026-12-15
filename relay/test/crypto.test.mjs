// Тесты конверта: WebCrypto из relay/public/crypto.js против node:crypto.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { b64u, importKey, seal, open } from '../public/crypto.js';

const META = { type: 'inbox', deviceId: 'phone-1' };

test('seal (crypto.js) открывается node:crypto, и наоборот', async () => {
  const raw = randomBytes(32);
  const key = await importKey(raw);

  // crypto.js -> node:crypto
  const env = await seal(key, { ...META, payloadObj: { v: 1, type: 'task', chatId: null, text: 'привет' } });
  const blob = b64u.decode(env.blob);
  const iv = blob.subarray(0, 12);
  const tag = blob.subarray(blob.length - 16);
  const ct = blob.subarray(12, blob.length - 16);
  const aad = Buffer.from(`${env.type}|${env.msgId}|${env.deviceId}|${env.ts}`);
  const decipher = createDecipheriv('aes-256-gcm', raw, iv);
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  assert.deepEqual(JSON.parse(plain), { v: 1, type: 'task', chatId: null, text: 'привет' });

  // node:crypto -> crypto.js
  const nIv = randomBytes(12);
  const nEnv = { type: 'outbox', msgId: b64u.encode(randomBytes(16)), deviceId: 'pc', ts: Date.now() };
  const cipher = createCipheriv('aes-256-gcm', raw, nIv);
  cipher.setAAD(Buffer.from(`${nEnv.type}|${nEnv.msgId}|${nEnv.deviceId}|${nEnv.ts}`));
  const nCt = Buffer.concat([cipher.update(JSON.stringify({ v: 1, type: 'reply', text: 'ok' })), cipher.final()]);
  const nTag = cipher.getAuthTag();
  const blobOut = b64u.encode(Buffer.concat([nIv, nCt, nTag]));
  const opened = await open(key, { ...nEnv, blob: blobOut });
  assert.deepEqual(opened, { v: 1, type: 'reply', text: 'ok' });
});

test('подмена поля AAD (msgId) ломает проверку тега', async () => {
  const key = await importKey(randomBytes(32));
  const env = await seal(key, { ...META, payloadObj: { v: 1, text: 'x' } });
  const tampered = { ...env, msgId: b64u.encode(randomBytes(16)) };
  await assert.rejects(open(key, tampered));
});

test('чужой ключ не открывает конверт', async () => {
  const key = await importKey(randomBytes(32));
  const other = await importKey(randomBytes(32));
  const env = await seal(key, { ...META, payloadObj: { v: 1, text: 'x' } });
  await assert.rejects(open(other, env));
});
