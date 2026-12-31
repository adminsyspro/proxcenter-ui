// The PowerShell ProxCenter runs in a Windows desktop or template through the
// QEMU guest agent (roadmap#285), as SYSTEM. PowerShell 5.1.
//
// Every script is a constant. Values reach it as one JSON document on standard
// input, never in its text or on a command line: Windows may record both
// (script block logging, command line auditing). Module logging, when a policy
// turns it on, also records what cmdlets are given, so a password only ever
// goes through .NET methods and SecureString, never through a cmdlet or a
// pipeline.
//
// Groups, accounts and firewall rules are named by SID or resource id: their
// names change with the language of Windows. A script prints one line of JSON
// in ASCII, since the agent and Proxmox do not agree on any other encoding.
import { psCommand } from '@/lib/guestFileRestore/writers/agent'

import { APP_NAME_MAX, HIDDEN_CHARS, IDENTITY_MAX, PROGRAM_ARGS_MAX, PROGRAM_PATH, PROGRAM_PATH_MAX } from './appFields'

/** The longest name Windows gives an account. */
export const ACCOUNT_NAME_MAX = 20

/** Marks the certificates we made: the next run replaces them, and no other. */
export const CERTIFICATE_NAME = 'ProxCenter VDI RDP'

/** Rights of a file that only Windows itself and its administrators can open. */
const ADMINISTRATORS = 'O:BAG:SYD:P(A;;FA;;;SY)(A;;FA;;;BA)'
/** The key of the installation of the role under way, and where it leaves how it ended, under System32. */
const ROLE_RUN = String.raw`SOFTWARE\ProxCenter VDI Role`
const ROLE_RESULT = String.raw`\proxcenter-vdi-role.txt`

/** `$id` and `$e.HResult`: how a failure is told, of the error of a `catch`. */
const ERROR_ID = String.raw`  $e = $_.Exception
  while ($e.InnerException) { $e = $e.InnerException }
  $id = ([string]$_.FullyQualifiedErrorId -split ',')[0]
  if ($id -notmatch '^[A-Za-z0-9_]+$') { $id = $e.GetType().Name }
`

/**
 * A failure is told by its step, the error's identifier and its code: Windows
 * writes its messages in its own language, with the values in them. Each answer
 * repeats the number of the question (`run` in guestAgent.ts).
 *
 * `$wmi`: the question of `outOfDomain`, or the last one of `Ask`. `exit` would
 * wait for it as long as it is not answered, and hold the agent and the lock.
 */
function script(body: string, { locked = false } = {}): string {
  return String.raw`$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'; $WarningPreference = 'SilentlyContinue'
function Answer($o) {
  if ($in) { $o['ask'] = $in['ask'] }
  $json = ConvertTo-Json -Compress -InputObject $o
  [Console]::Out.WriteLine([regex]::Replace($json, '[^\x20-\x7e]', { param($m) '\u{0:x4}' -f [int][char]$m.Value }))
}
$windows = $env:SystemRoot
$terminal = 'HKLM:\SYSTEM\CurrentControlSet\Control\Terminal Server'
$listener = $terminal + '\WinStations\RDP-Tcp'
$answerFile = $windows + '\System32\Sysprep\proxcenter-unattend.xml'
$sysprepRun = 'SOFTWARE\ProxCenter VDI Sysprep'
$joinRun = 'SOFTWARE\ProxCenter VDI Join'
$roleRun = '${ROLE_RUN}'
$roleResult = $windows + '\System32${ROLE_RESULT}'
$administrators = '${ADMINISTRATORS}'
$step = 'start'
try {
${INPUT}${locked ? LOCK : ''}${body}
} catch {
${ERROR_ID}  Answer @{ ok = $false; detail = '{0}: {1} 0x{2:x8}' -f $step, $id, $e.HResult }
}
if ($wmi.InvocationStateInfo.State -eq 'Running') { [Environment]::Exit(0) }
exit 0`
}

const INPUT = String.raw`Add-Type -AssemblyName System.Web.Extensions
$in = (New-Object System.Web.Script.Serialization.JavaScriptSerializer).DeserializeObject([Console]::In.ReadToEnd())
`

/**
 * One script at a time in this Windows, until its process ends. A file that only
 * administrators can open, in a folder only they can write: a user could hold a
 * named mutex, or a file they can read, and block their own desktop. Only a
 * sharing violation (0x80070020) is another run; any other error is ours.
 */
const LOCK = String.raw`$step = 'lock'
$acl = New-Object Security.AccessControl.FileSecurity
$acl.SetSecurityDescriptorSddlForm($administrators)
$until = [DateTime]::UtcNow.AddSeconds(20)
while ($true) {
  try { $lock = New-Object IO.FileStream ($windows + '\System32\proxcenter-vdi.lock'), 'OpenOrCreate', 'Write', 'None', 4096, 'None', $acl; break }
  catch {
    if ($_.Exception.GetBaseException().HResult -ne 0x80070020) { throw }
    if ([DateTime]::UtcNow -gt $until) { throw 'busy' }
    Start-Sleep -Milliseconds 250
  }
}
`

/**
 * What the user policy of a managed account holds. Its user does not know the
 * password of Windows: a locked session is one they cannot get back into. A
 * number is a REG_DWORD, a text a REG_SZ, as the policies of Windows write them.
 */
const NO_LOCK_POLICY: { key: string; name: string; value: number | string }[] = [
  // "Remove Lock Computer": Win+L, the Ctrl+Alt+Del screen, the Start menu.
  { key: String.raw`Software\Microsoft\Windows\CurrentVersion\Policies\System`, name: 'DisableLockWorkstation', value: 1 },
  // "Password protect the screen saver", disabled: it may show, and never locks.
  { key: String.raw`Software\Policies\Microsoft\Windows\Control Panel\Desktop`, name: 'ScreenSaverIsSecure', value: '0' },
]

/** One record of a registry.pol, `[key;value;type;size;data]` ([MS-GPREG] 2.2.1), in base64. */
function policyRecord({ key, name, value }: (typeof NO_LOCK_POLICY)[number]): string {
  const text = (t: string) => Buffer.from(t, 'utf16le')
  const number = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b }
  const [type, data] = typeof value === 'number' ? [4, number(value)] : [1, text(`${value}\0`)]
  return Buffer.concat([text(`[${key}\0;${name}\0;`), number(type), text(';'), number(data.length), text(';'), data, text(']')]).toString('base64')
}

/**
 * What Windows answers most when a name is not found (9002, 9003, 9501, 9852), a
 * controller not reached (53, 64, 121, 1231, 1311, 1460, 1722), a domain not found
 * (1355), or a join refused; 5 last, its text being the shortest.
 */
const WINDOWS_CODES = [9002, 9003, 9501, 9852, 11001, 53, 64, 121, 1231, 1311, 1460, 1722, 1355, 1326, 1331, 1396, 1789, 2224, 2691, 2732, 8557, 5].join(', ')

/** One word of what the parts below say in `$left`: the only words of theirs that go into a log. */
const LOCK_WORD = String.raw`(?:(?:domain|policy|session|inactivity)_0x[0-9a-f]{8}|lock_kept_in_domain|policy_damaged|inactivity_was_\d{1,10}|inactivity_restart)`
export const LOCK_WORDS = `${LOCK_WORD}(?: ${LOCK_WORD})*`

/**
 * `Attempt` runs one part. Its failure goes to `$left`, by its part and code, and
 * no further: a desktop that may lock still opens. In a domain nothing is done:
 * how its machines lock is its own affair. One that does not say is left alone too.
 *
 * WMI is asked aside, and not waited for more than 8 s: this runs before each
 * connection. The limit of the cmdlet is on the answer; nothing is said of the time
 * it takes to reach a WMI service that is stuck.
 */
const outOfDomain = (parts: string) => String.raw`$left = New-Object Collections.ArrayList
function Attempt($part, $do) {
  try { & $do } catch { $null = $left.Add(('{0}_0x{1:x8}' -f $part, $_.Exception.GetBaseException().HResult)) }
}
$wmi = [PowerShell]::Create().AddScript('(Get-CimInstance Win32_ComputerSystem -OperationTimeoutSec 5 -ErrorAction Stop).PartOfDomain')
Attempt 'domain' {
$asked = $wmi.BeginInvoke()
if (-not $asked.AsyncWaitHandle.WaitOne(8000)) { throw (New-Object TimeoutException) }
if ($wmi.EndInvoke($asked)[0]) { $null = $left.Add('lock_kept_in_domain'); return }
${parts}}
`

/**
 * The machine's own limit ("Interactive logon: Machine inactivity limit") locks
 * whatever the user policy says. Windows reads it when it starts: until then the
 * old one holds, and is said each time, for an administrator to put back. The key
 * that holds it is volatile: the restart that ends the old limit removes it.
 */
const NO_INACTIVITY_LOCK = String.raw`Attempt 'inactivity' {
  $system = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System'
  $waits = 'SOFTWARE\ProxCenter VDI Inactivity'
  $limit = [int64](Get-ItemProperty $system).InactivityTimeoutSecs
  if ($limit -gt 0) {
    $key = [Microsoft.Win32.Registry]::LocalMachine.CreateSubKey($waits, $true, [Microsoft.Win32.RegistryOptions]::Volatile)
    $key.SetValue('Limit', $limit, 'DWord')
    $key.Dispose()
    Set-ItemProperty $system InactivityTimeoutSecs 0 -Type DWord
  }
  $key = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey($waits)
  if ($key) {
    $null = $left.Add('inactivity_was_' + $key.GetValue('Limit'))
    $null = $left.Add('inactivity_restart')
    $key.Dispose()
  }
}
`

/**
 * No lock for `$user`. The policy is a local one of this account alone, as the
 * policy editor would write it: Windows applies it at each sign-in, the first
 * one included, and no profile has to be loaded here: one left loaded would keep
 * its user out. What is in that policy already stays, and a file that is not a
 * whole policy is not touched. Its version goes up first: when the file then
 * fails, the next call does both again. A session that is open gets the same
 * values at once.
 *
 * `Put`: a file is whole or not there, whenever this stops. A new one is made in
 * its folder, whose rights it inherits, and keeps them when it moves. Replace
 * gives it the rights of the one it replaces, and can stop with that one under
 * its second name only, which `Recover` gives back. A file not finished is of no
 * use to anyone: it goes.
 */
const NO_LOCK = outOfDomain(String.raw`Attempt 'policy' {
  # One character per byte.
  $bytes = [Text.Encoding]::GetEncoding(28591)
  function Recover($path) {
    [IO.File]::Delete($path + '.proxcenter-new')
    if ([IO.File]::Exists($path)) { [IO.File]::Delete($path + '.proxcenter-old') }
    elseif ([IO.File]::Exists($path + '.proxcenter-old')) { [IO.File]::Move($path + '.proxcenter-old', $path) }
  }
  function Put($path, $text) {
    $next = $path + '.proxcenter-new'
    $data = $bytes.GetBytes($text)
    $stream = [IO.File]::Create($next)
    try { $stream.Write($data, 0, $data.Length); $stream.Flush($true) } finally { $stream.Dispose() }
    if ([IO.File]::Exists($path)) {
      [IO.File]::Replace($next, $path, $path + '.proxcenter-old')
      [IO.File]::Delete($path + '.proxcenter-old')
    } else { [IO.File]::Move($next, $path) }
  }
  $gpo = $windows + '\System32\GroupPolicyUsers\' + $user.SID.Value
  $null = [IO.Directory]::CreateDirectory($gpo + '\User')
  $file = $gpo + '\User\Registry.pol'
  $index = $gpo + '\gpt.ini'
  Recover $file
  Recover $index
  $header = $bytes.GetString([Convert]::FromBase64String('${Buffer.from('PReg\x01\0\0\0', 'latin1').toString('base64')}'))
  $old = ''
  if ([IO.File]::Exists($file)) { $old = $bytes.GetString([IO.File]::ReadAllBytes($file)) }
  $whole = $old.StartsWith($header, [StringComparison]::Ordinal) -and ($old.Length -eq 8 -or $old.EndsWith(']' + [char]0, [StringComparison]::Ordinal))
  if ($old -and -not $whole) { $null = $left.Add('policy_damaged'); return }
  $new = $old
  if (-not $new) { $new = $header }
  foreach ($r in ${NO_LOCK_POLICY.map(p => `'${policyRecord(p)}'`).join(', ')}) {
    $record = $bytes.GetString([Convert]::FromBase64String($r))
    if ($new.IndexOf($record, [StringComparison]::Ordinal) -lt 0) { $new += $record }
  }
  $version = [int64]0
  $extensions = ''
  $others = @()
  if ([IO.File]::Exists($index)) {
    foreach ($l in [IO.File]::ReadAllLines($index, $bytes)) {
      if ($l -match '^Version=(\d+)') { $version = [int64]$Matches[1] }
      elseif ($l -match '^gPCUserExtensionNames=(.*)$') { $extensions = $Matches[1] }
      elseif ($l -and $l -ne '[General]') { $others += $l }
    }
  }
  $known = $extensions -like '*{35378EAC-683F-11D2-A89A-00C04FBBCFA2}*'
  if ($new.Length -ne $old.Length -or -not $known) {
    if (-not $known) { $extensions = '[{35378EAC-683F-11D2-A89A-00C04FBBCFA2}{D02B1F73-3407-48AE-BA88-E8213C6761F1}]' + $extensions }
    Put $index ((@('[General]') + $others + ('gPCUserExtensionNames=' + $extensions) + ('Version=' + ($version + 0x10000)) + '') -join [Environment]::NewLine)
    Put $file $new
  }
}
Attempt 'session' {
  $hive = [Microsoft.Win32.Registry]::Users.OpenSubKey($user.SID.Value)
  if ($hive) {
    $hive.Dispose()
${NO_LOCK_POLICY.map(({ key, name, value }) => String.raw`    [Microsoft.Win32.Registry]::SetValue('HKEY_USERS\' + $user.SID.Value + '${'\\' + key}', '${name}', ${typeof value === 'number' ? `${value}, 'DWord'` : `'${value}', 'String'`})`).join('\n')}
  }
}
${NO_INACTIVITY_LOCK}`)

/** Setup over, then what decides whether this Windows can become a desktop. A volume that does not say counts as encrypted. */
export const WINDOWS_STATE_SCRIPT = script(String.raw`$setup = Get-ItemProperty 'HKLM:\SYSTEM\Setup'
$image = (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Setup\State').ImageState
if ([int]$setup.SystemSetupInProgress -ne 0 -or [int]$setup.OOBEInProgress -ne 0 -or $image -ne 'IMAGE_STATE_COMPLETE') {
  Answer @{ ok = $true; ready = $false }
} else {
  $version = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion'
  $volumes = @()
  try { $volumes = @(Get-CimInstance -Namespace 'root\cimv2\Security\MicrosoftVolumeEncryption' -ClassName Win32_EncryptableVolume) }
  catch { if (@('InvalidNamespace', 'InvalidClass') -notcontains [string]$_.Exception.NativeErrorCode) { throw } }
  $encrypted = $false
  foreach ($v in $volumes) {
    $r = Invoke-CimMethod -InputObject $v -MethodName GetConversionStatus
    if ($r.ReturnValue -ne 0 -or $r.ConversionStatus -ne 0) { $encrypted = $true }
  }
  Answer @{
    ok = $true; ready = $true
    edition = [string]$version.EditionID
    build = [int]$version.CurrentBuildNumber
    domainJoined = [bool](Get-CimInstance Win32_ComputerSystem).PartOfDomain
    bitlocker = $encrypted
  }
}`)

/** The two rules `RDP_SOURCES_SCRIPT` writes, and no other. */
const SOURCES_RULE = 'ProxCenterVdiRdpSources'
/**
 * Lets in to Remote Desktop everybody but `blocked`, ranges of addresses; nobody is
 * blocked when it is empty. A rule that blocks wins over those that let in, whoever wrote
 * them: Windows, the role of a server, or the domain. With fewer people connected from the
 * others than `sessions`, and somebody from one of these: nothing is written, and it says
 * from which.
 */
export const RDP_SOURCES_SCRIPT = script(String.raw`$blocked = @($in['blocked'])
function Bytes($a) { $ip = [Net.IPAddress]::Parse($a); if ($ip.IsIPv4MappedToIPv6) { $ip = $ip.MapToIPv4() }; [BitConverter]::ToString($ip.GetAddressBytes()) }
$step = 'firewall_in_force'
# Switched off, or told by the domain to leave the rules of the computer out.
if ($blocked.Count -gt 0 -and @(Get-NetFirewallProfile -PolicyStore ActiveStore | Where-Object { [string]$_.Enabled -ne 'True' -or [string]$_.AllowLocalFirewallRules -eq 'False' }).Count -gt 0) { throw 'firewall_off' }
$step = 'connections'
$elsewhere = $null; $expected = 0
foreach ($c in @(Get-NetTCPConnection -LocalPort 3389 -State Established -ErrorAction SilentlyContinue)) {
  if ([Net.IPAddress]::IsLoopback([Net.IPAddress]::Parse($c.RemoteAddress))) { continue }
  $from = Bytes $c.RemoteAddress; $outside = $false
  foreach ($r in $blocked) {
    $first, $last = $r -split '-' | ForEach-Object { Bytes $_ }
    if ($from.Length -eq $first.Length -and [string]::CompareOrdinal($from, $first) -ge 0 -and [string]::CompareOrdinal($from, $last) -le 0) { $outside = $true; break }
  }
  if ($outside) { $elsewhere = [string]$c.RemoteAddress } else { $expected++ }
}
if ($elsewhere -and $expected -lt [int]$in['sessions']) { Answer @{ ok = $true; elsewhere = $elsewhere }; exit 0 }
$step = 'firewall'
foreach ($protocol in 'TCP', 'UDP') {
  $name = '${SOURCES_RULE}-' + $protocol
  $rule = Get-NetFirewallRule -Name $name -ErrorAction SilentlyContinue
  if ($blocked.Count -eq 0) { if ($rule) { $rule | Remove-NetFirewallRule }; continue }
  if ($rule) { Set-NetFirewallRule -Name $name -Enabled True -Direction Inbound -Action Block -Profile Any -Protocol $protocol -LocalPort 3389 -RemoteAddress $blocked }
  else { $null = New-NetFirewallRule -Name $name -DisplayName ('ProxCenter VDI RDP ' + $protocol) -Enabled True -Direction Inbound -Action Block -Profile Any -Protocol $protocol -LocalPort 3389 -RemoteAddress $blocked }
}
Answer @{ ok = $true; elsewhere = $null }`, { locked: true })

/**
 * The new certificate is bound before the old ones go, so that the listener
 * always has one. It is always a new one: a template made from a prepared
 * desktop would otherwise give its key to every clone. A key that cannot be
 * deleted is a warning: Sysprep leaves those of the source unusable, and
 * Windows then deletes the certificate before it fails on the key.
 *
 * A local policy wins over the values of the listener: what counts is read back
 * before the restart.
 *
 * A template made from a desktop that let in some addresses only has that rule too.
 *
 * `managedAccount`: ProxCenter will make the account of its user (ENSURE_ACCOUNT_SCRIPT).
 */
export const CONFIGURE_RDP_SCRIPT = script(String.raw`$name = [string]$in['computerName']
$step = 'name'
$next = (Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\ComputerName\ComputerName').ComputerName
if ($next -ne $name) { Rename-Computer -NewName $name -Force }
$step = 'remote_desktop'
Set-ItemProperty $terminal fDenyTSConnections 0 -Type DWord
Set-ItemProperty $listener UserAuthentication 1 -Type DWord
Set-ItemProperty $listener SecurityLayer 2 -Type DWord
Set-ItemProperty $listener PortNumber 3389 -Type DWord
$step = 'firewall'
$rules = @(Get-NetFirewallRule -Group '@FirewallAPI.dll,-28752' | Where-Object { $_.Direction -eq 'Inbound' })
if ($rules.Count -eq 0) { throw 'no_rule' }
$rules | Enable-NetFirewallRule
Get-NetFirewallRule -Name '${SOURCES_RULE}-*' -ErrorAction SilentlyContinue | Remove-NetFirewallRule
$step = 'certificate'
$cert = New-SelfSignedCertificate -Type Custom -Subject ('CN=' + $name) -FriendlyName '${CERTIFICATE_NAME}' -CertStoreLocation 'Cert:\LocalMachine\My' -Provider 'Microsoft Software Key Storage Provider' -KeyAlgorithm RSA -KeyLength 2048 -HashAlgorithm SHA256 -KeyExportPolicy NonExportable -KeyUsage DigitalSignature, KeyEncipherment -TextExtension '2.5.29.37={text}1.3.6.1.5.5.7.3.1' -NotAfter (Get-Date).AddYears(10)
$step = 'certificate_key'
$key = $env:ProgramData + '\Microsoft\Crypto\Keys\' + [Security.Cryptography.X509Certificates.RSACertificateExtensions]::GetRSAPrivateKey($cert).Key.UniqueName
$acl = [IO.File]::GetAccessControl($key, 'Access')
$networkService = New-Object Security.Principal.SecurityIdentifier 'S-1-5-20'
$acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule $networkService, 'Read', 'Allow'))
[IO.File]::SetAccessControl($key, $acl)
$step = 'certificate_binding'
Set-ItemProperty $listener SSLCertificateSHA1Hash $cert.GetCertHash() -Type Binary
$step = 'old_certificates'
$answer = @{ ok = $true }
foreach ($old in @(Get-ChildItem 'Cert:\LocalMachine\My' | Where-Object { $_.FriendlyName -eq '${CERTIFICATE_NAME}' -and $_.Thumbprint -ne $cert.Thumbprint })) {
  try { Remove-Item -LiteralPath $old.PSPath -DeleteKey }
  catch { $answer.warning = 'old_key_not_deleted'; if (Test-Path -LiteralPath $old.PSPath) { Remove-Item -LiteralPath $old.PSPath } }
}
$step = 'answer_files'
foreach ($d in ($windows + '\Panther\Unattend'), ($windows + '\Panther'), ($windows + '\System32\Sysprep'), $env:SystemDrive) {
  foreach ($f in 'unattend.xml', 'unattend-original.xml', 'autounattend.xml', 'proxcenter-unattend.xml') {
    if (Test-Path -LiteralPath ($d + '\' + $f)) { Remove-Item -LiteralPath ($d + '\' + $f) -Force }
  }
}
$policy = Get-ItemProperty 'HKLM:\SOFTWARE\Policies\Microsoft\Windows NT\Terminal Services' -ErrorAction SilentlyContinue
function InForce($path, $value) { if ($null -ne $policy.$value) { [int]$policy.$value } else { [int](Get-ItemProperty $path).$value } }
$step = 'remote_desktop_in_force'
if ((InForce $terminal 'fDenyTSConnections') -ne 0) { throw 'refused_by_policy' }
$step = 'nla_in_force'
if ((InForce $listener 'UserAuthentication') -ne 1) { throw 'refused_by_policy' }
$step = 'tls_in_force'
if ((InForce $listener 'SecurityLayer') -ne 2) { throw 'refused_by_policy' }
if ($in['managedAccount']) {
${outOfDomain(NO_INACTIVITY_LOCK)}$left.Remove('inactivity_restart')
if ($left.Count) { $answer.warning = @(@($answer.warning) + $left | Where-Object { $_ }) -join ' ' }
}
$step = 'restart'
$null = & ($windows + '\System32\shutdown.exe') /r /t 5
if (@(0, 1115, 1190) -notcontains $LASTEXITCODE) { throw ('exit_' + $LASTEXITCODE) }
Answer $answer`, { locked: true })

/**
 * The certificate is the one the listener serves, seen by a real TLS handshake
 * from inside: when Windows cannot read the key of the bound certificate, it
 * serves one of its own and says nothing. The request offers TLS and CredSSP
 * (0x03), and stops before CredSSP. TLS 1.2 by name: left to itself, .NET may
 * offer nothing newer than TLS 1.0 on an older Windows.
 */
export const READ_IDENTITY_SCRIPT = script(String.raw`function Fingerprint($der) { 'sha256:' + [BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($der)).Replace('-', ':').ToLowerInvariant() }
$step = 'bound_certificate'
$fingerprint = ''
$bound = (Get-ItemProperty $listener).SSLCertificateSHA1Hash
if ($bound) {
  $thumbprint = [BitConverter]::ToString($bound).Replace('-', '')
  $cert = @('My', 'Remote Desktop') | ForEach-Object { Get-Item -LiteralPath ('Cert:\LocalMachine\' + $_ + '\' + $thumbprint) -ErrorAction SilentlyContinue } | Select-Object -First 1
  if ($cert) { $fingerprint = Fingerprint $cert.RawData }
}
$step = 'machine_sid'
$admin = Get-LocalUser | Where-Object { $_.SID.Value -match '^S-1-5-21-.*-500$' }
$step = 'listening'
$ports = [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() | ForEach-Object { $_.Port }
if (@($ports) -notcontains 3389) { throw 'nothing_on_3389' }
$step = 'served_certificate'
$tcp = New-Object Net.Sockets.TcpClient
try {
  $tcp.ReceiveTimeout = 5000; $tcp.SendTimeout = 5000
  $tcp.Connect('127.0.0.1', 3389)
  $stream = $tcp.GetStream()
  $stream.Write([byte[]](3, 0, 0, 19, 14, 0xe0, 0, 0, 0, 0, 0, 1, 0, 8, 0, 3, 0, 0, 0), 0, 19)
  $reply = New-Object byte[] 19
  $got = 0
  while ($got -lt 19) { $n = $stream.Read($reply, $got, 19 - $got); if ($n -eq 0) { break }; $got += $n }
  if ($got -lt 19 -or $reply[11] -ne 2) { throw 'no_tls' }
  $tls = New-Object Net.Security.SslStream $stream, $false, { $true }
  $tls.AuthenticateAsClient('localhost', $null, 'Tls12', $false)
  $served = Fingerprint $tls.RemoteCertificate.GetRawCertData()
} finally { $tcp.Close() }
if (-not $fingerprint) { throw 'none_bound' }
if ($served -ne $fingerprint) { throw 'not_the_bound_one' }
Answer @{
  ok = $true
  computerName = [Environment]::MachineName
  machineSid = [string]$admin.SID.AccountDomainSid
  certFingerprint = $served
  rdpListening = $true
}`)

/**
 * One call at a time: two at once would each create an account.
 * The account is created through ADSI, which takes our 51-character marker
 * where New-LocalUser stops at 48, and which gives the marker with the account.
 * 0x10240: ordinary account, password never expires, user cannot change it.
 * The groups come before the settings: Windows refuses those of an
 * administrator (ERROR_LAST_ADMIN).
 *
 * The password is tried once, on the repaired account, with a network logon: it
 * loads no profile. Windows answers 1326 for a wrong password, and looks at
 * logon rights only after a right one (1385). Only 1326 leads to a reset, which
 * costs the user their DPAPI secrets; any other error is a doubt, and a warning.
 * The failed try can lock the account under a strict policy: hence the second
 * unlock. Add-Type runs the C# compiler, which writes to the disk: on a full one,
 * or where csc.exe is blocked, the password is not checked, and the user can
 * still come in and make room.
 *
 * `lock`: what may still lock Windows, whose password its user does not know.
 */
export const ENSURE_ACCOUNT_SCRIPT = script(String.raw`$marker = [string]$in['marker']
$secret = New-Object Security.SecureString
foreach ($c in ([string]$in['password']).ToCharArray()) { $secret.AppendChar($c) }
$step = 'find'
$all = @(Get-LocalUser)
$user = @($all | Where-Object { $_.Description -ceq $marker })
if ($user.Count -gt 1) { throw 'marker_used_twice' }
$user = $user[0]
if ($user) {
  if ([int64]($user.SID.Value -split '-')[-1] -lt 1000) { throw 'built_in_account' }
  $check = -not $in['resetPassword']
  if (-not $check) { $step = 'password'; Set-LocalUser -SID $user.SID -Password $secret }
} else {
  $step = 'create'
  $taken = @($all.Name) + @((Get-LocalGroup).Name) + [Environment]::MachineName
  $computer = [ADSI]('WinNT://' + [Environment]::MachineName + ',computer')
  foreach ($n in $in['names']) {
    if ($taken -contains $n) { continue }
    $new = $computer.Create('User', $n)
    $new.SetPassword([string]$in['password'])
    $new.Put('Description', $marker)
    $new.Put('FullName', [string]$in['fullName'])
    $new.Put('UserFlags', 0x10240)
    $new.SetInfo()
    $user = Get-LocalUser -Name $n
    break
  }
  if (-not $user) { throw 'no_free_name' }
}
$step = 'groups'
foreach ($g in 'S-1-5-32-555', 'S-1-5-32-545') {
  try { Add-LocalGroupMember -SID $g -Member $user.SID.Value } catch { if ($_.FullyQualifiedErrorId -notlike 'MemberExists*') { throw } }
}
try { Remove-LocalGroupMember -SID 'S-1-5-32-544' -Member $user.SID.Value } catch { if ($_.FullyQualifiedErrorId -notlike 'MemberNotFound*') { throw } }
$step = 'settings'
Set-LocalUser -SID $user.SID -PasswordNeverExpires $true -UserMayChangePassword $false -AccountNeverExpires
Enable-LocalUser -SID $user.SID
function Unlock {
  $account = [ADSI]('WinNT://' + [Environment]::MachineName + '/' + $user.Name + ',user')
  if ($account.InvokeGet('IsAccountLocked')) { $account.InvokeSet('IsAccountLocked', $false); $account.SetInfo() }
}
$step = 'unlock'
Unlock
$answer = @{ ok = $true; name = $user.Name }
if ($check) {
  $step = 'check_password'
  try {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class PxcLogon {
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool LogonUserW(string user, string domain, string password, int type, int provider, out IntPtr token);
  [DllImport("kernel32.dll")]
  static extern bool CloseHandle(IntPtr handle);
  public static int Try(string user, string password) {
    IntPtr token;
    if (!LogonUserW(user, ".", password, 3, 0, out token)) return Marshal.GetLastWin32Error();
    CloseHandle(token);
    return 0;
  }
}
'@
    $code = [PxcLogon]::Try($user.Name, [string]$in['password'])
  } catch { $code = $_.Exception.GetBaseException().HResult }
  if ($code -eq 1326) {
    Set-LocalUser -SID $user.SID -Password $secret
    Unlock
    $answer.warning = 'password_reset'
  } elseif ($code -notin 0, 1385) { $answer.warning = 'password_not_checked_' + $code }
}
${NO_LOCK}if ($left.Count) { $answer.lock = $left -join ' ' }
Answer $answer`, { locked: true })

/**
 * `Ask` runs `$code` aside, `$values` being its `$args`, and does not wait for it
 * more than `$seconds`: a controller that is silent may hold a cmdlet for minutes.
 * One question after the other, and none after one that was not answered. Its
 * failure is told by the code of Windows, which its cmdlets only give as a text: the
 * text Windows has for a code is looked for in theirs, in the language they share.
 */
const ASK = String.raw`function Ask($seconds, $code, $values) {
  $script:wmi = [PowerShell]::Create().AddScript('$ErrorActionPreference = ''Stop''; $ProgressPreference = ''SilentlyContinue''; ' + $code)
  foreach ($v in $values) { $null = $wmi.AddArgument($v) }
  $asked = $wmi.BeginInvoke()
  if (-not $asked.AsyncWaitHandle.WaitOne($seconds * 1000)) { throw (New-Object TimeoutException) }
  try { $wmi.EndInvoke($asked) } catch {
    $e = $_.Exception.GetBaseException()
    foreach ($c in ${WINDOWS_CODES}) {
      if ($e.Message.Contains((New-Object ComponentModel.Win32Exception $c).Message)) { throw ('win32_' + $c) }
    }
    if ($e -is [Management.Automation.RuntimeException]) { throw ([string]$e.ErrorRecord.FullyQualifiedErrorId -split ',')[0] }
    throw
  }
}
`

/**
 * Add-Computer asks WMI to join: that work goes on when our process ends. The
 * key says that a join was begun since Windows last started, and is volatile: until
 * the restart, nobody can say whether this desktop has joined, and nothing is done.
 */
const RESTARTED = String.raw`$step = 'restart'
if (Test-Path -LiteralPath ('HKLM:\' + $joinRun)) { throw 'restart_pending' }
`

/**
 * Its `$args`: the controller to ask, or nothing for the one Windows has. Only one
 * that has the computer can answer for it, and Windows may pick another.
 */
const CHANNEL = "'if ($args[0]) { Test-ComputerSecureChannel -Server $args[0] } else { Test-ComputerSecureChannel }' @($in['controller'])"

/**
 * Whether Windows is a member of a domain, and whether the domain knows it: its
 * secure channel. An answer without a clear yes or no is an error: the password of
 * a desktop that has joined would be changed.
 */
export const READ_DOMAIN_SCRIPT = script(String.raw`${ASK}${RESTARTED}$step = 'domain'
$system = @(Ask 8 'Get-CimInstance Win32_ComputerSystem -OperationTimeoutSec 5')[0]
if ($system.PartOfDomain -isnot [bool]) { throw 'unknown' }
$channel = $false
if ($system.PartOfDomain) { try { $channel = [bool]@(Ask 15 ${CHANNEL})[0] } catch {} }
Answer @{
  ok = $true
  computerName = [Environment]::MachineName
  joined = $system.PartOfDomain
  domain = [string]$system.Domain
  channel = $channel
}`, { locked: true })

/**
 * Joins with the password of the computer alone, which the directory holds
 * already: the credential has no user name. The desktop must find the domain in its
 * own DNS, as Windows will later, and the controller that has the computer.
 *
 * A join that was refused leaves Windows as it was. One that does not end in time
 * may still succeed: Windows restarts, and is asked afterwards.
 */
export const JOIN_DOMAIN_SCRIPT = script(String.raw`${ASK}${RESTARTED}$step = 'resolve'
$null = Ask 15 @'
if (-not @(Resolve-DnsName -Type SRV -Name ('_ldap._tcp.dc._msdcs.' + $args[0]) -DnsOnly | Where-Object { $_.Type -eq 'SRV' })) { throw 'no_controller' }
[Net.Dns]::GetHostAddresses($args[1])
'@ @($in['domain'], $in['controller'])
$step = 'join'
$secret = [Security.SecureString]::new()
foreach ($c in ([string]$in['password']).ToCharArray()) { $secret.AppendChar($c) }
$credential = [Management.Automation.PSCredential]::new([pscustomobject]@{ UserName = $null; Password = $secret })
[Microsoft.Win32.Registry]::LocalMachine.CreateSubKey($joinRun, $true, [Microsoft.Win32.RegistryOptions]::Volatile).Dispose()
$late = $null
try { $null = Ask 60 'Add-Computer -DomainName $args[0] -Server $args[1] -Credential $args[2] -Options UnsecuredJoin, PasswordPass -Force' @($in['domain'], $in['controller'], $credential) }
catch {
  if ($_.Exception.GetBaseException() -isnot [TimeoutException]) { [Microsoft.Win32.Registry]::LocalMachine.DeleteSubKey($joinRun, $false); throw }
  $late = $_
}
$step = 'restart'
$null = & ($windows + '\System32\shutdown.exe') /r /t 5
if (@(0, 1115, 1190) -notcontains $LASTEXITCODE) { throw ('exit_' + $LASTEXITCODE) }
if ($late) { $step = 'join'; throw $late }
Answer @{ ok = $true }`, { locked: true })

/**
 * nltest names a status in numbers, whatever the language, and exits with 0 even when
 * that status is a failure: only its words, left in `$said`, tell.
 */
const NLTEST = String.raw`function Nltest($seconds, $argument) {
  $nltest = New-Object Diagnostics.Process
  $nltest.StartInfo.FileName = $windows + '\System32\nltest.exe'
  $nltest.StartInfo.Arguments = $argument
  $nltest.StartInfo.UseShellExecute = $false
  $nltest.StartInfo.CreateNoWindow = $true
  $nltest.StartInfo.RedirectStandardOutput = $true
  $nltest.StartInfo.RedirectStandardError = $true
  $null = $nltest.Start()
  if (-not $nltest.WaitForExit($seconds * 1000)) { $nltest.Kill(); throw (New-Object TimeoutException) }
  $script:said = $nltest.StandardOutput.ReadToEnd() + $nltest.StandardError.ReadToEnd()
  if ($said -match '= ([1-9]\d{0,9}) 0x') { throw ('win32_' + $Matches[1]) }
  if ($nltest.ExitCode -ne 0) { throw ('exit_{0:x}' -f $nltest.ExitCode) }
}
`

/**
 * The password a desktop joined with stays valid in the directory until its machine
 * changes it. Windows does so at the controller its secure channel is with, and
 * nltest takes no other for that: the channel is put first on the one that has the
 * computer.
 */
export const RENEW_MACHINE_PASSWORD_SCRIPT = script(String.raw`${ASK}${RESTARTED}${NLTEST}$step = 'reset'
if ($in['controller']) { Nltest 30 ('/sc_reset:' + $in['domain'] + '\' + $in['controller']) }
$step = 'renew'
Nltest 35 ('/sc_change_pwd:' + $in['domain'])
$step = 'channel'
if (-not @(Ask 20 ${CHANNEL})[0]) { throw 'channel_down' }
Answer @{ ok = $true }`, { locked: true })

/** What letting accounts in asks of Windows first; the reasons are at ALLOW_DOMAIN_USER_SCRIPT. */
const IN_DOMAIN = String.raw`$step = 'domain'
$system = @(Ask 8 'Get-CimInstance Win32_ComputerSystem -OperationTimeoutSec 5')[0]
if (-not $system.PartOfDomain -or $system.Domain -ne $in['domain']) { throw 'other_domain' }
`
const CHANNEL_UP = String.raw`$step = 'channel'
$verify = '/sc_verify:' + $in['domain']
try {
  try { Nltest 10 $verify }
  catch [TimeoutException] { Nltest 15 $verify }
  if ($said -notmatch '= 0 0x0') { throw 'unreadable' }
} catch {
  if (([Environment]::TickCount -band [int]::MaxValue) -lt 180000) { throw 'starting' }
  throw
}
`
/** `$members`: the SIDs of `$group`. One that cannot be read is not among them. */
const GROUP_MEMBERS = String.raw`$step = 'members'
$members = @(Ask 15 @'
$members = [ADSI]('WinNT://' + [Environment]::MachineName + '/' + (Get-LocalGroup -SID $args[0]).Name + ',group')
foreach ($m in @($members.Invoke('Members'))) {
  try { ([Security.Principal.SecurityIdentifier]::new([byte[]]$m.GetType().InvokeMember('objectSid', 'GetProperty', $null, $m, $null), 0)).Value } catch {}
}
'@ @($group))
`

/**
 * Whether the domain account `sid` is one of the Remote Desktop users, and, once
 * ProxCenter has recorded it as its own (`claimed`), makes it one. `previousSid` is
 * the one ProxCenter had let in before: it goes, and nobody else does.
 *
 * Windows tries a local account of the same name first, whatever its state, and
 * the user would be refused with the right password.
 *
 * It also looks there when it cannot reach its domain, and calls a good password
 * wrong. So the secure channel is asked for first, and nothing is changed without it:
 * `sc_verify` speaks to a controller, where `sc_query` repeats what was true before. A
 * Windows that has just started makes that channel a moment later: it is `starting`,
 * by its own clock, since a restart from inside does not show in that of the VM.
 *
 * A Windows whose controller has just gone looks for another one before it answers, up
 * to 24 s in the lab, then answers at once: it is asked twice, 25 s in all. A connection
 * has 35 s: about 6 have gone by then (directory, address, start of PowerShell, two
 * questions to Windows), and the group takes 1 or 2 more.
 *
 * The members are read as SIDs: one that no longer has a name, or whose domain does
 * not answer, stops Get-LocalGroupMember. Groups are only changed for new sign-ins:
 * a session that is open goes on.
 */
export const ALLOW_DOMAIN_USER_SCRIPT = script(String.raw`${ASK}${NLTEST}$group = 'S-1-5-32-555'
${IN_DOMAIN}$step = 'account'
if (@(Get-LocalUser | ForEach-Object { $_.Name }) -contains $in['accountName']) { throw 'local_twin' }
${CHANNEL_UP}${GROUP_MEMBERS}$member = 'absent'
if ($members -contains $in['sid']) { $member = 'there' }
$step = 'previous'
if ($in['previousSid']) {
  try { Remove-LocalGroupMember -SID $group -Member $in['previousSid'] } catch { if ($_.FullyQualifiedErrorId -notlike 'MemberNotFound*') { throw } }
}
$step = 'allow'
if ($member -eq 'absent' -and $in['claimed']) {
  try { Add-LocalGroupMember -SID $group -Member $in['sid']; $member = 'added' }
  catch { if ($_.FullyQualifiedErrorId -notlike 'MemberExists*') { throw }; $member = 'hidden' }
}
Answer @{ ok = $true; member = $member }`, { locked: true })

/**
 * The same for the accounts of an applications server, let in and put out together: the
 * checks take seconds, and are done once for all.
 *
 * Windows itself remembers those ProxCenter added, by SID, in a key that a restart
 * leaves. ProxCenter cannot: after an answer that was lost, it would not know its own
 * entry from one of an administrator. An account is written down before it is added, so
 * that a script that is stopped midway leaves none that is forgotten, and only one that is
 * written down is ever put out. One that was in is `ours` if it was written down before
 * this call, else `there`: an administrator's, as one Windows says is there though its
 * SID could not be read.
 *
 * One that Windows refuses, to let in or to put out, does not hold up the others:
 * `$refused` has its code. `$removed`: those that left the group by this call.
 */
export const CHANGE_SERVER_MEMBERS_SCRIPT = script(String.raw`${ASK}${NLTEST}$group = 'S-1-5-32-555'
${IN_DOMAIN}$step = 'account'
$locals = @(Get-LocalUser | ForEach-Object { $_.Name })
${CHANNEL_UP}${GROUP_MEMBERS}$step = 'ours'
$ours = [Microsoft.Win32.Registry]::LocalMachine.CreateSubKey('SOFTWARE\ProxCenter VDI Apps\Members')
$refused = @{}
$removed = @(foreach ($sid in $in['remove']) {
  if ($null -eq $ours.GetValue($sid)) { continue }
  try { Remove-LocalGroupMember -SID $group -Member $sid; $sid }
  catch {
    if ($_.FullyQualifiedErrorId -notlike 'MemberNotFound*') {
${ERROR_ID}      $refused[$sid] = 'remove: {0} 0x{1:x8}' -f $id, $e.HResult
      continue
    }
  }
  $ours.DeleteValue($sid, $false)
})
$standing = @{}
foreach ($a in $in['add']) {
  $sid = [string]$a['sid']
  if ($locals -contains $a['accountName']) { $standing[$sid] = 'local_twin'; continue }
  $before = 'there'
  if ($null -ne $ours.GetValue($sid)) { $before = 'ours' }
  if ($members -contains $sid) { $standing[$sid] = $before; continue }
  $ours.SetValue($sid, 1, 'DWord')
  try { Add-LocalGroupMember -SID $group -Member $sid; $standing[$sid] = 'added'; continue }
  catch {
    if ($_.FullyQualifiedErrorId -like 'MemberExists*') { $standing[$sid] = $before }
    else {
${ERROR_ID}      $refused[$sid] = 'allow: {0} 0x{1:x8}' -f $id, $e.HResult
      $standing[$sid] = 'refused'
    }
  }
  if ($standing[$sid] -ne 'ours') { $ours.DeleteValue($sid, $false) }
}
Answer @{ ok = $true; members = $standing; removed = $removed; refused = $refused }`, { locked: true })

/**
 * The answer file is created with its final rights. The language, keyboard and
 * time zone are those of the welcome screen, which new accounts get too.
 * Chinese, Japanese and Korean are given by their tag: their input methods have
 * no layout number. UnattendCreatedUser: Windows 10 and 11 do not ask for a
 * first account. The first boot of a clone deletes the file: setup works from a
 * copy of its own, in Panther, whose password it blanks after use and which
 * configureRdp deletes. Sysprep is started through WMI, outside the agent's process
 * tree, or the agent would wait for its end. The logs of an earlier sysprep go,
 * so that an error in them is of this one.
 *
 * The printer of the portal is made with the driver of "Microsoft Print to PDF",
 * which Windows has unless it was taken out: it is put back, without a restart.
 * All the rest works without it, so it stops nothing.
 *
 * It leaves Windows on, sealed, for SYSPREP_STATE_SCRIPT to read. The key says
 * that sysprep was started since Windows last started: it is volatile, so it is
 * neither in a copy of this disk nor there after a restart. It comes after
 * sysprep itself, or a look in between would find a sysprep that has stopped.
 * The process is looked for before the state: a sysprep that ends in between
 * must not be started again.
 */
export const START_SYSPREP_SCRIPT = script(String.raw`function Started { [Microsoft.Win32.Registry]::LocalMachine.CreateSubKey($sysprepRun, $true, [Microsoft.Win32.RegistryOptions]::Volatile).Dispose() }
$step = 'running'
$running = Get-Process -Name sysprep -ErrorAction SilentlyContinue
$image = (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Setup\State').ImageState
if ($running -or $image -like 'IMAGE_STATE_GENERALIZE_RESEAL_*') { Started; Answer @{ ok = $true }; exit 0 }
[Microsoft.Win32.Registry]::LocalMachine.DeleteSubKey($sysprepRun, $false)
$step = 'printer'
$printer = 'Printing-PrintToPDFServices-Features'
try { if ((Get-WindowsOptionalFeature -Online -FeatureName $printer).State -eq 'Disabled') { $null = Enable-WindowsOptionalFeature -Online -FeatureName $printer -NoRestart } } catch { }
$step = 'locale'
$default = 'Registry::HKEY_USERS\.DEFAULT\'
$preload = Get-ItemProperty ($default + 'Keyboard Layout\Preload')
$substitutes = Get-ItemProperty ($default + 'Keyboard Layout\Substitutes') -ErrorAction SilentlyContinue
$keyboards = @(foreach ($i in 1..9) {
  $k = [string]$preload.([string]$i)
  if ($k.Length -ne 8) { break }
  $language = [Convert]::ToInt32($k.Substring(4), 16)
  if (@(0x04, 0x11, 0x12) -contains ($language -band 0x3ff)) { [Globalization.CultureInfo]::GetCultureInfo($language).Name; continue }
  $layout = [string]$substitutes.$k
  if (-not $layout) { $layout = $k }
  $k.Substring(4) + ':' + $layout
})
if ($keyboards.Count -eq 0) { throw 'no_keyboard' }
$system = (Get-WinSystemLocale).Name
$userLocale = [string](Get-ItemProperty ($default + 'Control Panel\International')).LocaleName
if (-not $userLocale) { $userLocale = $system }
$ui = [string]@((Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\MUI\Settings' -ErrorAction SilentlyContinue).PreferredUILanguages)[0]
if (-not $ui) { $ui = [Globalization.CultureInfo]::InstalledUICulture.Name }
$step = 'answer_file'
$component = 'processorArchitecture="' + $env:PROCESSOR_ARCHITECTURE.ToLowerInvariant() + '" publicKeyToken="31bf3856ad364e35" language="neutral" versionScope="nonSxS"'
$password = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes([string]$in['adminPassword'] + 'AdministratorPassword'))
function X($s) { [Security.SecurityElement]::Escape($s) }
$xml = '<?xml version="1.0" encoding="utf-8"?>
<unattend xmlns="urn:schemas-microsoft-com:unattend" xmlns:wcm="http://schemas.microsoft.com/WMIConfig/2002/State">
<settings pass="specialize"><component name="Microsoft-Windows-Deployment" ' + $component + '><RunSynchronous><RunSynchronousCommand wcm:action="add"><Order>1</Order><Path>reg.exe add HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Setup\OOBE /v UnattendCreatedUser /t REG_DWORD /d 1 /f</Path></RunSynchronousCommand><RunSynchronousCommand wcm:action="add"><Order>2</Order><Path>cmd.exe /c del /f /q ' + (X $answerFile) + '</Path></RunSynchronousCommand></RunSynchronous></component></settings>
<settings pass="oobeSystem"><component name="Microsoft-Windows-International-Core" ' + $component + '><InputLocale>' + (X ($keyboards -join ';')) + '</InputLocale><SystemLocale>' + (X $system) + '</SystemLocale><UILanguage>' + (X $ui) + '</UILanguage><UserLocale>' + (X $userLocale) + '</UserLocale></component>
<component name="Microsoft-Windows-Shell-Setup" ' + $component + '><OOBE><HideEULAPage>true</HideEULAPage><HideLocalAccountScreen>true</HideLocalAccountScreen><HideOEMRegistrationScreen>true</HideOEMRegistrationScreen><HideOnlineAccountScreens>true</HideOnlineAccountScreens><HideWirelessSetupInOOBE>true</HideWirelessSetupInOOBE><ProtectYourPC>3</ProtectYourPC></OOBE><TimeZone>' + (X ([TimeZoneInfo]::Local.Id)) + '</TimeZone><UserAccounts><AdministratorPassword><Value>' + $password + '</Value><PlainText>false</PlainText></AdministratorPassword></UserAccounts></component></settings>
</unattend>'
$acl = New-Object Security.AccessControl.FileSecurity
$acl.SetSecurityDescriptorSddlForm($administrators)
if (Test-Path -LiteralPath $answerFile) { Remove-Item -LiteralPath $answerFile -Force }
$file = New-Object IO.FileStream $answerFile, 'CreateNew', 'Write', 'None', 4096, 'None', $acl
try { $bytes = [Text.Encoding]::UTF8.GetBytes($xml); $file.Write($bytes, 0, $bytes.Length) } finally { $file.Dispose() }
$step = 'old_logs'
foreach ($f in 'Panther\setuperr.log', 'Panther\setupact.log', 'Sysprep_succeeded.tag') {
  if (Test-Path -LiteralPath ($windows + '\System32\Sysprep\' + $f)) { Remove-Item -LiteralPath ($windows + '\System32\Sysprep\' + $f) -Force }
}
$step = 'sysprep'
$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $windows + '\System32\Sysprep\sysprep.exe /generalize /oobe /quit /quiet /unattend:' + $answerFile }
if ($r.ReturnValue -ne 0) { throw ('exit_' + $r.ReturnValue) }
Started
Answer @{ ok = $true }`, { locked: true })

/**
 * Sealed: Windows says so, sysprep wrote the file it ends with, and our answer
 * file is there for the first boot. Nothing is said before sysprep is gone, nor
 * without the key of START_SYSPREP_SCRIPT: what is found then may be of an
 * earlier sysprep. A sysprep that works also writes to its error log, so the
 * log only counts once Windows is not sealed. What sysprep wrote is on the disk
 * before it is said: the shutdown that follows may be cut short. Windows keeps
 * its registry in memory for a while, and .NET only writes what it changed
 * itself, and hides a failure: RegFlushKey is called directly, through the
 * framework's own import, since compiling one would write to the disk.
 */
export const SYSPREP_STATE_SCRIPT = script(String.raw`$state = 'pending'
$log = ''
if ((Test-Path -LiteralPath ('HKLM:\' + $sysprepRun)) -and -not (Get-Process -Name sysprep -ErrorAction SilentlyContinue)) {
  $image = (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Setup\State').ImageState
  if ($image -eq 'IMAGE_STATE_GENERALIZE_RESEAL_TO_OOBE' -and (Test-Path -LiteralPath ($windows + '\System32\Sysprep\Sysprep_succeeded.tag')) -and (Test-Path -LiteralPath $answerFile)) {
    $step = 'flush_registry'
    $flush = [Microsoft.Win32.Registry].Assembly.GetType('Microsoft.Win32.Win32Native').GetMethod('RegFlushKey', [Reflection.BindingFlags]'NonPublic, Static')
    foreach ($hive in 'SYSTEM', 'SOFTWARE', 'SAM', 'SECURITY', 'BCD00000000') {
      # SAM is not flushed through a key opened to read.
      $key = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey($hive, 'ReadWriteSubTree', [Security.AccessControl.RegistryRights]'WriteKey')
      if (-not $key -and $hive -eq 'BCD00000000') { continue }
      try {
        $code = $flush.Invoke($null, @($key.Handle))
        if ($code -ne 0) { throw ('code_' + $code) }
      } finally { if ($key) { $key.Dispose() } }
    }
    $step = 'flush_volume'
    Write-VolumeCache -DriveLetter $env:SystemDrive[0]
    $state = 'sealed'
  } else {
    $state = 'failed'
    $path = $windows + '\System32\Sysprep\Panther\setuperr.log'
    if (Test-Path -LiteralPath $path) {
      $file = New-Object IO.FileStream $path, 'Open', 'Read', 'ReadWrite'
      try {
        $null = $file.Seek([Math]::Max(0, $file.Length - 2048), 'Begin')
        $log = (New-Object IO.StreamReader $file, ([Text.Encoding]::UTF8)).ReadToEnd().Trim()
      } finally { $file.Dispose() }
    }
  }
}
Answer @{ ok = $true; state = $state; log = $log }`)

const TERMINAL_POLICY = String.raw`SOFTWARE\Policies\Microsoft\Windows NT\Terminal Services`

/**
 * What an applications server is given, and is then compared with. A domain writes its
 * own policies in the same places, and is to win. But Windows only applies again a
 * policy that has changed: what we write over the value of the domain stays, and hides
 * it, until Windows is told to apply them all. So it is, each time after we write.
 *
 * One session per user; signed out by the delay of the pool after its last window;
 * licences per user. Never by Windows after it was cut: it reads that delay when Remote
 * Desktop starts, and keeps to it until the server restarts, whatever is written here
 * since. SIGN_OUT_CUT_SESSIONS_SCRIPT does it.
 * An elevation prompt is refused to ordinary users: it would show as a black screen.
 * A text is a REG_SZ, taken away when empty; a number is a REG_DWORD, and so is the
 * delay, taken away when it is null.
 */
const SERVER_SETTINGS = {
  fSingleSessionPerUser: [TERMINAL_POLICY, '1'],
  RemoteAppLogoffTimeLimit: [TERMINAL_POLICY, "$in['appsSignOutMs']"],
  MaxDisconnectionTime: [TERMINAL_POLICY, '0'],
  LicensingMode: [TERMINAL_POLICY, '4'],
  LicenseServers: [TERMINAL_POLICY, "[string]$in['licenseServer']"],
  ConsentPromptBehaviorUser: [String.raw`SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System`, '0'],
}
export const SERVER_SETTING_NAMES = Object.keys(SERVER_SETTINGS)
const SETTINGS = `$settings = @(
${Object.entries(SERVER_SETTINGS).map(([name, [key, value]]) => `  @('${key}', '${name}', ${value})`).join(',\n')}
)
`

/**
 * Runs by itself, outside the agent, for the 7 minutes the role takes. It holds its
 * file from before it starts to its end, so that the file says whether it is at work,
 * and that no other can be. It leaves when the key does not name it: Windows may start
 * it late, once it was given up. Looked at again with the file in hand, since nothing
 * is given up while the file is held.
 *
 * Its result is one word, or the name and the code of an error: the code Windows puts
 * in its text when there is one, the only part of that text without a language.
 */
export const INSTALL_ROLE_SCRIPT = String.raw`$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'; $WarningPreference = 'SilentlyContinue'
function Named { [Microsoft.Win32.Registry]::GetValue('HKEY_LOCAL_MACHINE\' + '${ROLE_RUN}', 'Id', '') -eq 'RUN_ID' }
if (-not (Named)) { exit }
$path = [Environment]::SystemDirectory + '${ROLE_RESULT}'
$acl = New-Object Security.AccessControl.FileSecurity
$acl.SetSecurityDescriptorSddlForm('${ADMINISTRATORS}')
$file = New-Object IO.FileStream $path, 'CreateNew', 'Write', 'None', 4096, 'None', $acl
if (-not (Named)) { $file.Dispose(); [IO.File]::Delete($path); exit }
try {
  try {
    $r = Install-WindowsFeature RDS-RD-Server
    if (-not $r.Success) { throw ('exit_' + $r.ExitCode) }
    $said = 'installed'
  } catch {
    $id = ([string]$_.FullyQualifiedErrorId -split ',')[0]
    if ($id -notmatch '^[A-Za-z0-9_]{1,60}$') { $id = $_.Exception.GetType().Name }
    $code = '0x{0:x8}' -f $_.Exception.HResult
    if ($_.Exception.Message -match '0x[0-9a-fA-F]{8}') { $code = $Matches[0].ToLowerInvariant() }
    $said = $id + ' ' + $code
  }
  $bytes = [Text.Encoding]::ASCII.GetBytes($said)
  $file.Write($bytes, 0, $bytes.Length)
  $file.Flush($true)
} finally { $file.Dispose() }`

/**
 * Makes a server a session host, one step further per call, until it is ready.
 *
 * The key says that an installation was asked for since Windows last started, and is
 * volatile. It is written before the installation starts: a call that finds it never
 * starts a second one beside it. It is looked at before the role itself, which Windows
 * may say in service before the restart it needs.
 *
 * With the key there, the file tells the rest: held, the installation is at work; let
 * go, it has ended, with a result or not. Without a file it has yet to come up, which
 * is given 5 minutes. Past them it is a failure when Windows said it had started it
 * (`Started`); else nothing may ever have started, and this starts afresh.
 *
 * One restart per installation: the result stays after it, and says that the role
 * should be in service by now. A failure is told once, then forgotten with all that
 * was left of its try: the next call starts afresh. `Forget` fails while an
 * installation holds the file, and keeps the key then.
 *
 * What stops this at the steps `installer` and `service` is asked again: Windows is
 * slow while it installs or starts. The last question may be left unanswered: `exit`
 * would wait for it, so the script ends there without it.
 */
export const PREPARE_APPS_SERVER_SCRIPT = script(String.raw`${ASK}${SETTINGS}function Forget {
  $script:step = 'installer'
  $held = [IO.File]::Open($roleResult, 'Create', 'Write', 'None')
  try { [Microsoft.Win32.Registry]::LocalMachine.DeleteSubKey($roleRun, $false) } finally { $held.Dispose() }
  [IO.File]::Delete($roleResult)
}
function Launch($command) { @(Ask 20 'Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = [string]$args[0] }' @($command))[0].ReturnValue }
function Seconds { [int][Math]::Floor([Diagnostics.Stopwatch]::GetTimestamp() / [Diagnostics.Stopwatch]::Frequency) }
function StartedLately { ([Environment]::TickCount -band [int]::MaxValue) -lt 180000 }
$step = 'installer'
$run = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey($roleRun)
if ($run) {
  $started = $run.GetValue('Started') -eq 1
  $age = (Seconds) - [int]$run.GetValue('Written')
  $run.Dispose()
  $said = $null
  if ([IO.File]::Exists($roleResult)) {
    try { $said = [IO.File]::ReadAllText($roleResult) }
    catch {
      if ($_.Exception.GetBaseException().HResult -ne 0x80070020) { throw }
      Answer @{ ok = $true; state = 'installing' }
      exit 0
    }
  }
  if ($said -eq 'installed') {
    $step = 'restart'
    $null = & ($windows + '\System32\shutdown.exe') /r /t 5
    if (@(0, 1115, 1190) -notcontains $LASTEXITCODE) { throw ('exit_' + $LASTEXITCODE) }
    Answer @{ ok = $true; state = 'restarting' }
    exit 0
  }
  if ($null -eq $said -and $age -lt 300) {
    if ($started) { Answer @{ ok = $true; state = 'installing' }; exit 0 }
    $step = 'launch'
    throw 'starting'
  }
  Forget
  $step = 'install'
  if ($said -match '^\w{1,60} 0x[0-9a-f]{8}$') { Answer @{ ok = $false; detail = 'install: ' + $said }; exit 0 }
  if ($started -or $null -ne $said) { throw 'no_result' }
}
$step = 'service'
$service = @(Ask 20 'Get-CimInstance -Namespace root/cimv2/TerminalServices -ClassName Win32_TerminalServiceSetting')[0]
if ($null -eq $service.TerminalServerMode) { throw 'unknown' }
if ($service.TerminalServerMode -eq 1) {
  $step = 'settings'
  foreach ($s in $settings) {
    if ($s[2] -isnot [string]) { [Microsoft.Win32.Registry]::SetValue('HKEY_LOCAL_MACHINE\' + $s[0], $s[1], $s[2], 'DWord') }
    elseif ($s[2]) { [Microsoft.Win32.Registry]::SetValue('HKEY_LOCAL_MACHINE\' + $s[0], $s[1], $s[2], 'String') }
    else { [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey($s[0], $true).DeleteValue($s[1], $false) }
  }
  Forget
  # No console to answer it there: it reads the end of its input at once.
  try { $null = Launch ($windows + '\System32\cmd.exe /d /c gpupdate.exe /target:computer /force < nul') } catch {}
  Answer @{ ok = $true; state = 'ready' }
  [Environment]::Exit(0)
}
$step = 'role'
if ([IO.File]::Exists($roleResult) -and [IO.File]::ReadAllText($roleResult) -eq 'installed') {
  if (StartedLately) { throw 'starting' }
  Forget
  $step = 'role'
  throw 'not_in_service'
}
Forget
$step = 'launch'
$id = [Guid]::NewGuid().ToString('N')
$installer = @'
${INSTALL_ROLE_SCRIPT}
'@
$encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($installer.Replace('RUN_ID', $id)))
$run = [Microsoft.Win32.Registry]::LocalMachine.CreateSubKey($roleRun, $true, [Microsoft.Win32.RegistryOptions]::Volatile)
$run.SetValue('Written', (Seconds), 'DWord')
$run.SetValue('Id', $id)
try {
  $code = Launch ($windows + '\System32\WindowsPowerShell\v1.0\powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ' + $encoded)
  if ($code -ne 0) { throw ('exit_' + $code) }
} catch {
  if ($_.Exception.GetBaseException() -isnot [TimeoutException]) { Forget; $step = 'launch' }
  throw
}
$run.SetValue('Started', 1, 'DWord')
Answer @{ ok = $true; state = 'installing' }`, { locked: true })

/**
 * The sessions of Windows, by the WTS API, whatever the language. A session is a
 * person's when it has a user. One that is gone, or has lost its user, between two
 * questions is nobody's; any other doubt is an error. An error keeps the code of Windows.
 */
const sessions = (members: string) => String.raw`Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Security.Principal;
public static class PxcSessions {
  [DllImport("wtsapi32.dll", SetLastError = true)] static extern bool WTSQuerySessionInformationW(IntPtr server, int id, int infoClass, out IntPtr buffer, out int bytes);
  [DllImport("wtsapi32.dll")] static extern void WTSFreeMemory(IntPtr memory);
  const int UserName = 5;
  static Exception Error(int code) { return new COMException("", unchecked((int)0x80070000) | (code & 0xffff)); }
  // Null when the session is gone: file not found, or no such session.
  static string Text(int id, int infoClass) {
    IntPtr buffer; int bytes;
    if (!WTSQuerySessionInformationW(IntPtr.Zero, id, infoClass, out buffer, out bytes)) {
      int code = Marshal.GetLastWin32Error();
      if (code == 2 || code == 7022) return null;
      throw Error(code);
    }
    try { return Marshal.PtrToStringUni(buffer); } finally { WTSFreeMemory(buffer); }
  }
${members}
}
'@
`

/** For `sessions`: whose a session is, by the SID of its token, which only SYSTEM may read. */
const SESSION_SID = String.raw`  [DllImport("wtsapi32.dll", SetLastError = true)] static extern bool WTSQueryUserToken(int id, out IntPtr token);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  // Null when it has no user.
  static string Sid(int id) {
    if (String.IsNullOrEmpty(Text(id, UserName))) return null;
    IntPtr token;
    if (!WTSQueryUserToken(id, out token)) {
      int code = Marshal.GetLastWin32Error();
      if (String.IsNullOrEmpty(Text(id, UserName))) return null;
      throw Error(code);
    }
    try { using (WindowsIdentity user = new WindowsIdentity(token)) return user.User.Value; } finally { CloseHandle(token); }
  }
`

/** For `sessions`: what `eachSession` needs. */
const SESSION_LIST = String.raw`  [StructLayout(LayoutKind.Sequential)] struct Info { public int Id; public IntPtr Station; public int State; }
  [DllImport("wtsapi32.dll", SetLastError = true)] static extern bool WTSEnumerateSessionsW(IntPtr server, int reserved, int version, out IntPtr info, out int count);
`
/** Goes through every session, `s`, as long as `more` holds. */
const eachSession = (body: string, more = '') => String.raw`    IntPtr list; int count;
    if (!WTSEnumerateSessionsW(IntPtr.Zero, 0, 1, out list, out count)) throw Error(Marshal.GetLastWin32Error());
    try {
      int size = Marshal.SizeOf(typeof(Info));
      for (int i = 0; i < count${more}; i++) {
        Info s = (Info)Marshal.PtrToStructure(new IntPtr(list.ToInt64() + i * size), typeof(Info));
${body}
      }
    } finally { WTSFreeMemory(list); }`

/** The most sessions a server says: twice the highest limit of a pool. With more, it says so instead of leaving some out. */
export const SERVER_SESSIONS_MAX = 200

/** For `sessions`: `CutFor`, for how many milliseconds a session has been cut, by the clock of Windows; -1 for one that is not. */
const SESSION_CUT = String.raw`  const int Disconnected = 4;
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct Times {
    public int State, Id, In, Out, FramesIn, FramesOut, PackedIn, PackedOut;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string Station;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 17)] public string Domain;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 21)] public string User;
    public long Connected, Cut, Input, SignedIn, Now;
  }
  static long CutFor(int id) {
    IntPtr buffer; int bytes;
    if (!WTSQuerySessionInformationW(IntPtr.Zero, id, 24, out buffer, out bytes)) {
      int code = Marshal.GetLastWin32Error();
      if (code == 2 || code == 7022) return -1;
      throw Error(code);
    }
    try {
      Times t = (Times)Marshal.PtrToStructure(buffer, typeof(Times));
      return t.State != Disconnected || t.Cut == 0 ? -1 : Math.Max(0, (t.Now - t.Cut) / 10000);
    } finally { WTSFreeMemory(buffer); }
  }
`

const READ_SESSIONS = String.raw`${SESSION_SID}${SESSION_LIST}${SESSION_CUT}  const int DomainName = 7;
  public class Session { public int Id; public string Sid; public string Account; public bool Connected; }
  // The longest a session has been cut; -1 when none is.
  public static long Longest = -1;
  public static List<Session> Read(int most) {
    List<Session> found = new List<Session>();
${eachSession(String.raw`        string sid = s.Id == 0 ? null : Sid(s.Id);
        if (sid == null) continue;
        string user = Text(s.Id, UserName), domain = Text(s.Id, DomainName);
        if (String.IsNullOrEmpty(user) || domain == null) continue;
        found.Add(new Session { Id = s.Id, Sid = sid, Account = domain + "\\" + user, Connected = s.State != Disconnected });
        Longest = Math.Max(Longest, CutFor(s.Id));`, ' && found.Count < most')}
    return found;
  }`

/**
 * Who is on an applications server, and how it stands. Nothing is changed, so the
 * lock is not taken: this would wait behind a preparation. Get-WindowsFeature takes
 * tens of seconds: the service of Remote Desktop itself says whether the role is in
 * service, and how many days of trial are left, nothing when it does not know.
 */
export const READ_SERVER_SCRIPT = script(String.raw`${ASK}${SETTINGS}$step = 'sessions'
${sessions(READ_SESSIONS)}$found = @([PxcSessions]::Read(${SERVER_SESSIONS_MAX + 1}))
if ($found.Count -gt ${SERVER_SESSIONS_MAX}) { throw 'too_many' }
$list = @(foreach ($s in $found) { @{ id = $s.Id; sid = $s.Sid; account = $s.Account; connected = $s.Connected } })
$step = 'service'
$service = @(Ask 15 @'
$setting = Get-CimInstance -Namespace root/cimv2/TerminalServices -ClassName Win32_TerminalServiceSetting
$days = $null
try {
  $grace = Invoke-CimMethod -InputObject $setting -MethodName GetGracePeriodDays
  if ($grace.ReturnValue -eq 0) { $days = [int]$grace.DaysLeft }
} catch {}
[pscustomobject]@{ mode = $setting.TerminalServerMode; days = $days }
'@)[0]
if ($null -eq $service.mode) { throw 'unknown' }
$step = 'settings'
$overridden = @(foreach ($s in $settings) {
  $value = [Microsoft.Win32.Registry]::GetValue('HKEY_LOCAL_MACHINE\' + $s[0], $s[1], $null)
  if ($s[2] -is [string]) { $ours = [string]$value -eq $s[2] } else { $ours = $value -is [int] -and $value -eq $s[2] }
  if (-not $ours) { $s[1] }
})
$step = 'welcome_message'
$welcome = $false
foreach ($k in 'Windows\CurrentVersion\Policies\System', 'Windows NT\CurrentVersion\Winlogon') {
  foreach ($n in 'legalnoticetext', 'legalnoticecaption') {
    # A fresh Windows Server holds one NUL there: that and blanks are no message.
    if ([string][Microsoft.Win32.Registry]::GetValue('HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\' + $k, $n, '') -match '[^\s\x00]') { $welcome = $true }
  }
}
Answer @{
  ok = $true
  sessions = $list
  cutForMs = [PxcSessions]::Longest
  trialDays = $service.days
  roleInService = $service.mode -eq 1
  overridden = $overridden
  welcomeMessage = $welcome
}`)

/**
 * Is anybody signed in to an applications server? Asked before it is destroyed, and
 * nothing else with it: another question that failed would lose the answer. The first
 * session with a user is enough, whoever it is. One that cannot be read does not hide
 * the others: it is an error only when nobody was found.
 */
export const SERVER_OCCUPIED_SCRIPT = script(String.raw`$step = 'sessions'
${sessions(String.raw`${SESSION_LIST}  public static bool Occupied() {
    Exception error = null;
${eachSession(`        try { if (s.Id != 0 && !String.IsNullOrEmpty(Text(s.Id, UserName))) return true; }
        catch (Exception e) { if (error == null) error = e; }`)}
    if (error != null) throw error;
    return false;
  }`)}Answer @{ ok = $true; occupied = [PxcSessions]::Occupied() }`)

/** For `sessions`: who is signed in to a desktop, one after the other; `s.State` says whether they have it on screen. */
const eachPerson = (body: string) => eachSession(`        if (s.Id == 0 || String.IsNullOrEmpty(Text(s.Id, UserName))) continue;
${body}`)

/** The session of a desktop: is anybody signed in, have they got it on screen, and for how long Windows has been up. Nothing is changed. */
export const DESKTOP_SESSION_SCRIPT = script(String.raw`$step = 'sessions'
${sessions(String.raw`${SESSION_LIST}  const int Disconnected = 4;
  [DllImport("kernel32.dll")] public static extern ulong GetTickCount64();
  public static bool SignedIn, Connected;
  public static void Look() {
${eachPerson(`        SignedIn = true;
        if (s.State != Disconnected) Connected = true;`)}
  }`)}[PxcSessions]::Look()
Answer @{ ok = $true; signedIn = [PxcSessions]::SignedIn; connected = [PxcSessions]::Connected; upForMs = [long][PxcSessions]::GetTickCount64() }`)

/** Signs out everybody from a desktop that nobody has on screen. With somebody there, nobody is. */
export const SIGN_OUT_CUT_SCRIPT = script(String.raw`$step = 'sessions'
${sessions(String.raw`${SESSION_LIST}  const int Disconnected = 4;
  [DllImport("wtsapi32.dll", SetLastError = true)] static extern bool WTSLogoffSession(IntPtr server, int id, bool wait);
  // -1 when somebody has it on screen.
  public static int SignOut() {
    List<int> cut = new List<int>();
${eachPerson(`        if (s.State != Disconnected) return -1;
        cut.Add(s.Id);`)}
    int closed = 0;
    foreach (int id in cut) {
      if (WTSLogoffSession(IntPtr.Zero, id, false)) { closed++; continue; }
      int code = Marshal.GetLastWin32Error();
      if (Text(id, UserName) != null) throw Error(code);
    }
    return closed;
  }`)}$closed = [PxcSessions]::SignOut()
Answer @{ ok = $true; connected = $closed -lt 0; closed = [Math]::Max(0, $closed) }`)

/**
 * Signs one person out, and nobody else: the number of a session is given again once
 * it is closed, so its SID is compared here, in the same call.
 */
export const CLOSE_SERVER_SESSION_SCRIPT = script(String.raw`$step = 'session'
${sessions(String.raw`${SESSION_SID}  [DllImport("wtsapi32.dll", SetLastError = true)] static extern bool WTSLogoffSession(IntPtr server, int id, bool wait);
  public static bool Close(int id, string sid) {
    if (Sid(id) != sid) return false;
    if (!WTSLogoffSession(IntPtr.Zero, id, false)) {
      int code = Marshal.GetLastWin32Error();
      if (Text(id, UserName) == null) return false;
      throw Error(code);
    }
    return true;
  }`)}Answer @{ ok = $true; closed = [PxcSessions]::Close([int]$in['id'], [string]$in['sid']) }`)

/**
 * Signs out the people of an applications server whose session was cut `afterMs` ago or
 * more, but those whose SID is in `except`. How long is asked again here, one by one:
 * somebody may have come back since the look.
 */
export const SIGN_OUT_CUT_SESSIONS_SCRIPT = script(String.raw`$step = 'sessions'
${sessions(String.raw`${SESSION_SID}${SESSION_LIST}${SESSION_CUT}  [DllImport("wtsapi32.dll", SetLastError = true)] static extern bool WTSLogoffSession(IntPtr server, int id, bool wait);
  public static List<string> SignOut(long after, List<string> except) {
    List<string> closed = new List<string>(); Exception error = null;
${eachSession(`        try {
          string sid = s.Id == 0 ? null : Sid(s.Id);
          if (sid == null || except.Contains(sid)) continue;
          long cut = CutFor(s.Id);
          if (cut < 0 || cut < after) continue;
          if (WTSLogoffSession(IntPtr.Zero, s.Id, false)) { closed.Add(sid); continue; }
          int code = Marshal.GetLastWin32Error();
          if (Text(s.Id, UserName) != null) throw Error(code);
        } catch (Exception e) { if (error == null) error = e; }`)}
    if (error != null && closed.Count == 0) throw error;
    return closed;
  }`)}$except = New-Object Collections.Generic.List[string]
foreach ($sid in @($in['except'])) { if ($sid) { $except.Add([string]$sid) } }
$closed = @([PxcSessions]::SignOut([long]$in['afterMs'], $except))
Answer @{ ok = $true; closed = $closed }`)

/** Shows a message to people, without waiting for them. A session that is gone, or somebody else's by now, is passed over; for any other failure the rest are told first. */
export const WARN_SERVER_SESSIONS_SCRIPT = script(String.raw`$step = 'session'
${sessions(String.raw`${SESSION_SID}  [DllImport("wtsapi32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
  static extern bool WTSSendMessageW(IntPtr server, int id, string title, int titleBytes, string text, int textBytes, int style, int seconds, out int answer, bool wait);
  public static void Warn(int id, string sid, string title, string text) {
    if (Sid(id) != sid) return;
    int answer;
    // OK, an exclamation mark, in front of everything.
    if (WTSSendMessageW(IntPtr.Zero, id, title, title.Length * 2, text, text.Length * 2, 0x30 | 0x10000 | 0x40000, 0, out answer, false)) return;
    int code = Marshal.GetLastWin32Error();
    if (Text(id, UserName) != null) throw Error(code);
  }`)}$failed = $null
foreach ($s in @($in['sessions'])) {
  try { [PxcSessions]::Warn([int]$s['id'], [string]$s['sid'], [string]$in['title'], [string]$in['text']) } catch { $failed = $_ }
}
if ($failed) { throw $failed }
Answer @{ ok = $true }`)

/** The most a Start menu says: programs, bytes of one icon, characters of all of them in base64, characters of an identity. */
export const MENU_PROGRAMS_MAX = 200
export const ICON_BYTES_MAX = 64 * 1024
export const MENU_ICONS_MAX = 1024 * 1024

/**
 * `[PxcIcons]::Png`: an icon of a file at 64 px, a PNG in base64. Null for whatever
 * reason there is none: a program is shown without. A negative number is that of a
 * resource, a positive one a rank. `$icons`: Windows could build it.
 */
const ICONS = String.raw`$icons = $false
try {
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
public static class PxcIcons {
  [DllImport("user32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)] static extern uint PrivateExtractIconsW(string file, int number, int width, int height, out IntPtr icon, out uint id, uint count, uint flags);
  [DllImport("user32.dll")] static extern bool DestroyIcon(IntPtr icon);
  public static string Png(string file, int number) {
    IntPtr handle = IntPtr.Zero; uint id;
    try {
      if (PrivateExtractIconsW(file, number, 64, 64, out handle, out id, 1, 0) != 1 || handle == IntPtr.Zero) return null;
      using (Icon icon = Icon.FromHandle(handle))
      using (Bitmap picture = icon.ToBitmap())
      using (MemoryStream png = new MemoryStream()) {
        picture.Save(png, ImageFormat.Png);
        return png.Length > ${ICON_BYTES_MAX} ? null : Convert.ToBase64String(png.ToArray());
      }
    } catch (Exception) { return null; } finally { if (handle != IntPtr.Zero) DestroyIcon(handle); }
  }
}
'@
$icons = $true
} catch {}
`

/**
 * `[PxcInstaller]::Target`: the program of a shortcut that Windows Installer
 * advertises, which only names its product and its component. Null for any other, and
 * for a program that is not installed on this machine (3 is INSTALLSTATE_LOCAL). Both
 * calls only look: MsiProvideComponent would install or repair. `$msi`: as `$icons`.
 */
const INSTALLER = String.raw`$msi = $false
try {
Add-Type -TypeDefinition @'
using System.Runtime.InteropServices;
using System.Text;
public static class PxcInstaller {
  [DllImport("msi.dll", CharSet = CharSet.Unicode, ExactSpelling = true)] static extern uint MsiGetShortcutTargetW(string file, StringBuilder product, StringBuilder feature, StringBuilder component);
  [DllImport("msi.dll", CharSet = CharSet.Unicode, ExactSpelling = true)] static extern int MsiGetComponentPathW(string product, string component, StringBuilder path, ref uint length);
  public static string Target(string file) {
    StringBuilder product = new StringBuilder(39), feature = new StringBuilder(39), component = new StringBuilder(39), path = new StringBuilder(${PROGRAM_PATH_MAX + 1});
    uint length = ${PROGRAM_PATH_MAX + 1};
    if (MsiGetShortcutTargetW(file, product, feature, component) != 0) return null;
    return MsiGetComponentPathW(product.ToString(), component.ToString(), path, ref length) == 3 ? path.ToString() : null;
  }
}
'@
$msi = $true
} catch {}
`

/**
 * The programs of the Start menu that everybody has. The Shell gives the name Windows
 * shows, in its language, where the files have theirs in English, and the identity its
 * windows go by. WScript.Shell gives the target.
 *
 * What windowsGuest.ts would refuse is left out here, or cut: one odd shortcut must
 * not hide the others. So are the administration folder, and the junctions Windows
 * keeps for the old names of its folders. An error on one is told only when nothing at
 * all was found: an empty menu would be believed.
 *
 * A shortcut advertised by Windows Installer has no target, or the file that holds its
 * icon in the Installer folder: its program is asked for.
 *
 * An icon comes from a local file only: SYSTEM would sign in to the share of another.
 * Nothing is changed, so the lock is not taken.
 */
export const READ_START_MENU_SCRIPT = script(String.raw`${ICONS}${INSTALLER}$step = 'menu'
$failure = $null
$shell = New-Object -ComObject Shell.Application
$links = New-Object -ComObject WScript.Shell
$root = [Environment]::GetFolderPath('CommonStartMenu')
$tools = [Environment]::GetFolderPath('CommonAdminTools')
$folders = New-Object Collections.Queue
$folders.Enqueue($root)
$found = @(while ($folders.Count) {
  $folder = [string]$folders.Dequeue()
  try {
    $files = [IO.Directory]::GetFiles($folder, '*.lnk')
    foreach ($d in [IO.Directory]::GetDirectories($folder)) {
      if ($d -ne $tools -and -not ([IO.File]::GetAttributes($d) -band [IO.FileAttributes]::ReparsePoint)) { $folders.Enqueue($d) }
    }
  } catch {
    if ($folder -eq $root) { throw }
    if (-not $failure) { $failure = $_ }
    continue
  }
  foreach ($file in $files) {
    try {
      $link = $links.CreateShortcut($file)
      $path = [string]$link.TargetPath
      if (-not $path -or $path.StartsWith($windows + '\Installer\', 'OrdinalIgnoreCase')) {
        if (-not $msi) { continue }
        $path = [string][PxcInstaller]::Target($file)
      }
      $arguments = ([string]$link.Arguments).Trim()
      if ($path.Length -gt ${PROGRAM_PATH_MAX} -or $arguments.Length -gt ${PROGRAM_ARGS_MAX} -or ($path + $arguments) -match '[${HIDDEN_CHARS}]') { continue }
      if ($path -notmatch '${PROGRAM_PATH}' -or -not [IO.File]::Exists($path)) { continue }
      $item = $shell.NameSpace($folder).ParseName([IO.Path]::GetFileName($file))
      $name = ([string]$item.Name -replace '\.lnk$' -replace '[${HIDDEN_CHARS}]').Trim()
      if ($name.Length -gt ${APP_NAME_MAX}) { $name = $name.Substring(0, ${APP_NAME_MAX}).Trim() }
      if (-not $name) { continue }
      $identity = [string]$item.ExtendedProperty('System.AppUserModel.ID')
      if ($identity.Length -gt ${IDENTITY_MAX} -or $identity -match '[${HIDDEN_CHARS}]') { $identity = '' }
      [pscustomobject]@{ name = $name; path = $path; arguments = $arguments; identity = $identity; icon = [string]$link.IconLocation }
    } catch { if (-not $failure) { $failure = $_ } }
  }
})
if (-not $found.Count -and $failure) { throw $failure }
$step = 'programs'
$seen = New-Object 'Collections.Generic.HashSet[string]'
$room = ${MENU_ICONS_MAX}
$programs = @(foreach ($p in ($found | Sort-Object name, path, arguments | Where-Object { $seen.Add($_.path.ToLowerInvariant() + '|' + $_.arguments) } | Select-Object -First ${MENU_PROGRAMS_MAX})) {
  $icon = $null
  if ($icons -and $p.icon -match '^(.+),\s*(-?\d{1,9})$') {
    $number = [int]$Matches[2]
    $file = [Environment]::ExpandEnvironmentVariables($Matches[1]).Trim('"')
    if ($file -match '^[A-Za-z]:\\') { $icon = [PxcIcons]::Png($file, $number) }
  }
  if ($icons -and -not $icon) { $icon = [PxcIcons]::Png($p.path, 0) }
  if ($icon) { if ($icon.Length -gt $room) { $icon = $null } else { $room -= $icon.Length } }
  $asked = $null
  if ($p.arguments) { $asked = $p.arguments }
  $identity = $null
  if ($p.identity) { $identity = $p.identity }
  @{ name = $p.name; path = $p.path; args = $asked; identity = $identity; icon = $icon }
})
Answer @{ ok = $true; programs = $programs }`)

/** Whether each program is there, and its icon, in the order asked: for those the Start menu does not have, or shows without one. */
export const READ_PROGRAMS_SCRIPT = script(String.raw`${ICONS}$step = 'programs'
$room = ${MENU_ICONS_MAX}
$programs = @(foreach ($p in $in['paths']) {
  $path = [string]$p
  $exists = [IO.File]::Exists($path)
  $icon = $null
  if ($exists -and $icons) { $icon = [PxcIcons]::Png($path, 0) }
  if ($icon) { if ($icon.Length -gt $room) { $icon = $null } else { $room -= $icon.Length } }
  @{ exists = $exists; icon = $icon }
})
Answer @{ ok = $true; programs = $programs }`)

/**
 * The programs people may open on a server. The list is read by Windows at each
 * opening. It is applied first (`fDisabledAllowList` 0), what stays is written, and only
 * then do the others go; those of an administrator, without our prefix, are theirs.
 *
 * A script whose answer was lost may still wait for the lock, and get it after a newer
 * one: the highest number seen is kept, and a list with a lower one is not written.
 * Unless it is lower by more than an hour: the clock was put back, and nothing would be
 * published until it caught up.
 *
 * `CommandLineSetting`: 0 takes no arguments, 2 imposes those of
 * `RequiredCommandLine`. The path comes last: an entry without one opens nothing, so a
 * new one that is stopped midway is never open without its rule.
 */
export const PUBLISH_APPS_SCRIPT = script(String.raw`$step = 'order'
$revision = [long]$in['revision']
$seen = [Microsoft.Win32.Registry]::LocalMachine.CreateSubKey('SOFTWARE\ProxCenter VDI Apps')
$kept = $seen.GetValue('Revision')
if ($kept -is [long] -and $revision -lt $kept -and $kept - $revision -le 3600000) { throw 'newer_list' }
$seen.SetValue('Revision', $revision, 'QWord')
$step = 'write'
$list = [Microsoft.Win32.Registry]::LocalMachine.CreateSubKey('SOFTWARE\Microsoft\Windows NT\CurrentVersion\Terminal Server\TSAppAllowList')
$list.SetValue('fDisabledAllowList', 0, 'DWord')
$entries = $list.CreateSubKey('Applications')
$ours = @(foreach ($a in $in['apps']) { [string]$a['alias'] })
$missing = @(foreach ($a in $in['apps']) {
  $entry = $entries.CreateSubKey([string]$a['alias'])
  $entry.SetValue('Name', [string]$a['name'], 'String')
  if ($a['args']) {
    $entry.SetValue('RequiredCommandLine', [string]$a['args'], 'String')
    $entry.SetValue('CommandLineSetting', 2, 'DWord')
  } else {
    $entry.SetValue('CommandLineSetting', 0, 'DWord')
    $entry.DeleteValue('RequiredCommandLine', $false)
  }
  $entry.SetValue('Path', [string]$a['path'], 'String')
  $entry.Dispose()
  if (-not [IO.File]::Exists([string]$a['path'])) { [string]$a['alias'] }
})
$step = 'remove'
foreach ($name in $entries.GetSubKeyNames()) {
  if ($name -clike 'pxc-*' -and $ours -notcontains $name) { $entries.DeleteSubKeyTree($name, $false) }
}
Answer @{ ok = $true; missing = $missing }`, { locked: true })

export const WINDOWS_STATE_COMMAND = psCommand(WINDOWS_STATE_SCRIPT)
export const CONFIGURE_RDP_COMMAND = psCommand(CONFIGURE_RDP_SCRIPT)
export const RDP_SOURCES_COMMAND = psCommand(RDP_SOURCES_SCRIPT)
export const READ_IDENTITY_COMMAND = psCommand(READ_IDENTITY_SCRIPT)
export const ENSURE_ACCOUNT_COMMAND = psCommand(ENSURE_ACCOUNT_SCRIPT)
export const READ_DOMAIN_COMMAND = psCommand(READ_DOMAIN_SCRIPT)
export const JOIN_DOMAIN_COMMAND = psCommand(JOIN_DOMAIN_SCRIPT)
export const RENEW_MACHINE_PASSWORD_COMMAND = psCommand(RENEW_MACHINE_PASSWORD_SCRIPT)
export const ALLOW_DOMAIN_USER_COMMAND = psCommand(ALLOW_DOMAIN_USER_SCRIPT)
export const START_SYSPREP_COMMAND = psCommand(START_SYSPREP_SCRIPT)
export const SYSPREP_STATE_COMMAND = psCommand(SYSPREP_STATE_SCRIPT)
export const PREPARE_APPS_SERVER_COMMAND = psCommand(PREPARE_APPS_SERVER_SCRIPT)
export const READ_SERVER_COMMAND = psCommand(READ_SERVER_SCRIPT)
export const SERVER_OCCUPIED_COMMAND = psCommand(SERVER_OCCUPIED_SCRIPT)
export const DESKTOP_SESSION_COMMAND = psCommand(DESKTOP_SESSION_SCRIPT)
export const SIGN_OUT_CUT_COMMAND = psCommand(SIGN_OUT_CUT_SCRIPT)
export const SIGN_OUT_CUT_SESSIONS_COMMAND = psCommand(SIGN_OUT_CUT_SESSIONS_SCRIPT)
export const CLOSE_SERVER_SESSION_COMMAND = psCommand(CLOSE_SERVER_SESSION_SCRIPT)
export const WARN_SERVER_SESSIONS_COMMAND = psCommand(WARN_SERVER_SESSIONS_SCRIPT)
export const CHANGE_SERVER_MEMBERS_COMMAND = psCommand(CHANGE_SERVER_MEMBERS_SCRIPT)
export const READ_START_MENU_COMMAND = psCommand(READ_START_MENU_SCRIPT)
export const READ_PROGRAMS_COMMAND = psCommand(READ_PROGRAMS_SCRIPT)
export const PUBLISH_APPS_COMMAND = psCommand(PUBLISH_APPS_SCRIPT)
