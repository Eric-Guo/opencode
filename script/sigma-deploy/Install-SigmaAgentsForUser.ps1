#Requires -Version 5.1
[CmdletBinding(SupportsShouldProcess, ConfirmImpact='High')]
param(
    [Parameter(Mandatory)][string]$TargetUser,
    [Parameter(Mandatory)][string]$InstallerPath,
    [Parameter(Mandatory)][string]$ExpectedSha256,
    [Parameter(Mandatory)][string]$ExpectedVersion,
    [Parameter(Mandatory)][ValidateSet('FullOnly','Paired')][string]$Layout
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# Validate before sourcing any sibling. IT must provision and authenticate this
# entry point itself. Only the system Program Files kit can own the machine lock.
function Assert-ProtectedFile([string]$Path) {
    if (!$Path.StartsWith("$kit\", [StringComparison]::OrdinalIgnoreCase) -or
        $Path.Substring(2) -match '[:/*?"<>|%\x00-\x1f]|[. ](\\|$)|\\(\\|\.{1,2}\\)' -or
        [IO.Path]::GetFullPath($Path) -ne $Path) { throw 'Path' }

    $file = [IO.FileInfo]::new($Path)
    $chain = @($file)
    for ($dir = $file.Directory; $null -ne $dir; $dir = $dir.Parent) { $chain = @($dir) + $chain }
    foreach ($item in $chain) {
        $owners = if ($item.FullName -eq $claimPath) { $trusted + $identity.User.Value } else { $trusted }
        if (!$item.Exists -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Path' }
        $acl = $item.GetAccessControl()
        $sidType = [Security.Principal.SecurityIdentifier]
        if ($acl.GetOwner($sidType).Value -notin $owners) { throw 'Owner' }
        $raw = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
        if ($null -eq $raw.DiscretionaryAcl) { throw 'ACL' }
        # Drive root may grant create-subdirectory. Protect every existing
        # component against delete-child, deletion, redirection and ACL edits.
        $mask = [int][Security.AccessControl.FileSystemRights]'Write, Delete, DeleteSubdirectoriesAndFiles, ChangePermissions, TakeOwnership'
        $mask = $mask -bor 0x50000000 # generic write or all
        if ($item.FullName -eq $drive) { $mask = $mask -band (-bnot 6) }
        foreach ($rule in $acl.GetAccessRules($true, $true, $sidType)) {
            if ($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) { continue }
            if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin $owners -and
                ([int]$rule.FileSystemRights -band $mask)) { throw 'Writable' }
        }
    }
}

function Show-Plan($Request, $Signature) {
    Write-Host "Employee $TargetUser, active session $($Request.Session)"
    Write-Host "SigmaAgents $($Request.Version) x64 $($Request.Layout) NSIS /S"
    Write-Host "Package $($Request.Path) (Authenticode $Signature)"
    Write-Host "Protected kit, release approval, signature policy, product and SHA-256 verified $($Request.Hash)"
    Write-Host 'Limited interactive task. Employee registration, paths, busy state and shortcuts deferred.'
    Write-Host 'Install only if absent. No automatic launch or sign-in.'
}

function New-RequestClaim($Request) {
    Write-Host "Run ID $($Request.RunId)"
    return [IO.File]::Open($claimPath, 'CreateNew', 'ReadWrite', 'Read')
}

function Write-RequestClaim($Request, $Claim) {
    Assert-ProtectedFile $claimPath
    $Request.Until = [DateTime]::UtcNow.AddMinutes(3).Ticks
    $bytes = [Text.Encoding]::UTF8.GetBytes(($Request | ConvertTo-Json -Compress))
    $Claim.Write($bytes, 0, $bytes.Length)
    $Claim.Flush()
}

function Remove-RequestClaim($Request, $Claim) {
    $Claim.Dispose()
    [IO.File]::Delete($claimPath)
}

function New-InstallTask($Request) {
    $service = New-Object -ComObject 'Schedule.Service'
    $service.Connect()
    $folder = $service.GetFolder('\')
    $definition = $service.NewTask(0)
    $definition.Principal.UserId = $Request.Sid
    $definition.Principal.LogonType = 3 # TASK_LOGON_INTERACTIVE_TOKEN
    $definition.Principal.RunLevel = 0 # TASK_RUNLEVEL_LUA
    $settings = $definition.Settings
    $settings.Hidden = $false
    $settings.AllowDemandStart = $true
    $settings.StartWhenAvailable = $false
    $settings.MultipleInstances = 2 # IgnoreNew
    $settings.DisallowStartIfOnBatteries = $false
    $settings.StopIfGoingOnBatteries = $false
    $settings.AllowHardTerminate = $false
    $settings.ExecutionTimeLimit = 'PT0S'
    $action = $definition.Actions.Create(0)
    $action.Path = [Environment]::SystemDirectory + '\WindowsPowerShell\v1.0\powershell.exe'
    $action.WorkingDirectory = $kit
    $action.Arguments = '-NoProfile -NonInteractive -File "{0}\Worker.ps1" -RunId {1}' -f $kit, $Request.RunId
    # CREATE only, DONT_ADD_PRINCIPAL_ACE. Employee may read, never edit or rerun.
    $security = "D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GR;;;$($Request.Sid))"
    $task = $folder.RegisterTaskDefinition("SigmaAgents-$($Request.RunId)", $definition, 18, $Request.Sid, $null, 3, $security)
    return @{ Folder = $folder; Task = $task }
}

function Wait-InstallTask($Request, $Handle) {
    $task = $Handle.Task
    $before = $task.LastRunTime
    # TASK_RUN_USE_SESSION_ID | TASK_RUN_USER_SID
    $instance = $task.RunEx($null, 12, $Request.Session, $Request.Sid)
    if (!$instance.InstanceGuid) { return 27 }
    $clock = [Diagnostics.Stopwatch]::StartNew()
    while ($clock.Elapsed.TotalMinutes -lt 20) {
        Start-Sleep -Milliseconds 500
        $current = $Handle.Folder.GetTask($task.Name)
        if ($current.State -ne 3 -or $current.LastRunTime -eq $before) { continue }
        $code = Read-Completion $Request @{
            Name = $current.Name
            Finished = ($current.GetInstances(0).Count -eq 0)
            Result = $current.LastTaskResult
        }
        if ($null -ne $code) { return $code }
        if ($clock.Elapsed.TotalSeconds -gt 10) { return 27 }
    }
    return 26
}

function Close-InstallTask($Request, $Handle, $Uncertain) {
    $name = "SigmaAgents-$($Request.RunId)"
    if ($Handle.Task.Name -ne $name) { throw 'Task' }
    if ($Uncertain) {
        $Handle.Task.Enabled = $false
        return
    }
    $Handle.Folder.DeleteTask($name, 0)
}

try {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = [Security.Principal.WindowsPrincipal]::new($identity)
    if (![Environment]::Is64BitProcess -or $PSVersionTable.PSEdition -ne 'Desktop' -or
        !$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) -or $identity.IsSystem) { throw 'Host' }

    $kit = [Environment]::GetFolderPath('ProgramFiles') + '\SigmaAgents IT'
    $claimPath = "$kit\deployment.lock"
    $drive = [IO.Path]::GetPathRoot([Environment]::SystemDirectory)
    if ($PSCommandPath -ne "$kit\Install-SigmaAgentsForUser.ps1" -or !$kit.StartsWith($drive, [StringComparison]::OrdinalIgnoreCase) -or
        [IO.DriveInfo]::new($drive).DriveType -ne 'Fixed' -or [IO.DriveInfo]::new($drive).DriveFormat -ne 'NTFS') { throw 'Kit' }
    $trusted = @(
        [Security.Principal.SecurityIdentifier]::new([Security.Principal.WellKnownSidType]::LocalSystemSid, $null).Value
        [Security.Principal.SecurityIdentifier]::new([Security.Principal.WellKnownSidType]::BuiltinAdministratorsSid, $null).Value
        [Security.Principal.NTAccount]::new('NT SERVICE\TrustedInstaller').Translate([Security.Principal.SecurityIdentifier]).Value
    )
    foreach ($name in 'Install-SigmaAgentsForUser.ps1','Deployment.ps1','Windows.ps1','Worker.ps1','Approved.txt') {
        Assert-ProtectedFile "$kit\$name"
    }
    if (!$InstallerPath.StartsWith("$kit\Packages\", [StringComparison]::OrdinalIgnoreCase) -or
        [IO.Path]::GetFileName($InstallerPath) -notin 'SigmaAgents-win-x64.exe',"SigmaAgents-win-x64-$ExpectedVersion.exe") {
        throw 'Package'
    }
    Assert-ProtectedFile $InstallerPath
    . "$kit\Deployment.ps1"
    . "$kit\Windows.ps1"
    Initialize-Windows
} catch {
    Write-Warning 'Trust check failed. Use an elevated x64 Windows PowerShell 5.1 console and check kit, ACLs and policy.'
    exit 21
}

try {
    if ($TargetUser -notmatch '\A[^\\/@\s.][^\\/@\s]*\\[^\\/@\x00-\x1f]+\z' -or
        $TargetUser.EndsWith('$') -or $TargetUser.Trim() -ne $TargetUser) { throw 'User' }
    $sid = Resolve-Account $TargetUser
    if ($sid -eq $identity.User.Value -or $sid -notmatch '\AS-1-5-21-\d+-\d+-\d+-\d+\z') { throw 'Account' }
} catch {
    Write-Warning $Outcomes[20]
    exit 20
}

$request = @{
    RunId = [guid]::NewGuid().ToString('N')
    Sid = $sid
    Path = $InstallerPath
    Hash = $ExpectedSha256
    Version = $ExpectedVersion
    Layout = $Layout
}
$command = $PSCmdlet
$code = Invoke-Deployment $request $WhatIfPreference {
    $command.ShouldProcess("$TargetUser in session $($request.Session)", 'Request one SigmaAgents installation')
}
Write-Host "$code - $($Outcomes[$code])"
exit $code
