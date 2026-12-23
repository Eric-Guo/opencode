// Bundle only the approved HTML editor, without loading other desktop integrations.
import { realpathSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Plugin } from "@opencode/plugin/effect"
import { Tool } from "@opencode/schema/tool"
import { Effect } from "effect"
import { z } from "zod"
import editHtml from "./tools/edit_html.ts"

const schema = z.strictObject(editHtml.args)

export default Plugin.define({
  id: "sigma-meeting",
  effect: Effect.fn(function* (context) {
    const directory = context.location.directory
    if (directory !== path.resolve(process.env.OPENCODE_CONFIG_DIR, "../work/agent-plm-meeting")) return
    yield* context.tool.transform((tools) => {
      tools.add({
        name: "edit_html",
        description: editHtml.description,
        input: z.toJSONSchema(schema),
        output: z.toJSONSchema(editHtml.output),
        execute: (input, call) =>
          Effect.gen(function* () {
            const params = yield* Effect.try({
              try: () => {
                const value = schema.parse(input)
                if (value.url) {
                  const file = value.url.startsWith("file:")
                    ? fileURLToPath(value.url)
                    : path.resolve(directory, value.url)
                  if (path.dirname(realpathSync(file)) !== directory || !/\.html$/i.test(file))
                    throw new Error("Select a Meeting HTML file")
                }
                for (const op of value.operations) {
                  if (
                    op.action === "create_slides" &&
                    !/^plm-transcription-summary\/templates\/[A-D]\.html$/.test(op.template)
                  )
                    throw new Error("Select a bundled Meeting template")
                }
                return value
              },
              catch: (cause) => new Error(String(cause)),
            })
            const result = yield* editHtml.execute(params, { ...call, directory })
            return {
              output: result.output,
              content: [
                { type: "text", text: JSON.stringify(result.output) },
                ...result.attachments.map((file) => ({
                  type: "file",
                  uri: file.url,
                  mime: file.mime,
                  name: file.filename,
                })),
              ],
              metadata: { ...result.metadata, title: result.title },
            }
          }).pipe(Effect.mapError((error) => new Tool.Error({ message: error.message, error }))),
      })
    })
  }),
})
