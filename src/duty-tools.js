// Дежурство: определения инструментов duty_* для модели и тексты хода (чистые функции).
import { redactSecrets } from './secrets.js'

const clip = (s, n) => redactSecrets(String(s ?? '')).slice(0, n)

export const DUTY_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'duty_report',
      description: 'Mandatory last call of a duty turn. observations: one entry per "look at" item you checked (id from the list given, status ok|warn|bad, text, evidence = command and its output). summary: short state of the whole system, at most 1500 characters.',
      parameters: {
        type: 'object',
        properties: {
          observations: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, status: { type: 'string', enum: ['ok', 'warn', 'bad'] }, text: { type: 'string' }, evidence: { type: 'string' } }, required: ['id', 'status', 'text'] } },
          summary: { type: 'string' }
        },
        required: ['observations', 'summary']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'duty_propose',
      description: 'Queue a finding that needs the owner\'s decision (goes to the morning list). Needs evidence: a command and its output.',
      parameters: { type: 'object', properties: { title: { type: 'string' }, details: { type: 'string' }, evidence: { type: 'string' } }, required: ['title', 'details', 'evidence'] }
    }
  },
  {
    type: 'function',
    function: {
      name: 'duty_fact',
      description: 'Save a long-lived fact to memory (at most 10 per period, 300 characters each). Only stable facts about the systems, not the current state.',
      parameters: { type: 'object', properties: { text: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } } }, required: ['text'] }
    }
  }
]

// duty_report -> { observations:[{id,status,text,evidence}], summary, dropped } (чужие id отбрасываются)
export function sanitizeReport(args, allowedIds = []) {
  const a = args && typeof args === 'object' ? args : {}
  const allowed = new Set(allowedIds)
  const observations = []
  let dropped = 0
  for (const o of Array.isArray(a.observations) ? a.observations : []) {
    if (!o || typeof o !== 'object' || !allowed.has(o.id) || !['ok', 'warn', 'bad'].includes(o.status)) { dropped++; continue }
    if (observations.some((x) => x.id === o.id)) continue
    observations.push({ id: o.id, status: o.status, text: clip(o.text, 300), evidence: clip(o.evidence, 600) })
  }
  return { observations, summary: clip(a.summary, 1500), dropped }
}

// Системный текст хода дежурства (поверх встроенных правил buildWatchPrompt).
export function dutyPromptText({ watchText = '', hosts = [] } = {}) {
  return [
    'DUTY WATCH MODE. You are watching the owner\'s systems. You can only read: no changes, no restarts, no writes.',
    'The program measures the checks itself (phase A); you never change their status. Explain changes only with evidence: a command and its output. No evidence, no claim.',
    'Anything outside the allowed read tools is not available. If a call is refused it goes to the owner\'s morning list automatically; do not retry it.',
    'At most 12 tool calls. The LAST call must be duty_report. Answer in the language of the WATCH.md text.',
    hosts.length ? 'Known hosts: ' + hosts.slice(0, 40).join(', ') : '',
    'WATCH.md of this duty:\n' + clip(watchText, 6000)
  ].filter(Boolean).join('\n\n')
}

const rowText = (r) => `${r.id} [${r.status}] ${r.value ?? ''}`.trim()

// Задание модели на тик.
export function buildTurnMessage({ summary = '', results = [], changes = [], alerts = [], obs = [], proposed = [], parseErrors = [], now = Date.now() } = {}) {
  const changed = new Set((changes || []).map((c) => c.id))
  const rows = [...results.filter((r) => changed.has(r.id)), ...results.filter((r) => !changed.has(r.id))]
  const lines = [
    `Duty tick ${new Date(now).toISOString()}.`,
    'Task: go through the "look at" list below, run a few read commands if needed, explain the phase A changes (cause only with evidence), then call duty_report.',
    'Previous summary:\n' + (clip(summary, 2000) || '(none)'),
    'Phase A results (changed first):\n' + (rows.length ? rows.map((r) => (changed.has(r.id) ? '* ' : '  ') + rowText(r)).join('\n') : '(no checks)'),
    alerts.length ? 'Open alerts:\n' + alerts.map((a) => `- ${a.id} (${a.state}) since ${new Date(a.since).toISOString()}`).join('\n') : 'Open alerts: none',
    obs.length ? 'Look-at items (use these ids in duty_report):\n' + obs.map((o) => `- ${o.id}: ${o.text}`).join('\n') : 'Look-at items: none (call duty_report with an empty list and a summary).',
    proposed.length ? 'Already proposed in the morning list (do not repeat):\n' + proposed.slice(0, 30).map((x) => '- ' + x).join('\n') : '',
    parseErrors.length ? 'WATCH.md parse errors (tell the owner in the summary):\n' + parseErrors.map((e) => `- line ${e.line}: ${e.msg}`).join('\n') : ''
  ]
  return lines.filter(Boolean).join('\n\n')
}

export function buildPeriodMessage({ digestText = '', alerts = [], prevSummary = '' } = {}) {
  return [
    'Period change. Write a summary of this duty period in at most 3000 characters (plain text, no tools needed for it).',
    'Also call duty_fact for long-lived facts worth remembering (at most 10; stable facts about the systems, not the current state).',
    'Program statistics:\n' + clip(digestText, 3000),
    alerts.length ? 'Open alerts:\n' + alerts.map((a) => `- ${a.id} (${a.state})`).join('\n') : 'Open alerts: none',
    'Previous period summary:\n' + (clip(prevSummary, 2000) || '(none)')
  ].join('\n\n')
}

export function buildDigestCommentMessage(digestText) {
  return 'Comment on this daily duty digest in 3-5 lines: what stands out, what the owner should look at. Do not repeat the numbers.\n\n' + clip(digestText, 3000)
}

// Первое сообщение нового чата дежурства после смены периода.
export function buildFirstMessage({ watchText = '', summary = '', alerts = [], morning = [], date = '' } = {}) {
  const parts = [`Дежурство · новый период (${date})`]
  parts.push('Сводка прошлого периода:\n' + (clip(summary, 3000) || '—'))
  parts.push(alerts.length ? 'Открытые тревоги:\n' + alerts.map((a) => `- ${a.id}: ${a.state}${a.lastText ? ' — ' + a.lastText : ''}`).join('\n') : 'Открытых тревог нет.')
  if (morning.length) parts.push('Открыто в «На утро»:\n' + morning.map((m) => '- ' + m).join('\n'))
  parts.push('WATCH.md:\n' + clip(watchText, 6000))
  return parts.join('\n\n')
}
