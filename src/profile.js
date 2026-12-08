// Профиль сборки: значения по умолчанию (адрес модели, SSH, издатель). В сборке __PROFILE__ подставляется
// объектом (build.mjs); в dev-режиме: env LOCAL_AGENT_PROFILE > первый profiles/*.local.json > profiles/github.json.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export function expandEnv(value) {
  return String(value ?? '').replace(/%([A-Za-z0-9_]+)%/g, (m, name) => process.env[name] ?? m)
}

function loadProfile() {
  if (typeof __PROFILE__ !== 'undefined') return __PROFILE__
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
  let locals = []
  try {
    locals = fs.readdirSync(path.join(root, 'profiles')).filter((f) => f.endsWith('.local.json')).sort().map((f) => path.join(root, 'profiles', f))
  } catch {
    // нет папки profiles
  }
  const candidates = [
    process.env.LOCAL_AGENT_PROFILE ? path.resolve(process.env.LOCAL_AGENT_PROFILE) : '',
    ...locals,
    path.join(root, 'profiles', 'github.json')
  ].filter(Boolean)
  for (const file of candidates) {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch {
      // следующий кандидат
    }
  }
  return {}
}

const raw = loadProfile()

export const profile = {
  name: String(raw.name || 'github'),
  baseUrl: expandEnv(raw.baseUrl),
  model: expandEnv(raw.model),
  sshHosts: Array.isArray(raw.sshHosts)
    ? raw.sshHosts.filter((h) => h && h.host).map((h) => ({ alias: String(h.alias ?? '').replace(/^\./, ''), host: String(h.host) }))
    : [],
  winHosts: Array.isArray(raw.winHosts) ? raw.winHosts : [],
  sshUser: String(raw.sshUser || 'root'),
  sshKey: expandEnv(raw.sshKey),
  publisher: String(raw.publisher || 'Local Agent'),
  defaultMode: ['safe', 'ask_all', 'full'].includes(raw.defaultMode) ? raw.defaultMode : 'safe',
  networkHint: String(raw.networkHint || ''),
  // Центр памяти (необязательно): файл конфигурации и адрес по умолчанию. Пусто = функция выключена.
  memConfig: expandEnv(raw.memConfig),
  memBase: expandEnv(raw.memBase),
  // Папки навыков по умолчанию (раскрываются %ПЕРЕМЕННЫЕ%); порядок = приоритет при совпадении имён.
  skillDirs: Array.isArray(raw.skillDirs) ? raw.skillDirs.map(String).filter(Boolean) : ['%USERPROFILE%\\.claude\\skills']
}
