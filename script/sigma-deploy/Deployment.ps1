# Decisions shared by the operator, limited worker and offline fixtures.
$Outcomes = @{
    0  = 'Installed and verified. Ready for employee launch.'
    10 = 'Already installed and verified. Nothing changed.'
    11 = 'Preview only. No task or installation requested.'
    12 = 'Cancelled before handoff.'
    20 = 'Session check failed before installation. Confirm one active session for the selected employee before a manual rerun.'
    21 = 'Trust check failed. Check the protected kit, package, version, layout, approval and policy.'
    22 = 'Busy. Ask the employee and IT to coordinate a quiet window.'
    23 = 'Conflict or incomplete installation. Have IT inspect registration, paths and layout.'
    24 = 'Installer returned an error. Inspect the employee installation before any further action.'
    25 = 'NSIS exited successfully. Verification incomplete. Have IT inspect the employee installation before any further action.'
    26 = 'Timeout. Completion unknown. Do not retry. Follow run ID recovery.'
    27 = 'Completion unknown. Do not retry. Follow run ID recovery.'
    28 = 'Cleanup incomplete. Check the preceding outcome and follow run ID recovery.'
    29 = 'Handoff unavailable. Check local administrator rights and Task Scheduler policy.'
    30 = 'Another request or unresolved run exists. Check its run ID before proceeding.'
    31 = 'Verification failed for employee installation or uninstall registration.'
    32 = 'Verification failed for Full product, version or x64 files.'
    33 = 'Verification failed for the employee Full Start shortcut.'
    34 = 'Lite verification failed. Have IT inspect the receipt, launcher, service, native files and plugin before any further action.'
    35 = 'Verification failed for the employee Lite Start shortcut.'
    36 = 'Verification failed for bundled Ghostty files or Start shortcut.'
    37 = 'Verification failed for mixed layouts or conflicting paths.'
}

function Select-EmployeeSession($Sid, $Sessions) {
    $found = @($Sessions | Where-Object { $_.Sid -eq $Sid })
    if ($found.Count -ne 1 -or !$found[0].Active -or $found[0].Id -le 0) { throw 'Session' }
    return $found[0].Id
}

function Assert-Employee($Request, $Context) {
    if ($Context.Sid -ne $Request.Sid -or $Context.Elevated -isnot [bool] -or $Context.Elevated -or
        $Context.Id -ne $Request.Session -or $Context.Id -le 0 -or
        !$Context.Active -or $Context.SessionSid -ne $Request.Sid) { throw 'Session' }
}

function Assert-Release($Request, $Package) {
    if ($Request.Hash -notmatch '\A[0-9a-f]{64}\z' -or
        $Request.Version -cnotmatch '\A[1-9][0-9]{0,4}(\.(0|[1-9][0-9]{0,4})){2}\z' -or
        $Request.Layout -notin 'FullOnly','Paired' -or
        $Package.Hash -ne $Request.Hash -or $Package.Layout -ne $Request.Layout -or
        $Package.Product -cne 'SigmaAgents' -or $Package.Version -cne $Request.Version) { throw 'Trust' }

    # Require separate authorization even when the bootstrap metadata matches.
    $approval = "SigmaAgents NSIS x64 $($Request.Version) $($Request.Layout) $($Request.Hash)"
    if ($Package.Signature -eq 'Valid' -and $Package.Record -eq "$approval Signed") { return }
    if ($Package.Signature -eq 'NotSigned' -and $Package.Record -eq "$approval UnsignedApproved") { return }
    throw 'Trust'
}

function Get-StreamDigest($Stream) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        $buffer = [byte[]]::new(65536)
        while (($count = $Stream.Read($buffer, 0, $buffer.Length)) -gt 0) {
            $null = $sha.TransformBlock($buffer, 0, $count, $buffer, 0)
        }
        $null = $sha.TransformFinalBlock($buffer, 0, 0)
        return [BitConverter]::ToString($sha.Hash).Replace('-', '').ToLowerInvariant()
    } finally { $sha.Dispose() }
}

# Both reviewed builder layouts use a non-solid deflate header. Read that
# bounded block as data only. The PE machine identifies the bootstrap alone.
function Get-NsisLayout($Stream) {
    $Stream.Position = 0
    $reader = [IO.BinaryReader]::new($Stream, [Text.Encoding]::ASCII, $true)
    try { $prefix = $reader.ReadBytes(1048576) }
    finally { $reader.Dispose() }
    $at = [Text.Encoding]::ASCII.GetString($prefix).IndexOf('NullsoftInst', [StringComparison]::Ordinal)
    if ($at -lt 8 -or [BitConverter]::ToInt32($prefix, $at - 4) -ne 0xDEADBEEF) { throw 'NSIS' }
    $size = [BitConverter]::ToInt32($prefix, $at + 12)
    $block = [BitConverter]::ToInt32($prefix, $at + 20)
    if ($size -le 0 -or $size -gt 1048576 -or $block -ge 0) { throw 'Header' }
    $compressed = [IO.MemoryStream]::new($prefix, ($at + 24), ($block -band 0x7fffffff), $false)
    $inflate = [IO.Compression.DeflateStream]::new($compressed, [IO.Compression.CompressionMode]::Decompress)
    $reader = [IO.BinaryReader]::new($inflate)
    try { $bytes = $reader.ReadBytes($size + 1) }
    finally { $reader.Dispose() }
    if ($bytes.Length -ne $size) { throw 'Header' }
    $header = [Text.Encoding]::Unicode.GetString($bytes)
    foreach ($marker in 'ai.opencode.desktop','\SigmaAgents.exe','\SigmaAgents.lnk','\app-64.7z',
        'Software\d074f30d-5f88-5885-b075-be1348cc7676','Uninstall\d074f30d-5f88-5885-b075-be1348cc7676') {
        if (!$header.Contains($marker)) { throw 'Product' }
    }
    if ($header.Contains('app-32.7z') -or $header.Contains('app-arm64.7z')) { throw 'Architecture' }
    $paired = @('SigmaAgents Lite.cmd','SigmaAgents Lite.lnk','resources\ghostty\bin\ghostty.exe','SigmaAgents\Ghostty.lnk')
    $found = @($paired | Where-Object { $header.Contains($_) })
    if (!$found.Count) { return 'FullOnly' }
    if ($found.Count -eq $paired.Count) { return 'Paired' }
    throw 'Mixed'
}

function Get-InstallationIssue($Request, $State) {
    if ($State.Conflict) { return 37 }
    if (!$State.Registered) { return 31 }
    if (!$State.Full) { return 32 }
    if (!$State.FullLink) { return 33 }
    if ($Request.Layout -eq 'FullOnly') {
        if ($State.PairedFiles) { return 37 }
        return 0
    }
    if (!$State.Lite) { return 34 }
    if (!$State.LiteLink) { return 35 }
    if (!$State.Ghostty) { return 36 }
    return 0
}

function Invoke-EmployeeInstall($Request) {
    $failure = 20
    $stream = $null
    try {
        Assert-Employee $Request (Get-EmployeeContext)
        $failure = 21
        $stream = Open-Package $Request
        Assert-Release $Request (Read-Package $Request $stream)
        $failure = 23
        $state = Read-Installation $Request
        if ($state.Busy) { return 22 }
        if ($state.Conflict) { return 23 }
        if ($state.Present) {
            if ((Get-InstallationIssue $Request $state) -ne 0) { return 23 }
            $failure = 20
            Assert-Employee $Request (Get-EmployeeContext)
            return 10
        }

        # Keep the same deny-write/delete handle open through process creation.
        $failure = 21
        $stream.Position = 0
        if ((Get-StreamDigest $stream) -ne $Request.Hash) { return 21 }
        $failure = 20
        Assert-Employee $Request (Get-EmployeeContext)
        $failure = 23
        $last = Read-Installation $Request
        if ($last.Busy) { return 22 }
        if ($last.Conflict -or $last.Present -or $last.Root -ne $state.Root) { return 23 }
        $failure = 20
        Assert-Employee $Request (Get-EmployeeContext)
        $failure = 29
        Assert-LiveRequest $Request
        $failure = 27
        $result = Start-Package $Request.Path '/S'
        if ($result.Completed -isnot [bool]) { return 27 }
        if (!$result.Completed) { return 26 }
        if ($result.ExitCode -isnot [int]) { return 27 }
        if ($result.ExitCode -ne 0) { return 24 }

        # NSIS completed. An identity failure now needs inspection, never rerun advice.
        $failure = 25
        Assert-Employee $Request (Get-EmployeeContext)
        $after = Read-Installation $Request
        Assert-Employee $Request (Get-EmployeeContext)
        if ($after.Root -ne $state.Root) { return 37 }
        return Get-InstallationIssue $Request $after
    } catch {
        return $failure
    } finally {
        if ($null -ne $stream) { $stream.Dispose() }
    }
}

# Reserve a run-specific range of positive process exit codes. A generic exit 0
# (or a PowerShell load error) cannot be interpreted as verified installation.
function Get-ResultBase($RunId) {
    return 0x10000000 + 64 * [Convert]::ToInt32($RunId.Substring(0, 6), 16)
}

function Read-Completion($Request, $Snapshot) {
    if ($Snapshot.Name -ne "SigmaAgents-$($Request.RunId)" -or !$Snapshot.Finished) { return }
    $code = [long]$Snapshot.Result - (Get-ResultBase $Request.RunId)
    if ($code -in 0,10,20,21,22,23,24,25,26,27,29,31,32,33,34,35,36,37) { return [int]$code }
}

function Invoke-Deployment($Request, $Preview, $ConfirmAction) {
    $code = 20
    $claim = $null
    $task = $null
    $uncertain = $false
    try {
        $Request.Session = Select-EmployeeSession $Request.Sid (Get-InteractiveSessions)
        $code = 21
        $stream = Open-Package $Request
        try {
            $package = Read-Package $Request $stream
            Assert-Release $Request $package
        } finally { $stream.Dispose() }
        Show-Plan $Request $package.Signature
        if ($Preview) { return 11 }
        if (!(& $ConfirmAction)) { return 12 }

        $code = 20
        if ((Select-EmployeeSession $Request.Sid (Get-InteractiveSessions)) -ne $Request.Session) { return 20 }
        $code = 30
        $claim = New-RequestClaim $Request
        $code = 21
        Write-RequestClaim $Request $claim
        $code = 29
        $task = New-InstallTask $Request
        $uncertain = $true
        $code = 27
        $completion = Wait-InstallTask $Request $task
        if ($completion -is [int]) { $code = $completion }
        $uncertain = $code -in 26,27
    } catch {
        # Report only local, fixed diagnostics. Do not echo paths, account data or exceptions.
    } finally {
        if ($null -ne $claim) {
            try {
                if ($null -ne $task) { Close-InstallTask $Request $task $uncertain }
                if (!$uncertain) { Remove-RequestClaim $Request $claim }
            } catch {
                Write-Warning $Outcomes[$code]
                $code = 28
            } finally {
                $claim.Dispose()
            }
        }
    }
    return $code
}

function Test-EmployeeLink($Path, $Target, $Sid) {
    if (!(Test-LocalItem $Path) -or (Get-FileOwner $Path) -ne $Sid) {
        return $false
    }
    $link = Read-Link $Path
    return $link.TargetPath -eq $Target -and !$link.Arguments
}

function Read-LiteReceipt($Path) {
    if (!(Test-Payload $Path)) { throw 'Receipt' }
    $stream = Open-InstalledFile $Path
    try {
        # One byte past the limit distinguishes a full receipt from a truncated read.
        $buffer = [byte[]]::new(16385)
        $size = 0
        while (($n = $stream.Read($buffer, $size, ($buffer.Length - $size))) -gt 0) {
            $size += $n
            if ($size -eq $buffer.Length) { throw 'Receipt size' }
        }
        $text = [Text.UTF8Encoding]::new($false, $true).GetString($buffer, 0, $size)
    } finally { $stream.Dispose() }

    # ConvertFrom-Json accepts extensions on some engines. The staging writer emits
    # only literal ASCII strings and objects one level deep. Exclude arrays, comments,
    # escapes, trailing commas and coercible non-string values before decoding.
    $word = '"[a-zA-Z0-9./_-]+"[ \t\r\n]*'
    $key = $word + ':[ \t\r\n]*'
    $pair = $key + $word
    $object = '\{[ \t\r\n]*' + $pair + '(?:,[ \t\r\n]*' + $pair + ')*\}[ \t\r\n]*'
    $field = $key + '(?:' + $word + '|' + $object + ')'
    if ($text -cnotmatch ('\A[ \t\r\n]*\{[ \t\r\n]*' + $field + '(?:,[ \t\r\n]*' + $field + ')*\}[ \t\r\n]*\z')) {
        throw 'Receipt syntax'
    }
    # Count keys before JSON conversion can collapse duplicates. Each required key is
    # checked below (metadata, components with path/hash, plugin with four entries).
    if ([regex]::Matches($text, ':').Count -ne (3 + 7 * 3 + 1 + 4)) { throw 'Receipt fields' }
    return ConvertFrom-Json -InputObject $text
}

function Test-LiteBuild($Resources, $Version) {
    $lite = "$Resources\sigma-lite"
    $receipt = Read-LiteReceipt "$lite\lite-build.json"
    $service = "sigmaagents-v$Version-x64.exe"
    $components = [ordered]@{
        service = "../$service"
        rune = 'opencode-desktop.exe'
        runtime = 'node.exe'
        library = 'opencode-desktop.dll'
        adapter = 'sigma-windows.exe'
        launcher = 'managed.mjs'
        entry = 'sigma-lite.mjs'
    }
    foreach ($key in @('version','appID','target','plugin') + $components.Keys) {
        if ($receipt.PSObject.Properties[$key].Name -cne $key) { return $false }
    }
    if ($receipt.version -cne $Version -or $receipt.appID -cne 'ai.opencode.desktop' -or
        $receipt.target -cne 'win32-x64') { return $false }

    # Only constants select files. The service is a sibling. Never resolve ".." from input.
    $files = [ordered]@{}
    foreach ($key in $components.Keys) {
        $member = $receipt.$key
        if ($member.PSObject.Properties['path'].Name -cne 'path' -or
            $member.PSObject.Properties['sha256'].Name -cne 'sha256' -or $member.path -cne $components[$key]) { return $false }
        $path = if ($key -eq 'service') { "$Resources\$service" } else { "$lite\$($components[$key])" }
        $files[$path] = $member.sha256
    }
    foreach ($key in 'init.js','plugin.toml','locales/en.json','locales/zh.json') {
        if ($receipt.plugin.PSObject.Properties[$key].Name -cne $key) { return $false }
        $files["$lite\sigma-plm\$($key.Replace('/','\'))"] = $receipt.plugin.$key
    }
    foreach ($path in $files.Keys) {
        if ($files[$path] -cnotmatch '\A[0-9a-f]{64}\z') { return $false }
        if (!(Test-Payload $path -Native:($path -match '\.(exe|dll)$'))) { return $false }
        $stream = Open-InstalledFile $path
        try {
            if ((Get-StreamDigest $stream) -cne $files[$path]) { return $false }
        } finally { $stream.Dispose() }
    }
    return $true
}

function Test-Busy($Root, $Fallback) {
    try {
        if (Test-ProductCommand) { return $true }
        foreach ($process in (Get-LocalProcesses)) {
            $name = $process.Name
            $path = $process.ExecutablePath
            # NSIS falls back to the Full image name regardless of its location.
            if (!$name -or $name -match '^(SigmaAgents.*|OpenCode(?:2)?(?:-.*)?|sigma-windows|Uninstall SigmaAgents)\.exe$') {
                return $true
            }
            if ($path) {
                # The builder checks a raw prefix (even @opencodedesktop-backup).
                # Known-folder creation can fall back to LocalAppData\Programs.
                foreach ($prefix in $Root,$Fallback) {
                    if ($prefix -and ($path.StartsWith($prefix, [StringComparison]::CurrentCultureIgnoreCase) -or
                        $path.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase))) { return $true }
                }
                if ($path -match '[\\/](@opencodedesktop(?:-updater)?|ai\.opencode\.desktop|sigma-lite)[\\/]' -or
                    $path -match '[\\/](SigmaAgents|OpenCode|sigma-windows|Uninstall SigmaAgents)') { return $true }
            }

            # A generic image alone is ambiguous. Only clear it with a consistent,
            # absolute Windows path. Missing paths are common for unrelated system processes.
            if ($name -notmatch '^(Update|installer|ghostty|node|OpenConsole)\.exe$') { continue }
            if (!$path -or $path -notmatch '\A[A-Za-z]:\\[^\\]' -or
                $path.Substring(3) -match '[:/*?"<>|%\x00-\x1f]|[. ]\\|\\\\' -or
                !$path.EndsWith("\$name", [StringComparison]::OrdinalIgnoreCase)) { return $true }
        }
    } catch { return $true }
    return $false
}

function Read-Installation($Request) {
    # electron-builder UUIDv5 for ai.opencode.desktop, also used by stock OpenCode.
    $id = 'd074f30d-5f88-5885-b075-be1348cc7676'
    $dev = 'b82a3793-6cb8-5d2a-9ed8-4e6f2297ac4b'
    $reg = Read-Registration CurrentUser Registry64 $id
    $conflict = $false
    foreach ($view in 'Registry64','Registry32') {
        foreach ($keys in @(
            Read-Registration LocalMachine $view $id
            Read-Registration LocalMachine $view $dev
            Read-Registration CurrentUser $view $dev
        )) {
            if ($keys.HasInstall -or $keys.HasUninstall) { $conflict = $true }
        }
    }
    # HKCU\Software may be shared across views. A second different record is unsafe.
    $other = Read-Registration CurrentUser Registry32 $id
    if (($other.HasInstall -or $other.HasUninstall) -and
        ($other | ConvertTo-Json -Compress) -cne ($reg | ConvertTo-Json -Compress)) { $conflict = $true }

    $folders = Read-EmployeeFolders
    $programs = $folders.Programs
    $desktop = $folders.Desktop
    $local = $folders.Local
    $default = "$($folders.Apps)\@opencodedesktop"
    $fallback = "$local\Programs\@opencodedesktop"
    $root = if ($reg.InstallLocation) { $reg.InstallLocation } else { $default }
    $fullLink = "$programs\SigmaAgents.lnk"
    $liteLink = "$programs\SigmaAgents Lite.lnk"
    $ghostLink = "$programs\SigmaAgents\Ghostty.lnk"
    $busy = Test-Busy $root $fallback
    if ($root -ne $default -and (Test-LocalItem $default)) { $conflict = $true }
    if ($root -ne $fallback -and (Test-LocalItem $fallback)) { $conflict = $true }
    if ((Test-LocalItem "$root\OpenCode.exe") -or (Test-LocalItem "$programs\OpenCode.lnk")) { $conflict = $true }

    $present = $reg.HasInstall -or $reg.HasUninstall -or (Test-LocalItem $root)
    $state = @{ Root = $root; Busy = $busy; Conflict = $conflict; Present = $present; Registered = $false }
    if (!$present) {
        foreach ($path in $fullLink,$liteLink,$ghostLink,"$desktop\SigmaAgents.lnk","$local\@opencodedesktop-updater") {
            if (Test-LocalItem $path) { $state.Conflict = $true }
        }
        return $state
    }
    $exe = "$root\SigmaAgents.exe"
    $uninstall = "$root\Uninstall SigmaAgents.exe"
    $command = '"{0}" /currentuser' -f $uninstall
    $version = $Request.Version
    $state.Registered = $reg.HasInstall -and $reg.HasUninstall -and $reg.InstallLocation -eq $root -and $reg.ShortcutName -ceq 'SigmaAgents' -and !$reg.MenuDirectory -and
        $reg.DisplayName -ceq "SigmaAgents $version" -and $reg.DisplayVersion -ceq $version -and
        $reg.DisplayIcon -eq "$exe,0" -and $reg.UninstallString -eq $command -and
        $reg.QuietUninstallString -eq "$command /S" -and (Test-Payload $uninstall)
    if (!$state.Registered) { return $state }

    $resources = "$root\resources"
    $state.Full = (Test-Payload $exe -Native) -and (Test-Payload "$resources\app.asar") -and
        (Get-FileOwner $exe) -eq $Request.Sid
    if ($state.Full) {
        $info = Read-Version $exe
        $state.Full = $info.ProductName -ceq 'SigmaAgents' -and $info.ProductVersion -in $version,"$version.0" -and
            $info.FileVersion -in $version,"$version.0"
    }
    $state.FullLink = Test-EmployeeLink $fullLink $exe $Request.Sid
    $cmd = "$root\SigmaAgents Lite.cmd"
    $lite = "$resources\sigma-lite"
    $ghost = "$resources\ghostty"
    $service = "$resources\sigmaagents-v$version-x64.exe"
    if ($Request.Layout -eq 'FullOnly') {
        $state.Full = $state.Full -and (Test-Payload "$resources\opencode-cli.exe" -Native)
        $state.PairedFiles = (Test-LocalItem $cmd) -or (Test-LocalItem $lite) -or (Test-LocalItem $ghost) -or
            (Test-LocalItem $liteLink) -or (Test-LocalItem $ghostLink) -or (Test-LocalItem $service)
        return $state
    }

    try {
        $state.Lite = (Test-Payload $cmd) -and (Test-Payload "$resources\opencode-native.exe" -Native) -and
            (Test-LiteBuild $resources $version)
        if ($state.Lite) {
            $info = Read-Version "$lite\opencode-desktop.dll"
            $state.Lite = $info.ProductName -ceq 'SigmaAgents Lite' -and $info.ProductVersion -in $version,"$version.0"
        }
    } catch { $state.Lite = $false }
    $state.LiteLink = Test-EmployeeLink $liteLink $cmd $Request.Sid
    $state.Ghostty = (Test-Payload "$ghost\bin\ghostty.exe" -Native) -and
        (Test-Payload "$ghost\bin\OpenConsole.exe" -Native) -and (Test-Payload "$ghost\bin\conpty.dll" -Native) -and
        (Test-Payload "$ghost\ghostty-build.json") -and (Test-EmployeeLink $ghostLink "$ghost\bin\ghostty.exe" $Request.Sid)
    if (Test-LocalItem "$resources\opencode-cli.exe") { $state.Conflict = $true }
    return $state
}
