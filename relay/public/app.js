import { b64u, importKey, seal, open as openEnvelope } from './crypto.js';

const SESSION_KEY = 'la-phone-session';
const CURSOR_KEY = 'la-outbox-after';
const FEED_KEY = 'la-feed';
const DAY = 24 * 3600 * 1000;
const REFRESH_LEFT_MS = 7 * DAY;
const SEEN_TTL_MS = 7 * DAY;
const REPLAY_MAX_AGE_MS = 10 * 60 * 1000;
const REPLAY_FUTURE_MS = 2 * 60 * 1000;
const STATUS_EVERY_MS = 15 * 1000;
const OFFLINE_AFTER_MS = 45 * 1000;
const MAX_PLAIN_BYTES = 5000;
const MAX_FEED = 50;

const DICT = {
  ru: {
    tabStatus: 'Статус', tabTask: 'Задание', tabAttention: 'Внимание', tabNotes: 'Заметки',
    pairingTitle: 'Подключение',
    pairingHint: 'Откройте ссылку с компьютера (Local Agent → Телефон → «Подключить телефон»).',
    phoneName: 'Телефон', invalidCode: 'Код недействителен или уже использован. Создайте новый на компьютере.',
    pcOnline: 'ПК на связи', pcOffline: 'ПК не в сети с {time}', pcUnknown: 'Связь с ПК ещё не установлена',
    mode: 'Режим прав', chats: 'Чаты', workers: 'Исполнители', noItems: 'Нет данных',
    chatNew: 'Новый чат', chatPhone: '📱 Телефон', chatLabel: 'Куда', taskLabel: 'Задание',
    send: 'Отправить', taskSent: 'Отправлено.', feed: 'Ответы', noReplies: 'Ответов пока нет.',
    reply: 'Ответ', notice: 'Статус',
    ask: 'Вопрос', approve: 'Команда', morning: 'Утренний пункт',
    approveNote: 'Это нельзя подтвердить на телефоне или планшете. Подтвердите на компьютере',
    answerSent: 'Ответ отправлен.', answerPlaceholder: 'Ваш ответ', noAttention: 'Ничего не ждёт ответа.',
    noteText: 'Текст заметки', add: 'Добавить', noNotes: 'Заметок пока нет.', noteAdded: 'Заметка добавлена.',
    phone: 'телефон', pc: 'ПК',
    sessionExpired: 'Сессия истекла, подключите телефон заново на компьютере.',
    sendFailed: 'Не удалось отправить. Попробуйте позже.', tooLong: 'Текст слишком длинный.',
    empty: 'Введите текст.',
  },
  en: {
    tabStatus: 'Status', tabTask: 'Task', tabAttention: 'Attention', tabNotes: 'Notes',
    pairingTitle: 'Pairing',
    pairingHint: 'Open the link from your computer (Local Agent → Phone → "Connect phone").',
    phoneName: 'Phone', invalidCode: 'The code is invalid or already used. Create a new one on the computer.',
    pcOnline: 'PC online', pcOffline: 'PC offline since {time}', pcUnknown: 'No connection to the PC yet',
    mode: 'Permission mode', chats: 'Chats', workers: 'Workers', noItems: 'No data',
    chatNew: 'New chat', chatPhone: '📱 Phone', chatLabel: 'Where', taskLabel: 'Task',
    send: 'Send', taskSent: 'Sent.', feed: 'Replies', noReplies: 'No replies yet.',
    reply: 'Reply', notice: 'Status',
    ask: 'Question', approve: 'Command', morning: 'Morning item',
    approveNote: 'This cannot be confirmed on a phone or tablet. Confirm on the computer',
    answerSent: 'Answer sent.', answerPlaceholder: 'Your answer', noAttention: 'Nothing is waiting for an answer.',
    noteText: 'Note text', add: 'Add', noNotes: 'No notes yet.', noteAdded: 'Note added.',
    phone: 'phone', pc: 'PC',
    sessionExpired: 'Session expired, connect the phone again on the computer.',
    sendFailed: 'Could not send. Try again later.', tooLong: 'Text is too long.',
    empty: 'Enter some text.',
  },
};

const LANG = (navigator.language || 'en').toLowerCase().startsWith('ru') ? 'ru' : 'en';
const t = (key, vars = {}) => {
  let s = DICT[LANG][key] ?? DICT.en[key] ?? key;
  for (const [k, v] of Object.entries(vars)) s = s.replace(`{${k}}`, v);
  return s;
};

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const toMs = (v) => (typeof v === 'number' ? v : Date.parse(v));
const fmtTime = (ms) => (Number.isFinite(ms) && ms > 0
  ? new Date(ms).toLocaleTimeString(LANG === 'ru' ? 'ru-RU' : 'en-GB', { hour: '2-digit', minute: '2-digit' })
  : '');
const utf8Len = (s) => new TextEncoder().encode(s).length;
const safeClass = (v) => String(v ?? 'idle').replace(/[^a-z0-9_-]/gi, '');

// Текст только через textContent/createTextNode, никакого innerHTML.
function el(tag, props, ...kids) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === undefined || v === null) continue;
    if (k === 'on') for (const [ev, fn] of Object.entries(v)) node.addEventListener(ev, fn);
    else if (k === 'class') node.className = v;
    else node.setAttribute(k, v);
  }
  for (const kid of kids.flat()) {
    if (kid === undefined || kid === null || kid === false) continue;
    node.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return node;
}

const state = {
  screen: 'status',
  expired: false,
  status: null,
  agentSeenAt: 0,
  feed: loadFeed(),
  notes: [],
  attSig: null,
  keyCache: null,
  loopsStarted: false,
};

class SessionExpired extends Error {}

// ---- сессия -------------------------------------------------------------

const loadSession = () => {
  try { return JSON.parse(localStorage.getItem(SESSION_KEY) || 'null'); } catch { return null; }
};
const saveSession = (s) => localStorage.setItem(SESSION_KEY, JSON.stringify(s));

function loadFeed() {
  try {
    const arr = JSON.parse(localStorage.getItem(FEED_KEY) || '[]');
    return Array.isArray(arr) ? arr.slice(0, MAX_FEED) : [];
  } catch { return []; }
}

function saveFeed() {
  localStorage.setItem(FEED_KEY, JSON.stringify(state.feed.slice(0, MAX_FEED)));
}

function clearSession() {
  localStorage.removeItem(SESSION_KEY);
  localStorage.removeItem(CURSOR_KEY);
  localStorage.removeItem(FEED_KEY);
  state.feed = [];
  state.keyCache = null;
}

function getKey() {
  if (!state.keyCache) {
    state.keyCache = importKey(b64u.decode(loadSession().k)).catch((e) => {
      state.keyCache = null;
      throw e;
    });
  }
  return state.keyCache;
}

function onExpired() {
  clearSession();
  state.expired = true;
  render();
}

async function api(path, opts = {}) {
  const s = loadSession();
  const headers = {};
  if (s) headers.Authorization = `Bearer ${s.token}`;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(path, {
    method: opts.method || 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    cache: 'no-store',
  });
  let data = null;
  try { data = await res.json(); } catch { /* пустой ответ */ }
  if (res.status === 401 && (data?.code === 'SESSION_EXPIRED' || data?.code === 'UNAUTHORIZED')) {
    throw new SessionExpired();
  }
  if (!res.ok) {
    const err = new Error(data?.code || `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

// Ошибки отправки/сети: сессия → экран «истекла», иначе короткое сообщение.
function handleError(err) {
  if (err instanceof SessionExpired) { onExpired(); return; }
  setMsg(t(err.message === 'TOO_LONG' ? 'tooLong' : 'sendFailed'));
}

const guard = (p) => p.catch((e) => { if (e instanceof SessionExpired) onExpired(); });

function setMsg(text) {
  const m = $('msg');
  m.textContent = text || '';
  m.classList.toggle('hidden', !text);
}

// Продление в фоне: только если осталось меньше 7 дней.
async function maybeRefresh() {
  const s = loadSession();
  if (!s || toMs(s.expiresAt) - Date.now() >= REFRESH_LEFT_MS) return;
  const d = await api('/session/refresh', { method: 'POST' });
  if (!d.sessionToken) return; // сервер не продлил: старый токен остаётся действительным
  saveSession({ ...loadSession(), token: d.sessionToken, expiresAt: d.expiresAt, hardExpiresAt: d.hardExpiresAt });
}

// Спаривание из #pair=..&k=..&n=.. ; фрагмент стирается сразу.
async function pairFromHash() {
  const params = new URLSearchParams(location.hash.slice(1));
  history.replaceState(null, '', location.pathname + location.search);
  const code = params.get('pair');
  const k = params.get('k');
  if (!code || !k) return false;
  try {
    await importKey(b64u.decode(k));
    const deviceId = b64u.encode(crypto.getRandomValues(new Uint8Array(16)));
    const res = await fetch('/pair', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, deviceId, deviceName: t('phoneName') }),
      cache: 'no-store',
    });
    if (!res.ok) { setMsg(t('invalidCode')); return false; }
    const d = await res.json();
    saveSession({
      token: d.sessionToken,
      deviceId,
      k,
      pcName: (params.get('n') || '').slice(0, 64),
      expiresAt: d.expiresAt,
      hardExpiresAt: d.hardExpiresAt,
      seen: {},
    });
    state.keyCache = null;
    return true;
  } catch {
    setMsg(t('invalidCode'));
    return false;
  }
}

// ---- шифрование конвертов ----------------------------------------------

async function openTyped(env, type) {
  if (!env || env.type !== type) throw new Error('bad envelope type');
  return openEnvelope(await getKey(), env);
}

async function sendInbox(payloadObj) {
  const s = loadSession();
  if (utf8Len(JSON.stringify(payloadObj)) > MAX_PLAIN_BYTES) throw new Error('TOO_LONG');
  const env = await seal(await getKey(), { type: 'inbox', deviceId: s.deviceId, payloadObj });
  await api('/inbox', { method: 'POST', body: env });
}

// ---- опрос -------------------------------------------------------------

async function pollStatus() {
  if (!loadSession() || state.expired) return;
  try {
    const d = await api('/status');
    state.agentSeenAt = toMs(d.agentSeenAt) || 0;
    state.status = d.envelope ? await openTyped(d.envelope, 'status') : null;
  } catch (e) {
    if (e instanceof SessionExpired) { onExpired(); return; }
  }
  renderStatus();
  renderTaskChat();
  renderAttention();
}

// Список обработанных msgId хранится 7 дней.
function pruneSeen(now) {
  const s = loadSession();
  if (!s) return {};
  for (const id of Object.keys(s.seen || {})) {
    if (now - s.seen[id] > SEEN_TTL_MS) delete s.seen[id];
  }
  saveSession(s);
  return s.seen || {};
}

// Replay-защита: msgId уже виден → пропуск; ts старше 10 мин или из будущего → пропуск.
async function handleOutbox(item) {
  if (!loadSession() || item.type !== 'outbox') return;
  const now = Date.now();
  if (item.ts === undefined || now - item.ts > REPLAY_MAX_AGE_MS || item.ts - now > REPLAY_FUTURE_MS) return;
  if (pruneSeen(now)[item.msgId]) return;
  let msg;
  try { msg = await openEnvelope(await getKey(), item); } catch { return; }
  const cur = loadSession();
  if (!cur) return;
  cur.seen[item.msgId] = now;
  saveSession(cur);
  if (msg && (msg.type === 'reply' || msg.type === 'notice')) {
    state.feed.unshift({ kind: msg.type, text: String(msg.text ?? ''), at: toMs(msg.at) });
    state.feed.length = Math.min(state.feed.length, MAX_FEED);
    saveFeed();
  }
}

async function outboxLoop() {
  let fails = 0;
  while (loadSession() && !state.expired) {
    try {
      const after = localStorage.getItem(CURSOR_KEY) || '0';
      const d = await api(`/outbox?after=${encodeURIComponent(after)}&wait=25`);
      fails = 0;
      for (const item of d.items || []) {
        await handleOutbox(item);
        if (item.id !== undefined) localStorage.setItem(CURSOR_KEY, String(item.id));
      }
      if (d.items?.length) renderFeed();
    } catch (e) {
      if (e instanceof SessionExpired) { onExpired(); return; }
      fails += 1;
      await sleep(Math.min(60000, 2000 * 2 ** Math.min(fails, 5)));
    }
  }
}

async function loadNotes() {
  if (!loadSession() || state.expired) return;
  try {
    const d = await api('/notes');
    const out = [];
    for (const item of d.items || []) {
      if (item.type !== 'note') continue;
      try {
        const n = await openEnvelope(await getKey(), item);
        out.push({ text: String(n.text ?? ''), at: toMs(n.at), from: n.from === 'pc' ? 'pc' : 'phone' });
      } catch { /* битая запись пропускается */ }
    }
    state.notes = out;
    renderNotes();
  } catch (e) {
    if (e instanceof SessionExpired) onExpired();
    else setMsg(t('sendFailed'));
  }
}

// ---- рендер ------------------------------------------------------------

function dotRow(stateName, title) {
  return el('li', { class: 'row' },
    el('span', { class: `dot dot-${safeClass(stateName)}` }),
    el('span', {}, String(title ?? '')));
}

const listOrEmpty = (arr, fn) => (Array.isArray(arr) && arr.length
  ? arr.map(fn)
  : [el('li', { class: 'note' }, t('noItems'))]);

function renderStatus() {
  const st = state.status;
  const seen = state.agentSeenAt;
  const online = seen > 0 && Date.now() - seen <= OFFLINE_AFTER_MS;
  const conn = $('st-conn');
  conn.textContent = seen > 0
    ? (online ? t('pcOnline') : t('pcOffline', { time: fmtTime(seen) }))
    : t('pcUnknown');
  conn.className = online ? 'ok' : 'bad';
  $('st-mode').textContent = st ? `${t('mode')}: ${st.mode ?? '—'}` : '';
  $('st-chats').replaceChildren(...listOrEmpty(st?.chats, (c) => dotRow(c.state, c.title)));
  $('st-workers').replaceChildren(...listOrEmpty(st?.workers, (w) => dotRow(w.state, w.title)));
}

// Задание идёт только в чат «Телефон» (phoneChatId из статуса) или в новый (null).
function renderTaskChat() {
  const sel = $('task-chat');
  const phoneId = state.status?.phoneChatId ? String(state.status.phoneChatId) : null;
  const prev = sel.value;
  const opts = [el('option', { value: '' }, t('chatNew'))];
  if (phoneId) opts.push(el('option', { value: phoneId }, t('chatPhone')));
  sel.replaceChildren(...opts);
  sel.value = phoneId && prev === phoneId ? phoneId : '';
}

function renderFeed() {
  const list = $('feed');
  if (!state.feed.length) {
    list.replaceChildren(el('li', { class: 'note' }, t('noReplies')));
    return;
  }
  list.replaceChildren(...state.feed.map((m) => el('li', { class: 'card' },
    el('p', { class: 'note' }, `${t(m.kind)} · ${fmtTime(m.at)}`),
    el('p', {}, m.text))));
}

function renderNotes() {
  const list = $('notes');
  if (!state.notes.length) {
    list.replaceChildren(el('li', { class: 'note' }, t('noNotes')));
    return;
  }
  list.replaceChildren(...state.notes.map((n) => el('li', { class: 'card' },
    el('p', { class: 'note' }, `${t(n.from)} · ${fmtTime(n.at)}`),
    el('p', {}, n.text))));
}

async function answer(item, value) {
  try {
    await sendInbox({ v: 1, type: 'answer', askId: item.id, value });
    setMsg(t('answerSent'));
  } catch (err) {
    handleError(err);
  }
}

// ask — кнопки или текст; approve и morning — только текст и пометка, без кнопок.
function attentionCard(item) {
  const text = String(item.text ?? '');
  if (item.kind === 'ask' && item.phoneAllowed !== false) {
    const card = el('li', { class: 'card' }, el('p', {}, `${t('ask')}: `, text));
    if (Array.isArray(item.options) && item.options.length) {
      card.append(el('div', { class: 'options' },
        ...item.options.map((o) => el('button', {
          type: 'button',
          on: { click: () => answer(item, String(o)) },
        }, String(o)))));
    } else {
      const input = el('input', { type: 'text', maxlength: '500', placeholder: t('answerPlaceholder') });
      const btn = el('button', {
        type: 'button',
        on: {
          click: () => {
            const v = input.value.trim();
            if (v) answer(item, v);
          },
        },
      }, t('send'));
      card.append(el('div', { class: 'row' }, input, btn));
    }
    return card;
  }
  const label = item.kind === 'morning' ? t('morning') : t('approve');
  return el('li', { class: 'card' },
    el('p', {}, `${label}: `, text),
    el('p', { class: 'note' }, t('approveNote')));
}

function renderAttention() {
  const items = state.status?.attention || [];
  const sig = JSON.stringify(items);
  if (sig === state.attSig) return; // не перерисовываем, чтобы не стирать вводимый текст
  state.attSig = sig;
  const list = $('attention');
  if (!items.length) {
    list.replaceChildren(el('li', { class: 'note' }, t('noAttention')));
    return;
  }
  list.replaceChildren(...items.map(attentionCard));
}

function applyScreen() {
  document.querySelectorAll('.screen').forEach((s) => {
    s.classList.toggle('hidden', s.id !== `s-${state.screen}`);
  });
  document.querySelectorAll('#nav button').forEach((b) => {
    b.setAttribute('aria-selected', String(b.dataset.screen === state.screen));
  });
}

function openScreen(name) {
  state.screen = name;
  applyScreen();
  if (name === 'notes') guard(loadNotes());
}

function render() {
  const session = loadSession();
  const paired = Boolean(session) && !state.expired;
  $('pairing').classList.toggle('hidden', paired || state.expired);
  $('expired').classList.toggle('hidden', !state.expired);
  $('nav').classList.toggle('hidden', !paired);
  if (!paired) {
    document.querySelectorAll('.screen').forEach((s) => s.classList.add('hidden'));
    return;
  }
  $('title').textContent = `Local Agent${session.pcName ? ` · ${session.pcName}` : ''}`;
  applyScreen();
  renderStatus();
  renderTaskChat();
  renderFeed();
  renderAttention();
  renderNotes();
}

// ---- обработчики форм --------------------------------------------------

async function onTaskSubmit(e) {
  e.preventDefault();
  const text = $('task-text').value.trim();
  if (!text) { setMsg(t('empty')); return; }
  const phoneId = state.status?.phoneChatId ? String(state.status.phoneChatId) : null;
  const picked = $('task-chat').value;
  const chatId = phoneId && picked === phoneId ? phoneId : null;
  try {
    await sendInbox({ v: 1, type: 'task', chatId, text });
    $('task-text').value = '';
    setMsg(t('taskSent'));
  } catch (err) {
    handleError(err);
  }
}

async function onNoteSubmit(e) {
  e.preventDefault();
  const text = $('note-text').value.trim();
  if (!text) { setMsg(t('empty')); return; }
  if (text.length > 2000) { setMsg(t('tooLong')); return; }
  try {
    const s = loadSession();
    const env = await seal(await getKey(), {
      type: 'note',
      deviceId: s.deviceId,
      payloadObj: { v: 1, text, at: Date.now(), from: 'phone' },
    });
    await api('/notes', { method: 'POST', body: env });
    $('note-text').value = '';
    setMsg(t('noteAdded'));
    await loadNotes();
  } catch (err) {
    handleError(err);
  }
}

function bindUi() {
  document.querySelectorAll('#nav button').forEach((b) => {
    b.addEventListener('click', () => openScreen(b.dataset.screen));
  });
  $('task-form').addEventListener('submit', onTaskSubmit);
  $('note-form').addEventListener('submit', onNoteSubmit);
}

function startLoops() {
  if (state.loopsStarted) return;
  state.loopsStarted = true;
  pollStatus();
  setInterval(pollStatus, STATUS_EVERY_MS);
  setInterval(renderStatus, 5000); // обновляет «не в сети» без нового запроса
  guard(maybeRefresh());
  setInterval(() => guard(maybeRefresh()), 60 * 60 * 1000);
  outboxLoop();
}

async function main() {
  document.documentElement.lang = LANG;
  document.querySelectorAll('[data-i18n]').forEach((n) => { n.textContent = t(n.dataset.i18n); });
  $('expired-text').textContent = t('sessionExpired');
  bindUi();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});

  if (location.hash.startsWith('#pair=')) {
    const paired = await pairFromHash();
    if (paired) {
      location.reload(); // чистый запуск с сохранённой сессией
      return;
    }
  }
  if (loadSession()) startLoops();
  render();
}

main();
