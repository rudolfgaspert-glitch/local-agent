import fs from 'node:fs'
import path from 'node:path'
import { appDataDir } from './config.js'

const SAFE_WORDS = [
  'test-connection', 'test-netconnection', 'test-path', 'resolve-dnsname',
  'select-object', 'select-string', 'where-object', 'foreach-object', 'sort-object',
  'measure-object', 'group-object', 'format-table', 'format-list', 'out-string',
  'convertto-json', 'convertfrom-json', 'write-output',
  'ping', 'ipconfig', 'nslookup', 'tracert', 'hostname', 'whoami', 'systeminfo',
  'netstat', 'arp', 'dir', 'ls', 'cat', 'type', 'echo', 'where',
  'git status', 'git log', 'git diff', 'node --version', 'nvidia-smi'
]

const FORBIDDEN = [
  />/, /`/, /\$\(/, /\.\w+\s*\(/, /::/,
  /\bInvoke-/i, /(^|[\s;|(])iex(\s|$)/i, /-EncodedCommand/i, /\bStart-Process/i,
  /\bRemove-/i, /\bSet-/i, /\bNew-/i, /\bStop-/i, /\bRestart-/i, /\bOut-File/i,
  /\bAdd-Content/i, /\bCopy-/i, /\bMove-/i, /\bRename-/i, /\bClear-/i,
  /\bFormat-Volume/i, /-Force\b/i
]

export function isSafeCommand(cmd, extra = []) {
  if (typeof cmd !== 'string' || !cmd.trim()) return false
  if (FORBIDDEN.some((re) => re.test(cmd))) return false
  const normalized = cmd.replace(/&&/g, ';')
  if (/(^|[\s;|])&/.test(normalized)) return false
  const allow = new Set([...SAFE_WORDS, ...extra.map((s) => String(s).trim().toLowerCase())])
  const segments = normalized.split(/\|\||\||;|\{|\}|\r?\n/)
  let seen = false
  for (const raw of segments) {
    const words = raw.trim().split(/\s+/).filter(Boolean)
    if (words.length === 0) continue
    seen = true
    if (words[0].startsWith('$')) {
      if (raw.includes('=')) return false
      continue
    }
    const first = words[0].toLowerCase()
    const two = words.slice(0, 2).join(' ').toLowerCase()
    const isGet = first.startsWith('get-') && first !== 'get-credential'
    if (!(isGet || allow.has(first) || allow.has(two))) return false
  }
  return seen
}

const LINUX_SAFE = [
  'pct list', 'pct status', 'pct config', 'qm list', 'qm status', 'qm config', 'pvesm status',
  'pveversion', 'pvecm status', 'systemctl status', 'systemctl is-active', 'systemctl list-units',
  'journalctl', 'df', 'free', 'uptime', 'cat', 'ls', 'tail', 'head', 'grep', 'wc', 'sort', 'uniq',
  'awk', 'ip', 'ping', 'ss', 'ps', 'top -bn1', 'hostname', 'uname', 'lsblk', 'zpool status',
  'zpool list', 'zfs list', 'sensors', 'nvidia-smi', 'date', 'whoami'
]
const LINUX_SAFE_SET = new Set(LINUX_SAFE)

const LINUX_FORBIDDEN = [
  />/, /`/, /\$\(/, /\bsed\b[^|;&\n]*\s-\w*i/, /\bsystem\s*\(/, /\bsort\b[^|;&\n]*\s-o\b/, /\bss\b[^|;&\n]*\s-\w*K/,
  /\b(tee|rm|reboot|shutdown|poweroff|kill|killall|pkill|apt|apt-get|dpkg|mv|cp|chmod|chown|dd|mkfs|wipefs)\b/,
  /--(vacuum\S*|rotate|flush)\b/
]
const IP_MUTATING = new Set(['add', 'del', 'delete', 'set', 'flush', 'change', 'replace', 'append'])

export function isSafeLinuxCommand(cmd) {
  if (typeof cmd !== 'string' || !cmd.trim()) return false
  if (LINUX_FORBIDDEN.some((re) => re.test(cmd))) return false
  // одиночный & запрещён (&& — разделитель)
  if (/&/.test(cmd.replace(/&&/g, ';'))) return false
  const segments = cmd.replace(/&&/g, ';').split(/\|\||\||;|\r?\n/)
  let seen = false
  for (const raw of segments) {
    let words = raw.trim().split(/\s+/).filter(Boolean)
    if (words.length === 0) continue
    seen = true
    if (words[0] === 'pct' && words[1] === 'exec') {
      const i = words.indexOf('--')
      if (i < 0 || i === words.length - 1) return false
      words = words.slice(i + 1)
    }
    const first = words[0]
    const two = words.slice(0, 2).join(' ')
    if (!(LINUX_SAFE_SET.has(first) || LINUX_SAFE_SET.has(two))) return false
    if (first === 'ip' && words.some((w) => IP_MUTATING.has(w))) return false
  }
  return seen
}

const READ_ONLY = new Set(['read_file', 'list_dir', 'search_files', 'job_status', 'job_list', 'ping', 'check_port', 'todo', 'ask_user', 'screen_shot', 'mem_search', 'mem_ls', 'mem_read', 'use_skill'])

// Действия на экране ВМ требуют подтверждения владельца в любом режиме, включая full.
const SCREEN_ACTIONS = new Set(['screen_click', 'screen_type', 'screen_key'])

// ---------- режим phone (ход с телефона): узкий белый список с проверкой аргументов ----------
const PHONE_BAD_CHARS = /[(){}@'",;|&`$<>%\r\n\t]/
const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/
const UNIT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,100}$/
const COUNT_FLAGS = new Set(['-n', '-c', '-count'])
const oneOf = (args, ...ok) => args.length === 0 || (args.length === 1 && ok.includes(args[0])) // флаги регистрозависимы

function pingArgsOk(args) {
  let host = 0
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]
    if (COUNT_FLAGS.has(a.toLowerCase())) {
      if (!/^\d{1,2}$/.test(args[i + 1] || '')) return false
      i += 1
    } else if (HOST_RE.test(a)) host += 1
    else return false
  }
  return host === 1
}

const PHONE_CMDS = {
  'ping': pingArgsOk,
  'test-connection': pingArgsOk,
  'test-netconnection': (a) => a.length === 1 && HOST_RE.test(a[0]),
  'ipconfig': (a) => a.length === 0 || (a.length === 1 && a[0].toLowerCase() === '/all'),
  'nslookup': (a) => a.length === 1 && HOST_RE.test(a[0]),
  'hostname': (a) => a.length === 0,
  'nvidia-smi': (a) => oneOf(a, '-q', '-L'),
  'git status': (a) => a.every((x) => /^(--short|--branch|-s|-b)$/.test(x)),
  'git log': (a) => a.every((x) => /^(--oneline|--short|--stat|--graph|-\d{1,2})$/.test(x)),
  'systemctl status': (a) => a.length === 1 && UNIT_RE.test(a[0]),
  'docker ps': (a) => oneOf(a, '-a'),
  'df': (a) => oneOf(a, '-h'),
  'uptime': (a) => oneOf(a, '-p')
}

export function isPhoneSafeCommand(cmd) {
  if (typeof cmd !== 'string' || !cmd.trim()) return false
  if (PHONE_BAD_CHARS.test(cmd) || FORBIDDEN.some((re) => re.test(cmd))) return false
  if (/\benv:|\bprintenv\b|-EncodedCommand/i.test(cmd)) return false
  const words = cmd.trim().split(/\s+/)
  const first = words[0].toLowerCase()
  const two = words.slice(0, 2).join(' ').toLowerCase()
  if (PHONE_CMDS[two]) return PHONE_CMDS[two](words.slice(2))
  if (PHONE_CMDS[first]) return PHONE_CMDS[first](words.slice(1))
  return false
}

const PHONE_FS = new Set(['read_file', 'list_dir', 'search_files'])
const PHONE_PATH_KEYS = ['path', 'dir', 'directory', 'root', 'cwd', 'file']

function insideCwd(p, cwd) {
  if (typeof p !== 'string' || !cwd) return false
  if (/^~|[%$]/.test(p)) return false
  const rel = path.relative(path.resolve(cwd), path.resolve(cwd, p))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

// Явный белый список: всё, чего здесь нет, в ходе phone — ask (без отката к режиму safe).
const PHONE_ALLOW_ALWAYS = new Set(['todo', 'ask_user', 'use_skill', 'mem_search', 'mem_ls', 'mem_read', 'phone_send', 'phone_note', 'ping', 'check_port'])

// search_files уходит в PowerShell: метасимволы и кавычки в pattern/path — только с подтверждением.
const SEARCH_BAD_CHARS = /[;|&$()<>`\r\n"'%{}@,\u2018\u2019\u201A\u201B\u201C\u201D]/
function searchArgsUnsafe(args) {
  return ['pattern', 'path'].some((k) => typeof args?.[k] === 'string' && SEARCH_BAD_CHARS.test(args[k]))
}

function decidePhone(name, args, mode, cwd, extra) {
  let raw = ''
  try { raw = JSON.stringify(args ?? {}) } catch { raw = '' }
  if (raw.includes('{{secret:')) return 'ask'
  if (mode === 'ask_all' && (name === 'phone_send' || name === 'phone_note' || (!PHONE_ALLOW_ALWAYS.has(name) && !PHONE_FS.has(name)))) return 'ask'
  if (PHONE_ALLOW_ALWAYS.has(name)) return 'allow'
  if (PHONE_FS.has(name)) {
    if (!cwd) return 'ask'
    if (name === 'search_files' && searchArgsUnsafe(args)) return 'ask'
    for (const k of PHONE_PATH_KEYS) {
      const v = args?.[k]
      if (v === undefined || v === null || v === '') continue
      if (!insideCwd(v, cwd)) return 'ask'
    }
    return 'allow'
  }
  if (name === 'write_file' || name === 'edit_file') {
    if (typeof args?.path !== 'string' || !args.path || !cwd || !insideCwd(args.path, cwd)) return 'ask'
    // данные приложения и ключи: только phone-work
    const target = path.resolve(cwd, args.path)
    const within = (dir) => { const rel = path.relative(path.resolve(dir), target); return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)) }
    if (within(appDataDir) && !within(path.join(appDataDir, 'phone-work'))) return 'ask'
    return 'allow'
  }
  if (name === 'run_command' || name === 'ssh' || name === 'remote_ps') return isPhoneSafeCommand(args?.command) ? 'allow' : 'ask'
  return 'ask' // memory_add/remove, mem_write, job_*, screen_*, worker-подобное и всё прочее
}

// ---------- режим review (круг проверки бригадира): только allow | ask ----------
export const REVIEW_MAX_EDIT_LINES = 30
const REVIEW_BAD_CMD_CHARS = /[;|&$()<>`\r\n"'%{}@,]/
const REVIEW_TEST_TARGET = /(^|[\\/])tests?[\\/]|[.\-_]test\.[cm]?js$|(^|[\\/])test(-[^\\/]*)?\.[cm]?js$/i
const REVIEW_PATH_RE = /^[A-Za-z0-9_.\-/\\:]+$/

// Белый список: только `node --check <файл>` и `node --test [путь]`.
export function isReviewCommand(cmd, cwd = '') {
  if (typeof cmd !== 'string') return false
  const c = cmd.trim()
  if (!c || REVIEW_BAD_CMD_CHARS.test(c) || c.includes('{{secret:')) return false
  const w = c.split(/\s+/)
  if (w[0] !== 'node') return false
  let target
  if (w[1] === '--check') {
    if (w.length !== 3) return false
    target = w[2]
  } else if (w[1] === '--test') {
    if (w.length === 2) return true
    if (w.length !== 3) return false
    target = w[2]
  } else return false
  if (target.startsWith('-') || !REVIEW_PATH_RE.test(target)) return false
  if (cwd && !insideCwd(target, cwd)) return false
  if (w[1] === '--test') {
    // цель — папка (без расширения .js/.mjs/.cjs) либо файл тестов
    const isFile = /\.[^\\/.]+$/.test(target)
    if (isFile && !REVIEW_TEST_TARGET.test(target)) return false
  }
  return true
}

const REVIEW_BAD_NAMES = [/^package\.json$/i, /lock/i, /\.test\./i, /[.\-_]test\.[cm]?js$/i, /^test(-[^\\/]*)?\.[cm]?js$/i, /\.config\./i, /\.key$/i, /\.pem$/i, /^\.env/i, /^id_/i, /^authorized_keys/i, /^known_hosts/i]
const REVIEW_BAD_DIRS = new Set(['test', 'tests', '__tests__', '.git', '.la-review-backup', 'node_modules'])

function lineCount(s) {
  return typeof s === 'string' && s !== '' ? s.split('\n').length : 0
}

// Можно ли в круге проверки править файл: { ok, reason }.
export function reviewEditAllowed(p, cwd, oldText, newText, appData = appDataDir) {
  const no = (reason) => ({ ok: false, reason })
  if (typeof p !== 'string' || !p || !cwd) return no('path')
  if (!insideCwd(p, cwd)) return no('outside cwd')
  const target = path.resolve(cwd, p)
  const within = (dir) => { const rel = path.relative(path.resolve(dir), target); return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)) }
  if (appData && within(appData)) return no('app data')
  // чувствительные места: любой сегмент пути с точки (.ssh, .claude, .git, .config), AppData, папка программы
  const root = path.parse(target).root
  if (target.slice(root.length).split(/[\\/]+/).some((x) => x.startsWith('.'))) return no('hidden folder')
  for (const d of [process.env.APPDATA, process.env.LOCALAPPDATA]) if (d && within(d)) return no('app data')
  const exec = process.execPath
  if (exec && !/^node(\.exe)?$/i.test(path.basename(exec)) && within(path.dirname(exec))) return no('program folder')
  const rel = path.relative(path.resolve(cwd), target)
  const parts = rel.split(/[\\/]+/)
  if (parts.slice(0, -1).some((s) => REVIEW_BAD_DIRS.has(s.toLowerCase()))) return no('forbidden directory')
  if (REVIEW_BAD_NAMES.some((re) => re.test(parts[parts.length - 1]))) return no('forbidden file')
  try { if (!fs.statSync(target).isFile()) return no('not a file') } catch { return no('file does not exist') }
  if (typeof oldText !== 'string' || typeof newText !== 'string') return no('old_text/new_text')
  if (lineCount(oldText) + lineCount(newText) > REVIEW_MAX_EDIT_LINES) return no('change over ' + REVIEW_MAX_EDIT_LINES + ' lines')
  return { ok: true, reason: '' }
}

function decideReview(name, args, cwd) {
  let raw = ''
  try { raw = JSON.stringify(args ?? {}) } catch { raw = '' }
  if (raw.includes('{{secret:')) return 'ask'
  if (REVIEW_FREE.has(name)) return 'allow'
  if (PHONE_FS.has(name)) {
    if (!cwd) return 'ask'
    if (name === 'search_files' && searchArgsUnsafe(args)) return 'ask'
    for (const k of PHONE_PATH_KEYS) {
      const v = args?.[k]
      if (v === undefined || v === null || v === '') continue
      if (!insideCwd(v, cwd)) return 'ask'
    }
    return 'allow'
  }
  if (name === 'edit_file') return reviewEditAllowed(args?.path, cwd, args?.old_text, args?.new_text).ok ? 'allow' : 'ask'
  if (name === 'run_command') return isReviewCommand(args?.command, cwd) ? 'allow' : 'ask'
  return 'ask'
}
const REVIEW_FREE = new Set(['todo', 'use_skill', 'mem_search', 'mem_ls', 'mem_read', 'review_propose', 'review_report'])

export function decide(name, args, mode, cwd, extra = [], turnMode = '') {
  if (SCREEN_ACTIONS.has(name)) return 'ask'
  if (turnMode === 'phone') return decidePhone(name, args, mode, cwd, extra)
  if (turnMode === 'review') return decideReview(name, args, cwd)
  if (mode === 'full') return 'allow'
  if (READ_ONLY.has(name)) return 'allow'
  if (mode === 'ask_all') return 'ask'
  // safe
  if (name === 'job_stop' || name === 'phone_send' || name === 'phone_note') return 'allow'
  if (name === 'run_command' || name === 'remote_ps' || name === 'job_start') return isSafeCommand(args?.command, extra) ? 'allow' : 'ask'
  if (name === 'memory_add' || name === 'memory_remove') return 'allow'
  if (name === 'ssh') return isSafeLinuxCommand(args?.command) ? 'allow' : 'ask'
  if (name === 'write_file' || name === 'edit_file') {
    if (typeof args?.path !== 'string' || !args.path) return 'ask'
    const rel = path.relative(path.resolve(cwd), path.resolve(cwd, args.path))
    return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? 'allow' : 'ask'
  }
  return 'ask'
}
