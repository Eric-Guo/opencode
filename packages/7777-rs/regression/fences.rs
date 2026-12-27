use super::*;

#[test]
fn ambiguous_or_noncanonical() {
    let f = fence();
    for src in [
        format!("{f}\n\n{f}"),
        f.replace("echarts", "json"),
        f.replace("echarts", "ECharts"),
        f.replace("```", "~~~"),
        f.replace("echarts", "echarts opt"),
        f.replace("\n", "\r\n"),
        f.trim_end_matches("```").to_owned(),
    ] {
        let mut rt = mount(build(&src));
        draw(&mut rt, 0);
        assert!(count(&rt, "code-actions") >= 1);
    }
}

#[test]
fn mixed_identical_fences() {
    let f = fence();
    for other in [
        f.replace("```", "~~~"),
        f.replace("echarts", "echarts opt"),
        f.replace("echarts", "json"),
    ] {
        for (src, first) in [
            (format!("{other}\n\n{f}"), false),
            (format!("{f}\n\n{other}"), true),
        ] {
            let mut rt = mount(build(&src));
            draw(&mut rt, 1);
            assert_eq!(count(&rt, "code-actions"), 1);
            let y = |key| {
                rt.elements()
                    .into_iter()
                    .find(|e| e.key.as_deref() == Some(key))
                    .unwrap()
                    .rect[1]
            };
            assert_eq!(y("chart-data") < y("code-actions"), first);
        }
    }
}

#[test]
fn diagram_before_report() {
    let mut rt = mount(build(&format!(
        "报告\n\n```mermaid\ngraph LR\n A --> B\n```\n\n{}\n\n后续。",
        fence()
    )));
    draw(&mut rt, 1);
    assert!(
        rt.elements()
            .iter()
            .any(|e| e.text.as_deref() == Some("后续。"))
    );
}

#[test]
fn distinct_rows() {
    let mut app = build(&fence());
    app.talk.messages.extend(parse_messages(&serde_json::json!({"data":[
        {"type":"user","id":"msg_next","text":"继续","time":{"created":4}},
        {"type":"assistant","id":"msg_more","agent":"7777","time":{"created":5,"completed":6},"content":[{"type":"text","text":fence()}]}
    ]})));
    let mut rt = mount(app);
    draw(&mut rt, 2);
    let path = |rt: &Runtime<App>, id: &str, key: &str| {
        rt.elements()
            .into_iter()
            .find(|e| e.path.contains(id) && e.path.ends_with(key))
            .map(|e| e.path)
    };
    let band = path(&rt, "msg_more", "-band-1").unwrap();
    let [x, y, w, h] = rt
        .elements()
        .into_iter()
        .find(|e| e.path == band)
        .unwrap()
        .rect;
    rt.pointer_move(x + w / 2., y + h / 2.);
    draw(&mut rt, 2);
    let readings = rt
        .elements()
        .into_iter()
        .filter(|e| e.path.contains("/readout/"))
        .filter_map(|e| e.text.map(|t| (e.path.contains("msg_more"), t)))
        .collect::<Vec<_>>();
    assert_eq!(readings, [(true, "结构".into()), (true, "72".into())]);
    let source = path(&rt, "msg_more", "chart-source").unwrap();
    let scope = source.rsplit_once('/').unwrap().0;
    rt.update(|_, tx| tx.focus_in_path(scope, "chart-source", true));
    draw(&mut rt, 2);
    rt.key(rune::KeyEvent::from(rune::Key::Enter));
    draw(&mut rt, 2);
    assert!(rt.elements().iter().any(|e| e.focused && e.path == source));
    assert!(path(&rt, "msg_more", "code-actions").is_some());
    assert!(path(&rt, "msg_report", "code-actions").is_none());
    rt.click(&path(&rt, "msg_report", "chart-data").unwrap());
    draw(&mut rt, 2);
    assert!(path(&rt, "msg_report", "chart-table").is_some());
    assert!(path(&rt, "msg_more", "chart-table").is_none());
}
