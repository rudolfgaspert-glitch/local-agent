// Длина сессии: уровни заполнения контекста и текст уведомлений для модели.
import { estimateChars } from './duty.js'

// high = min(95, max(handoffPct + 20, 85)); handoffPct 0 — функция выключена.
export function ctxLevel(pct, handoffPct) {
  if (!handoffPct) return 'ok'
  const high = Math.min(95, Math.max(handoffPct + 20, 85))
  if (pct >= high) return 'high'
  if (pct >= handoffPct) return 'warn'
  return 'ok'
}

export function ctxState({ used, window, estimated, handoffPct }) {
  const pct = window > 0 ? Math.round(used * 100 / window) : 0
  return { used, window, pct, estimated: !!estimated, level: ctxLevel(pct, handoffPct) }
}

export function estimateTokens(history, systemLen = 0) {
  return Math.ceil((estimateChars(history) + systemLen) / 3)
}

export function ctxNoticeText({ pct, used, window }) {
  const k = (n) => Math.round(n / 1000)
  return `Session context is ${pct}% full (${k(used)}k of ${k(window)}k tokens). Finish the step you are on, then call the handoff tool with a complete summary and tell the owner in one line that a new session is recommended. Do not start new large steps in this session.`
}

export function handoffMessage({ template, oldTitle, oldId, summary, nextStep, branch, cwd }) {
  const values = {
    oldTitle: oldTitle ?? '',
    oldId: oldId ?? '',
    cwd: cwd ?? '',
    branch: branch || '—',
    summary: summary ?? '',
    nextStep: nextStep || '—'
  }
  return String(template).replace(/\{(\w+)\}/g, (m, key) => (Object.prototype.hasOwnProperty.call(values, key) ? values[key] : m))
}

// Самолечение карточки передачи: если новый чат (acceptedTo) не существует на диске, снять отметку.
export function healHandoff(handoff, exists) {
  if (!handoff || typeof handoff !== 'object' || !handoff.acceptedTo) return handoff
  if (exists) return handoff
  const { acceptedTo, ...rest } = handoff
  return rest
}
