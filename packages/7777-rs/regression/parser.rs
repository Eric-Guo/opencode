use opencode_agent_7777_rs::chart::{self, parse};
const SOURCE: &str = include_str!("chart.json");

#[test]
fn canonical_source() {
    let raw = SOURCE.trim_end_matches('\n');
    let fence = format!("```echarts\n{raw}\n```");
    assert_eq!(
        chart::recognize(&format!("报告\n\n{fence}\n\n后续"))
            .unwrap()
            .source,
        raw
    );
    for other in [
        fence.replace("echarts", "json"),
        fence.replace("echarts", "mermaid"),
        format!("{fence}more"),
        format!("{fence}\n{fence}"),
        format!("> {fence}"),
        format!("```echarts\n{raw}"),
    ] {
        assert!(chart::recognize(&other).is_none());
    }
}

#[test]
fn chinese_report() {
    let bar = parse(SOURCE).expect("Chinese report");
    assert_eq!(bar.title, "各专业已完成图纸");
    assert_eq!(bar.name, "已完成");
    assert_eq!(bar.unit, "张");
    assert_eq!(
        bar.bars,
        [
            ("建筑".into(), 86),
            ("结构".into(), 72),
            ("机电".into(), 54)
        ]
    );
}

#[test]
fn unsupported_options() {
    for invalid in ["", "{bad}", "null", "{}", include_str!("weekly.json")] {
        assert!(parse(invalid).is_none());
    }
    for (from, to) in [
        ("86", "null"),
        ("86", "true"),
        ("86", "\"86\""),
        ("86", "1.25"),
        ("86", "1.0000000000000000000001"),
        ("86", "16777217"),
        ("86", "1e999"),
        ("86", "NaN"),
        ("86", "-16777217"),
        ("86", "2147483648"),
        ("86", "function(){return 1}"),
        ("bar", "line"),
        ("bar", "pie"),
        ("category", "time"),
        ("value", "log"),
        ("86, ", ""),
        ("建筑", "机电"),
        ("86, 72, 54", ""),
        ("建筑", "  "),
        ("建筑", "建\\n筑"),
        (
            "\"title\":",
            "\"graphic\":{\"image\":\"https://example.invalid/icon\"},\"title\":",
        ),
        (
            "\"title\":",
            "\"tooltip\":{\"formatter\":\"function(){}\"},\"title\":",
        ),
        ("\"title\":", "\"title\":{},\"title\":"),
        ("\"name\": \"张\"", "\"min\":50,\"name\": \"张\""),
        ("\"type\": \"bar\"", "\"markLine\":{},\"type\": \"bar\""),
        (
            "}]",
            "},{\"name\":\"b\",\"type\":\"bar\",\"data\":[1,2,3]}]",
        ),
    ] {
        assert!(SOURCE.contains(from));
        assert!(parse(&SOURCE.replace(from, to)).is_none(), "{from} -> {to}");
    }
    assert!(
        parse(&SOURCE.replace(r#"{"text": "各专业已完成图纸"}"#, r#"["各专业已完成图纸"]"#))
            .is_none()
    );
    assert!(
        parse(&SOURCE.replace(r#"{"type": "value", "name": "张"}"#, r#"["value", "张"]"#))
            .is_none()
    );
    assert!(parse(&SOURCE.replace("建筑", &"长".repeat(129))).is_none());
}

#[test]
fn bounds() {
    let max = format!("{SOURCE}{}", " ".repeat(65536 - SOURCE.len()));
    assert!(parse(&max).is_some());
    assert!(parse(&(max + " ")).is_none());
    assert!(parse(&SOURCE.replace("86", "-16777216")).is_some());
    assert!(parse(&SOURCE.replace("86", "16777216")).is_some());
    for n in 1..=201 {
        let names = (0..n)
            .map(|i| format!("\"{i}\""))
            .collect::<Vec<_>>()
            .join(",");
        let input = SOURCE
            .replace("\"建筑\", \"结构\", \"机电\"", &names)
            .replace("86, 72, 54", &vec!["1"; n].join(","));
        assert_eq!(parse(&input).map(|v| v.bars.len()), (n <= 200).then_some(n));
    }
}
