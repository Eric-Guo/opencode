// Zig's DNS resolver fails on the GitLab runner. Seed both Windows builds with
// curl and require Zig's own package hash from the verified Ghostty source.
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

const source = process.env.GHOSTTY_SOURCE_DIR
const root = ["libxev", "vaxis", "z2d", "uucode", "zf", "JetBrainsMono", "NerdFontsSymbolsOnly", "ghostty-themes"]
const packages = [
  "translate-c",
  "dcimgui",
  "freetype",
  "glslang",
  "harfbuzz",
  "highway",
  "libpng",
  "oniguruma",
  "spirv-cross",
  "wuffs",
  "zlib",
]
for (const dir of [source, ...packages.map((name) => path.join(source, "pkg", name))]) {
  for (const [, url, hash] of pins(dir)) {
    if (!url.startsWith("https://deps.files.ghostty.org/")) continue
    if (dir === source && !root.some((name) => path.basename(url).startsWith(name + "-"))) continue
    seed(url, hash)
  }
}

function pins(dir) {
  return readFileSync(path.join(dir, "build.zig.zon"), "utf8").matchAll(
    /\.url\s*=\s*"([^"]+)"\s*,\s*\.hash\s*=\s*"([^"]+)"/g,
  )
}

function seed(url, hash) {
  const work = mkdtempSync(path.join(tmpdir(), "ghostty-package-"))
  const dir = path.join(work, "unpacked")
  const archive = path.join(work, "package.tar")
  mkdirSync(dir)
  try {
    execFileSync("curl", ["-qfsSL", "--proto", "=https", "--retry", "3", "--retry-all-errors", url, "-o", archive])
    execFileSync("tar", ["--warning=no-unknown-keyword", "-xf", archive, "-C", dir])
    const files = readdirSync(dir, { withFileTypes: true })
    const pkg = files.length === 1 && files[0].isDirectory() ? path.join(dir, files[0].name) : dir
    const actual = execFileSync(process.env.ZIG, ["fetch", pkg], { encoding: "utf8" }).trim()
    if (actual !== hash) throw Error("Zig package hash mismatch for " + url)
    console.log("Verified Zig package", hash)
    if (!hash.startsWith("translate_c-") && !hash.startsWith("vaxis-")) return
    for (const [, git, pin] of pins(pkg)) {
      const match = /^git\+https:\/\/(codeberg\.org\/ziglang\/arocc|github\.com\/sergot\/zigimg)#([a-f0-9]{40})$/.exec(
        git,
      )
      if (!match) continue
      const repo = match[1].endsWith("/arocc") ? "Vexu/arocc" : "sergot/zigimg"
      seed("https://codeload.github.com/" + repo + "/tar.gz/" + match[2], pin)
    }
  } finally {
    rmSync(work, { recursive: true })
  }
}
