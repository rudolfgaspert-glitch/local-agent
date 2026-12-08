// Рисует assets/icon.png (32 px) и assets/icon.ico (PNG 256 + 32). Запуск вручную: node tools/make-icon.mjs
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const outDir = path.join(root, 'assets')
fs.mkdirSync(outDir, { recursive: true })

// Геометрия в единичном квадрате [0,1]
const BG = [0x1b, 0x2f, 0x7a]
const FG = [0xff, 0xff, 0xff]
const RADIUS = 0.2
const STROKE = 0.075 // половина толщины линии

function distSeg(px, py, ax, ay, bx, by) {
  const dx = bx - ax
  const dy = by - ay
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)))
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy))
}

function inRoundRect(x, y) {
  const cx = Math.min(Math.max(x, RADIUS), 1 - RADIUS)
  const cy = Math.min(Math.max(y, RADIUS), 1 - RADIUS)
  return Math.hypot(x - cx, y - cy) <= RADIUS
}

function inSymbol(x, y) {
  // ">" и "_" (символ командной строки)
  if (distSeg(x, y, 0.27, 0.30, 0.50, 0.50) <= STROKE) return true
  if (distSeg(x, y, 0.50, 0.50, 0.27, 0.70) <= STROKE) return true
  if (distSeg(x, y, 0.56, 0.72, 0.76, 0.72) <= STROKE) return true
  return false
}

function render(size) {
  const ss = 4
  const rgba = Buffer.alloc(size * size * 4)
  for (let j = 0; j < size; j++) {
    for (let i = 0; i < size; i++) {
      let a = 0, fgCount = 0
      for (let sj = 0; sj < ss; sj++) {
        for (let si = 0; si < ss; si++) {
          const x = (i + (si + 0.5) / ss) / size
          const y = (j + (sj + 0.5) / ss) / size
          if (inRoundRect(x, y)) {
            a++
            if (inSymbol(x, y)) fgCount++
          }
        }
      }
      const o = (j * size + i) * 4
      const total = ss * ss
      if (a === 0) continue
      const f = fgCount / a
      rgba[o] = Math.round(BG[0] * (1 - f) + FG[0] * f)
      rgba[o + 1] = Math.round(BG[1] * (1 - f) + FG[1] * f)
      rgba[o + 2] = Math.round(BG[2] * (1 - f) + FG[2] * f)
      rgba[o + 3] = Math.round((a / total) * 255)
    }
  }
  return rgba
}

function chunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(zlib.crc32(body) >>> 0)
  return Buffer.concat([len, body, crc])
}

function png(size) {
  const rgba = render(size)
  const raw = Buffer.alloc((size * 4 + 1) * size)
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8 // глубина
  ihdr[9] = 6 // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ])
}

function ico(images) {
  const head = Buffer.alloc(6)
  head.writeUInt16LE(0, 0)
  head.writeUInt16LE(1, 2)
  head.writeUInt16LE(images.length, 4)
  let offset = 6 + 16 * images.length
  const entries = []
  for (const { size, data } of images) {
    const e = Buffer.alloc(16)
    e[0] = size >= 256 ? 0 : size
    e[1] = size >= 256 ? 0 : size
    e.writeUInt16LE(1, 4) // planes
    e.writeUInt16LE(32, 6) // bpp
    e.writeUInt32LE(data.length, 8)
    e.writeUInt32LE(offset, 12)
    offset += data.length
    entries.push(e)
  }
  return Buffer.concat([head, ...entries, ...images.map((i) => i.data)])
}

const p256 = png(256)
const p32 = png(32)
fs.writeFileSync(path.join(outDir, 'icon.png'), p32)
fs.writeFileSync(path.join(outDir, 'icon.ico'), ico([{ size: 256, data: p256 }, { size: 32, data: p32 }]))
console.log('assets/icon.ico', fs.statSync(path.join(outDir, 'icon.ico')).size, 'bytes; assets/icon.png', p32.length, 'bytes')
