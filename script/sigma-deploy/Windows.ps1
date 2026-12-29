function Initialize-Windows {
    if (![Environment]::Is64BitProcess -or $PSVersionTable.PSEdition -ne 'Desktop' -or
        (Get-CimInstance Win32_Processor | Select-Object -First 1).Architecture -ne 9) { throw 'Platform' }

    # Windows PowerShell has no built-in WTS cmdlet. Query only the local server.
    if ('SigmaSession' -as [type]) { return }
    Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class SigmaSession {
    [StructLayout(LayoutKind.Sequential)]
    struct Entry { public int Id; public IntPtr Station; public int State; }

    [DllImport("wtsapi32.dll", SetLastError=true)]
    static extern bool WTSEnumerateSessionsW(IntPtr server, int reserved, int version, out IntPtr data, out int count);
    [DllImport("wtsapi32.dll", SetLastError=true)]
    static extern bool WTSQuerySessionInformationW(IntPtr server, int id, int kind, out IntPtr data, out int size);
    [DllImport("wtsapi32.dll")]
    static extern void WTSFreeMemory(IntPtr data);
    [DllImport("shell32.dll")]
    static extern int SHGetKnownFolderPath(ref Guid id, uint flags, IntPtr token, out IntPtr path);

    public static int[] Ids() {
        IntPtr data;
        int count;
        if (!WTSEnumerateSessionsW(IntPtr.Zero, 0, 1, out data, out count)) throw new Win32Exception();
        try {
            var ids = new List<int>();
            for (int n = 0; n < count; n++) {
                var p = IntPtr.Add(data, n * Marshal.SizeOf(typeof(Entry)));
                var session = (Entry)Marshal.PtrToStructure(p, typeof(Entry));
                if (session.Id > 0 && session.State <= 5) ids.Add(session.Id);
            }
            return ids.ToArray();
        } finally { WTSFreeMemory(data); }
    }

    public static string Query(int id, int kind) {
        IntPtr data;
        int size;
        if (!WTSQuerySessionInformationW(IntPtr.Zero, id, kind, out data, out size)) throw new Win32Exception();
        try {
            if (kind == 8) return Marshal.ReadInt32(data).ToString();
            return Marshal.PtrToStringUni(data);
        } finally { WTSFreeMemory(data); }
    }

    public static string ProgramsRoot() {
        var id = new Guid("5CD7AEE2-2219-4A67-B85D-6C9CE15660CB");
        IntPtr path;
        int hr = SHGetKnownFolderPath(ref id, 0x4000, IntPtr.Zero, out path); // DONT_VERIFY, never CREATE
        try {
            Marshal.ThrowExceptionForHR(hr);
            return Marshal.PtrToStringUni(path);
        } finally { Marshal.FreeCoTaskMem(path); }
    }
}
'@
}

function Resolve-Account($Name) {
    return [Security.Principal.NTAccount]::new($Name).Translate([Security.Principal.SecurityIdentifier]).Value
}

function Get-InteractiveSessions {
    foreach ($id in [SigmaSession]::Ids()) {
        $user = [SigmaSession]::Query($id, 5)
        if (!$user) { continue }
        $domain = [SigmaSession]::Query($id, 7)
        if (!$domain) { throw 'Domain' }
        @{ Sid = Resolve-Account "$domain\$user"; Id = $id; Active = [SigmaSession]::Query($id, 8) -eq '0' }
    }
}

function Get-EmployeeContext {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = [Security.Principal.WindowsPrincipal]::new($identity)
    $id = [Diagnostics.Process]::GetCurrentProcess().SessionId
    $domain = [SigmaSession]::Query($id, 7)
    $user = [SigmaSession]::Query($id, 5)
    if (!$domain -or !$user) { throw 'Session' }
    return @{
        Sid = $identity.User.Value
        Elevated = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
        Id = $id
        Active = [SigmaSession]::Query($id, 8) -eq '0'
        SessionSid = Resolve-Account "$domain\$user"
    }
}

function Open-Package($Request) {
    return [IO.File]::Open($Request.Path, 'Open', 'Read', 'Read')
}

function Open-InstalledFile($Path) {
    return [IO.File]::OpenRead($Path)
}

function Get-Machine($Stream) {
    $reader = [IO.BinaryReader]::new($Stream, [Text.Encoding]::ASCII, $true)
    try {
        $Stream.Position = 0
        if ($reader.ReadUInt16() -ne 0x5A4D) { throw 'MZ' }
        $Stream.Position = 60
        $Stream.Position = $reader.ReadUInt32()
        if ($reader.ReadUInt32() -ne 0x4550) { throw 'PE' }
        return $reader.ReadUInt16()
    } finally { $reader.Dispose() }
}

function Read-Package($Request, $Stream) {
    $hash = Get-StreamDigest $Stream
    if ($hash -ne $Request.Hash -or (Get-Machine $Stream) -ne 0x14c) { throw 'Package' }
    $info = [Diagnostics.FileVersionInfo]::GetVersionInfo($Request.Path)
    return @{
        Hash = $hash
        Product = $info.ProductName
        Version = $info.ProductVersion
        Layout = Get-NsisLayout $Stream
        Signature = (Get-AuthenticodeSignature -LiteralPath $Request.Path).Status.ToString()
        Record = [IO.File]::ReadAllText("$PSScriptRoot\Approved.txt").Trim()
    }
}

function Start-Package($Path, $Argument) {
    $start = [Diagnostics.ProcessStartInfo]::new($Path, $Argument)
    $start.UseShellExecute = $false
    $start.WorkingDirectory = [IO.Path]::GetDirectoryName($Path)
    $process = [Diagnostics.Process]::Start($start)
    try {
        if (!$process.WaitForExit(900000)) { return @{ Completed = $false } }
        return @{ Completed = $true; ExitCode = $process.ExitCode }
    } finally { $process.Dispose() }
}

function Read-Registration($Hive, $View, $Id) {
    $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey($Hive, $View)
    $install = $null
    $remove = $null
    try {
        $install = $base.OpenSubKey("Software\$Id")
        $remove = $base.OpenSubKey("Software\Microsoft\Windows\CurrentVersion\Uninstall\$Id")
        $record = [ordered]@{ HasInstall = $null -ne $install; HasUninstall = $null -ne $remove }
        foreach ($field in 'InstallLocation','ShortcutName','MenuDirectory') {
            $record[$field] = if ($install) { $install.GetValue($field, $null, 'DoNotExpandEnvironmentNames') }
        }
        foreach ($field in 'DisplayName','DisplayVersion','DisplayIcon','UninstallString','QuietUninstallString') {
            $record[$field] = if ($remove) { $remove.GetValue($field, $null, 'DoNotExpandEnvironmentNames') }
        }
        foreach ($value in $record.Values) {
            if ($null -ne $value -and $value -isnot [string] -and $value -isnot [bool]) { throw 'Registry value' }
        }
        return $record
    } finally {
        if ($install) { $install.Dispose() }
        if ($remove) { $remove.Dispose() }
        $base.Dispose()
    }
}

function Test-LocalItem([string]$Path) {
    # The template interpolates INSTDIR into a single-quoted process filter.
    if ($Path -notmatch '\A[A-Za-z]:\\[^\\]' -or $Path.Substring(2) -match '[''":/*?<>|%\x00-\x1f]|[. ](\\|$)' -or
        [IO.Path]::GetFullPath($Path) -ne $Path -or [IO.DriveInfo]::new($Path.Substring(0,3)).DriveType -ne 'Fixed') {
        throw 'Unsafe path'
    }
    $part = $Path.Substring(0,3)
    foreach ($name in $Path.Substring(3).Split('\')) {
        $part = [IO.Path]::Combine($part, $name)
        try { $flags = [IO.File]::GetAttributes($part) }
        catch [IO.FileNotFoundException] { return $false }
        catch [IO.DirectoryNotFoundException] { return $false }
        if ($flags -band [IO.FileAttributes]::ReparsePoint) { throw 'Redirected path' }
    }
    return $true
}

function Test-Payload($Path, [switch]$Native) {
    if (!(Test-LocalItem $Path) -or [IO.FileInfo]::new($Path).Length -eq 0) { return $false }
    if (!$Native) { return $true }
    $stream = [IO.File]::OpenRead($Path)
    try { return (Get-Machine $stream) -eq 0x8664 }
    finally { $stream.Dispose() }
}

function Read-EmployeeFolders {
    return @{
        Programs = [Environment]::GetFolderPath('Programs', 'DoNotVerify')
        Desktop = [Environment]::GetFolderPath('DesktopDirectory', 'DoNotVerify')
        Local = [Environment]::GetFolderPath('LocalApplicationData', 'DoNotVerify')
        Apps = [SigmaSession]::ProgramsRoot()
    }
}

function Get-LocalProcesses {
    Get-CimInstance Win32_Process -Property Name,ExecutablePath -ErrorAction Stop
}

function Test-ProductCommand {
    # Filter inside WMI. Request only names, never materialize command lines in the worker.
    $filter = "CommandLine LIKE '%sigma-lite%managed.mjs%' OR CommandLine LIKE '%sigma-lite%sigma-lite.mjs%' OR " +
        "((Name = 'Update.exe' OR Name = 'installer.exe' OR Name = 'ghostty.exe') AND " +
        "(CommandLine LIKE '%SigmaAgents%' OR CommandLine LIKE '%OpenCode%' OR CommandLine LIKE '%sigma-lite%'))"
    return @(Get-CimInstance Win32_Process -Filter $filter -Property Name -ErrorAction Stop).Count -gt 0
}

function Read-Version($Path) {
    return [Diagnostics.FileVersionInfo]::GetVersionInfo($Path)
}

function Get-FileOwner($Path) {
    return [IO.File]::GetAccessControl($Path).GetOwner([Security.Principal.SecurityIdentifier]).Value
}

function Read-Link($Path) {
    $shell = New-Object -ComObject WScript.Shell
    return $shell.CreateShortcut($Path)
}
