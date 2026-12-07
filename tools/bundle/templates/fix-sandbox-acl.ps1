# fix-sandbox-acl.ps1 -- repair the Windows ACL precondition that stops the DSH
# sandbox from provisioning a session workspace.
#
# Symptom it fixes: an agent tool call fails with
#     Error: SetNamedSecurityInfoW failed (Win32 5): grantWrite(<workspace>)
# The DSH sandbox must set BOTH the owner and the DACL of a workspace, while a
# directory created under a volume root normally grants a non-elevated user only
# "Modify" -- which does not include WRITE_OWNER. This script grants the current
# user FullControl (which does include it), inheritable by new children.
#
# Targets (only those that already exist are touched):
#   <bundle>            (the package root itself)
#   <bundle>\runtime
#   <bundle>\runtime\workspace
#   <bundle>\runtime\dsh-home\dsh-biz-bridge-home\runtime\workspace
#     ... plus every client subdirectory already present inside it
# The bridge provisions one workspace per client; inheritance covers new ones,
# but a directory created before its parent was repaired can keep its own DACL,
# so each existing one is checked explicitly.
#
# It changes no owner, removes nothing, and prints the exact rollback command.
# Output is ASCII only: the console code page may be GBK, and Windows PowerShell
# 5.1 mis-decodes a non-ASCII script body saved without a BOM.
#
# Usage (normally via fix-sandbox-acl.cmd, which passes arguments through):
#     fix-sandbox-acl.cmd            check only, change nothing
#     fix-sandbox-acl.cmd --fix      apply the grant
#     fix-sandbox-acl.cmd -Root D:\some\bundle
#
# Exit codes: 0 = nothing to do / all fixed, 1 = check found work to do,
#             2 = bundle layout not recognised.

[CmdletBinding()]
param(
  [switch]$Fix,
  [string]$Root = ""
)

$ErrorActionPreference = "Stop"

# The script ships in <bundle>\runtime\, so the default anchor is that directory;
# -Root may point at either the bundle root or the runtime directory.
if ([string]::IsNullOrWhiteSpace($Root)) {
  $anchor = Split-Path -Parent $MyInvocation.MyCommand.Path
} else {
  $anchor = (Resolve-Path -LiteralPath $Root).Path
}
if (Test-Path -LiteralPath (Join-Path $anchor "runtime\program")) {
  $bundle = $anchor
} elseif (Test-Path -LiteralPath (Join-Path $anchor "program")) {
  $bundle = Split-Path -Parent $anchor
} else {
  Write-Host "ERROR: cannot find runtime\program under $anchor" -ForegroundColor Red
  Write-Host "       pass -Root <bundle root> or -Root <bundle>\runtime"
  exit 2
}
$runtime = Join-Path $bundle "runtime"

$me = "$env:USERDOMAIN\$env:USERNAME"
$full = [System.Security.AccessControl.FileSystemRights]::FullControl

$bridgeWs = Join-Path $runtime "dsh-home\dsh-biz-bridge-home\runtime\workspace"
$candidates = @(
  $bundle,
  $runtime,
  (Join-Path $runtime "workspace"),
  $bridgeWs
)
if (Test-Path -LiteralPath $bridgeWs) {
  Get-ChildItem -LiteralPath $bridgeWs -Directory -ErrorAction SilentlyContinue | ForEach-Object {
    $candidates += $_.FullName
  }
}
$targets = @($candidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -Unique)
if ($targets.Count -eq 0) {
  Write-Host "ERROR: no workspace directory found under $runtime" -ForegroundColor Red
  exit 2
}

Write-Host "bundle : $bundle"
Write-Host "runtime: $runtime"
Write-Host "user   : $me"
if ($Fix) { Write-Host "mode   : FIX" } else { Write-Host "mode   : CHECK (no changes)" }
Write-Host ""

function Test-MyFullControl([string]$path) {
  $acl = Get-Acl -LiteralPath $path
  foreach ($ace in $acl.Access) {
    if ($ace.AccessControlType -ne "Allow") { continue }
    try { $id = $ace.IdentityReference.Translate([System.Security.Principal.NTAccount]).Value }
    catch { $id = $ace.IdentityReference.Value }
    if ($id -ne $me) { continue }
    if (($ace.FileSystemRights -band $full) -eq $full) { return $true }
  }
  return $false
}

$needsFix = @()
foreach ($path in $targets) {
  if (Test-MyFullControl $path) {
    Write-Host "[ok]    $path"
  } else {
    Write-Host "[need]  $path"
    $needsFix += $path
  }
}

if ($needsFix.Count -eq 0) {
  Write-Host ""
  Write-Host "Nothing to do: the sandbox precondition is already satisfied."
  exit 0
}

if (-not $Fix) {
  Write-Host ""
  Write-Host "$($needsFix.Count) path(s) need the grant. Re-run with --fix to apply it."
  exit 1
}

Write-Host ""
$failed = @()
foreach ($path in $needsFix) {
  try {
    $acl = Get-Acl -LiteralPath $path
    $rule = New-Object System.Security.AccessControl.FileSystemAccessRule(
      $me, "FullControl", "ContainerInherit, ObjectInherit", "None", "Allow")
    $acl.AddAccessRule($rule)
    Set-Acl -LiteralPath $path -AclObject $acl
    if (Test-MyFullControl $path) {
      Write-Host "[fixed] $path"
    } else {
      Write-Host "[FAIL]  $path  (grant did not verify)"
      $failed += $path
    }
  } catch {
    Write-Host "[FAIL]  $path"
    Write-Host "        $($_.Exception.Message)"
    Write-Host "        If access was denied, run this script from an elevated prompt."
    $failed += $path
  }
}

Write-Host ""
Write-Host "Rollback (removes only the grant this script added):"
foreach ($path in $needsFix) {
  Write-Host "  icacls `"$path`" /remove:g `"$me`""
}

if ($failed.Count -gt 0) {
  Write-Host ""
  Write-Host "$($failed.Count) path(s) still failing -- see the messages above."
  exit 1
}

Write-Host ""
Write-Host "Done. Restart the bridge (and the DSH GUI) so the sandbox can provision workspaces."
exit 0
