//! Data-only subset of fenced ECharts options. Unknown keys fall back to source.
use opencode_ui::palette::Pal;
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Options {
    x_axis: Categories,
    y_axis: Axis,
    series: [Series; 1],
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Categories {
    r#type: String,
    data: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Axis {
    r#type: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Series {
    r#type: String,
    data: Vec<f64>,
}

pub(crate) fn render(p: &Pal, language: &str, source: &str) -> Option<rune::El> {
    if !language.eq_ignore_ascii_case("echarts") || source.len() > 16_384 {
        return None;
    }
    let options: Options = serde_json::from_str(source).ok()?;
    let [series] = options.series;
    let labels = options.x_axis.data;
    if options.x_axis.r#type != "category"
        || options.y_axis.r#type != "value"
        || series.r#type != "bar"
        || !(1..=12).contains(&labels.len())
        || labels.len() != series.data.len()
        || labels
            .iter()
            .any(|s| s.trim().is_empty() || s.len() > 80 || s.contains(char::is_control))
        || series.data.iter().any(|v| !(0.0..=1e12).contains(v))
    {
        return None;
    }
    Some(opencode_agent_7777_rs::bars(p, &labels, &series.data))
}
