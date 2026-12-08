// Режимы установки и удаления. Тот же exe, что и сама программа (см. gui.js).
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { openAppWindow } from './browser.js'
import { defaultToolRules } from './agent.js'
import { profile } from './profile.js'
import { config, applyPrompt, applySavedLanguage, settingsFile, isLang } from './config.js'
import { LANGS, DEFAULT_LANG, t, dict, currentLang } from './i18n/index.js'

const HOST = '127.0.0.1'
const PORT = 8778
const URL_BASE = `http://${HOST}:${PORT}`
const ALLOWED_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`])
const ALLOWED_ORIGINS = new Set([`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`])
const APP_PORT = 8777
const LNK_NAME = 'Local Agent.lnk'
const REG_KEY = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\LocalAgent'

export function detectSetupMode() {
  const argv = process.argv.slice(1)
  if (argv.includes('--uninstall')) return 'uninstall'
  if (argv.includes('--install')) return 'install'
  const name = path.basename(process.execPath || '').toLowerCase()
  if (name.includes('setup')) return 'install'
  return null
}

function here() {
  return path.dirname(fileURLToPath(import.meta.url))
}

// В сборке (build.mjs) подставляются строками; в dev-режиме читаем файлы.
// __LANG_CODE__, __APP_TITLE__ и __I18N__ заменяются на язык, выбранный в настройках (или сохранённый установщиком).
function getSetupHtml() {
  const html = typeof __SETUP_HTML__ !== 'undefined'
    ? __SETUP_HTML__
    : fs.readFileSync(path.join(here(), 'setup.html'), 'utf8')
  const code = currentLang()
  const dictJson = JSON.stringify(dict(code)).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
  return html
    .split('__I18N__').join(dictJson)
    .split('__LANG_CODE__').join(code)
    .split('__APP_TITLE__').join(t('meta.title'))
}

function getIconBuffer() {
  if (typeof __ICON_B64__ !== 'undefined') return Buffer.from(__ICON_B64__, 'base64')
  return fs.readFileSync(path.join(here(), '..', 'assets', 'icon.ico'))
}

function installDir() {
  const base = process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || '.', 'AppData', 'Local')
  return path.join(base, 'Programs', 'LocalAgent')
}

function dataDir() {
  return path.join(process.env.LOCALAPPDATA || process.env.TEMP || '.', 'local-agent')
}

// ---------- скрытый PowerShell; параметры только через переменные окружения ----------
function runPs(script, env) {
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...env }
    })
    let out = ''
    let err = ''
    const timer = setTimeout(() => { child.kill(); reject(new Error('PowerShell: таймаут')) }, 30000)
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { err += d })
    child.on('error', (e) => { clearTimeout(timer); reject(e) })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve(out.trim())
      else reject(new Error('PowerShell завершился с кодом ' + code + (err ? ': ' + err.trim().slice(0, 300) : '')))
    })
  })
}

const PS_SHORTCUTS = [
  '$ErrorActionPreference = "Stop"',
  '$w = New-Object -ComObject WScript.Shell',
  '$dirs = @()',
  'if ($env:LA_DESKTOP -eq "1") { $dirs += [Environment]::GetFolderPath("Desktop") }',
  'if ($env:LA_STARTMENU -eq "1") { $dirs += (Join-Path $env:APPDATA "Microsoft\\Windows\\Start Menu\\Programs") }',
  'foreach ($d in $dirs) {',
  '  $s = $w.CreateShortcut((Join-Path $d $env:LA_LNK))',
  '  $s.TargetPath = $env:LA_TARGET',
  '  $s.WorkingDirectory = $env:USERPROFILE',
  '  $s.IconLocation = $env:LA_ICON',
  '  $s.Description = "Local Agent"',
  '  $s.Save()',
  '}'
].join('\n')

const PS_REGISTER = [
  '$ErrorActionPreference = "Stop"',
  '$k = $env:LA_REGKEY',
  'New-Item -Path $k -Force | Out-Null',
  'Set-ItemProperty -Path $k -Name DisplayName -Value $env:LA_NAME -Type String',
  'Set-ItemProperty -Path $k -Name DisplayVersion -Value $env:LA_VERSION -Type String',
  'Set-ItemProperty -Path $k -Name Publisher -Value $env:LA_PUBLISHER -Type String',
  'Set-ItemProperty -Path $k -Name InstallLocation -Value $env:LA_DIR -Type String',
  'Set-ItemProperty -Path $k -Name DisplayIcon -Value $env:LA_ICON -Type String',
  'Set-ItemProperty -Path $k -Name UninstallString -Value $env:LA_UNINSTALL -Type String',
  'Set-ItemProperty -Path $k -Name NoModify -Value 1 -Type DWord',
  'Set-ItemProperty -Path $k -Name NoRepair -Value 1 -Type DWord',
  'Set-ItemProperty -Path $k -Name EstimatedSize -Value ([int]$env:LA_SIZE) -Type DWord'
].join('\n')

const PS_UNREGISTER = [
  '$ErrorActionPreference = "SilentlyContinue"',
  '$dirs = @([Environment]::GetFolderPath("Desktop"), (Join-Path $env:APPDATA "Microsoft\\Windows\\Start Menu\\Programs"))',
  'foreach ($d in $dirs) { Remove-Item -LiteralPath (Join-Path $d $env:LA_LNK) -Force }',
  'Remove-Item -LiteralPath $env:LA_REGKEY -Recurse -Force'
].join('\n')

async function appIsRunning() {
  try {
    const response = await fetch(`http://127.0.0.1:${APP_PORT}/api/ping`, { signal: AbortSignal.timeout(1500) })
    return (await response.text()).trim() === 'local-agent'
  } catch {
    return false
  }
}

async function doInstall(opts, version) {
  const dir = installDir()
  const target = path.join(dir, 'local-agent.exe')
  const iconPath = path.join(dir, 'icon.ico')
  const self = process.execPath
  if (path.basename(self).toLowerCase() === 'node.exe') {
    throw new Error(t('setup.exeOnlyInstall') + ' (' + path.basename(process.execPath) + ')')
  }
  fs.mkdirSync(dir, { recursive: true })
  if (path.resolve(self).toLowerCase() !== path.resolve(target).toLowerCase()) fs.copyFileSync(self, target)
  fs.writeFileSync(iconPath, getIconBuffer())
  if (opts.desktop || opts.startMenu) {
    await runPs(PS_SHORTCUTS, {
      LA_DESKTOP: opts.desktop ? '1' : '0',
      LA_STARTMENU: opts.startMenu ? '1' : '0',
      LA_LNK: LNK_NAME,
      LA_TARGET: target,
      LA_ICON: iconPath
    })
  }
  await runPs(PS_REGISTER, {
    LA_REGKEY: REG_KEY,
    LA_VERSION: String(version),
    LA_NAME: profile.name === 'github' ? 'Local Agent' : `Local Agent (${profile.name})`,
    LA_PUBLISHER: profile.publisher,
    LA_DIR: dir,
    LA_ICON: iconPath,
    LA_UNINSTALL: `"${target}" --uninstall`,
    LA_SIZE: String(Math.ceil((fs.statSync(target).size + fs.statSync(iconPath).size) / 1024))
  })
  if (opts.launch) {
    spawn(target, [], { detached: true, stdio: 'ignore', windowsHide: false, cwd: process.env.USERPROFILE || undefined }).unref()
  }
}

async function doUninstall(opts) {
  const dir = installDir()
  await runPs(PS_UNREGISTER, { LA_LNK: LNK_NAME, LA_REGKEY: REG_KEY })
  if (opts.purge) fs.rmSync(dataDir(), { recursive: true, force: true })
  if (fs.existsSync(dir) && path.basename(dir) === 'LocalAgent') {
    // собственный exe удалить нельзя, пока он работает: отложенно, отдельным скрытым процессом
    spawn('cmd.exe', ['/c', `ping -n 3 127.0.0.1 >nul & rmdir /s /q "${dir}"`], {
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
      windowsVerbatimArguments: true
    }).unref()
  }
}

function openWindow(noWindow) {
  if (noWindow) return
  const profile = path.join(process.env.TEMP || process.env.LOCALAPPDATA || '.', 'local-agent-setup-edge')
  openAppWindow(URL_BASE, profile, '640,560')
}

// ---------- промпт, правила, образцы и язык: читаются из settings.json, записываются тем же файлом ----------
const PROMPT_KEYS = ['systemPrompt', 'toolRules', 'behaviourExamples']
// В образцах поведения отступы значимы: срезается только пустая строка в конце.
const TRIM_KEYS = ['systemPrompt', 'toolRules']

const trimValue = (k, v) => (TRIM_KEYS.includes(k) ? String(v).trim() : String(v).replace(/\s+$/, ''))

// Значения по умолчанию для подсказок полей и кнопки «Сбросить по умолчанию» — на текущем языке.
function promptDefaults() {
  return {
    builtInPrompt: t('prompt.builtIn'),
    builtInToolRules: defaultToolRules(),
    builtInExamples: t('prompt.defaultExamples')
  }
}

function readSetupSettings() {
  let loaded = {}
  try {
    loaded = JSON.parse(fs.readFileSync(settingsFile, 'utf8'))
  } catch {
    loaded = {}
  }
  const result = { language: LANGS.includes(loaded.language) ? loaded.language : DEFAULT_LANG }
  for (const k of PROMPT_KEYS) {
    if (typeof loaded[k] !== 'string') continue
    const v = trimValue(k, loaded[k])
    if (v) result[k] = v
  }
  return result
}

// Сохранить только промпт, правила, образцы и язык — остальные поля settings.json не трогаем.
function savePromptSettings(patch) {
  let saved = {}
  try {
    saved = JSON.parse(fs.readFileSync(settingsFile, 'utf8'))
  } catch {
    saved = {}
  }
  const next = { ...saved }
  for (const k of [...PROMPT_KEYS, 'language']) {
    if (patch[k] === undefined) continue
    const v = trimValue(k, patch[k])
    if (v) next[k] = v
    else delete next[k]
  }
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true })
  fs.writeFileSync(settingsFile, JSON.stringify(next, null, 2), 'utf8')
  applySavedLanguage(next)
  applyPrompt(next)
  return {
    language: next.language || DEFAULT_LANG,
    systemPrompt: config.systemPrompt,
    toolRules: config.toolRules,
    behaviourExamples: config.behaviourExamples
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (c) => {
      size += c.length
      if (size > 100000) { reject(new Error(t('setup.tooLarge'))); req.destroy(); return }
      chunks.push(c)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      if (!raw) return resolve({})
      try { resolve(JSON.parse(raw)) } catch { reject(new Error(t('setup.badJson'))) }
    })
    req.on('error', reject)
  })
}

export function runSetup(mode, { noWindow = false, version = 'dev', log = () => {} } = {}) {
  // Язык и промпт из settings.json: окно мастером показывается на этом языке.
  const setupSettings = readSetupSettings()
  applySavedLanguage(setupSettings)
  applyPrompt(setupSettings)
  let lastSeen = Date.now()
  let everSeen = false
  let working = false

  const json = (res, code, data) => {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(JSON.stringify(data))
  }

  const server = http.createServer(async (req, res) => {
    if (!ALLOWED_HOSTS.has(String(req.headers.host || '').toLowerCase()) ||
        (req.headers.origin && !ALLOWED_ORIGINS.has(req.headers.origin))) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end(t('ui.forbidden'))
      return
    }
    const url = new URL(req.url, URL_BASE)
    const route = `${req.method} ${url.pathname}`
    try {
      switch (route) {
        case 'GET /':
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
          res.end(getSetupHtml())
          return
        case 'GET /api/info': {
          lastSeen = Date.now()
          everSeen = true
          return json(res, 200, {
            mode,
            version,
            installDir: installDir(),
            installed: fs.existsSync(path.join(installDir(), 'local-agent.exe')),
            running: await appIsRunning(),
            canInstall: path.basename(process.execPath).toLowerCase() !== 'node.exe'
          })
        }
        case 'GET /api/i18n': {
          // Словарь для смены языка без перезагрузки: /api/i18n?lang=en
          const want = String(url.searchParams.get('lang') || '').toLowerCase()
          if (want && !isLang(want)) return json(res, 400, { error: t('ui.badLanguage') })
          const code = want && isLang(want) ? want : currentLang()
          return json(res, 200, dict(code))
        }
        case 'POST /api/prompt': {
          // Промпт, правила, образцы и язык из мастера установки — в settings.json, до установки программы.
          const body = await readBody(req)
          const patch = {}
          if (body.language !== undefined) {
            if (typeof body.language !== 'string' || !isLang(body.language.trim())) return json(res, 400, { error: t('ui.badLanguage') })
            patch.language = body.language.trim()
          }
          for (const k of PROMPT_KEYS) {
            if (body[k] === undefined) continue
            if (typeof body[k] !== 'string') return json(res, 400, { error: t('ui.badField') + ' ' + k })
            patch[k] = body[k]
          }
          const saved = savePromptSettings(patch)
          return json(res, 200, { ok: true, ...saved, ...promptDefaults() })
        }
        case 'GET /api/prompt': {
          return json(res, 200, {
            language: config.language,
            langs: LANGS,
            systemPrompt: config.systemPrompt,
            toolRules: config.toolRules,
            behaviourExamples: config.behaviourExamples,
            ...promptDefaults()
          })
        }
        case 'POST /api/install': {
          if (mode !== 'install') return json(res, 400, { error: t('setup.notInstallMode') })
          if (working) return json(res, 409, { error: t('setup.alreadyWorking') })
          if (await appIsRunning()) return json(res, 409, { error: 'running' })
          const body = await readBody(req)
          working = true
          try {
            await doInstall({ desktop: body.desktop !== false, startMenu: body.startMenu !== false, launch: body.launch !== false }, version)
          } finally {
            working = false
          }
          return json(res, 200, { ok: true })
        }
        case 'POST /api/uninstall': {
          if (mode !== 'uninstall') return json(res, 400, { error: t('setup.notUninstallMode') })
          if (working) return json(res, 409, { error: t('setup.alreadyWorking') })
          if (await appIsRunning()) return json(res, 409, { error: 'running' })
          const body = await readBody(req)
          working = true
          try {
            await doUninstall({ purge: body.purge === true })
          } catch (err) {
            working = false
            throw err
          }
          json(res, 200, { ok: true })
          setTimeout(() => process.exit(0), 800)
          return
        }
        case 'POST /api/exit':
          json(res, 200, { ok: true })
          setTimeout(() => process.exit(0), 200)
          return
        default:
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
          res.end(t('ui.notFound'))
      }
    } catch (err) {
      log('setup: ' + (err?.stack || err))
      if (!res.headersSent) json(res, 500, { error: String(err?.message || err) })
      else res.end()
    }
  })

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      log(`setup: порт ${PORT} занят (возможно, окно установки уже открыто)`)
      openWindow(noWindow)
      setTimeout(() => process.exit(0), 500)
      return
    }
    log('setup: ' + (err?.stack || err))
    process.exit(1)
  })

  server.listen(PORT, HOST, () => {
    log(`local-agent ${mode}: ${URL_BASE}`)
    openWindow(noWindow)
    if (!noWindow) {
      setInterval(() => {
        if (working) return
        const idle = Date.now() - lastSeen
        if (idle >= (everSeen ? 15000 : 60000)) process.exit(0)
      }, 1000).unref?.()
    }
  })
}
