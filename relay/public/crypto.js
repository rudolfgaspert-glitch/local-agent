// Конверт шифрования для PWA и тестов. Только WebCrypto (браузер и Node 20+).
// blob = base64url(iv[12] || ciphertext || tag[16]), AES-256-GCM, AAD = type|msgId|deviceId|ts.

const subtle = globalThis.crypto.subtle;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const IV_LEN = 12;
const TAG_LEN = 16;

export const b64u = {
  encode(bytes) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    let bin = '';
    for (let i = 0; i < u8.length; i++) bin += String.fromCharCode(u8[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  },
  decode(str) {
    if (typeof str !== 'string' || !/^[A-Za-z0-9_-]*$/.test(str)) throw new Error('bad base64url');
    let s = str.replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4) s += '=';
    const bin = atob(s);
    const u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    return u8;
  },
};

export async function importKey(rawBytes) {
  const raw = rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes);
  if (raw.length !== 32) throw new Error('key must be 32 bytes');
  return subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

function aadOf(type, msgId, deviceId, ts) {
  return encoder.encode(`${type}|${msgId}|${deviceId}|${ts}`);
}

export async function seal(key, { type, deviceId, payloadObj }) {
  const msgId = b64u.encode(globalThis.crypto.getRandomValues(new Uint8Array(16)));
  const ts = Date.now();
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(IV_LEN));
  const plain = encoder.encode(JSON.stringify(payloadObj));
  const ct = new Uint8Array(
    await subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: aadOf(type, msgId, deviceId, ts), tagLength: 128 },
      key,
      plain,
    ),
  );
  const raw = new Uint8Array(IV_LEN + ct.length);
  raw.set(iv, 0);
  raw.set(ct, IV_LEN);
  return { type, msgId, deviceId, ts, blob: b64u.encode(raw) };
}

// Бросает ошибку, если тег не сходится (неверный ключ или подмена полей конверта).
export async function open(key, envelope) {
  const { type, msgId, deviceId, ts, blob } = envelope;
  const raw = b64u.decode(blob);
  if (raw.length < IV_LEN + TAG_LEN) throw new Error('blob too short');
  const iv = raw.subarray(0, IV_LEN);
  const ctTag = raw.subarray(IV_LEN);
  const plain = await subtle.decrypt(
    { name: 'AES-GCM', iv, additionalData: aadOf(type, msgId, deviceId, ts), tagLength: 128 },
    key,
    ctTag,
  );
  return JSON.parse(decoder.decode(plain));
}
