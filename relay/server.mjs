// Relay for Local Agent: pairs phone sessions and forwards opaque encrypted blobs.
// Node built-ins only. The relay never decrypts anything.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';

const VERSION = '1.0.0';
const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const PAIR_TTL = 5 * MIN;
const SESSION_TTL = 30 * DAY;
const HARD_TTL = 90 * DAY;
const REFRESH_WINDOW = 7 * DAY;
const OUTBOX_TTL = 7 * DAY;
const BODY_LIMIT = 64 * 1024;
const BLOB_LIMIT = 8 * 1024;
const AUDIT_MAX = 10 * 1024 * 1024;
const MAX_WAIT_S = 25;
const CODE_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const SAFE_ID = /^[\w-]+$/;
const CSP = "default-src 'self'";
const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

class HttpError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const safeEq = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
const short = (s) => String(s ?? '').slice(0, 4);
const newToken = () => crypto.randomBytes(32).toString('base64url');
const newId = () => crypto.randomBytes(16).toString('base64url');
const makeCode = () => {
  let out = '';
  for (const b of crypto.randomBytes(12)) out += CODE_ALPHABET[b % 32];
  return out;
};
const bearer = (req) => {
  const h = String(req.headers.authorization || '');
  return h.startsWith('Bearer ') ? h.slice(7).trim() : '';
};
const waitOf = (url) => Math.min(MAX_WAIT_S, Math.max(0, Number(url.searchParams.get('wait')) || 0));

function envelope(b) {
  if (typeof b.blob !== 'string' || b.blob === '') throw new HttpError(400, 'BAD_REQUEST');
  if (Buffer.byteLength(b.blob) > BLOB_LIMIT) throw new HttpError(413, 'TOO_LARGE');
  return {
    type: b.type ?? null,
    msgId: b.msgId ?? null,
    deviceId: b.deviceId ?? null,
    ts: b.ts ?? null,
    blob: b.blob,
  };
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let over = false;
    req.on('data', (c) => {
      if (over) return;
      size += c.length;
      if (size > limit) {
        over = true;
        reject(new HttpError(413, 'TOO_LARGE'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!over) resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', reject);
  });
}

async function jsonBody(req) {
  const text = await readBody(req, BODY_LIMIT);
  let v;
  try {
    v = text ? JSON.parse(text) : {};
  } catch {
    throw new HttpError(400, 'BAD_REQUEST');
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new HttpError(400, 'BAD_REQUEST');
  return v;
}

export function createRelay({ dataDir, agentToken, trustedProxy, now = () => Date.now() } = {}) {
  if (!dataDir || !agentToken) throw new Error('dataDir and agentToken are required');
  const proxy = trustedProxy ? String(trustedProxy).replace(/^::ffff:/, '') : null;
  const F = {
    sessions: path.join(dataDir, 'sessions.json'),
    pairing: path.join(dataDir, 'pairing.json'),
    status: path.join(dataDir, 'status.json'),
    inbox: path.join(dataDir, 'inbox'),
    outbox: path.join(dataDir, 'outbox'),
    notes: path.join(dataDir, 'notes.jsonl'),
    audit: path.join(dataDir, 'audit.jsonl'),
  };
  fs.mkdirSync(F.inbox, { recursive: true });
  fs.mkdirSync(F.outbox, { recursive: true });

  const agentHash = sha256(agentToken);
  const bus = new EventEmitter();
  bus.setMaxListeners(0);
  const hits = new Map();
  let seq = 0;

  const readJson = (file, fallback) => {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return fallback;
    }
  };
  const writeAtomic = (file, data) => {
    const tmp = `${file}.${newId()}.tmp`;
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, file);
  };
  const writeJson = (file, obj) => writeAtomic(file, JSON.stringify(obj, null, 2));
  const nextKey = () => `${String(now()).padStart(15, '0')}-${String(++seq).padStart(8, '0')}`;
  const hit = (key, max, windowMs) => {
    const t = now();
    const arr = (hits.get(key) || []).filter((x) => t - x < windowMs);
    const ok = arr.length < max;
    if (ok) arr.push(t);
    hits.set(key, arr);
    return ok;
  };

  const rotate = () => {
    const f = (n) => (n ? `${F.audit}.${n}` : F.audit);
    try { fs.unlinkSync(f(2)); } catch { /* none */ }
    try { fs.renameSync(f(1), f(2)); } catch { /* none */ }
    fs.renameSync(f(0), f(1));
  };
  const audit = (ev, extra = {}) => {
    const line = `${JSON.stringify({ at: new Date(now()).toISOString(), ev, ...extra })}\n`;
    if (fs.existsSync(F.audit) && fs.statSync(F.audit).size + Buffer.byteLength(line) > AUDIT_MAX) rotate();
    fs.appendFileSync(F.audit, line);
  };

  const clientIp = (req) => {
    const remote = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
    if (proxy && remote === proxy) {
      const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
      if (xff) return xff;
    }
    return remote;
  };

  const loadSessions = () => readJson(F.sessions, []);
  const saveSessions = (list) => writeJson(F.sessions, list);
  const loadPairing = () => readJson(F.pairing, []).filter((e) => e.expiresAt > now());

  const isAgent = (req) => {
    const t = bearer(req);
    return t !== '' && safeEq(sha256(t), agentHash);
  };
  const requireAgent = (req) => {
    if (!isAgent(req)) throw new HttpError(401, 'UNAUTHORIZED');
  };
  const requirePhone = (req) => {
    const t = bearer(req);
    const list = loadSessions();
    const s = t ? list.find((x) => safeEq(x.tokenHash, sha256(t))) : undefined;
    if (!s) throw new HttpError(401, 'UNAUTHORIZED');
    if (now() >= s.expiresAt) throw new HttpError(401, 'SESSION_EXPIRED');
    if (!hit(`sess:${s.id}`, 120, MIN)) throw new HttpError(429, 'RATE_LIMITED');
    s.lastSeenAt = now();
    saveSessions(list);
    return { list, s };
  };
  const requireAny = (req) => (isAgent(req) ? 'agent' : requirePhone(req));

  const listDir = (dir) =>
    fs.readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .sort()
      .map((f) => readJson(path.join(dir, f), null))
      .filter(Boolean);
  const pruneOutbox = () => {
    const cutoff = now() - OUTBOX_TTL;
    for (const f of fs.readdirSync(F.outbox)) {
      if (f.endsWith('.json') && Number(f.slice(0, 15)) < cutoff) fs.rmSync(path.join(F.outbox, f), { force: true });
    }
  };
  const readNotes = () =>
    fs.existsSync(F.notes)
      ? fs.readFileSync(F.notes, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
      : [];
  const writeNotes = (list) =>
    writeAtomic(F.notes, list.map((x) => JSON.stringify(x)).join('\n') + (list.length ? '\n' : ''));

  const longPoll = (kind, waitS, list) =>
    new Promise((resolve) => {
      const first = list();
      if (first.length > 0 || waitS <= 0) return resolve(first);
      let timer;
      const done = () => {
        clearTimeout(timer);
        bus.off(kind, done);
        resolve(list());
      };
      timer = setTimeout(done, waitS * 1000);
      bus.on(kind, done);
    });

  const send = (res, status, body, headers = {}) => {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Security-Policy': CSP,
      'X-Content-Type-Options': 'nosniff',
      ...headers,
    });
    res.end(body === undefined ? '' : JSON.stringify(body));
  };
  const fail = (req, res, status, code) => {
    const pathname = new URL(req.url, 'http://relay.local').pathname;
    if (status === 401) audit('401', { path: pathname, code });
    if (status === 429) audit('429', { path: pathname, ip: clientIp(req) });
    if (res.headersSent) return;
    send(res, status, { code }, status === 413 ? { Connection: 'close' } : {});
  };

  const serveStatic = (res, pathname) => {
    let rel;
    try {
      rel = decodeURIComponent(pathname);
    } catch {
      return send(res, 404, { code: 'NOT_FOUND' });
    }
    if (rel === '/') rel = '/index.html';
    if (rel.includes('..') || rel.includes('\\')) return send(res, 404, { code: 'NOT_FOUND' });
    const file = path.join(PUBLIC_DIR, ...rel.split('/').filter(Boolean));
    if (!path.resolve(file).startsWith(path.resolve(PUBLIC_DIR) + path.sep)) {
      return send(res, 404, { code: 'NOT_FOUND' });
    }
    let stat = null;
    try {
      stat = fs.statSync(file);
    } catch {
      stat = null;
    }
    if (!stat || !stat.isFile()) return send(res, 404, { code: 'NOT_FOUND' });
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Content-Security-Policy': CSP,
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(fs.readFileSync(file));
  };

  const route = async (req, res) => {
    const url = new URL(req.url, 'http://relay.local');
    const p = url.pathname;
    const m = req.method;
    let x;

    if (m === 'GET' && p === '/health') return send(res, 200, { ok: true, version: VERSION });

    if (m === 'POST' && p === '/agent/pair-code') {
      requireAgent(req);
      const code = makeCode();
      const expiresAt = now() + PAIR_TTL;
      const list = loadPairing();
      list.push({ codeHash: sha256(code), expiresAt, used: false });
      writeJson(F.pairing, list);
      return send(res, 200, { code, expiresAt });
    }

    if (m === 'POST' && p === '/pair') {
      const ip = clientIp(req);
      if (!hit(`pair-ip:${ip}`, 5, MIN) || !hit('pair-all', 30, MIN)) throw new HttpError(429, 'RATE_LIMITED');
      const b = await jsonBody(req);
      const code = typeof b.code === 'string' ? b.code.trim().toUpperCase() : '';
      const deviceId = typeof b.deviceId === 'string' ? b.deviceId : '';
      const deviceName = typeof b.deviceName === 'string' ? b.deviceName.slice(0, 64) : '';
      if (!deviceId || deviceId.length > 64) throw new HttpError(400, 'BAD_REQUEST');
      const pairs = loadPairing();
      const entry = pairs.find((e) => !e.used && safeEq(e.codeHash, sha256(code)));
      if (!entry) {
        writeJson(F.pairing, pairs);
        audit('pair', { ok: false, code: short(code) });
        throw new HttpError(400, 'BAD_CODE');
      }
      entry.used = true;
      writeJson(F.pairing, pairs);
      const sessions = loadSessions().filter((s) => {
        if (s.deviceId !== deviceId) return true;
        audit('revoke', { id: short(s.id), dev: short(deviceId), by: 'repair' });
        return false;
      });
      const t = now();
      const hard = t + HARD_TTL;
      const token = newToken();
      const s = {
        id: newId(),
        deviceId,
        deviceName,
        tokenHash: sha256(token),
        createdAt: t,
        expiresAt: Math.min(t + SESSION_TTL, hard),
        hardExpiresAt: hard,
        lastSeenAt: t,
      };
      sessions.push(s);
      saveSessions(sessions);
      audit('pair', { ok: true, id: short(s.id), dev: short(deviceId) });
      return send(res, 200, { sessionToken: token, expiresAt: s.expiresAt, hardExpiresAt: hard });
    }

    if (m === 'POST' && p === '/session/refresh') {
      const { list, s } = requirePhone(req);
      const t = now();
      if (s.expiresAt - t >= REFRESH_WINDOW) {
        return send(res, 200, {
          sessionToken: null,
          refreshed: false,
          expiresAt: s.expiresAt,
          hardExpiresAt: s.hardExpiresAt,
        });
      }
      const token = newToken();
      s.tokenHash = sha256(token);
      s.expiresAt = Math.min(t + SESSION_TTL, s.hardExpiresAt);
      saveSessions(list);
      return send(res, 200, {
        sessionToken: token,
        refreshed: true,
        expiresAt: s.expiresAt,
        hardExpiresAt: s.hardExpiresAt,
      });
    }

    if (m === 'GET' && p === '/agent/sessions') {
      requireAgent(req);
      return send(res, 200, { sessions: loadSessions().map(({ tokenHash, ...rest }) => rest) });
    }

    x = p.match(/^\/agent\/sessions\/([\w-]+)$/);
    if (m === 'DELETE' && x) {
      requireAgent(req);
      const list = loadSessions();
      const i = list.findIndex((s) => s.id === x[1]);
      if (i < 0) return send(res, 404, { code: 'NOT_FOUND' });
      const [gone] = list.splice(i, 1);
      saveSessions(list);
      audit('revoke', { id: short(gone.id), dev: short(gone.deviceId), by: 'pc' });
      return send(res, 200, { ok: true });
    }

    if (m === 'PUT' && p === '/agent/status') {
      requireAgent(req);
      const env = envelope(await jsonBody(req));
      writeJson(F.status, { agentSeenAt: now(), envelope: env });
      audit('write', { kind: 'status', dev: 'pc', size: Buffer.byteLength(env.blob) });
      return send(res, 200, { ok: true });
    }

    if (m === 'GET' && p === '/status') {
      requirePhone(req);
      return send(res, 200, readJson(F.status, { agentSeenAt: null, envelope: null }));
    }

    if (m === 'POST' && p === '/inbox') {
      const { s } = requirePhone(req);
      const env = envelope(await jsonBody(req));
      const id = nextKey();
      writeJson(path.join(F.inbox, `${id}.json`), { id, ...env });
      audit('write', { kind: 'inbox', dev: short(s.deviceId), size: Buffer.byteLength(env.blob) });
      bus.emit('inbox');
      return send(res, 200, { id });
    }

    if (m === 'GET' && p === '/agent/inbox') {
      requireAgent(req);
      const items = await longPoll('inbox', waitOf(url), () => listDir(F.inbox));
      return send(res, 200, { items });
    }

    if (m === 'POST' && p === '/agent/inbox/ack') {
      requireAgent(req);
      const ids = (await jsonBody(req)).ids;
      for (const id of Array.isArray(ids) ? ids : []) {
        if (SAFE_ID.test(String(id))) fs.rmSync(path.join(F.inbox, `${id}.json`), { force: true });
      }
      return send(res, 200, { ok: true });
    }

    if (m === 'POST' && p === '/agent/outbox') {
      requireAgent(req);
      const env = envelope(await jsonBody(req));
      pruneOutbox();
      const id = nextKey();
      writeJson(path.join(F.outbox, `${id}.json`), { id, ...env });
      audit('write', { kind: 'outbox', dev: 'pc', size: Buffer.byteLength(env.blob) });
      bus.emit('outbox');
      return send(res, 200, { id });
    }

    if (m === 'GET' && p === '/outbox') {
      requirePhone(req);
      const after = url.searchParams.get('after') || '';
      const items = await longPoll('outbox', waitOf(url), () =>
        listDir(F.outbox).filter((i) => i.id > after),
      );
      return send(res, 200, { items });
    }

    if (p === '/notes' && (m === 'GET' || m === 'POST')) {
      const who = requireAny(req);
      if (m === 'GET') return send(res, 200, { items: readNotes() });
      const env = envelope(await jsonBody(req));
      const list = readNotes();
      const id = nextKey();
      list.push({ id, ...env });
      writeNotes(list);
      audit('write', {
        kind: 'note',
        dev: who === 'agent' ? 'pc' : short(who.s.deviceId),
        size: Buffer.byteLength(env.blob),
      });
      return send(res, 200, { id });
    }

    x = p.match(/^\/agent\/notes\/([\w-]+)$/);
    if (m === 'DELETE' && x) {
      requireAgent(req);
      const list = readNotes();
      const rest = list.filter((n) => n.id !== x[1]);
      if (rest.length === list.length) return send(res, 404, { code: 'NOT_FOUND' });
      writeNotes(rest);
      audit('write', { kind: 'note-del', dev: 'pc', id: short(x[1]) });
      return send(res, 200, { ok: true });
    }

    if (m === 'GET') return serveStatic(res, p);
    throw new HttpError(404, 'NOT_FOUND');
  };

  return http.createServer(async (req, res) => {
    try {
      await route(req, res);
    } catch (e) {
      if (e instanceof HttpError) return fail(req, res, e.status, e.code);
      if (!res.headersSent) send(res, 500, { code: 'INTERNAL' });
    }
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const agentToken = process.env.AGENT_TOKEN;
  if (!agentToken) {
    console.error('AGENT_TOKEN is required');
    process.exit(1);
  }
  const port = Number(process.env.PORT || 8430);
  const server = createRelay({
    dataDir: process.env.DATA_DIR || '/var/lib/la-relay',
    agentToken,
    trustedProxy: process.env.TRUSTED_PROXY || undefined,
  });
  server.listen(port, () => {
    console.log(`local-agent relay ${VERSION} on :${port}${process.env.PUBLIC_URL ? ` (${process.env.PUBLIC_URL})` : ''}`);
  });
}
