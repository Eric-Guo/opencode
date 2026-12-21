import { Predicate } from "effect"

type JsonValue = string | number | boolean | null | JsonValue[] | ChartOption

export type ChartOption = { [key: string]: JsonValue }

// Match the default-color placeholder or consume a whole JSON string, including escaped quotes.
const DEFAULT_COLOR_CALLBACK =
  /("color"\s*:\s*)function\s*\(\s*\)\s*\{\s*return[ \t]+undefined\s*(?:;\s*)?\}|"(?:\\[\s\S]|[^"\\])*"/g

const SERIES = new Set([
  "line",
  "bar",
  "pie",
  "scatter",
  "effectScatter",
  "radar",
  "tree",
  "treemap",
  "sunburst",
  "boxplot",
  "candlestick",
  "heatmap",
  "graph",
  "sankey",
  "funnel",
  "gauge",
  "pictorialBar",
  "themeRiver",
  "parallel",
  "lines",
  "chord",
])

export type ChartOptions =
  | { kind: "chart"; option: ChartOption }
  | { kind: "error"; reason: "invalid" | "unsupported" | "unsafe" }
  | { kind: "code" }

export function isChartObject(value: JsonValue | undefined): value is ChartOption {
  return Predicate.isObject(value) && !Array.isArray(value)
}

function list(value: JsonValue | undefined): JsonValue[] {
  return Array.isArray(value) ? value : value === undefined ? [] : [value]
}

function hasRegex(value: JsonValue): boolean {
  if (Array.isArray(value)) return value.some(hasRegex)

  return isChartObject(value) && (Object.hasOwn(value, "reg") || Object.values(value).some(hasRegex))
}

// Work exclusively on a freshly parsed JSON tree. Never pass message/store objects to ECharts.
function normalize(value: JsonValue, resource = false): JsonValue {
  if (resource && Predicate.isString(value) && (value.startsWith("image://") || /^\s*url\s*\(/i.test(value))) {
    return "none"
  }

  if (Array.isArray(value)) {
    return value.map((item) => normalize(item, resource))
  }

  if (!isChartObject(value)) return value

  for (const key of Object.keys(value)) {
    const child = value[key]

    if (["__proto__", "constructor", "prototype", "link", "sublink", "href", "image"].includes(key)) {
      delete value[key]
      continue
    }

    value[key] = normalize(child, resource || key === "symbol" || key === "icon" || /(?:color|fill|stroke)$/i.test(key))

    if (key === "tooltip") {
      for (const tooltip of list(child)) {
        if (!isChartObject(tooltip)) continue
        tooltip.renderMode = "richText"
        delete tooltip.extraCssText
        delete tooltip.appendTo

        if (Predicate.isString(tooltip.formatter)) {
          tooltip.formatter = tooltip.formatter.replace(/<br(?: ?\/)?>/gi, "\n")
        }
      }
    }

    if (key === "toolbox") {
      for (const toolbox of list(child)) {
        if (!isChartObject(toolbox) || !isChartObject(toolbox.feature)) continue
        delete toolbox.feature.dataView
        const save = toolbox.feature.saveAsImage

        if (isChartObject(save)) {
          save.name = "chart"
          save.type = "png"
        }
      }
    }
  }

  return value
}

export function parseChartOptions(source: string, language: string): ChartOptions {
  const explicit = language.toLowerCase() === "echarts"

  if (!explicit && language.toLowerCase() !== "json") return { kind: "code" }

  let value: JsonValue

  try {
    const input =
      explicit && source.includes("function")
        ? source.replace(DEFAULT_COLOR_CALLBACK, (token, property: string | undefined) =>
            property ? `${property}null` : token,
          )
        : source

    value = JSON.parse(input)
  } catch {
    return explicit ? { kind: "error", reason: "invalid" } : { kind: "code" }
  }

  if (!isChartObject(value)) return explicit ? { kind: "error", reason: "invalid" } : { kind: "code" }
  const series = list(value.series)

  const recognized =
    series.length > 0 &&
    series.every((item) => isChartObject(item) && Predicate.isString(item.type) && SERIES.has(item.type))

  const dataset = list(value.dataset)

  const data =
    dataset.some(isChartObject) ||
    series.some((item) => isChartObject(item) && (Array.isArray(item.data) || Array.isArray(item.nodes)))

  if (!explicit && (!recognized || !data)) return { kind: "code" }

  if (
    !recognized ||
    value.baseOption ||
    value.options ||
    value.media ||
    value.geo ||
    series.some((item) => isChartObject(item) && item.coordinateSystem === "geo")
  ) {
    return { kind: "error", reason: "unsupported" }
  }

  try {
    for (const item of dataset) {
      if (!isChartObject(item)) continue

      for (const transform of list(item.transform)) {
        if (hasRegex(transform)) return { kind: "error", reason: "unsafe" }

        if (!isChartObject(transform) || (transform.type !== "filter" && transform.type !== "sort")) {
          return { kind: "error", reason: "unsupported" }
        }
      }
    }

    normalize(value)
  } catch {
    // Excessively nested input must not interrupt rendering of the rest of the conversation.
    return { kind: "error", reason: "invalid" }
  }

  return { kind: "chart", option: value }
}
