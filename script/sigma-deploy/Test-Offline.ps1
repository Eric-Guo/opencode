#Requires -Version 5.1
# No Windows adapters are loaded. No policy changes, installer, files, tasks or processes.
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
foreach ($name in 'Install-SigmaAgentsForUser','Deployment','Windows','Worker','Test-Offline') {
    $tokens = $null
    $errors = $null
    $null = [Management.Automation.Language.Parser]::ParseFile("$PSScriptRoot/$name.ps1", [ref]$tokens, [ref]$errors)
    if ($errors.Count) { throw "$name parse failure at line $($errors[0].Extent.StartLineNumber)" }
}
. "$PSScriptRoot/Deployment.ps1"

function Expect($Actual, $Expected, $Label) {
    if ($Actual -cne $Expected) { throw "$Label expected $Expected, received $Actual" }
}

# Synthetic NSIS header block only, with no PE executable or embedded payload.
function New-Header($Extra) {
    $text = 'ai.opencode.desktop \SigmaAgents.exe \SigmaAgents.lnk \app-64.7z ' +
        'Software\d074f30d-5f88-5885-b075-be1348cc7676 Uninstall\d074f30d-5f88-5885-b075-be1348cc7676 ' + $Extra
    $bytes = [Text.Encoding]::Unicode.GetBytes($text)
    $stream = [IO.MemoryStream]::new()
    $writer = [IO.BinaryWriter]::new($stream)
    $writer.Write([int]0)
    $writer.Write([int]0xDEADBEEF)
    $writer.Write([Text.Encoding]::ASCII.GetBytes('NullsoftInst'))
    $writer.Write([int]$bytes.Length)
    $writer.Write([long]0)
    $deflate = [IO.Compression.DeflateStream]::new($stream, [IO.Compression.CompressionMode]::Compress, $true)
    $deflate.Write($bytes, 0, $bytes.Length)
    $deflate.Dispose()
    $stream.Position = 28
    $writer.Write([int](($stream.Length - 32) -bor [int]::MinValue))
    $copy = [IO.MemoryStream]::new($stream.ToArray())
    $writer.Dispose()
    return $copy
}
$full = New-Header ''
$both = New-Header 'SigmaAgents Lite.cmd SigmaAgents Lite.lnk resources\ghostty\bin\ghostty.exe SigmaAgents\Ghostty.lnk'
Expect (Get-NsisLayout $full) 'FullOnly' 'Full header'
Expect (Get-NsisLayout $both) 'Paired' 'paired header'
$full.Dispose()
$both.Dispose()
foreach ($extra in 'SigmaAgents Lite.cmd','app-arm64.7z') {
    $stream = New-Header $extra
    $rejected = $false
    try { $null = Get-NsisLayout $stream } catch { $rejected = $true } finally { $stream.Dispose() }
    Expect $rejected $true 'incompatible header'
}

function New-Fixture($Layout) {
    $unicode = [string][char]0x90e8 + [char]0x95e8
    $hash = 'A' * 64
    $root = "D:\$unicode Apps\@opencodedesktop"
    $menu = "D:\$unicode Start\Programs"
    $links = @{ "$menu\SigmaAgents.lnk" = "$root\SigmaAgents.exe" }
    if ($Layout -eq 'Paired') {
        $links["$menu\SigmaAgents Lite.lnk"] = "$root\SigmaAgents Lite.cmd"
        $links["$menu\SigmaAgents\Ghostty.lnk"] = "$root\resources\ghostty\bin\ghostty.exe"
    }
    return @{
        Request = @{
            RunId = '1234567890abcdef1234567890abcdef'; Sid = 'employee'; Version = '9.8.7'
            Layout = $Layout; Hash = $hash; Path = "C:\Program Files\SigmaAgents IT\Packages\$unicode\SigmaAgents-win-x64.exe"
        }
        Package = @{
            Hash = $hash; Layout = $Layout; Product = 'SigmaAgents'; Version = '9.8.7'; Signature = 'Valid'
            Record = "SigmaAgents NSIS x64 9.8.7 $Layout $hash Signed"
        }
        Digest = $hash
        Sessions = @(@{ Sid = 'another'; Id = 1; Active = $true }, @{ Sid = 'employee'; Id = 7; Active = $true })
        Context = @{ Sid = 'employee'; SessionSid = 'employee'; Id = 7; Active = $true; Elevated = $false }
        Folders = @{ Apps = "D:\$unicode Apps"; Programs = $menu; Desktop = 'D:\Desktop'; Local = 'C:\Local' }
        Root = $root; Links = $links; Owner = 'employee'; Arguments = ''
        Registry = [ordered]@{
            HasInstall = $true; HasUninstall = $true; InstallLocation = $root; ShortcutName = 'SigmaAgents'; MenuDirectory = $null
            DisplayName = 'SigmaAgents 9.8.7'; DisplayVersion = '9.8.7'; DisplayIcon = "$root\SigmaAgents.exe,0"
            UninstallString = '"{0}\Uninstall SigmaAgents.exe" /currentuser' -f $root
            QuietUninstallString = '"{0}\Uninstall SigmaAgents.exe" /currentuser /S' -f $root
        }
        Product = 'SigmaAgents'; Version = '9.8.7.0'; Missing = ''; Extra = ''; Processes = @()
        Present = $false; SwitchAt = 0; Reads = 0; Launches = 0; Action = ''; Path = ''
        Exit = 0; Scenario = ''; Trace = ''; Plans = 0
    }
}

function Get-InteractiveSessions { return $fx.Sessions }
function Get-EmployeeContext {
    $fx.Reads++
    if ($fx.Reads -eq $fx.SwitchAt) { $fx.Context.Id = 8 }
    return $fx.Context
}
function Open-Package { return [IO.MemoryStream]::new() }
function Read-Package { return $fx.Package }
function Get-StreamDigest { return $fx.Digest }
function Show-Plan { $fx.Plans++ }
function Read-EmployeeFolders { return $fx.Folders }
function Get-LocalProcesses { return $fx.Processes }
function Read-Registration($Hive, $View, $Id) {
    if ($Hive -eq 'CurrentUser' -and $Id -eq 'd074f30d-5f88-5885-b075-be1348cc7676' -and $fx.Present) {
        return $fx.Registry
    }
    if ($fx.Scenario -eq 'machine' -and $Hive -eq 'LocalMachine' -and $View -eq 'Registry32') { return $fx.Registry }
    return @{ HasInstall = $false; HasUninstall = $false; InstallLocation = $null; ShortcutName = $null }
}
function Get-FileOwner { return $fx.Owner }
function Read-Link($Path) { return @{ TargetPath = $fx.Links[$Path]; Arguments = $fx.Arguments } }
function Test-LocalItem($Path) {
    if ($Path -eq $fx.Extra) { return $true }
    if (!$fx.Present -or $Path -eq $fx.Missing) { return $false }
    return $Path -eq $fx.Root -or $fx.Links.ContainsKey($Path)
}
function Test-Payload($Path, [switch]$Native) {
    return $fx.Present -and $Path.StartsWith("$($fx.Root)\") -and $Path -ne $fx.Missing
}
function Read-Version($Path) {
    if ($Path.EndsWith('.dll')) { return @{ ProductName = 'SigmaAgents Lite'; ProductVersion = '9.8.7' } }
    return @{ ProductName = $fx.Product; ProductVersion = $fx.Version; FileVersion = $fx.Version }
}
function Assert-LiveRequest { if ($fx.Scenario -eq 'expired') { throw 'Expired' } }
function Start-Package($Path, $Argument) {
    $fx.Launches++
    $fx.Action = $Argument
    $fx.Path = $Path
    $fx.Present = $true
    return @{ Completed = $fx.Scenario -ne 'timeout'; ExitCode = $fx.Exit }
}
function New-RequestClaim {
    $fx.Trace += 'claim '
    if ($fx.Scenario -eq 'concurrent') { throw 'Locked' }
    return [IO.MemoryStream]::new()
}
function Write-RequestClaim {
    if ($fx.Scenario -eq 'unsafe claim') { throw 'ACL' }
}
function New-InstallTask {
    $fx.Trace += 'register '
    if ($fx.Scenario -eq 'denied') { throw 'Denied' }
    return 'owned'
}
function Wait-InstallTask($Request, $Task) {
    $fx.Trace += 'run '
    if ($fx.Scenario -eq 'no result') { return }
    if ($fx.Scenario -eq 'lost') { throw 'Lost' }
    if ($fx.Scenario -eq 'changed') { $fx.Package.Hash = 'B' * 64 }
    $result = Invoke-EmployeeInstall $Request
    $snapshot = @{ Name = "SigmaAgents-$($Request.RunId)"; Finished = $true; Result = (Get-ResultBase $Request.RunId) + $result }
    return Read-Completion $Request $snapshot
}
function Close-InstallTask($Request, $Task, $Uncertain) {
    if ($Task -ne 'owned') { throw 'Foreign task' }
    if ($Uncertain) { $fx.Trace += 'retain '; return }
    $fx.Trace += 'remove '
    if ($fx.Scenario -eq 'cleanup') { throw 'Cleanup' }
}
function Remove-RequestClaim { $fx.Trace += 'release ' }

function Check-Run($Label, $Code, $Launches, $Trace = 'claim register run remove release ') {
    $actual = Invoke-Deployment $fx.Request $false { $true }
    Expect $actual $Code $Label
    Expect $fx.Launches $Launches "$Label launch count"
    Expect $fx.Trace $Trace "$Label lifecycle"
    Write-Host "PASS $Label"
}

foreach ($layout in 'FullOnly','Paired') {
    $fx = New-Fixture $layout
    Expect (Invoke-Deployment $fx.Request $true { throw 'Prompted' }) 11 'preview'
    Expect $fx.Plans 1 'plan'
    Expect (Invoke-Deployment $fx.Request $false { $false }) 12 'cancel'
    Expect $fx.Trace '' 'no handoff'
    Expect $fx.Reads 0 'no employee access'
    Expect $fx.Launches 0 'no preview launch'

    # An unrelated administrator copy cannot satisfy the employee's inventory.
    $fx.Extra = 'C:\Other Profile\Programs\@opencodedesktop'
    Check-Run "$layout fresh, redirected folders and Unicode paths" 0 1
    Expect $fx.Request.Session 7 'explicit session'
    Expect $fx.Action '/S' 'only silent argument'
    Expect $fx.Path $fx.Request.Path 'literal installer path'
    $fx.Trace = ''
    Check-Run "$layout repeat" 10 1
    $fx.Trace = ''
    $fx.Links["$($fx.Folders.Programs)\SigmaAgents.lnk"] = 'D:\Wrong.exe'
    Check-Run "$layout damaged link" 23 1
}

foreach ($case in 'none','other','disconnected','zero','ambiguous') {
    $fx = New-Fixture FullOnly
    switch ($case) {
        'none' { $fx.Sessions = @() }
        'other' { $fx.Sessions = @($fx.Sessions[0]) }
        'disconnected' { $fx.Sessions[1].Active = $false }
        'zero' { $fx.Sessions[1].Id = 0 }
        'ambiguous' { $fx.Sessions += @{ Sid = 'employee'; Active = $false; Id = 9 } }
    }
    Check-Run $case 20 0 ''
}
foreach ($case in 'hash','mismatch','product','version','dev','nsis','layout','unsigned','signature') {
    $fx = New-Fixture FullOnly
    switch ($case) {
        'hash' { $fx.Request.Hash = 'invalid' }
        'mismatch' { $fx.Package.Hash = 'B' * 64 }
        'product' { $fx.Package.Product = 'OpenCode' }
        'version' { $fx.Package.Version = '9.8.6' }
        'dev' { $fx.Request.Version = '0.0.0-dev-123'; $fx.Package.Version = $fx.Request.Version }
        'nsis' { $fx.Package.Layout = 'Unknown' }
        'layout' { $fx.Request.Layout = 'Paired' }
        'unsigned' { $fx.Package.Signature = 'NotSigned' }
        'signature' { $fx.Package.Signature = 'HashMismatch' }
    }
    Check-Run $case 21 0 ''
}
$fx = New-Fixture FullOnly
$fx.Package.Signature = 'NotSigned'
$fx.Package.Record = $fx.Package.Record.Replace('Signed','UnsignedApproved')
Check-Run 'explicit unsigned approval' 0 1

foreach ($case in 'wrong','session','elevated','inactive','switch','expired') {
    $fx = New-Fixture Paired
    switch ($case) {
        'wrong' { $fx.Context.Sid = 'other' }
        'session' { $fx.Context.SessionSid = 'other' }
        'elevated' { $fx.Context.Elevated = $true }
        'inactive' { $fx.Context.Active = $false }
        'switch' { $fx.SwitchAt = 3 }
        'expired' { $fx.Scenario = 'expired' }
    }
    if ($case -eq 'expired') { Check-Run $case 29 0; continue }
    Check-Run $case 20 0
}
foreach ($case in 'shared ID','older','newer','dev copy','wrong owner','mixed','partial','link args','wrong EXE') {
    $fx = New-Fixture FullOnly
    $fx.Present = $true
    switch ($case) {
        'shared ID' { $fx.Registry.DisplayName = 'OpenCode 9.8.7' }
        'older' { $fx.Registry.DisplayVersion = '9.8.6' }
        'newer' { $fx.Registry.DisplayVersion = '9.9.0' }
        'dev copy' { $fx.Version = '0.0.0-dev-123' }
        'wrong owner' { $fx.Owner = 'support' }
        'mixed' { $fx.Extra = "$($fx.Root)\SigmaAgents Lite.cmd" }
        'partial' { $fx.Registry.UninstallString = $null }
        'link args' { $fx.Arguments = '--unexpected' }
        'wrong EXE' { $fx.Product = 'OpenCode' }
    }
    Check-Run $case 23 0
}
foreach ($app in 'SigmaAgents.exe','opencode-desktop.exe','sigmaagents-v9.8.7-x64.exe','Update.exe','other.exe') {
    $fx = New-Fixture Paired
    $fx.Processes = @(@{ Name = $app; CommandLine = ''; ExecutablePath = "$($fx.Root)\$app" })
    Check-Run "busy $app" 22 0
}
foreach ($case in 'missing Full','missing Lite','missing Ghostty','missing native','wrong version','registration') {
    $fx = New-Fixture Paired
    $expected = switch ($case) {
        'missing Full' { $fx.Missing = "$($fx.Folders.Programs)\SigmaAgents.lnk"; 33 }
        'missing Lite' { $fx.Missing = "$($fx.Folders.Programs)\SigmaAgents Lite.lnk"; 35 }
        'missing Ghostty' { $fx.Missing = "$($fx.Folders.Programs)\SigmaAgents\Ghostty.lnk"; 36 }
        'missing native' { $fx.Missing = "$($fx.Root)\resources\opencode-native.exe"; 34 }
        'wrong version' { $fx.Version = '9.8.6'; 32 }
        'registration' { $fx.Registry.DisplayVersion = ''; 31 }
    }
    Check-Run $case $expected 1
}
$fx = New-Fixture Paired
$fx.Digest = 'C' * 64
Check-Run 'last digest changed' 21 0
$fx = New-Fixture FullOnly
$fx.Exit = 5
Check-Run 'installer error' 24 1
foreach ($case in 'changed','machine','timeout','lost','no result','unsafe claim','denied','concurrent','cleanup') {
    $fx = New-Fixture Paired
    $fx.Scenario = $case
    switch ($case) {
        'changed' { Check-Run $case 21 0 }
        'machine' { Check-Run $case 23 0 }
        'timeout' { Check-Run $case 26 1 'claim register run retain ' }
        'lost' { Check-Run $case 27 0 'claim register run retain ' }
        'no result' { Check-Run $case 27 0 'claim register run retain ' }
        'unsafe claim' { Check-Run $case 21 0 'claim release ' }
        'denied' { Check-Run $case 29 0 'claim register release ' }
        'concurrent' { Check-Run $case 30 0 'claim ' }
        'cleanup' { Check-Run $case 28 1 'claim register run remove ' }
    }
}
$snapshot = @{ Name = "SigmaAgents-$($fx.Request.RunId)"; Finished = $true; Result = 0 }
Expect (Read-Completion $fx.Request $snapshot) $null 'unmarked success'
$snapshot.Result = Get-ResultBase 'abcdef1234567890abcdef1234567890'
Expect (Read-Completion $fx.Request $snapshot) $null 'stale completion'
$snapshot.Result = Get-ResultBase $fx.Request.RunId
$snapshot.Finished = $false
Expect (Read-Completion $fx.Request $snapshot) $null 'still running'
$snapshot.Finished = $true
$snapshot.Name = 'foreign'
Expect (Read-Completion $fx.Request $snapshot) $null 'foreign task'
Write-Host 'PASS offline fixtures'
