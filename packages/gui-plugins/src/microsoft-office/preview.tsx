import { lazy, type Component } from "solid-js"
import { Dynamic } from "solid-js/web"
import type { FileViewerProps } from "@opencode/plugin/gui/file"
import { OfficeHost, type OfficePreviewHost } from "./preview-context"

export type { OfficePreviewHost } from "./preview-context"

export type OfficeKind = "document" | "presentation" | "spreadsheet"

const viewers = {
  document: lazy(() => import("./document")),
  presentation: lazy(() => import("./presentation")),
  spreadsheet: lazy(() => import("./spreadsheet")),
} satisfies Record<OfficeKind, Component<FileViewerProps>>

/** Check the archive signature before downloading a format's worker, WASM, or fonts. */
export function officeProblem(bytes: Uint8Array) {
  if ([0x50, 0x4b, 0x03, 0x04].every((byte, index) => bytes[index] === byte)) return

  return [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1].every((byte, index) => bytes[index] === byte)
    ? "compound"
    : "format"
}

export function OfficePreview(props: FileViewerProps & { format: OfficeKind; host: OfficePreviewHost }) {
  return (
    <OfficeHost.Provider value={props.host}>
      <Dynamic
        component={viewers[props.format]}
        bytes={props.bytes}
        onDetails={props.onDetails}
        onError={props.onError}
      />
    </OfficeHost.Provider>
  )
}
