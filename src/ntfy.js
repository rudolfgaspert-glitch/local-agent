// Отправка в ntfy. Пустая тема = ntfy выключен (не ошибка).

// Заголовки HTTP только ASCII; для кириллицы и эмодзи ntfy понимает RFC 2047.
export function encodeHeader(s) {
  const v = String(s ?? '').replace(/[\r\n]+/g, ' ')
  // eslint-disable-next-line no-control-regex
  if (/^[\x20-\x7e]*$/.test(v)) return v
  return '=?UTF-8?B?' + Buffer.from(v, 'utf8').toString('base64') + '?='
}

export async function sendNtfy({ url, topic, token, title, body, priority, tags } = {}, fetchImpl = fetch) {
  const tp = String(topic ?? '').trim()
  if (!tp) return { skipped: true, reason: 'topic' }
  const base = String(url ?? '').trim().replace(/\/+$/, '')
  if (!base) return { skipped: true, reason: 'url' }
  const headers = {}
  if (title) headers.Title = encodeHeader(title)
  if (priority) headers.Priority = String(priority)
  if (tags && tags.length) headers.Tags = (Array.isArray(tags) ? tags : [tags]).join(',')
  if (token) headers.Authorization = 'Bearer ' + token
  try {
    const res = await fetchImpl(`${base}/${encodeURIComponent(tp)}`, {
      method: 'POST',
      headers,
      body: String(body ?? ''),
      signal: AbortSignal.timeout(10000)
    })
    if (!res.ok) return { ok: false, status: res.status, error: 'HTTP ' + res.status }
    return { ok: true, status: res.status }
  } catch (e) {
    return { ok: false, error: String(e?.message || e) }
  }
}

// Первая попытка сразу (результат возвращается), повторы через 1 и 5 минут в фоне.
// onGiveUp(lastResult) — после последней неудачи (запись в журнал).
export async function sendNtfyWithRetry(params, { fetchImpl = fetch, setTimer = setTimeout, delaysMs = [60000, 300000], onGiveUp, onRetryResult } = {}) {
  const first = await sendNtfy(params, fetchImpl)
  if (first.ok || first.skipped) return first
  const attempt = (i, last) => {
    if (i >= delaysMs.length) { try { onGiveUp?.(last) } catch { /* ignore */ } return }
    const h = setTimer(async () => {
      const r = await sendNtfy(params, fetchImpl)
      try { onRetryResult?.(r, i) } catch { /* ignore */ }
      if (r.ok || r.skipped) return
      attempt(i + 1, r)
    }, delaysMs[i])
    h?.unref?.()
  }
  attempt(0, first)
  return first
}
