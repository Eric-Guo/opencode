import { createContext, useContext } from "solid-js"
import type en from "./i18n/en"

type Count = "pages" | "slides" | "sheets"

type Label = Exclude<keyof typeof en, `${Count}.${string}`> | "common.retry"

/** Operations supplied by the app displaying a document. */
export type OfficePreviewHost = {
  t(key: Label, params?: { number: number }): string
  plural(key: Count, count: number): string
  openExternal(url: string): void
  copy(text: string): Promise<void>
}

export const OfficeHost = createContext<OfficePreviewHost>()

export function useOfficeHost() {
  const host = useContext(OfficeHost)

  if (!host) throw new Error("Office preview requires a host")

  return host
}
