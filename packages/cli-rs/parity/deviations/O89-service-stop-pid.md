# O89: checking the registered service owner

Both clients check [process identity](../../../client/src/service-provenance.ts) before using a registration.
The server holding the publication lease removes its registration. A client that finds an exited owner leaves
the file for the server to replace. A changed registration during discovery or terminal handoff cancels the
original stop request.

- On Linux the host, boot, PID namespace, network namespace and process start ticks must match. A zombie
  counts as stopped. A missing execution domain on a legacy record requires stopping the old service in its
  original environment. Rust pins the process with a PID file descriptor before checking its start ticks
  again and delivering signals. If the kernel cannot provide that descriptor, stop returns an error.
- On Windows Rust can check creation time directly during discovery. TS avoids starting PowerShell on each
  probe. Both require a matching listener before stopping a legacy owner without a recorded creation time.
  Rust verifies the start time and terminates through the same open process handle.
- On other Unix platforms Rust adds a listener check before stopping a live PID. A missing health endpoint
  (HTTP 404) or mismatched PID fails this check. A timeout still permits stopping an unresponsive service.
  These registrations have no process start time.

After repeated timeouts, Rust's automatic startup leaves a live service started by another client running
and suggests an explicit stop or `--server`. This keeps an automatic reconnect from killing a slow owner.
See [stop](../../crates/service/src/stop.rs) and [lifecycle tests](../../crates/service/tests/lifecycle.rs).
