// Навыки агента: папки <папка навыков>/<имя>/SKILL.md с frontmatter name/description.
// Файлы навыков читаются на месте (общие с Claude), не копируются. Сканирование дешёвое
// и выполняется при каждом ходе агента и при открытии настроек.
import fs from 'node:fs'
import path from 'node:path'
import { config, appDataDir } from './config.js'
import { expandEnv } from './profile.js'
import { t } from './i18n/index.js'

const DESC_MAX = 300

// Значение ключа frontmatter: обычная строка, "кавычки"/'кавычки', блок > или |, продолжение с отступом.
function parseFrontmatter(text) {
  const lines = String(text).replace(/^\uFEFF/, '').split(/\r?\n/)
  if (lines[0]?.trim() !== '---') return {}
  const out = {}
  let i = 1
  while (i < lines.length && lines[i].trim() !== '---') {
    const m = /^([A-Za-z_][\w-]*):[ \t]*(.*)$/.exec(lines[i])
    i += 1
    if (!m) continue
    const rest = []
    while (i < lines.length && lines[i].trim() !== '---' && (lines[i] === '' || /^\s/.test(lines[i]))) {
      rest.push(lines[i].trim())
      i += 1
    }
    let head = m[2].trim()
    let value
    const block = /^([>|])[+-]?\d*$/.exec(head)
    if (block) {
      value = block[1] === '|' ? rest.join('\n').trim() : rest.join(' ').replace(/\s+/g, ' ').trim()
    } else {
      value = [head, ...rest].filter(Boolean).join(' ')
      const q = value[0]
      if ((q === '"' || q === "'") && value.length >= 2 && value.endsWith(q)) {
        value = value.slice(1, -1)
        value = q === '"' ? value.replace(/\\(["\\])/g, '$1').replace(/\\n/g, ' ') : value.replace(/''/g, "'")
      }
    }
    out[m[1]] = value
  }
  return out
}

export function skillDirList(dirs) {
  const builtin = path.normalize(path.join(appDataDir, 'skills'))
  const key = (d) => d.toLowerCase()
  const seen = new Set([key(builtin)])
  const out = []
  for (const d of (dirs || config.skillDirs || []).map((d) => path.normalize(expandEnv(d))).filter(Boolean)) {
    if (seen.has(key(d))) continue
    seen.add(key(d))
    out.push(d)
  }
  out.push(builtin)
  return out
}

// Все найденные навыки: [{name, description, dir, file, enabled}]. При совпадении имён побеждает
// папка, стоящая раньше в списке. Отсутствующие папки пропускаются.
export function scanSkills(dirs) {
  const found = []
  const seen = new Set()
  const off = new Set(config.disabledSkills || [])
  for (const root of skillDirList(dirs)) {
    let entries
    try { entries = fs.readdirSync(root, { withFileTypes: true }) } catch { continue }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const e of entries) {
      if (!e.isDirectory()) continue
      const dir = path.join(root, e.name)
      const file = path.join(dir, 'SKILL.md')
      let text
      try { text = fs.readFileSync(file, 'utf8') } catch { continue }
      const fm = parseFrontmatter(text)
      const name = String(fm.name || e.name).trim()
      if (!name || seen.has(name)) continue
      seen.add(name)
      let description = String(fm.description || '').replace(/\s+/g, ' ').trim()
      if (description.length > DESC_MAX) description = description.slice(0, DESC_MAX - 1).trimEnd() + '…'
      found.push({ name, description, dir, file, enabled: !off.has(name) })
    }
  }
  return found
}

export function enabledSkills() {
  return scanSkills().filter((s) => s.enabled)
}

// Блок системного промпта; пусто, если включённых навыков нет.
export function skillsBlock() {
  const list = enabledSkills()
  if (list.length === 0) return ''
  return `${t('prompt.skillsHead')}\n${list.map((s) => `- ${s.name}: ${s.description}`).join('\n')}\n${t('prompt.skillsRule')}`
}

function listFiles(root, limit = 80) {
  const out = []
  const walk = (d) => {
    let entries
    try { entries = fs.readdirSync(d, { withFileTypes: true }) } catch { return }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (out.length >= limit) return
      const p = path.join(d, e.name)
      if (e.isDirectory()) walk(p)
      else out.push(p)
    }
  }
  walk(root)
  return out
}

// Инструмент use_skill {name}: текст SKILL.md и список файлов папки навыка (читаются read_file).
export function useSkill({ name }) {
  const want = String(name ?? '').trim()
  const list = enabledSkills()
  const skill = list.find((s) => s.name === want)
  if (!skill) return { error: t('ui.skillUnknown', { name: want, list: list.map((s) => s.name).join(', ') || '-' }) }
  let text
  try { text = fs.readFileSync(skill.file, 'utf8') } catch (err) { return { error: String(err.message || err) } }
  const max = config.maxOutputChars
  const content = text.length > max ? text.slice(0, max) + `\n... (truncated, ${text.length} chars; read_file ${skill.file} offset/limit)` : text
  return { name: skill.name, dir: skill.dir, content, files: listFiles(skill.dir) }
}
