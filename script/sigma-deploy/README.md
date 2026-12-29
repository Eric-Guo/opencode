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

### What the worker checks

- **Before launch**, the worker scans twice for Full, Lite, managed services and CLI, updaters, bundled Ghostty and conflicting OpenCode. A separate `ghostty.exe`, `Update.exe` or `installer.exe` can proceed only with a consistent absolute image path outside product locations and no detected product association. A WMI filter checks for related commands without returning raw command lines. Ambiguous paths, inaccessible details for plausible conflicts or an unavailable inventory block the request.
- **Keep the workstation quiet.** NSIS can close any process whose path starts with the install directory, including a similarly named adjacent directory. Its fallback targets `SigmaAgents.exe` by name. The helper checks both risks, including the alternative LocalAppData Programs location. It never stops processes. A process can start after the last scan.
- **For either layout**, the selected employee's limited worker checks registration, product, approved version, x64 payloads and employee Start targets. It rechecks identity before reporting success. Historical `FullOnly` requires the original CLI and rejects mixed installations. It never reads a Lite receipt.
- **For Paired**, both a new installation and an existing one must pass the Lite and bundled Ghostty checks. The worker reads at most 16 KiB of UTF-8 JSON plus one byte to detect overflow from `resources\sigma-lite\lite-build.json`. It requires the staging writer's literal strings, exact version, `ai.opencode.desktop`, `win32-x64`, fixed paths and lowercase SHA-256 values. It streams all eleven files in blocks of up to 64 KiB. Missing, redirected, unreadable or mismatched files fail verification.

The service is the only sibling, at `resources\sigmaagents-v<approved-version>-x64.exe`. The other ten files are under `resources\sigma-lite` in the employee installation.

| Group | Fixed files |
| --- | --- |
| Rune, runtime, library and adapter | `opencode-desktop.exe`, `node.exe`, `opencode-desktop.dll`, `sigma-windows.exe` |
| Launcher and entry | `managed.mjs`, `sigma-lite.mjs` |
| Plugin under `sigma-plm\` | `init.js`, `plugin.toml`, `locales\en.json`, `locales\zh.json` |

The receipt checks local consistency at inspection time. Someone who can change both a file and the receipt could replace both. This check cannot authenticate a publisher, replace independent installer approval or prove that either application launches.

### Interpret the result

| Exit | What to do |
| --- | --- |
| 0 / 10 | Installed / already installed and verified. Ask the employee to open **SigmaAgents** from Start and handle first sign-in. Functional acceptance is separate. |
| 11 / 12 | Preview / cancelled. No handoff. |
| 20 | This request never started NSIS. Resolve the account or session issue and confirm one active employee session before considering a manual rerun. |
| 21 | Check the approved kit, ACLs, signature, version, layout, hash and PowerShell policy. Never bypass policy. |
| 22 | Busy or unclear process inventory. Coordinate a quiet window. Never force a stop. |
| 23 | Existing conflict or incomplete installation, including a corrupt pair. NSIS was skipped. Have IT inspect versions, registration, paths and files. |
| 24 | NSIS returned an error. Inspect the employee installation before further action. |
| 25 | **Verification incomplete after NSIS exited successfully.** The employee context may have switched, become elevated or become unverifiable. Have IT inspect the existing installation before any further action. Do not rerun. |
| 26 / 27 | Timeout / completion unknown. Do not retry. Follow run ID recovery below. |
| 28 / 30 | Cleanup failed / lock occupied. Preserve any preceding outcome and follow run ID recovery. |
| 29 | Check task rights, policy and request expiry. Inspect for leftovers before a new request. |
| 31–33 | Inspect employee registration, Full files or Full Start link respectively. |
| 34 | Lite verification failed after installation. Have IT inspect the receipt, all eleven files, Lite command and native payload before further action. Do not repair or reinstall automatically. |
| 35–37 | Inspect the Lite link, bundled Ghostty files and link, or conflicting paths and layouts respectively. |

## Recovery and rollback

One machine-wide `deployment.lock` blocks overlapping requests. Launch authorization expires after three minutes. Monitoring allows 15 minutes for NSIS and 20 for the task. A timeout never authorizes a retry. Interruption or logoff can leave work running.

On known completion, including 24, 25 or 34, the controller normally deletes its task and releases the lock. Cleanup does not establish installation success. For 26 or 27 it attempts to disable the task and leaves the lock in place. A missing or stale result cannot confirm success. For 28, record the preceding warning as well as the cleanup failure. No outcome triggers an automatic retry.

1. Stop new requests. Match the recorded 32-hex run ID against `RunId` in the protected lock and the exact root task `\SigmaAgents-<run ID>`. Check its sole action names this kit's `Worker.ps1` and the same ID. Never run the task again. If ownership is unclear, escalate.
2. Wait for the operator, worker and installer to finish. Never end them or remove needed files. Confirm no queued or running instance remains and inspect the employee's product and shortcuts. Keep uncertain cases with IT.
3. Only after reconciliation, delete that exact inactive task if present, then the matching lock. Never use wildcards. The helper normally removes both automatically. Record only the redacted outcome.

To retire the helper, remove only the IT kit after resolving all outstanding runs. Leave the installed product and profiles intact. Any mistaken administrator copy or product rollback requires a separate IT decision.

## Offline review and outstanding Windows checks

From this source directory, use an ordinary Windows PowerShell 5.1 x64 console under normal policy. The offline script requires no kit, approval record, installer or administrator privileges.

```powershell
$PSVersionTable.PSVersion
[Environment]::Is64BitProcess
powershell.exe -NoProfile -File .\Test-Offline.ps1
$LASTEXITCODE
```

Require exit 0 and the final `PASS offline fixtures` message. The script parses all five scripts and loads only `Deployment.ps1`. Synthetic streams exercise JSON decoding, SHA-256 and bounded reads. In-memory fixtures check launch counts, session changes, both process scans, result markers, warning text and task and lock handling. They never invoke Windows adapters, create tasks or launch packages. PowerShell 7 results are supplemental only.

**Separate authorization is required for any Windows pilot.** On isolated Windows x64 systems, verify the real kit ACLs and signature policy, WTS identities, limited task and lock lifecycle, CIM visibility and filtering, redirected folders, reparse refusal, both package layouts, shortcut ownership and actual NSIS behavior. Exercise cancellation, a quiet repeat, lost sessions, uncertain completion and cleanup. Keep employee launch and sign-in separate. Record only redacted outcomes, version, layout and AWST time. Exclude SIDs, accounts, local paths, commands containing personal data, task XML, requests and credentials.
