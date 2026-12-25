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

/** Marks the certificates we made: the next run replaces them, and no other. */
export const CERTIFICATE_NAME = 'ProxCenter VDI RDP'

/**
 * A failure is told by its step, the error's identifier and its code: Windows
 * writes its messages in its own language, with the values in them.
 */
function script(body: string, input = false): string {
  return String.raw`$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'; $WarningPreference = 'SilentlyContinue'
function Answer($o) {
  $json = ConvertTo-Json -Compress -InputObject $o
  [Console]::Out.WriteLine([regex]::Replace($json, '[^\x20-\x7e]', { param($m) '\u{0:x4}' -f [int][char]$m.Value }))
}
$windows = $env:SystemRoot
$terminal = 'HKLM:\SYSTEM\CurrentControlSet\Control\Terminal Server'
$listener = $terminal + '\WinStations\RDP-Tcp'
$answerFile = $windows + '\System32\Sysprep\proxcenter-unattend.xml'
$step = 'start'
try {
${input ? INPUT : ''}${body}
} catch {
  $e = $_.Exception
  while ($e.InnerException) { $e = $e.InnerException }
  $id = ([string]$_.FullyQualifiedErrorId -split ',')[0]
  if ($id -notmatch '^[A-Za-z0-9_]+$') { $id = $e.GetType().Name }
  Answer @{ ok = $false; detail = '{0}: {1} 0x{2:x8}' -f $step, $id, $e.HResult }
}
exit 0`
}

const INPUT = String.raw`Add-Type -AssemblyName System.Web.Extensions
$in = (New-Object System.Web.Script.Serialization.JavaScriptSerializer).DeserializeObject([Console]::In.ReadToEnd())
`

/** Setup over, then what decides whether this Windows can become a desktop. */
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
    if ($r.ReturnValue -eq 0 -and $r.ConversionStatus -ne 0) { $encrypted = $true }
  }
  Answer @{
    ok = $true; ready = $true
    edition = [string]$version.EditionID
    build = [int]$version.CurrentBuildNumber
    domainJoined = [bool](Get-CimInstance Win32_ComputerSystem).PartOfDomain
    bitlocker = $encrypted
  }
}`)

/**
 * The new certificate is bound before the old ones go, so that the listener
 * always has one. It is always a new one: a template made from a prepared
 * desktop would otherwise give its key to every clone.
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
foreach ($old in @(Get-ChildItem 'Cert:\LocalMachine\My' | Where-Object { $_.FriendlyName -eq '${CERTIFICATE_NAME}' -and $_.Thumbprint -ne $cert.Thumbprint })) {
  try { Remove-Item -LiteralPath $old.PSPath -DeleteKey } catch { Remove-Item -LiteralPath $old.PSPath }
}
$step = 'answer_files'
foreach ($d in ($windows + '\Panther\Unattend'), ($windows + '\Panther'), ($windows + '\System32\Sysprep'), $env:SystemDrive) {
  foreach ($f in 'unattend.xml', 'unattend-original.xml', 'autounattend.xml', 'proxcenter-unattend.xml') {
    if (Test-Path -LiteralPath ($d + '\' + $f)) { Remove-Item -LiteralPath ($d + '\' + $f) -Force }
  }
}
$step = 'restart'
$null = & ($windows + '\System32\shutdown.exe') /r /t 5
if (@(0, 1115, 1190) -notcontains $LASTEXITCODE) { throw ('exit_' + $LASTEXITCODE) }
Answer @{ ok = $true }`, true)

export const READ_IDENTITY_SCRIPT = script(String.raw`$step = 'certificate'
$fingerprint = ''
$bound = (Get-ItemProperty $listener).SSLCertificateSHA1Hash
if ($bound) {
  $thumbprint = [BitConverter]::ToString($bound).Replace('-', '')
  $cert = @('My', 'Remote Desktop') | ForEach-Object { Get-Item -LiteralPath ('Cert:\LocalMachine\' + $_ + '\' + $thumbprint) -ErrorAction SilentlyContinue } | Select-Object -First 1
  if ($cert) { $fingerprint = 'sha256:' + [BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($cert.RawData)).Replace('-', ':').ToLowerInvariant() }
}
$step = 'machine_sid'
$admin = Get-LocalUser | Where-Object { $_.SID.Value -match '^S-1-5-21-.*-500$' }
$step = 'listening'
$ports = [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() | ForEach-Object { $_.Port }
Answer @{
  ok = $true
  computerName = [Environment]::MachineName
  machineSid = [string]$admin.SID.AccountDomainSid
  certFingerprint = $fingerprint
  rdpListening = @($ports) -contains 3389
}`)

/**
 * One call at a time (the mutex): two at once would each create an account.
 * The account is created through ADSI, which takes our 51-character marker
 * where New-LocalUser stops at 48, and which gives the marker with the account.
 * 0x10240: ordinary account, password never expires, user cannot change it.
 * The groups come before the settings: Windows refuses those of an
 * administrator (ERROR_LAST_ADMIN).
 */
export const ENSURE_ACCOUNT_SCRIPT = script(String.raw`$marker = [string]$in['marker']
$secret = New-Object Security.SecureString
foreach ($c in ([string]$in['password']).ToCharArray()) { $secret.AppendChar($c) }
$step = 'lock'
$mutex = New-Object Threading.Mutex $false, 'Global\ProxCenterVdiAccount'
try { $held = $mutex.WaitOne(20000) } catch [Threading.AbandonedMutexException] { $held = $true }
if (-not $held) { throw 'busy' }
$step = 'find'
$all = @(Get-LocalUser)
$user = @($all | Where-Object { $_.Description -ceq $marker })
if ($user.Count -gt 1) { throw 'marker_used_twice' }
$user = $user[0]
if ($user) {
  if ([int64]($user.SID.Value -split '-')[-1] -lt 1000) { throw 'built_in_account' }
  if ($in['resetPassword']) { $step = 'password'; Set-LocalUser -SID $user.SID -Password $secret }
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
Answer @{ ok = $true; name = $user.Name }`, true)

/**
 * The answer file is created with its final rights. The language, keyboard and
 * time zone are those of the welcome screen, which new accounts get too.
 * Chinese, Japanese and Korean are given by their tag: their input methods have
 * no layout number. UnattendCreatedUser: Windows 10 and 11 do not ask for a
 * first account. Sysprep is started through WMI, outside the agent's process
 * tree, or the agent would wait for its end. The logs of an earlier sysprep go,
 * so that an error in them is of this one.
 */
export const START_SYSPREP_SCRIPT = script(String.raw`$step = 'running'
if (Get-Process -Name sysprep -ErrorAction SilentlyContinue) { Answer @{ ok = $true }; exit 0 }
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
<settings pass="specialize"><component name="Microsoft-Windows-Deployment" ' + $component + '><RunSynchronous><RunSynchronousCommand wcm:action="add"><Order>1</Order><Path>reg.exe add HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Setup\OOBE /v UnattendCreatedUser /t REG_DWORD /d 1 /f</Path></RunSynchronousCommand></RunSynchronous></component></settings>
<settings pass="oobeSystem"><component name="Microsoft-Windows-International-Core" ' + $component + '><InputLocale>' + (X ($keyboards -join ';')) + '</InputLocale><SystemLocale>' + (X $system) + '</SystemLocale><UILanguage>' + (X $ui) + '</UILanguage><UserLocale>' + (X $userLocale) + '</UserLocale></component>
<component name="Microsoft-Windows-Shell-Setup" ' + $component + '><OOBE><HideEULAPage>true</HideEULAPage><HideLocalAccountScreen>true</HideLocalAccountScreen><HideOEMRegistrationScreen>true</HideOEMRegistrationScreen><HideOnlineAccountScreens>true</HideOnlineAccountScreens><HideWirelessSetupInOOBE>true</HideWirelessSetupInOOBE><ProtectYourPC>3</ProtectYourPC></OOBE><TimeZone>' + (X ([TimeZoneInfo]::Local.Id)) + '</TimeZone><UserAccounts><AdministratorPassword><Value>' + $password + '</Value><PlainText>false</PlainText></AdministratorPassword></UserAccounts></component></settings>
</unattend>'
$acl = New-Object Security.AccessControl.FileSecurity
$acl.SetSecurityDescriptorSddlForm('O:BAG:SYD:P(A;;FA;;;SY)(A;;FA;;;BA)')
if (Test-Path -LiteralPath $answerFile) { Remove-Item -LiteralPath $answerFile -Force }
$file = New-Object IO.FileStream $answerFile, 'CreateNew', 'Write', 'None', 4096, 'None', $acl
try { $bytes = [Text.Encoding]::UTF8.GetBytes($xml); $file.Write($bytes, 0, $bytes.Length) } finally { $file.Dispose() }
$step = 'old_logs'
foreach ($f in 'Panther\setuperr.log', 'Panther\setupact.log', 'Sysprep_succeeded.tag') {
  if (Test-Path -LiteralPath ($windows + '\System32\Sysprep\' + $f)) { Remove-Item -LiteralPath ($windows + '\System32\Sysprep\' + $f) -Force }
}
$step = 'sysprep'
$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $windows + '\System32\Sysprep\sysprep.exe /generalize /oobe /shutdown /quiet /unattend:' + $answerFile }
if ($r.ReturnValue -ne 0) { throw ('exit_' + $r.ReturnValue) }
Answer @{ ok = $true }`, true)

/**
 * A sysprep that works also writes to its error log, so the log only counts
 * once sysprep is gone without having sealed Windows.
 */
export const SYSPREP_FAILURE_SCRIPT = script(String.raw`$log = $null
$image = (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Setup\State').ImageState
$sealed = $image -like 'IMAGE_STATE_GENERALIZE_RESEAL_*' -or (Test-Path -LiteralPath ($windows + '\System32\Sysprep\Sysprep_succeeded.tag'))
if ((Test-Path -LiteralPath $answerFile) -and -not $sealed -and -not (Get-Process -Name sysprep -ErrorAction SilentlyContinue)) {
  $log = ''
  $path = $windows + '\System32\Sysprep\Panther\setuperr.log'
  if (Test-Path -LiteralPath $path) {
    $file = New-Object IO.FileStream $path, 'Open', 'Read', 'ReadWrite'
    try {
      $null = $file.Seek([Math]::Max(0, $file.Length - 2048), 'Begin')
      $log = (New-Object IO.StreamReader $file, ([Text.Encoding]::UTF8)).ReadToEnd().Trim()
    } finally { $file.Dispose() }
  }
}
Answer @{ ok = $true; log = $log }`)

export const WINDOWS_STATE_COMMAND = psCommand(WINDOWS_STATE_SCRIPT)
export const CONFIGURE_RDP_COMMAND = psCommand(CONFIGURE_RDP_SCRIPT)
export const READ_IDENTITY_COMMAND = psCommand(READ_IDENTITY_SCRIPT)
export const ENSURE_ACCOUNT_COMMAND = psCommand(ENSURE_ACCOUNT_SCRIPT)
export const START_SYSPREP_COMMAND = psCommand(START_SYSPREP_SCRIPT)
export const SYSPREP_FAILURE_COMMAND = psCommand(SYSPREP_FAILURE_SCRIPT)
