//! Lossless subset of the 7777 renderer. Unknown fields may change the meaning
//! of the plot, so the whole fence stays code whenever a field is unsupported.
use serde::Deserialize;
use serde_json::value::RawValue;
use std::collections::HashSet;

pub struct BarChart {
    pub title: String,
    pub name: String,
    pub unit: String,
    pub bars: Vec<(String, i32)>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Options<'a> {
    #[serde(borrow)]
    title: &'a RawValue,
    x_axis: &'a RawValue,
    y_axis: &'a RawValue,
    series: [&'a RawValue; 1],
}

// Serde can also decode a struct from a positional array. ECharts requires
// objects here. Check the shape on borrowed slices before decoding fields,
// retaining duplicate-key rejection and exact integer parsing.
fn object<'a, T: Deserialize<'a>>(raw: &'a str) -> Option<T> {
    if !raw.trim_start().starts_with('{') {
        return None;
    }
    serde_json::from_str(raw).ok()
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Title {
    text: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Categories {
    r#type: String,
    data: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Values {
    r#type: String,
    name: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Series {
    r#type: String,
    name: String,
    data: Vec<i32>,
}

fn label(s: &str) -> bool {
    !s.trim().is_empty() && s.chars().count() <= 128 && !s.contains(char::is_control)
}

/// Borrow both the exact payload and the document through its closing fence.
/// The renderer uses the latter to resolve the block with its own Markdown dialect.
pub struct Fence<'a> {
    pub through: &'a str,
    pub source: &'a str,
    pub data: BarChart,
}

pub fn recognize(src: &str) -> Option<Fence<'_>> {
    let (before, rest) = src.split_once("```echarts\n")?;
    if !before.is_empty() && !before.ends_with('\n') {
        return None;
    }
    // A single standalone, LF-delimited candidate per reply part. Leave
    // repeated identical blocks as code instead of coupling their controls.
    let (source, tail) = rest.split_once("\n```")?;
    if !(tail.is_empty() || tail.starts_with('\n')) || tail.contains("```echarts\n") {
        return None;
    }
    Some(Fence {
        through: &src[..src.len() - tail.len()],
        source,
        data: parse(source)?,
    })
}

pub fn parse(source: &str) -> Option<BarChart> {
    if source.len() > 64 * 1024 {
        return None;
    }
    let options: Options = object(source)?;
    let title: Title = object(options.title.get())?;
    let x: Categories = object(options.x_axis.get())?;
    let y: Values = object(options.y_axis.get())?;
    let series: Series = object(options.series[0].get())?;
    let names = x.data;
    if x.r#type != "category"
        || y.r#type != "value"
        || series.r#type != "bar"
        || !(1..=200).contains(&names.len())
        || names.len() != series.data.len()
        || !label(&title.text)
        || !label(&y.name)
        || !label(&series.name)
        // Rune uses f32 geometry. Keep the contiguous exact integer range.
        || series.data.iter().any(|n| n.unsigned_abs() > 1 << 24)
    {
        return None;
    }
    let mut seen = HashSet::with_capacity(names.len());
    if names.iter().any(|name| !label(name) || !seen.insert(name)) {
        return None;
    }
    Some(BarChart {
        title: title.text,
        name: series.name,
        unit: y.name,
        bars: names.into_iter().zip(series.data).collect(),
    })
}
