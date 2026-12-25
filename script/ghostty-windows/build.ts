// Apple Silicon or Linux -> Windows x64 build. Run in the clean environment
// supplied by build-sigma-desktop.sh, outside the Electron and Rune trees.
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from "node:fs"
import path from "node:path"
import { NativeArch } from "../native-arch"

const core = "83fb95624b0439ee660c2679b43b38c8b63769cd"
const base = "4ae9f1a2de5484de3d6a13fe03676b8853b9c41c"
const port = "c975f493814fbecee378316c50d600ff98e9312f"
const conpty = "1.25.260710002-preview"
const version = "1.4.0-sigma.1"
if (!process.argv[2] || !process.env.ZIG || !process.env.ZIG_LIBC) {
  throw new Error("Use bash script/build-sigma-desktop.sh windows-x64")
}
const work = path.resolve(process.argv[2])
const cache = path.join(
  process.env.XDG_CACHE_HOME || path.join(process.env.HOME!, ".cache"),
  "sigmaagents",
  "ghostty-win32",
)
const zig = process.env.ZIG
const windows = process.env.ZIG_LIBC
const compiler = execFileSync(zig, ["version"], { encoding: "utf8" }).trim()
if (compiler !== "0.17.1" || !path.isAbsolute(windows)) throw new Error("Use the SigmaAgents Zig and xwin setup")

mkdirSync(work)
process.chdir(work)
mkdirSync(cache, { recursive: true })
const upstream = "https://codeload.github.com/ghostty-org/ghostty/tar.gz/"
extract("core", upstream + core, "7759929eadaddf602d6fd5ad6b3403d854b91b7083975cd984bb525bc8275187")
extract("base", upstream + base, "2374785c966cd45fcc52234edbc722ac4439075b85c0082ab7259adba662453f")
extract(
  "port",
  "https://codeload.github.com/phalladar/ghostty-windows/tar.gz/" + port,
  "40150d50cd16ae6361bb65376e2fd774138b73e8c17c553abbc8b70af5c0c743",
)

// The port targets Zig 0.16. Apply only its src/ changes and Win32 resources
// to the Zig 0.17 core. merge-file operates on three temporary files, with
// no Git repository, index, branches or history. Keep the port's WGL backend.
for (const name of files("port/src")) {
  const input = path.join("port/src", name)
  const original = path.join("base/src", name)
  const output = path.join("core/src", name)
  if (!existsSync(original) || name === "renderer/OpenGL.zig") {
    mkdirSync(path.dirname(output), { recursive: true })
    copyFileSync(input, output)
    continue
  }
  if (readFileSync(input).equals(readFileSync(original))) continue
  writeFileSync(output, execFileSync("git", ["merge-file", "--stdout", "--theirs", output, original, input]))
}
for (const name of ["ghostty.rc", "ghostty.manifest"]) {
  copyFileSync("port/dist/windows/" + name, "core/dist/windows/" + name)
}

// Mechanical Zig 0.17 API renames. The patch handles the device interface,
// Windows GL pointer sizes and the separate host/target C toolchains.
for (const name of files("core/src").filter((name) => name.endsWith(".zig"))) {
  const file = path.join("core/src", name)
  const text = readFileSync(file, "utf8")
  const next = text
    .replace(/\bbuiltin\.(os|cpu|abi)\b/g, "builtin.target.$1")
    .replace(/builtin.mode ([!=]=) \.Debug/g, "builtin.mode $1 .debug")
    .replace(
      /alloc\.dupeZ\((u8|u16), (std\.mem\.trim\(u8, v, &std\.ascii\.whitespace\)|\w+)\)/g,
      "alloc.dupeSentinel($1, $2, 0)",
    )
    .replaceAll("std.ascii.indexOfIgnoreCase", "std.ascii.findIgnoreCase")
    .replaceAll("= .initEmpty()", "= .empty")
  if (next !== text) writeFileSync(file, next)
}
execFileSync("/usr/bin/patch", ["-s", "-f", "-F0", "-p1"], {
  cwd: "core",
  input: readFileSync(path.join(import.meta.dir, "zig-0.17.patch")),
})
const hash = createHash("sha256")
for (const dir of ["src", "pkg", "vendor", "dist/windows"]) {
  for (const name of files("core/" + dir)) {
    hash.update(dir + "/" + name + "\n").update(
      createHash("sha256")
        .update(readFileSync(path.join("core", dir, name)))
        .digest(),
    )
  }
}
const source = hash.digest("hex")
if (source !== "3ad5681dd53dbdcf1d4b633e2487aa9157e949f11c30b5c3429acf6f41f34dfd") {
  throw new Error("Unexpected Ghostty Win32 source after applying the port: " + source)
}

const host = path.join(work, "darwin-libc.txt")
const linux = process.platform === "linux"
const env: NodeJS.ProcessEnv = { ...process.env }
if (!linux || !env.ZIG_GLOBAL_CACHE_DIR) env.ZIG_GLOBAL_CACHE_DIR = path.join(cache, compiler)
delete env.ZIG_LIBC
if (linux) {
  // Zig may run natively on ARM in an amd64 OrbStack container. Build the Linux
  // generators with Zig's bundled musl and apply the SDK only to Windows steps.
  execFileSync("/usr/bin/patch", ["-s", "-f", "-F0", "-p1"], {
    cwd: "core",
    input: readFileSync(path.join(import.meta.dir, "linux.patch")),
  })
}
if (!linux) writeFileSync(host, execFileSync(zig, ["libc"], { env }))
for (const [file, marker, value] of [
  linux ? ["core/build.zig", "windows", windows] : ["core/src/build/GhosttyFrameData.zig", "darwin", host],
  ["core/pkg/translate-c/build.zig", "windows", windows],
] as const) {
  writeFileSync(
    file,
    readFileSync(file, "utf8").replace('"@' + marker + '-libc@"', () => JSON.stringify(value)),
  )
}
console.log("Building Ghostty", version, "with Zig", compiler)
execFileSync(
  zig,
  [
    "build",
    "-Dtarget=x86_64-windows-msvc",
    "-Dapp-runtime=win32",
    "-Doptimize=ReleaseFast",
    "-Dcpu=baseline",
    "-Dversion-string=" + version,
    "-p",
    path.join(work, "build"),
    "-j8",
  ],
  {
    cwd: "core",
    env: linux ? env : { ...env, ZIG_LIBC: windows },
    stdio: "inherit",
  },
)

// Match the Windows port's distribution layout. Never run its installer.
const id = "microsoft.windows.console.conpty"
const nuget = download(
  `https://api.nuget.org/v3-flatcontainer/${id}/${conpty}/${id}.${conpty}.nupkg`,
  "86edb1054c6f56d7377117ff75489197a5f095fe9835df3ad04c2ba9d826b114",
)
mkdirSync("package/bin", { recursive: true })
copyFileSync("build/bin/ghostty.exe", "package/bin/ghostty.exe")
execFileSync("/usr/bin/unzip", [
  "-jq",
  nuget,
  "runtimes/win-x64/native/conpty.dll",
  "build/native/runtimes/x64/OpenConsole.exe",
  "-d",
  "package/bin",
])
for (const file of ["ghostty.exe", "conpty.dll", "OpenConsole.exe"])
  await NativeArch.verify("package/bin/" + file, "x64")
for (const dir of ["ghostty", "terminfo"]) cpSync("build/share/" + dir, "package/share/" + dir, { recursive: true })
copyFileSync("port/LICENSE", "package/LICENSE")
copyFileSync("port/dist/windows/THIRD-PARTY-NOTICES.md", "package/THIRD-PARTY-NOTICES.md")
mkdirSync("package/licenses/fonts", { recursive: true })
for (const file of ["README.md", "OFL.txt", "MIT.txt", "BSD-2-Clause.txt"]) {
  copyFileSync("core/src/font/res/" + file, "package/licenses/fonts/" + file)
}
for (const file of [
  "ghostty/themes",
  "ghostty/shell-integration/powershell/ghostty.ps1",
  "terminfo/ghostty.terminfo",
]) {
  if (!existsSync("package/share/" + file)) throw new Error("Missing Ghostty resource " + file)
}
const checksums = Object.fromEntries(files("package").map((name) => [name, sha256("package/" + name)]))
writeFileSync(
  "package/ghostty-build.json",
  JSON.stringify({ version, compiler, core, base, port, source, conpty, checksums }, null, 2) + "\n",
)

function files(root: string) {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)))
    .sort()
}

function sha256(file: string) {
  return createHash("sha256").update(readFileSync(file)).digest("hex")
}

function download(url: string, digest: string) {
  const file = path.join(cache, digest)
  if (existsSync(file) && sha256(file) === digest) return file
  execFileSync("curl", ["-qfsSL", "--proto", "=https", "--retry", "2", url, "-o", "download"], { stdio: "inherit" })
  if (sha256("download") !== digest) throw new Error("Ghostty input checksum mismatch for " + url)
  renameSync("download", file)
  return file
}

function extract(dir: string, url: string, digest: string) {
  mkdirSync(dir)
  execFileSync("tar", ["-xzf", download(url, digest), "--strip-components", "1", "-C", dir])
}
