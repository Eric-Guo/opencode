## [API](https://opencode.ai/docs/build/api)

OpenCode exposes an HTTP API from its server.

Use your built-in tools first (including `tools.opencode.*` and other Code Mode
namespaces in `search(...)`). Only fall back to `fetch("opencode:///api/...")`
for things they do not cover. It reaches this OpenCode server,
already signed in, and uses the session's directory. The `sessionID` global
holds the calling session's ID:

```js
const session = await (await fetch(`opencode:///api/session/${sessionID}`)).json()
```

Read `skill://opencode/api.md` for the available endpoints, then the file it
points to for the group you need. Only the curated subset listed there is
exposed over `opencode://`, and string request bodies default to
`Content-Type: application/json`.

### Export a session as JSON

Use the current server for a complete transcript. A separate CLI process may
connect to another server, and the message list returns only one page. Save
the export's `data` in the CLI's format at the requested `path`. For a redacted
export, append `?sanitize=true` to the URL.

```js
const response = await fetch(`opencode:///api/experimental/session/${sessionID}/export`)
if (!response.ok) throw new Error(`Session export failed (HTTP ${response.status})`)
const transcript = (await response.json()).data
await tools.write({ path, content: JSON.stringify(transcript, null, 2) })
return { path, messages: transcript.messages.length }
```
