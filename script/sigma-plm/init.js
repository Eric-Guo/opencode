const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")

// Each window belongs to one supervised process. Its account and service
// generation cannot change in place. Capture the routed server on every read.
module.exports = plugin.defineWindow((ctx) => {
  const { App, Dialog, I18n, Server, Sessions, Tabs, Toast } = ctx.services
  const t = (key, args) => I18n.T(key, args)
  let state = { phase: "hidden" }

  function target() {
    const route = App.Route()
    if (!route.server || !route.directory) return
    const tab = Tabs.List().find((item) => item.active)?.id
    if (route.kind === "draft") return { server: route.server, directory: route.directory, tab }
    if (route.kind !== "session") return
    const session = Sessions.Get(route.sessionId, route.server)
    return {
      server: route.server,
      directory: route.directory,
      tab,
      session: route.sessionId,
      project: session?.projectId,
    }
  }

  function current(scope) {
    const active = target()
    return (
      active &&
      scope &&
      active.server === scope.server &&
      active.tab === scope.tab &&
      active.directory === scope.directory &&
      active.session === scope.session &&
      active.project === scope.project
    )
  }

  function choose() {
    if (!current(state.scope) || state.phase === "unavailable") return refresh()
    dispatch({ type: "open" })
  }

  function saving() {
    return state.phase === "saving" || state.phase === "invalidated"
  }

  const changed = ctx.CreateSignal()
  ctx.AddSlot({
    id: "project",
    at: "titlebar.end",
    render() {
      if (!current(state.scope)) {
        if (!target()) return null
        return ui.button({ text: t("common.loading"), size: "small", variant: "ghost", loading: true })
      }
      if (state.phase === "unsaved") return null
      const name = state.row?.myTodo?.project_name
      const busy = saving() || state.phase === "checking" || state.phase === "loading" || state.phase === "catalog"
      const text =
        state.phase === "unavailable"
          ? t("retry")
          : saving()
            ? t("common.saving")
            : busy
              ? t("common.loading")
              : name
                ? t("selection", { name: compact(name) })
                : t("select")
      return ui.button({
        key: "plm-select",
        text,
        label: t("select"),
        help: name || t("select"),
        variant: "ghost",
        size: "small",
        maxW: 196,
        shrink: true,
        loading: busy,
        disabled: state.phase === "picker",
        onPress: choose,
      })
    },
  })
  ctx.AddCommand({ id: "select", title: t("select"), keywords: "PLM", run: choose })

  // The native composer asks synchronously before it touches the outbox.
  // Never hold a Send for later replay, even while loading or saving.
  ctx.AddCommand({
    id: "can-start",
    title: t("required"),
    hidden: true,
    run(input) {
      const submission = JSON.parse(input)
      if (
        current(state.scope) &&
        state.scope.directory === submission.directory &&
        (!state.scope.session || state.scope.session === submission.session)
      ) {
        if (state.phase === "unsaved" && !state.scope.session) return true
        // A healthy event stream can still miss a project change. Ask for a
        // fresh row, leaving all input in the composer until the user confirms.
        if (
          state.phase === "confirmed" &&
          state.submission.session === submission.session &&
          state.submission.message === submission.message &&
          Date.now() <= state.until
        ) {
          dispatch({ type: "cancel" })
          return true
        }
        if ((state.phase === "ready" || state.phase === "confirmed") && state.row.myTodo) {
          dispatch({ type: "check", submission })
          return false
        }
        if (state.phase === "checking") return false
        if (state.phase !== "unavailable") {
          const key = saving() ? "common.saving" : state.phase === "loading" ? "common.loading" : "required"
          Toast.Show({ title: t(key) })
          return false
        }
      }
      Toast.Show({ title: t("loadFailed") })
      refresh()
      return false
    },
  })

  function refresh() {
    dispatch({ type: "route", scope: target() })
  }
  function invalidate(event) {
    // App.Route uses the host key; Server.OnEvent uses the plugin server ID.
    const server = state.scope?.server
    if (event && event.serverId !== (server === "sidecar" ? "local" : server)) return
    if (event?.type === "project.updated" && state.row && event.data?.id && event.data.id !== state.row.id) return
    if (saving() && current(state.scope)) return dispatch({ type: "invalidate" })
    refresh()
  }

  App.RouteChanged.Connect(() => task.defer(refresh))
  Tabs.Changed.Connect(() => {
    if (state.scope && !current(state.scope)) refresh()
  })
  Sessions.RoutedChanged.Connect(() => task.defer(refresh))
  Server.OnEvent("project.updated").Connect(invalidate)
  Server.OnEvent("worktree.").Connect(invalidate)
  Server.Connected.Connect((up) => (up ? refresh() : dispatch({ type: "offline" })))
  ctx.FocusChanged.Connect((focused) => {
    if (focused && state.phase !== "picker" && state.phase !== "catalog") invalidate()
  })
  ctx.Disposing.Connect(() => dispatch({ type: "dispose" }))
  refresh()

  function dispatch(event) {
    const next = step(state, event)
    if (next === state) return
    state = next
    if (state.phase === "disposed") return
    changed.Fire()
    if (event.type === "review")
      Toast.Show({ title: t(event.changed ? "reconcile" : "confirm", { name: event.row.myTodo.project_name }) })
    if (event.notice) Toast.Show({ title: t(event.notice), variant: "error" })
    if (["loading", "checking", "saving", "picker", "catalog"].includes(next.phase)) {
      perform(next).then(
        (result) => {
          // An event can arrive after the GET took its snapshot. Drain that
          // operation, but never expose its result or repeat its PATCH.
          if (state.pending === next && current(next.scope)) return dispatch({ type: "retry", notice: result?.notice })
          if (result && state === next && current(next.scope)) dispatch(result)
        },
        () => {
          if ((state === next || state.pending === next) && current(next.scope))
            dispatch({ type: "failed", notice: next.phase === "saving" ? "saveFailed" : "loadFailed" })
        },
      )
    }
  }

  async function read(scope, submission) {
    Server.Invalidate("/api/project")
    const reply = await Server.RequestAsync("GET", "/api/project?archived=true", undefined, {
      server: scope.server,
      directory: scope.directory,
      timeout: 10,
      headers: submission
        ? { "x-sigma-draft": "1", "x-sigma-session": submission.session, "x-sigma-message": submission.message }
        : scope.session
          ? { "cache-control": "no-cache" }
          : { "x-sigma-draft": "1" },
    })
    if (!reply.ok || !Array.isArray(reply.json)) throw Error("project")
    if (!scope.session && !submission && reply.json.length === 0) return
    const rows = scope.session ? reply.json.filter((row) => row.id === scope.project) : reply.json
    const row = rows[0]
    if (rows.length !== 1 || !row.id || !Number.isSafeInteger(row.time?.updated) || (row.myTodo && !valid(row.myTodo)))
      throw Error("project")
    return row
  }

  async function perform(op) {
    const scope = op.scope
    if (op.phase === "loading") return { type: "read", row: await read(scope) }
    if (op.phase === "checking") {
      const row = await read(scope, op.submission)
      if (!row?.myTodo || row.id !== op.row.id) return { type: "read", row, notice: "changed" }
      const changed =
        row.time.updated !== op.row.time.updated || row.myTodo.work_package_id !== op.row.myTodo.work_package_id
      return { type: "review", row, changed }
    }
    if (op.phase === "catalog") {
      const reply = await Server.RequestAsync("GET", "/api/server/my-todo/projects", undefined, {
        server: scope.server,
        timeout: 15,
        headers: { "cache-control": "no-cache" },
      })
      if (!reply.ok || !Array.isArray(reply.json) || !reply.json.every(valid)) {
        const denied = reply.status === 403 || reply.json?.message === "PLM access denied"
        return { type: "cancel", notice: denied ? "denied" : "loadFailed" }
      }
      if (!reply.json.length) return { type: "cancel", notice: "empty" }
      return { type: "loaded", choices: reply.json }
    }
    if (op.phase === "picker") {
      const selected = op.row.myTodo?.work_package_id
      const value = await Dialog.SelectAsync({
        title: t("select"),
        placeholder: t("common.search.placeholder"),
        value: selected ? String(selected) : undefined,
        options: op.choices.map((item) => ({
          value: String(item.work_package_id),
          label: item.project_name,
          description: item.work_package_id === selected ? t("current") : undefined,
        })),
      })
      const choice = op.choices.find((item) => String(item.work_package_id) === value)
      return choice && choice.work_package_id !== selected ? { type: "choose", choice } : { type: "cancel" }
    }
    const row = await read(scope)
    if (state !== op || !current(scope) || row?.id !== op.row.id || row.time.updated !== op.row.time.updated)
      return { type: "retry", notice: "changed" }
    const saved = await Server.RequestAsync(
      "PATCH",
      "/api/project/" + Server.EncodeUri(row.id),
      { myTodo: op.choice },
      {
        server: scope.server,
        timeout: 10,
        headers: { "x-sigma-if-updated": String(row.time.updated) },
      },
    )
    if (!saved.ok || saved.json?.id !== row.id)
      return { type: "retry", notice: saved.status === 412 ? "changed" : "saveFailed" }
    if ((state !== op && state.pending !== op) || !current(scope)) return
    const fresh = await read(scope)
    if (
      fresh?.id !== row.id ||
      fresh.myTodo?.work_package_id !== op.choice.work_package_id ||
      fresh.myTodo.project_id !== op.choice.project_id
    )
      return { type: "retry", notice: "changed" }
    return { type: "read", row: fresh }
  }
})

function valid(item) {
  return (
    Number.isSafeInteger(item?.project_id) &&
    item.project_id > 0 &&
    Number.isSafeInteger(item.work_package_id) &&
    item.work_package_id > 0 &&
    typeof item.project_name === "string"
  )
}

function compact(name) {
  const chars = Array.from(name)
  return chars.length > 12 ? chars.slice(0, 11).join("") + "…" : name
}

// The state object's identity is the operation ticket. Replacing it revokes
// pending callbacks, including a dialog that outlives its original tab.
function step(state, event) {
  if (state.phase === "disposed") return state
  const scope = state.scope
  switch (event.type) {
    case "dispose":
      return { phase: "disposed" }
    case "offline":
      return { phase: "unavailable", scope }
    case "route":
      return event.scope ? { phase: "loading", scope: event.scope } : { phase: "hidden" }
    case "read":
      return event.row ? { phase: "ready", scope, row: event.row } : { phase: "unsaved", scope }
    case "failed":
      return { phase: "unavailable", scope }
    case "retry":
      return { phase: "loading", scope }
    case "check":
      return { phase: "checking", scope, row: state.row, submission: event.submission }
    case "review":
      return { phase: "confirmed", scope, row: event.row, submission: state.submission, until: Date.now() + 10000 }
    case "open":
      return state.phase === "ready" || state.phase === "confirmed"
        ? { phase: "catalog", scope, row: state.row }
        : state
    case "loaded":
      return { phase: "picker", scope, row: state.row, choices: event.choices }
    case "cancel":
      return { phase: "ready", scope, row: state.row }
    case "choose":
      return { phase: "saving", scope, row: state.row, choice: event.choice }
    case "invalidate":
      return state.phase === "saving" ? { phase: "invalidated", scope, row: state.row, pending: state } : state
    default:
      return state
  }
}
