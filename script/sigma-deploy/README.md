# Install SigmaAgents for a signed-in employee

**Review candidate. Native Windows validation and authorization are pending.** This command handles a fresh per-user install or verifies a matching one. It never signs in, upgrades, repairs or removes the product.

## Before the visit

- Use a Windows x64 workstation and Windows PowerShell 5.1 x64. The employee stays signed in to one active session. Open a separate elevated console locally with the support administrator's credentials. Local task registration and session query rights suffice. No Domain Admin role or employee password is needed.
- Have IT authenticate and provision the four production scripts (`Install-SigmaAgentsForUser.ps1`, `Deployment.ps1`, `Windows.ps1`, `Worker.ps1`) and `Approved.txt` directly in `%ProgramFiles%\SigmaAgents IT`. Put the approved installer under its `Packages` subfolder. Use the system drive, fixed NTFS, protected parent directories, no junctions, symlinks, shares or writable staging. Only Administrators, SYSTEM and TrustedInstaller may own or write the kit. The employee needs read and execute access. Follow corporate script, signature and application control policy. If blocked, stop.
- IT supplies a single UTF-8 line in `Approved.txt` from the trusted release record. The following example is synthetic. Replace every release field with the approved values. Use `FullOnly` for the historical Full release or `Paired` for Full, Lite and bundled Ghostty.

```text
SigmaAgents NSIS x64 9.8.7 FullOnly <64-hex-SHA256> Signed
```

`Signed` requires valid Authenticode. Only use `UnsignedApproved` for an explicitly authorized unsigned digest where policy permits. A private build is never approved by default. Separately obtain the same 64-digit hexadecimal SHA-256 from the release authority. Never authorize a package using its own computed hash, an adjacent manifest or the updater's base64 SHA-512.

## Preview locally

Ask the employee to save work and leave SigmaAgents, Lite, OpenCode, managed services and updates idle throughout the visit. NSIS can close applications itself. In a clean elevated Windows PowerShell console in the kit directory, substitute the approved values and exact employee. The installer filename can also be `SigmaAgents-win-x64.exe`. Spaces and Chinese characters are supported in local subfolders.

```powershell
$ApprovedSha256 = Read-Host 'Paste the SHA-256 from the independent release record'
$request = @{
    TargetUser     = 'EXAMPLE\employee'
    InstallerPath  = 'C:\Program Files\SigmaAgents IT\Packages\SigmaAgents-win-x64-9.8.7.exe'
    ExpectedSha256 = $ApprovedSha256
    ExpectedVersion = '9.8.7'
    Layout         = 'FullOnly'
}
.\Install-SigmaAgentsForUser.ps1 @request -WhatIf
```

Check the employee, active session, version, layout, hash and signature status on screen. Preview creates no deployment files or tasks and launches nothing. Employee-only checks are deferred. Keep local identity and path information out of tickets and evidence.

## Later authorized installation only

```powershell
.\Install-SigmaAgentsForUser.ps1 @request -Confirm
```

Decline if anything differs. Otherwise record the run ID locally, keep the console open and wait. A single triggerless, limited [interactive task](https://learn.microsoft.com/en-us/windows/win32/taskschd/taskfolder-registertaskdefinition) runs in the [selected session](https://learn.microsoft.com/en-us/windows/win32/taskschd/registeredtask-runex). The employee worker checks their own registry, actual folders and running processes. Only an absent installation can receive [NSIS `/S`](https://nsis.sourceforge.io/Docs/Chapter3.html). No automatic app launch is requested.

| Exit | What to do |
| --- | --- |
| 0 / 10 | Installed / already installed and verified. Ask the employee to open **SigmaAgents** from Start and handle first sign-in. Functional acceptance is separate. |
| 11 / 12 | Preview / cancelled. No handoff. |
| 20 | Check the exact account. Have the employee sign in if absent. Resolve duplicate or disconnected sessions with IT. |
| 21 | Check the approved kit, ACLs, signature, version, layout, hash and PowerShell policy. Never bypass policy. |
| 22 / 23 | Busy / conflict. Coordinate a quiet window or investigate competing products, versions, stale files and partial registrations. Never force a stop. |
| 24 / 25 | Installer error / verification incomplete. Inspect employee state before further action. |
| 31–37 | Check registration, Full files, Full link, Lite files, Lite link, bundled Ghostty or mixed paths respectively. |
| 26–28 / 30 | Timeout, unknown completion, cleanup failure or occupied lock. Follow recovery below. |
| 29 | Check task rights, policy and request expiry. Inspect for leftovers before a new request. |

## Recovery and rollback

One machine-wide `deployment.lock` blocks overlapping requests. Launch authorization expires after three minutes. Monitoring allows 15 minutes for NSIS and 20 for the task. A timeout never authorizes a retry. Interruption or logoff can leave work running.

1. Stop new requests. Match the recorded 32-hex run ID against `RunId` in the protected lock and the exact root task `\SigmaAgents-<run ID>`. Check its sole action names this kit's `Worker.ps1` and the same ID. Never run the task again. If ownership is unclear, escalate.
2. Wait for the operator, worker and installer to finish. Never end them or remove needed files. Confirm no queued or running instance remains and inspect the employee's product and shortcuts. Keep uncertain cases with IT.
3. Only after reconciliation, delete that exact inactive task if present, then the matching lock. Never use wildcards. The helper normally removes both automatically. Record only the redacted outcome.

To retire the helper, remove only the IT kit after resolving all outstanding runs. Leave the installed product and profiles intact. Any mistaken administrator copy or product rollback requires a separate IT decision.

For offline review, run `powershell.exe -NoProfile -File .\Test-Offline.ps1` from this source directory. It parses the scripts and exercises the shared decisions with synthetic inputs, without loading Windows adapters.
