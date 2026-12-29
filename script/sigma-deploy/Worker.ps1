#Requires -Version 5.1
param([Parameter(Mandatory)][ValidatePattern('\A[0-9a-f]{32}\z')][string]$RunId)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$claimPath = "$PSScriptRoot\deployment.lock"

function Read-Claim {
    # An active technician holds ReadWrite with FileShare.Read. A plain
    # read-only sharing probe succeeds only after that writer has gone away.
    try {
        $probe = [IO.File]::Open($claimPath, 'Open', 'Read', 'Read')
        $probe.Dispose()
        throw 'Inactive'
    } catch [IO.IOException] {
        if (($_.Exception.GetBaseException().HResult -band 65535) -ne 32) { throw }
    }
    $reader = [IO.StreamReader]::new([IO.File]::Open($claimPath, 'Open', 'Read', 'ReadWrite'))
    try { $data = $reader.ReadToEnd() | ConvertFrom-Json }
    finally { $reader.Dispose() }
    if ($data.RunId -cne $RunId -or $data.Until -lt [DateTime]::UtcNow.Ticks) { throw 'Expired' }
    return $data
}

function Assert-LiveRequest($Request) {
    if ((Read-Claim).RunId -cne $Request.RunId) { throw 'Expired' }
}

. "$PSScriptRoot\Deployment.ps1"
. "$PSScriptRoot\Windows.ps1"
$code = 21
try {
    Initialize-Windows
    $code = 29
    $request = Read-Claim
    $code = 27
    $result = Invoke-EmployeeInstall $request
    if ($result -is [int]) { $code = $result }
} catch {
    # No error text or employee data is transported across contexts.
}
exit ((Get-ResultBase $RunId) + $code)
