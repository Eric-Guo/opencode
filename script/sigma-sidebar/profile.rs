// Compiled only into the scratch host. Never run the product entry point, start a service,
// connect to the synthetic server, run the network poller, or submit a prompt.
use crate::{App, appearance, launch, storage, windows};
use opencode_feature_settings::new_navigation::{NavMode, SidebarSort};
use rune::{Env, Runtime, render::cpu_boot};
use serde_json::json;

fn window(id: &str) -> App {
    App::new_window(windows::Window::new(id.into(), true))
}

pub fn run() {
    assert!(crate::dirs::rooted() && crate::flag("--no-local-server") && crate::flag("--read-only"));
    launch::supervised::enter();
    if std::env::var_os("SIGMA_PROFILE_PROBE").is_some() {
        launch::supervised::profile_probe();
    }
    crate::init_features();
    launch::defer();
    storage::start();
    storage::claimed();
    let read = || appearance::load_cached_settings().new_navigation;
    let peer = std::thread::spawn(read);
    let cached = read();
    assert_eq!(peer.join().unwrap(), cached);
    let packet = storage::boot_packet().map(|p| format!("{:?}", p.source));
    let mut app = window("one");
    let nav = &app.settings.new_navigation;
    let mut result = json!({
        "mode": nav.mode.name(), "sort": nav.sidebar_sort.name(),
        "open": *app.sidebar_open, "width": *app.sidebar_w,
        "cached": [cached.mode.name(), cached.sidebar_sort.name()],
        "scheme": format!("{:?}", app.settings.scheme),
        "supervised": launch::supervised::active(), "packet": packet,
    });
    match crate::arg("--probe").as_deref() {
        Some("appearance") => app.change_settings(|s| s.scheme = opencode_feature_settings::Scheme::Dark),
        Some("tabs") => app.change_settings(|s| s.new_navigation.mode = NavMode::Tabs),
        Some("pending") => {
            result["pending"] = json!(!storage::is_ready());
            result["peer"] = json!(window("two").settings.new_navigation == app.settings.new_navigation);
            app.change_settings(|s| s.new_navigation.sidebar_sort = SidebarSort::Manual);
            storage::join_for_headless();
            let other = window("three");
            result["after"] = json!(other.settings.new_navigation.sidebar_sort.name());
        }
        Some("manual") => app.change_settings(|s| {
            s.new_navigation.mode = NavMode::Sessions;
            s.new_navigation.sidebar_sort = SidebarSort::Manual;
        }),
        Some("collapse") => {
            *app.sidebar_w = 337.;
            *app.sidebar_open = false;
            app.poll_restore(true);
        }
        Some("wide" | "narrow") => {
            let narrow = crate::arg("--probe").as_deref() == Some("narrow");
            *app.sessions = opencode_kit::model::parse_sessions(&json!([
                {"id":"ses_new","title":"设计任务书","projectID":"demo","location":{"directory":"/demo"},"time":{"created":400,"updated":500}},
                {"id":"ses_old","title":"11 月设计进度周报","projectID":"demo","location":{"directory":"/demo"},"time":{"created":100,"updated":200}}
            ]));
            *app.tabs = vec![crate::tabs::Tab::session("ses_new", "", "")];
            opencode_i18n::set_locale("zh");
            let size = (if narrow { 620. } else { 1180. }, 860.);
            let mut rt = Runtime::new(app, crate::view_app, size, Env::new(false, 1.));
            for font in crate::fonts() { rt.add_static_font(font); }
            let families = appearance::launch_families();
            rt.set_font_families(families.0, families.1);
            cpu_boot::attach_text(&mut rt.text.atlas);
            rt.frame(0.016);
            if narrow {
                rt.frame(0.016);
                result["narrow"] = json!(rt.state.narrow() && rt.find("nav-search").is_none());
                rt.click("narrow-tabs-trigger");
                rt.frame(0.016);
                result["drawer"] = json!(rt.find("narrow-tabs-drawer").is_some());
                rt.set_viewport((1180., 860.), 1.);
                rt.frame(0.016);
                rt.update(|s, tx| { crate::narrow::settle(s, tx); });
                rt.settle_all();
                rt.frame(0.016);
            }
            result["wideOpen"] = json!(*rt.state.sidebar_open);
            let rows = rt.elements().into_iter().filter_map(|e| {
                // The collapsed sidebar can stay mounted to the left of the viewport.
                if e.rect[0] + e.rect[2] <= 0. { return None; }
                let k = e.key?;
                (k.starts_with("nav-row-") || k.starts_with("sec-tab-") || matches!(k.as_str(), "nav-search" | "nav-new" | "nav-home"))
                    .then(|| json!([k, e.label, e.rect]))
            }).collect::<Vec<_>>();
            result["rows"] = json!(rows);
            if let Some(path) = crate::arg("--capture") {
                cpu_boot::fill_masks(&mut rt.text.atlas, 1);
                let scene = cpu_boot::Scene::new(&rt.instances, &rt.text.atlas, &rt.images, (1180, 860), [1.; 4])
                    .spatial_nodes(rt.spatial_nodes());
                let mut px = vec![0; 1180 * 860 * 4];
                cpu_boot::paint(&scene, &mut cpu_boot::Target::new(&mut px, 1180, 860), 1).unwrap();
                for p in px.chunks_exact_mut(4) { p.swap(0, 2); }
                rune::render::write_png(path.as_ref(), 1180, 860, &px).unwrap();
            }
            if rt.find("nav-search").is_some_and(|(x, _)| x > 0.) {
                rt.click("nav-search");
                result["search"] = json!(rt.state.kernel.slots.get(&crate::switcher::SWITCHER).is_open());
            }
        }
        Some("second") => {
            storage::join_for_headless();
            result["deferred"] = json!(storage::seed_deferred());
            let other = window("two");
            result["second"] = json!(other.settings.new_navigation == app.settings.new_navigation
                && *other.sidebar_open == *app.sidebar_open && *other.sidebar_w == *app.sidebar_w);
        }
        _ => {}
    }
    storage::close();
    println!("{result}");
}
