// Дежурство: чистая логика без gui (разбор WATCH.md, фаза А, подтверждение, тревоги, сводка, состояние).
// Всё внешнее (exec, часы, файлы-утверждения) передаётся параметрами.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { redactSecrets } from './secrets.js'

export const DEFAULT_CFG = {
  dutyConfirmTicks: 2,
  dutyConfirmCrit: 2,
  dutyCritRecheckSec: 60,
  dutyMaxAlertsPerHour: 20,
  dutyNightHours: '23:00-07:00',
  dutyDigestTime: '09:00'
}
const cv = (cfg, key) => (cfg && cfg[key] !== undefined && cfg[key] !== null ? cfg[key] : DEFAULT_CFG[key])

const KINDS = new Set(['ping', 'port', 'http', 'ssh', 'ps'])
const HOUR = 3600 * 1000
const MIN = 60 * 1000
export const TEMPLATE_MARK = '<!-- шаблон -->'

// ---------- разбор WATCH.md ----------

function splitQuoteAware(s, sep) {
  const parts = []
  let cur = ''
  let q = null
  const closeOf = { '"': '"', '“': '”', '«': '»', '”': '”' }
  for (const ch of s) {
    if (q) {
      cur += ch
      if (ch === q) q = null
    } else if (closeOf[ch]) {
      q = closeOf[ch]
      cur += ch
    } else if (ch === sep) {
      parts.push(cur)
      cur = ''
    } else cur += ch
  }
  parts.push(cur)
  return parts
}

export function parseNorm(text) {
  const conds = []
  for (const raw of splitQuoteAware(String(text || ''), ',')) {
    const p = raw.trim()
    if (!p) continue
    let m
    if (/^открыт$/i.test(p)) conds.push({ t: 'open' })
    else if ((m = p.match(/^потери\s+(\d+)\s*%?$/i))) conds.push({ t: 'loss', n: Number(m[1]) })
    else if ((m = p.match(/^(?:≤|<=)\s*(\d+)\s*мс$/i))) conds.push({ t: 'ms', n: Number(m[1]) })
    else if ((m = p.match(/^код выхода\s+(\d+)$/i))) conds.push({ t: 'exit', n: Number(m[1]) })
    else if ((m = p.match(/^(?:код\s+)?(\d{3})$/i))) conds.push({ t: 'code', n: Number(m[1]) })
    else if ((m = p.match(/^число строк\s*(?:≤|<=)\s*(\d+)$/i))) conds.push({ t: 'lines', n: Number(m[1]) })
    else if ((m = p.match(/^не содержит\s+["“«](.*)["”»]$/i))) conds.push({ t: 'notcontains', s: m[1] })
    else if ((m = p.match(/^содержит\s+["“«](.*)["”»]$/i))) conds.push({ t: 'contains', s: m[1] })
    else return null
  }
  return conds.length ? { conds } : null
}

const AD_CMD = /\b(Get-AD\w*|repadmin|dcdiag|nltest)\b/i

export function parseWatch(text) {
  const src = String(text || '').replace(/^﻿/, '')
  const lines = src.split(/\r?\n/)
  const out = { intervalMin: null, checks: [], obs: [], errors: [], isTemplate: src.includes(TEMPLATE_MARK) }
  const seen = new Set()
  let inChecks = false
  let section = ''
  let headerSkipped = false
  lines.forEach((line, i) => {
    const ln = i + 1
    const trimmed = line.trim()
    if (inChecks) {
      if (/^```/.test(trimmed)) { inChecks = false; return }
      if (!trimmed || trimmed.startsWith('#')) return
      if (!headerSkipped && /^id\s*\|/i.test(trimmed)) { headerSkipped = true; return }
      headerSkipped = true
      parseCheckLine(trimmed, ln, out, seen)
      return
    }
    if (/^```checks\b/i.test(trimmed)) { inChecks = true; headerSkipped = false; return }
    let m
    if ((m = trimmed.match(/^Интервал:\s*(\d+)\s*мин/i))) { out.intervalMin = Number(m[1]); return }
    if ((m = trimmed.match(/^##\s+(.*)$/))) { section = m[1].trim(); return }
    if (/^[-*]\s+/.test(trimmed) && /^(что смотреть глазами|ad)(\s|$)/i.test(section)) {
      const t = trimmed.replace(/^[-*]\s+/, '').trim()
      if (!t) return
      const id = 'obs-' + (out.obs.length + 1)
      out.obs.push({ id, text: t, isAd: /^ad\b/i.test(section) || /^ad\s*[:\-—]/i.test(t) })
    }
  })
  return out
}

function parseCheckLine(line, ln, out, seen) {
  const cols = line.split('|').map((c) => c.trim())
  if (cols.length < 4) { out.errors.push({ line: ln, msg: 'ожидается: id | вид | цель | норма | важность' }); return }
  const [id, kindRaw, target, normText, sevRaw] = cols
  const kind = kindRaw.toLowerCase()
  if (!/^[\w.\-]+$/.test(id)) { out.errors.push({ line: ln, msg: 'некорректный id' }); return }
  if (seen.has(id)) { out.errors.push({ line: ln, msg: 'повтор id ' + id }); return }
  if (!KINDS.has(kind)) { out.errors.push({ line: ln, msg: 'неизвестный вид ' + kindRaw }); return }
  const severity = (sevRaw || 'warn').toLowerCase()
  if (severity !== 'crit' && severity !== 'warn') { out.errors.push({ line: ln, msg: 'важность: crit или warn' }); return }
  const norm = parseNorm(normText)
  if (!norm) { out.errors.push({ line: ln, msg: 'не разобрана норма: ' + normText }); return }
  const c = { id, kind, target, host: '', command: '', norm, severity, isAd: false }
  if (kind === 'ssh' || kind === 'ps') {
    const k = target.indexOf('::')
    const host = k < 0 ? '' : target.slice(0, k).trim()
    const command = k < 0 ? '' : target.slice(k + 2).trim()
    if (!host || !command) { out.errors.push({ line: ln, msg: 'цель: хост :: команда' }); return }
    c.host = host
    c.command = command
  } else if (kind === 'port') {
    const k = target.lastIndexOf(':')
    const port = Number(target.slice(k + 1))
    const host = k < 0 ? '' : target.slice(0, k)
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) { out.errors.push({ line: ln, msg: 'цель: хост:порт' }); return }
    c.host = host
    c.port = port
  } else if (kind === 'http') {
    if (!/^https?:\/\/\S+$/i.test(target)) { out.errors.push({ line: ln, msg: 'цель: http(s)-адрес' }); return }
    try { c.host = new URL(target).hostname } catch { out.errors.push({ line: ln, msg: 'некорректный адрес' }); return }
  } else {
    if (!/^[\w.\-:]+$/.test(target)) { out.errors.push({ line: ln, msg: 'некорректный хост' }); return }
    c.host = target
  }
  c.isAd = /^ad-/i.test(id) || AD_CMD.test(c.command)
  seen.add(id)
  out.checks.push(c)
}

// ---------- нормы ----------

export function evalNorm(check, result) {
  const r = result || {}
  if (r.timedOut || r.stopped) return 'unknown'
  const remote = check.kind === 'ssh' || check.kind === 'ps'
  if (r.error && (remote || check.kind === 'ping')) return 'unknown'
  if (remote) {
    if (r.exitCode === null || r.exitCode === undefined || r.killed) return 'unknown'
    if (check.kind === 'ssh' && r.exitCode === 255) return 'unknown'
  }
  let bad = false
  let unknown = false
  const text = String(r.text ?? '')
  for (const c of check.norm?.conds || []) {
    switch (c.t) {
      case 'open': if (r.open !== true) bad = true; break
      case 'loss': if (typeof r.loss !== 'number') unknown = true; else if (r.loss > c.n) bad = true; break
      case 'ms': if (typeof r.ms !== 'number') bad = true; else if (r.ms > c.n) bad = true; break
      case 'code': if (r.code !== c.n) bad = true; break
      case 'exit': if (r.exitCode !== c.n) bad = true; break
      case 'contains': if (!text.toLowerCase().includes(c.s.toLowerCase())) bad = true; break
      case 'notcontains': if (text.toLowerCase().includes(c.s.toLowerCase())) bad = true; break
      case 'lines': if (text.split(/\r?\n/).filter((l) => l.trim()).length > c.n) bad = true; break
      default: unknown = true
    }
  }
  return bad ? 'bad' : unknown ? 'unknown' : 'ok'
}

// ---------- фаза А ----------

export function approvedHash(kind, host, command) {
  return crypto.createHash('sha256').update(`${kind}|${host}|${command}`).digest('hex')
}

function toolFor(check) {
  switch (check.kind) {
    case 'ping': return ['ping', { host: check.host, count: 4 }]
    case 'port': return ['check_port', { host: check.host, port: check.port, timeout_ms: 5000 }]
    case 'http': return ['http_check', { url: check.target, method: 'GET', timeout_ms: 10000 }]
    case 'ssh': return ['ssh', { host: check.host, command: check.command, timeout_sec: 25 }]
    default: return ['remote_ps', { host: check.host, command: check.command }]
  }
}

function measureFrom(check, out) {
  const o = out && typeof out === 'object' ? out : {}
  const err = o.error ? String(o.error) : ''
  switch (check.kind) {
    case 'ping': return { error: err, loss: typeof o.lossPercent === 'number' ? o.lossPercent : undefined, ms: typeof o.avgMs === 'number' ? o.avgMs : undefined }
    case 'port': return { error: err === 'stopped' ? '' : err, stopped: err === 'stopped', open: o.open === true, ms: o.ms }
    case 'http': return { error: err, code: typeof o.status === 'number' ? o.status : undefined, ms: o.ms }
    default: return { error: err, exitCode: o.status, killed: o.killed, text: String(o.stdout ?? o.output ?? o.text ?? '') }
  }
}

function brief(check, m, status) {
  if (m.timedOut) return 'тайм-аут'
  if (m.error && status === 'unknown') return String(m.error).slice(0, 120)
  switch (check.kind) {
    case 'ping': return `потери ${m.loss ?? '?'}%, ${m.ms ?? '?'} мс`
    case 'port': return m.open ? `открыт, ${m.ms ?? '?'} мс` : 'закрыт'
    case 'http': return `код ${m.code ?? 'нет'}, ${m.ms ?? '?'} мс`
    default: return `выход ${m.exitCode ?? '?'}: ` + String(m.text || '').trim().slice(0, 100)
  }
}

export async function runPhaseA(checks, opts = {}) {
  const { exec, isApproved = () => false, isAllowedCmd = () => false, signal, now = Date.now(), cwd } = opts
  const maxPar = opts.maxParallel || 4
  const perMs = opts.perCheckMs || 30000
  const totalMs = opts.totalMs || 120000
  const results = new Array(checks.length)
  const total = new AbortController()
  const totalTimer = setTimeout(() => total.abort(), totalMs)
  const onOuter = () => total.abort()
  if (signal) { if (signal.aborted) total.abort(); else signal.addEventListener('abort', onOuter, { once: true }) }
  const mk = (c, status, m, value) => ({ id: c.id, kind: c.kind, severity: c.severity, isAd: !!c.isAd, status, value, at: now, measure: m })
  let next = 0
  const one = async (c, idx) => {
    if ((c.kind === 'ssh' || c.kind === 'ps') && !isAllowedCmd(c.kind, c.host, c.command) && !isApproved(approvedHash(c.kind, c.host, c.command))) {
      results[idx] = mk(c, 'pending', {}, 'ждёт утверждения')
      return
    }
    if (total.signal.aborted) { results[idx] = mk(c, 'unknown', { timedOut: true }, 'тайм-аут'); return }
    const ac = new AbortController()
    const onTotal = () => ac.abort()
    total.signal.addEventListener('abort', onTotal, { once: true })
    let timer
    let m
    try {
      const [name, args] = toolFor(c)
      const timeout = new Promise((resolve) => { timer = setTimeout(() => { ac.abort(); resolve({ __timeout: true }) }, perMs) })
      const aborted = new Promise((resolve) => ac.signal.addEventListener('abort', () => resolve({ __timeout: true }), { once: true }))
      const track = c.kind === 'ssh' || c.kind === 'ps'
      const call = Promise.resolve(exec(name, args, { cwd, track, signal: ac.signal })).catch((e) => ({ error: String(e?.message || e) }))
      const out = await Promise.race([call, timeout, aborted])
      m = out && out.__timeout ? { timedOut: true } : measureFrom(c, out)
    } catch (e) {
      m = { error: String(e?.message || e), exitCode: null }
    } finally {
      clearTimeout(timer)
      total.signal.removeEventListener('abort', onTotal)
    }
    const status = evalNorm(c, m)
    results[idx] = mk(c, status, m, brief(c, m, status))
  }
  const worker = async () => {
    while (next < checks.length) {
      const idx = next++
      await one(checks[idx], idx)
    }
  }
  try {
    await Promise.all(Array.from({ length: Math.min(maxPar, checks.length) }, worker))
  } finally {
    clearTimeout(totalTimer)
    if (signal) signal.removeEventListener('abort', onOuter)
  }
  return results
}

// ---------- состояние ----------

export function freshState(extra = {}) {
  return {
    version: 1,
    dutyId: extra.dutyId || crypto.randomUUID(),
    dutyChatId: extra.dutyChatId || null,
    periodStart: null,
    lastTickAt: 0,
    lastDigestDate: '',
    checks: {},
    observations: {},
    openAlerts: [],
    alertWindow: [],
    skippedB: 0,
    noReport: 0,
    modelDown: 0,
    deferredCount: 0,
    rejected: [],
    nightQueue: [],
    suppressed: [],
    limitNoticed: false,
    digest: freshDigest(),
    ...(extra.resetReason ? { resetReason: extra.resetReason } : {})
  }
}

function freshDigest() {
  return { ticks: 0, per: {}, opened: [], closed: [], facts: [], deferredNew: 0 }
}

const statePath = (dir) => path.join(dir, '.duty', 'state.json')

export function loadState(dir, extra = {}) {
  const p = statePath(dir)
  let raw
  try { raw = fs.readFileSync(p, 'utf8') } catch { return freshState(extra) }
  try {
    const s = JSON.parse(raw)
    if (!s || typeof s !== 'object' || Array.isArray(s) || s.version !== 1) throw new Error('bad shape')
    return { ...freshState(extra), ...s, digest: { ...freshDigest(), ...(s.digest || {}) } }
  } catch {
    try { fs.renameSync(p, p + '.bad-' + Date.now()) } catch { /* ignore */ }
    return freshState({ ...extra, resetReason: 'состояние дежурства сброшено' })
  }
}

export function saveState(dir, state) {
  const p = statePath(dir)
  fs.mkdirSync(path.dirname(p), { recursive: true })
  const tmp = p + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8')
  fs.renameSync(tmp, p)
}

function redactDeep(v) {
  if (typeof v === 'string') return redactSecrets(v)
  if (Array.isArray(v)) return v.map(redactDeep)
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redactDeep(x)]))
  return v
}

export function appendPeriodLog(dir, entry) {
  const p = path.join(dir, '.duty', 'period.jsonl')
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.appendFileSync(p, JSON.stringify(redactDeep(entry)) + '\n', 'utf8')
}

// ---------- подтверждение и таблица переходов ----------

const clip = (s, n = 300) => redactSecrets(String(s ?? '')).slice(0, n)

function tr(type, a, extra = {}) {
  return { type, id: a.id, kind: a.kind, severity: a.severity, state: a.state, isAd: !!a.isAd, text: clip(a.lastText), ...extra }
}

function openAlert(state, id, kind, severity, st, text, isAd, now) {
  const a = { id, kind, since: now, severity, state: st, lastText: clip(text), isAd: !!isAd, reminders: 0 }
  state.openAlerts.push(a)
  return a
}

function logDigest(state, t, now, since) {
  const d = state.digest || (state.digest = freshDigest())
  if (t.type === 'open' || t.type === 'initial' || t.type === 'escalate') d.opened.push({ id: t.id, ts: now, state: t.state, isAd: t.isAd })
  else if (t.type === 'close' || t.type === 'removed') d.closed.push({ id: t.id, ts: now, minutes: t.minutes ?? 0, isAd: t.isAd })
}

function closeAlert(state, alert, type, now, transitions) {
  const minutes = Math.round((now - alert.since) / MIN)
  state.openAlerts = state.openAlerts.filter((a) => a !== alert)
  const t = tr(type, alert, { minutes })
  transitions.push(t)
  logDigest(state, t, now)
}

export function applyResults(state, results, cfg, now = Date.now(), opts = {}) {
  const transitions = []
  const recheck = []
  state.checks = state.checks || {}
  state.openAlerts = state.openAlerts || []
  const partial = !!opts.partial
  const present = new Set()
  const initials = []
  for (const r of results) {
    present.add(r.id)
    const alertOf = () => state.openAlerts.find((a) => a.kind === 'check' && a.id === r.id)
    let e = state.checks[r.id]
    if (!e) e = state.checks[r.id] = { state: null, since: now, streak: 0, last: null, cand: null, candCount: 0 }
    e.severity = r.severity
    e.kind = r.kind
    e.isAd = !!r.isAd
    e.value = r.value
    e.last = r.status
    if (r.status === 'pending') { e.pending = true; continue }
    e.pending = false
    if (!partial) {
      const d = state.digest || (state.digest = freshDigest())
      const p = d.per[r.id] || (d.per[r.id] = { ok: 0, total: 0 })
      p.total++
      if (r.status === 'ok') p.ok++
    }
    if (r.status === e.state) { e.cand = null; e.candCount = 0; e.streak++; continue }
    if (e.cand === r.status) e.candCount++
    else { e.cand = r.status; e.candCount = 1 }
    const need = Math.max(1, Number(r.severity === 'crit' ? cv(cfg, 'dutyConfirmCrit') : cv(cfg, 'dutyConfirmTicks')) || 1)
    if (e.candCount < need) {
      if (r.severity === 'crit' && e.candCount === 1 && !partial) recheck.push(r.id)
      continue
    }
    // подтверждено
    const prev = e.state
    e.state = r.status
    e.since = now
    e.streak = 1
    e.cand = null
    e.candCount = 0
    const alert = alertOf()
    if (r.status === 'ok') {
      if (alert) closeAlert(state, alert, 'close', now, transitions)
    } else if (!alert) {
      const a = openAlert(state, r.id, 'check', r.severity, r.status, r.value, r.isAd, now)
      if (prev === null) initials.push(a)
      else {
        const t = tr('open', a)
        transitions.push(t)
        logDigest(state, t, now)
      }
    } else if (r.status === 'bad' && alert.state === 'unknown') {
      alert.state = 'bad'
      alert.lastText = clip(r.value)
      const t = tr('escalate', alert)
      transitions.push(t)
      logDigest(state, t, now)
    }
    // bad -> unknown при открытой тревоге: тихо
  }
  for (const a of initials) {
    const t = tr('initial', a)
    transitions.push(t)
    logDigest(state, t, now)
  }
  if (!partial) {
    for (const id of Object.keys(state.checks)) {
      if (present.has(id)) continue
      delete state.checks[id]
      const alert = state.openAlerts.find((a) => a.kind === 'check' && a.id === id)
      if (alert) closeAlert(state, alert, 'removed', now, transitions)
    }
    if (state.digest) state.digest.ticks++
    state.lastTickAt = now
  }
  return { state, transitions, recheck }
}

// Наблюдения модели из duty_report.
export function applyObservations(state, observations, allowedIds, now = Date.now(), adIds = []) {
  const allowed = new Set(allowedIds || [])
  const ad = new Set(adIds || [])
  const transitions = []
  state.observations = state.observations || {}
  const byId = new Map()
  for (const o of observations || []) {
    if (o && allowed.has(o.id) && ['ok', 'warn', 'bad'].includes(o.status)) byId.set(o.id, o)
  }
  for (const id of allowed) {
    const o = byId.get(id)
    const e = state.observations[id] || (state.observations[id] = { cand: null, count: 0 })
    const alert = state.openAlerts.find((a) => a.kind === 'obs' && a.id === id)
    if (!o) { e.cand = null; e.count = 0; continue }
    const cls = o.status === 'ok' ? 'ok' : 'problem'
    e.cand === cls ? e.count++ : (e.cand = cls, e.count = 1)
    e.last = o.status
    if (cls === 'problem') {
      if (alert) { alert.lastText = clip(o.text); alert.state = o.status; e.cand = 'problem'; continue }
      if (e.count >= 2) {
        const a = openAlert(state, id, 'obs', 'warn', o.status, o.text, ad.has(id), now)
        const t = tr('open', a)
        transitions.push(t)
        logDigest(state, t, now)
      }
    } else if (alert && e.count >= 2) {
      closeAlert(state, alert, 'close', now, transitions)
    }
  }
  for (const a of [...state.openAlerts]) {
    if (a.kind === 'obs' && !allowed.has(a.id)) { closeAlert(state, a, 'removed', now, transitions); delete state.observations[a.id] }
  }
  return { state, transitions }
}

// ---------- сообщения ----------

const STATE_WORD = { bad: 'плохо', unknown: 'нет данных', warn: 'внимание' }

function line(t, adSafe) {
  const ad = adSafe && t.isAd
  if (t.type === 'close') return `🟢 ${t.id}: ${ad ? 'в порядке' : `снова в порядке (лежал ${t.minutes} мин)`}`
  if (t.type === 'removed') return `⚪ ${t.id}: замер удалён`
  const icon = t.state === 'unknown' ? '🟡' : '🔴'
  const word = STATE_WORD[t.state] || t.state
  return ad || !t.text ? `${icon} ${t.id}: ${word}` : `${icon} ${t.id}: ${word} — ${t.text}`
}

export function buildAlertMessage(transitions, { adSafe = true } = {}) {
  if (!transitions || !transitions.length) return null
  const crit = transitions.some((t) => t.severity === 'crit' && t.type !== 'close' && t.type !== 'removed')
  const onlyClose = transitions.every((t) => t.type === 'close' || t.type === 'removed')
  const inits = transitions.filter((t) => t.type === 'initial')
  const lines = []
  if (inits.length) lines.push('При запуске уже плохо:')
  for (const t of inits) lines.push(line(t, adSafe))
  for (const t of transitions) if (t.type !== 'initial') lines.push(line(t, adSafe))
  let title
  if (inits.length === transitions.length) title = 'Дежурство: при запуске уже плохо'
  else if (transitions.length === 1) title = 'Дежурство: ' + line(transitions[0], adSafe).slice(0, 80)
  else title = `Дежурство: ${transitions.length} изменений`
  return {
    title,
    body: lines.join('\n'),
    priority: crit ? 5 : 3,
    tags: crit ? ['rotating_light'] : onlyClose ? ['white_check_mark'] : ['warning']
  }
}

// ---------- ночь, напоминания, ограничитель ----------

function hm(s) {
  const m = String(s || '').trim().match(/^(\d{1,2}):(\d{2})$/)
  return m ? Number(m[1]) * 60 + Number(m[2]) : null
}

export function isNight(spec, now = Date.now()) {
  const m = String(spec || '').match(/^\s*(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})\s*$/)
  if (!m) return false
  const a = hm(m[1])
  const b = hm(m[2])
  if (a === null || b === null || a === b) return false
  const d = new Date(now)
  const cur = d.getHours() * 60 + d.getMinutes()
  return a < b ? cur >= a && cur < b : cur >= a || cur < b
}

const REMIND_AFTER = [1 * HOUR, 4 * HOUR]

function dueReminders(state, now) {
  const due = []
  for (const a of state.openAlerts) {
    const passed = REMIND_AFTER.filter((ms) => now - a.since >= ms).length
    if (passed > (a.reminders || 0)) due.push(a)
  }
  return due
}

function markReminded(alerts, now) {
  for (const a of alerts) a.reminders = REMIND_AFTER.filter((ms) => now - a.since >= ms).length
}

function reminderMessage(alerts, now, { adSafe = true, morning = false } = {}) {
  const crit = alerts.some((a) => a.severity === 'crit')
  const lines = alerts.map((a) => {
    const ad = adSafe && a.isAd
    const min = Math.round((now - a.since) / MIN)
    const icon = a.state === 'unknown' ? '🟡' : '🔴'
    return ad ? `${icon} ${a.id}: ${STATE_WORD[a.state] || a.state}` : `${icon} ${a.id}: ${STATE_WORD[a.state] || a.state}, открыто ${min} мин`
  })
  return {
    title: morning ? 'Дежурство: ночью без изменений' : 'Дежурство: тревога всё ещё открыта',
    body: (morning ? 'Ночью без изменений:\n' : 'Всё ещё открыто:\n') + lines.join('\n'),
    priority: crit ? 5 : 3,
    tags: ['hourglass'],
    kind: 'reminder'
  }
}

export function planNotifications(state, transitions, cfg, now = Date.now(), { adSafe = true } = {}) {
  const send = []
  state.alertWindow = (state.alertWindow || []).filter((ts) => now - ts < HOUR)
  state.nightQueue = state.nightQueue || []
  state.suppressed = state.suppressed || []
  const max = Math.max(1, Number(cv(cfg, 'dutyMaxAlertsPerHour')) || 20)
  const night = isNight(cv(cfg, 'dutyNightHours'), now)

  const emit = (msg) => {
    if (state.alertWindow.length < max) {
      state.alertWindow.push(now)
      send.push({ ...msg, ts: now })
      return true
    }
    state.suppressed.push({ ts: now, lines: msg.body.split('\n') })
    if (!state.limitNoticed) {
      state.limitNoticed = true
      send.push({ title: 'Дежурство: лимит сообщений', body: 'Ещё изменения, см. окно программы.', priority: 3, tags: ['warning'], kind: 'limit', ts: now })
    }
    return false
  }

  // конец окна молчания: сводка подавленных смен
  if (state.suppressed.length && state.alertWindow.length < max) {
    const lines = state.suppressed.flatMap((s) => s.lines)
    state.suppressed = []
    state.limitNoticed = false
    state.alertWindow.push(now)
    send.push({ title: 'Дежурство: подавленные изменения', body: lines.join('\n'), priority: 3, tags: ['warning'], kind: 'summary', ts: now })
  }

  let immediate = []
  for (const t of transitions || []) {
    if (night && t.severity !== 'crit') state.nightQueue.push(t)
    else immediate.push(t)
  }
  if (!night && state.nightQueue.length) {
    immediate = [...state.nightQueue, ...immediate]
    state.nightQueue = []
  }
  const main = buildAlertMessage(immediate, { adSafe })
  if (main) emit({ ...main, kind: 'alert' })

  if (!night) {
    const closedIds = new Set(immediate.map((t) => t.id))
    const due = dueReminders(state, now).filter((a) => !closedIds.has(a.id) || state.openAlerts.includes(a))
    if (due.length) {
      const morning = due.some((a) => now - a.since > 0 && (a.reminders || 0) === 0) && state.wasNight === true
      markReminded(due, now)
      emit(reminderMessage(due, now, { adSafe, morning }))
    }
  }
  state.wasNight = night
  return { send, state }
}

// ---------- ежедневная сводка ----------

const dateKey = (now) => {
  const d = new Date(now)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

export function shouldDigest(state, cfg, now = Date.now()) {
  const at = hm(cv(cfg, 'dutyDigestTime'))
  if (at === null) return false
  if (state.lastDigestDate === dateKey(now)) return false
  const d = new Date(now)
  return d.getHours() * 60 + d.getMinutes() >= at
}

export function markDigest(state, now = Date.now()) {
  state.lastDigestDate = dateKey(now)
  state.digest = freshDigest()
  return state
}

export function buildDigest(state, now = Date.now(), { adSafe = true, facts = true } = {}) {
  const d = state.digest || freshDigest()
  const out = [`Сводка дежурства за сутки (${dateKey(now)})`, `Тиков: ${d.ticks}`]
  const per = Object.entries(d.per || {})
  if (per.length) {
    out.push('Доля ok по замерам:')
    for (const [id, p] of per) out.push(`- ${id}: ${p.total ? Math.round((p.ok / p.total) * 100) : 0}% (${p.ok}/${p.total})`)
  }
  const opened = d.opened || []
  const closed = d.closed || []
  out.push(`Тревог открыто: ${opened.length}, закрыто: ${closed.length}`)
  for (const o of opened) out.push(`  открыта: ${o.id} (${STATE_WORD[o.state] || o.state})`)
  for (const c of closed) out.push(`  закрыта: ${c.id} (${c.minutes} мин)`)
  const open = state.openAlerts || []
  out.push(open.length ? 'Открыты сейчас: ' + open.map((a) => `${a.id} (${STATE_WORD[a.state] || a.state})`).join(', ') : 'Открытых тревог нет')
  out.push(`Пропущено ходов модели: ${state.skippedB || 0}`)
  if (d.deferredNew) out.push(`Новых пунктов «На утро»: ${d.deferredNew}`)
  if (facts && d.facts && d.facts.length) {
    out.push('Факты в памяти:')
    for (const f of d.facts) out.push('- ' + clip(f))
  }
  return out.join('\n')
}

// Для удобства gui: сколько мс ждать пере-замера crit.
export function critRecheckMs(cfg) {
  return Math.max(1, Number(cv(cfg, 'dutyCritRecheckSec')) || 60) * 1000
}

// ---------- настройки дежурства (границы и значения по умолчанию) ----------

export const DUTY_SETTING_DEFAULTS = {
  dutyIntervalMin: 10,
  dutyTickBudgetSec: 120,
  dutyConfirmTicks: 2,
  dutyConfirmCrit: 2,
  dutyCritRecheckSec: 60,
  dutyRotatePct: 70,
  dutyPeriodDays: 1,
  dutyDigestTime: '09:00',
  dutyNotify: { phone: true, ntfy: true },
  dutyNtfyUrl: '',
  dutyNtfyTopic: '',
  dutyMaxAlertsPerHour: 20,
  dutyMaxDeferredPerPeriod: 20,
  dutyQuietTurnMin: 10,
  dutyAlertTurnMin: 10,
  dutyNightHours: '23:00-07:00'
}

export const DUTY_NUM_BOUNDS = {
  dutyIntervalMin: [2, 120],
  dutyTickBudgetSec: [30, 600],
  dutyConfirmTicks: [1, 5],
  dutyConfirmCrit: [1, 5],
  dutyCritRecheckSec: [10, 600],
  dutyRotatePct: [40, 90],
  dutyMaxAlertsPerHour: [1, 200],
  dutyMaxDeferredPerPeriod: [1, 200],
  dutyQuietTurnMin: [2, 1440],
  dutyAlertTurnMin: [2, 120]
}

export const DUTY_SETTING_KEYS = Object.keys(DUTY_SETTING_DEFAULTS)
// Эти ключи тело POST /api/settings не принимает.
export const DUTY_PRIVATE_KEYS = ['dutyChatId', 'dutyId', 'dutyDir', 'dutyApprovedChecks']

// -> { value } | { error }. undefined в body вызывающий пропускает сам.
export function validateDutySetting(key, v) {
  if (DUTY_NUM_BOUNDS[key]) {
    const [lo, hi] = DUTY_NUM_BOUNDS[key]
    const n = Number(v)
    if (v === '' || v === null || typeof v === 'boolean' || !Number.isFinite(n) || n < lo || n > hi) return { error: `${key}: ${lo}..${hi}` }
    return { value: Math.round(n) }
  }
  if (key === 'dutyPeriodDays') {
    const n = Number(v)
    return [1, 5, 10].includes(n) ? { value: n } : { error: 'dutyPeriodDays: 1, 5 or 10' }
  }
  if (key === 'dutyDigestTime') {
    const s = String(v ?? '').trim()
    if (s === '') return { value: '' }
    return hm(s) !== null && hm(s) < 1440 ? { value: s } : { error: 'dutyDigestTime: HH:MM' }
  }
  if (key === 'dutyNightHours') {
    const s = String(v ?? '').trim()
    if (s === '') return { value: '' }
    return /^\d{1,2}:\d{2}\s*-\s*\d{1,2}:\d{2}$/.test(s) ?{ value: s.replace(/\s+/g, '') } : { error: 'dutyNightHours: HH:MM-HH:MM' }
  }
  if (key === 'dutyNtfyUrl') {
    const s = String(v ?? '').trim().replace(/\/+$/, '')
    if (s === '') return { value: '' }
    return /^https?:\/\/[^\s]+$/i.test(s) ? { value: s } : { error: 'dutyNtfyUrl: http(s) url' }
  }
  if (key === 'dutyNtfyTopic') {
    const s = String(v ?? '').trim()
    return s === '' || /^[\w.\-]{1,100}$/.test(s) ? { value: s } : { error: 'dutyNtfyTopic: letters, digits, _ . -' }
  }
  if (key === 'dutyNotify') {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return { error: 'dutyNotify: {phone, ntfy}' }
    return { value: { phone: v.phone !== false, ntfy: v.ntfy !== false } }
  }
  return { error: 'unknown key ' + key }
}

export function dutyCfg(settings = {}) {
  const out = {}
  for (const k of DUTY_SETTING_KEYS) out[k] = settings[k] !== undefined && settings[k] !== null ? settings[k] : DUTY_SETTING_DEFAULTS[k]
  return out
}

// ---------- расписание и текст тика ----------

export function shouldTickNow(lastTickAt, now, intervalMin) {
  const ms = Math.max(1, Number(intervalMin) || DUTY_SETTING_DEFAULTS.dutyIntervalMin) * MIN
  return Math.abs(now - (Number(lastTickAt) || 0)) >= ms
}

export function tickCounts(results) {
  const c = { ok: 0, bad: 0, unknown: 0, pending: 0 }
  for (const r of results || []) if (c[r.status] !== undefined) c[r.status]++
  return c
}

const p2 = (n) => String(n).padStart(2, '0')

export function tickNoteText(now, counts) {
  const d = new Date(now)
  return `Дежурство ${p2(d.getHours())}:${p2(d.getMinutes())} · ${counts.ok} ok · ${counts.bad} bad · ${counts.unknown} ?`
}

// Строка в истории чата: текст + невидимая метка со временем тика; подробности — GET /api/duty/tick?ts=
export const TICK_MARK_RE = /\n?<!--duty:(\d+)-->\s*$/
export function tickNoteContent(now, counts) {
  return tickNoteText(now, counts) + `\n<!--duty:${now}-->`
}

export function buildTickDetails({ ts, results = [], transitions = [], obsTransitions = [], turn = null, parseErrors = [], note = '' }) {
  return {
    ts,
    counts: tickCounts(results),
    phaseA: results.map((r) => ({ id: r.id, kind: r.kind, severity: r.severity, status: r.status, value: clip(r.value, 200) })),
    changes: [...transitions, ...obsTransitions].map((t) => ({ type: t.type, id: t.id, state: t.state, severity: t.severity, text: t.text })),
    parseErrors,
    turn,
    ...(note ? { note } : {})
  }
}

export function watchDiffText(prev, next) {
  const a = prev || {}
  const b = next || {}
  let add = 0
  let del = 0
  let chg = 0
  for (const id of Object.keys(b)) {
    if (!(id in a)) add++
    else if (a[id] !== b[id]) chg++
  }
  for (const id of Object.keys(a)) if (!(id in b)) del++
  if (!add && !del && !chg) return ''
  const parts = []
  if (add) parts.push(`+${add} ${add % 10 === 1 && add % 100 !== 11 ? 'замер' : (add % 10 >= 2 && add % 10 <= 4 && (add % 100 < 10 || add % 100 >= 20)) ? 'замера' : 'замеров'}`)
  if (del) parts.push(`−${del}`)
  if (chg) parts.push(`изменено ${chg}`)
  return 'WATCH.md изменён: ' + parts.join(', ')
}

export function checksSignature(checks) {
  const out = {}
  for (const c of checks || []) out[c.id] = JSON.stringify([c.kind, c.target, c.norm, c.severity])
  return out
}

// ---------- системные тревоги и счётчики хода ----------

export function raiseSys(state, id, text, now = Date.now(), severity = 'warn') {
  state.openAlerts = state.openAlerts || []
  if (state.openAlerts.some((a) => a.id === id)) return null
  const a = openAlert(state, id, 'sys', severity, 'bad', text, false, now)
  const t = tr('open', a)
  logDigest(state, t, now)
  return t
}

export function clearSys(state, id, now = Date.now()) {
  const a = (state.openAlerts || []).find((x) => x.id === id)
  if (!a) return null
  const out = []
  closeAlert(state, a, 'close', now, out)
  return out[0]
}

// Исход хода дежурства: modelOk=false — модель недоступна (3 тика подряд — тревога);
// turned — ход шёл; reported — был duty_report (3 хода подряд без него — тревога).
export function noteTurnOutcome(state, { modelOk, turned = false, reported = false }, now = Date.now()) {
  const out = []
  const add = (t) => { if (t) out.push(t) }
  if (modelOk === false) {
    state.modelDown = (state.modelDown || 0) + 1
    if (state.modelDown >= 3) add(raiseSys(state, 'sys-model', 'модель дежурства недоступна', now))
    return out
  }
  if (state.modelDown) {
    if (state.modelDown >= 3) add(clearSys(state, 'sys-model', now))
    state.modelDown = 0
  }
  if (turned) {
    if (reported) {
      state.noReport = 0
      add(clearSys(state, 'sys-noreport', now))
    } else {
      state.noReport = (state.noReport || 0) + 1
      if (state.noReport >= 3) add(raiseSys(state, 'sys-noreport', 'дежурство: модель не отчитывается', now))
    }
  }
  return out
}

// Фаза Б пропущена (занято). priority — пропусков >= 3 и были изменения фазы А.
export function noteSkippedB(state, changed) {
  state.skippedB = (state.skippedB || 0) + 1
  state.skipStreak = (state.skipStreak || 0) + 1
  return state.skipStreak >= 3 && !!changed
}

// ---------- «На утро»: ограничитель и слияние повторов ----------

export function deferKey(tool, args) {
  const a = args && typeof args === 'object' ? args : {}
  let host = a.host || ''
  if (!host && typeof a.url === 'string') { try { host = new URL(a.url).hostname } catch { host = a.url } }
  if (!host && typeof a.path === 'string') host = a.path
  return `${tool}|${String(host).toLowerCase()}`
}

export function deferGate(state, key, max = 20) {
  const g = state.deferGate || (state.deferGate = { count: 0, keys: {} })
  const e = g.keys[key]
  if (e) { e.count++; return { action: 'merge', count: e.count, itemId: e.itemId || null } }
  if (g.count >= max) return { action: 'limit' }
  g.count++
  g.keys[key] = { count: 1, itemId: null }
  return { action: 'add', count: 1 }
}

export function deferBind(state, key, itemId) {
  const e = state.deferGate?.keys?.[key]
  if (e) e.itemId = itemId
}

export function resetDeferGate(state) {
  state.deferGate = { count: 0, keys: {} }
}

// ---------- факты (долгая память) ----------

const MAX_FACTS = 10

export function factsFileContent(items, date) {
  const rows = (items || []).filter((f) => dateKey(f.ts) === date)
  return `# Дежурство ${date}\n\n` + rows.map((f) => `- ${f.text}${f.tags && f.tags.length ? ' [' + f.tags.join(', ') + ']' : ''}`).join('\n') + '\n'
}

export function addFact(state, text, tags, now = Date.now()) {
  const clean = clip(String(text ?? '').replace(/\s+/g, ' ').trim(), 300)
  if (!clean) return { error: 'text is empty' }
  const fp = state.factsPeriod || (state.factsPeriod = { n: 0, items: [] })
  if (fp.items.some((f) => f.text === clean)) return { ok: true, duplicate: true }
  if (fp.n >= MAX_FACTS) return { error: `fact limit for this period (${MAX_FACTS})` }
  const tg = (Array.isArray(tags) ? tags : []).map((x) => clip(String(x).trim(), 30)).filter(Boolean).slice(0, 5)
  const fact = { ts: now, text: clean, tags: tg }
  fp.items.push(fact)
  fp.n++
  const d = state.digest || (state.digest = freshDigest())
  d.facts.push(clean)
  const date = dateKey(now)
  return { ok: true, fact, date, file: `Дежурство-${date}.md`, content: factsFileContent(fp.items, date), summary: `duty: ${fp.items.filter((f) => dateKey(f.ts) === date).length} фактов` }
}

// ---------- СВОДКА.md ----------

export function writeSummaryFile(dir, text) {
  const body = redactSecrets(String(text ?? '')).slice(0, 4000)
  const p = path.join(dir, 'СВОДКА.md')
  const tmp = p + '.tmp'
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(tmp, body, 'utf8')
  fs.renameSync(tmp, p)
  return body.length
}

export function readSummaryFile(dir) {
  try { return fs.readFileSync(path.join(dir, 'СВОДКА.md'), 'utf8') } catch { return '' }
}

// ---------- смена периода ----------

export function estimateChars(history) {
  let n = 0
  for (const m of history || []) {
    if (!m) continue
    if (typeof m.content === 'string') n += m.content.length
    else if (Array.isArray(m.content)) for (const p of m.content) n += p && p.type === 'text' ? String(p.text || '').length : 0
    if (Array.isArray(m.tool_calls)) { try { n += JSON.stringify(m.tool_calls).length } catch { /* ignore */ } }
  }
  return n
}

export function periodEnd(periodStart, days = 1) {
  const d = new Date(periodStart)
  d.setHours(0, 0, 0, 0)
  d.setDate(d.getDate() + Math.max(1, Number(days) || 1))
  return d.getTime()
}

// '' | 'size' | 'period'
export function rotateReason({ history, contextTokens, pct = 70, periodStart, periodDays = 1, now = Date.now() }) {
  if (periodStart && now >= periodEnd(periodStart, periodDays)) return 'period'
  const ctxTok = Number(contextTokens) > 0 ? Number(contextTokens) : 32768
  if (estimateChars(history) / 3 >= (Number(pct) / 100) * ctxTok) return 'size'
  return ''
}

export function renderPeriodMd(lines, summary, startMs) {
  const out = [`# Дежурство, период с ${dateKey(startMs || Date.now())}`, '']
  if (summary) out.push('## Сводка периода', '', String(summary), '')
  out.push('## Тики', '')
  for (const raw of lines) {
    let e
    try { e = JSON.parse(raw) } catch { continue }
    const d = new Date(e.ts)
    out.push(`### ${dateKey(e.ts)} ${p2(d.getHours())}:${p2(d.getMinutes())}`)
    const a = Array.isArray(e.phaseA) ? e.phaseA : []
    for (const r of a) out.push(`- ${r.id}: ${r.status}${r.value ? ' — ' + r.value : ''}`)
    if (e.turn) out.push('', `Ход модели: вызовов ${Array.isArray(e.turn.tool_calls) ? e.turn.tool_calls.length : 0}, отчёт: ${e.turn.duty_report ? 'да' : 'нет'}`, e.turn.outputs ? String(e.turn.outputs) : '')
    if (Array.isArray(e.alerts) && e.alerts.length) out.push('', 'Тревоги: ' + e.alerts.join('; '))
    out.push('')
  }
  return out.join('\n')
}

// Архив периода: журнал-дежурства\<дата>.md + .jsonl (при повторе даты -2, -3).
// period.jsonl очищается только после успешной записи обоих файлов.
export function archivePeriod(dir, periodStartMs, summary, now = Date.now()) {
  const src = path.join(dir, '.duty', 'period.jsonl')
  let raw = ''
  try { raw = fs.readFileSync(src, 'utf8') } catch { raw = '' }
  if (!raw.trim()) return { ok: true, empty: true }
  const outDir = path.join(dir, 'журнал-дежурства')
  const date = dateKey(periodStartMs || now)
  let mdFile = ''
  try {
    fs.mkdirSync(outDir, { recursive: true })
    let base = date
    let n = 1
    while (fs.existsSync(path.join(outDir, base + '.md')) || fs.existsSync(path.join(outDir, base + '.jsonl'))) { n++; base = `${date}-${n}` }
    mdFile = path.join(outDir, base + '.md')
    const jsFile = path.join(outDir, base + '.jsonl')
    const lines = raw.split(/\r?\n/).filter((l) => l.trim())
    fs.writeFileSync(mdFile + '.tmp', renderPeriodMd(lines, summary, periodStartMs), 'utf8')
    fs.writeFileSync(jsFile + '.tmp', raw, 'utf8')
    fs.renameSync(mdFile + '.tmp', mdFile)
    fs.renameSync(jsFile + '.tmp', jsFile)
    fs.writeFileSync(src, '', 'utf8')
    return { ok: true, base, ticks: lines.length }
  } catch (e) {
    try { if (mdFile) { fs.rmSync(mdFile, { force: true }); fs.rmSync(mdFile + '.tmp', { force: true }) } } catch { /* ignore */ }
    return { ok: false, error: String(e?.message || e) }
  }
}

export function dirSizeBytes(dir) {
  let total = 0
  try {
    for (const name of fs.readdirSync(dir)) {
      try { total += fs.statSync(path.join(dir, name)).size } catch { /* ignore */ }
    }
  } catch { /* нет папки */ }
  return total
}

export function readPeriodTick(dir, ts) {
  try {
    for (const line of fs.readFileSync(path.join(dir, '.duty', 'period.jsonl'), 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue
      try { const e = JSON.parse(line); if (e.ts === ts) return e } catch { /* ignore */ }
    }
  } catch { /* нет файла */ }
  return null
}

// Сводка периода, если ход модели не удался.
export function programPeriodSummary(state, now = Date.now()) {
  return buildDigest(state, now).slice(0, 3000)
}
