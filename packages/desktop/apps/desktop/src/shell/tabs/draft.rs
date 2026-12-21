use crate::{App, Route, tabs::Tab};
use rune::Tx;

impl App {
    /// Drops empty draft tabs (other than `keep`) and clears their parked/history entries.
    fn prune_empty_drafts(&mut self, keep: Option<&str>) {
        let stale: Vec<String> = self
            .tabs
            .iter()
            .filter(|t| {
                t.is_draft() && keep != Some(t.id.as_str()) && !self.draft_has_content(&t.id)
            })
            .map(|t| t.id.clone())
            .collect();
        if stale.is_empty() {
            return;
        }
        self.tabs
            .retain(|t| !stale.iter().any(|id| t.is_draft() && t.id == *id));
        for id in stale {
            self.dispose_empty_draft_state(id);
        }
    }

    pub(crate) fn new_draft_tab(&mut self, tx: &mut Tx) {
        *self.opening = None;
        self.open_draft_tab();
        #[cfg(all(target_os = "macos", feature = "sigma-step1"))]
        if let Route::Draft(id) = &*self.route
            && matches!(crate::surfaces::sigma::recovery::owner(id), Some("7777" | "cybros-bi"))
            && self.composer.focused && crate::auto_focus_composer(tx)
        {
            tx.focus("prompt", tx.by_keys());
        }
        crate::view::sidebar::rows::start_at_top(self, tx);
    }

    /// Adds a "New session" draft tab in the last folder picked and shows it (`newDraft`).
    ///
    /// In session-list layouts (`uses_drafts_section`), where inactive empty drafts are omitted
    /// from the sidebar, reuses an already-active empty draft on the active server and prunes stale
    /// empty drafts so repeated "New session" clicks never accumulate hidden empty tabs.
    pub(crate) fn open_draft_tab(&mut self) {
        #[cfg(all(target_os = "macos", feature = "sigma-step1"))]
        if let Some(name) = crate::surfaces::sigma::recovery::new_agent(self) {
            self.open_draft_for(name);
        }
        #[cfg(not(all(target_os = "macos", feature = "sigma-step1")))]
        self.open_draft_for("build");
    }

    pub(crate) fn open_draft_for(&mut self, _agent: &str) {
        self.clear_header_launch();
        let dir = (*self.default_dir).clone();
        let here = crate::servers::runtime::active(self).clone();
        let reused = self.uses_drafts_section() && {
            let current_empty = match &*self.route {
                Route::Draft(id) if !self.draft_has_content(id) => self
                    .tabs
                    .iter()
                    .find(|t| t.is_draft() && t.id == *id && t.server == here)
                    .filter(|_| {
                        #[cfg(all(target_os = "macos", any(feature = "sigma-step1", feature = "sigma-dev")))]
                        return crate::surfaces::draft_owner(id).map_or(
                            !cfg!(feature = "sigma-step1") && _agent == "build",
                            |agent| agent == _agent,
                        );
                        #[cfg(not(all(target_os = "macos", any(feature = "sigma-step1", feature = "sigma-dev"))))]
                        true
                    })
                    .map(|t| t.id.clone()),
                _ => None,
            };
            self.prune_empty_drafts(current_empty.as_deref());
            if let Some(id) = current_empty.as_deref()
                && let Some(tab) = self.tabs.iter_mut().find(|t| t.is_draft() && t.id == id)
                && tab.directory != dir
            {
                tab.directory.clone_from(&dir);
                self.forget_new_worktree();
            }
            current_empty.is_some()
        };
        if !reused {
            let id = crate::tabs::draft_id();
            #[cfg(all(target_os = "macos", any(feature = "sigma-step1", feature = "sigma-dev")))]
            let id = if cfg!(feature = "sigma-step1") || matches!(_agent, "7777" | "cybros-bi") {
                format!("draft_sigma_{_agent}_{id}")
            } else {
                id
            };
            self.tabs.push(Tab::draft(id.clone(), dir.clone()));
            *self.route = Route::Draft(id);
        }
        let _ = self.show_draft();
        self.apply_default_destination();
        #[cfg(all(target_os = "macos", feature = "sigma-step1"))]
        {
            use crate::pickers::PickerHost as _;
            self.commit_selection(self.selection(), crate::pickers::Kind::Agent);
        }
        // Official's `LocationProvider` (`workspaces/location.tsx:63-64`) resolves the draft's
        // directory on mount, bumping the project's `time.active` above untouched projects.
        if let Some(pid) = self.project_at(&dir).map(|p| p.id.clone()) {
            self.touch_project(&pid);
        }
        self.composer.focused = self.fixture_run.stage.is_none()
            && !crate::location_missing::replaces_composer(self)
            && !session_view::style::touch_controls();
        self.save_tabs();
    }
}
