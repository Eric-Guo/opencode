import { Agent } from "@opencode/schema/agent"
import { Skill } from "@opencode/schema/skill"
import { Location } from "@opencode/schema/location"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/http-api"
import { AgentNotFoundError, FileNotFoundError, SkillLoadError, SkillNotFoundError } from "../errors.js"
import { LocationQuery, locationQueryOpenApi } from "./location.js"

export const SkillGroup = HttpApiGroup.make("server.skill")
  .add(
    HttpApiEndpoint.get("skill.list", "/api/skill", {
      query: LocationQuery,
      success: Location.response(Schema.Array(Skill.Info)),
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "skill.list",
          summary: "List skills",
          description: "Retrieve currently registered skills.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.get("experimental.skill.forAgent", "/api/experimental/skill/agent/:agentID", {
      params: { agentID: Agent.ID },
      query: LocationQuery,
      success: Location.response(Schema.Array(Schema.Struct({ id: Skill.ID, name: Skill.Name }))),
      error: AgentNotFoundError,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.skill.forAgent",
          summary: "List allowed skill names",
          description:
            "Retrieve skill IDs and names allowed by the selected agent. Experimental: may change without compatibility guarantees.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.get("skill.file", "/api/experimental/skill/:skillID/file/*", {
      params: { skillID: Skill.ID },
      query: LocationQuery,
      success: Schema.Uint8Array.pipe(HttpApiSchema.asUint8Array()),
      error: [SkillNotFoundError, FileNotFoundError, SkillLoadError],
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.skill.file",
          summary: "Read skill file",
          description:
            "Read one file of a skill, loading it when the skill serves it on demand. SKILL.md returns the body without frontmatter. Experimental: may change without compatibility guarantees.",
          transform: (operation) => ({ ...operation, tags: ["experimental"] }),
        }),
      ),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: "skill",
      description: "Experimental skill routes.",
    }),
  )
