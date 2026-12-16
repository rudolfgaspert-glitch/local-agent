import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'

function chatsDir() {
  return path.join(process.env.LOCALAPPDATA || process.env.TEMP || '.', 'local-agent', 'chats')
}

const ID_RE = /^[\w-]+$/

function checkId(id) {
  if (typeof id !== 'string' || !ID_RE.test(id)) throw new Error('Некорректный id чата')
  return id
}

function pad(n) {
  return String(n).padStart(2, '0')
}

function makeId() {
  const d = new Date()
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  return `${stamp}-${randomBytes(2).toString('hex')}`
}

export function newChat(cwd) {
  const now = new Date().toISOString()
  return { id: makeId(), title: '', created: now, updated: now, cwd: cwd || process.cwd(), history: [], todo: [], connectionId: '', peerId: '' }
}

export function makeTitle(history) {
  const textOf = (m) => (typeof m.content === 'string' ? m.content
    : Array.isArray(m.content) ? m.content.filter((p) => p && p.type === 'text').map((p) => p.text).join(' ') : '')
  const first = (history || []).find((m) => m.role === 'user' && textOf(m).trim())
  if (!first) return ''
  return textOf(first).replace(/\s+/g, ' ').trim().slice(0, 60)
}

export function saveChat(chat) {
  checkId(chat.id)
  if (!chat.history || chat.history.length === 0) return false // пустые чаты не пишем
  chat.updated = new Date().toISOString()
  if (!chat.title) chat.title = makeTitle(chat.history)
  const dir = chatsDir()
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `${chat.id}.json`)
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(chat), 'utf8')
  fs.renameSync(tmp, file)
  return true
}

export function loadChat(id) {
  checkId(id)
  const chat = JSON.parse(fs.readFileSync(path.join(chatsDir(), `${id}.json`), 'utf8'))
  if (chat && typeof chat.connectionId !== 'string') chat.connectionId = ''
  if (chat && typeof chat.peerId !== 'string') chat.peerId = typeof chat.executorId === 'string' ? chat.executorId : ''
  if (chat) delete chat.executorId
  return chat
}

export function listChats() {
  const dir = chatsDir()
  let names = []
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith('.json'))
  } catch {
    return []
  }
  const items = []
  for (const name of names) {
    try {
      const chat = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))
      if (chat && ID_RE.test(String(chat.id))) items.push({ id: chat.id, title: chat.title || '(без названия)', updated: chat.updated })
    } catch {
      // битый файл пропускаем
    }
  }
  items.sort((a, b) => String(b.updated).localeCompare(String(a.updated)))
  return items
}

export function trashChat(id) {
  checkId(id)
  const dir = chatsDir()
  const trash = path.join(dir, 'trash')
  fs.mkdirSync(trash, { recursive: true })
  const src = path.join(dir, `${id}.json`)
  if (!fs.existsSync(src)) return false
  fs.renameSync(src, path.join(trash, `${id}.json`))
  return true
}
