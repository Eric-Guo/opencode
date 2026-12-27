use super::*;

#[test]
fn session_metadata() {
    let mut app = build(&fence());
    let session = app.session.take();
    let mut rt = mount(app);
    draw(&mut rt, 0);
    draw(&mut rt, 0);
    assert!(rt.state.hits.get() > 0);
    let old = rt.state.code_wrap_session_stamp(ID);
    rt.state.session = session;
    draw(&mut rt, 1);
    assert_ne!(old, rt.state.code_wrap_session_stamp(ID));
    let frames = rt.state.frames.get();
    assert!(frames > 0);
    for _ in 0..4 {
        draw(&mut rt, 1);
    }
    assert_eq!(rt.state.frames.get(), frames);
    rt.state.session.as_mut().unwrap().agent = "other".into();
    draw(&mut rt, 0);
    rt.state.session.as_mut().unwrap().agent = "7777".into();
    draw(&mut rt, 1);
}

#[test]
fn directory_and_host() {
    let mut rt = mount(build(&fence()));
    draw(&mut rt, 1);
    rt.state.session.as_mut().unwrap().directory = "/wrong".into();
    draw(&mut rt, 0);
    rt.state.session.as_mut().unwrap().directory = "/fixture/agent7777".into();
    draw(&mut rt, 1);
    rt.state.source = Tracked::new(Source::Other);
    draw(&mut rt, 0);
    rt.state.source = Tracked::new(Source::Live {});
    draw(&mut rt, 0);
    rt.state.source = Tracked::new(Source::Fixture);
    draw(&mut rt, 1);
}

#[test]
fn reply_agent() {
    let mut app = build(&fence());
    app.reply().agent = None;
    let part = app.reply().part_gen(0).unwrap();
    let mut rt = mount(app);
    draw(&mut rt, 0);
    for (name, n) in [("7777", 1), ("other", 0), ("7777", 1)] {
        rt.state.reply().agent = Some(name.into());
        draw(&mut rt, n);
        assert_eq!(rt.state.reply().part_gen(0), Some(part));
    }
}

#[test]
fn completion_and_interruption() {
    let mut rt = mount(build(&fence()));
    draw(&mut rt, 1);
    rt.state.reply().completed = None.into();
    draw(&mut rt, 0);
    rt.state.reply().completed = Some(3).into();
    draw(&mut rt, 1);
    for reason in ["Interrupted", "Error"] {
        rt.state.reply().set_error(Some(reason.into()));
        draw(&mut rt, 0);
        rt.state.reply().clear_error_state();
        draw(&mut rt, 1);
    }
}

#[test]
fn streaming_then_historical() {
    let mut app = build(&fence());
    app.busy = true;
    app.reply().completed = None.into();
    let mut rt = mount(app);
    draw(&mut rt, 0);
    rt.state.reply().completed = Some(3).into();
    rt.state.busy = false;
    rt.state.version += 1;
    draw(&mut rt, 1);
    rt.state.busy = true;
    rt.state.talk.messages.extend(parse_messages(&serde_json::json!({"data":[
        {"type":"user","id":"msg_next","text":"继续","time":{"created":4}},
        {"type":"assistant","id":"msg_more","agent":"7777","time":{"created":5},"content":[{"type":"text","text":fence()}]}
    ]})));
    rt.state.version += 1;
    draw(&mut rt, 1);
    assert!(
        rt.elements()
            .iter()
            .any(|e| e.path.contains("msg_report") && e.path.ends_with("chart-data"))
    );
}

#[test]
fn user_and_reasoning_are_never_decorated() {
    let mut app = build("说明");
    app.talk.messages = parse_messages(&serde_json::json!({"data":[
        {"type":"user","id":"msg_prompt","time":{"created":1},"text":fence()},
        {"type":"assistant","id":"msg_report","time":{"created":2,"completed":3},"agent":"7777","content":[
            {"type":"reasoning","time":{"created":2,"completed":3},"text":fence()},
            {"type":"text","text":"说明"}]}
    ]}));
    let mut rt = mount(app);
    draw(&mut rt, 0);
    rt.click("trigger");
    draw(&mut rt, 0);
    assert_eq!(count(&rt, "code-actions"), 2);
}
