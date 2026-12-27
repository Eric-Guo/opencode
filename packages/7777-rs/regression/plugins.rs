use super::*;
use rune::{Key, KeyEvent};

#[test]
fn claiming_plugin_owns_card() {
    PLUGIN.set(Plugin::Claim);
    let mut rt = mount(build(&fence()));
    draw(&mut rt, 0);
    assert_eq!(count(&rt, "claimed"), 1);
    assert_eq!(count(&rt, "code-actions"), 0);
    assert_eq!(CALLS.get(), 1);
}

fn native_card(plugin: Plugin) {
    PLUGIN.set(plugin);
    let source = BODY.lines().map(str::trim).collect::<String>();
    let mut rt = mount(build(&format!("```echarts\n{source}\n```")));
    let clipboard = rune::clipboard::memory();
    rt.use_clipboard(&clipboard);
    draw(&mut rt, 1);
    assert_eq!(CALLS.get(), usize::from(plugin == Plugin::Decline));
    rt.update(|_, tx| tx.focus("chart-data", true));
    draw(&mut rt, 1);
    rt.key(KeyEvent::from(Key::Tab));
    draw(&mut rt, 1);
    rt.key(KeyEvent::from(Key::Enter));
    draw(&mut rt, 1);
    assert!(
        rt.elements()
            .iter()
            .any(|el| el.focused && el.label.as_deref() == Some("隐藏源码"))
    );
    assert_eq!(
        count(&rt, "extra-action"),
        usize::from(plugin == Plugin::Action)
    );
    assert_eq!(count(&rt, "wrap"), 1);
    let copy = rt
        .elements()
        .into_iter()
        .find(|el| el.path.ends_with("code-actions/copy"))
        .unwrap();
    let [x, y, w, h] = copy.rect;
    rt.pointer_move(x + w / 2., y + h / 2.);
    rt.frame(0.016);
    rt.pointer_down(x + w / 2., y + h / 2.);
    rt.pointer_up(x + w / 2., y + h / 2.);
    rt.frame(0.016);
    assert_eq!(clipboard.text().as_deref(), Some(&source));
}

#[test]
fn declining_plugin() {
    native_card(Plugin::Decline)
}
#[test]
fn action_only() {
    native_card(Plugin::Action)
}
#[test]
fn absent() {
    native_card(Plugin::None)
}
