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

# Expected hashes use the byte-array overload, independent of the worker's stream reads.
function Get-FixtureHash([byte[]]$Bytes) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($sha.ComputeHash($Bytes)).Replace('-', '').ToLowerInvariant() }
    finally { $sha.Dispose() }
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
    $packageBytes = [Text.Encoding]::ASCII.GetBytes('synthetic package')
    $hash = Get-FixtureHash $packageBytes
    $root = "D:\$unicode Apps\@opencodedesktop"
    $menu = "D:\$unicode Start\Programs"
    $links = @{ "$menu\SigmaAgents.lnk" = "$root\SigmaAgents.exe" }
    $lite = "$root\resources\sigma-lite"
    $files = @{}
    $members = @{}
    $receipt = @{ version = '9.8.7'; appID = 'ai.opencode.desktop'; target = 'win32-x64'; plugin = @{} }
    if ($Layout -eq 'Paired') {
        $links["$menu\SigmaAgents Lite.lnk"] = "$root\SigmaAgents Lite.cmd"
        $links["$menu\SigmaAgents\Ghostty.lnk"] = "$root\resources\ghostty\bin\ghostty.exe"
        $paths = @{
            service = '../sigmaagents-v9.8.7-x64.exe'; rune = 'opencode-desktop.exe'; runtime = 'node.exe'
            library = 'opencode-desktop.dll'; adapter = 'sigma-windows.exe'; launcher = 'managed.mjs'; entry = 'sigma-lite.mjs'
        }
        foreach ($key in $paths.Keys) {
            $path = if ($key -eq 'service') { "$root\resources\sigmaagents-v9.8.7-x64.exe" } else { "$lite\$($paths[$key])" }
            $bytes = [Text.Encoding]::ASCII.GetBytes("synthetic $key")
            if ($key -eq 'service') {
                $bytes = [byte[]]::new(131089)
                $bytes[65536] = 17
                $bytes[-1] = 42
            }
            $members[$key] = $path
            $files[$path] = $bytes
            $receipt[$key] = @{ path = $paths[$key]; sha256 = Get-FixtureHash $bytes }
        }
        foreach ($key in 'init.js','plugin.toml','locales/en.json','locales/zh.json') {
            $path = "$lite\sigma-plm\$($key.Replace('/','\'))"
            $members[$key] = $path
            $files[$path] = [Text.Encoding]::ASCII.GetBytes("synthetic $key")
            $receipt.plugin[$key] = Get-FixtureHash $files[$path]
        }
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
        PackageBytes = $packageBytes
        Receipt = $receipt; ReceiptPath = "$lite\lite-build.json"; Raw = $null
        Files = $files; Members = $members; Unreadable = ''; Reparse = ''; Unexpected = 0
        Opens = 0; Closes = 0; ServiceReads = 0; LargestRead = 0; ReceiptBytes = 0
        Scans = 0; SecondScan = @(); Associated = $false; LookupAt = 0; ElevatedAt = 0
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
    if ($fx.Reads -eq $fx.LookupAt) { throw 'Lookup failed' }
    if ($fx.Reads -eq $fx.ElevatedAt) { $fx.Context.Elevated = $true }
    return $fx.Context
}
function Open-Package { return [IO.MemoryStream]::new($fx.PackageBytes, $false) }
function Read-Package { return $fx.Package }
function Show-Plan { $fx.Plans++ }
function Read-EmployeeFolders { return $fx.Folders }
function Test-ProductCommand { return $fx.Associated }
function Get-LocalProcesses {
    $fx.Scans++
    if ($fx.Scenario -eq 'inventory unavailable') { throw 'Inventory' }
    if ($fx.Scans -eq 2 -and $fx.SecondScan.Count) { return $fx.SecondScan }
    return $fx.Processes
}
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
    if ($fx.Reparse -and $Path.StartsWith($fx.Reparse)) { throw 'Redirected path' }
    return $fx.Present -and $Path.StartsWith("$($fx.Root)\") -and $Path -ne $fx.Missing
}
function Open-InstalledFile($Path) {
    if ($Path -eq $fx.Unreadable) { throw 'Access denied' }
    if ($Path -eq $fx.ReceiptPath -and $fx.Request.Layout -eq 'Paired') {
        $bytes = $fx.Raw
        if ($null -eq $bytes) { $bytes = [Text.Encoding]::UTF8.GetBytes(($fx.Receipt | ConvertTo-Json -Depth 4)) }
    } elseif ($fx.Files.ContainsKey($Path)) {
        $bytes = $fx.Files[$Path]
    } else {
        $fx.Unexpected++
        throw 'Unexpected file read'
    }
    $fx.Opens++
    $file = [pscustomobject]@{ Path = $Path; Data = [IO.MemoryStream]::new($bytes, $false) }
    $file | Add-Member ScriptMethod Read {
        param($Buffer, $Offset, $Count)
        $fx.LargestRead = [Math]::Max($fx.LargestRead, $Count)
        $n = $this.Data.Read($Buffer, $Offset, $Count)
        if ($this.Path -eq $fx.ReceiptPath) { $fx.ReceiptBytes += $n }
        if ($this.Path -eq $fx.Members.service -and $n) { $fx.ServiceReads++ }
        return $n
    }
    $file | Add-Member ScriptMethod Dispose { $this.Data.Dispose(); $fx.Closes++ }
    return $file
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
    if ($fx.Scenario -eq 'unknown exit') { return @{ Completed = $true; ExitCode = $null } }
    if ($fx.Scenario -eq 'lost after start') { throw 'Lost' }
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
    if ($fx.Scenario -eq 'stale') { $snapshot.Result = Get-ResultBase 'abcdef1234567890abcdef1234567890' }
    return Read-Completion $Request $snapshot
}
function Close-InstallTask($Request, $Task, $Uncertain) {
    if ($Task -ne 'owned') { throw 'Foreign task' }
    if ($Uncertain) { $fx.Trace += 'disable '; return }
    $fx.Trace += 'remove '
    if ($fx.Scenario -eq 'cleanup') { throw 'Cleanup' }
}
function Remove-RequestClaim { $fx.Trace += 'release ' }

function Check-Run($Label, $Code, $Launches, $Trace = 'claim register run remove release ', $Previous = 0) {
    $output = @(Invoke-Deployment $fx.Request $false { $true } 3>&1)
    if ($Code -eq 28) {
        Expect $output.Count 2 "$Label warning and result"
        Expect $output[0].Message $Outcomes[$Previous] "$Label preceding guidance"
    } else {
        Expect $output.Count 1 "$Label single result"
    }
    Expect $output[-1] $Code $Label
    Expect $fx.Launches $Launches "$Label launch count"
    Expect $fx.Trace $Trace "$Label lifecycle"
    Expect $fx.Unexpected 0 "$Label fixed file paths"
    Expect $fx.Closes $fx.Opens "$Label closed streams"
    Expect ($fx.LargestRead -le 65536) $true "$Label bounded reads"
    if ($Code -eq 20) { Expect ($Outcomes[$Code] -match 'before installation.*rerun') $true "$Label pre-install guidance" }
    if ($Code -eq 25) { Expect ($Outcomes[$Code] -match 'verification incomplete.*inspect.*before') $true "$Label inspect guidance" }
    if ($Code -eq 24) { Expect ($Outcomes[$Code] -match 'installer.*error.*inspect') $true "$Label installer guidance" }
    if ($Code -eq 28) { Expect ($Outcomes[$Code] -match 'cleanup.*preceding.*run ID') $true "$Label cleanup guidance" }
    if ($Code -in 23,34) { Expect ($Outcomes[$Code] -match 'inspect') $true "$Label inspection guidance" }
    if ($Code -in 26,27) { Expect ($Outcomes[$Code] -match 'unknown.*do not retry.*run ID') $true "$Label recovery guidance" }
    if ($Code -ne 20) { Expect ($Outcomes[$Code] -match 'rerun') $false "$Label no rerun" }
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
    Expect $fx.Reads 5 'identity before and after inspection'
    Expect $fx.Scans 3 'two pre-launch scans and one installed inventory'
    Expect $fx.Request.Session 7 'explicit session'
    Expect $fx.Action '/S' 'only silent argument'
    Expect $fx.Path $fx.Request.Path 'literal installer path'
    $opens = if ($layout -eq 'Paired') { 12 } else { 0 }
    Expect $fx.Opens $opens "$layout fresh receipt and members"
    if ($layout -eq 'Paired') { Expect ($fx.ServiceReads -ge 3) $true 'multi-buffer service' }
    $fx.Trace = ''
    Check-Run "$layout repeat" 10 1
    Expect $fx.Opens (2 * $opens) "$layout independently rechecked"
    $fx.Trace = ''
    $fx.Links["$($fx.Folders.Programs)\SigmaAgents.lnk"] = 'D:\Wrong.exe'
    Check-Run "$layout damaged link" 23 1
}

# Run the same corruption through the repeat and fresh paths. Never use receipt data to select a fixture file.
foreach ($existing in $true,$false) {
    $code = if ($existing) { 23 } else { 34 }
    $starts = if ($existing) { 0 } else { 1 }
    foreach ($case in 'missing receipt','unreadable','reparse','malformed','invalid UTF8','oversized','array','duplicate',
        'trailing comma','missing version','wrong version','missing appID','wrong appID','missing target','wrong target',
        'invalid digest','digest array','wrong digest','missing component','missing path','absolute','sibling','wrong case',
        'traversal','plugin key','extra key','plugin digest','plugin reparse','plugin unreadable') {
        $fx = New-Fixture Paired
        $fx.Present = $existing
        $json = $fx.Receipt | ConvertTo-Json -Depth 4 -Compress
        switch ($case) {
            'missing receipt' { $fx.Missing = $fx.ReceiptPath }
            'unreadable' { $fx.Unreadable = $fx.ReceiptPath }
            'reparse' { $fx.Reparse = $fx.ReceiptPath }
            'malformed' { $fx.Raw = [Text.Encoding]::UTF8.GetBytes('{"bad":') }
            'invalid UTF8' { $fx.Raw = [byte[]]@(255,254,253) }
            'oversized' { $fx.Raw = [Text.Encoding]::UTF8.GetBytes($json.PadRight(32768)) }
            'array' { $fx.Raw = [Text.Encoding]::UTF8.GetBytes("[$json]") }
            'duplicate' { $fx.Raw = [Text.Encoding]::UTF8.GetBytes('{"version":"9.8.7",' + $json.Substring(1)) }
            'trailing comma' { $fx.Raw = [Text.Encoding]::UTF8.GetBytes($json.Substring(0, $json.Length - 1) + ',}') }
            'missing version' { $fx.Receipt.Remove('version') }
            'wrong version' { $fx.Receipt.version = '9.8.6' }
            'missing appID' { $fx.Receipt.Remove('appID') }
            'wrong appID' { $fx.Receipt.appID = 'ai.opencode.Desktop' }
            'missing target' { $fx.Receipt.Remove('target') }
            'wrong target' { $fx.Receipt.target = 'win32-arm64' }
            'invalid digest' { $fx.Receipt.adapter.sha256 = 'g' * 64 }
            'digest array' { $fx.Receipt.runtime.sha256 = @($fx.Receipt.runtime.sha256) }
            'wrong digest' { $fx.Receipt.rune.sha256 = 'a' * 64 }
            'missing component' { $fx.Receipt.Remove('entry') }
            'missing path' { $fx.Receipt.service.Remove('path') }
            'absolute' { $fx.Receipt.runtime.path = 'C:\Other\node.exe' }
            'sibling' { $fx.Receipt.service.path = '../sigmaagents-v9.8.6-x64.exe' }
            'wrong case' { $fx.Receipt.library.path = 'OpenCode-desktop.dll' }
            'traversal' { $fx.Receipt.launcher.path = '../sigma-lite/managed.mjs' }
            'plugin key' { $fx.Receipt.plugin.Remove('init.js'); $fx.Receipt.plugin['../init.js'] = 'a' * 64 }
            'extra key' { $fx.Receipt.plugin['../../other'] = 'b' * 64 }
            'plugin digest' { $fx.Receipt.plugin['plugin.toml'] = 'abc' }
            'plugin reparse' { $fx.Reparse = "$($fx.Root)\resources\sigma-lite\sigma-plm\locales" }
            'plugin unreadable' { $fx.Unreadable = $fx.Members['locales/zh.json'] }
        }
        Check-Run "receipt $case existing=$existing" $code $starts
        if ($case -eq 'oversized') { Expect ($fx.ReceiptBytes -le 16385) $true 'receipt cap plus one byte' }
    }
    foreach ($key in 'service','rune','runtime','library','adapter','launcher','entry','init.js','plugin.toml','locales/en.json','locales/zh.json') {
        foreach ($fault in 'missing','changed','substituted','invalid digest') {
            $fx = New-Fixture Paired
            $fx.Present = $existing
            $path = $fx.Members[$key]
            if ($fault -eq 'missing') { $fx.Missing = $path }
            if ($fault -eq 'changed') { $fx.Files[$path][-1] = 0 }
            if ($fault -eq 'substituted') {
                if ($fx.Receipt.plugin.ContainsKey($key)) {
                    $fx.Receipt.plugin["../$key"] = $fx.Receipt.plugin[$key]
                    $fx.Receipt.plugin.Remove($key)
                } else { $fx.Receipt[$key].path = 'other.exe' }
            }
            if ($fault -eq 'invalid digest') {
                if ($fx.Receipt.plugin.ContainsKey($key)) { $fx.Receipt.plugin[$key] = 'f' * 63 }
                else { $fx.Receipt[$key].sha256 = 'f' * 63 }
            }
            Check-Run "$fault $key existing=$existing" $code $starts
        }
    }
}
$fx = New-Fixture Paired
$fx.Raw = [Text.Encoding]::UTF8.GetBytes(($fx.Receipt | ConvertTo-Json -Depth 4).PadRight(16384))
Check-Run 'receipt exactly at limit' 0 1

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
foreach ($case in 'switch','lookup','elevated','during verification') {
    $fx = New-Fixture Paired
    switch ($case) {
        'switch' { $fx.SwitchAt = 4 }
        'lookup' { $fx.LookupAt = 4 }
        'elevated' { $fx.ElevatedAt = 4 }
        'during verification' { $fx.SwitchAt = 5 }
    }
    Check-Run "after exit $case" 25 1
    if ($case -eq 'during verification') {
        Expect $fx.Opens 12 'verified before final session check'
        Expect $fx.Reads 5 'final context read'
    } else {
        Expect $fx.Scans 2 'no post-install inventory without identity'
        Expect $fx.Reads 4 'first post-exit context read'
    }
}
$fx = New-Fixture Paired
$fx.Present = $true
$fx.SwitchAt = 2
Check-Run 'switch during repeat verification' 20 0
$fx = New-Fixture Paired
$fx.SwitchAt = 4
$fx.Scenario = 'cleanup'
Check-Run 'cleanup after lost session' 28 1 'claim register run remove ' 25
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
    $fx.Processes = @(@{ Name = $app; ExecutablePath = "$($fx.Root)\$app" })
    Check-Run "busy $app" 22 0
}
foreach ($app in 'Update.exe','installer.exe','ghostty.exe') {
    foreach ($case in 'unrelated','bundled','updater','CLI','association','missing','relative','contradiction','prefix','fallback','second scan') {
        $fx = New-Fixture Paired
        $other = "$($fx.Folders.Apps)\Another Product\$app"
        $path = switch ($case) {
            'unrelated' { $other }
            'bundled' { "$($fx.Root)\resources\ghostty\bin\$app" }
            'updater' { "C:\Local\@OpenCodeDesktop-UPDATER\pending\$app" }
            'CLI' { "D:\Data\AI.OpenCode.Desktop\CLI\9.8.7\$app" }
            'association' { $fx.Associated = $true; $other }
            'missing' { $null }
            'relative' { "..\Other\$app" }
            'contradiction' { 'C:\Other\different.exe' }
            'prefix' { "$($fx.Root.ToUpperInvariant())-backup\$app" }
            'fallback' { "C:\Local\Programs\@opencodedesktop-old\$app" }
            'second scan' { "$($fx.Root)\$app" }
        }
        $row = @{ Name = $app.ToUpperInvariant(); ExecutablePath = $path }
        if ($case -eq 'second scan') { $fx.SecondScan = @($row) } else { $fx.Processes = @($row) }
        if ($case -eq 'unrelated') { Check-Run "$case $app" 0 1; continue }
        Check-Run "$case $app" 22 0
        if ($case -eq 'second scan') { Expect $fx.Scans 2 'second pre-launch scan' }
    }
}
foreach ($app in 'SigmaAgents.exe','OpenCode.exe','OpenCode2.exe','opencode-cli.exe','sigma-windows.exe','sigmaagents-v9.8.7-x64.exe') {
    $fx = New-Fixture FullOnly
    $fx.Processes = @(@{ Name = $app; ExecutablePath = "C:\Elsewhere\$app" })
    Check-Run "fallback or conflicting name $app" 22 0
}
$fx = New-Fixture Paired
$fx.Processes = @(@{ Name = 'node.exe'; ExecutablePath = 'D:\Tools\node.exe' })
$fx.Associated = $true
Check-Run 'external runtime with Lite script association' 22 0
$fx = New-Fixture Paired
$fx.Scenario = 'inventory unavailable'
Check-Run 'inventory unavailable' 22 0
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
$fx.PackageBytes[0] = 0
Check-Run 'last digest changed' 21 0
$fx = New-Fixture FullOnly
$fx.Exit = 5
Check-Run 'installer error' 24 1
foreach ($case in 'unknown exit','lost after start','stale') {
    $fx = New-Fixture Paired
    $fx.Scenario = $case
    Check-Run $case 27 1 'claim register run disable '
}
foreach ($case in 'changed','machine','timeout','lost','no result','unsafe claim','denied','concurrent','cleanup') {
    $fx = New-Fixture Paired
    $fx.Scenario = $case
    switch ($case) {
        'changed' { Check-Run $case 21 0 }
        'machine' { Check-Run $case 23 0 }
        'timeout' { Check-Run $case 26 1 'claim register run disable ' }
        'lost' { Check-Run $case 27 0 'claim register run disable ' }
        'no result' { Check-Run $case 27 0 'claim register run disable ' }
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
