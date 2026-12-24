# dsh-desktop uninstall hook: remove the `dsh` CLI shim and its user PATH entry.
#
# Run by build/installer.nsh (NSIS customUnInstall) at the very END of the
# uninstall section: $INSTDIR is already gone and, with --delete-app-data, so is
# %APPDATA%\<productName>. Nothing here needs the install dir.
#
# Rules (AGENTS.md 1d):
#   * only the CURRENT USER's HKCU\Environment\Path is ever touched, and only
#     its registry TYPE and the raw (unexpanded) value are round-tripped;
#   * an unreadable key, an unexpected value type or a write that does not read
#     back byte-exactly means: change NOTHING;
#   * the shim, the backup and the state file are deleted ONLY after the PATH
#     entry is provably gone - otherwise a dangling entry would be left;
#   * ASCII only (this file is embedded in the uninstaller).
#
# Exit code 0 = clean (the entry is gone or never was there, leftovers deleted).
# Exit code 1 = nothing was changed (the reason goes to stdout, i.e. to the
# uninstaller's detail log).
#
# The three parameters exist so the real-machine e2e can point the SAME script
# at a sandbox. The installer never passes any of them, so the defaults below
# are what ships - scripts/test-uninstall-hook.js keeps them in sync with
# package.json's productName (it decides <userData>).

param(
  [string]$ShimRel = 'DeepSeek Harness Desktop\bin',
  [string]$AppProcess = 'DeepSeek Harness Desktop',
  [string]$HiveSubKey = 'Environment'
)

$ErrorActionPreference = 'Stop'

function Stop-Cleanup([string]$why) {
  Write-Output ('dsh CLI cleanup skipped: ' + $why + ' -- nothing was changed')
  exit 1
}

# Canonical form of one PATH entry, for COMPARISON only - the same rules as
# cli-path.js normalizeEntry() (case-insensitive, / and \ are the same
# separator, trailing separators are irrelevant) plus collapsing repeated
# separators, so an entry that only differs in spelling is still recognised.
function Get-NormEntry([string]$entry) {
  $t = $entry -replace '/', '\'
  $t = $t -replace '\\+', '\'
  return $t.TrimEnd('\').ToLowerInvariant()
}

try {
  # ---- guards: anything suspicious means we touch nothing at all -----------
  if (-not $ShimRel) { Stop-Cleanup 'no shim directory given' }
  if (-not $env:APPDATA) { Stop-Cleanup 'APPDATA is not set' }
  $appData = [IO.Path]::GetFullPath($env:APPDATA)
  if (-not [IO.Path]::IsPathRooted($appData)) { Stop-Cleanup 'APPDATA is not an absolute path' }
  $shimDir = [IO.Path]::GetFullPath([IO.Path]::Combine($appData, $ShimRel))
  $appDataRoot = $appData.TrimEnd('\') + '\'
  if (-not $shimDir.StartsWith($appDataRoot, [StringComparison]::OrdinalIgnoreCase)) {
    Stop-Cleanup 'the shim directory is outside APPDATA'
  }
  # A running app re-publishes the shim (and the PATH entry) on its next core
  # spawn, which would undo everything we do here.
  if ($AppProcess -and @(Get-Process -Name $AppProcess -ErrorAction SilentlyContinue).Count -gt 0) {
    Stop-Cleanup 'the app is still running'
  }

  # ---- read the user's PATH: raw value + registry type ----------------------
  # Read the WHOLE key read-only and ask for the value by name. A value that is
  # not there is a legitimate answer; a key we cannot read is NOT the same
  # thing and must never be treated as "the user has no PATH".
  $cu = [Microsoft.Win32.Registry]::CurrentUser
  $raw = $null
  $kind = $null
  $fail = $null
  $ro = $cu.OpenSubKey($HiveSubKey, $false)
  if ($null -eq $ro) { Stop-Cleanup 'cannot open the environment key' }
  try {
    $raw = $ro.GetValue('Path', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    if ($null -ne $raw) {
      $kind = $ro.GetValueKind('Path')
      if ($raw -isnot [string]) {
        $fail = 'unexpected Path type ' + $kind + ' (not a string)'
      } elseif ($kind -ne [Microsoft.Win32.RegistryValueKind]::String -and $kind -ne [Microsoft.Win32.RegistryValueKind]::ExpandString) {
        $fail = 'unexpected Path type ' + $kind
      }
    }
  } catch {
    $fail = 'cannot read the user PATH: ' + $_.Exception.Message
  }
  $ro.Close()
  if ($fail) { Stop-Cleanup $fail }

  # ---- drop every entry that points at the shim directory -------------------
  # Empty segments are dropped only when something was removed (a trailing
  # separator is normal), exactly like cli-path.js removePathEntry().
  $changed = $false
  if ($null -ne $raw) {
    $target = Get-NormEntry $shimDir
    $kept = New-Object 'System.Collections.ArrayList'
    foreach ($part in ($raw -split ';')) {
      if ($part.Length -eq 0) { continue }
      if ((Get-NormEntry $part) -eq $target) { $changed = $true; continue }
      [void]$kept.Add($part)
    }
  }

  if ($changed) {
    $next = [string]::Join(';', $kept.ToArray())
    $rw = $cu.OpenSubKey($HiveSubKey, $true)
    if ($null -eq $rw) { Stop-Cleanup 'cannot open the environment key for writing' }
    try {
      # The ORIGINAL type, the raw string: downgrading REG_EXPAND_SZ would
      # freeze %USERPROFILE%\... into a literal, and expanding it here would
      # rewrite the user's own entries.
      $rw.SetValue('Path', $next, $kind)
    } catch {
      $rw.Close()
      Stop-Cleanup ('registry write failed: ' + $_.Exception.Message)
    }
    $rw.Close()

    # Read it back: type AND raw value must be exactly what we wrote.
    $back = $null
    $backKind = $null
    $verifyFail = $null
    $ck = $cu.OpenSubKey($HiveSubKey, $false)
    if ($null -eq $ck) {
      $verifyFail = 'cannot re-open the environment key'
    } else {
      try {
        $back = $ck.GetValue('Path', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
        $backKind = $ck.GetValueKind('Path')
      } catch {
        $verifyFail = 'cannot re-read the user PATH: ' + $_.Exception.Message
      }
      $ck.Close()
    }
    if (-not $verifyFail) {
      if ($null -eq $back) {
        $verifyFail = 'the Path value disappeared'
      } elseif ($backKind -ne $kind) {
        $verifyFail = 'the registry type changed'
      } elseif (-not [string]::Equals([string]$back, $next, [StringComparison]::Ordinal)) {
        $verifyFail = 'the registry write did not round-trip'
      }
    }
    if ($verifyFail) {
      # Put the original back, then stop. Nothing below runs.
      $rb = $cu.OpenSubKey($HiveSubKey, $true)
      if ($null -ne $rb) {
        try { $rb.SetValue('Path', $raw, $kind) } catch { }
        $rb.Close()
      }
      Stop-Cleanup $verifyFail
    }

    # Tell Windows the environment changed (a terminal that is already open
    # keeps its own copy - nothing can do anything about that).
    try {
      Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public class DshEnvBroadcast{[DllImport("user32.dll",SetLastError=true,CharSet=CharSet.Auto)]public static extern IntPtr SendMessageTimeout(IntPtr hWnd,uint Msg,UIntPtr wParam,string lParam,uint fuFlags,uint uTimeout,out UIntPtr lpdwResult);}'
      $r = [UIntPtr]::Zero
      [void][DshEnvBroadcast]::SendMessageTimeout([IntPtr]0xffff, 0x1A, [UIntPtr]::Zero, 'Environment', 2, 5000, [ref]$r)
    } catch { }
  }

  # ---- the PATH entry is provably gone: the leftovers may go too ------------
  $userData = [IO.Path]::GetDirectoryName($shimDir)
  foreach ($name in @('dsh', 'dsh.cmd')) {
    $f = [IO.Path]::Combine($shimDir, $name)
    if ([IO.File]::Exists($f)) { [IO.File]::Delete($f) }
  }
  if ([IO.Directory]::Exists($shimDir) -and [IO.Directory]::GetFileSystemEntries($shimDir).Length -eq 0) {
    [IO.Directory]::Delete($shimDir, $false)
  }
  foreach ($name in @('cli-path-backup.json', 'cli-path-state.json')) {
    $f = [IO.Path]::Combine($userData, $name)
    if ([IO.File]::Exists($f)) { [IO.File]::Delete($f) }
  }
  $backupDir = [IO.Path]::Combine($userData, 'cli-path-backup')
  if ([IO.Directory]::Exists($backupDir)) { [IO.Directory]::Delete($backupDir, $true) }

  if ($changed) { Write-Output 'dsh CLI: user PATH entry removed, shim deleted' }
  else { Write-Output 'dsh CLI: nothing to clean' }
  exit 0
} catch {
  Write-Output ('dsh CLI cleanup stopped: ' + $_.Exception.Message)
  exit 1
}
