// Проверка: все файлы src/i18n/*.json имеют одинаковый набор ключей и валидный JSON.
// Запуск: node src/i18n/check.mjs  (или npm run check:i18n)
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const dir = path.dirname(fileURLToPath(import.meta.url))
const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort()

function flatten(node, prefix, out) {
  for (const [k, v] of Object.entries(node || {})) {
    const key = prefix ? prefix + '.' + k : k
    if (v && typeof v === 'object') flatten(v, key, out)
    else out.add(key)
  }
  return out
}

if (!files.length) {
  console.error('нет файлов i18n в ' + dir)
  process.exit(1)
}

const sets = new Map()
let bad = false
for (const file of files) {
  let data
  try {
    data = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'))
  } catch (err) {
    console.error(`✗ ${file}: невалидный JSON — ${err.message}`)
    bad = true
    continue
  }
  sets.set(file, flatten(data, '', new Set()))
}

// Эталон — файл с наибольшим набором ключей: если ключ пропущен в нескольких файлах,
// расхождение будет видно у остальных, а не спрятано за «эталон без ключа».
const reference = files.reduce((best, f) => ((sets.get(f)?.size || 0) > (sets.get(best)?.size || 0) ? f : best), files[0])
const refKeys = sets.get(reference)
for (const file of files) {
  const keys = sets.get(file)
  if (!keys) continue
  const missing = [...refKeys].filter((k) => !keys.has(k))
  const extra = [...keys].filter((k) => !refKeys.has(k))
  if (missing.length || extra.length) {
    bad = true
    console.error(`✗ ${file} отличается от ${reference}:`)
    if (missing.length) console.error(`  нет ключей (${missing.length}): ${missing.join(', ')}`)
    if (extra.length) console.error(`  лишние ключи (${extra.length}): ${extra.join(', ')}`)
  } else {
    console.log(`✓ ${file}: ${keys.size} ключей, набор совпадает с ${reference}`)
  }
}

const totalKeys = refKeys.size
console.log(bad ? '\nКлючи расходятся.' : `\nВсе ${files.length} файлов i18n имеют одинаковый набор ключей (${totalKeys}).`)
process.exit(bad ? 1 : 0)