import { Suspense } from "solid-js"
import { Loader } from "@opencode/ui/loader"
import { FileViewer, type FileViewerProps } from "@opencode/plugin/gui/file"
import { bindPlugin, type Plugin } from "@opencode/plugin/gui"
import type MicrosoftOffice from "./index"
import { OfficePreview, officeProblem } from "./preview"

const setup: Plugin.Setup<typeof MicrosoftOffice> = (ctx) => {
  const host = { t: ctx.t, plural: ctx.plural, openExternal: ctx.system.openExternal, copy: ctx.system.copy }

  for (const format of ["document", "spreadsheet", "presentation"] as const) {
    ctx.add(FileViewer, {
      kinds: [format],
      problem(bytes) {
        const reason = officeProblem(bytes)

        return reason && ctx.t(`problem.${reason}`)
      },
      View: bindPlugin((props: FileViewerProps) => (
        <Suspense
          fallback={
            <div class="flex min-h-0 flex-1 items-center justify-center">
              <Loader />
            </div>
          }
        >
          <OfficePreview {...props} format={format} host={host} />
        </Suspense>
      )),
    })
  }
}

export default setup
