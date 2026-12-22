# Design and Implementation

`vscode-R-console` runs an embedded R session through a Rust backend and presents
it in a VS Code pseudoterminal. The extension manages console input, output,
completion, command history, and persistent sessions.

The architecture has four main parts:

1. the embedded R backend
2. the transport model between the backend and the VS Code UI
3. the `vscode-R` integration layer
4. the self-managed console session layer

## Source Organization

TypeScript source is grouped by responsibility under `src/Language`,
`src/Runtime`, and `src/Terminal`. Features with a public entry file keep their
supporting modules in a same-named directory, as with `completion.ts` /
`completion/`, `consoleLspClient.ts` / `consoleLspClient/`, `packageInventory.ts` /
`packageInventory/`, `history.ts` / `history/`, and `rTerminal.ts` / `rTerminal/`.
Supporting directories group files by the responsibility they implement.

| Parent | Purpose-specific directories | Responsibility |
| --- | --- | --- |
| `src/Language/completion/` | `context/` | Cursor and call parsing, data scopes, stored-member query syntax, and R text encoding. |
| | `sources/` | Recent-input, live-session, and language-server candidates; native metadata, request parameters, and document projection. |
| | `static/` | Guarded binding access, bounded provider execution, native static adapters, and stored receiver selection. |
| | `presentation/` | Candidate filtering, matching, ranking, completion edits, and refinement. |
| | `diagnostics/` | Completion decisions, suppression reasons, and output-channel reporting. |
| `src/Language/` | `syntax/` | Shared R lexing, parsing, and highlighting. |
| | `consoleLspClient/` | Client lifecycle, session and package synchronization, authenticated transport, and virtual documents. |
| `src/Language/packageInventory/` | `filesystem/` | Bounded directory reads, filesystem access, library pins, and installation identity checks. |
| | `monitoring/` | Library-path entry watches and location-review notices. |
| | `workers/` | Per-library worker entry point and shared worker limits. |
| `src/Runtime/` | `backend/` | Embedded-runtime client, wire protocol, and socket authentication. |
| | `sessions/` | Persistent storage, registry credentials, attachment, reconnection, and legacy-session cleanup. |
| | `VSCR/` | vscode-R integration, with `sess/` and `disabled/` implementations. |
| `src/Terminal/` | `completion/` | Inline completion UI and the Quick Pick lifecycle. |
| | `history/` | History buffer, storage, and worker. |
| | `input/` | Editable input state and key processing. |
| | `rendering/` | ANSI output, viewport layout, rendering, console syntax, and theme colors. |
| | `rTerminal/` | Terminal runtime and language-service wiring, view management, options, and session notices. |
| `sidecar/pty-host/src/` | `runtime/` | Embedded-R host, console input, library paths, native inspection, and its C error boundary. |
| | `sessions/` | Session key broker, native credential client, concurrent replay key delivery, and Windows pipe security. |
| `resources/r/` | `console-language-server/` | R completion adapters loaded by `console-language-server.R`. |

The completion root contains shared contracts (`types.ts`), orchestration
(`service.ts`), and source eligibility (`policy.ts`). The inventory root contains
`coordinator.ts` for worker orchestration and `inventory.ts` for scanning,
watching, and publication. The language client consumes the monitoring API in
`packageInventory.ts`. Internal modules import their implementations directly;
focused unit tests use those implementation paths.

Rust `main.rs` declares the `runtime` and `sessions` modules alongside the shared
wire protocol. Member inspection and library-path reads share the C error
boundary compiled by the build and native fixture from
`runtime/r_api_guard.c`. The R launcher resolves its adapter directory relative
to its own script path. Build entry points produce `dist/historyWorker.js` and
`dist/packageInventoryWorker.js`, and packaging includes the entire
`resources/r/` tree. Tests retain the existing unit, integration, helper, and
extension-host layout.

## Implementation References

The following projects inform the extension's design. The table identifies
runtime dependencies and the local components associated with each reference.

| Project | What is referenced or used | Where it appears here |
| --- | --- | --- |
| [`vscode-R`](https://github.com/REditorSupport/vscode-R) | Used for R executable settings and the vscode-R 3.x `sess` JSON-RPC 2.0 protocol. | `src/Terminal/rTerminal/options.ts`, `src/Runtime/VSCR/` |
| [`arf`](https://github.com/eitsupi/arf) | Reference for Rust embedded-R host structure, dynamic R loading, platform-specific R initialization, callback wiring, generic event/input-handler pumping, and interrupt state handling. | `sidecar/pty-host/src/runtime/host.rs` |
| [Ark](https://github.com/posit-dev/ark) | Reference for native R frontend concepts, `ReadConsole` recovery after interrupts/nested input, nested-input separation, and generic R event/finalizer pumping while waiting for input. | `sidecar/pty-host/src/runtime/host.rs` |
| [`rchitect`](https://github.com/randy3k/rchitect) | Reference for embedding R from a non-R host process, R home/shared-library discovery, and callback/FFI boundary patterns. | `sidecar/pty-host/src/runtime/host.rs`, `src/Terminal/rTerminal/options.ts` |
| [`radian`](https://github.com/randy3k/radian) | Reference for terminal-first console interaction, prompt-centric editing, multiline editing, history, reverse search, and bracketed paste expectations. | `src/Terminal/rTerminal.ts` and supporting terminal modules |
| [`languageserver`](https://github.com/REditorSupport/languageserver) | R package dependency for console completion. | `src/Language/consoleLspClient.ts`, `resources/r/console-language-server.R` |

The embedded backend, protocol, and terminal frontend are implemented in this
repository, drawing on the host and terminal interaction patterns above.

## 1. Embedded Backend

The embedded backend is the Rust sidecar binary:

- Unix: `bundled/bin/R_CONSOLE_HOST`
- Windows: `bundled/bin/R_CONSOLE_HOST.exe`

Source files:

- [`sidecar/pty-host/src/main.rs`](../sidecar/pty-host/src/main.rs)
- [`sidecar/pty-host/src/runtime/host.rs`](../sidecar/pty-host/src/runtime/host.rs)
- [`sidecar/pty-host/src/protocol.rs`](../sidecar/pty-host/src/protocol.rs)

`R_CONSOLE_HOST` loads the R runtime into its own process and connects R's
callbacks to the extension's input and output protocol.

On Windows, `main.rs` uses a launcher mode. The first process starts a detached
real host process using the same `R_CONSOLE_HOST.exe` binary. The detached
process is the process that loads R, owns the TCP control server, and owns the
console session.

### 1.1 Shared Backend State

Both Unix and Windows host modules maintain a shared state object for:

- queued top-level submissions
- queued nested replies
- parse-status requests
- dialog results
- pending width changes
- prompt/wait state
- busy state
- interrupt state
- shutdown state
- top-level recovery state

The backend command reader pushes protocol commands into this state. The R
callbacks read from the same state when R asks for console input, writes output,
requests dialogs, or reports busy state.

### 1.2 Unix R Loading

The Unix backend lives in the Unix module inside
[`sidecar/pty-host/src/runtime/host.rs`](../sidecar/pty-host/src/runtime/host.rs).

It resolves `R_HOME`, then dynamically loads:

- Linux: `libR.so`
- macOS: `libR.dylib`

The backend loads R symbols with `libloading`. Important symbols include:

- `Rf_initialize_R`
- `setup_Rmainloop`
- `run_Rmainloop`
- `R_ParseVector`
- `Rf_eval`
- `R_ToplevelExec`, `R_withCallingErrorHandler`, and `Rf_jump_to_toplevel`
- `R_interrupts_pending`
- `R_CheckUserInterrupt`
- `R_ExpandFileName`
- optional event APIs such as `R_ProcessEvents`, `R_PolledEvents`, and
  `R_RunPendingFinalizers`

### 1.3 Unix Callback Wiring

Unix uses the normal embedded R callback globals:

- `ptr_R_ReadConsole`
- `ptr_R_WriteConsoleEx`
- `ptr_R_ShowMessage`
- `ptr_R_Busy`
- `ptr_R_Suicide`
- `ptr_R_ChooseFile`
- `ptr_R_EditFile`
- `ptr_R_EditFiles`
- `ptr_R_ProcessEvents`
- `R_PolledEvents`

It also sets:

- `R_Outputfile = NULL`
- `R_Consolefile = NULL`

These settings route embedded R console IO through the registered callbacks.

Unix initialization calls:

1. `Rf_initialize_R`
2. `setup_Rmainloop`
3. `run_Rmainloop`

The backend adds `--interactive` when needed so embedded R is initialized as an
interactive console.

### 1.4 Windows R DLL Loading

The Windows backend lives in the Windows module inside
[`sidecar/pty-host/src/runtime/host.rs`](../sidecar/pty-host/src/runtime/host.rs).

It derives or uses `R_HOME`, then locates `R.dll` in this order:

1. `R_HOME/bin/<R_ARCH>` when `R_ARCH` is set
2. the configured R executable directory
3. `R_HOME/bin/x64`
4. `R_HOME/bin/arm64`
5. `R_HOME/bin`

Standard launches load DLLs from the selected R installation in this order:

1. `Rgraphapp.dll`
2. `Rblas.dll`
3. `Riconv.dll`
4. `Rlapack.dll`
5. `R.dll`

The external math command is available when `workspacePlatform == windows`.
It reads the machine-scoped `r.console.externalMathLibraryFolder` from User or
Remote settings and passes `--external-math-dir` before the R executable.
The Windows host checks the drive type before accessing the folder. It resolves
the folder and both DLL paths, checks that each resolves to a local drive, and
rejects folders containing `R.dll`, `Rgraphapp.dll` or `Riconv.dll`.

After validating both files, the host loads them under the names R imports,
`Rblas.dll` and `Rlapack.dll`, even when local links point to differently named
files. It checks for the exports `dgemm_` and `dgesv_`, respectively, before
loading `Rgraphapp.dll`. Dependency lookup for the pair includes the DLL directory,
the selected R binary directory and System32. The user must trust the DLLs
and their dependencies. Each selection applies to one new R process.

### 1.5 Windows Symbol Loading And Initialization

The Windows backend loads Windows-specific R symbols when present:

- `R_DefParams`
- `R_DefParamsEx`
- `R_SetParams`
- `cmdlineoptions`
- `R_common_command_line`
- `readconsolecfg`
- `getRUser`
- `GA_initapp`
- `GA_peekevent`
- `R_ProcessEvents`
- `R_RunPendingFinalizers`
- `CharacterMode`
- `UserBreak`
- fallback `R_interrupts_pending`

Windows initialization configures the runtime through `Rstart`:

1. create an `Rstart` struct
2. initialize defaults through `R_DefParamsEx(..., 0)` or `R_DefParams`
3. apply command-line options through `cmdlineoptions` and
   `R_common_command_line` when available
4. set interactive mode and callback pointers on `Rstart`
5. set `rhome` and `home`
6. call `R_SetParams`
7. wire file/dialog callbacks
8. call `GA_initapp`
9. call `readconsolecfg`
10. switch `CharacterMode` to `LinkDLL`
11. call `setup_Rmainloop`

### 1.6 Windows Callback Wiring

Windows registers callbacks through the `Rstart` structure:

- `ReadConsole`
- `WriteConsoleEx`
- `ShowMessage`
- `YesNoCancel`
- `Busy`
- `CallBack`
- `Suicide`
- `ChooseFile`
- `EditFile`
- `EditFiles`

Those callbacks bridge embedded R to the same shared backend state used by the
Unix implementation.

### 1.7 R Event Loop And Input Handler Pumping

The backend pumps R's event handlers and the platform event queue while waiting
for input. R packages participate through the handlers registered with R.

Unix event pumping uses available symbols such as:

- `R_ProcessEvents`
- `R_checkActivity`
- `R_runHandlers`
- `R_InputHandlers`
- `R_PolledEvents`
- `R_RunPendingFinalizers`

Windows event pumping uses:

- the Windows message queue through `PeekMessageW` / `DispatchMessageW`
- `GA_peekevent`
- `R_ProcessEvents`
- `R_checkActivity`
- `R_runHandlers`
- `R_InputHandlers`
- `R_RunPendingFinalizers`

The backend runs these pumps while R is waiting in `ReadConsole` and from the
registered callback path. Input-handler draining is bounded per pump turn. If
an interrupt is requested during event processing, the backend preserves the R
interrupt flag and returns control to R.

### 1.8 ReadConsole State Machine

`ReadConsole` is the main bridge between R and the VS Code UI.

The backend distinguishes:

- top-level console prompts: the locked `> ` and `+ ` prompts
- nested prompts: every other prompt, including `readline()` and browser-style
  prompts

Top-level input is supplied from queued `submit` commands. Nested input is
supplied from queued `reply-input` commands.

While `ReadConsole` is waiting, the backend also handles:

- parse-status requests
- width changes
- interrupts
- shutdown requests
- dialog results
- event pumping

After busy evaluation or nested input returns, the backend can insert one
top-level recovery input before the next user command is consumed. The recovery
step is implemented in the shared backend state.

### 1.9 Interrupt Implementation

Unix interrupt implementation uses:

- `R_interrupts_pending`
- `SIGINT` sent to the current process
- `R_CheckUserInterrupt` where needed

Windows interrupt implementation uses:

- `UserBreak` when exported
- otherwise `R_interrupts_pending`
- `R_CheckUserInterrupt` where needed

Both platforms install a base R interrupt calling handler on the first real
top-level console read. That handler uses R's `abort` restart so R can unwind
through normal cleanup paths.

## 2. Transport Model Between Backend And UI

TypeScript transport implementation:

- [`src/Runtime/backend/runtimeBackend.ts`](../src/Runtime/backend/runtimeBackend.ts)
- [`src/Runtime/backend/backendProtocol.ts`](../src/Runtime/backend/backendProtocol.ts)

Rust transport implementation:

- [`sidecar/pty-host/src/protocol.rs`](../sidecar/pty-host/src/protocol.rs)
- the session command reader in [`sidecar/pty-host/src/runtime/host.rs`](../sidecar/pty-host/src/runtime/host.rs)

### 2.1 Session Startup Transport

When a console starts, `RustSidecarRuntimeBackend.start(...)`:

1. creates a UUID session id and a random session secret
2. spawns `R_CONSOLE_HOST` with an anonymous startup pipe
3. passes the session id, secret and connection grace values in the launch environment
4. detaches/unrefs the process from the VS Code extension host

The Rust host binds a TCP listener on `127.0.0.1:0` and publishes its connection
information in the protected runtime broker. The `RCI1` request returns:

```json
{"sessionId":"01234567-89ab-cdef-0123-456789abcdef","pid":67890,"port":12345,"protocolVersion":4,"runtimeVersion":"0.2.15"}
```

A bounded anonymous pipe reports startup identity and whether persistence is
available, then closes. Persistent startup registers its workspace-scoped launch
options in the broker, reads the live connection record, verifies the original PID,
requires protocol version 4 and connects to
the loopback server. A non-persistent runtime uses the initial connection record
from its inherited pipe. Connection information remains in process memory.
Before exchanging session traffic, both peers prove
possession of the session secret using HMAC-SHA256 and fresh nonces. The
authentication implementation is in
[`src/Runtime/backend/backendAuthentication.ts`](../src/Runtime/backend/backendAuthentication.ts).

The backend uses protocol version 4 for authenticated session control,
library-path notifications, native inspection and persistent reconnection. The
extension also checks the live `backend-ready` version. The connection protocol
is independent of both vscode-R's `sess` protocol and the native binary's
`runtimeVersion`. The broker reports the latter from Cargo's `CARGO_PKG_VERSION`.
Older brokers can omit it. Section 4.3 describes the update notice.

### 2.2 Reconnect Transport

Reconnect uses `RuntimeSessionReconnectInfo`:

- `sessionId`
- `port`
- `protocolVersion`
- `pid`

`RustSidecarRuntimeBackend.reconnect(...)` creates a new
`RuntimeSessionHandle` around that information and authenticates a connection
to the existing backend's loopback TCP server. Every reattachment attempt reads
current connection information from the protected runtime broker, validates the
runtime identity and protocol, and retrieves a fresh credential copy. The extension
authenticates TCP and waits for the ordered `backend-ready`, `host-connected` and
live `session-state` confirmation. The credential buffer is cleared when
authentication completes or fails. Backend session state retains only non-secret
connection identity. The initial connection uses the generated startup credential
for its bounded authentication operation and releases it on completion or cancellation.

Runtime reattachment allows up to three sequential attempts, including broker
retrieval failures, with a 100 ms delay between temporary failures. Protocol
incompatibility and invalid authentication fail immediately.

On Windows, registration has a 15-second broker deadline starting when the
runtime supplies its startup information. One runtime helper serves each confirmed
reattachment or detached shutdown selection. Retrieval runs in groups of up to
four sessions, with a shared 15-second deadline per group. Each completed session
preparation proceeds independently. The next group starts when retrieval for the
current group finishes or expires, independently of TCP confirmation, vscode-R
attachment and process exit. Reattachment retries use the same helper within
their original group's deadline, including after terminal creation. Detached
shutdown performs one retrieval and connection attempt per session.

Cancelling a caller settles its preparation immediately, but a native worker remains
reserved until its outstanding reply is drained or the helper exits. Healthy members
of later groups use available workers without waiting for the cancelled request.
If every worker remains occupied, the next group's deadline starts only when a
worker becomes available. Retired runtime requests may drain until 250 ms after their
original deadline, including requests cancelled early. If any reply is still
missing then, the helper is terminated and all unfinished requests and queued
sessions fail. Completed results remain usable. A drained reply or helper disposal
clears its drain timer.

The runtime helper stays available for pending groups and eligible reattachment
retries. Each session releases its use of the helper on completion, final failure,
cancellation or expiry of its original group deadline. The helper exits after all
selected sessions have released it. Runtime socket confirmation and shutdown exit
checks have their own timeouts.

Unix broker requests, TCP authentication and live-state confirmation
each have a three-second timeout. A failed socket is closed before the next
attempt. Detach and confirmed closure cancel in-flight Unix connection metadata
and credential requests. Detach invalidates the operation generation so a late
broker response or authenticated socket cannot reconnect a discarded console view.

After a confirmed connection, runtime identity remains available when its socket
is lost. A one-shot 100 ms check allows process-exit notification to arrive; if
the persistent runtime is still alive, the backend reports a runtime connection
failure. Detach, shutdown, and a newer attachment invalidate that check. A
confirmed process exit follows normal terminal cleanup.

The runtime checks process liveness before reconnecting:

- if the recorded backend pid is dead, the reconnect info is discarded
- if the Windows launcher process has exited but the detached real host pid is
  alive, reconnect continues

### 2.3 Active Client Model

The Rust backend accepts one active control client at a time.

Implementation details:

- each active connection has a client id
- `current_client` stores the currently active id
- a successfully authenticated connection replaces the previous active socket
- command-reader threads exit when their client id is no longer current
- output is attached to the active client writer
- when the active client disconnects, output is detached and the reconnect
  grace timer is applied

This connection model supports detaching a console tab and attaching another UI
instance to the same embedded R backend.

### 2.4 Framed Protocol

The protocol frame header is 12 bytes:

- payload length
- frame kind
- flags
- request id

Backend events sent to TypeScript include:

- `backend-ready`
- `host-connected`
- `session-state`
- `prompt`
- `busy`
- `input-request`
- `input-end`
- `dialog-request`
- `output-flush`
- `parse-status-result`
- `member-names-result`
- `library-paths`
- `host-error`

Commands sent to Rust include:

- `submit`
- `reply-input`
- `interrupt`
- `set-width`
- `parse-status-request`
- `member-names-request`
- `dialog-result`
- `shutdown`

Host capabilities are advertised through `backend-ready`:

- `control-channel`
- `shutdown`
- `session-control`
- `top-level-submit`
- `nested-input`
- `parse-status`
- `set-width`

Available R APIs determine which member inspection, function argument and
source capabilities the host also advertises. If the session broker fails
to start, the host adds `ephemeral-session`.

### 2.5 Output Channel

Rust emits console output and control events through the active protocol writer.
Console output is streamed in 8 KiB chunks, including output received directly
from R callbacks. The frontend accepts frames up to 16 MiB. Each output stream
has its own UTF-8 decoder in the frontend, so characters split between frames
are preserved.
If no client is attached, `protocol.rs` queues frames in an output backlog.

The backlog is bounded by:

- maximum buffered frames
- maximum buffered bytes

When a client attaches, the backend:

1. attaches the socket writer
2. flushes the backlog
3. emits `backend-ready`
4. emits `host-connected`
5. emits `session-state`
6. emits `output-flush`

R can remain busy while waiting for a reply to a nested prompt such as
`readline()`. A nested wait in `session-state` restores the reply prompt
and accepts keyboard input. Background work that requires the main prompt
stays paused until R returns to it.

### 2.6 Shutdown Transport

Attached sessions close by writing a `shutdown` frame over the active socket.

Detached sessions close by:

1. creating a runtime handle from the selected session's identity
2. retrieving current connection metadata and credentials from its protected broker
3. authenticating the loopback connection and writing the same `shutdown` frame
4. waiting for the known runtime process to exit before removing its saved record

The Rust command reader maps `shutdown` to the backend shared shutdown state.

### 2.7 Transport Bounds And Deadlines

Transport limits bound message sizes, connection admission, and request waits.
Authentication deadlines apply during the handshake; the native parse deadline
begins after a request is sent to a ready R session.

| Boundary | Bound or timing | Purpose and behavior |
| --- | --- | --- |
| Backend and console language-server authentication | 3 seconds; fixed-size challenge/proof messages; bounded pending clients | Bounds incomplete authentication. Backend read/write deadlines are cleared after authentication. |
| Backend frames | 16 MiB per payload | Rejects excessive allocation before reading a payload. Oversized submitted commands are rejected before sending; output is streamed across frames. |
| Detached backend output | 1,000,000 bytes or 4,096 frames | Retains a rolling backlog until a frontend connects. |
| Session proxy admission | 8 pending clients; 3 seconds to send attach | Bounds incomplete attachments. Active sessions are replaced only after an attach message, independently of these resource guards. |
| Session proxy messages | 16 MiB per JSON line | Bounds a complete message. Forwarding follows writable stream backpressure. |
| Guarded workspace snapshot | 16 MiB per binary result, 10,000 global bindings, 1,000 names per list and 65,536 list names per snapshot | Shares the native inspection deadline. Concurrent workspace reads share one request. |
| Native parse query | 150 milliseconds after sending | Falls back to the local parser; submission readiness is checked before sending. |
| Backend startup and reconnect | 5 seconds for the startup pipe; 3 connection attempts with per-operation timeouts | A 100 ms pause separates attempts. Persistent runtimes remain available after failure. The native host has a 60-second initial connection grace and unlimited persistent reconnect grace. |
| Managed shutdown | 2-second detached socket inactivity timeout; up to 5 seconds waiting for process exit | Records remain available if authenticated shutdown or process-exit confirmation fails. |
| Windows integration pipe security | 3.5 seconds per request | Each listener waits for its own security acknowledgement. |
| vscode-R session reattachment | Up to 3 attempts, with 1.5 seconds for acceptance after R returns to its main prompt | A Windows attempt that needs a replacement pipe waits for explicit Retry. R remains usable after failure. |

Terminal rendering and completion use debounces to schedule UI work. Native
event polling drives R callbacks. Lifecycle replay saves, history refreshes,
file locking, and close waits coordinate storage and shutdown.

## 3. `vscode-R` Integration

R Console uses vscode-R's public session APIs to attach its embedded R session.
The native backend supplies completion metadata to R Console. vscode-R manages
the shared session services, including plots, data viewers, help, and addins.

Implementation files:

- [`src/Terminal/rTerminal/options.ts`](../src/Terminal/rTerminal/options.ts)
- [`src/Terminal/rTerminal/runtime.ts`](../src/Terminal/rTerminal/runtime.ts)
- [`src/Runtime/VSCR/index.ts`](../src/Runtime/VSCR/index.ts)
- [`src/Runtime/VSCR/integration.ts`](../src/Runtime/VSCR/integration.ts)
- [`src/Runtime/VSCR/types.ts`](../src/Runtime/VSCR/types.ts)
- [`src/Runtime/VSCR/sess/integration.ts`](../src/Runtime/VSCR/sess/integration.ts)
- [`src/Runtime/VSCR/sess/sessProxy.ts`](../src/Runtime/VSCR/sess/sessProxy.ts)
- [`resources/r/console-profile.R`](../resources/r/console-profile.R)

The terminal and shared runtime depend only on `VscodeRSessionIntegration`.
`src/Runtime/VSCR/index.ts` is the factory boundary that selects the disabled
or `sess` implementation. Session transport, startup, the completion cache,
activation, reconnect, output filtering, and disposal stay inside the selected
implementation directory. Live inspection belongs to the runtime backend.
Completion routing and source inference belong to the language-service layer.

### 3.1 Startup Settings From `vscode-R`

R Console resolves the R executable in this order:

1. `r.executablePath`
2. deprecated `r.rpath.windows`, `r.rpath.mac`, or `r.rpath.linux`
3. `R` on `PATH`
4. the Windows R registry entry on Windows

The **Change R Path** action opens `r.executablePath` on every platform.
Missing-executable messages recommend that setting or installing R on `PATH`.
Existing platform-specific settings remain available for compatibility.

R Console derives `R_HOME` from the selected executable, anchoring the embedded
runtime to that R installation.

The selected executable is used to derive:

- `R_HOME`
- `R_SHARE_DIR`
- `R_INCLUDE_DIR`
- `R_DOC_DIR`
- platform loader paths

The same selected R executable is used for:

- the embedded backend
- the console-owned `languageserver` process

### 3.2 Startup Bootstrap

When `r.sessionWatcher` is enabled, startup uses vscode-R's public `sess`
session API. `src/Runtime/VSCR/sess/integration.ts` obtains the IPC endpoint through
`session.getConnectionInfo()`, starts a console-owned `SessProxy`, then calls
`session.prepareAttachment()` with the proxy endpoint. The resulting managed
bootstrap script is sourced by the embedded R launch; vscode-R owns `sess`
installation, plot-backend configuration, and attachment preparation.

If the installed vscode-R lacks a compatible session API, R Console displays a
warning and starts without session integration.

In `sess` mode, vscode-R owns the IPC server and package installation/update
policy. R Console selects the integration through vscode-R's public session API.
The transport is a Unix socket on macOS/Linux or a Windows named pipe. Messages
are JSON-RPC 2.0 objects framed as newline-delimited JSON.

The embedded R session connects to the console-owned `SessProxy`, which connects
to vscode-R's endpoint. It forwards newline-delimited JSON-RPC messages in both
directions. This includes every `workspace` request from vscode-R and the
corresponding response from `sess`. R Console uses vscode-R's public API for
connection discovery, attachment preparation, terminal registration,
connection references, and session activation.

Before replacing an active R connection, the proxy waits for a newline-delimited
`attach` message with a nonempty session id. Upstream connections and session
requests begin after that message arrives. The proxy admits at most eight
pending connections, each with a three-second deadline and a 16 MiB line limit.
vscode-R validates the forwarded attachment handshake.

On Windows, each confirmed attachment selection owns a `PipeSecuritySelection`.
Each session reuses a live secured proxy or creates its pipe on demand. The first
pipe requiring security starts a separate `--secure-session-pipes` helper shared
by all selected consoles, including later runtime groups. It applies a protected
DACL granting access only to the current user and denying network logons. All
instances of a named pipe share that descriptor. Security requests run on independent
threads, each with a 3.5-second deadline including time queued for the helper.
Expired or cancelled request IDs remain tracked until their late replies arrive or
the selection ends, preserving other requests' deadlines. The proxy closes
connections accepted during setup and publishes its endpoint after successful
acknowledgement. Failure or cancellation closes the listener.

Each session can proceed as soon as its own runtime and secured pipe are ready.
The helper exits once all selected sessions have resolved their initial pipe
requirements and all submitted security requests have completed, failed or been
cancelled. Its lifetime is independent of the R prompt and integration acceptance.
Each subsequent explicit attachment selection owns a separate security operation.
On Unix the socket resides in a private directory with owner-only permissions.

Forwarding follows Node's [stream backpressure contract](https://nodejs.org/api/stream.html#event-drain):
after a write returns false, the proxy pauses the source and retains the
unprocessed remainder of the current batch. On drain, it forwards that remainder
before resuming reads. Each JSON line is limited to 16 MiB.

The proxy is scoped to the embedded backend runtime session and is indexed by
the backend session id while connected. The managed bootstrap connects `sess`
through the proxy endpoint and forwards the versioned attach handshake to
vscode-R. R Console validates attachment and connection references before
binding the corresponding pseudoterminal. Background consoles are registered
with their session references; terminal focus selects the matching session
through vscode-R's public `session.activate()` API.

The console passes its proxy endpoint to `prepareAttachment()`. The
`SESS_PLOT_BACKEND` and `SESS_RSTUDIOAPI` environment variables expose vscode-R's
resolved plot-backend preference and `r.session.emulateRStudioAPI` setting,
respectively; vscode-R's managed bootstrap configures the corresponding sess options.
Reconnection refreshes both variables from the current configuration before
sourcing the newly prepared managed bootstrap.
Inherited `SESS_DISCOVERY_FILE` values are cleared during environment preparation.
Windows resolves each selected session's pipe requirements when authenticated
live runtime state arrives, regardless of console focus or R execution state.
The managed R command waits for an empty main prompt. The console rechecks queued
input and submission state immediately before sending it. The 1.5-second
confirmation period starts when the command returns to the main prompt.

A Windows integration attachment allows up to three attempts. An automatic retry
requires a usable secured proxy and a preparation failure before command submission.
A lost proxy, uncertain delivery or a confirmation timeout retires the endpoint.
After a failure, **Retry**, a new manager attachment or a click on vscode-R's
`R: (not attached)` status bar item can request a replacement. Sessions selected
together share one security operation, which launches a helper only when a
fresh pipe needs security.

Each manager attachment continues independently of terminal focus. A busy
console attaches in the background when R returns to an empty main prompt.
Focusing a connected console selects its session. For a manual request from
the status bar, vscode-R signals cancellation when the user switches terminals.
The console can resume on refocus. Windows can reuse the secured endpoint if
the earlier attempt submitted no command.

On Unix, a failed attempt retires its proxy before the next attempt. Refocusing
the console can start another recovery cycle. On all platforms, UI disposal,
permanent closure and runtime exit stop further attempts. Console input and
output remain available during integration preparation and recovery.

The backend launch environment includes:

- `R_PROFILE_USER_OLD`
- `VSC_R_EXECUTABLE`

Depending on the selected session integration, it also includes:

- `R_CONSOLE_SESSION_BOOTSTRAP`
- `SESS_PLOT_BACKEND` (managed sess mode)
- `SESS_RSTUDIOAPI` (managed sess mode)

At launch time, `rTerminal/runtime.ts` also sets:

- `R_PROFILE_USER` to this extension's `console-profile.R`
- `VSC_R_COLS`
- `VSC_R_ROWS`
- `VSC_R_SESSION_CWD`
- `VSC_R_EXT`

`console-profile.R` then:

1. restores and sources the user's original profile through
   `R_PROFILE_USER_OLD`
2. sources the selected `R_CONSOLE_SESSION_BOOTSTRAP`, when present
3. installs the console pager
4. locks the prompt options used by the embedded console contract

vscode-R prepares the `sess` bootstrap.

### 3.3 Console Completion Metadata

The proxy observes `attach` and `workspace_updated` notifications from R.
Each notification triggers a guarded snapshot for the console's completion
cache. Concurrent refreshes share one request. The cache is independent
of the requests and responses exchanged between vscode-R and `sess`.

The `workspace-inspection` capability reads the search path and visible global
bindings at an idle main prompt. The backend checks for active bindings before
lookup, reads only cached promise values and labels unevaluated promises.
Stored types, classes, slots, field names and bounded function signatures
support console completion. The inspector skips metadata that would require
method dispatch or ALTREP callbacks. Before requesting names, the inspector
checks the dimension vector and dimension labels for ALTREP storage. R can
consult both when deriving names for a one-dimensional array.

With session integration disabled, the console requests only the search path
at live main prompts using `search-path-inspection`. This keeps the language
server's package order current across attachment and detachment of packages.
The native read stops before enumerating global bindings. Older hosts without
this capability skip the request.

The snapshot reserves space for all visible binding names before collecting
metadata. It reads list and column names last, starting with shorter lists.
Pairlist previews walk the stored tags up to the same name limit. This keeps
the preview bounded even when the complete pairlist exceeds the direct
member inspection limit.
If preview collection reaches a limit, the snapshot keeps the current symbols
and completed previews. If the global environment exceeds 10,000 bindings
or its names exceed the frame budget, the snapshot clears the global section
and retains the search path. Direct completion on a receiver has its own budget.

Background refreshes yield to interactive inspection and code submission.
A notification during a read schedules one follow-up read. A busy session
resumes pending work at its next live main prompt. A displaced read can retry
after 50 ms and 200 ms while the session remains idle. After those attempts,
the next live main prompt or update resumes the pending refresh.
The proxy keeps the last symbol list while a refresh is unavailable. During
recovery the console reads argument signatures and receiver metadata directly
from the live runtime. The revision changes only when the snapshot contents
change, so a missed read and an identical retry preserve an open completion list.
Older hosts without this capability provide no automatic workspace metadata.
When the sess connection closes or is replaced, both the proxy and the
terminal discard its workspace snapshot. The live R process keeps its
attached package order and library paths across a sess reconnect.

After a window reload, the console obtains a new endpoint through vscode-R's
public session API and reconnects at an empty main prompt. A console reopened
in the same window reuses its live proxy. Once the proxy is bound to the new
terminal and the runtime has reached its first live main prompt, R Console
requests a guarded snapshot to capture changes made while detached.

### 3.4 Metadata Consumers

Cached workspace snapshots supply search-path synchronization, workspace symbols,
column names and available function signatures. Console completion uses the
native guarded inspector for stored members and formals. Typing in R Console
initiates no `sess` inspection requests.

vscode-R manages plot, data, help, browser, httpgd and addin session lifecycles.

### 3.5 Completion And Language Server

`RTermLang` coordinates completion for Quick Pick and the inline terminal list.
The shared service combines live-session information, installed package metadata
and recent-input text. The console owns routing, safety checks, cancellation and
edit validation; the installed `languageserver` owns source inference and package
metadata generation.

| Component | Responsibility |
| --- | --- |
| `src/Terminal/rTerminal/lang.ts` | Completion requests, session state and frontend updates. |
| `src/Language/completion/service.ts` | Source selection, candidate collection and precedence. |
| `src/Language/completion/context/` | Cursor context and safe stored-receiver syntax. |
| `src/Language/completion/static/` | Guarded binding access and the native static-provider adapter. |
| `src/Language/completion/presentation/` | Matching, grouping and validated insertion edits. |
| `src/Language/consoleLspClient/client.ts` | Language-server transport, documents, synchronization and restart. |
| `src/Language/packageInventory/` | Library workers, filesystem monitoring and inventory publication. |
| `resources/r/console-language-server.R` and its adapter directory | R-side session synchronization, package refresh and completion providers. |
| `sidecar/pty-host/src/runtime/member_inspection.rs` | Guarded live member, formal-name and stored-source inspection. |
| `sidecar/pty-host/src/runtime/workspace_inspection.rs` | Guarded metadata for the console completion cache. |
| `sidecar/pty-host/src/runtime/class_inspection.rs` | Live class identity, accessor selection and ordered member lookup for `$` and `@`. |

#### Completion Modes And Safety

`r.console.completion.staticAnalysis` defaults to `false`. In this mode,
completion uses the live session and installed package metadata. Unsubmitted
definitions are masked in the language-server document while cursor positions
are preserved. Recent Input remains available as a text source in both modes.

Both modes use `textDocument/completion` with `languageserver` 0.3.22 or later.
The server owns syntax recovery, lexical scope, package candidates, callable
snippets and replacement ranges. The console passes unfinished calls and pipes
through unchanged in the projected document. For an empty pipe target, the
adapter adds workspace functions to the server's scope candidates.

The console checks argument names against the full signature with R's
`match.call`, including supplied tags, positional arguments and pipe input.
It reuses native parameter items, literal choices and method signatures when
they identify the requested callable. The adapter consults provider metadata
for missing formals, live signatures and receiver identity. It uses the
server's literal extraction rules for stored defaults without evaluating them.

With static analysis enabled, the language server also infers symbols, arguments
and members from editable input. It receives the full document and cursor through
a provider contract, with a guarded resolver for current stored bindings. The
native compatibility adapter can project one eligible stored closure ahead of the
input and map returned edits back to console positions. Source retrieval reads
bounded syntax from closures enclosed by the global environment. Closures with
captured local or namespace environments remain unavailable because the projection
cannot preserve their scope.

For a table defined in editable input, a typed, unquoted prefix inside `[...]`
can match both inferred columns and standalone functions such as `fcase()`.
Function suggestions come from the language server and leave the receiver's
inference status unchanged. Executable receivers and explicit inspection
refusals retain the member-only filter.

Live inspection runs while R is idle. The backend checks each operator binding
and follows stored member and index chains. The `member-inspection-classes`
capability adds the receiver's ordered class vector and selected accessor to
`$` and `@` results. Older sessions retain the original member request format.
Enumeration, traversal and formal-name lookup share the same resolution rules.
They can reuse the cached value of a promise after R has evaluated it.

Workspace signatures and direct argument queries share the same formal
parameter lookup. Closures store their own formals. For primitive functions,
the inspector matches the stored value by identity against base bindings
and reads the corresponding prototype closure in base's `.ArgsEnv` or
`.GenericArgsEnv`. The index is built once per request that encounters a
primitive. Aliases retain the prototype's arguments even when a local name
shadows the base function. A primitive without a readable prototype has
no inferred signature.

For argument names the direct inspector reads just the tags of the formal
list. For argument values the `function-signature` capability returns the same
bounded signature as a workspace entry. This also covers hidden functions and
callables reached through stored members, slots and indices. The adapter
checks the root of the inspected path before using the formals. With static
analysis enabled, it also checks the call's lexical scope. A draft binding
for the root or a variable subscript supersedes the live selection. Reattached
hosts with only `function-arguments` support retain name completion.

The signature reserves space for every formal name first. It
encodes each readable default independently within the time, syntax and
byte budgets. The language server parses this metadata for argument matching
and literal choices. Stored character vectors use literal `c(...)` syntax
and qualified calls retain their original call heads. An unreadable default
leaves its formal name available. Inside a call an opaque argument occupies
its original position with an inert `NULL` so the server can still extract
neighboring literals. Static source projection requires complete stored
syntax and rejects unsupported embedded values.

- Default storage exposes named list entries and environment bindings, including
  inherited R6 methods. Active bindings are properties and stop traversal.
  The inspector verifies `[[` dispatch before listing keys or following an
  exact key, including on classed lists, environments and data-frame slices.
  Classed receivers require a live lookup. Verified wide lists expose up to
  1,000 keys. Unclassed lists can also use cached keys. Cached and live
  `[` completion use the full class sequence for `data.frame` and `data.table`
  method metadata.
- For S3 dispatch, the backend examines classes in inheritance order. Within
  each class, a global method takes precedence over the registered method.
  A registered child method takes precedence over a global parent method.
  The inspector recognizes stored accessor syntax for exact name tests,
  direct reads and method tables. Direct tables can be lists, pairlists,
  expressions, calls or environments. Inline and locally assigned name sets
  use the same checks for `names()` and `ls()`, including base-qualified calls.
  When `get()` allows inheritance, the inspector requires evidence that the
  key is local. It checks nested operations in the accessor's lexical
  environment. A tail call to base `NextMethod()`, `NextMethod("$")`
  or `NextMethod(generic = "$")` continues through the remaining `$` methods in
  class order. The inspector recognizes base-qualified calls and explicit
  `return()` wrappers when their operators resolve to base. The primitive `$`
  fallback allows partial matches only after ruling out later methods,
  including `$.default`. The inspector recognizes `.subset2(x, name)` on
  lists and environments and `unclass(x)[[name]]` on lists. Both forms
  bypass class dispatch and use exact keys. An explicit
  `exact` argument must be literal `TRUE`. A direct `x[[name]]` also requires
  verified ordinary dispatch.
  An exact membership test reserves its keys before later tables and
  `NextMethod()` are considered. Only branches with a verified read contribute
  suggestions. Rejected, computed and deferred keys still shadow later matches.
  A verified accessor determines the entire member list, including when a
  workspace snapshot contains private fields.
  A closure binder that only changes the method environment retains its formals.
- S4 completion and workspace snapshots read declared slots, including
  inherited slots. The inspector matches class name and package in the
  loaded `methods` class cache or an already available class definition.
  Ordinary S4 objects also carry stored slots when the declaration is
  unavailable. Extensions of basic R types require a declaration, which
  includes the implicit `.Data` slot. Traversal stops before extracting
  the data part.
- S7 inspection verifies the property accessor and reads declarations from
  the instance's class. The named `getter` field must be `NULL` for traversal.
  Only S7's reserved R attributes use a prefixed storage name.
  Computed properties contribute names only. Class definitions expose their
  public metadata and stored constructor signatures.

The resolver never invokes accessors, methods or active bindings, forces
promises, or evaluates defaults. Unverified dispatch prevents traversal and
callable inference. The C error boundary catches R errors and interrupts before
they can cross Rust frames. Verified callable names receive call edits. Their
stored formals feed the language server's argument matching in both modes,
including for previously executed objects whose constructor text is absent.

For a chain of named calls such as `df$group_by("Species")$ag`, a return
value exists only after the user runs the call. The guarded path accepts stored
receivers and stops at call boundaries. Optional static analysis can infer
methods and arguments from the available source in the language server.
The console leaves unresolved candidates empty. A result stored by the user
becomes eligible for live inspection under its own binding. For example,
after `grouped <- df$group_by("Species")`, completion on `grouped$` uses the
actual result and any safely readable method table.

Workspace names describe stored keys. The snapshot omits those keys when it
cannot include the object's class. For classed receivers, `$` completion
requires a verified accessor or ordinary dispatch, including on data frame
slices. If the accessor is still lazy, completion can identify its properties
once normal R use makes the method available. The inspector then uses the
active-binding flag to label properties such as `df$columns` without reading
their values.

Live results, including empty results, remain authoritative. A safety refusal
can use optional source inference only when the provider supplies evidence for
the requested receiver. Opaque bindings block unrelated package or global
namesakes; a draft override requires positive lexical evidence. Verified package
bindings retain their package identity. Cached workspace data supplies symbols,
search paths, schemas and available signatures; typing does not request member
inspection through `sess`.

Guarded reads are bounded by count, source size and deadline, and cached only for
one request. Input, document, runtime, package or session
changes invalidate outstanding results. Provider outcomes distinguish resolved,
empty, unresolved and pending analysis. Pending work can be retried on a later
request; unavailable evidence cannot authorize candidates. Cancellation propagates
to language-server requests and expires the provider's binding access.

Native syntax recovery, lexical scope, callable inference and package catalog
limits determine which source suggestions are available. With 0.3.23, a quoted
`[[` member can carry an edit covering the entire key, including its quotes.
Computed multidimensional subscripts remain limited by the installed provider.
Declared slots can supplement older hosts' attribute lists. A distinct draft
binding can supply members through static analysis. Inference gaps return no
receiver-specific suggestions. The
console retains native inference diagnostics and avoids executing a receiver to
obtain missing information. Completion logs use fixed, concise reasons without
including submitted code or object names.

#### Completion Frontends

`r.console.completionUI` selects `quickPick` (the default) or `inline`. Both use
the same candidates, matching, groups and insertion rules. Function arguments
receive selection priority once available; explicit user selections survive
refreshes. Matching is case-insensitive and requires the typed
characters to appear consecutively. Symbol suggestions rank exact matches
first, then prefixes, then matches within the name.

For `::` and `:::` the console requests up to 4,096 candidates by default
so users can browse package members before entering a prefix. The console
language server restores its ordinary limit after each request and respects
an explicit `languageserver.max_completions` option. Typing a prefix can
retrieve matches beyond the initial list.

Quick Pick supports asynchronous initial results and search refinement. Typing
`stats::lm` in an open picker searches the `stats` namespace for `lm` and keeps
`stats::` in the displayed result and the accepted edit. Each picker owns
cancellation and validates replies against its current query. Clearing
a search restores a complete baseline or requests the original input again.
Provider edits are composed with the preview and checked against the original
buffer, including quoted prefixes and multiline suffixes.

Inline completion supports Tab or debounced typing triggers. Ordinary names obey
`inlineCompletion.minCharacters`; member, argument, namespace, subscript and pipe
contexts can trigger earlier. Tab accepts a selection. Enter also accepts it when
`inlineCompletion.acceptOnEnter` is enabled, otherwise Enter submits input. Stale
visible results request a refresh before acceptance. Escape dismisses the list.
Accepting a function preserves an existing argument list and can trigger argument
suggestions in typing mode. With either inline trigger, accepting a package edit
ending in `::` opens the package's exports automatically. Quick Pick waits for
another explicit request. A package name in a loader argument keeps the
provider's bare or quoted spelling.

The transient panel follows the input caret, terminal width, Unicode display-cell
widths and configured suggestion colors. Keyboard navigation, group buttons,
scrollbar and mouse handling share a bounded viewport. Suggestion rows are excluded
from replay. Prefix-only edits can reuse safely rebased candidates while refreshed
results are pending; changed surrounding input invalidates reuse.

#### Language Server Lifecycle

Each console UI owns a separate R `languageserver` process using the selected R
executable, normalized launch environment, configured arguments and project working
directory. R processes its normal user and project startup files on every launch.
A temporary LSP workspace avoids project indexing. In-memory `r-console://`
documents hold editable input; diagnostics are disabled. A silent initial
completion prepares caches. Static mode also prepares attached-package metadata
through a namespace-only document, leaving metadata construction and limits to
`languageserver`. Version 0.3.23 handles virtual document closure and pending
request cancellation directly. The 0.3.22 adapter handles closing documents
without a filesystem path.

Windows uses authenticated loopback TCP; Unix follows `r.lsp.use_stdio`. TCP peers
prove possession of a per-process secret with HMAC-SHA256 and fresh nonces before
LSP traffic starts. TCP children use the OS null device for stdin and stdout,
with lifecycle output on stderr. Stdio mode uses stdin and stdout for LSP traffic.
Disposal cancels work, stops the child and removes its temporary workspace.

At completed main prompts, the embedded runtime publishes the effective ordered
`.libPaths()` list when it changes. Reattachment receives the last completed
snapshot. The client synchronizes attached packages with `rConsole/syncSessionState`
and library order with `rConsole/syncLibraryPaths`. Live library paths take
precedence over the language server's startup paths. R's ordinary `.libPaths()`
normalization applies with site-library inclusion disabled. The console language
server derives its libraries from R startup and the live session; vscode-R's
`r.libPaths` and `r.useRenvLibPath` settings do not configure this process.

Each new process receives the latest paths through a count and numbered
`VSCR_LSP_LIBRARY_*` environment variables, preserving complete path strings.
Inherited transport variables are cleared, and malformed snapshots fail startup.
The startup script applies the supplied order before loading `languageserver`.
Library synchronization and package reconciliation share server replacement,
coalesce concurrent changes and invalidate stale completion requests. The
interactive R session retains its loaded packages throughout.

Library synchronization and package reconciliation have bounded deadlines and
retry backoff. A stalled update permits one automatic server replacement, with
the old process required to exit first. Repeated timeout or failed recovery stops
automatic replacements and asks the user to reopen the console. A replacement
that loads a conflicting package installation during startup suspends completion
and reports the conflict. Unchanged inventory is verified without repeated
restarts; changed libraries or installations allow another replacement. Successful
verification resumes completion. A request interrupted by replacement can reopen
its document and retry once.

Library-path evaluation and UTF-8 conversion run inside the shared C-only
`R_ToplevelExec` boundary in `runtime/r_api_guard.c`. Its calling-error handler
prevents internal errors from invoking user error hooks. Evaluation uses
`Rf_eval`, keeping that handler active throughout the read. Library-path reads
and member inspection retain independent state.

The reader copies up to 256 paths into caller-owned buffers within the
control-frame byte budget, releasing temporary translation allocations after
copying. Rust constructs strings only after a successful read and checks the
resulting UTF-8 byte budget. Errors, interrupts and invalid or oversized results
preserve the previous snapshot; the next main prompt can retry.

#### Package Monitoring And Refresh

The inventory follows the effective library list in R search order. Added paths
receive workers and initial scans; removed paths release their monitoring.
Reordering preserves existing pins, watches and inventories. Each monitored
library has one Node worker for filesystem operations, keeping blocked filesystem
calls off the extension host and independent of healthy libraries. All consoles
share a limit of 32 workers; a retired worker keeps its slot until it exits.
Each directory enumeration and each library's retained package records are bounded
to 4,096 entries. Excessive or unavailable libraries retain their last verified
state and report the limit.

Monitoring uses non-recursive filesystem notifications for library directories,
up to 128 immediate ordinary package directories per library, and the parent
entries needed to validate library locations. Reaching the package-watch limit
reports reduced coverage while retaining the library watch. Idle monitoring has
no periodic filesystem poller. Changes deeper inside a package are outside its
scope, and network filesystem support determines notification delivery. Scans
compare names and filesystem metadata for
ordinary `DESCRIPTION` and `Meta/package.rds` files. The monitor does not read or
deserialize their contents; R owns package validity and namespace loading.

Configured roots may include network paths and directory aliases. Initial
resolution pins the physical library, its ordinary ancestors and alias dependencies.
Routine validation checks those identities without following replacement targets.
A missing, replaced or redirected library or ancestor suspends that library's
monitoring, closes its watches and retains its verified inventory. Review New
Location resolves a candidate for display; Trust and Resume adopts it only after
timely revalidation. Dismissal, rejection or timeout keeps monitoring suspended.
Removing and readding a configured library establishes a fresh pin.

Package symlinks, junctions and linked metadata are excluded from reconciliation;
the monitor observes link-entry identity without resolving its destination.
Suspended or unverified libraries and installation locks remain barriers in R's
search order. Healthy earlier copies can still refresh. The R adapter uses
`find.package()` on eligible candidates so invalid earlier installations can
leave a valid later copy selected. Linked lock-backup paths are excluded.

Ordinary named `00LOCK-package` directories defer that package, and `00LOCK`
defers the library. Changes must be stable across two scans before publication.
Lock release triggers reconciliation even when package identities are unchanged.
While the console evaluates R, inventory publication and ordinary package-watch
reconciliation pause; location validation remains active. The next main prompt
reconciles accumulated changes. Busy reconnects and nested input retain the hold.

The coordinator publishes verified observations while other libraries are pending
or unavailable. Revalidation around scanning, watch registration and publication
rejects stale observations. Deadlines, bounded pending requests and limited
recovery attempts prevent an unresponsive worker from accumulating work. Timely
recovery requests a fresh validation; a crashed worker requires reconfiguration.
Filesystem events can trigger another check after automatic recovery is exhausted.

`rConsole/refreshPackages` updates package names and invalidates metadata for changed
selected installations, including same-version replacements. Lower-priority copy
changes preserve an unchanged selected copy's completion data. A changed package
already loaded in the language server requires process replacement. Package
changes invalidate affected visible suggestions and requests. Filesystem events
drive scans independently of typing.

Initial discovery establishes baselines quietly. The R Console Language Server
output channel reports verified library order and counts, package additions,
updates and removals, refresh decisions and genuine failures or recovery.
Superseded observations are rescheduled as ordinary work.

These safeguards govern console-owned background monitoring. R evaluation,
startup files and package loading retain ordinary filesystem access, including
configured network locations. R Console is not a sandbox. Path checks and Node's
path-based filesystem calls also cannot make every operation atomic with a
concurrent filesystem mutation.

#### Keybinding Dispatch

In Quick Pick mode, the contributed `F7` keybinding invokes the active console's
forced-completion handler. `KeyProcessor` maps the xterm `ESC [ 18 ~` sequence
to the same handler when `terminal.integrated.sendKeybindingsToShell` forwards
F7 to the pseudoterminal. Tab performs indentation or contextual completion
according to the input position. Forced completion opens Quick Pick with cached
entries and fills it asynchronously as workspace and language-server results
arrive.

#### Syntax Highlighting

`src/Terminal/rendering/consoleSyntax.ts` tokenizes console input locally.
`src/Terminal/rendering/syntaxTheme.ts` maps the token types to the active VS Code theme's
semantic-token colors.

## 4. Self-managed Console

Self-managed console implementation is split between:

- [`src/extension.ts`](../src/extension.ts)
- [`src/Terminal/rTerminal.ts`](../src/Terminal/rTerminal.ts)
- [`src/Runtime/backend/runtimeBackend.ts`](../src/Runtime/backend/runtimeBackend.ts)

R Console manages the embedded backend's lifetime, frontend attachment, replay
state, and persistent session records.

### 4.1 Runtime Session Handles

`runtimeBackend.ts` exposes:

- `start(args, options)`
- `reconnect(info, prepared?)`
- `attach(session, handlers)`
- `detach(session)`
- `hasCapability(session, capability)`
- `canUseSessionCommands(session)`
- `sendSessionCommand(session, command)`
- `requestParseStatus(session, code)`
- `inspectMemberNames(session, query)`
- `close(session)`
- `closeAndWait(session, selection?)`
- `isAlive(session)`
- `getPid(session)`
- `getReconnectInfo(session)`

`RTerminal` stores the returned `RuntimeSessionHandle` as its backend session.
The handle is used for all protocol commands and for exporting reconnect state.

### 4.2 Persisted Console Records

Workspaces store individual replay files in `context.storageUri`. A window without
a folder uses `context.globalStorageUri/folderless/<window-id>`. The extension saves
the window ID in `context.workspaceState` and reuses it on reload. The logical
`persistent-sessions-v<protocol>.json` path remains the basis for deriving the
existing broker scope; new saves do not create that shared file. Historical shared
files remain available for cleanup. Each replay envelope has storage-format version 1.

The live runtime broker holds the session connection identity and original launch
options, including R executable, arguments, working directory and bracketed-paste
behavior. Each replay file holds encrypted UI replay: output, dimensions, prompt
state, terminal name and panel or editor location. Editable input and its cursor
are excluded from new snapshots. Non-secret session UUID and PID fields identify
the runtime associated with each record.

`PersistentSessionStorage` discovers live runtimes by enumerating protected Unix
socket directories or the Windows named-pipe namespace. Each candidate supplies
its connection record through the same protected broker used for credentials.
On Windows, one helper checks matching R Console pipes in groups of up to four.
The checks in each group run concurrently and share a ten-second deadline.
Completed results remain available if another check times out. An empty list
needs no helper, and Refresh shares a discovery pass already in progress.
When discovery finishes with no sessions and there is no cleanup to perform,
the manager reports that result even if an earlier helper launch failed.
On Unix, up to four requests run concurrently. After five seconds the extension
stops scheduling candidates, and Refresh continues from the next one.
The broker retains the original terminal options and session identity,
bound to the SHA-256 digest of the absolute unversioned workspace registry path.
The scope remains stable across protocol-specific replay filenames. A live runtime can restore
an empty console view when replay is missing, malformed or cannot be decrypted.
Valid replay restores its saved UI state after matching a runtime in the same scope.
Supported authenticated historical runtimes remain available for manual shutdown.

On Unix, the broker registers a process-exit handler so normal R shutdown removes
its socket even when R exits without unwinding Rust stack frames. Rust destruction
also removes the endpoint. Cleanup checks the creating process and socket identity;
forked R children leave the parent's endpoint intact. Windows closes named-pipe
endpoints when the owning runtime exits.

Discovery removes abandoned Unix socket paths after a refused connection. A
30-second startup grace and revalidation of the private socket and parent-directory
identities protect recent or replaced endpoints. Permission errors, timeouts and
authentication failures preserve the endpoint. Abrupt termination can leave a socket
until a subsequent explicit discovery scan confirms it is stale.


Individual replay files store encrypted console output and display state. Each
session uses its own AES-256-GCM key, fresh 96-bit nonces, and 128-bit authentication
tags. The workspace scope, format version, session UUID and runtime PID form
authenticated associated data. The cleartext envelope contains the format version,
PID and encryption framing. Terminal location, name, replay
and prompt metadata are encrypted. Connection credentials and encryption keys
are held exclusively in process memory. Broker access trusts processes running
as the same operating-system user; encryption protects saved replay without
providing isolation from code executing under that account. Command history uses
the separate storage described in section 4.8.

Each persistent Rust runtime creates a random 256-bit key before R starts and
retains it in memory for that process's lifetime. The extension obtains a copy
through a local key broker: a user-owned Unix socket in a verified mode-0700
`.r-console` directory, or a Windows named pipe created with a
protected user-only DACL and remote clients denied. Socket permissions are 0600.
On macOS, the parent is the OS-provided per-user temporary directory obtained through
`confstr` / `getconf DARWIN_USER_TEMP_DIR`. Linux first tries `/run/user/<uid>` and
then the account database's home directory; other Unix systems use the account home.
Each candidate and its ancestry are checked for ownership and protection against
replacement by other users. Creation or socket-binding failures advance to the next
candidate. The key reader checks the same protected locations, including the home
location used by surviving runtimes. Existing unverified directories retain their
permissions and contents. Unix socket
names use the validated session UUID with its hyphens removed.
On Linux, socket paths of 108 bytes or more use a short `/proc/self/fd/<fd>/<name>`
alias while binding and connecting. Each operation holds an open descriptor to
the verified private directory through completion. The socket remains inside
the selected `.r-console` directory, and its canonical path supplies discovery
and cleanup. Path lengths are measured in bytes, including multibyte home names.
If the broker cannot start, the runtime advertises `ephemeral-session` and displays
a persistence warning. R evaluation and authenticated console communication remain
available. The frontend waits for capability negotiation before exporting reconnect
metadata and excludes ephemeral sessions from persistence and detachment. Disposing
their console closes the runtime; loss of the authenticated client starts a one-second
shutdown grace period. Encryption keys and plaintext session records remain absent
from disk.
The broker returns its PID with each response. Encryption-key (`RCK1`) and
connection-credential (`RCA1`) requests return independent session secrets. Record
registration (`RCP3`) and retrieval (`RCG3`) bind immutable terminal options to one
window scope and allow at most 64 KiB. Requests and responses have bounded deadlines.
On Windows, the client acknowledges each response and can send the next request
on the same verified pipe. If an older runtime closes the pipe after one response,
the helper reconnects and verifies the runtime again within the same deadline.
Runtime registration uses the existing broker independently of the replay save
queue. Registration is required before persistent attachment and replay saving.
On Windows, one registration helper stores the launch options and reads the
connection information. Once registration is acknowledged, a retry requests
only the missing information.

`WindowsRuntimeSelection` owns one `--session-requests` helper in `attach` or
`shutdown` mode for the entire confirmed selection. The session manager's records
supply session identity, launch options and display state. Every reattachment
attempt and detached shutdown obtains its connection address on demand through
`RCI1`. The extension validates the returned session ID, PID, port and protocol
version, then requests a credential copy through `RCA1` and opens TCP directly.
Discovery results and earlier connection attempts are not used as an address cache.

In attachment mode, `RCK1` retrieves a replay key once per restore after validation
of the encrypted replay envelope. Runtime authentication retries repeat `RCI1` and
`RCA1` within the original group deadline. Replay restoration is separate from
those retries. Shutdown mode permits connection and credential requests only.
Helper failure preserves completed results and leaves unfinished sessions available
for explicit **Retry**. Each explicit retry selection owns a new shared helper.

The helper holds the pipe while checking the server PID and comparing the
server's Windows user SID with its own.
It requests only identification-level pipe impersonation and returns results
through an anonymous stdout pipe with bounded output.

The extension retrieves a fresh key copy for each session encryption or decryption
operation and clears it in a `finally` block, including authentication failures and
cancellation. Connections similarly acquire and clear a credential copy per handshake.
Subsequent saves, reconnects and detached shutdowns retrieve new operation copies.
No key or credential is retained in the extension's session records or replay cache.
Writable transport buffers are cleared; JavaScript garbage collection prevents a
guarantee of immediate erasure of every internal copy.

Once the broker acknowledges registration, the extension starts creating a
private replay file in the background. Its name is
`<PID>-<SHA256(workspaceScope + ":" + runtimeUUID)>.replay`. Authentication and
vscode-R setup proceed without waiting for the file. The startup attempt runs
outside the replay queue and uses exclusive creation so a late open cannot
overwrite a completed save.

Detach and graceful deactivation write encrypted output directly into that file.
If it is missing, the save retries creation within the same 4.5-second budget.
If storage remains unavailable, the live R session can still reconnect with an
empty view. The startup attempt is silent. A failed save reports the error.
If a restored console is still waiting for live runtime state, either action
cancels the pending connection and preserves the existing replay.
The save operation owns the captured replay until it finishes. The session manager
retains only runtime and view metadata. Reattachment reads scrollback from the
encrypted replay file and starts with an empty view if the read fails or times out.
Ordinary R execution and idle prompts perform no replay file operations. Successful
runtime reattachment clears the file without deleting it. Failed or cancelled saves
clear incomplete contents where possible and discard their captured snapshot.
Confirmed runtime termination deletes the file. A new console launch also cleans
up files left by ended runtimes.

Each selected session reads and decodes its own replay. Reads, writes and clears
for the same file run in order, so a slow broker does not delay another session's
reattachment. If the extension deactivates during preparation, it discards the
returned credentials and leaves the session detached. On Windows, one helper requests all
keys for a save batch concurrently and forwards each result immediately. Each file
can save as soon as its key arrives. Unix uses the existing direct socket requests.
One 4.5-second deadline covers graceful deactivation, including capture, saving and
disposal. There are no phase reserves, temporary files, shared replay registry,
locking helper or periodic saves. Failed sessions do not delay healthy saves.

Reads accept regular files up to 64 MiB and stop at the limit even if a file grows.
Save batches accept at most 256 distinct runtime identities and 64 MiB of encrypted
output. Authenticated encryption binds replay to its runtime and workspace; output
is decoded only after authentication succeeds. An unexpected VS Code crash can lose
recent console output while leaving the runtime available for reconnection.

Ctrl+L clears captured console output from the in-memory replay. The next
successful detach/deactivation save records that cleared replay. Unsubmitted typed or pasted
input stays in the active console only. Detach discards it before capturing replay,
without submitting it or interrupting running commands. Reattachment starts with an
empty input buffer and cursor; historical draft fields are ignored. Previously
submitted commands and output provide optional visual continuity. Command history
has its own storage and deletion command.

### 4.3 Registry Loading And Pruning

Extension activation creates the storage infrastructure and registers commands.
Contributed R Console commands activate the extension on demand. VS Code startup,
editor language and file type have no console activation event. Activation starts
one background broker discovery pass for surviving sessions and
automatically offers authenticated shutdown of supported incompatible runtimes. The requested command runs independently
of discovery and the notification response. Discovery reads workspace-scoped
runtime metadata without retrieving credentials, decrypting replay or reading
bootstraps. Windows uses the native broker helper. The manager shares a pending
activation discovery pass; later openings and Refresh start a new pass.

Opening **Manage Persistent Sessions** or choosing **Refresh** enumerates broker
endpoints through `src/Runtime/sessions/sessionReconnectStore.ts`. Concurrent
requests share one bounded discovery pass. The manager merges discovered identities
with live views and the names and locations of detached consoles. It also reads bounded historical
plaintext registry metadata to identify incompatible sessions. This read performs no
replay decryption or bootstrap access. Incomplete discovery appears in the
picker, where Refresh can retry; available sessions remain actionable.

Creating a console launches its own runtime directly and registers its identity
through its startup transport. Historical replay and cleanup are independent of
runtime startup. A replay save touches only the requested individual files and
retrieves keys only for the snapshots being saved.

Selecting a detached discovered session retrieves optional replay for that identity
through `src/Runtime/sessions/persistentSessionRegistry.ts`. Only a readable encrypted
replay for that session triggers a replay-key request. Live session discovery validates identity, PID, protocol and scoped
launch options; replay is independently validated against that identity. Missing,
invalid or unavailable replay permits an empty console view. A discovered record
carries an explicit runtime-only marker and cannot overwrite historical output.
The session manager lists attached consoles using their reconnect metadata and view names.
Attach, retry, detach and close resolve each selected session ID to its current console
record. Only detach and extension deactivation capture live scrollback for persistence.

Each replay file belongs to one runtime in a workspace or folderless window.
Cleanup checks process liveness without retrieving encryption keys or launching a
helper. Other live runtime files remain intact. File failures use sanitized messages
and do not prevent runtime reconnection.

Confirmed exit removes the replay file for that runtime and workspace. A new runtime
launch retries leftover cleanup. A replay save batch checks each identity independently
and writes eligible sessions even when another record is rejected.
**Retry Cleanup** manually retries failed file clearing or deletion. It never retries
an expired save, captures replay or retrieves keys. There are no periodic retries.
Historical shared files remain intact while any recorded runtime is alive or cannot
be identified; once all have ended, cleanup deletes the whole file after checking
that its contents have not changed.

For sessions with a compatible protocol, startup discovery compares the live
`runtimeVersion` with the bundled version for the current platform in
`sidecar/pty-host/runtime-versions.json`. A different or missing version
(including v0.6.1 sessions) triggers a recommendation to start fresh sessions
for fixes and new features. The notice allows reattachment and normal use.
Dismissal and **Keep Running** leave all sessions running.

For one affected session, **Close Session** confirms shutdown directly. For
several, **Close Sessions…** opens the session picker with the affected sessions
preselected. Only confirmed selections close. The extension rechecks session
identity and skips sessions that have reattached or started attaching while
the notice or picker was open.

Historical shutdown supports released backend connection protocol 2 and always
requires mutual authentication. Protocol-1 records and records without a protocol
version are excluded from the shutdown catalogue and workspace-state index. There
is no process-inspection or unauthenticated fallback. Removing support does not
delete existing unsupported connection files.

Authenticated pre-broker historical sessions use a bounded workspace-state fallback containing
UUID, PID, protocol, port, working directory and available display names, without
credentials or replay. This preserves their visibility when historical credentials
are unavailable; attempted shutdown then reports an actionable error. Fallback
writes merge successfully read saved metadata before persisting, so recovery from
a read failure preserves entries whose original historical file is unavailable.

The historical `persistent-sessions.json` stays in place, byte-for-byte,
while any recorded historical session remains alive or unidentified. Its credentials
are used only after explicit shutdown confirmation. Each confirmed close operation
parses the shared JSON once and keeps the selected tokens in memory for that
operation. The parsed document and its replay are released immediately after token
extraction. Historical backend connection files (`r-console-session-<id>.json`) also remain until
that session exits. These metadata files are separate from vscode-R attachment
scripts. New consoles use their individual
replay files without modifying historical files. Historical replay is not restored
or migrated; runtime discovery remains available independently of it.

The separate protocol incompatibility warning offers **Close Old Session** and **Cancel**.
After dismissal, Manage Persistent Sessions includes supported incompatible runtimes under
Close Session and Close All Sessions, with incompatible counts in the action menu.
Their first-line description is “Incompatible — cannot attach; shutdown recommended.”
The detail line retains the working directory and session ID. Attach and Detach
operations select only compatible sessions. Refresh updates the list without
repeating the startup notification. Close All confirms the incompatible count and
uses each selected runtime's verified shutdown path. The retained historical
records stay separate from current replay, so declining shutdown continues to leave
the same entry and verified Close actions available after reload.

Confirmed shutdown uses the saved port and session-specific credential for mutual
authentication. The backend must report the recorded PID, protocol version,
embedded-R identity and shutdown capability before receiving the sole command,
`shutdown`. After process exit is confirmed, cleanup unlinks that session's
backend connection file. The old registry is removed when all its recorded sessions have exited.
Partial shutdown preserves the remaining old registry and live sessions' files.
Permanent shutdown uses cleanup-only persistence operations, preserving surviving
encrypted rows without exporting snapshots or retrieving their replay keys.
Historical shutdown cleanup operates on historical files independently of current
replay availability. Each historical file is attempted even when another file has
failed; affected files retain their failure and retry state.
Successful connection-file cleanup clears its failure state even while that registry is
retained for other sessions.
Authentication or shutdown failure is reported and never triggers process killing.

Cancel leaves the old process and files untouched. If a supported old R session later
exits while detached, its saved files are cleaned on the next successful new
console launch or an explicit cleanup. There is no periodic cleanup heartbeat.

A successfully started new R Console schedules cleanup of already-ended sessions.
Living supported incompatible sessions keep their historical files, backend connection files and indexed
metadata. File deletion failures preserve the affected data and remain available for
explicit retry. Current runtime startup and individual replay saving remain independent.

Old replay and credentials are never migrated or written to SecretStorage. Historical shared files
are deleted only after confirming all recorded runtimes have ended and checking
that the file contents have not changed. Supported historical connection-file cleanup uses
unlink with a validated session UUID, tolerates an absent file and leaves symlink
targets untouched. Authenticated shutdown reads neither those connection files nor
process environments. Broker-enabled sessions use the protected runtime-memory
transport.

### 4.4 Creating A Console

Creating a console follows this implementation path:

1. `createRTerminal(...)` resolves `RTerminalOptions`
2. `new RTerminal(...)` creates the terminal controller
3. `attachTerminal(...)` creates a VS Code pseudoterminal
4. `RTerminal` calls the runtime backend to start a session
5. `runtimeBackend.ts` starts `R_CONSOLE_HOST`
6. the backend publishes connection details in memory and reports startup through its anonymous pipe
7. the extension registers persistent launch options with the broker and starts
   replay file creation in the background while the client connects to the
   loopback server
8. backend events update terminal state
9. a successful runtime launch triggers cleanup of files left by ended sessions

Output is saved on detach or graceful deactivation.

#### Clipboard Paste

Bracketed clipboard paste inserts normalized text at the cursor in the same
`InputState` editor used by history recall. Multiline content and trailing newlines
remain editable until Enter submits the input. Pasting into recalled history
expands it for editing. Top-level and nested reply prompts share the paste handler.
The terminal always enables bracketed clipboard paste, independently of the
`r.bracketedPaste` setting used by vscode-R for editor sends.
An Enter following the closing paste marker submits the input, including the Enter
appended by vscode-R editor-send commands.
At nested reply prompts, programmatic reply routing requires a newline in the
incoming input event. Typing and editing keys operate on the pasted draft.

#### Submission Queue

Enter and programmatic sends reserve their submission
positions synchronously. Completeness checks run in reservation order, while
completed expressions can enter execution immediately. An incomplete tail passes
to the next reservation before that reservation is checked, including when the
tail is waiting behind an executing expression. With no accepted successor, the
tail becomes editable; normal input handling includes that buffer in the next
Enter snapshot. Ownership transfers between the queue and input editor
at that boundary.
Enter retains literal whitespace and applies its continuation newline at the
saved cursor only when input is incomplete. Each complete expression is recorded
in history as it is accepted, so interrupting later parsing preserves earlier
entries.

#### Readiness and Cancellation

Completeness checks combine a local TypeScript heuristic with the console's
native R parser when available. Native requests wait for a confirmed top-level
ready state; their 150 ms timeout starts after sending. A per-console notification
wakes waiting checks on readiness or cancellation. Each submission receives its
console's parser explicitly, and runtime callbacks carry the owning session
generation. Dispatch requires readiness, including after attachment to a busy R
session. Cancellation invalidates queued reservations by generation and releases
the queue for fresh input. Failed delivery restores pending source at its saved
continuation boundaries, including literal newlines and cursor positions.

### 4.5 Attaching A Detached Console

Attaching a detached console follows this implementation path:

1. The persistent-session manager uses the selected in-memory session record and
   combines current settings with its retained launch options. The manager
   resolves the current R options once per selection, using asynchronous process
   queries on Windows. One confirmation covers all selected sessions with a
   changed R executable path. Matching sessions proceed independently. Each
   terminal keeps its own launch options and environment.
2. `RTerminal` rebuilds the frontend and terminal replay, then starts runtime IPC
   reattachment with up to three attempts. The terminal retains its restoration
   mode throughout its lifetime, so opening its view can only use the original runtime.
   An unavailable runtime at view opening settles the runtime attachment as failed.
3. Successful authentication, protocol negotiation, and live session state enable
   console input and output. Historical replay prompts cannot enable sess setup.
4. The sess integration attaches R to vscode-R with up to three attempts,
   submitting its command only at an empty main prompt.

Input changes schedule one deferred readiness check after the complete edit.
Clearing input typed during attachment resumes it when live prompt state and
the existing submission guards permit it. Buffered paste, queued input, running
commands, and nested prompts defer attachment. The check preserves the current
attempt count. On Windows, only explicit recovery restarts a failed attachment.

A runtime IPC failure leaves the surviving R process available for later recovery
and stops the dependent vscode-R stage. A vscode-R attachment failure leaves the
connected R console usable. Concurrent requests for the same session share one
attachment operation.

Completed attachment failures produce a standard VS Code failure notification
without waiting for other selected sessions. Failures completed in the same turn
share one notification; later failures produce their own notification. The message identifies
sessions as `R Console (<PID>)`, groups them by failed connection stage, and offers
shared **Retry** and **Close** buttons with recovery guidance. The existing review
picker presents the failed sessions as individual preselected rows.
Both buttons invoke the existing manager command with only the failed sessions
from that notification. Its review picker preselects those rows. Successful and
unrelated sessions remain excluded. The manager refreshes state after review;
recovered sessions and attempts already in progress are excluded. Retry starts
runtime IPC for disconnected sessions or only sess for consoles whose IPC works.
The ordinary Attach Session action includes consoles awaiting vscode-R attachment.

### 4.6 Detaching Or Closing A Managed Console

Detaching a console disconnects the frontend socket, disposes the VS Code
terminal UI and leaves R running. Section 4.7 describes when output is saved.

The session manager asks for confirmation before permanent closure. For a
recovery request, it then excludes sessions that recovered while the dialog
was open. The runtime update notice uses the confirmation rules in section 4.3.

Closing a terminal or editor tab and pressing Ctrl+D on empty input use the same
shutdown procedure as the manager. Concurrent requests share one operation.
The extension resolves the runtime identity even when the initial vscode-R
attachment is pending and verifies runtime exit before removing saved replay.
Confirmation cancels pending attachment and replay work for the selected
sessions. Late main prompts cannot restart attachment. If shutdown fails,
**Retry** can restart a cancelled attachment. An established vscode-R
connection remains available until runtime shutdown succeeds.

On Windows, each confirmed Close may start a new helper after a previous helper
launch failed. This applies to manager actions, console closure and old-session
shutdown offers. The selected sessions share one helper. Cancelling confirmation
does not start a helper, and another launch failure keeps background attempts blocked
until a later explicit action succeeds.

While the close prompt is open, R can continue evaluating or waiting for
input. Closing during startup releases the console-owned attachment proxy
and script. If shutdown fails before the first
runtime connection completes, the console retains the host PID, endpoint and launch
credential. A subsequent Close can authenticate directly with that host, then erase
the credential once it verifies the host has exited. If runtime registration has begun,
cleanup waits for both verified exit and completion of the registration write.
Cancelling a replay write preserves an untouched file and clears a partial
write before a later read. Other sessions can finish saving their replay.

An attached console sends the shutdown frame through its authenticated runtime
connection. If the write fails and the process remains alive, the session stays
available for explicit retry. A confirmed close opens a separate authenticated
connection only when the original socket is absent or destroyed.

Confirmed Close ends the host without sending R an interrupt or returning EOF.
An interrupt could invoke a user handler. EOF could start normal shutdown and
run `.Last()` or resume an expression waiting for input.

At a main prompt, continuation prompt or nested input request, the host discards
queued input and wakes the input callback. The callback calls `R_CleanTempDir`
when available on R's main thread and exits the process directly. When R is
running code or starting up without an input wait, the command thread exits
the process immediately. Only R's main thread can run R cleanup, so a forced
exit can leave the session's temporary directory behind. A two-second deadline
bounds a blocked input callback or cleanup. The extension verifies process exit
before removing the session record and replay file.

An explicit `q()` follows R's normal shutdown rules, including `.Last()` by
default. Detach and Cancel leave the running R session in place.

Detached Windows closure uses the shared runtime selection described in section 2.2.
Each session retrieves live connection information and a credential copy, then sends
the shutdown frame as soon as it authenticates. The detached socket has a two-second
inactivity timeout. Each process has an independent five-second exit check. Both paths
wait for the known R process to exit before deleting its persistent record and
cleaning up the console's sess proxy. Shutdown failure keeps the record and
reports the failure. Process-exit verification runs programmatically within the
existing confirmed action.

### 4.7 Saving Console Output

The runtime broker retains reconnection information from registration onward.
Only explicit detach and graceful extension deactivation capture console output.
Detach captures the selected sessions. Deactivation captures eligible attached
consoles, including busy ones, on extension restart, window reload or shutdown.
It skips sessions awaiting live runtime state or undergoing permanent closure.

`RTerminal.exportPersistentState()` supplies the snapshot. `ReplayLifecycle`
holds it until the save finishes or expires. The manager keeps the runtime and
view metadata without the scrollback. Reattachment cancels unfinished saves for
that session before reading its file. There are no periodic saves or queued
retries. **Retry Cleanup** only retries failed cleanup.

### 4.8 Command History

`src/Terminal/history.ts` provides in-memory command history for console input,
search, and navigation. One shared background worker owns file access,
workspace-path resolution, parsing, and compaction through `historyStore.ts`.
Foreground updates are immediate; storage requests and acknowledgements run
asynchronously.

#### Storage and Scope

Each console selects a history scope at creation or reattachment through
`r.console.historyScope`. The default `workspace` scope shares commands between
consoles whose initial working directory belongs to the same workspace folder.
The `global` scope and consoles outside a workspace use a shared global history.
Files are stored under `context.globalStorageUri/history/` as `global.history`
or `workspace-<SHA256>.history`.

History records contain multiline command text, a timestamp, a stable command
ID, and a completion marker. Files hold up to 20,000 commands; compaction retains
the newest 19,000 before subsequent appends. The `# r-console-history-base:`
marker tracks removed entries so consoles can maintain stable navigation
positions across compaction and duplicate commands.

New history directories and files request Unix permissions `0700` and `0600`.
Windows uses inherited filesystem permissions.

#### Writes and Recovery

Readers and writers coordinate through a per-file lock. Normal appends reconcile
bytes added since the last disk offset; file replacement or compaction triggers
a full reload. The foreground keeps pending local commands until the worker
acknowledges their saved IDs. Stable IDs make retries idempotent while preserving
distinct occurrences of identical commands.

Lock contention and write failures leave submissions queued for retry. A failed
append rolls back its partial bytes when safe. Recovery from an incomplete
tagged record uses an atomic rewrite under the file lock, retaining completed
records from every console. Failed appends restore the disk cursor and count;
when compaction has completed, recovery retains the compacted snapshot together
with pending commands. The foreground restores its history and navigation cursor
after a failed write so unsaved input stays available.

A replacement worker replays unacknowledged records and uses worker-instance
tokens to reclaim locks owned by its terminated predecessor. Invalid or empty
lock owners are reclaimed after the stale-lock timeout.

Console disposal queues remaining writes and releases the UI. The worker drains
those writes after the console closes, and extension shutdown provides a bounded
drain interval before stopping the worker. Durable storage requires successful
acknowledgement before VS Code exits.

#### Navigation and Search

The foreground holds a sliding window of at most 400 history rows and fetches
adjacent 200-row batches on demand. The worker supplies location hints when a
boundary occurrence has been deleted in another window. Selecting an older
entry loads the surrounding records before restoring its navigation cursor.

Up/Down and Ctrl+P/Ctrl+N skip consecutive identical entries during navigation.
Ctrl+R searches backward for the current line's trimmed text anywhere in a saved
command; repeated presses use the original term to find earlier matches.

F8 (`r-console.searchHistory`) uses a VS Code Quick Pick with native checkboxes
and Select All. The worker searches the retained history and returns the newest
50 matches initially. Approaching the last active row requests another page;
the Load More toolbar action also supports explicit paging. Pages use stable
occurrence IDs and recover their position after cursor deletion. Exact-duplicate
collapse follows a preference stored in global state.

The picker defers visible foreground cache updates while processing worker
snapshots and persistence acknowledgements immediately. Its navigation positions
remain stable while additional submissions reach storage. Closing the picker
reconciles the visible cache.

An empty history displays a hint in the search box. A populated picker shows
the loaded entry count in its title. Changing the search clears checked
selections. Enter and OK use the same acceptance event to restore checked
commands in chronological order as editable input. A single selected occurrence
restores its history position. Multiple selections form a combined draft;
Up starts at the newest saved command and Down past that command restores the
draft. Editing the combined input expands collapsed history navigation.

#### Deletion

The picker trash action deletes checked occurrences from the loaded results.
Delete All Command History clears the active history scope. After deletion,
the picker refreshes its loaded range with the current query.

Deletions rewrite the file under its lock. Durable deletion metadata stores
occurrence IDs or command hashes together with a submission-time boundary.
Queued submissions are checked against those rules, allowing delayed writes
from other windows to respect deletions while accepting later commands.
Deletion rules remain until a newer rule subsumes them, since another window
may replay a delayed submission with its original timestamp.

## 5. Packaging And Artifact Provenance

`.github/workflows/release.yml` packages x64 and ARM64 VSIX files for Windows,
macOS and Linux. `sidecar/pty-host/runtime-versions.json` records runtime release
versions independently of the connection protocol. The workflow can reuse a
sidecar from the previous stable release when its target version and build inputs
match. A change to the runtime version, Rust sources, Cargo manifest or lockfile
triggers a fresh build. Changes to the checked build scripts or Windows resources
require a version bump for the affected targets.

Before extraction, `gh attestation verify` checks the previous VSIX against
its release tag and commit. The workflow checks the target platform in the VSIX
manifest and verifies the extracted executable's own attestation, which may
come from an earlier build. Both checks require this repository's release
workflow and GitHub-hosted runners. A release that predates attestations
triggers a fresh build. Failed verification stops packaging.

For publications from `main` and `v*` tags, the packaging job generates GitHub
attestations recording the build origin of each sidecar it compiles and each
final VSIX. Reused sidecars retain their original attestations. Builds from
`main` update the GitHub development prerelease. Version tags publish the same
VSIX files to GitHub Releases, Marketplace and Open VSX. Attestation verification
runs during packaging. Console startup and reconnection work offline.

The packaging job holds `id-token: write` and `attestations: write` permissions.
Registry publishing jobs use the `marketplace` and `open-vsx` environments,
respectively. Each registry's trusted-publishing policy must require its matching
environment to isolate publishing access from the packaging job. All three jobs
install dependencies with `npm ci --ignore-scripts`.

## 6. Files To Read First

1. [`src/extension.ts`](../src/extension.ts)
2. [`src/Runtime/backend/runtimeBackend.ts`](../src/Runtime/backend/runtimeBackend.ts)
3. [`src/Runtime/backend/backendProtocol.ts`](../src/Runtime/backend/backendProtocol.ts)
4. [`src/Terminal/rTerminal.ts`](../src/Terminal/rTerminal.ts)
5. [`src/Terminal/rTerminal/runtime.ts`](../src/Terminal/rTerminal/runtime.ts)
6. [`src/Terminal/rTerminal/options.ts`](../src/Terminal/rTerminal/options.ts)
7. [`src/Runtime/VSCR/index.ts`](../src/Runtime/VSCR/index.ts)
8. [`src/Runtime/VSCR/sess/integration.ts`](../src/Runtime/VSCR/sess/integration.ts)
9. [`resources/r/console-profile.R`](../resources/r/console-profile.R)
10. [`sidecar/pty-host/src/runtime/host.rs`](../sidecar/pty-host/src/runtime/host.rs)
11. [`sidecar/pty-host/src/protocol.rs`](../sidecar/pty-host/src/protocol.rs)
12. [`sidecar/pty-host/src/main.rs`](../sidecar/pty-host/src/main.rs)
13. [`src/Terminal/rTerminal/lang.ts`](../src/Terminal/rTerminal/lang.ts)
14. [`src/Language/completion.ts`](../src/Language/completion.ts)
15. [`src/Language/consoleLspClient.ts`](../src/Language/consoleLspClient.ts)
16. [`src/Language/consoleLspClient/virtualRDocument.ts`](../src/Language/consoleLspClient/virtualRDocument.ts)
17. [`resources/r/console-language-server.R`](../resources/r/console-language-server.R)
