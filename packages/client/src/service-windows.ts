import { execFile } from "node:child_process"
import { join } from "node:path"
import { promisify } from "node:util"

const exec = promisify(execFile)

export function windowsStarted() {
  if (process.platform !== "win32") return Promise.resolve(undefined)
  // Discovery and stale registration recovery still work if PowerShell is blocked.
  return processStarted(process.pid).catch(() => undefined)
}

export function processStarted(pid: number) {
  return windowsProcess(pid)
}

export async function stopProcess(pid: number, started: string) {
  if (!/^\d+$/.test(started)) throw new Error("Invalid Windows service process identity")

  await windowsProcess(pid, started)
}

async function windowsProcess(pid: number, stopStarted?: string) {
  const powershell = join(
    process.env.SystemRoot ?? "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  )
  // Keep the process handle open from the identity check through termination so the PID cannot be recycled.
  const script = `
    $ErrorActionPreference = 'Stop'
    $expected = '${stopStarted ?? ""}'
    try { $owner = [System.Diagnostics.Process]::GetProcessById(${pid}) }
    catch [System.ArgumentException] { exit }
    try {
      if ($expected) { $null = $owner.Handle }
      if ($owner.HasExited) { exit }
      $started = $owner.StartTime.ToFileTimeUtc()
      if (!$expected) { [Console]::WriteLine($started); exit }
      if ($started -ne [long]$expected) { exit }
      $owner.Kill()
      if (!$owner.WaitForExit(5000)) { throw 'Windows background service did not stop' }
    } catch {
      if (!$owner.HasExited) { throw }
    } finally { $owner.Dispose() }
  `
  const { stdout } = await exec(powershell, ["-NoProfile", "-NonInteractive", "-Command", script], {
    windowsHide: true,
    timeout: 10_000,
    maxBuffer: 4096,
  })
  const value = stdout.trim()

  if (!value) return undefined
  if (!/^\d+$/.test(value)) throw new Error("Invalid Windows process creation time")
  return value
}
