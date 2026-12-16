import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { build } from 'esbuild'

const root = path.dirname(fileURLToPath(import.meta.url))
const distRoot = path.join(root, 'dist')

const uiHtml = fs.readFileSync(path.join(root, 'src', 'ui.html'), 'utf8')
const setupHtml = fs.readFileSync(path.join(root, 'src', 'setup.html'), 'utf8')
const iconIco = fs.readFileSync(path.join(root, 'assets', 'icon.ico'))
// Встроенные навыки: skills/<имя>/SKILL.md вшиваются в бандл строками (Local Agent пишет их в <appData>\skills при старте).
const builtinSkills = {}
for (const d of fs.existsSync(path.join(root, 'skills')) ? fs.readdirSync(path.join(root, 'skills')) : []) {
  const f = path.join(root, 'skills', d, 'SKILL.md')
  if (fs.existsSync(f)) builtinSkills[d] = fs.readFileSync(f, 'utf8')
}
// Шаблоны WATCH.md (дежурство) вшиваются строками: defaults/WATCH.template.md и WATCH.example.md.
const watchDefaults = {}
for (const n of ['WATCH.template.md', 'WATCH.example.md']) {
  const f = path.join(root, 'defaults', n)
  if (fs.existsSync(f)) watchDefaults[n] = fs.readFileSync(f, 'utf8')
}
const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version


function profilePath(name) {
  const local = path.join(root, 'profiles', name + '.local.json')
  if (fs.existsSync(local)) return local
  const shared = path.join(root, 'profiles', name + '.json')
  return fs.existsSync(shared) ? shared : null
}

async function buildProfile(name) {
  const file = profilePath(name)
  if (!file) return false
  const profile = JSON.parse(fs.readFileSync(file, 'utf8'))
  const dist = path.join(distRoot, name)
  fs.mkdirSync(dist, { recursive: true })
  const bundle = path.join(dist, 'gui.cjs')
  const exe = path.join(dist, 'local-agent.exe')
  console.log(`== профиль ${name} (${path.relative(root, file)})`)

  // 1. Бандл в CJS (SEA требует CJS), HTML встраивается строкой.
  await build({
    entryPoints: [path.join(root, 'src', 'gui.js')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node26',
    outfile: bundle,
    define: {
      __UI_HTML__: JSON.stringify(uiHtml),
      __SETUP_HTML__: JSON.stringify(setupHtml),
      __ICON_B64__: JSON.stringify(iconIco.toString('base64')),
      __BUILTIN_SKILLS__: JSON.stringify(builtinSkills),
      __WATCH_DEFAULTS__: JSON.stringify(watchDefaults),
      __APP_VERSION__: JSON.stringify(version),
      __PROFILE__: JSON.stringify(profile)
    },
    // Словари src/i18n/*.json импортируются в i18n/index.js (import ... with { type: 'json' }),
    // поэтому esbuild вшивает их прямо в бандл — рядом с exe ничего класть не нужно.
    // import.meta в CJS не нужен: ветка с __UI_HTML__ его не выполняет
    logOverride: { 'empty-import-meta': 'silent' }
  })

  // 2. SEA: встроенная сборка Node (--build-sea) читает sea-config.json и пишет dist/local-agent.exe
  const seaConfig = path.join(dist, 'sea-config.json')
  fs.writeFileSync(seaConfig, JSON.stringify({ main: bundle, output: exe, disableExperimentalSEAWarning: true }, null, 2))
  execFileSync(process.execPath, ['--build-sea', seaConfig], { stdio: 'inherit' })
  fs.rmSync(seaConfig, { force: true })

  // 3. Subsystem 3 (console) -> 2 (Windows GUI): без окна консоли.
  {
    const buf = fs.readFileSync(exe)
    const peOffset = buf.readUInt32LE(0x3c)
    if (buf.toString('latin1', peOffset, peOffset + 4) !== 'PE\u0000\u0000') throw new Error('PE-заголовок не найден')
    const subsystemOffset = peOffset + 24 + 68
    const oldValue = buf.readUInt16LE(subsystemOffset)
    buf.writeUInt16LE(2, subsystemOffset)
    fs.writeFileSync(exe, buf)
    console.log(`subsystem ${oldValue} -> 2`)
}
  // 4. Установщик: тот же exe под другим именем (режим выбирается по имени файла), иконка рядом.
  const setupExe = path.join(dist, name === 'github' ? 'LocalAgent-Setup.exe' : `LocalAgent-Setup-${name}.exe`)
  fs.copyFileSync(exe, setupExe)
  fs.copyFileSync(path.join(root, 'assets', 'icon.ico'), path.join(dist, 'icon.ico'))
  // 5. Встроенные навыки (skills/) — рядом с exe; config.js добавляет <папка exe>\skills к папкам навыков.
  const skillsSrc = path.join(root, 'skills')
  if (fs.existsSync(skillsSrc)) {
    fs.rmSync(path.join(dist, 'skills'), { recursive: true, force: true })
    fs.cpSync(skillsSrc, path.join(dist, 'skills'), { recursive: true })
  }
  console.log(`built ${setupExe}`)
  console.log(`built ${exe} (${(fs.statSync(exe).size / 1024 / 1024).toFixed(1)} MB)`)
  return true
}

const argIdx = process.argv.indexOf('--profile')
const wanted = argIdx >= 0 ? [process.argv[argIdx + 1]] : ['github', ...fs.readdirSync(path.join(root, 'profiles')).filter((f) => f.endsWith('.local.json')).map((f) => f.slice(0, -'.local.json'.length))]
let failed = false
for (const name of wanted) {
  if (!name) { console.error('--profile: не указано имя'); process.exit(1) }
  const ok = await buildProfile(name)
  if (!ok) {
    if (argIdx >= 0) { console.error(`профиль ${name} не найден в profiles/`); failed = true } else console.log(`== профиль ${name} пропущен: нет файла профиля`)
  }
}
// Старые файлы в корне dist (до разделения по профилям).
for (const old of ['local-agent.exe', 'LocalAgent-Setup.exe', 'gui.cjs', 'icon.ico']) {
  const f = path.join(distRoot, old)
  if (!fs.existsSync(f)) continue
  try { fs.rmSync(f) } catch (e) { console.log(`не удалён ${old}: ${e.code || e.message}`) }
}
if (failed) process.exit(1)
