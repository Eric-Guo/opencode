use super::{RestoreRoute, Route};

pub(super) fn to_restore_route(route: &Route) -> RestoreRoute {
    match route {
        Route::Home | Route::Automations => RestoreRoute::Home,
        Route::Draft(id) => RestoreRoute::Draft(id.clone()),
        Route::Session { server, id } => RestoreRoute::Session {
            server: server.clone(),
            id: id.clone(),
        },
    }
}

pub(super) fn from_restore_route(route: RestoreRoute) -> Route {
    match route {
        RestoreRoute::Home => Route::Home,
        RestoreRoute::Draft(id) => Route::Draft(id),
        RestoreRoute::Session { server, id } => Route::Session { server, id },
    }
}
