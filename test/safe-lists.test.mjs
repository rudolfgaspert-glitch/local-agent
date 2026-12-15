import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isSafeCommand, isSafeLinuxCommand } from '../src/policy.js'

test('Linux: mutating commands are not safe', () => {
  const bad = [
    'ip vrf exec default systemctl restart pveproxy',
    'ip netns exec n1 systemctl stop corosync',
    'ip -b /tmp/x',
    'date -s 2020-01-01',
    'hostname evil',
    'sensors -s',
    'uniq a b',
    'nvidia-smi -pl 100',
    'nvidia-smi -r',
    'date -us 2020-01-01',
    'date --set=2020-01-01',
    'sensors -us',
    'ip -ba /tmp/x'
  ]
  for (const c of bad) assert.equal(isSafeLinuxCommand(c), false, c)
})

test('PowerShell: mutating commands are not safe', () => {
  const bad = [
    'Get-Service Spooler | ForEach-Object Stop',
    'Get-Process x | ForEach-Object -MemberName Kill',
    'Get-WindowsUpdate -Install -AcceptAll -AutoReboot',
    'Get-WUInstall',
    'ipconfig /release',
    'arp -d *',
    'git diff --output=x',
    'nvidia-smi -pm 1'
  ]
  for (const c of bad) assert.equal(isSafeCommand(c), false, c)
})

test('Linux: read-only commands stay safe', () => {
  const good = [
    'ip -br addr',
    'ip route',
    'date',
    'hostname',
    'hostname -I',
    'sensors',
    'uniq -c',
    'cat x | sort | uniq -c',
    'nvidia-smi',
    'nvidia-smi --query-gpu=name,memory.used --format=csv',
    'pct exec 105 -- df -h',
    'date -u',
    'date +%s',
    'ip -br link'
  ]
  for (const c of good) assert.equal(isSafeLinuxCommand(c), true, c)
})

test('PowerShell: read-only commands stay safe', () => {
  const good = [
    'Get-Service | ForEach-Object { $_.Name }',
    'Get-Process | Select-Object Name',
    'ipconfig /all',
    'arp -a',
    'git diff',
    'Get-WindowsUpdate'
  ]
  for (const c of good) assert.equal(isSafeCommand(c), true, c)
})

test('hardening: allowlist deny cases', () => {
  for (const c of [
    "ip net e ns1 systemctl restart nginx",
    "ip vr e default systemctl restart nginx",
    "pct exec 101 -- ip net e ns1 systemctl restart nginx",
    "ip link 'set' eth0 down",
    "ip l s eth0 down",
    "ip a d 10.0.0.1/24 dev eth0",
    "ip r fl all",
    "ip addr chg 1 dev x",
    "ip xfrm state deleteall",
    "ip --batch /tmp/x",
    "ip --ba /tmp/x",
    "cat /etc/passwd | uniq - /etc/shadow",
    "date '-s' 2020-01-01",
    "date \\\\-s 2020",
    "date --s=2020-01-01",
    "date --se 2020",
    "sensors --s",
    "sensors '-s'",
    "sort -uo /etc/x /etc/y",
    "sort --output=/etc/x /etc/y",
    "sort -S 1K --compress-program=halt /var/log/syslog",
    "ss -D /etc/hostname",
    "awk -i inplace '{print}' /etc/hosts",
    "journalctl --rot",
    "journalctl --flu",
    "journalctl --setup-keys"
  ]) assert.equal(isSafeLinuxCommand(c), false, c)
  for (const c of [
    "Get-Process n | ForEach-Object { $_.'Kill'() }",
    "Get-Process n | Where-Object { $_.'Kill'() }",
    "Get-Process n | Sort-Object { $_.('Kill')() }",
    "Write-Output Kill -PipelineVariable m | ForEach-Object { Get-Process n | ForEach-Object { $_.$m() } }",
    "Get-WindowsUpdate -Inst -Acc -AutoR",
    "Get-WindowsUpdate –Install –AcceptAll –AutoReboot",
    "Get-WUList -Ins -Acc",
    "Get-ChildItem C:\\\\x -Recurse –Force",
    "arp '-d' *",
    "arp /d *",
    "git log '--output=x'"
  ]) assert.equal(isSafeCommand(c), false, c)
})

test('hardening: allowlist keeps read-only cases', () => {
  for (const c of [
    "ip -br addr",
    "ip -br link",
    "ip route",
    "ip r",
    "ip neigh show",
    "ip netns list",
    "ip -n ns1 addr show",
    "date",
    "date -u",
    "date +%F",
    "date -Iseconds",
    "sensors",
    "uniq -c",
    "cat x | sort | uniq -c",
    "sort -n",
    "ss -tlnp",
    "journalctl -u pveproxy -n 50 --no-pager",
    "awk '{print $1}' /proc/loadavg",
    "grep -i 'error' /var/log/syslog",
    "hostname --all-ip-addresses",
    "nvidia-smi --query-compute-apps=pid,used_memory --format=csv",
    "pct exec 105 -- df -h"
  ]) assert.equal(isSafeLinuxCommand(c), true, c)
  for (const c of [
    "Get-Process | ForEach-Object { $_.Name }",
    "Get-Service | Where-Object Status -eq Running",
    "ipconfig /all",
    "arp -a",
    "git log --oneline",
    "Get-WindowsUpdate",
    "Get-ChildItem C:\\\\x -Recurse"
  ]) assert.equal(isSafeCommand(c), true, c)
})

test('hardening round 2', () => {
  const lb = [
    `awk -v grep=sh 'BEGIN{print "systemctl restart pveproxy" | grep }'`,
    `pct exec 101 -- awk -v grep=sh 'BEGIN{print "x" | grep }'`,
    'pct exec 101 systemctl restart nginx -- uptime',
    'pct exec 101 ip link set eth0 down -- ls',
    `awk --profile=/etc/hostname 'BEGIN{}'`,
    `awk -p/etc/hostname 'BEGIN{}'`,
    `grep -E 'a|b' x`
  ]
  const pb = [
    'Get-Process n | ForEach-Object { $_.\u2018Kill\u2019() }',
    'Get-Process n | ForEach-Object { $_.\u201CKill\u201D() }',
    'git log \u2018--output=x\u2019'
  ]
  const lg = [`awk -F: '{print $1}' /etc/passwd`]
  const pg = ['Get-Process | Format-Table -AutoSize', 'Get-ChildItem -Hidden', 'Get-EventLog -LogName System -InstanceId 41', "Select-String -Path x.log -Pattern 'done.'"]
  for (const c of lb) assert.equal(isSafeLinuxCommand(c), false, c)
  for (const c of pb) assert.equal(isSafeCommand(c), false, c)
  for (const c of lg) assert.equal(isSafeLinuxCommand(c), true, c)
  for (const c of pg) assert.equal(isSafeCommand(c), true, c)
})

test('hardening round 3', () => {
  const aw = 'awk "BEGIN { if (0 ~ /\\"/) {} } BEGIN { grep = \\"sh\\" } BEGIN { print \\"systemctl restart pveproxy\\" | grep } BEGIN { if (0 ~ /\\"/) {} }"'
  for (const c of [aw, 'pct exec 101 -- ' + aw]) assert.equal(isSafeLinuxCommand(c), false, c)
  const ps = 'Write-Output Kill -PipelineVariable m | ForEach-Object { Get-Process n -PipelineVariable \u00e4 | ForEach-Object { $\u00e4.$m() } }'
  assert.equal(isSafeCommand(ps), false, ps)
})

test('hardening round 4', () => {
  for (const c of ['ls /bin/sh /sbin/halt | awk "${u:-"NR==1{grep=\\$0} NR==2{print | grep }"}"', 'echo $HOME', 'grep "$x" f']) assert.equal(isSafeLinuxCommand(c), false, c)
  for (const c of ["awk -F: '{print $1}' /etc/passwd", "grep -v '^#' f"]) assert.equal(isSafeLinuxCommand(c), true, c)
})

test('hardening round 5', () => {
  for (const c of ['cat <(systemctl restart pveproxy)', 'grep x <(ip link set vmbr0 down)', 'pct exec 101 -- cat <(systemctl stop nginx)', '(systemctl restart x)', 'uptime {a,b}']) assert.equal(isSafeLinuxCommand(c), false, c)
  assert.equal(isSafeLinuxCommand("awk '{print $1}' /proc/loadavg"), true)
})

test('hardening round 6', () => {
  const pb = ['Write-Output (shutdown /r /t 0)', 'echo (Disable-NetAdapter -Name Ethernet -Confirm:0)', 'Get-Process -Name (shutdown /a)',
    'Test-Path (Uninstall-Package -Name x)', 'Write-Output @(Export-Csv -Path C:\\x.csv -InputObject 1)',
    '$true -and (Disable-NetAdapter -Name Ethernet -Confirm:0)',
    'Get-Process | ForEach-Object { $_ -and (Unregister-ScheduledTask -TaskName x -Confirm:0) }',
    'Get-PackageProvider -Name NuGet -ForceBootstrap', 'Get-WindowsUpdateLog', 'Get-ProcessMitigation -RegistryConfigFilePath C:\\x.xml',
    'Get-StorageDiagnosticInfo -StorageSubSystemFriendlyName x -DestinationPath C:\\x']
  const pg = ['Get-ADUser -Filter *', 'Get-Printer', 'Get-Service | Where-Object Status -eq Running', 'Get-Process | ForEach-Object { $_.Name }']
  const lb = ['journalctl --fl', 'journalctl --rel', 'journalctl --sma', 'journalctl --syn', 'journalctl --se', 'journalctl --up', 'journalctl --cursor-f=/etc/hostname',
    "awk -l rwarray 'BEGIN{}' /dev/null", `awk 'BEGIN{f="sys" "tem"} BEGIN{@f("x")}'`]
  const lg = ['journalctl -u pveproxy -n 50 --no-pager', 'journalctl --since=today -p err']
  for (const c of pb) assert.equal(isSafeCommand(c), false, c)
  for (const c of pg) assert.equal(isSafeCommand(c), true, c)
  for (const c of lb) assert.equal(isSafeLinuxCommand(c), false, c)
  for (const c of lg) assert.equal(isSafeLinuxCommand(c), true, c)
})
