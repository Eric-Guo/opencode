// Native counterparts of the background wake and permission cases in cli/test/acp (#74441).
use std::sync::Arc;

use serde_json::{Value, json};

use crate::permission::{allow_once, decisions, question};
use crate::wire::{
    Reply, Wire, WireOptions, child_created, delivered, durable_event, ephemeral_event, events, interrupted, lock,
    make_session, permission_asked, start_session, step_ended, succeeded, text_delta, tokens, tool_called,
    tool_started, tool_succeeded, turn,
};

fn chunks(acp: &Wire) -> Vec<Value> {
    acp.turn_updates()
        .into_iter()
        .filter_map(|row| {
            let update = &row["update"];
            (update["sessionUpdate"] == "agent_message_chunk").then(|| update["content"]["text"].clone())
        })
        .collect()
}

async fn wait_for_text(acp: &Wire, text: &str) {
    acp.wait_for_update(text, |row| row["update"]["content"]["text"] == text).await;
}

#[tokio::test]
async fn streams_successive_wakes_after_end_turn_without_a_tracked_child_or_shell() {
    let acp = start_session(
        WireOptions {
            on_prompt: Some(events(|call| {
                turn(&call.session_id, &call.id, vec![text_delta(&call.session_id, &call.id, &call.text, 0)])
            })),
            ..WireOptions::default()
        },
        json!({}),
    )
    .await;
    let id = &acp.session_id;
    assert_eq!(acp.prompt(id, "launch").await.unwrap()["stopReason"], "end_turn");
    acp.server.send(&turn(id, "msg_event", vec![text_delta(id, "msg_event_reply", "event reply", 0)]));
    acp.server.send(&turn(id, "msg_media", vec![text_delta(id, "msg_media_reply", "media reply", 0)]));
    wait_for_text(&acp, "media reply").await;
    assert_eq!(acp.prompt(id, "next").await.unwrap()["stopReason"], "end_turn");
    assert_eq!(chunks(&acp), ["launch", "event reply", "media reply", "next"]);
}

#[tokio::test]
async fn streams_a_wake_that_starts_during_admission_of_the_next_prompt() {
    let acp = start_session(
        WireOptions {
            on_prompt: Some(events(|call| {
                let id = &call.session_id;
                if call.count == 1 {
                    return turn(id, &call.id, vec![]);
                }
                let mut events = vec![delivered(id, "msg_wake"), text_delta(id, "msg_background", "background", 0)];
                events.extend(turn(id, &call.id, vec![text_delta(id, "msg_next", "next", 0)]));
                events
            })),
            ..WireOptions::default()
        },
        json!({}),
    )
    .await;
    let id = &acp.session_id;
    acp.prompt(id, "launch").await.unwrap();
    assert_eq!(acp.prompt(id, "next").await.unwrap()["stopReason"], "end_turn");
    assert_eq!(chunks(&acp), ["background", "next"]);
}

#[tokio::test]
async fn a_slash_command_leaves_an_active_wake_streaming() {
    let acp = start_session(WireOptions::default(), json!({})).await;
    let id = &acp.session_id;
    acp.prompt(id, "launch").await.unwrap();
    acp.server.send(&[delivered(id, "msg_wake"), text_delta(id, "msg_reply", "before", 0)]);
    wait_for_text(&acp, "before").await;
    assert_eq!(acp.prompt(id, "/review").await.unwrap()["stopReason"], "end_turn");
    acp.server.send(&[text_delta(id, "msg_reply", "after", 0), succeeded(id)]);
    acp.prompt(id, "next").await.unwrap();
    assert_eq!(chunks(&acp), ["before", "after"]);
}

#[tokio::test]
async fn streams_the_rest_of_an_active_wake_until_the_new_prompt_is_delivered() {
    let acp = start_session(
        WireOptions {
            on_prompt: Some(events(|call| {
                let id = &call.session_id;
                if call.count == 1 {
                    return turn(id, &call.id, vec![]);
                }
                let mut events = vec![
                    text_delta(id, "msg_reply", "during admission", 0),
                    step_ended(id, "msg_reply", "length", tokens(3)),
                ];
                events.extend(turn(id, &call.id, vec![text_delta(id, "msg_next", "next", 0)]));
                events
            })),
            ..WireOptions::default()
        },
        json!({}),
    )
    .await;
    let id = &acp.session_id;
    acp.prompt(id, "launch").await.unwrap();
    acp.server.send(&[delivered(id, "msg_wake"), text_delta(id, "msg_reply", "before", 0)]);
    wait_for_text(&acp, "before").await;
    assert_eq!(acp.prompt(id, "next").await.unwrap(), json!({"stopReason":"end_turn","_meta":{}}));
    assert_eq!(chunks(&acp), ["before", "during admission", "next"]);
}

fn interruptible() -> WireOptions {
    WireOptions {
        on_prompt: Some(events(|call| {
            let id = &call.session_id;
            if call.text == "hold" {
                return vec![delivered(id, &call.id), text_delta(id, "msg_held", "working", 0)];
            }
            turn(id, &call.id, vec![child_created("ses_child", id, "Child")])
        })),
        on_interrupt: Some(Arc::new(|id| Box::pin(async move { vec![interrupted(&id)] }))),
        ..WireOptions::default()
    }
}

#[tokio::test]
async fn streams_a_later_wake_after_cancelling_a_prompt_without_a_tracked_child_or_shell() {
    let acp = start_session(interruptible(), json!({})).await;
    let id = &acp.session_id;
    let prompt = acp.begin_prompt("hold");
    wait_for_text(&acp, "working").await;
    acp.notify("session/cancel", json!({"sessionId":id}));
    assert_eq!(prompt.await.unwrap()["stopReason"], "cancelled");
    acp.server.send(&turn(id, "msg_notice", vec![text_delta(id, "msg_wake", "after cancel", 0)]));
    wait_for_text(&acp, "after cancel").await;
    assert_eq!(chunks(&acp), ["working", "after cancel"]);
}

fn pending() -> Reply {
    Reply::UntilCancelled(json!({ "outcome": { "outcome": "cancelled" } }))
}

fn accept() -> Reply {
    Reply::Result(json!({ "action": "accept", "content": { "q0": "Bun" } }))
}

async fn wait_for_permission(acp: &Wire) {
    acp.until("pending permission", || (lock(&acp.permissions).len() == 1).then_some(())).await;
}

fn withdrawn(acp: &Wire) -> usize {
    lock(&acp.received).iter().filter(|message| message["method"] == "$/cancel_request").count()
}

async fn wait_for_withdrawal(acp: &Wire) {
    acp.until("permission withdrawal", || (withdrawn(acp) == 1).then_some(())).await;
    assert!(decisions(acp).is_empty());
}

fn answer_first(acp: &Wire) {
    assert_eq!(withdrawn(acp), 0);
    assert!(decisions(acp).is_empty());
    let id = lock(&acp.received).iter().find(|m| m["method"] == "session/request_permission").unwrap()["id"].clone();
    let Reply::Result(result) = allow_once() else { unreachable!() };
    acp.send(json!({ "jsonrpc": "2.0", "id": id, "result": result }));
}

fn answered_elsewhere(session: &str, request: &str) -> Value {
    ephemeral_event("permission.replied", json!({ "sessionID": session, "requestID": request, "reply": "once" }))
}

fn tool_permission(session: &str, id: &str, call: &str) -> Value {
    permission_asked(session, id, json!({ "source": { "type": "tool", "messageID": "msg_tools", "id": call } }))
}

#[tokio::test]
async fn withdraws_a_childs_permission_settled_elsewhere_after_a_sibling_wakes_the_parent() {
    let acp = start_session(
        WireOptions {
            on_prompt: Some(events(|call| {
                let id = &call.session_id;
                turn(
                    id,
                    &call.id,
                    vec![child_created("ses_first", id, "First"), child_created("ses_second", id, "Second")],
                )
            })),
            permission: Some(Arc::new(|_| pending())),
            ..WireOptions::default()
        },
        json!({}),
    )
    .await;
    let id = &acp.session_id;
    acp.prompt(id, "launch").await.unwrap();
    acp.server.send(&[permission_asked("ses_first", "perm_first", json!({}))]);
    wait_for_permission(&acp).await;
    acp.server.send(&[succeeded("ses_second")]);
    acp.server.send(&turn(id, "msg_second", vec![]));
    acp.server.send(&[answered_elsewhere("ses_first", "perm_first"), succeeded("ses_first")]);
    acp.server.send(&turn(id, "msg_first", vec![text_delta(id, "msg_reply", "first finished", 0)]));
    wait_for_text(&acp, "first finished").await;
    wait_for_withdrawal(&acp).await;
}

#[tokio::test]
async fn keeps_a_wakes_outstanding_child_permissions_across_a_new_prompt() {
    let acp = start_session(
        WireOptions {
            permission: Some(Arc::new(|request| {
                if request["toolCall"]["toolCallId"] == "ses_first:perm_first" {
                    return pending();
                }
                allow_once()
            })),
            ..WireOptions::default()
        },
        json!({}),
    )
    .await;
    let id = &acp.session_id;
    acp.prompt(id, "launch").await.unwrap();
    acp.server.send(&turn(
        id,
        "msg_wake",
        vec![
            child_created("ses_first", id, "First"),
            child_created("ses_second", id, "Second"),
            permission_asked("ses_first", "perm_first", json!({})),
            permission_asked("ses_second", "perm_second", json!({})),
        ],
    ));
    wait_for_permission(&acp).await;
    assert_eq!(acp.prompt(id, "next").await.unwrap()["stopReason"], "end_turn");
    answer_first(&acp);
    acp.until("both replies", || (decisions(&acp).len() == 2).then_some(())).await;
    assert_eq!(decisions(&acp), [json!(["perm_first", "once"]), json!(["perm_second", "once"])]);
}

#[tokio::test]
async fn keeps_a_wakes_pending_permission_until_another_client_answers_during_admission() {
    let acp = start_session(
        WireOptions {
            on_prompt: Some(events(|call| {
                if call.count == 1 {
                    return turn(&call.session_id, &call.id, vec![]);
                }
                vec![text_delta(&call.session_id, "msg_wake_reply", "waiting", 0)]
            })),
            permission: Some(Arc::new(|_| pending())),
            ..WireOptions::default()
        },
        json!({}),
    )
    .await;
    let id = &acp.session_id;
    acp.prompt(id, "launch").await.unwrap();
    acp.server.send(&[delivered(id, "msg_wake"), permission_asked(id, "perm_wake", json!({}))]);
    wait_for_permission(&acp).await;
    let next = acp.begin_prompt("next");
    wait_for_text(&acp, "waiting").await;
    assert_eq!(withdrawn(&acp), 0);
    acp.server.send(&[answered_elsewhere(id, "perm_wake")]);
    let prompts = acp.server.state().prompts();
    acp.server.send(&turn(id, prompts[1]["id"].as_str().unwrap(), vec![]));
    assert_eq!(next.await.unwrap()["stopReason"], "end_turn");
    wait_for_withdrawal(&acp).await;
}

#[tokio::test]
async fn a_childs_permission_during_a_later_prompt_does_not_hold_up_end_turn_or_its_wake() {
    let acp = start_session(
        WireOptions {
            on_prompt: Some(events(|call| {
                let id = &call.session_id;
                let event = if call.count == 1 {
                    child_created("ses_child", id, "First")
                } else {
                    permission_asked("ses_child", "perm_child", json!({}))
                };
                turn(id, &call.id, vec![event])
            })),
            permission: Some(Arc::new(|_| pending())),
            ..WireOptions::default()
        },
        json!({}),
    )
    .await;
    let id = &acp.session_id;
    acp.prompt(id, "launch").await.unwrap();
    let next = acp.begin_prompt("next");
    wait_for_permission(&acp).await;
    assert_eq!(next.await.unwrap()["stopReason"], "end_turn");
    acp.server.send(&[answered_elsewhere("ses_child", "perm_child"), succeeded("ses_child")]);
    acp.server.send(&turn(id, "msg_notice", vec![text_delta(id, "msg_reply", "finished", 0)]));
    wait_for_text(&acp, "finished").await;
    wait_for_withdrawal(&acp).await;
}

#[tokio::test]
async fn settles_a_queued_prompt_permission_answered_elsewhere_while_a_child_waits() {
    let acp = start_session(
        WireOptions {
            on_prompt: Some(events(|call| {
                let id = &call.session_id;
                if call.count == 1 {
                    return turn(id, &call.id, vec![child_created("ses_child", id, "First")]);
                }
                let mut events = turn(id, &call.id, vec![permission_asked(id, "perm_parent", json!({}))]);
                events.push(answered_elsewhere(id, "perm_parent"));
                events
            })),
            permission: Some(Arc::new(|request| {
                if request["toolCall"]["toolCallId"] == "ses_child:perm_child" {
                    return pending();
                }
                allow_once()
            })),
            ..WireOptions::default()
        },
        json!({}),
    )
    .await;
    let id = &acp.session_id;
    acp.prompt(id, "launch").await.unwrap();
    acp.server.send(&[permission_asked("ses_child", "perm_child", json!({}))]);
    wait_for_permission(&acp).await;
    assert_eq!(acp.prompt(id, "next").await.unwrap()["stopReason"], "end_turn");
    answer_first(&acp);
    acp.server.send(&[permission_asked("ses_child", "perm_later", json!({}))]);
    acp.until("later reply", || (decisions(&acp).len() == 2).then_some(())).await;
    assert_eq!(decisions(&acp), [json!(["perm_child", "once"]), json!(["perm_later", "once"])]);
}

#[tokio::test]
async fn cancelling_the_next_prompt_leaves_older_child_permissions_and_forms_open() {
    let acp = start_session(
        WireOptions {
            permission: Some(Arc::new(|_| pending())),
            elicitation: Some(Arc::new(|_| accept())),
            ..interruptible()
        },
        json!({"elicitation": {"form": {}}}),
    )
    .await;
    let id = &acp.session_id;
    acp.prompt(id, "launch").await.unwrap();
    acp.server.send(&[tool_permission("ses_child", "perm_child", "call_child"), question("ses_child", "frm_child")]);
    wait_for_permission(&acp).await;
    let next = acp.begin_prompt("hold");
    wait_for_text(&acp, "working").await;
    acp.notify("session/cancel", json!({"sessionId":id}));
    assert_eq!(next.await.unwrap()["stopReason"], "cancelled");
    answer_first(&acp);
    acp.until("child form reply", || (acp.server.state().replied_forms.len() == 1).then_some(())).await;
    assert_eq!(decisions(&acp), [json!(["perm_child", "once"])]);
    assert!(acp.server.state().cancelled_forms.is_empty());
}

#[tokio::test]
async fn keeps_an_image_jobs_permission_raised_before_or_during_a_later_prompt() {
    for (before, reason) in [(true, "cancelled"), (false, "cancelled"), (false, "end_turn")] {
        let acp = start_session(
            WireOptions {
                on_prompt: Some(events(|call| {
                    let id = &call.session_id;
                    if call.count == 1 {
                        return turn(
                            id,
                            &call.id,
                            vec![
                                tool_started(id, "call_image", "generate_image"),
                                tool_called(id, "call_image", json!({"path":"art.png"})),
                                tool_succeeded(id, "call_image", json!({"jobID":"img_1"}), "started"),
                            ],
                        );
                    }
                    vec![delivered(id, &call.id), text_delta(id, "msg_next", "next", 0)]
                })),
                permission: Some(Arc::new(|_| pending())),
                ..interruptible()
            },
            json!({}),
        )
        .await;
        let id = &acp.session_id;
        acp.prompt(id, "launch").await.unwrap();
        let ask = async || {
            acp.server.send(&[tool_permission(id, "perm_overwrite", "call_image")]);
            wait_for_permission(&acp).await;
        };
        if before {
            ask().await;
        }
        let next = acp.begin_prompt("next");
        wait_for_text(&acp, "next").await;
        if !before {
            ask().await;
        }
        match reason {
            "cancelled" => acp.notify("session/cancel", json!({"sessionId":id})),
            _ => acp.server.send(&[succeeded(id)]),
        }
        assert_eq!(next.await.unwrap()["stopReason"], reason);
        answer_first(&acp);
        acp.until("image permission reply", || (decisions(&acp).len() == 1).then_some(())).await;
        assert_eq!(decisions(&acp), [json!(["perm_overwrite", "once"])]);
    }
}

#[tokio::test]
async fn a_script_moving_to_the_background_keeps_its_permission_open_without_delaying_end_turn() {
    let acp = start_session(
        WireOptions {
            on_prompt: Some(events(|call| {
                let id = &call.session_id;
                vec![
                    delivered(id, &call.id),
                    tool_started(id, "call_script", "execute"),
                    tool_called(id, "call_script", json!({"code":"return await tools.read({ path: 'file' })"})),
                    tool_permission(id, "perm_read", "call_script"),
                ]
            })),
            permission: Some(Arc::new(|_| pending())),
            ..WireOptions::default()
        },
        json!({}),
    )
    .await;
    let id = &acp.session_id;
    let prompt = acp.begin_prompt("launch");
    wait_for_permission(&acp).await;
    acp.server.send(&[tool_succeeded(id, "call_script", json!({"jobID":"cm_1"}), "backgrounded"), succeeded(id)]);
    assert_eq!(prompt.await.unwrap()["stopReason"], "end_turn");
    answer_first(&acp);
    acp.until("script permission reply", || (decisions(&acp).len() == 1).then_some(())).await;
    assert_eq!(decisions(&acp), [json!(["perm_read", "once"])]);
}

#[tokio::test]
async fn withdraws_an_interrupted_wakes_tool_permission_before_the_next_prompt_asks() {
    let acp = start_session(
        WireOptions {
            on_prompt: Some(events(|call| {
                let id = &call.session_id;
                if call.count == 1 {
                    return turn(id, &call.id, vec![]);
                }
                turn(id, &call.id, vec![permission_asked(id, "perm_next", json!({}))])
            })),
            permission: Some(Arc::new(|request| {
                if request["toolCall"]["toolCallId"] == "call_wake" {
                    return pending();
                }
                allow_once()
            })),
            ..WireOptions::default()
        },
        json!({}),
    )
    .await;
    let id = &acp.session_id;
    acp.prompt(id, "launch").await.unwrap();
    acp.server.send(&[
        delivered(id, "msg_wake"),
        tool_started(id, "call_wake", "shell"),
        tool_called(id, "call_queued", json!({"command":"pwd"})),
        tool_permission(id, "perm_wake", "call_wake"),
        tool_permission(id, "perm_queued", "call_queued"),
    ]);
    wait_for_permission(&acp).await;
    acp.server.send(&[interrupted(id)]);
    assert_eq!(acp.prompt(id, "next").await.unwrap()["stopReason"], "end_turn");
    assert_eq!(withdrawn(&acp), 1);
    assert_eq!(decisions(&acp), [json!(["perm_next", "once"])]);
}

#[tokio::test]
async fn a_directly_prompted_child_handles_its_own_permissions_and_forms_until_closed() {
    const CHILD: &str = "ses_child";
    let started = || durable_event("session.execution.started", json!({"sessionID": CHILD}));
    let acp = start_session(
        WireOptions {
            on_prompt: Some(events(move |call| {
                let id = &call.session_id;
                if id != CHILD {
                    return turn(id, &call.id, vec![child_created(CHILD, id, "Child"), succeeded(CHILD)]);
                }
                turn(
                    CHILD,
                    &call.id,
                    vec![
                        started(),
                        permission_asked(CHILD, "perm_child", json!({})),
                        question(CHILD, "frm_child"),
                        child_created("ses_nested", CHILD, "Nested"),
                        tool_started("ses_nested", "call_read", "read"),
                        tool_called("ses_nested", "call_read", json!({"path":"notes.md"})),
                        tool_permission("ses_nested", "perm_nested", "call_read"),
                        question("ses_nested", "frm_nested"),
                        succeeded("ses_nested"),
                    ],
                )
            })),
            permission: Some(Arc::new(|_| allow_once())),
            elicitation: Some(Arc::new(|_| accept())),
            ..WireOptions::default()
        },
        json!({"elicitation": {"form": {}}}),
    )
    .await;
    let id = &acp.session_id;
    acp.prompt(id, "launch").await.unwrap();
    attach_child(&acp, CHILD).await;
    acp.prompt(CHILD, "ask").await.unwrap();
    acp.server.send(&[started()]);
    acp.server.send(&turn(CHILD, "msg_wake", vec![permission_asked(CHILD, "perm_wake", json!({}))]));
    let replied = async |request: &str| {
        acp.until(request, || acp.server.state().replies.iter().find(|r| r["requestID"] == request).cloned()).await;
    };
    replied("perm_wake").await;
    acp.server.send(&[child_created("ses_late", CHILD, "Late"), permission_asked("ses_late", "perm_late", json!({}))]);
    replied("perm_late").await;
    acp.request("session/close", json!({"sessionId":CHILD})).await.unwrap();
    acp.server.send(&[started(), permission_asked(CHILD, "perm_parent", json!({}))]);
    replied("perm_parent").await;
    let requests = lock(&acp.permissions);
    let sessions: Vec<_> = requests.iter().map(|r| &r["sessionId"]).collect();
    assert_eq!(sessions, [CHILD, CHILD, CHILD, CHILD, id]);
    assert_eq!(requests[1]["toolCall"]["toolCallId"], "ses_nested:call_read");
    assert_eq!(requests[3]["toolCall"]["toolCallId"], "ses_late:perm_late");
    assert_eq!(
        decisions(&acp),
        [
            json!(["perm_child", "once"]),
            json!(["perm_nested", "once"]),
            json!(["perm_wake", "once"]),
            json!(["perm_late", "once"]),
            json!(["perm_parent", "once"])
        ]
    );
    assert_eq!(lock(&acp.elicitations).iter().map(|r| r["sessionId"].clone()).collect::<Vec<_>>(), [CHILD, CHILD]);
    assert_eq!(
        acp.server.state().replied_forms.iter().map(|r| r["formID"].clone()).collect::<Vec<_>>(),
        ["frm_child", "frm_nested"]
    );
}

#[tokio::test]
async fn an_existing_descendant_stays_with_the_listener_that_knows_it() {
    let acp = start_session(
        WireOptions {
            on_prompt: Some(events(|call| {
                let id = &call.session_id;
                if call.count == 1 {
                    return turn(
                        id,
                        &call.id,
                        vec![
                            child_created("ses_child", id, "Child"),
                            child_created("ses_existing", "ses_child", "Existing"),
                        ],
                    );
                }
                turn(id, &call.id, vec![permission_asked("ses_existing", "perm_existing", json!({}))])
            })),
            permission: Some(Arc::new(|_| allow_once())),
            ..WireOptions::default()
        },
        json!({}),
    )
    .await;
    acp.prompt(&acp.session_id, "launch").await.unwrap();
    attach_child(&acp, "ses_child").await;
    acp.prompt("ses_child", "next").await.unwrap();
    wait_for_permission(&acp).await;
    assert_eq!(lock(&acp.permissions)[0]["sessionId"], acp.session_id);
}

async fn attach_child(acp: &Wire, child: &str) {
    let mut session = make_session(child, "/workspace");
    session["parentID"] = json!(acp.session_id);
    acp.server.state().sessions.insert(child.to_owned(), session);
    acp.request("session/resume", json!({"sessionId":child, "cwd":"/workspace", "mcpServers":[]})).await.unwrap();
}
