// P-WIRE: runs each ACP subprocess suite of `packages/cli/test/acp` against the TS agent and
// against `opencode-native acp`, records every agent's JSON-RPC traffic, and compares the transcripts.
//
//   bun run parity/acp/run.ts [--sides ts,rs] [suite ...]
//
// A suite is a `*.subprocess.test.ts` file name, with or without the suffix; without names it runs them
// all. The subprocess fixture records the original pipes in `in.ndjson` (client to
// agent) and `out.ndjson` (agent to client) per agent process under
// `$TMPDIR/opencode-parity/acp/<suite>-<side>/`. The n-th process of one side is compared with the n-th
// of the other, each direction on its own, so the interleaving of the two directions does not matter.
// Lines are compared byte for byte, key order included, after the normalizers of `parity/cli`
// and with the fixture's temporary root replaced.

import { Glob } from "bun"
import { mkdir, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { parseArgs } from "node:util"
import { buildRust, normalize, parseSides, type Side } from "../cli/client"

type Process = { in: string[]; out: string[] }

const rs = path.resolve(import.meta.dir, "../..")
const cli = path.resolve(rs, "../cli")
const parsed = parseArgs({ args: Bun.argv.slice(2), options: { sides: { type: "string" } }, allowPositionals: true })
const sides = parseSides(parsed.values.sides)
const labels = sides.map((side, index) => (sides[0] === sides[1] ? `${side}-${index}` : side))

const filter = parsed.positionals.map((name) => path.basename(name).replace(/(\.subprocess\.test\.ts)?$/, ""))
const suites = [...new Glob("test/acp/*.subprocess.test.ts").scanSync({ cwd: cli })]
  .map((file) => path.basename(file, ".subprocess.test.ts"))
  .filter((suite) => filter.length === 0 || filter.includes(suite))
  .toSorted()
const unknown = filter.filter((name) => !suites.includes(name))
if (unknown.length) throw new Error(`no ACP subprocess suite named ${unknown.join(", ")}`)
if (!suites.length) throw new Error("No ACP subprocess suites found")

await buildRust(sides)

const failed = await suites.reduce(async (previous, suite) => {
  const failures = await previous
  const runs = await Promise.all(sides.map((side, index) => runSuite(suite, side, labels[index])))
  const differences = compare(runs[0].processes, runs[1].processes)
  const ok = differences.length === 0 && runs.every((run) => run.ok)
  console.log(
    [
      `${ok ? "ok  " : "FAIL"} ${suite}`,
      ...runs.map((run, index) => `  ${labels[index]}: ${run.summary}, ${run.processes.length} processes`),
      ...runs.flatMap((run, index) => (run.ok ? [] : [`  ${labels[index]} output:`, indent(run.output)])),
      ...(ok
        ? [
            `  transcripts identical after normalization (${runs[0].processes.reduce((sum, agent) => sum + agent.in.length + agent.out.length, 0)} messages)`,
          ]
        : differences),
    ].join("\n"),
  )
  return failures + (ok ? 0 : 1)
}, Promise.resolve(0))
process.exit(failed ? 1 : 0)

async function runSuite(suite: string, side: Side, label: string) {
  const root = process.env.PARITY_REPORT_DIR ?? path.join(tmpdir(), "opencode-parity")
  const dir = path.resolve(root, "acp", `${suite}-${label}`)
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  // A suite whose server can take either of two correct paths gets a preload that fixes the fixture's timing.
  const preload = path.join(import.meta.dir, `${suite}.preload.ts`)
  const preloads = (await Bun.file(preload).exists()) ? ["--preload", preload] : []
  const proc = Bun.spawn(["bun", "test", ...preloads, `test/acp/${suite}.subprocess.test.ts`], {
    cwd: cli,
    env: {
      ...process.env,
      OPENCODE_ACP_RECORD_DIR: dir,
      OPENCODE_ACP_TEST_BIN:
        side === "ts" ? undefined : (process.env.OPENCODE_RS_BIN ?? path.join(rs, "target/debug/opencode-native")),
      ...(side === "rs" ? { OPENCODE_TS_BIN: path.join(import.meta.dir, "opencode-ts") } : {}),
    },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 300_000,
    killSignal: "SIGKILL",
  })
  const [stdout, stderr, exit] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  const output = `${stdout}${stderr}`
  const count = (word: string) => Number(output.match(new RegExp(`^\\s*(\\d+) ${word}$`, "m"))?.[1] ?? 0)
  const processes = await transcripts(dir)
  const complete = processes.length > 0 && processes.every((agent) => agent.in.length && agent.out.length)
  return {
    ok: exit === 0 && complete,
    summary: `${count("pass")} pass, ${count("fail")} fail${exit === 0 ? "" : ` (exit ${exit})`}`,
    output: complete ? output : `Incomplete ACP recording under ${dir}\n${output}`,
    processes,
  }
}

async function transcripts(dir: string) {
  const names = (await readdir(dir)).toSorted((a, b) => Number(a) - Number(b))
  const read = async (name: string, file: string) => {
    const handle = Bun.file(path.join(dir, name, file))
    return (await handle.exists()) ? messages(await handle.text()) : []
  }
  return Promise.all(
    names.map(async (name) => ({
      in: await read(name, "in.ndjson"),
      out: await read(name, "out.ndjson"),
    })),
  )
}

function messages(text: string) {
  return text
    .split("\n")
    .filter((line) => line.trim())
    .map(modelOrder)
    .map((line) =>
      // A background shell's ID, process and output directory are the server's own for each run.
      [
        [/\bsh_[A-Za-z0-9]{6,}\b/g, "<sh>"] as const,
        [/PID: \d+/g, "PID: <pid>"] as const,
        [/"pid":\d+/g, '"pid":"<pid>"'] as const,
        [/\/shell\/[0-9a-f]{40}\//g, "/shell/<hash>/"] as const,
      ].reduce(
        (current, [pattern, replacement]) => current.replaceAll(pattern, replacement),
        normalize(line.replaceAll(/(?:\/[\w.-]+)*\/opencode-cli-acp-[A-Za-z0-9]+/g, "<root>"), { root: "<root>" }),
      ),
    )
}

// TypeScript lists the `model` config option's models by name, Rust in the server's order inside each provider
// (parity/deviations/C11-acp-model-order.md), so both sides compare that list sorted by value.
function modelOrder(line: string) {
  if (!line.includes('"configOptions"')) return line
  return JSON.stringify(JSON.parse(line), (_, value) =>
    value?.id === "model" && Array.isArray(value.options)
      ? {
          ...value,
          options: value.options.toSorted((a: { value: string }, b: { value: string }) => (a.value < b.value ? -1 : 1)),
        }
      : value,
  )
}

function compare(left: Process[], right: Process[]) {
  const count =
    left.length === right.length
      ? []
      : [`  process count differs: ${labels[0]} ${left.length}, ${labels[1]} ${right.length}`]
  return [
    ...count,
    ...left.slice(0, right.length).flatMap((agent, index) =>
      (["in", "out"] as const).flatMap((direction) => {
        const a = agent[direction]
        const b = right[index][direction]
        const lines = Array.from({ length: Math.max(a.length, b.length) }, (_, line) => line).filter(
          (line) => a[line] !== b[line],
        )
        if (lines.length === 0) return []
        return [
          `  process ${index} ${direction}: ${lines.length} of ${Math.max(a.length, b.length)} messages differ (${labels[0]} ${a.length}, ${labels[1]} ${b.length})`,
          ...lines
            .slice(0, 5)
            .flatMap((line) => [
              `    #${line} ${labels[0]} ${a[line] ?? "(none)"}`,
              `    #${line} ${labels[1]} ${b[line] ?? "(none)"}`,
            ]),
        ]
      }),
    ),
  ]
}

function indent(text: string) {
  return text
    .trimEnd()
    .split("\n")
    .map((line) => `    ${line}`)
    .join("\n")
}
