import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// PowerShell tray host. ASCII only; all user-visible text arrives in the init line (base64 UTF-8 JSON).
const PS_SCRIPT = `[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

function Send-Line([string]$s) {
  try { [Console]::Out.WriteLine($s); [Console]::Out.Flush() } catch {}
}

$script:stdin = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), [System.Text.Encoding]::UTF8)
$initLine = $script:stdin.ReadLine()
$init = $null
try {
  if ($initLine -and $initLine.StartsWith('init:')) {
    $json = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($initLine.Substring(5)))
    $init = $json | ConvertFrom-Json
  }
} catch { Send-Line ('error:' + $_.Exception.Message) }
if ($init -eq $null) { exit 1 }

$labels = $init.labels
$script:parentPid = 0
try { $script:parentPid = [int]$init.parentPid } catch {}
$script:ticks = 0
$script:count = 0

function Get-TasksText { ([string]$labels.tasks).Replace('{n}', [string]$script:count) }

$script:icon = $null
try {
  if ($init.icon -and (Test-Path -LiteralPath $init.icon)) { $script:icon = New-Object System.Drawing.Icon([string]$init.icon) }
} catch { Send-Line ('error:' + $_.Exception.Message) }
if ($script:icon -eq $null) { $script:icon = [System.Drawing.SystemIcons]::Application }

function Remove-Tray {
  try { $script:timer.Stop() } catch {}
  try { $script:blinkTimer.Stop() } catch {}
  try { $script:notify.Visible = $false } catch {}
  try { $script:notify.Dispose() } catch {}
}

$script:menu = New-Object System.Windows.Forms.ContextMenuStrip
$menu = $script:menu
$script:notify = New-Object System.Windows.Forms.NotifyIcon
$notify = $script:notify
$notify.Icon = $script:icon
$tip = [string]$labels.tooltip
if ($tip.Length -gt 63) { $tip = $tip.Substring(0, 63) }
$notify.Text = $tip
$script:tipNormal = $tip
$script:tipAttn = $tip
try {
  if ($labels.attention) {
    $ta = [string]$labels.attention
    if ($ta.Length -gt 63) { $ta = $ta.Substring(0, 63) }
    $script:tipAttn = $ta
  }
} catch {}
$script:blinkOn = $false
$script:blinkAlt = $false
$script:blinkTimer = New-Object System.Windows.Forms.Timer
$script:blinkTimer.Interval = 500
$script:blinkTimer.add_Tick({
  try {
    $script:blinkAlt = -not $script:blinkAlt
    if ($script:blinkAlt) { $script:notify.Icon = [System.Drawing.SystemIcons]::Information } else { $script:notify.Icon = $script:icon }
  } catch { Send-Line ('error:' + $_.Exception.Message) }
})

function Set-Blink([bool]$on) {
  try {
    if ($on -eq $script:blinkOn) { return }
    $script:blinkOn = $on
    if ($on) {
      $script:blinkAlt = $false
      $script:notify.Text = $script:tipAttn
      $script:blinkTimer.Start()
    } else {
      $script:blinkTimer.Stop()
      $script:blinkAlt = $false
      $script:notify.Icon = $script:icon
      $script:notify.Text = $script:tipNormal
    }
  } catch { Send-Line ('error:' + $_.Exception.Message) }
}

$miOpen = New-Object System.Windows.Forms.ToolStripMenuItem
$miOpen.Text = [string]$labels.open
$miOpen.Font = New-Object System.Drawing.Font($menu.Font, [System.Drawing.FontStyle]::Bold)

$miSettings = New-Object System.Windows.Forms.ToolStripMenuItem
$miSettings.Text = [string]$labels.settings

$miAbout = New-Object System.Windows.Forms.ToolStripMenuItem
$miAbout.Text = [string]$labels.aboutItem

$miTasks = New-Object System.Windows.Forms.ToolStripMenuItem
$miTasks.Text = Get-TasksText
$miTasks.Enabled = $false

$miNight = New-Object System.Windows.Forms.ToolStripMenuItem
$miNight.Text = [string]$labels.night
$miNight.CheckOnClick = $true
$miNight.Checked = [bool]$init.night

$miQuit = New-Object System.Windows.Forms.ToolStripMenuItem
$miQuit.Text = [string]$labels.quit

[void]$menu.Items.Add($miOpen)
[void]$menu.Items.Add($miSettings)
[void]$menu.Items.Add($miAbout)
[void]$menu.Items.Add($miTasks)
[void]$menu.Items.Add($miNight)
[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
[void]$menu.Items.Add($miQuit)
$notify.ContextMenuStrip = $menu
$notify.Visible = $true

$miOpen.add_Click({
  try { Send-Line 'open' } catch { Send-Line ('error:' + $_.Exception.Message) }
})

$miSettings.add_Click({
  try { Send-Line 'settings' } catch { Send-Line ('error:' + $_.Exception.Message) }
})

$miAbout.add_Click({
  try {
    [void][System.Windows.Forms.MessageBox]::Show([string]$labels.about, [string]$labels.aboutTitle, [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Information)
  } catch { Send-Line ('error:' + $_.Exception.Message) }
})

$notify.add_MouseClick({
  param($sender, $e)
  try {
    if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Left) { Send-Line 'open' }
  } catch { Send-Line ('error:' + $_.Exception.Message) }
})

$miNight.add_Click({
  try {
    if ($miNight.Checked) { Send-Line 'night:on' } else { Send-Line 'night:off' }
  } catch { Send-Line ('error:' + $_.Exception.Message) }
})

$miQuit.add_Click({
  try {
    $ok = $true
    if ($script:count -gt 0) {
      $msg = ([string]$labels.confirm).Replace('{n}', [string]$script:count)
      $r = [System.Windows.Forms.MessageBox]::Show($msg, [string]$labels.confirmTitle, [System.Windows.Forms.MessageBoxButtons]::YesNo, [System.Windows.Forms.MessageBoxIcon]::Question)
      $ok = ($r -eq [System.Windows.Forms.DialogResult]::Yes)
    }
    if ($ok) { Send-Line 'quit' }
  } catch { Send-Line ('error:' + $_.Exception.Message) }
})

$script:pending = $script:stdin.ReadLineAsync()
$script:timer = New-Object System.Windows.Forms.Timer
$timer = $script:timer
$timer.Interval = 200
$timer.add_Tick({
  try {
    $script:ticks++
    if (($script:parentPid -gt 0) -and (($script:ticks % 5) -eq 0)) {
      $gone = $false
      try {
        $pp = [System.Diagnostics.Process]::GetProcessById($script:parentPid)
        if ($pp.HasExited) { $gone = $true }
      } catch { $gone = $true }
      if ($gone) {
        Remove-Tray
        [System.Windows.Forms.Application]::Exit()
        return
      }
    }
    if ($script:pending.IsCompleted) {
      $line = $script:pending.Result
      if (($line -eq $null) -or ($line -eq 'exit')) {
        Remove-Tray
        [System.Windows.Forms.Application]::Exit()
        return
      }
      if ($line.StartsWith('status:')) {
        $script:count = [int]$line.Substring(7)
        $miTasks.Text = Get-TasksText
      }
      elseif ($line -eq 'night:on') { $miNight.Checked = $true }
      elseif ($line -eq 'night:off') { $miNight.Checked = $false }
      elseif ($line -eq 'blink:on') { Set-Blink $true }
      elseif ($line -eq 'blink:off') { Set-Blink $false }
      $script:pending = $script:stdin.ReadLineAsync()
    }
  } catch { Send-Line ('error:' + $_.Exception.Message) }
})
$timer.Start()

try {
  [AppDomain]::CurrentDomain.add_ProcessExit({ Remove-Tray })
} catch {}
try {
  [System.Windows.Forms.Application]::Run()
} finally {
  Remove-Tray
}
`;

function baseDir() {
  return process.env.LOCALAPPDATA || process.env.TEMP || '.';
}

export function resolveTrayIcon() {
  const exeIcon = path.join(path.dirname(process.execPath), 'icon.ico');
  if (fs.existsSync(exeIcon)) return exeIcon;

  // In the SEA build the bundle is CJS, so import.meta is undefined and this throws; ignore it.
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const devIcon = path.join(here, '..', 'assets', 'icon.ico');
    if (fs.existsSync(devIcon)) return devIcon;
  } catch {}

  if (typeof __ICON_B64__ !== 'undefined') {
    try {
      const dir = path.join(baseDir(), 'local-agent');
      fs.mkdirSync(dir, { recursive: true });
      const iconPath = path.join(dir, 'icon.ico');
      fs.writeFileSync(iconPath, Buffer.from(__ICON_B64__, 'base64'));
      return iconPath;
    } catch {}
  }
  return null;
}

export function startTray({ iconPath, labels, night, onOpen, onSettings, onNight, onQuit, log }) {
  const say = (msg) => {
    try { if (log) log(msg); } catch {}
  };

  let child;
  try {
    const dir = path.join(baseDir(), 'local-agent');
    fs.mkdirSync(dir, { recursive: true });
    const ps1 = path.join(dir, 'tray.ps1');
    fs.writeFileSync(ps1, PS_SCRIPT, 'utf8');
    child = spawn('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-STA',
      '-WindowStyle', 'Hidden', '-File', ps1,
    ], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (e) {
    say('tray: spawn failed: ' + (e && e.message));
    return null;
  }

  let alive = true;
  let stopping = false;
  let count = 0;
  let nightOn = !!night;
  let blinking = false;

  const send = (line) => {
    try {
      if (alive && !stopping && child.stdin.writable) child.stdin.write(line + '\n');
    } catch (e) {
      say('tray: write failed: ' + (e && e.message));
    }
  };

  child.on('error', (e) => {
    alive = false;
    say('tray: process error: ' + (e && e.message));
  });
  child.on('exit', (code) => {
    alive = false;
    say('tray: process exited, code ' + code);
  });
  child.stdin.on('error', () => {});
  child.stderr.resume();

  const rl = readline.createInterface({ input: child.stdout });
  rl.on('line', (raw) => {
    const line = raw.replace(/\r$/, '');
    try {
      if (line === 'open') {
        if (onOpen) onOpen();
      } else if (line === 'settings') {
        if (onSettings) onSettings();
      } else if (line === 'night:on' || line === 'night:off') {
        nightOn = line === 'night:on';
        if (onNight) onNight(nightOn);
      } else if (line === 'quit') {
        if (onQuit) onQuit();
      } else if (line.startsWith('error:')) {
        say('tray: ' + line.slice(6));
      }
    } catch (e) {
      say('tray: handler failed: ' + (e && e.message));
    }
  });

  send('init:' + Buffer.from(JSON.stringify({ icon: iconPath, night: nightOn, labels, parentPid: process.pid }), 'utf8').toString('base64'));

  return {
    setStatus(n) {
      try {
        if (n === count) return;
        count = n;
        send('status:' + n);
      } catch (e) {
        say('tray: setStatus failed: ' + (e && e.message));
      }
    },
    setNight(on) {
      try {
        nightOn = !!on;
        send(nightOn ? 'night:on' : 'night:off');
      } catch (e) {
        say('tray: setNight failed: ' + (e && e.message));
      }
    },
    setBlink(on) {
      try {
        const v = !!on;
        if (v === blinking) return;
        blinking = v;
        send(v ? 'blink:on' : 'blink:off');
      } catch (e) {
        say('tray: setBlink failed: ' + (e && e.message));
      }
    },
    stop() {
      try {
        if (stopping) return;
        try { if (alive && child.stdin.writable) child.stdin.write('exit\n'); } catch {}
        stopping = true;
        try { child.stdin.end(); } catch {}
        const t = setTimeout(() => {
          try {
            if (child.exitCode === null && child.signalCode === null && child.pid) child.kill();
          } catch (e) {
            say('tray: kill failed: ' + (e && e.message));
          }
        }, 2000);
        t.unref?.();
      } catch (e) {
        say('tray: stop failed: ' + (e && e.message));
      }
    },
  };
}
