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

The [home footer comparison](../scenarios/E.1/sso-footer.pty.ts) passes a synthetic `THAPE_SSO_USER_NAME` to both
clients. Both display it when the footer has space and fall back to the version when the name is empty or absent.
A username resolved only inside the service is not exported to the native client. With only a bearer key in the
launcher environment, TS can resolve a name in its own process and Rust still shows the version.
