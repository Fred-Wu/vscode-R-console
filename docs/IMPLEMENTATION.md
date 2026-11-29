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
| | `sessions/` | Session key broker, native credential client, registry locks, and Windows pipe security. |
| `resources/r/` | `console-language-server/` | R completion adapters loaded by `console-language-server.R`. |

The completion root contains shared contracts (`types.ts`), orchestration
(`service.ts`), and source eligibility (`policy.ts`). The inventory root contains
`coordinator.ts` for worker orchestration and `inventory.ts` for scanning,
watching, and publication. The language client consumes the monitoring API in
`packageInventory.ts`. Internal modules import their implementations directly;
focused unit tests use those implementation paths.

Rust `main.rs` declares the `runtime` and `sessions` modules alongside the shared
wire protocol. The C build and native safety fixture use
`runtime/member_guard.c`. The R launcher resolves its adapter directory relative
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
- `R_tryEval`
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

Before loading `R.dll`, the backend preloads support DLLs from the selected R
DLL directory:

1. `Rgraphapp.dll`
2. `Rblas.dll`
3. `Riconv.dll`
4. `Rlapack.dll`
5. `R.dll`

The preload order resolves R and its support DLLs from the selected installation.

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
{"sessionId":"01234567-89ab-cdef-0123-456789abcdef","port":12345,"pid":67890,"protocolVersion":4}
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

The current backend uses protocol version 4, including library-path notifications and encrypted persistence.
Protocol 2 introduced authentication; v0.5.4 used version 1 without
authentication. The extension also checks the live `backend-ready` version.
This version is independent of vscode-R's `sess` integration protocol.

### 2.2 Reconnect Transport

Reconnect uses `RuntimeSessionReconnectInfo`:

- `sessionId`
- `port`
- `protocolVersion`
- `pid`

`RustSidecarRuntimeBackend.reconnect(...)` creates a new
`RuntimeSessionHandle` around that information and authenticates a connection
to the existing backend's loopback TCP server. Each connection obtains its
credential from the protected runtime broker and clears that operation's buffer
when authentication completes or fails. Backend session state retains only
non-secret connection identity. The initial connection uses the generated startup
credential for its bounded authentication operation and releases it on completion
or cancellation. Runtime reattachment permits three sequential attempts. Each
attempt reads live connection metadata, validates its protocol and PID, retrieves
the authentication credential, authenticates TCP, and waits for the ordered
`backend-ready`, `host-connected`, and live `session-state` confirmation. Temporary
failures wait 100 ms before the next attempt. Protocol incompatibility and invalid
authentication fail immediately. Broker requests have a three-second timeout
(3.5 seconds for the Windows helper); TCP authentication and live-state
confirmation each have a three-second timeout. A failed socket is closed before
the next attempt. Detach invalidates the operation generation so a late broker
response or authenticated socket cannot reconnect a discarded console view.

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
- `host-error`

Commands sent to Rust include:

- `submit`
- `reply-input`
- `interrupt`
- `set-width`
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

### 2.6 Shutdown Transport

Attached sessions close by writing a `shutdown` frame over the active socket.

Detached sessions close by:

1. constructing a temporary runtime backend in the extension host
2. reconnecting to the stored `sessionId` / `port` / `pid`
3. writing the same `shutdown` frame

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
| Optional session data requests | 1.2 seconds waiting for an R socket; 2 seconds for a response | Resolves unavailable workspace/completion data when the request expires. |
| Native parse query | 150 milliseconds after sending | Falls back to the local parser; submission readiness is checked before sending. |
| Backend startup and reconnect | 5 seconds for the startup pipe; 3 connection attempts with per-operation timeouts | A 100 ms pause separates attempts. Persistent runtimes remain available after failure. The native host has a 60-second initial connection grace and unlimited persistent reconnect grace. |
| Managed shutdown | 2-second detached socket inactivity timeout; up to 5 seconds waiting for process exit | Records remain available if authenticated shutdown or process-exit confirmation fails. |
| vscode-R session reattachment | 3 attempts; 1.5 seconds per attempt after R returns to its main prompt | Waits for vscode-R acceptance. Exhaustion shows a notification and keeps the console usable. |

Terminal rendering and completion use debounces to schedule UI work. Native
event polling drives R callbacks. Persistence heartbeats, history refreshes,
lock retries, and close waits coordinate storage and shutdown.

## 3. `vscode-R` Integration

R Console uses vscode-R's public session APIs to attach its embedded R session,
obtain workspace metadata. vscode-R manages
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
or `sess` implementation. Transport-specific state, startup, completion,
activation, reconnect, output filtering, and disposal stay inside the selected
implementation directory.

### 3.1 Startup Settings From `vscode-R`

R Console resolves the R executable in this order:

1. `r.executablePath`
2. deprecated `r.rpath.windows`, `r.rpath.mac`, or `r.rpath.linux`
3. `R` on `PATH`
4. the Windows R registry entry on Windows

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

The `SessProxy` is a transparent IPC proxy. The embedded R session connects to
the console-owned proxy endpoint, and the proxy connects to vscode-R's endpoint.
Raw newline-delimited JSON-RPC messages are forwarded in both directions. R
Console observes workspace responses and can request a workspace snapshot outside
the completion path. It never injects `completion` or `hover` requests while typing. It uses vscode-R's
public API for connection discovery, attachment preparation, terminal
registration, connection references, and session activation.

Before replacing an active R connection, the proxy waits for a newline-delimited
`attach` message with a nonempty session id. Upstream connections and session
requests begin after that message arrives. The proxy admits at most eight
pending connections, each with a three-second deadline and a 16 MiB line limit.
vscode-R validates the forwarded attachment handshake.

On Windows, the bundled host's `--secure-session-pipe` command applies a protected
DACL that grants access only to the current user and denies network logons. All
instances of the named pipe share that descriptor. The proxy publishes its
endpoint only after permission setup succeeds; setup failure closes the server.
Connections accepted during setup are closed before the endpoint is returned.
On Unix the socket resides in a private directory with owner-only permissions.

Forwarding follows Node's [stream backpressure contract](https://nodejs.org/api/stream.html#event-drain):
after a write returns false, the proxy pauses the source and retains the
unprocessed remainder of the current batch. On drain, it forwards that remainder
before resuming reads. Optional local workspace/completion requests resolve as
unavailable while the destination is blocked. Each JSON line is limited to
16 MiB, and stream drain events govern forwarding to slow receivers.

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
After a window reload, the console obtains a new endpoint and reconnects when
the restored console reaches an empty main prompt.
Detached consoles in the same window reuse their existing proxy connection.

Automatic and manual vscode-R reattachment each allow three sequential attempts.
Each attempt discovers or resolves the session endpoint, obtains a managed
attachment command from vscode-R, and submits it only at an empty main prompt.
Preparation failures consume an attempt. After the command returns to R's main
prompt, the console waits up to 1.5 seconds for vscode-R to confirm the attachment.
A failed attempt retires its proxy before the next attempt, preventing delayed
messages from confirming a newer attachment. An executing command finishes before
another attachment command can be submitted. User input and busy R execution defer
further attachment work. Managed reattachment continues for selected background
consoles without requiring focus. Exhaustion leaves R input and output usable and
records a vscode-R attachment failure for the persistent-session manager. A later
focus transition, manual Attach R Session action, or persistent-manager Attach
action can start another recovery cycle. Cancellation, UI disposal and runtime
exit stop further attempts.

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

### 3.3 Session Metadata

In `sess` mode, session metadata flows through the proxy between R and vscode-R.
The R side sends JSON-RPC notifications such as `attach` and
`workspace_updated`; vscode-R sends JSON-RPC requests such as `workspace` and
`completion`. R Console may also inject `workspace` and `completion` requests
to the R-side socket and consumes the matching responses itself.

Notifications consumed from R:

- `attach`
- `detach`
- `workspace_updated`

Requests sent to R:

- `workspace`
- `completion`

The `workspace` response provides:

- search path
- loaded namespaces
- global environment summary

The `completion` response provides runtime `$` and `@` members for names and
chains such as `obj$data`. It does not accept arbitrary R expressions.
Data-frame bracket completion uses column names from workspace data.
That data does not include row names or subscript-method arguments, so those
suggestions depend on what the language server can infer from source.
The separate language-server process obtains its own library paths.

In `sess` mode, a restored console obtains the current endpoint through vscode-R's
public session API and reconnects at an empty main prompt. A console detached
within the same window reuses its existing proxy connection.

### 3.4 Metadata Consumers

In `sess` mode, R Console caches workspace metadata passing through its proxy.
Automatic completion does not issue `sess` `completion`, `hover`, or `workspace_children`
requests. Workspace snapshots supply search-path synchronization, workspace symbols,
column names, and available function signatures.

vscode-R manages plot, data, help, browser, httpgd, and addin session lifecycles.

### 3.5 Completion And Language Server

Implementation files:

- [`src/Terminal/rTerminal/lang.ts`](../src/Terminal/rTerminal/lang.ts)
- [`src/Language/completion/service.ts`](../src/Language/completion/service.ts) combines language-server, runtime and recent-input candidates. [`contextParser.ts`](../src/Language/completion/context/contextParser.ts) identifies the expression at the cursor.
- [`src/Language/completion/static/bindings.ts`](../src/Language/completion/static/bindings.ts) supplies guarded binding snapshots.
- [`src/Language/completion/static/staticProvider.ts`](../src/Language/completion/static/staticProvider.ts) bounds provider invocations and manages their capability lifetime.
- [`src/Language/completion/static/nativeStaticProvider.ts`](../src/Language/completion/static/nativeStaticProvider.ts) adapts the provider contract to the installed language server.
- [`src/Language/consoleLspClient.ts`](../src/Language/consoleLspClient.ts) exposes the client implemented in [`consoleLspClient/client.ts`](../src/Language/consoleLspClient/client.ts).
- [`src/Language/packageInventory.ts`](../src/Language/packageInventory.ts) exposes monitoring coordination and notices from [`packageInventory/`](../src/Language/packageInventory/).
- [`src/Language/consoleLspClient/virtualRDocument.ts`](../src/Language/consoleLspClient/virtualRDocument.ts)
- [`resources/r/console-language-server.R`](../resources/r/console-language-server.R)
- [`resources/r/console-language-server/completion-provider.R`](../resources/r/console-language-server/completion-provider.R) supplements native language-server completion with console argument handling.
- [`resources/r/console-language-server/completion-runtime.R`](../resources/r/console-language-server/completion-runtime.R) parses cached runtime function signatures.
- [`resources/r/console-language-server/completion-static.R`](../resources/r/console-language-server/completion-static.R) adapts native source inference to console binding-safety rules.

#### Completion Sources And Modes

The `r.console.completion.staticAnalysis` setting defaults to `false`.
In runtime mode, completions use the active R session and installed package
metadata. Unsubmitted statements are masked in the LSP-only virtual document,
preserving cursor positions while preventing pending definitions from taking
precedence. Recent Input remains a text-completion source in both modes.

Enable `r.console.completion.staticAnalysis` to retain editor-style
source inference, including function arguments and members inferred from
unsubmitted input. Session-backed signature handling is implemented in
`resources/r/console-language-server/completion-runtime.R`; optional source inference is in
`resources/r/console-language-server/completion-static.R`.

Static syntax recovery, lexical scopes, assignments, aliases, return shapes and
callable metadata belong to `languageserver`. The console adapter reads its
recovered scope and inferred binding, and reuses `member_symbol_info` formals
(or native definition metadata on released providers without that field).
Static requests preserve unfinished input and pass the projected document and
cursor to the native asynchronous provider. Projection supplies guarded stored
source and selected package qualifications while preserving console edit mapping.
Static requests wait on its existing parse queue for the current document
version, including literal contexts where native completion can answer early.
That queue owns cancellation, supersession and replay after parsing.

The console retains authority over runtime evidence. When native metadata
identifies an unresolved draft binding, the adapter suppresses signatures from
live or package namesakes. An opaque live binding requires positive native
evidence of a draft override. Missing APIs,
stale analysis, exhausted inference budgets and conflicting native callable
metadata fail closed. Pending inference retains any known source identity.
Binding history is checked at the native recovery position. Navigation
signatures supplement that evidence only for declarations enclosing the cursor;
later declarations and declarations in other scopes cannot override a current
inferred binding. A declaration whose indexed range contains the cursor remains
opaque while its binding is unresolved. Argument matching and literal-choice
formatting operate on inert metadata only.

The static provider contract receives the full editable input, its UTF-16 cursor
offset, document identity/version, query position, request scope and a guarded
binding resolver. The terminal decides live inspection eligibility and retains
successful live results, including empty results. Inline completion, explicit
completion and picker refinement route remaining static requests to the provider.
Syntax-derived presentation hints preserve known prefix and quoting behavior;
blank ordinary expressions retain session symbol browsing.
Receiver refusals and literals retain their isolated static routing. Static
contexts without those hints use provider-supplied replacement edits. The edit
validator checks explicit provider ranges in every static context. It requires a
start on the cursor's line, an end inside the input and a range containing the
cursor. Recognized contexts can also supply prefix-based edits for candidates
without an explicit range.
Quick Pick composes provider edits with its preview prefix replacement before
applying them to the original input. Insertion and partial-token edits retain
the relevant preview text; replacement bounds are checked against the original
buffer, including multiline suffixes and escaped quoted prefixes.

The console provider can request several current search-path bindings through
`resolve({ name, lookup })`. Lookup distinguishes function, value and binding
identity semantics and maps to native source, source-value and binding operations.
Results distinguish source, verified package identity, missing, non-callable,
opaque, safety refusal and unavailable information. Unknown query fields are
rejected before native inspection. The native serializer accepts closures enclosed
by the global environment; captured local/namespace closures remain unavailable.

Binding reads are cached by name and lookup semantics only within one completion
request and its prefix retry. Defaults permit 16 distinct reads, 64 KiB per source,
256 KiB in total. A shared 1.5-second lookup deadline starts
with the first read and bounds new and pending inspection. Settled snapshots remain
available to prefix retries while the request is current. Cancellation, input
changes, session changes and setting
changes invalidate outstanding access and prevent late results from presentation.
Provider completion has a 20-second deadline covering startup, dependency reads
and the native completion response; capabilities expire when that invocation
finishes. An expired deadline returns pending analysis with the `analysis-limit`
reason. The request boundary also classifies provider exceptions, unavailable
providers/documents, missing responses and loading metadata as pending outcomes.
Collectors preserve their reason and incomplete status so growing picker searches
request fresh results after recovery. Structural inference failures retain their
unresolved status, and authoritative empty results remain complete.
Outstanding provider-facing binding reads immediately
settle as cancelled, while the shared resolver retains snapshots for prefix retries.
Cancellation propagates to the native LSP request
through its cancellation token. The terminal exposes the static provider while
shared language-server startup and session preparation are in progress. The
native adapter starts readiness and guarded dependency discovery concurrently,
then waits for readiness before projecting source or sending a completion request.
The adapter observes startup failure immediately and checks cancellation after
startup, package refresh and session preparation, and inside queued document
synchronization. Cancelling one provider invocation settles its readers immediately;
shared startup can serve a later request. Argument snapshots
retain document and runtime validity independently of each invocation's cancellation
signal, allowing prefix retries to reuse their guarded inspection.
New input and picker refinements obtain fresh
snapshots. Closing or accepting a picker cancels its outstanding binding reads
and provider invocation. Clearing a refined query or entering an unsupported
preview context also cancels that refinement. Each picker owns its cancellation
controller so an older picker can finish independently of a newer request.
Clearing search reuses a completed baseline. If that baseline is incomplete or
its original request was cancelled, the picker requests the exact original input
again. Restored baselines retain staged results while pending and reject replies
from earlier baseline generations. New searches and dismissal invalidate pending
restorations.
No expression evaluation operation is exposed by the resolver.

Static providers return a completion list with explicit items and completeness.
Native array replies are normalized at the adapter boundary. The request boundary
carries `staticStatus` through collection and suppresses candidates from unresolved
or pending replies while retaining their diagnostic metadata.
Provider outcomes distinguish `resolved`, authoritative `resolved-empty`,
`unresolved` and `pending`. Unresolved and pending outcomes supply no candidates;
pending analysis is retried on a later request. Static candidates declare a typed
`role`: `member`, `argument`, `value`, `scope` or `symbol`. Package identity,
subscript parameters/specials and workspace definition/context URIs have explicit
candidate fields. Receiver fallback accepts only `member` candidates, and workspace
definitions must belong to the requesting console document. The native metadata
adapter translates installed language-server annotations into these fields.
Value candidates retain their explicit insertion text, with snippet expansion
when requested through `SnippetString`. The static candidate type exposes the
label, kind, detail, insertion text, replacement range and console provenance
fields. Each candidate describes one terminal insertion or replacement. Providers
must supply the complete edit in that candidate; auxiliary text edits, editor
commands and deferred completion-item resolution are unsupported. The native
adapter formats its literal string choices using the current R quoting context
before passing them to presentation. Shared R name and
literal formatting resides in `completion/rText.ts`.
Deduplication preserves choices with distinct roles, insertion text, replacement
ranges or package identities, even when their display text matches.
Inline member refinement refreshes the provider whenever cached edits cannot be
rebased to the new prefix, while retaining safely reusable suggestions.
Resolved static argument candidates retain their provider's signature evidence.
The native adapter retains validated
expression symbols when callable parameter inference is unavailable, while
excluding parameter and default-value candidates that require that signature.
Independent expression symbols retain prefix broadening when parameter inference
is unavailable. Native context classification, fallback and stored-receiver
discovery share one request-local syntax snapshot, including cursor-specific token
slices. The native adapter retains context and lazy receiver analysis in a weak
cache keyed by request scope, input and actual cursor, so fuzzy prefix retries
reuse the same analysis. Binding resolution, cancellation and runtime refusal
checks run for each invocation. Derived contexts and absent results are computed
lazily once per snapshot; input changes and cursor moves receive independent
snapshots. Terminal context
classification, static fallback classification and generic prefix extraction share
one syntax snapshot for the same input and cursor. Snapshots are
released with their consumers; the separate lexer cache retains only the latest
input. Projected source uses its own snapshot when building native request
parameters. Multiline replacement offsets share one document line-offset index
per completion request. Virtual documents cache UTF-16 line offsets for each text
version; offset lookup uses the index and position lookup uses binary search.
Stored-source and package projections reuse those indexes for every candidate edit.
An authoritative empty result
does not trigger prefix broadening. Result validation retains fixed diagnostic
codes, source precedence and console-relative replacement ranges.

The installed `languageserver` compatibility adapter identifies the source
information its current projection can consume, requests it through the resolver,
and projects one eligible stored closure ahead of editable input. Its receiver
selector is in `sourceReceiver.ts`. Method argument validation reuses root binding
evidence from the call site, preserving source scope across statement layouts. It preserves function-versus-value lookup and
opaque roots after native safety refusals. The protocol adapter constructs source-related
supplemental parameters from the projected document, including opaque-binding
positions and package qualifications. Call, pipe and subscript parameters share
one lexical snapshot at the original context cursor, including during fuzzy
prefix retries. Unsupported adapter contexts, including
computed multidimensional bracket completion, return `unsupported-context`.
Transitive dependency discovery remains limited by the installed provider;
providers implementing the general contract can request additional bindings
without changes to terminal routing. Static requests require the explicit
static-provider method; runtime-only providers report unavailable static support.
The native runtime inspection and source-serialization safety allowlists apply
to every lookup.

Static completion support follows the installed `languageserver`. The native
adapter supplies the syntax recovery and lexical inference available in that
version. The following examples describe limitations observed with version
0.3.22; each input is unsubmitted, with the cursor at its end.

| Input | Native result and console behavior |
| --- | --- |
| `f <- g <- function(alpha) NULL; f(` | Native inference supplies no signature; the console returns no parameters. |
| `g <- function(f = function(alpha) NULL) { f(` | Native inference supplies no signature for the callable formal default; the console returns no parameters. |
| `my_frob <- function(x) x; 1 \|> my_fr` | The unfinished pipe destination can omit the source-defined function from completion. |
| `f <- function(earlier) NULL; f <- function() { f(` | Native inference retains `f(earlier)` while the navigation outline omits the unfinished redefinition; the console can suggest the stale `earlier` parameter. |

These cases belong to `languageserver`. Native `Document`, `parse_document`,
`member_call_location` and `member_symbol` reproduce the callable limitations
without loading console adapters. The adapter rejects conflicting metadata when
both inference and navigation supply evidence. Where the outline omits the
current declaration, completion depends on native scope inference and can inherit
its inaccuracies. Provider-declined contexts return no signature. The provider
contract also supports alternative implementations with additional dependency
discovery and inference capabilities.
`tests/static-provider.test.cjs` verifies the general contract with the real
language-server adapter, fresh stored definitions and opaque binding barriers.
Source-completion integration fixtures exercise the explicit static provider
boundary and the production collector, with missing-binding resolvers for fixtures
that have no embedded R session. Live-binding fixtures supply native inspection.
Known callable-limitation fixtures derive signature availability independently
through the native APIs in `tests/helpers/native-static-evidence.cjs`. A missing
console signature is accepted only when the native probe also lacks that
signature; provider or adapter failures cannot relax a supported-case assertion.
Pipe destination fixtures compare candidates with native scope and workspace
completion in both the LSP and extension-host suites.
`tests/unit/static-bindings.test.cjs` covers resolver limits, lookup identity,
scopes and cancellation. `tests/static-delegation.test.cjs` exercises the actual native resolver and
verifies binding provenance, parse-queue replay, callable metadata compatibility,
and the absence of execution side effects from draft bodies, defaults and indices.

For nested completion, guarded live inspection remains authoritative for
stored receivers, including stored receivers with no members. If the runtime
parser rejects an executable receiver or native inspection suppresses unsafe
access, enabling static analysis routes that request to the existing console
language server without executing the receiver. The source-only result is
filtered to receiver-specific inferred members, never unrelated scope fields,
global symbols or indexing-method arguments after a safety refusal. Safe live
bracket completion still retains the existing method-argument path. The
existing language server infers source members for $ and @ access. Quoted [[
keys can only be inferred if the installed languageserver version provides
receiver-specific members (this is not yet available in released v0.3.22);
unquoted [[ and single [ indices do not gain inferred member fields through
the current compatibility adapter. Unsupported source inference returns no unrelated
suggestions. Native root lookup follows the R search path through at most 128
environments. Value lookup selects the first binding; bare function lookup skips
ordinary non-callable values. Active bindings, unforced user promises and custom
database environments stop lookup. A missing result confirms absence through
that search path. Attached objects retain their stored members, including empty
receivers. An inherited package binding can authorize installed metadata after
its identity is verified against the loaded namespace, imports or lazy-data
environment. This comparison reads stored pointers without forcing package
promises. Materialized package receivers use guarded live storage inspection.
The `member-inspection-search-path` capability negotiates a request flag,
root-binding inspection and package/opaque response statuses. Computed receivers
with a named root use a binding-only request to preserve that root's identity
without traversing selectors or evaluating calls. A live root requires an
independently inferred draft override before package metadata can contribute.
Absence reported by an older backend remains
unknown to the source adapter. Source-only results carry static inference diagnostics.
The existing virtual document continues to describe the editable input, and
source-only fallback can also retrieve the *current stored closure definition*
for a named callable at the root of that expression. Bare identifiers and
quoted call names use R function lookup; a grouped symbol in call position
uses value lookup (and cannot skip a non-callable shadowing binding). The
`function-source-value` capability negotiates the latter without changing
existing function-source requests. A dedicated guarded,
idle-only native request extracts the closure's syntax without evaluating its
body, defaults, active bindings or promises. The source is projected ahead of
the current input for that one LSP request, with console edit positions mapped
back to the original buffer. Each request reads the current stored definition,
so intervening submissions preserve it and redefinitions take effect on the
next request. Source requests retain their structured native outcome.
Verified inherited package bindings permit installed package inference.
Missing bindings and exhausted bare function lookup permit editable source
inference; a non-callable value lookup remains opaque.
Unavailable or refused callables remain opaque to source inference. The adapter
checks the native lexical scope at the callable's position before accepting a
draft override; otherwise it returns an unresolved result. Explicit namespace
calls and selected package qualifications retain their package identity.
The opaque-binding check uses request metadata and leaves the input unchanged.
Refused member and bracket receivers carry their root binding identity through
static fallback. Package members are eligible only when editable source proves
a replacement binding. Stored factory definitions also accompany method argument
and value requests, with the same receiver identity and scope checks. Retrieval
starts when the provider identifies a dependency and overlaps language-server
startup and session preparation. Cancellation and setting changes invalidate the
capability and discard obsolete snapshots before presentation.

Static completion logs retain the language server's inference reason when one
is available. Missing receiver information, unresolved class-specific member
access, analysis limits and recursive definitions have distinct explanations;
unavailable services or failed requests are distinguished from inference gaps.
After a runtime safety refusal, an unavailable static result reuses the existing
runtime safety reason. For example, after submitting
`custom_obj <- structure(list(inner = list(secret = 123)), class = "dangerous")`
and `\`$.dangerous\` <- function(x, name) unclass(x)[[name]]`, request
`custom_obj$inner$`. The log reads: "Request completion could run a custom method.
No completion suggestions were returned."
Every logged unavailable result has one brief reason sentence followed by that same
action sentence. Without a runtime safety refusal, the reason comes from native
source inference when available, including unresolved custom method results.
The log does not describe an existing R object as missing. Known empty receivers and prefixes with no
matching members remain successful inference; unresolved custom methods do not.
Diagnostic metadata uses fixed reason codes and plain R-facing messages, without
logging object names, submitted code or raw errors. Scheduling and result delivery
share a completion-target identity, including method calls and growing literal
prefixes. Repeated decisions are deduplicated per console; a changed target or
failure reason remains visible. Unsupported generic typing contexts, including
ordinary strings and comments, stay quiet while remaining available to providers.
Real-LSP fixtures retry bounded transient results on fresh requests and keep
permanent inference failures visible to their assertions.

The native source adapter serializes bounded stored syntax directly, rather
than using R's general deparser. Embedded ALTREP values and promises are
rejected before any callback or forcing operation, and attributed or unsupported
literal objects are unavailable. Traversal is limited to 4,096 nodes, 64 levels
and 64 KiB of output, using the existing request deadline and C error boundary.
Direct named closures found in the search path whose enclosing environment is
the global environment are eligible. Closures capturing a local or namespace environment
return unavailable source because the projection cannot preserve that scope.
Methods, namespace calls and
computed call heads continue to use the existing source/package analysis route.
Named call results can be wrapped in grouping parentheses, including grouping
within member/index chains. The detector matches delimiters once and unwraps
groups iteratively, requiring each whole group to be a supported receiver;
compound expressions such as `(other + fn())$` cannot borrow `fn`'s source.
The serializer reuses decoded call-head names while retaining the same node,
depth, byte and deadline limits.

Member context recognition retains prefixes continued after an accessor across
newlines/comments and unfinished backticked names. A quoted name's replacement
span includes its delimiters, including an existing closing backtick after the
cursor. These contexts retain the same live/static routing and never fall back
to unrelated global symbols. Context checks and stored-call selection reuse the
completion lexer snapshot. Stored call serialization accepts both pairlist and
language cons cells in argument spines, including R's native-pipe rewrites,
without evaluating either representation. Character quoting enforces the UTF-8
byte budget without allocating a temporary string for each ordinary character.
The edit adapter requires replacement starts on the current console line, so
literal names begun on an earlier line are suppressed instead of exposing
negative replacement columns. Names containing escaped newlines on one source
line remain supported. Quick Pick escapes decoded search text when projecting
quoted keys and argument values, and maps replacement ends back to the original
input. Static bracket fallback accepts standalone key prefixes; operators,
argument tags and dimension separators keep the surrounding index unsupported.
Bracket routing counts each delimiter independently,
including adjacent closing brackets shared by nested single/double indices.

#### Completion Frontends

Inline completion is the terminal completion frontend selected with
`r.console.completionUI = "inline"`; the default `quickPick` mode uses the
VS Code picker. F7 is inactive in inline mode. `RTermLang` supplies both
frontends with the same completion sources, query ranking, groups and insertion
rules. In function-call contexts, the list is published after the LSP parameter
results arrive. Parameter entries take selection priority over runtime symbols;
an explicit selection is retained on refresh.

The `r.console.inlineCompletion.trigger` setting chooses automatic
debounced suggestions or Tab activation. In Tab mode, editing refreshes an open
list without opening a closed one. In typing mode, `inlineCompletion.minCharacters`
sets the prefix length for ordinary names. The default is three characters and
the minimum is one. Argument names and known values, member and namespace
access, subscripts and pipe destinations can trigger suggestions with an empty
prefix. Explicit Tab requests also bypass the threshold. Tab or Enter accepts the selected suggestion,
or requests fresh suggestions without submitting input if the visible results are stale.
With `inlineCompletion.acceptOnEnter` disabled, Enter submits the input instead.
Escape dismisses it, and clearing the input dismisses the list and invalidates
outstanding requests. Backspace resets the suggestion selection and viewport.

Accepting a function completion replaces the name at the cursor and places the
cursor inside the call. An existing argument list is preserved. In inline
typing mode, accepting a function schedules argument suggestions, and
accepting an argument name schedules suggestions for its value.

The terminal renderer draws a bordered transient suggestion panel below the
physical terminal row containing the input caret. Within a wrapped logical
line, the remaining input is rendered below the panel. The renderer anchors
the panel horizontally to the preceding display cell, clamps it to terminal
width and fits the panel in the available viewport, reducing its height before
windowing the input. Terminal Unicode display-cell widths determine
suggestion alignment, input row counts and cursor positioning. Cursor
positions exactly at the terminal's right edge remain in its final cell
until xterm wraps on the next printable character. Suggestion rows are
excluded from saved replay and restored terminal history.

Each candidate occupies one row with its icon, label, match highlighting and
description. A separate row shows only the selected candidate's details. Compact
panels omit headings, icons and details to retain usable choices in small terminals.
Group labels share the terminal background with
unselected suggestions. The active row has a continuous selection background.
Colors use the `workbench.colorCustomizations`
`editorSuggestWidget.highlightForeground` and
`editorSuggestWidget.selectedBackground` settings when defined, otherwise
light/dark terminal-compatible defaults. Module icons use `{}`; other symbols
use colored terminal glyphs. The pseudoterminal inherits the configured terminal
font and reads explicit color customizations through the configuration API.

The completion controller manages a bounded, scrollable viewport with an
in-box scrollbar. When multiple groups fit, buttons above the list select the
first suggestion in a group and scroll it into view. Up/Down changes selection and reveals the selected item.
Page Up/Down, the footer's text triangles, wheel scrolling and thumb dragging
move the viewport independently of selection. Clicking the scrollbar track pages
towards the click. Temporary SGR button-motion reporting supports dragging,
including movement and release outside the box. Only candidate rows accept a
completion; details and navigation controls never do.
Wheel reports outside the box invoke VS Code terminal page-scrolling commands.
Wheel events over either the suggestion content or its scrollbar navigate
the completion list.
Cursor-position reports establish the panel's screen coordinates for mouse
hit-testing. Mouse reporting is disabled when the panel closes.

Inline edits synchronously filter cached candidates when only the same prefix
has been extended, rebasing their input snapshots and edit ranges. Changed
surrounding text invalidates reuse. Provider refreshes remain debounced; stale
asynchronous results cannot replace current suggestions. The shared matcher
ranks exact, prefix and contiguous matches before subsequence matches. When R's
language server returns no usable candidates, a lookup at the prefix's first
character supplies candidates for local abbreviation matching, without changing
the console document.

#### Completion Sources

`RTermLang` owns the console completion flow. It detects the completion
context, builds fast runtime suggestions from cached session data and the
current input, then merges the full language-server result. Session metadata comes
from the cache; stored members and method arguments use guarded native inspection
while R is idle.

Completion data comes from one shared flow:

- runtime/global-environment symbols come from the selected session integration's
  cached workspace data
- `$` and `@` member completion uses guarded native storage inspection. Published
  top-level schemas remain available where appropriate; a safety refusal cannot
  be replaced by cached names. Optional source inference follows the fallback
  rules above.
- data-aware bracket and pipe-placeholder contexts use cached workspace names.
  Nested runtime-only names are omitted instead of using sess workspace_children,
  which can invoke user-defined extraction or formatting methods. Static LSP
  suggestions remain available when the source supplies the nested structure.
- function arguments for existing top-level R functions use signatures already
  recorded in the cached workspace snapshot. The language server parses those
  signatures without evaluating function bodies or defaults, applies R argument
  matching, and supplies literal choices. When the snapshot has no recognizable
  signature, the same guarded reader used for member functions retrieves formal
  names directly. This works independently of the function's class or custom
  display format, including S3 classed closures and S4/S7 generics. It does not
  call `str()`, infer a signature from class-specific output, or select a method
  by running generic dispatch. Obsolete replies are discarded after session changes.
- stored function arguments use a guarded native request while R is idle.
  For example, after `task <- mlr3::tsk("iris")`, `task$levels(` can offer `cols = `.
  The inspector follows the existing safe receiver rules, then reads only the
  closure's formal names, bounded to 128 names. It never reads the body or default
  values. Active bindings, deferred values and custom access methods remain
  refused. The `function-arguments` capability gates requests to persistent
  backends; signatures are fetched per request and discarded after runtime changes.
  The R adapter applies its usual positional, partial-name and `...` matching to
  inert formals. With static analysis enabled, current source bindings take
  precedence, including unresolved factories that shadow older session objects.
  Package catalog signatures yield to verified live argument snapshots and
  opaque or refused outcomes when the editable input has no binding for that
  receiver. Stored primitives, missing methods and closures exceeding the formal
  inspection limit retain an opaque receiver outcome. Transient unavailable
  argument inspection also prevents borrowing a package signature. Explicit
  namespace receivers retain their package identity.
  Unavailable method arguments produce a reason-and-action completion log;
  a known zero-argument or fully supplied signature is silently complete.
- with static analysis enabled, chained method calls retain their complete
  receiver syntax, including balanced calls and subscripts. Argument completion
  uses the same receiver-specific package signature as the member popup when
  the resolver refers to a catalog definition instead of inline function syntax.
  For example, `api$scan()$collect(` can offer the declared `collect` arguments
  without invoking `scan()`. An unrelated global `collect` cannot supply them.
  The native receiver grammar remains unchanged; executable chains are never
  sent to the stored-function inspector.
- successful native member replies and constructor/S3 signature metadata are
  reused by the console adapter. It resolves a member again only when it needs
  evidence for an empty reply or a source-shadowing check. Within one request,
  argument prefix filtering, value matching and validation share a full native
  argument lookup; complete input reuses the existing parse. The initial
  completion and its prefix retry share one guarded argument snapshot through
  a request-scoped token. Runtime, session, document, package and client changes
  invalidate that snapshot; each new completion retrieves fresh arguments.
  An unresolved method signature does not trigger a second inspection just to
  broaden its argument prefix; known signatures still support abbreviation matching. Static
  receiver failures also skip prefix broadening when inference reports an
  unresolved receiver, unsupported context, dispatch failure, cycle or analysis
  limit. Pending metadata remains eligible for retry.
- language-server symbols and package-name suggestions come from the
  console-owned `languageserver` process.

The storage reader and completion adapters do not need a new implementation for
each object system. They read stored names and function formals, retain published
top-level schemas where appropriate, and use the existing language server for
source inference. They never call `.DollarNames` or `.AtNames` to discover new
names during completion: those hooks can execute arbitrary class-supplied code.
An inferred member must belong to the requested receiver after a safety refusal.

This does not guarantee discovery of every virtual property on a submitted
object. For example, an S7 getter-only `computed` property has no stored value;
it needs declared schema metadata or a source definition available to the
language server. The console does not guess schema layouts from arbitrary
attributes or add object-system-specific property lookups. Cached workspace
schemas can intentionally omit internal storage, so they are not blindly unioned
with every attribute or environment binding.

#### Language Server Lifecycle

`ConsoleLspClient` owns a `languageserver` child process for each console UI.
The child inherits the console runtime's normalized R environment and runs
`resources/r/console-language-server.R` from the console's project directory,
so R reads the project startup files and discovers its package libraries.
The LSP workspace remains a separate temporary folder to avoid project indexing.
Opening the console starts the client and issues a silent completion request
to initialize completion caches. Runtime start and attach events reuse the client.
With static analysis enabled, session package changes also synchronize a separate
in-memory document containing only namespace references for attached packages. Native
language-server background tasks prepare their metadata before a member request;
the document contains no submitted expressions or stored function definitions.
Its fixed sentinel names only identify namespaces; no matching export is required.
Namespace references avoid attaching packages in the metadata worker or changing
the completion search order. Packages already covered by native startup metadata
are excluded, using the startup list reported by the R adapter.
Package preparation is memoized by client, attachment state, static-analysis mode
and startup-package metadata. Concurrent requests share preparation; failed
document synchronization remains retryable. Detach, library replacement, server
restart and disabling static analysis update or clear it. The console does not
copy package snapshots, alter their construction or override package-size limits.

Search-path changes close the old completion documents before synchronizing the
new attachment order. The adapter drops detached packages' in-memory member
catalogs so their names cannot survive as inferred members of a bare receiver.
The current input is then reopened; native disk metadata remains available for
reattachment and explicit namespace requests.

Upstream metadata failures can still prevent inferred completions. For example,
languageserver 0.3.22 with Polars 1.12.0 can exceed its 32 MiB member snapshot
budget for `polars::pl$scan_csv()$`. Background preparation moves work earlier,
but cannot make that failed snapshot usable; fixing its size requires an upstream
change. No receiver expression is executed to work around this failure.

Windows uses an authenticated loopback TCP connection. On Unix,
`r.lsp.use_stdio` selects stdio or TCP. For TCP, the R server initializes its
workspaces before connecting. The peers exchange HMAC-SHA256 proofs using a
process-specific secret and fresh nonces. The socket reader begins LSP traffic
after authentication and reader registration.

The client sends open/change/close notifications for in-memory `r-console://`
documents before requesting completion. `VirtualRDocument` projects console
input into the server document and maps completion positions and ranges back
to the console. Diagnostics are disabled for these completion documents.

`rConsole/syncSessionState` synchronizes attached package names. The client
deduplicates unchanged state and shares an in-flight sync request among concurrent
callers. The language server starts from the console's project working directory
and uses R's normal project and user startup library paths (including renv or uvr
activation through .Rprofile). It does not use vscode-R's r.libPaths or
r.useRenvLibPath settings. The embedded R host reads the fixed base `.libPaths()`
call at a completed main prompt, publishing a bounded,
ordered snapshot only when the effective search order changes. The console's
completion client gives that snapshot priority over the LSP's own startup paths
and sends the ordered directory list over the authenticated LSP connection using
`rConsole/syncLibraryPaths`. The server applies R's `.libPaths()` rules with
`include.site = FALSE` and reports the effective paths, whether the order changed,
and whether it matches the requested order after R path normalization. Unavailable
requested directories remain in that comparison; a mismatch keeps synchronization
pending for retry. A change
refreshes the separate language-server process, initializing namespace and completion
caches with the latest library order. The interactive R session retains its loaded
packages. Each language-server launch performs normal R startup with the configured
arguments and inherited launch environment. Project and user startup files apply
to each new process, including changes made since the preceding launch.
The ordered library snapshot is transferred in `VSCR_LSP_LIBRARY_COUNT` and
numbered `VSCR_LSP_LIBRARY_0`, `VSCR_LSP_LIBRARY_1`, etc. environment variables.
Each variable contains one complete path, preserving newlines, quotes and Unicode.
Base R reads these variables before loading language-server packages. An absent
count retains normal startup libraries; a zero count applies an empty supplied
list through R's ordinary `.libPaths()` rules. Invalid or incomplete snapshots
fail startup. Every launch discards inherited library transport variables.
Concurrent changes share a synchronization queue that drains to the latest snapshot
before completion proceeds. Failed synchronization retries with delays increasing
from 1 second to 30 seconds, stopping on success or disposal. Synchronization also
runs after startup, and unchanged snapshots reuse the existing server.
Each synchronization attempt permits one server replacement. A further mismatch
uses the same retry backoff, and completion requests cannot bypass that delay.
Standalone synchronization has a twenty-second deadline covering preparation,
the request and replacement. Expiry cancels the request and releases waiting
callers; late replies cannot acknowledge a newer state. Recovery uses the shared
server replacement lifecycle, terminating the stalled process before launching
one replacement. A second timeout or failed recovery stops automatic replacements
and asks the user to reopen the console. Successful synchronization resets the
recovery budget. Disposal cancels an outstanding synchronization immediately.

A reconnect receives the last completed prompt snapshot without evaluating R on the socket
thread. No library-path requests go through sess.
Directory additions, removal and reordering reach the language server independently
of filesystem inventory publication. Package installation, removal or update inside
an unchanged directory remains an inventory event. Applying `.libPaths()` and loading
packages still use R's ordinary filesystem access, including configured network paths.

The package inventory receives the same ordered snapshot for its own monitoring.
Unchanged libraries retain their directory watchers and cached package inventories.
Reordering avoids directory rescans; added paths are scanned
and removed paths are unwatched. An in-flight scan from the previous search order
cannot suppress publication of the newer order.

`PackageInventory` monitors the effective configured library directories and their
immediate ordinary package directories outside the R process. Each directory receives
a non-recursive `fs.watch()` subscription. The monitor opens no individual-file
watches and descends no further than the package-directory level. The pinned library
is validated immediately before and after each new watch registration. A changed pin
stops further registrations and closes the newly created watch. Notifications from
an immediate package directory trigger a package metadata check. Changes deeper
inside a package remain outside monitoring scope. Folder
events schedule a scan of the changed library after 250 ms; a notification-driven
50 ms timer reconciles added, replaced and removed package-directory watches. Idle
inventories have no periodic filesystem poller. Delivery of changes on a network
filesystem depends on its support for filesystem notifications.

Directory enumeration uses worker-local synchronous `opendir`/`read` operations with a
32-entry read-ahead buffer. Library discovery, change detection, watcher
reconciliation and installation-lock backup discovery each retain at most 4,096
entries per directory. Observing the 4,097th entry ends that enumeration and
closes its handle. An oversized library or lock-backup directory suspends the
library's inventory monitoring until reconfiguration, preserving its last verified
package state. Each library also retains at most 4,096 distinct package names
across current entries, lock backups and deferred records from earlier scans.
Exceeding this combined budget suspends that library and preserves its last
verified inventory. The lifecycle log identifies the directory or retained-record
budget that exceeded the limit. Other libraries continue reconciliation.
Pinned paths are validated with ordered worker-local `lstat` calls before and
after opening and after batches of at most 32 entries. Each check stops at the
first changed ancestor, without resolving its replacement. Enumeration reads only
from its held directory handle and never follows child paths. Results are used
only after the final validation succeeds. Cancellation is checked before and after
each entry read and each ancestor lookup. Completion, cancellation and failures
close the directory handle. A full 4,096-entry listing needs 131 path validations.

Each actively monitored library has a dedicated Node worker thread. Pin capture,
validation, metadata inspection and watcher registration run in that worker;
the extension-host thread combines inventories in configured search order and
owns language-server requests and location-approval prompts. Filesystem calls run
synchronously on the library's own worker thread, preserving the extension host's
shared asynchronous filesystem pool. Enumeration yields between 32-entry batches
and metadata scans yield between eight-package batches to process control messages
and filesystem notifications. A blocked call leaves the host and other library
workers responsive. Workers exchange structured snapshots with offer identifiers
and invalidation epochs. A publication acknowledges only current snapshots;
failed or superseded publications retain changes for retry. Quiet-library
observations renew their epochs without sending redundant LSP requests.

A worker validation or location-review request has a five-second waiting deadline.
Initial discovery and filesystem invalidations start an observation deadline;
the next offered inventory clears it. Further invalidations preserve the original
deadline. Ancestor validation and watcher maintenance signal their start and finish,
so a stalled check is detected even before inventory invalidation. Maintenance that
finishes after its deadline requests one recovery scan on its existing worker.
Runtime evaluation pauses observation deadlines until monitoring resumes.
Evaluation entry cancels unfinished scans; completed observations retain their
validity until a filesystem event or configuration change. Quiet libraries remain
eligible for pin validation and reconciliation after evaluation without rescanning.
Startup, observation and request deadlines log an unavailable library once per episode.
A pending request retains its slot until the worker replies or exits. Subsequent
requests do not accumulate behind a blocked call. Busy state, publication
acknowledgements and explicit rescans use a bounded,
coalescing control queue. Stopping a location review marks the worker stopped
locally before requesting termination. Location approval first verifies the proposed
pin in a read-only request. The coordinator sends a resume command only when that
verification succeeds before its deadline and the review is still current. A timed-out
verification leaves monitoring suspended and requires a fresh confirmation. Resumption
checks the pin again and requests another review if the location changed.
Unresponsive libraries retain their verified inventory and are
excluded from automatic reconciliation while healthy changes publish. Worker
replies after a deadline trigger a fresh validation attempt. Crashed workers
remain unavailable until their paths are removed and reconfigured.

Removing a library or disposing the console requests worker termination.
Uninterruptible OS calls can delay thread exit, so a retired worker retains its
slot until it actually exits. All consoles in one extension host share an absolute
budget of 32 library workers, including workers waiting to exit after removal or
console disposal. Each coordinator additionally allows at most four retired slots
beyond its configured library count. Further paths remain unavailable; an actual
worker exit wakes deferred allocation without filesystem polling. Deferred paths
retain their positions in the live R library search order. Each worker has its own
V8 isolate and adds baseline memory overhead in addition to its inventory and watcher data.

Each library watcher serializes its asynchronous reconciliations. Notifications
received during enumeration queue one follow-up reconciliation. Pausing evaluation
invalidates in-flight results and retains that work for the next main prompt.
Removal and disposal prevent pending enumerations from registering package watches.
New and replacement package watches trigger a metadata check to include changes
that occurred before registration completed.

An active console evaluation holds package inventory publication and ordinary
package-directory watcher reconciliation. Filesystem notifications accumulate
dirty libraries while pinned-path validation and replacement warnings remain
active. The next main prompt releases the hold and schedules one reconciliation
of the accumulated installs, updates and removals. Busy reconnect snapshots and
nested input retain the hold; intermediate `busy(false)` events retain it until
the main prompt. Runtime exit releases the hold. In-flight scans are invalidated
and their pending changes are replayed after evaluation. Failed-watch and metadata
recovery budgets are preserved across the hold.

One reconciliation publishes the final stable inventory and requests a single
language-server replacement when loaded namespaces changed. Lock checks and the
two-snapshot stability check remain part of reconciliation. Stability is confirmed
independently for each library. Per-library event revisions cover scanning,
publication preparation and the language-server request. Preparation revalidates
the snapshot after client startup and session synchronization, excluding libraries
that changed while retaining healthy updates. Immediately before initial and
replacement-verification requests, the adapter asynchronously revalidates physical
library pins. A changed root or ancestor suspends only that library. Each library
has at most one pending publication pin check; completed background checks are
consumed once while their pin, configuration and event revisions remain current.
Reuse also checks the physical pin synchronously inside the library worker to
detect silent replacement after the background check finished. An event during the request prevents
committing that snapshot and requeues all uncommitted observations.
Libraries scan independently, with at most one outstanding inventory scan per
configured path. Each publication waits up to one second for newly started scans;
pending reads retain their slot until the filesystem operation completes. Healthy
libraries publish while pending libraries retain their verified state. Completed
background scans trigger reconciliation and are reused if their configuration and
event revisions remain current. Only completed observations participate in the
two-scan stability confirmation. Pending scans preserve the previous candidate;
filesystem events invalidate it immediately. Unsettled roots are temporarily
excluded from reconciliation
during sibling publication. Changes made outside the console's active evaluation
use a 250 ms scan deadline; subsequent events preserve the earliest deadline.
The coordinator coalesces ready worker observations for 50 ms and advances a
later startup deadline when an observation arrives. Subsequent offers preserve
the earliest scheduled publication.
Lock presence
is logged once per library until the lock clears. Initial discovery establishes
each library's baseline silently at the package level, including workers that
finish after another library has published. Baseline discovery preserves pending
completion requests, including when a later library becomes selectable after an
earlier library finishes discovery. Changes to previously observed installations
invalidate them.
Only subsequent package additions,
removals and updates produce package-level change logs. The initial search-order
listing and totals wait for every library's verified baseline or a reported
monitoring failure. A failed initial scan has an explicitly unknown package count.
Routine startup
and revalidation progress stay internal. Retained snapshots awaiting verification
remain excluded from reconciliation. Genuine package deltas in healthy libraries
continue to be logged while totals wait for verification to finish. The listing
updates when the verified library paths or monitoring status change. Actual failures and suspensions
retain their monitoring status in the listing and qualify retained totals.
Superseded worker publications and event-invalidated observations use normal
rescheduling. Failure recovery messages identify the affected library; successful
recovery is reported only after its published inventory and monitoring are healthy.

Each library makes at most five automatic recovery retries at one, two, four,
eight and sixteen seconds. Exhaustion is logged once, retains the verified pin
and inventory, and stops periodic recovery. A relevant filesystem event can
trigger another check without renewing the automatic budget; a successful
recovery resets that budget. An explicit rescan or reconfiguration can also
request recovery. Root-entry events can restore a failed root watcher after its
scheduled retries have stopped. Replacement identities always retain the explicit
location-approval requirement.

Package reconciliation has a twenty-second deadline covering client preparation,
physical-pin validation, refresh requests, replacement verification and completion
warmup. Expiry cancels supported LSP requests, rejects the publication, releases
waiting callers and ignores late results. Completion remains unavailable from a
client whose reconciliation timed out. One automatic replacement is permitted
after a timeout, and the old R language-server process must exit before replacement
starts. Forced termination also closes the server transport and lets the language
client process its closure before client disposal or replacement proceeds.
A successful reconciliation resets this recovery budget. If the
replacement fails or also times out, automatic replacements stop and the lifecycle
log asks the user to reopen the console. The coordinator stops after five failed
reconciliation attempts for an unchanged inventory; new observations or an
explicit rescan/reconfiguration permit another attempt. Disposal cancels an
active reconciliation immediately. Windows process termination uses an
asynchronous command with its own five-second timeout.

Configured paths define the monitoring roots, including network paths and explicitly
configured directory aliases. When a path enters the effective library list,
the console resolves it and pins the physical directory and every ordinary
ancestor using stable filesystem identities. Initial resolution records each
alias and its ordinary parent chain, including links reached through other
links and links below an aliased directory. Capture follows at most 40 links.
Targets are resolved component by component, retaining directories traversed
before `..` as dependencies of the pin.
Routine validation checks these recorded identities without resolving targets.
Reordering the list preserves these pins. Removing a path releases its pin; readding the path
establishes a new pin. Package installation and directory timestamp changes
do not change the pin. R's original `.libPaths()` search order remains authoritative
and is not changed by monitoring.

A different physical identity at the same pathname, a symlink or junction
replacement, a non-directory replacement, or a missing/renamed pinned library
or ancestor suspends monitoring. A changed configured alias likewise suspends
monitoring. An initially missing path has no physical identity to authorise
and is not watched. Suspension closes the affected subscriptions, invalidates
in-flight inventory work, and retains the last verified package information
without automatically reconciling the suspended location. Normal R package
loading and the interactive R session are unaffected.

A lifecycle log and VS Code warning identify the specific affected component
and reason. Shared ancestor changes group their warnings. "Stop Monitoring"
or dismissal leaves monitoring suspended without resolving the replacement.
"Review New Location" resolves a candidate for review, without registering
watchers or scanning packages. A compact confirmation displays the previous
pin, proposed physical location and reason. Only "Trust and Resume" authorises
a new pin, after revalidating the candidate identities and current library
configuration. A changed candidate requires another review and confirmation;
a missing candidate can be checked again only on request. Rejection or
dismissal leaves monitoring suspended. Removing and readding a library
through the effective search order also establishes a fresh pin. The
console does not search for moved directories or modify `.libPaths()`.

Shared non-recursive parent-entry watchers cover the authorised physical
ancestry and every recorded alias parent chain. Before registering or
recovering a watcher, the console verifies the original pin; recovery never
adopts a replacement directory. Initial pinning, relevant watcher events,
watcher errors, scheduled retries and inventory scans validate identities.
Temporary permission and I/O errors retain the original pin for recovery.
An unavailable watcher does not authorise resolving the path again.

A failed parent watcher has five automatic registration attempts at 1, 2, 4,
8 and 16 seconds; one shared timer schedules pending failures. Each recovery
revalidates the original pin. After five failures the timer stops, and
subsequent relevant library or ancestor events can retry registration no
more often than once every 10 seconds. Unrelated notifications do not retry.
Healthy monitoring is event-driven; no periodic filesystem polling is
introduced. Shared watcher errors validate all currently associated libraries,
including those added after registration. Failures and restorations are logged
once per transition.

Scans inspect only filesystem metadata inside each pinned library. Ordinary package
directories must contain an ordinary `Meta` directory and ordinary
`Meta/package.rds` and `DESCRIPTION` files. Their names and local filesystem
identities (including timestamps and sizes) establish an installation fingerprint;
the monitor never opens, reads, parses or deserializes either file. R and
languageserver own package validity, version interpretation and namespace loading.
Installation identity changes, including same-version replacement and in-place
metadata updates, invalidate completion metadata without version-specific logs.

Package symlinks and junctions are tracked by the identity of the link entry
itself. Their destinations are never resolved, inspected or watched by the
monitor. The link entry changing can invalidate the selected installation;
changing only its external destination contents is outside monitoring scope.
Linked metadata components are excluded from inventory reconciliation.
The pinned root and observed ordinary directory ancestors are revalidated around
asynchronous metadata and lock inspections; a changed ancestor stops that
inspection. Node's path-based filesystem operations cannot make validation
atomic with every concurrent filesystem mutation. No package-file content is
accessed, and no new physical library location is authorised automatically.

Scans use bounded worker-local file operations. Ordinary named installation locks
defer their package; an ordinary `00LOCK` directory defers the whole library. Lock
backup discovery checks directory components before descending, and linked lock
entries are excluded. Deferred paths use logical and canonical library roots and
remain tracked while a lock is held, including packages absent from the initial
inventory. Package identities, exclusions and deferred paths must be stable across
two scans before publication. Releasing a lock reconciles loaded namespaces even
when the inventory contains the same package identities. Failed reconciliation
keeps the release pending for retry.

Failed library reads or language-server updates leave changes pending for retry.
Retry delays increase from 1 second to a maximum of 30 seconds. Failed folder
monitoring is also retried; restoring it triggers a scan to catch changes missed
while monitoring was unavailable. Recovery stops once successful or when the
console closes. Healthy libraries continue to use the existing inventory.

The inventory records observed package entries in library order and reports
changed physical entry paths for every monitored copy. The console-owned R
adapter uses `find.package()` with the observed candidate libraries to validate
metadata and select the effective installation. A link to a missing folder or
an invalid earlier installation can leave a later valid copy selected. Updates
to that later copy still invalidate its metadata and loaded namespace. Excluded
and suspended installations retain their ordered positions as selection barriers.
The R adapter validates monitored candidates preceding the first barrier. If none
is valid, reconciliation of that name is deferred without opening or resolving the
excluded installation. A library with no verified inventory supplies an ordered
root barrier for every package name, including loaded namespaces absent from the
observed inventory. Verified absence becomes available after a successful scan.
Valid earlier copies continue to receive updates.
Loaded namespaces whose installation and selection remain unchanged retain their
startup completion catalogs when a library finishes initial discovery. Changes to
loaded installations or selection replace the language-server process before
metadata reconciliation.
Named installation locks create a barrier at the affected library's search-order
position, including when the package entry is absent. Healthy earlier copies
remain eligible for refresh. Whole-library `00LOCK` state is
published explicitly and participates in inventory signatures. Its root is a
selection barrier for every package name, including a loaded namespace whose
installation and backup directories were absent at initial discovery. Lock release
publishes a new inventory even when no observed package identities changed.
The R adapter retains changed entry paths for excluded names until reconciliation
resumes or the process is replaced.
Reusing an unchanged copy after a
library-order refresh preserves the new server; replacing files in that copy
still invalidates loaded namespaces. Inventory requests update package metadata;
the dedicated library synchronization request owns the search order.
With an unchanged library order, adding or removing a lower-priority copy updates
the inventory and counts while preserving completion data. A newly installed
package updates the package-name list without restarting. A changed effective copy invalidates that package's
completion metadata and affected requests. `rConsole/refreshPackages` requests
a restart only when a changed package is already loaded in the LSP process,
or the loaded namespace comes from a different installation. Console-side
package scans and change checks run in response to folder events, not typing.

Package and library changes share one restart promise. Startup and completion
callers await the replacement process, and session synchronization applies the
latest library-path snapshot. Each child starts with the configured R executable,
launch environment, arguments, and project working directory. R owns startup-file
processing and package initialization. The console entry point applies the latest
ordered library paths with site-library inclusion disabled before loading
`languageserver`. The client's most recently reported server paths provide a
fallback while live console library metadata is unavailable.

The child uses its own R temporary directory and fresh LSP authentication settings.
In TCP mode its stdin and stdout use the OS null device; stderr carries lifecycle
messages, and the authenticated socket carries LSP traffic. In stdio mode stdin
and stdout carry the LSP protocol. The isolated temporary LSP workspace remains
available for native workspace initialization. R and `languageserver` own their
package metadata caches and supported configuration.

Reattachment launches a new language server and receives the persistent runtime's
last completed library-path snapshot through the normal session protocol. The
registry key broker serves only its session-lifetime encryption key. Its fixed
request format and OS-protected endpoint enforce the registry-key protocol.

The client verifies namespace installations before publishing the package
inventory. A replacement whose startup configuration preloads a conflicting
installation records a diagnostic and suspends its completion responses. Retrying
an unchanged inventory verifies that process without repeatedly launching it.
A changed installation or library order permits a new replacement; successful
verification resumes completion. Correcting startup files and reopening the
console also performs a fresh launch. A completion interrupted by replacement reopens its document and
retries once on the replacement client. `languageserver` rebuilds its completion
metadata after a restart.
The replacement receives a silent completion request to prepare
suggestions for the current input. Package changes invalidate stale displayed
suggestions. Disposal closes library watchers and timers and stops the child
process before removing its working directory. The `R Console Language Server`
output channel records additions, updates, removals, remaining or selected
copies, refresh/restart decisions, and library paths in search order with
per-library and unique-package counts, process starts, stops, and errors.
It also records filesystem events with their folder and filename when available,
folder scans, checks that find no package changes, installation-lock deferrals,
retry delays and attempts, restored watchers, and completed recovery.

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
- `reconnect(info)`
- `attach(session, handlers)`
- `detach(session)`
- `sendSessionCommand(session, command)`
- `requestParseStatus(session, code)`
- `close(session)`
- `isAlive(session)`
- `getPid(session)`
- `getReconnectInfo(session)`

`RTerminal` stores the returned `RuntimeSessionHandle` as its backend session.
The handle is used for all protocol commands and for exporting reconnect state.

### 4.2 Persisted Console Records

Workspaces store self-managed console records in
`context.storageUri/persistent-sessions.json`. A window without a folder stores
its registry at `context.globalStorageUri/folderless/<window-id>/persistent-sessions.json`.
The extension saves the window ID in `context.workspaceState` and reuses it on reload.

Each record contains:

- runtime reconnect info: protocol version, session id, port, pid
- persisted terminal options: R path, R args, watcher settings, bracketed paste,
  cwd
- UI replay state: replay buffer, dimensions, mode, prompt state, input text,
  cursor position, backend pid
- terminal location: panel or editor column

`PersistentSessionStorage` discovers live runtimes by enumerating protected Unix
socket directories or the Windows named-pipe namespace. Each candidate supplies
its connection record through the same protected broker used for credentials.
Discovery queries at most 256 candidates with four concurrent requests and a
five-second scheduling budget; subsequent refreshes continue from the next candidate. The broker retains the original terminal options and session identity,
bound to the SHA-256 digest of the absolute registry path. A live runtime can restore
an empty console view when replay is missing, malformed or cannot be decrypted.
Valid replay restores its saved UI state after matching a runtime in the same scope.
Older runtimes without credential-broker support require a new R session.

The single `persistent-sessions.json` stores encrypted replay/UI payloads and their
non-secret identities. Each session uses its own AES-256-GCM key, fresh 96-bit nonces,
and 128-bit authentication tags. The registry path, format version, session UUID and
runtime PID form authenticated associated data. The cleartext JSON envelope contains
the format version, UUID, PID and encryption framing. Terminal location, name, replay,
pending input and metadata are encrypted. Connection credentials and encryption keys
are held exclusively in process memory.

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
credentials and excludes ephemeral sessions from persistence and detachment. Disposing
their console closes the runtime; loss of the authenticated client starts a one-second
shutdown grace period. Encryption keys and plaintext session records remain absent
from disk.
The broker returns its PID with each response. Encryption-key (`RCK1`) and
connection-credential (`RCA1`) requests return independent session secrets. Record
registration (`RCP3`) and retrieval (`RCG3`) bind immutable terminal options to one
window scope and allow at most 64 KiB. Requests and responses have bounded deadlines. The
Windows client acknowledges receipt before the server disconnects the pipe.
Runtime initialization registers these options and the workspace scope before the
first authenticated runtime connection. Registration uses the existing broker and
runs independently of the replay save queue. A failed registration consumes a
startup connection attempt; until it succeeds, reconnect state is unavailable and
the host retains its bounded initial connection lifetime. Replay saving also checks
registration before encrypting a session's display state.
Windows key reads run through the bundled native helper, which holds the connected
pipe while verifying `GetNamedPipeServerProcessId` against the expected runtime PID
and comparing the server's process-token user SID with its own. It requests only
identification-level pipe impersonation. The verified key reaches the extension
through an anonymous stdout pipe with bounded output and a process timeout.

The extension retrieves a fresh key copy for each session encryption or decryption
operation and clears it in a `finally` block, including authentication failures and
cancellation. Connections similarly acquire and clear a credential copy per handshake.
Subsequent saves, reconnects and detached shutdowns retrieve new operation copies.
No key or credential is retained in the extension's session records or replay cache.
Writable transport buffers are cleared; JavaScript garbage collection prevents a
guarantee of immediate erasure of every internal copy. Registry writes use exclusive mode-0600 temporary files followed by
atomic replacement, check for intervening changes on disk, and serialize saves.
Queued saves coalesce to the latest UI snapshot; deactivation awaits the final
save before detaching. Encryption failures are isolated per session: healthy records
are committed, and failed sessions retain their last saved ciphertext when available.
A new session with an unavailable key remains pending for a later save. An incomplete
save returns failure and reports the affected persistence limitation while preserving
successful updates. Explicitly removed sessions are pruned; opaque records retained
during loading remain available for retry. VS Code reloads retrieve keys from the surviving runtimes.
R exit, crash or reboot ends the key lifetime and makes the associated encrypted
replay unrecoverable. Session persistence requires a living runtime.

Registry reads accept regular files up to 64 MiB and at most 256 session records.
Encrypted session identities must be unique before any key retrieval or decryption.
An ambiguous registry remains intact with saving disabled. Duplicate identities in
an outgoing snapshot reject that save while preserving the existing file.
Registry verification and replacement/deletion run under an exclusive OS file lock
held by the bundled native helper. The helper acknowledges acquisition over stdout
and holds the lock until its parent closes stdin. Acquisition fails promptly when
another writer owns the lock. Conflicting snapshots retain the existing file;
reloading the registry permits a subsequent save of the combined current records.
The OS releases locks on process exit, including crashes. A stable empty `.lock`
file remains beside a previously persisted registry; it contains no session data
and is never unlinked during normal operation. A window that has never persisted
sessions creates no storage or lock file.
Reads stop at the byte limit even if a file grows after its initial size check.
The same limits protect reads before replacement and newly encoded registry writes.
An oversized or invalid registry remains intact, disables saving for that registry,
and reports the problem while ordinary console creation remains available.
Loading and saving process at most four records concurrently. Each operation admits
new key requests for five seconds; already-started requests retain their transport
timeouts (three seconds on Unix and 3.5 seconds for the Windows helper). Unread records
retain their ciphertext, failed saves retain previous ciphertext where available,
and disposal stops queued key requests. These limits apply before ciphertext authentication.
Records skipped when the retrieval budget expires receive priority on the next
load. Saves place those unread records before previously attempted unread records,
preserving that priority across registry reopen. Decrypted records are returned in
registry order, independently of key retrieval order.

Ctrl+L clears captured console output from the in-memory replay. The next
successful registry save records that cleared replay, normally within the
five-second heartbeat or during detach/deactivation. The current draft input
and reconnect record remain available. Command history has its own storage
and deletion command.

### 4.3 Registry Loading And Pruning

On activation, `extension.ts` discovers its live sessions through
`Runtime/sessionReconnectStore.ts`, then loads matching replay from
`persistent-sessions.json` through `Runtime/persistentSessionRegistry.ts`.

Records are validated individually before reconnecting. A record can reconnect only when:

- its runtime reconnect info is structurally valid and uses the current protocol version
- its terminal options are structurally valid
- its UI replay state is structurally valid
- its recorded backend pid is either absent or still alive

Entries with dead runtime PIDs are pruned when the registry is saved. Each file
holds the sessions for its workspace or folderless window. Removing one session
preserves the remaining records; removing the last record deletes the file.
Activation saves the pruned registry, cleaning up records left after a crash or
reboot. An empty window keeps its registry absent. Live entries
whose keys are temporarily unavailable or whose authentication fails retain their
original ciphertext for retry; other sessions remain usable. Decrypted incompatible
records are retained for authenticated shutdown only, not for reattachment.
Unreadable or malformed registry files are preserved and saving is disabled.

Plaintext registries from older releases supply minimal in-memory shutdown records
for incompatible runtimes. The original file remains byte-for-byte intact while
any recorded session may still be alive or cannot be identified. Dismissing the upgrade
notice or failing shutdown leaves it available for retry through Manage Persistent
Sessions and after reload. Once every recorded session has exited or its PID is
positively identified as belonging to a replacement process, cleanup checks
the file digest under the registry lock, unlinks the ended historical sessions'
bootstrap files, and deletes the registry. Partial shutdown removes only the ended
session's bootstrap and retains the complete original registry. An absent bootstrap
is already clean; another unlink failure preserves the registry for retry. Unlinking
never reads a bootstrap or follows its final symlink. Activation and heartbeat saves
can clean up already exited sessions; encrypted replay saving then resumes. Mixed current or newer protocol records remain protected until their
processes exit. Malformed records without a valid process identity prevent deletion.
Old replay and credentials are never migrated or written to SecretStorage.

New sessions register independently through runtime memory while cleanup is pending.
The first blocked save containing new replay reports that console output and unsent
input are not being saved, that live sessions can still reconnect, and that Manage
Persistent Sessions retries cleanup. This notice is shown once per pending-cleanup
period in the extension host; heartbeat saves and manager refreshes do not repeat it.
Older sessions discovered through a compatible broker retain only non-secret
shutdown identity in the extension; confirmed shutdown fetches the credential for
that connection and clears it after authentication. Decryptable older encrypted
records retain their original ciphertext until their sessions are confirmed ended.

Records are recognized as older sessions when their protocol version is lower
than the current version and their runtime identity is valid. Records
without both a version and an `authToken` use the v0.5.4 format and are treated as
protocol 1. This fallback applies only to those historical records. Activation shows a notice once per detected old
session, tracked in workspace state. The notice explains that the protocol has
changed and old sessions must be closed and restarted. It offers only **Close Old
Session** and **Cancel**. Clicking Close confirms shutdown, with a picker by PID
only when multiple old sessions exist. The picker supports
multiple selection with all old sessions preselected, including previously
dismissed ones. Confirming closes the selected sessions; cancelling or clearing
every selection closes none. A failure retains that session's shutdown record and permits
closing the other selected sessions. There is no details
page or second confirmation. Cancel leaves the old R processes and any preserved registry untouched. The session manager also provides the authenticated
close action after reload. Manually closing an identifiable surviving old
console view offers confirmed shutdown; it cannot reattach the old session.

`Runtime/sessions/legacySession.ts` implements explicit shutdown. Activation and
registry refresh read the saved records and check PID liveness. Old-session process
inspection and runtime connections occur only in the confirmed cleanup path.

Authenticated historical sessions use the saved port and session-specific credential
for mutual authentication. The authenticated backend must report the recorded PID,
protocol version, embedded-R backend identity and shutdown capability before the
extension sends its sole command, `shutdown`. Process termination is then confirmed.
This path does not read the bootstrap file, compare bootstrap timestamps, or inspect
process environment variables. A missing or malformed bootstrap does not affect
session authentication. Broker-enabled sessions retrieve their connection identity
and credentials through the protected runtime-memory transport.

An explicit cleanup request can independently identify a reused PID by its OS
executable name. A positive replacement finding leaves the unrelated process alone
and permits removal of the ended session's artifacts. Uncertain OS metadata alone
never permits deletion; mutual authentication, matching backend identity and
confirmed process exit can still establish successful shutdown. Confirmed ended
identities remain valid for partial cleanup while the registry file is unchanged.

Protocol 1 predates authentication and retains its historical bootstrap, process
start-time and environment checks for explicit shutdown. Authentication failures
never fall back to this path. All protocol versions require the matching backend
greeting and PID before shutdown, and there is no PID-based kill fallback. Failed
authentication, shutdown or artifact removal preserves the registry for retry.

### 4.4 Creating A Console

Creating a console follows this implementation path:

1. `createRTerminal(...)` resolves `RTerminalOptions`
2. `new RTerminal(...)` creates the terminal controller
3. `attachTerminal(...)` creates a VS Code pseudoterminal
4. `RTerminal` calls the runtime backend to start a session
5. `runtimeBackend.ts` starts `R_CONSOLE_HOST`
6. the backend publishes connection details in memory and reports startup through its anonymous pipe
7. TypeScript registers workspace-scoped reconnection information and connects to the loopback server
8. backend events update terminal state
9. the extension schedules encrypted replay saving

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

1. The existing persistent-session manager loads the selected runtime records and
   combines current settings with persisted launch options.
2. `RTerminal` rebuilds the frontend and terminal replay, then starts runtime IPC
   reattachment with three sequential attempts. The terminal retains its restoration
   mode throughout its lifetime, so opening its view can only use the original runtime.
   An unavailable runtime at view opening settles the runtime attachment as failed.
3. Successful authentication, protocol negotiation, and live session state enable
   console input and output. Historical replay prompts cannot enable sess setup.
4. The sess integration attaches R to vscode-R with three sequential attempts,
   submitting its command only at an empty main prompt.

Input changes schedule one deferred readiness check after the complete edit.
Clearing a restored draft resumes pending attachment when live prompt state and
the existing submission guards permit it. Buffered paste, queued input, running
commands, and nested prompts defer attachment. The check preserves the current
attempt count and leaves an exhausted attempt sequence blocked until recovery
is explicitly requested or the console is refocused.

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

Attached console detach persists the latest reconnect/UI state, disconnects the
frontend socket, disposes the VS Code terminal UI, and leaves the backend session
running for the next session-manager attach.

Close uses the manager's existing modal confirmation. Recovery-triggered Close
rechecks failures after that confirmation to exclude sessions that recovered
while the window was open.

Permanent closure of an attached persistent console uses the same verified shutdown
procedure for manager actions, terminal and editor-tab closure, and keyboard closure.
Concurrent close requests share one operation. Runtime shutdown completes before
frontend resources and saved replay are removed; a failed operation remains retryable.
Attached close sends the shutdown frame through authenticated runtime IPC.
Detached close retrieves live metadata and credentials from the protected broker,
authenticates the runtime socket, and sends the same shutdown frame. Both paths
wait for the known R process to exit before deleting its persistent record and
cleaning up the console's sess proxy. Shutdown failure keeps the record and
reports the failure. Process-exit verification runs programmatically within the
existing confirmed action.

### 4.7 Persistence Updates

The extension persists console records:

- after console creation
- after attach/detach state changes
- after terminal title/pid updates
- on a debounce timer
- on a heartbeat timer
- during extension shutdown

`RTerminal.exportPersistentState()` supplies the runtime and UI state. Persistence
requires valid reconnect information from the runtime backend.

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

## 5. Files To Read First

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
