pub mod automations;
pub mod browser;
pub mod code_view;
pub mod egg;
pub mod files;
pub mod glitch;
pub mod mcp_apps;
#[cfg(feature = "office")]
pub mod office;
pub mod review;
#[cfg(feature = "sigma-step1")]
pub(crate) mod sigma;
#[cfg(all(target_os = "macos", any(feature = "sigma-dev", feature = "sigma-step1")))]
#[path = "sigma/chart.rs"]
pub(crate) mod sigma_chart;
#[cfg(all(target_os = "macos", feature = "sigma-dev", not(feature = "sigma-step1")))]
pub(crate) mod sigma_dev;
pub(crate) mod split;
pub mod terminal;
pub mod updater;

// The registration macro emits a linker section. Keep it outside Automations,
// which forbids unsafe attributes even in macro expansions.
#[cfg(all(not(target_arch = "wasm32"), feature = "stories"))]
mod automation_scenes {
    use super::automations::{story, view};
    use crate::stories::{Story, stage};

    rune_register::register!(crate::stories::STORY_LIST: Story = [
        Story {
            path: "Shell/Automations",
            scene: |s| {
                story::setup_default(s);
                stage(s, |s, p| view::page(s, p, [980.0, 640.0]));
            },
            knobs: &[],
            keys: story::KEYS,
            variants: story::VARIANTS,
        },
    ]);
    rune_register::register!(crate::scenes::SCENE_LIST: crate::scenes::Scene = [
        ("automations", story::setup_default),
        ("automations-workbench", story::setup_workbench),
        ("automations-empty", story::setup_empty),
        ("automations-long-prompt", story::setup_long),
        ("automations-long-prompt-open", story::setup_long_open),
        ("automations-failed", story::setup_failed),
        ("automations-edit", story::setup_edit),
        ("session-automations", story::setup_session),
    ]);
}
