import path from "path"
import { describe, expect } from "bun:test"
import type { ConfigDiscovery } from "@opencode/core/config/discovery"
import { ConfigWatch } from "@opencode/core/config/watch"
import { AbsolutePath } from "@opencode/core/schema"
import { Effect } from "effect"
import { FSUtil } from "@opencode/util/fs-util"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { testEffect } from "../lib/effect"

const it = testEffect(AppNodeBuilder.build(FSUtil.node))
const project = path.resolve("watch-plan-project")
const root = AbsolutePath.make(path.join(project, ".opencode"))
const sources: ConfigDiscovery.Sources = {
  direct: ["opencode.json", "opencode.jsonc"].map((name) => AbsolutePath.make(path.join(project, name))),
  project: [{ path: root, present: false }],
  claude: [AbsolutePath.make(path.join(project, ".claude"))],
  agents: [AbsolutePath.make(path.join(project, ".agents"))],
}

describe("ConfigWatch.plan", () => {
  it.effect("groups missing candidates and keeps parent watches when roots appear", () =>
    Effect.gen(function* () {
      const missing = yield* ConfigWatch.plan(sources)
      expect(Array.from(missing.values())).toEqual([
        {
          path: project,
          type: "entries",
          names: [".agents", ".claude", ".opencode", "opencode.json", "opencode.jsonc"],
        },
      ])
      const system = AbsolutePath.make(path.join(project, "system-opencode"))
      const present = yield* ConfigWatch.plan({
        ...sources,
        system: { path: system, present: true },
        project: [{ path: root, present: true }],
      })
      expect(Array.from(present.values())).toEqual([
        { path: system, type: "directory", ignore: FSUtil.ignoreGlobs },
        { path: root, type: "directory", ignore: FSUtil.ignoreGlobs },
        {
          path: project,
          type: "entries",
          names: [".agents", ".claude", ".opencode", "opencode.json", "opencode.jsonc", "system-opencode"],
        },
      ])
    }),
  )

  it.effect("adds exact watches for explicit files only when not already covered", () =>
    Effect.gen(function* () {
      expect(yield* ConfigWatch.plan({ ...sources, explicit: sources.direct[0] })).toEqual(
        yield* ConfigWatch.plan(sources),
      )
      const present = { ...sources, project: [{ path: root, present: true }] }
      expect(
        yield* ConfigWatch.plan({ ...present, explicit: AbsolutePath.make(path.join(root, "custom.json")) }),
      ).toEqual(yield* ConfigWatch.plan(present))
      const directory = path.resolve("watch-plan-external")
      expect(
        Array.from(
          (yield* ConfigWatch.plan({
            ...sources,
            explicit: AbsolutePath.make(path.join(directory, "custom.json")),
          })).values(),
        ),
      ).toContainEqual({ path: directory, type: "entries", names: ["custom.json"] })
    }),
  )

  it.effect("watches the parent of an external symlink target", () =>
    Effect.gen(function* () {
      const global = AbsolutePath.make(path.resolve("watch-plan-global"))
      const dotfiles = path.resolve("watch-plan-dotfiles")
      const present = { ...sources, global }
      expect(yield* ConfigWatch.plan(present, [path.join(global, "shared.json")])).toEqual(
        yield* ConfigWatch.plan(present),
      )
      const plan = yield* ConfigWatch.plan(present, [path.join(dotfiles, "opencode.json")])
      expect(Array.from(plan.values())).toContainEqual({
        path: dotfiles,
        type: "entries",
        names: ["opencode.json"],
      })
    }),
  )
})
