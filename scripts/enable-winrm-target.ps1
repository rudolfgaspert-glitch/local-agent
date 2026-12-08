# Enables WinRM on a Windows VM so that Local Agent can run commands on it (remote_ps).
# The OWNER runs this by hand in an elevated PowerShell on the VM itself.
# The agent never runs this script.
#
# What it does: Enable-PSRemoting -Force -SkipNetworkProfileCheck, then enables the firewall
# rule 'WINRM-HTTP-In-TCP' (Windows Remote Management (HTTP-In)) for the Private and Domain
# profiles only.
#
# What it does NOT do: it does not change TrustedHosts. For a local (non built-in) admin
# account on a workgroup VM you may need LocalAccountTokenFilterPolicy=1
# (HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System). This script does NOT set
# it, it only mentions it; the decision is yours.

$ErrorActionPreference = 'Stop'

$id = [Security.Principal.WindowsIdentity]::GetCurrent()
if (-not (New-Object Security.Principal.WindowsPrincipal($id)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Error 'Run PowerShell as Administrator.'
    exit 1
}

Write-Host 'Enable-PSRemoting -Force -SkipNetworkProfileCheck ...'
Enable-PSRemoting -Force -SkipNetworkProfileCheck | Out-Null
Write-Host 'WinRM is enabled, listener created.'

$rule = Get-NetFirewallRule -Name 'WINRM-HTTP-In-TCP' -ErrorAction SilentlyContinue
if (-not $rule) {
    Write-Warning 'Firewall rule WINRM-HTTP-In-TCP not found.'
} else {
    Set-NetFirewallRule -Name 'WINRM-HTTP-In-TCP' -Enabled True -Profile Private, Domain
    Write-Host 'Firewall rule WINRM-HTTP-In-TCP enabled (profiles: Private, Domain).'
}

Write-Host ''
Write-Host 'TrustedHosts was not changed.'
Write-Host 'If login with a local (non built-in) administrator account fails, you may need'
Write-Host 'LocalAccountTokenFilterPolicy=1; this script does not set it.'
