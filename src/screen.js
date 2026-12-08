// Управление экраном Windows-ВМ через консоль Proxmox: ssh на узел -> `qm monitor <vmid>` (HMP-команды в stdin).
// На узле выполняется ТОЛЬКО: `qm monitor <vmid>`, `rm -f /tmp/la-<hex>.ppm` и scp этого файла.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { config } from './config.js'

const SSH_EXE = 'C:\\WINDOWS\\System32\\OpenSSH\\ssh.exe'
const SCP_EXE = 'C:\\WINDOWS\\System32\\OpenSSH\\scp.exe'
const MAX_WIDTH = 1280
const MAX_TYPE_CHARS = 500

export const SCREEN_ACTIONS = new Set(['screen_click', 'screen_type', 'screen_key'])
export const SCREEN_TOOLS = new Set(['screen_shot', ...SCREEN_ACTIONS])
export const SCREEN_ACTION_LIMIT = 40

const lastShot = new Map() // alias -> { w, h } (размер отданного модели изображения)

// Запись реестра с pve+vmid или ошибка.
export function screenEntry(alias) {
  const key = String(alias ?? '').trim()
  const e = config.winHosts.find((h) => h.alias === key)
  if (!e) throw new Error('хост не в списке: ' + config.winHosts.map((h) => h.alias).join(' '))
  if (!e.pve || !e.vmid) throw new Error('для хоста ' + key + ' не задан pve/vmid (alias узла Proxmox и номер ВМ) в Настройках')
  if (!/^\d{1,9}$/.test(e.vmid)) throw new Error('vmid должен состоять из цифр')
  const node = config.sshHosts.find((h) => h.alias === e.pve)
  if (!node) throw new Error('узел ' + e.pve + ' не найден среди SSH-хостов')
  return { vmid: e.vmid, node: node.host }
}

export function hasScreenHosts() {
  return config.winHosts.some((h) => h.pve && h.vmid && /^\d+$/.test(h.vmid))
}

function sshBase() {
  if (!config.sshKey || !fs.existsSync(config.sshKey)) throw new Error('SSH-ключ не найден: ' + config.sshKey)
  return ['-i', config.sshKey, '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5']
}

function run(exe, args, { input, timeoutMs = 30000, signal } = {}) {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve({ error: 'прервано' }); return }
    let child
    try {
      child = spawn(exe, args, { windowsHide: true, stdio: [input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'] })
    } catch (err) {
      resolve({ error: String(err.message || err) })
      return
    }
    const out = []
    const errs = []
    let size = 0
    const timer = setTimeout(() => { try { child.kill() } catch { /* ignore */ } }, timeoutMs)
    const onAbort = () => { try { child.kill() } catch { /* ignore */ } }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
    if (input !== undefined) { child.stdin.on('error', () => {}); child.stdin.end(input) }
    child.stdout.on('data', (c) => { if (size < 1_000_000) { out.push(c); size += c.length } })
    child.stderr.on('data', (c) => { if (size < 1_000_000) { errs.push(c); size += c.length } })
    child.on('error', (err) => { clearTimeout(timer); resolve({ error: String(err.message || err) }) })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
      resolve({ status: code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(errs).toString('utf8') })
    })
  })
}

// HMP-команды в `qm monitor <vmid>`. Единственная удалённая команда, кроме rm/scp.
async function monitor(entry, commands, signal) {
  if (!/^\d{1,9}$/.test(entry.vmid)) throw new Error('vmid должен состоять из цифр')
  const input = commands.map((c) => c + '\n').join('') + 'quit\n'
  const r = await run(SSH_EXE, [...sshBase(), `${config.sshUser}@${entry.node}`, 'qm monitor ' + entry.vmid], { input, timeoutMs: 60000, signal })
  if (r.error) throw new Error(r.error)
  if (r.status === null) throw new Error('qm monitor: прервано или таймаут')
  if (r.status !== 0) throw new Error('qm monitor: ' + (r.stderr || r.stdout || 'код ' + r.status).trim().slice(0, 300))
  return r.stdout
}

// ---------- PPM -> PNG ----------
export function parsePpm(buf) {
  let pos = 0
  const token = () => {
    for (;;) {
      while (pos < buf.length && /\s/.test(String.fromCharCode(buf[pos]))) pos += 1
      if (buf[pos] === 0x23) { while (pos < buf.length && buf[pos] !== 0x0a) pos += 1 } else break
    }
    const s = pos
    while (pos < buf.length && !/\s/.test(String.fromCharCode(buf[pos]))) pos += 1
    return buf.toString('latin1', s, pos)
  }
  if (token() !== 'P6') throw new Error('не P6 PPM')
  const w = Number(token())
  const h = Number(token())
  const max = Number(token())
  pos += 1
  if (!(w > 0 && h > 0 && w <= 16384 && h <= 16384) || max !== 255) throw new Error('неподдерживаемый PPM')
  const data = buf.subarray(pos, pos + w * h * 3)
  if (data.length < w * h * 3) throw new Error('PPM обрезан')
  return { w, h, data }
}

// Уменьшение усреднением по областям до maxW по ширине.
export function downscale(img, maxW) {
  if (img.w <= maxW) return img
  const nw = maxW
  const nh = Math.max(1, Math.round((img.h * nw) / img.w))
  const out = Buffer.alloc(nw * nh * 3)
  for (let y = 0; y < nh; y += 1) {
    const y0 = Math.floor((y * img.h) / nh)
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * img.h) / nh))
    for (let x = 0; x < nw; x += 1) {
      const x0 = Math.floor((x * img.w) / nw)
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * img.w) / nw))
      let r = 0, g = 0, b = 0, n = 0
      for (let yy = y0; yy < y1; yy += 1) {
        for (let xx = x0; xx < x1; xx += 1) {
          const i = (yy * img.w + xx) * 3
          r += img.data[i]; g += img.data[i + 1]; b += img.data[i + 2]; n += 1
        }
      }
      const o = (y * nw + x) * 3
      out[o] = Math.round(r / n); out[o + 1] = Math.round(g / n); out[o + 2] = Math.round(b / n)
    }
  }
  return { w: nw, h: nh, data: out }
}

function chunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(zlib.crc32(body) >>> 0)
  return Buffer.concat([len, body, crc])
}

export function encodePng(img) {
  const { w, h, data } = img
  const stride = w * 3
  const raw = Buffer.alloc((stride + 1) * h)
  for (let y = 0; y < h; y += 1) {
    const o = y * (stride + 1)
    raw[o] = 2 // фильтр Up
    for (let i = 0; i < stride; i += 1) {
      const cur = data[y * stride + i]
      const up = y > 0 ? data[(y - 1) * stride + i] : 0
      raw[o + 1 + i] = (cur - up) & 255
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
    chunk('IEND', Buffer.alloc(0))
  ])
}

export function ppmToPng(buf, maxW = MAX_WIDTH) {
  const img = downscale(parsePpm(buf), maxW)
  return { png: encodePng(img), width: img.w, height: img.h }
}

// ---------- screenshot ----------
export async function screenshot(alias, signal) {
  const entry = screenEntry(alias)
  const name = 'la-' + crypto.randomBytes(8).toString('hex') + '.ppm'
  const remote = '/tmp/' + name
  const local = path.join(os.tmpdir(), name)
  try {
    await monitor(entry, ['screendump ' + remote], signal)
    if (signal?.aborted) throw new Error('прервано')
    const r = await run(SCP_EXE, [...sshBase(), `${config.sshUser}@${entry.node}:${remote}`, local], { timeoutMs: 60000, signal })
    if (r.error) throw new Error(r.error)
    if (r.status !== 0 || !fs.existsSync(local)) throw new Error('scp: ' + (r.stderr || 'не удалось скопировать снимок').trim().slice(0, 300))
    const conv = ppmToPng(fs.readFileSync(local))
    lastShot.set(alias, { w: conv.width, h: conv.height })
    return conv.png
  } finally {
    if (/^la-[0-9a-f]{16}\.ppm$/.test(name)) {
      await run(SSH_EXE, [...sshBase(), `${config.sshUser}@${entry.node}`, 'rm -f ' + remote], { timeoutMs: 15000 }).catch(() => {})
    }
    try { fs.unlinkSync(local) } catch { /* ignore */ }
  }
}

export function lastSize(alias) {
  return lastShot.get(alias) || null
}

// ---------- мышь ----------
export function tabletCoords(x, y, size) {
  const nx = Number(x), ny = Number(y)
  if (!Number.isFinite(nx) || !Number.isFinite(ny)) throw new Error('x и y должны быть числами')
  if (nx < 0 || ny < 0 || nx > size.w || ny > size.h) throw new Error(`координаты вне снимка (${size.w}x${size.h})`)
  return [Math.round((nx / size.w) * 32767), Math.round((ny / size.h) * 32767)]
}

// HMP mouse_button: битовая маска (1 левая, 2 правая, 4 средняя; проверено help mouse_button)
const BUTTONS = { left: 1, right: 2, middle: 4 }

export async function click(alias, x, y, button = 'left', double = false, signal) {
  const entry = screenEntry(alias)
  const size = lastShot.get(alias)
  if (!size) throw new Error('сначала сделайте screen_shot этого хоста')
  const mask = BUTTONS[String(button || 'left')]
  if (!mask) throw new Error('button: left, right или middle')
  const [tx, ty] = tabletCoords(x, y, size)
  const cmds = [`mouse_move ${tx} ${ty}`]
  for (let i = 0; i < (double ? 2 : 1); i += 1) cmds.push(`mouse_button ${mask}`, 'mouse_button 0')
  await monitor(entry, cmds, signal)
  return { clicked: { x: Number(x), y: Number(y), button: String(button || 'left'), double: !!double } }
}

// Только перемещение (для проверок)
export async function moveOnly(alias, tx, ty, signal) {
  await monitor(screenEntry(alias), [`mouse_move ${tx} ${ty}`], signal)
}

// ---------- клавиатура (раскладка US) ----------
const SHIFTED = {
  '!': '1', '@': '2', '#': '3', '$': '4', '%': '5', '^': '6', '&': '7', '*': '8', '(': '9', ')': '0',
  '_': 'minus', '+': 'equal', '{': 'bracket_left', '}': 'bracket_right', '|': 'backslash',
  ':': 'semicolon', '"': 'apostrophe', '~': 'grave_accent', '<': 'comma', '>': 'dot', '?': 'slash'
}
const PLAIN = {
  '-': 'minus', '=': 'equal', '[': 'bracket_left', ']': 'bracket_right', '\\': 'backslash',
  ';': 'semicolon', "'": 'apostrophe', '`': 'grave_accent', ',': 'comma', '.': 'dot', '/': 'slash',
  ' ': 'spc', '\n': 'ret', '\t': 'tab'
}

export function charToKey(ch) {
  if (/^[a-z0-9]$/.test(ch)) return ch
  if (/^[A-Z]$/.test(ch)) return 'shift-' + ch.toLowerCase()
  if (PLAIN[ch]) return PLAIN[ch]
  if (SHIFTED[ch]) return 'shift-' + SHIFTED[ch]
  return null
}

export function textToKeys(text) {
  const s = String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const out = []
  for (const ch of s) {
    const k = charToKey(ch)
    if (!k) throw new Error('символ вне ASCII: используйте remote_ps для текста с такими символами')
    out.push(k)
  }
  return out
}

const KEY_ALIASES = {
  enter: 'ret', return: 'ret', esc: 'esc', escape: 'esc', space: 'spc', tab: 'tab', backspace: 'backspace',
  delete: 'delete', del: 'delete', insert: 'insert', home: 'home', end: 'end', pageup: 'pgup', pgup: 'pgup',
  pagedown: 'pgdn', pgdn: 'pgdn', up: 'up', down: 'down', left: 'left', right: 'right',
  win: 'meta_l', windows: 'meta_l', super: 'meta_l', meta: 'meta_l', cmd: 'meta_l',
  ctrl: 'ctrl', control: 'ctrl', alt: 'alt', shift: 'shift', menu: 'menu', minus: 'minus', plus: 'shift-equal'
}

// 'ctrl-alt-delete', 'win+r', 'Enter', 'F5' -> строка для HMP sendkey
export function comboToKey(combo) {
  const parts = String(combo ?? '').trim().toLowerCase().split(/[-+]/).map((p) => p.trim())
  if (!parts.length || parts.some((p) => !p)) {
    if (String(combo).trim() === '-') return 'minus'
    throw new Error('неверная комбинация клавиш: ' + String(combo).slice(0, 40))
  }
  const mapped = parts.map((p) => {
    if (Object.hasOwn(KEY_ALIASES, p)) return KEY_ALIASES[p]
    if (/^f([1-9]|1[0-2])$/.test(p)) return p
    if (/^[a-z0-9]$/.test(p)) return p
    throw new Error('неизвестная клавиша: ' + p.slice(0, 20))
  })
  return mapped.join('-')
}

export async function typeText(alias, text, signal) {
  const entry = screenEntry(alias)
  if (typeof text !== 'string' || !text) throw new Error('text обязателен')
  if (text.length > MAX_TYPE_CHARS) throw new Error(`текст длиннее ${MAX_TYPE_CHARS} символов`)
  const keys = textToKeys(text)
  await monitor(entry, keys.map((k) => 'sendkey ' + k), signal)
  return { typed: keys.length }
}

export async function key(alias, combo, signal) {
  const entry = screenEntry(alias)
  const parts = String(combo ?? '').split(/\s+/).filter(Boolean)
  if (!parts.length || parts.length > 10) throw new Error('keys: от 1 до 10 комбинаций через пробел')
  const keys = parts.map(comboToKey)
  await monitor(entry, keys.map((k) => 'sendkey ' + k), signal)
  return { sent: keys }
}
