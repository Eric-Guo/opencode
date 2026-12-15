# C08: SSO belongs to the server for native clients

The [TS CLI](../../../cli/src/index.ts) runs its SSO hook before non-workspace commands. The native client
does not run a second login hook. A newly launched TS server reads the configured environment and runs the
existing hook. A client attaching to a running server uses that server's identity, agent restrictions and
provider access. Changing the caller's environment does not refresh a running server.

[The service comparison](../scenarios/C.8/service-sso.cli.ts) supplies a synthetic credential through saved
service settings. Its [TS entrypoint](../scenarios/C.8/identity.ts) supplies an encrypted SSO response or a
401 and redirects Console sync to loopback. Both CLIs must use one lookup per fresh server, reuse the same
owner, report the configured member and hidden agents, load a bundled agent and skill and redact the resolved
provider key. The second startup must have no member identity left over. This exercises the service boundary.
Client-only uses of a process-local username, including the TUI footer, remain a separate comparison.
