// Stamps the --app browser window with our own AppUserModelID / relaunch properties,
// so the taskbar groups and pins it as "Local Agent" instead of Edge/Chrome.
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const PS_SCRIPT = String.raw`
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class LaTag {
  [StructLayout(LayoutKind.Sequential, Pack = 4)]
  public struct PKEY { public Guid fmtid; public uint pid; }
  [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IPropertyStore {
    [PreserveSig] int GetCount(out uint c);
    [PreserveSig] int GetAt(uint i, out PKEY k);
    [PreserveSig] int GetValue(ref PKEY k, IntPtr pv);
    [PreserveSig] int SetValue(ref PKEY k, IntPtr pv);
    [PreserveSig] int Commit();
  }
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc p, IntPtr l);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern int GetWindowTextLength(IntPtr h);
  [DllImport("shell32.dll")] static extern int SHGetPropertyStoreForWindow(IntPtr h, ref Guid iid, out IPropertyStore ps);
  [DllImport("ole32.dll")] static extern int PropVariantClear(IntPtr pv);

  static bool SetStr(IPropertyStore ps, uint pid, string val) {
    PKEY k = new PKEY(); k.fmtid = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"); k.pid = pid;
    IntPtr pv = Marshal.AllocCoTaskMem(24);
    try {
      for (int i = 0; i < 24; i++) Marshal.WriteByte(pv, i, 0);
      Marshal.WriteInt16(pv, 0, 31); // VT_LPWSTR
      Marshal.WriteIntPtr(pv, 8, Marshal.StringToCoTaskMemUni(val));
      return ps.SetValue(ref k, pv) == 0;
    } finally { PropVariantClear(pv); Marshal.FreeCoTaskMem(pv); }
  }

  public static bool HasId(IntPtr h, string id) {
    Guid iid = new Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99");
    IPropertyStore ps;
    if (SHGetPropertyStoreForWindow(h, ref iid, out ps) != 0 || ps == null) return false;
    IntPtr pv = Marshal.AllocCoTaskMem(24);
    try {
      for (int i = 0; i < 24; i++) Marshal.WriteByte(pv, i, 0);
      PKEY k = new PKEY(); k.fmtid = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"); k.pid = 5;
      if (ps.GetValue(ref k, pv) != 0) return false;
      if (Marshal.ReadInt16(pv, 0) != 31) return false;
      return Marshal.PtrToStringUni(Marshal.ReadIntPtr(pv, 8)) == id;
    } finally { PropVariantClear(pv); Marshal.FreeCoTaskMem(pv); Marshal.ReleaseComObject(ps); }
  }

  public static bool Tag(IntPtr h, string id, string name, string relaunch, string icon) {
    Guid iid = new Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99");
    IPropertyStore ps;
    if (SHGetPropertyStoreForWindow(h, ref iid, out ps) != 0 || ps == null) return false;
    try {
      SetStr(ps, 2, relaunch);
      if (!string.IsNullOrEmpty(icon)) SetStr(ps, 3, icon + ",0");
      SetStr(ps, 4, name);
      bool ok = SetStr(ps, 5, id);
      ps.Commit();
      return ok;
    } finally { Marshal.ReleaseComObject(ps); }
  }

  public static List<IntPtr> Windows(HashSet<uint> pids) {
    List<IntPtr> res = new List<IntPtr>();
    EnumWindows(delegate(IntPtr h, IntPtr l) {
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (pids.Contains(pid) && IsWindowVisible(h) && GetWindowTextLength(h) > 0) res.Add(h);
      return true;
    }, IntPtr.Zero);
    return res;
  }
}
'@
$prof = $env:LA_PROFILE
$needle = '--user-data-dir=' + $prof
$deadline = (Get-Date).AddSeconds(20)
while ((Get-Date) -lt $deadline) {
  try {
    $pids = New-Object 'System.Collections.Generic.HashSet[uint32]'
    foreach ($p in (Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Replace('"','').Contains($needle) })) {
      [void]$pids.Add([uint32]$p.ProcessId)
    }
    if ($pids.Count -gt 0) {
      foreach ($h in [LaTag]::Windows($pids)) {
        # re-check every cycle: the browser may overwrite the ID after the window appears
        if (-not [LaTag]::HasId($h, $env:LA_APPID)) {
          [void][LaTag]::Tag($h, $env:LA_APPID, $env:LA_NAME, $env:LA_RELAUNCH, $env:LA_ICON)
        }
      }
    }
  } catch {}
  Start-Sleep -Milliseconds 500
}
`

function resolveIcon() {
  const exeIcon = path.join(path.dirname(process.execPath), 'icon.ico')
  if (fs.existsSync(exeIcon)) return exeIcon
  try {
    const here = path.dirname(fileURLToPath(import.meta.url))
    const devIcon = path.join(here, '..', 'assets', 'icon.ico')
    if (fs.existsSync(devIcon)) return devIcon
  } catch {}
  return ''
}

export function defaultRelaunchCommand() {
  return path.basename(process.execPath).toLowerCase() !== 'node.exe'
    ? `"${process.execPath}"`
    : `"${process.execPath}" "${process.argv[1]}"`
}

export function tagAppWindows(profileDir, { appId, displayName, relaunchCommand, iconPath } = {}) {
  if (process.platform !== 'win32' || !profileDir) return
  try {
    const encoded = Buffer.from(PS_SCRIPT, 'utf16le').toString('base64')
    const child = spawn('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded,
    ], {
      windowsHide: true,
      stdio: 'ignore',
      env: {
        ...process.env,
        LA_PROFILE: String(profileDir),
        LA_APPID: String(appId || 'LocalAgent.App'),
        LA_NAME: String(displayName || 'Local Agent'),
        LA_RELAUNCH: String(relaunchCommand || defaultRelaunchCommand()),
        LA_ICON: String(iconPath || resolveIcon()),
      },
    })
    child.on('error', () => {})
    child.unref()
  } catch {}
}
