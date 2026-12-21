const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")

module.exports = plugin.defineWindow((ctx) => {
    const embeds = ctx.GetService("Embeds")
    const fallback = "The browser engine is unavailable. Open SigmaAgents in Electron to continue."
    let state = { kind: "idle" }

    // The native owner consumes frames before VM delivery. Listening arms the public embed bridge.
    embeds.Message.Connect(() => {})
    ctx.Disposing.Connect(() => {
        state = { kind: "disposed" }
    })
    const slot = ctx.AddSlot({
        id: "workspace",
        at: "home.main",
        render: (_, props) => {
            const url = props.sigmaDocument
            if (!url || state.kind === "disposed") return null
            if (!embeds.Available()) return ui.text(fallback)
            if (state.url !== url) {
                const previous = state
                const opening = { kind: "opening", url }
                state = opening
                task.spawn(async () => {
                    if (previous.kind === "open" && embeds.State(previous.id)?.status !== "closed") embeds.Close(previous.id)
                    if (state !== opening) return
                    try {
                        const id = await embeds.CreateAsync({ url, title: "SigmaAgents" })
                        if (state !== opening) return embeds.Close(id)
                        state = { kind: "open", url, id }
                    } catch {
                        if (state !== opening) return
                        state = { kind: "failed", url }
                    }
                    slot.Refresh()
                })
            }
            if (state.kind === "open") {
                return ui.embed({ embed: state.id, label: "SigmaAgents", grow: 1, w: "full" })
            }
            return ui.text(state.kind === "failed" ? fallback : "Opening SigmaAgents…")
        },
    })
})
