import fs from 'node:fs'
import path from 'node:path'
import net from 'node:net'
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

// ---------- режим watch (дежурство): строгий белый список, только allow | ask ----------
const WATCH_BAD_CHARS = /[*?[\]~$`><;&\r\n\\]/
const WATCH_DEFAULT_READ_FILES = ['/var/lib/proxmox-monitor/status.json']
const WATCH_SECRET_PATH = /\/etc\/shadow|\/etc\/gshadow|\/etc\/pve\/priv|(^|\/)root(\/|$)|\.ssh|\/proc\/[^\s/]*\/environ/i
const WATCH_UNIT_RE = /^[A-Za-z0-9][A-Za-z0-9@._:-]{0,100}$/
const WATCH_PATTERN_RE = /^[\w .:/=^|()+,@-]*$/

// Разбор строки на сегменты по `|` и слова. Кавычки допустимы только вокруг целого слова.
// Возвращает массив сегментов (массивы слов) либо null.
function watchTokenize(cmd) {
  const segs = [[]]
  let cur = ''
  let has = false
  let q = null
  const flush = () => { if (has) { segs[segs.length - 1].push(cur); cur = ''; has = false } }
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i]
    if (q) {
      cur += ch
      if (ch === q) {
        q = null
        const nx = cmd[i + 1]
        if (nx !== undefined && !/[\s|]/.test(nx)) return null // склейка: 'a'b
      }
    } else if (ch === "'" || ch === '"') {
      if (has) return null // кавычка внутри слова
      q = ch; cur += ch; has = true
    } else if (/\s/.test(ch)) flush()
    else if (ch === '|') {
      flush()
      if (segs[segs.length - 1].length === 0) return null
      segs.push([])
    } else { cur += ch; has = true }
  }
  if (q) return null
  flush()
  if (segs[segs.length - 1].length === 0) return null
  return segs
}

const unquote = (w) => (/^(['"]).*\1$/.test(w) && w.length >= 2 ? w.slice(1, -1) : w)
const natMax = (v, max) => /^\d{1,4}$/.test(v || '') && Number(v) >= 1 && Number(v) <= max

function watchHostOk(h, watchCtx) {
  const v = String(h || '')
  if (net.isIP(v)) return true
  return Array.isArray(watchCtx?.hosts) && watchCtx.hosts.some((x) => String(x).toLowerCase() === v.toLowerCase())
}

function watchLinuxMain(w, watchCtx) {
  const [a, b, c] = w
  const n = w.length
  const eq = (...xs) => n === xs.length && xs.every((x, i) => w[i] === x)
  if (eq('uptime') || eq('date') || eq('hostname') || eq('lsblk') || eq('sensors') || eq('nvidia-smi') || eq('pveversion')) return true
  if (eq('df', '-h') || eq('free', '-m') || eq('uname', '-a') || eq('ss', '-tln') || eq('ss', '-s')) return true
  if (eq('ip', '-br', 'addr') || eq('ip', '-br', 'link') || eq('ip', 'route')) return true
  if (eq('zpool', 'status') || eq('zpool', 'status', '-x') || eq('zpool', 'list') || eq('zfs', 'list')) return true
  if (eq('pct', 'list') || eq('qm', 'list') || eq('pvesm', 'status') || eq('pvecm', 'status')) return true
  if (eq('top', '-bn1')) return true
  if ((a === 'pct' || a === 'qm') && b === 'status' && n === 3 && /^\d{1,9}$/.test(c)) return true
  if (a === 'systemctl') {
    if (b === 'is-active' && n === 3) return WATCH_UNIT_RE.test(c)
    if (b === 'status' && n === 4) return (c === '--no-pager' && WATCH_UNIT_RE.test(w[3])) || (w[3] === '--no-pager' && WATCH_UNIT_RE.test(c))
    if (eq('systemctl', '--failed', '--no-pager')) return true
    return false
  }
  if (a === 'smartctl') return n === 3 && b === '-H' && /^\/dev\/[a-z0-9]+$/.test(c)
  if (a === 'ping') {
    if (n !== 4 || b !== '-c' || !natMax(c, 10)) return false
    return watchHostOk(w[3], watchCtx)
  }
  if (a === 'tail') {
    if (n !== 4 || b !== '-n' || !natMax(c, 500)) return false
    const f = w[3]
    return /^\/var\/log\/[\w./-]+$/.test(f) && !f.includes('..')
  }
  if (a === 'cat') {
    if (n !== 2) return false
    const files = Array.isArray(watchCtx?.readFiles) ? watchCtx.readFiles : WATCH_DEFAULT_READ_FILES
    return files.includes(b) && !WATCH_SECRET_PATH.test(b) && !b.includes('..')
  }
  if (a === 'journalctl') {
    let noPager = false
    let bounded = false
    for (let i = 1; i < n; i += 1) {
      const x = w[i]
      if (x === '--no-pager') noPager = true
      else if (x === '-n') { if (!natMax(w[i + 1], 500)) return false; bounded = true; i += 1 }
      else if (x === '--since') { if (!/^[\w:.+-]+$/.test(w[i + 1] || '')) return false; bounded = true; i += 1 }
      else if (/^--since=[\w:.+-]+$/.test(x)) bounded = true
      else if (x === '-u') { if (!WATCH_UNIT_RE.test(w[i + 1] || '')) return false; i += 1 }
      else if (x === '-p') { if (!/^[a-z0-9]+$/.test(w[i + 1] || '')) return false; i += 1 }
      else return false
    }
    return noPager && bounded
  }
  return false
}

function watchLinuxFilter(w) {
  const [a, b] = w
  const n = w.length
  if (a === 'head' || a === 'tail') return n === 3 && b === '-n' && natMax(w[2], 500)
  if (a === 'wc') return n === 2 && b === '-l'
  if (a === 'sort') return n === 1
  if (a === 'uniq') return n === 1 || (n === 2 && b === '-c')
  if (a === 'grep') {
    const flags = w.slice(1, -1)
    if (!flags.every((f) => /^-[Eic]+$/.test(f))) return false
    const pat = unquote(w[n - 1])
    if (n < 2 || pat.startsWith('-') || !WATCH_PATTERN_RE.test(pat)) return false
    if (pat === w[n - 1] && /[|()]/.test(pat)) return false // неквотированный шаблон — без метасимволов оболочки
    return true
  }
  return false
}

export function isWatchLinux(cmd, watchCtx = {}) {
  if (typeof cmd !== 'string' || !cmd.trim() || cmd.includes('{{secret:')) return false
  if (WATCH_BAD_CHARS.test(cmd) || /[{}!#]/.test(cmd) || /['"]['"]/.test(cmd) || /[^\x20-\x7e]/.test(cmd)) return false
  const segs = watchTokenize(cmd)
  if (!segs) return false
  if (!segs.every((s) => s.every((x) => !WATCH_SECRET_PATH.test(unquote(x))))) return false
  if (/^(['"])/.test(segs[0][0])) return false
  if (!watchLinuxMain(segs[0], watchCtx)) return false
  return segs.slice(1).every(watchLinuxFilter)
}

const WATCH_PS_SIMPLE = new Set(['get-service', 'get-printer', 'get-printerport', 'get-printjob', 'get-addomaincontroller',
  'get-adreplicationfailure', 'get-adreplicationpartnermetadata', 'get-volume', 'test-netconnection', 'resolve-dnsname'])
const WATCH_PS_FILTERS = new Set(['select-object', 'sort-object', 'measure-object', 'format-table', 'format-list', 'out-string'])
const WATCH_CIM = new Set(['win32_operatingsystem', 'win32_logicaldisk', 'win32_processor', 'win32_printer', 'win32_service'])
const WATCH_PS_FORBIDDEN = [
  /\bForEach(-Object)?\b/i, /(^|\s)%(\s|$)/, /\bInvoke-/i, /-Install\b/i, /-AutoReboot\b/i, /\benv:/i,
  /\bHKLM:?/i, /\bHKCU:?/i, /Registry::/i, /\bGet-ItemProperty\b/i, /\bGet-Content\b/i, /\bGet-ChildItem\b/i,
  /\bSelect-String\b/i, /\bGet-BitLocker/i, /\bGet-Credential\b/i, /\bConvertFrom-SecureString\b/i, /\bExport-/i
]
const WATCH_PS_PROP_BAD = /pwd|pass|laps|ms-mcs|\*/i

function psParam(args, name) {
  const i = args.findIndex((x) => x.toLowerCase() === name)
  return i < 0 ? undefined : (args[i + 1] ?? '')
}

const WATCH_PS_NET = new Set(['resolve-dnsname', 'test-netconnection', 'test-connection'])
const WATCH_PS_NUM_PARAMS = new Set(['-count', '-buffersize', '-delay', '-port', '-timeout', '-timeoutseconds', '-maxhops', '-ttl'])

function watchPsMain(w, watchCtx = {}) {
  const first = w[0].toLowerCase()
  const args = w.slice(1).map(unquote)
  const lower = args.map((x) => x.toLowerCase())
  if (lower.some((x) => /^-[a-z]+:/i.test(x))) return false
  // цели: IP-литерал или хост из watchCtx.hosts
  const isNet = WATCH_PS_NET.has(first)
  for (let i = 0; i < lower.length; i += 1) {
    const p = lower[i]
    if (!p.startsWith('-') || p.length < 2) continue
    const nm = p.slice(1)
    const hostParam = (nm.length >= 3 && ('computername'.startsWith(nm) || 'server'.startsWith(nm))) || nm === 'cn' ||
      (isNet && (nm === 'name' || (nm.length >= 3 && 'targetname'.startsWith(nm)) || nm === 'n'))
    if (hostParam && !watchHostOk(args[i + 1], watchCtx)) return false
  }
  if (isNet) {
    // позиционные токены: значения числовых параметров проверяются как числа, остальные — цели
    let targets = 0
    for (let i = 0; i < args.length; i += 1) {
      if (args[i].startsWith('-')) continue
      if (i > 0 && WATCH_PS_NUM_PARAMS.has(lower[i - 1])) {
        if (!/^\d+$/.test(args[i])) return false
        continue
      }
      if (!watchHostOk(args[i], watchCtx)) return false
      targets += 1
    }
    const hasNamed = lower.some((p) => p.startsWith('-') && p.length > 1 && (
      p === '-name' || p === '-n' || (p.length >= 4 && ('computername'.startsWith(p.slice(1)) || 'targetname'.startsWith(p.slice(1))))))
    if (!args.length || (targets === 0 && !hasNamed)) return false
  }
  if (first === 'test-connection') return natMax(psParam(args, '-count'), 10)
  if (WATCH_PS_SIMPLE.has(first)) return true
  if (first === 'get-aduser' || first === 'get-adcomputer') {
    for (let i = 0; i < lower.length; i += 1) {
      const p = lower[i]
      if (!p.startsWith('-')) continue
      const nm = p.slice(1)
      if (nm.length >= 3 && ('properties'.startsWith(nm) || 'property'.startsWith(nm))) {
        const v = args[i + 1]
        if (!v || v.startsWith('-') || WATCH_PS_PROP_BAD.test(v)) return false
      }
    }
    return true
  }
  if (first === 'get-winevent' || first === 'get-eventlog') {
    const v = psParam(args, '-maxevents') ?? psParam(args, '-newest')
    return natMax(v, 500)
  }
  if (first === 'get-psdrive') return (psParam(args, '-psprovider') || '').toLowerCase() === 'filesystem'
  if (first === 'get-counter') return !lower.includes('-continuous')
  if (first === 'get-ciminstance') {
    if (lower.includes('-query')) return false
    const cls = psParam(args, '-classname') ?? psParam(args, '-class') ?? (args[0] && !args[0].startsWith('-') ? args[0] : undefined)
    return WATCH_CIM.has(String(cls || '').toLowerCase())
  }
  if (first === 'test-connection') return natMax(psParam(args, '-count'), 10)
  const safeArg = (x) => /^[\w./:-]+$/.test(x)
  if (first === 'repadmin') return args.length >= 1 && /^\/(replsummary|showrepl)$/i.test(args[0]) && args.slice(1).every(safeArg)
  if (first === 'dcdiag') return lower.includes('/q') && args.every((x) => /^\/q$/i.test(x) || /^\/test:\w+$/i.test(x) || /^\/s:[\w.-]+$/i.test(x))
  if (first === 'w32tm') return /^\/query$/i.test(args[0] || '') && args.slice(1).every(safeArg)
  if (first === 'nltest') return args.length === 1 && /^\/dsgetdc:[\w.-]+$/i.test(args[0])
  return false
}

function watchPsFilter(w) {
  const first = w[0].toLowerCase()
  if (first === 'where-object') {
    return w.length === 4 && /^[A-Za-z][\w.]*$/.test(w[1]) && /^-(eq|ne|like|gt|lt)$/i.test(w[2]) && !/^-/.test(w[3]) && w[3] !== '%'
  }
  return WATCH_PS_FILTERS.has(first)
}

export function isWatchPs(cmd, watchCtx = {}) {
  if (typeof cmd !== 'string' || !cmd.trim() || cmd.includes('{{secret:')) return false
  if (/[‐-―‘-‟]/.test(cmd)) return false
  if (/[*?[\]~$`><;&\r\n(){}@]/.test(cmd) || /['"]['"]/.test(cmd)) return false
  if (/(^|\s)%(\s|$)/.test(cmd) || WATCH_PS_FORBIDDEN.some((re) => re.test(cmd))) return false
  const segs = watchTokenize(cmd)
  if (!segs || /^['"]/.test(segs[0][0])) return false
  if (!watchPsMain(segs[0], watchCtx || {})) return false
  return segs.slice(1).every(watchPsFilter)
}

const WATCH_FS = new Set(['read_file', 'list_dir', 'search_files'])
const WATCH_FREE = new Set(['mem_search', 'mem_ls', 'mem_read', 'duty_report', 'duty_propose', 'duty_fact'])

function within(dir, target) {
  const rel = path.relative(path.resolve(dir), path.resolve(target))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

export function normalizeWatchUrl(u) {
  try {
    const x = new URL(String(u))
    if (x.protocol !== 'http:' && x.protocol !== 'https:') return null
    return x.origin + x.pathname + x.search
  } catch { return null }
}

function watchNameIn(list, h) {
  const v = String(h ?? '').trim().replace(/^\./, '')
  if (!v || !Array.isArray(list)) return false
  return list.some((e) => (typeof e === 'string' ? e === v : (e && (e.alias === v || e.host === v))))
}

function decideWatch(name, args, watchCtx) {
  const ctx = watchCtx || {}
  let raw = ''
  try { raw = JSON.stringify(args ?? {}) } catch { raw = '' }
  if (raw.includes('{{secret:')) return 'ask'
  if (WATCH_FREE.has(name)) return 'allow'
  if (WATCH_FS.has(name)) {
    if (typeof ctx.dutyDir !== 'string' || !ctx.dutyDir) return 'ask'
    if (name === 'search_files' && searchArgsUnsafe(args)) return 'ask'
    const state = path.join(ctx.dutyDir, '.duty')
    let seen = 0
    for (const k of PHONE_PATH_KEYS) {
      const v = args?.[k]
      if (v === undefined || v === null || v === '') continue
      if (typeof v !== 'string' || /^~|[%$]/.test(v)) return 'ask'
      const target = path.resolve(ctx.dutyDir, v)
      if (!within(ctx.dutyDir, target) || within(state, target)) return 'ask'
      // рекурсивный поиск от самой папки дежурства или от родителя .duty заденет .duty
      if (name === 'search_files' && within(target, state)) return 'ask'
      seen += 1
    }
    if (name !== 'list_dir' && seen === 0) return 'ask'
    return 'allow'
  }
  if (name === 'ping' || name === 'check_port') return typeof args?.host === 'string' && watchHostOk(args.host, ctx) ? 'allow' : 'ask'
  if (name === 'http_check') {
    const m = String(args?.method || 'GET').toUpperCase()
    if (m !== 'GET' && m !== 'HEAD') return 'ask'
    const u = normalizeWatchUrl(args?.url)
    if (!u || !Array.isArray(ctx.urls)) return 'ask'
    return ctx.urls.some((x) => normalizeWatchUrl(x) === u) ? 'allow' : 'ask'
  }
  if (name === 'ssh') return watchNameIn(ctx.sshHosts, args?.host) && isWatchLinux(args?.command, ctx) ? 'allow' : 'ask'
  if (name === 'remote_ps') return watchNameIn(ctx.winHosts, args?.host) && isWatchPs(args?.command, ctx) ? 'allow' : 'ask'
  return 'ask'
}

export function decide(name, args, mode, cwd, extra = [], turnMode = '', watchCtx = null) {
  if (SCREEN_ACTIONS.has(name)) return 'ask'
  if (name === 'http_check' && turnMode !== 'watch') return 'ask'
  if (turnMode === 'phone') return decidePhone(name, args, mode, cwd, extra)
  if (turnMode === 'review') return decideReview(name, args, cwd)
  if (turnMode === 'watch') return decideWatch(name, args, watchCtx)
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
