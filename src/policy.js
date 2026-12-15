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
  /\bFormat-Volume/i, /-Force/i, /@\(/,
  /\.\s*[$(]/, /['")]\s*\(/
]

const PS_FORBIDDEN = [
  /-(Install|AutoReboot|IgnoreReboot|Download|Hide|AcceptAll)\b/i, /\bGet-WUInstall\b/i,
  /\bGet-(WindowsUpdate\w*|WU\w*)\b[^|;\r\n]*\s-/i,
  /-(LogPath|DestinationPath|Destination|RegistryConfigFilePath|OutFile|OutputPath)/i,
]
const GET_SAFE = new Set(('get-process get-service get-childitem get-content get-item get-itemproperty get-date get-location get-psdrive ' +
  'get-volume get-disk get-physicaldisk get-partition get-computerinfo get-hotfix get-netadapter get-netipaddress get-netipconfiguration ' +
  'get-netroute get-nettcpconnection get-netfirewallrule get-dnsclientserveraddress get-ciminstance get-wmiobject get-winevent get-eventlog ' +
  'get-counter get-scheduledtask get-acl get-filehash get-command get-help get-module get-timezone get-culture get-host get-localuser ' +
  'get-localgroup get-localgroupmember get-smbshare get-printer get-printerport get-printerdriver get-printjob get-windowsupdate get-wuhistory').split(' '))
const FOREACH_RE = /\bforeach(?:-object)?\b/gi
const NVSMI_ARG_RE = /^(-q|-L|-i|\d+|-d|[A-Z,]+|--query-gpu=\S+|--format=\S+|--id=\d+|--query-compute-apps=\S+)$/
const nvsmiArgsOk = (args) => args.every((a) => NVSMI_ARG_RE.test(a))

// ForEach-Object / foreach допустим только с блоком { } или -Process { } (проверка по всей строке, до разбиения по { })
function psForEachUnsafe(cmd) {
  for (const m of cmd.matchAll(FOREACH_RE)) {
    if (!/^\s*(\{|-Process\s*\{)/i.test(cmd.slice(m.index + m[0].length))) return true
  }
  return false
}

function psSegmentOk(rawWords) {
  const words = rawWords.map((w) => w.replace(/['"]/g, ''))
  const first = words[0].toLowerCase()
  const two = words.slice(0, 2).join(' ').toLowerCase()
  const args = words.slice(1)
  if (first === 'ipconfig') return args.length === 0 || (args.length === 1 && /^\/(all|displaydns)$/i.test(args[0]))
  if (first === 'arp') {
    for (let i = 0; i < args.length; i += 1) {
      if (/^(-a|\/a|-g|-v)$/i.test(args[i])) continue
      if (/^-N$/i.test(args[i]) && /^[0-9.]+$/.test(args[i + 1] || '')) { i += 1; continue }
      return false
    }
    return true
  }
  if (two === 'git diff' || two === 'git log') return !args.some((a) => /^--ou/i.test(a))
  if (first === 'nvidia-smi') return nvsmiArgsOk(args)
  return true
}

export function isSafeCommand(cmd, extra = []) {
  if (typeof cmd !== 'string' || !cmd.trim()) return false
  cmd = cmd.replace(/[\u2013\u2014\u2015]/g, '-').replace(/[\u2018\u2019\u201A\u201B]/g, "'").replace(/[\u201C\u201D\u201E]/g, '"')
  if (FORBIDDEN.some((re) => re.test(cmd))) return false
  if (PS_FORBIDDEN.some((re) => re.test(cmd)) || psForEachUnsafe(cmd)) return false
  const normalized = cmd.replace(/&&/g, ';')
  if (/(^|[\s;|])&/.test(normalized)) return false
  const allow = new Set([...SAFE_WORDS, ...extra.map((s) => String(s).trim().toLowerCase())])
  const segments = normalized.split(/\|\||\||;|\{|\}|\(|\)|\r?\n/)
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
    const isGet = GET_SAFE.has(first) || /^get-ad[a-z]+$/.test(first)
    if (!(isGet || allow.has(first) || allow.has(two))) return false
    if (!psSegmentOk(words)) return false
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
  />/, /`/, /\$\(/, /\bsed\b[^|;&\n]*\s-\w*i/, /\bsystem\s*\(/, 
  /\b(tee|rm|reboot|shutdown|poweroff|halt|kill|killall|pkill|apt|apt-get|dpkg|mv|cp|chmod|chown|dd|mkfs|wipefs)\b/,
  /--(vacuum\S*|rotate|flush)\b/
]
const IP_OPTS = new Set(['-4', '-6', '-br', '-brief', '-s', '-d', '-j', '-c', '-o'])
const IP_OBJECTS = new Set(['a', 'addr', 'address', 'l', 'link', 'r', 'route', 'n', 'neigh', 'ru', 'rule', 'netns'])
const IP_VERBS = new Set(['show', 'list', 'ls', 'lst', 'get'])
const IP_NETNS_VERBS = new Set(['list', 'ls', 'show', 'identify'])

function ipOk(args) {
  let i = 0
  while (i < args.length && args[i].startsWith('-')) {
    if (IP_OPTS.has(args[i])) i += 1
    else if (/^-(n|netns)$/.test(args[i]) && /^[\w.-]+$/.test(args[i + 1] || '') && !args[i + 1].startsWith('-')) i += 2
    else return false
  }
  const obj = args[i]
  if (obj === undefined) return true
  if (!IP_OBJECTS.has(obj)) return false
  const verb = args[i + 1]
  if (verb === undefined) return true
  return obj === 'netns' ? IP_NETNS_VERBS.has(verb) : IP_VERBS.has(verb)
}
const LINUX_HOSTNAME_OK = new Set(['-I', '-i', '-f', '-s', '-d', '-A', '-a', '--fqdn', '--short', '--all-ip-addresses', '--all-fqdns'])

const JOURNAL_FLAGS = new Set(['-k', '-r', '-e', '-x', '-q', '-b', '-u', '-n', '-p', '-o', '--no-pager', '--list-boots', '--disk-usage', '--boot'])

function linuxSegmentOk(words, raw) {
  const first = words[0]
  const args = words.slice(1)
  if (/['"\\$]/.test(raw) && first !== 'grep' && first !== 'awk') return false
  if (first === 'ip') return ipOk(args)
  if (first === 'date') return args.every((a) => /^(\+\S*|-u|--utc|-R|-I\w*|--iso-8601(=\w+)?|--rfc-3339=\w+)$/.test(a))
  if (first === 'hostname') return args.every((a) => LINUX_HOSTNAME_OK.has(a))
  if (first === 'sensors') return args.every((a) => a === '-u' || a === '-A' || a === '-j' || (!a.startsWith('-') && /^[a-z0-9_*-]+$/.test(a)))
  if (first === 'uniq') return args.every((a) => ['-c', '-d', '-u', '-i'].includes(a))
  if (first === 'sort') return !args.some((a) => /^-[A-Za-z]*[oST]|^--(o|com|t)/.test(a))
  if (first === 'ss') return !args.some((a) => /^-[A-Za-z]*[DK]|^--(d|k)/.test(a))
  if (first === 'awk') return !args.some((a) => a.startsWith('-') && !a.startsWith('-F')) && !/@|getline/.test(raw)
  if (first === 'journalctl') return args.every((a) => !a.startsWith('-') || JOURNAL_FLAGS.has(a) || /^--(since|until|unit|lines|output|priority|boot)=\S*$/.test(a))
  if (first === 'nvidia-smi') return nvsmiArgsOk(args)
  return true
}

export function isSafeLinuxCommand(cmd) {
  if (typeof cmd !== 'string' || !cmd.trim()) return false
  if (/\\["'|;&\r\n]/.test(cmd)) return false
  if (LINUX_FORBIDDEN.some((re) => re.test(cmd))) return false
  // одиночный & запрещён (&& — разделитель)
  if (/&/.test(cmd.replace(/&&/g, ';'))) return false
  let q = null
  for (const ch of cmd) {
    if (q) {
      if (ch === q) q = null
      else if (/[|;&\r\n]/.test(ch) || (q === '"' && /[$()<>{}`]/.test(ch))) return false
    } else if (/[$()<>{}`]/.test(ch)) return false
    else if (ch === "'" || ch === '"') q = ch
  }
  if (q) return false
  const segments = cmd.replace(/&&/g, ';').split(/\|\||\||;|\r?\n/)
  let seen = false
  for (const raw of segments) {
    let words = raw.trim().split(/\s+/).filter(Boolean)
    if (words.length === 0) continue
    seen = true
    if (words[0] === 'pct' && words[1] === 'exec') {
      if (!(/^\d+$/.test(words[2] || '') && words[3] === '--' && words.length > 4)) return false
      words = words.slice(4)
    }
    const first = words[0]
    const two = words.slice(0, 2).join(' ')
    if (!(LINUX_SAFE_SET.has(first) || LINUX_SAFE_SET.has(two))) return false
    if (!linuxSegmentOk(words, raw)) return false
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
