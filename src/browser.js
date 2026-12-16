// Поиск Chromium-браузера для окна --app. Только Windows, синхронно.
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync, spawn } from 'node:child_process'

const APP_PATHS_KEY = 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\'
const REG_NAMES = [
  ['msedge.exe', 'edge'],
  ['chrome.exe', 'chrome'],
  ['brave.exe', 'brave'],
  ['vivaldi.exe', 'vivaldi'],
  ['browser.exe', 'yandex']
]

function regDefault(hive, exe) {
  try {
    const out = execFileSync('reg', ['query', `${hive}\\${APP_PATHS_KEY}${exe}`, '/ve'], {
      windowsHide: true,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    })
    const m = out.match(/REG_SZ\s+(.+)$/m)
    if (!m) return null
    return m[1].trim().replace(/^"|"$/g, '')
  } catch {
    return null
  }
}

function fixedPaths() {
  const pf = process.env.ProgramFiles || 'C:\\Program Files'
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
  const local = process.env.LOCALAPPDATA || ''
  const list = [
    ['edge', [path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe')]],
    ['chrome', [path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'), path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'), path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe')]],
    ['brave', [path.join(pf, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'), path.join(local, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe')]],
    ['yandex', [path.join(local, 'Yandex', 'YandexBrowser', 'Application', 'browser.exe')]]
  ]
  return list
}

export function findAppBrowser() {
  const custom = process.env.LOCAL_AGENT_BROWSER
  if (custom && fs.existsSync(custom)) return { exe: custom, name: 'custom' }

  for (const [exe, name] of REG_NAMES) {
    for (const hive of ['HKCU', 'HKLM']) {
      const p = regDefault(hive, exe)
      if (p && fs.existsSync(p)) return { exe: p, name }
    }
  }

  for (const [name, paths] of fixedPaths()) {
    const p = paths.find((x) => fs.existsSync(x))
    if (p) return { exe: p, name }
  }
  return null
}

// Закрывает окна --app с этим профилем (только Windows). Профиль передаётся через переменную окружения.
export function closeAppWindows(profileDir) {
  if (process.platform !== 'win32' || !profileDir) return
  const script = "$p = $env:LA_PROFILE; Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('--user-data-dir=' + $p) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
  try {
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true,
      timeout: 5000,
      stdio: 'ignore',
      env: { ...process.env, LA_PROFILE: profileDir }
    })
  } catch {
    // ошибки игнорируем: окно могло уже закрыться
  }
}

export function openAppWindow(url, profileDir, size) {
  const found = findAppBrowser()
  if (found) {
    spawn(found.exe, [
      `--app=${url}`,
      `--user-data-dir=${profileDir}`,
      `--window-size=${size}`,
      '--no-first-run',
      '--no-default-browser-check'
    ], { detached: true, windowsHide: false, stdio: 'ignore' }).unref()
    return found.name
  }
  spawn('cmd', ['/c', 'start', '', url], { detached: true, windowsHide: true, stdio: 'ignore' }).unref()
  return 'default'
}
