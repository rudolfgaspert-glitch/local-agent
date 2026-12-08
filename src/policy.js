import path from 'node:path'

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

export function decide(name, args, mode, cwd, extra = []) {
  if (SCREEN_ACTIONS.has(name)) return 'ask'
  if (mode === 'full') return 'allow'
  if (READ_ONLY.has(name)) return 'allow'
  if (mode === 'ask_all') return 'ask'
  // safe
  if (name === 'job_stop') return 'allow'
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
