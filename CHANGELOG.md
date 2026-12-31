# Changelog

All notable changes to R Console will be documented in this file.

## [0.6.5] - 2027-01-01

Happy New Year!

### Added

- Added the experimental **Create R Console with an External Math Library** command on Windows. It loads compatible `Rblas.dll` and `Rlapack.dll` files from the trusted local folder specified by `r.console.externalMathLibraryFolder`. Workspace settings cannot override this path. Standard launches continue to use R's installed libraries.

### Changed

- Live completion no longer depends on `sess`. R Console now uses `sess` only to manage the connection lifecycle between the R session and [vscode-R](https://marketplace.visualstudio.com/items?itemName=REditorSupport.r).
- R Console reads workspace names, function arguments, object members and column names directly from the running R session, even when `r.sessionWatcher` is disabled.
- With static analysis enabled, Quick Pick and inline completion use the live R object first. If the object does not exist in the current R session or cannot be inspected safely, R Console falls back to static analysis of unsubmitted code.
- Updated the bundled runtime from 0.2.14 to 0.2.16.

### Fixed

- Fixed missing suggestions for members and method arguments when a custom `$` method prevented live inspection.
- Fixed missing column suggestions for nested data frames in `with()` and `subset()`, including when passed through `|>`.
- Fixed column and argument completion to prioritise names that start with what you type.
- Fixed the inline suggestion box pushing subsequent lines of code down when editing multiline input.

## [0.6.4] - 2026-12-18

### Changed

- Updated the `languageserver` integration to support v0.3.23. The minimum supported `languageserver` version remains v0.3.22. This release reuses the existing v0.2.14 runtime binaries without rebuilding them.

## [0.6.3] - 2026-12-14

### Changed

#### Fewer launches of the `R_CONSOLE_HOST.exe` helper on Windows

In v0.6.0, session credentials and encryption keys moved into the running R session's memory. On Windows, retrieving this information required a helper process. Separate requests and periodic console output saving caused repeated helper launches and connections to the same runtime.

- Reduced helper launches when starting consoles, discovering persistent sessions, reattaching consoles and permanently closing detached sessions.
- Shared helpers across multiple selected sessions and reused runtime connections where possible.
- Limited console output saving to detachment, extension restart, VS Code reload or closure.

#### Persistent session management

- Prioritised reconnection to running R sessions over saved console output restoration.
- Added a runtime update notice recommending a restart for fixes and new features. You can still reattach to compatible sessions.
- Renamed **Retry Saving and Cleanup** to **Retry Cleanup**.
- Removed obsolete, unauthenticated protocol-1 shutdown support and its PowerShell process-verification path. Authenticated legacy sessions remain available for shutdown.
- Updated the bundled runtime from 0.2.12 to 0.2.14.

### Fixed

- Fixed potential R startup failures caused by delays in creating console output files. The next save retries file creation.
- Fixed potential loss of saved console output when detaching or reloading during reconnection.
- Improved recovery when reattaching multiple persistent sessions so that delayed or failed connections do not prevent other sessions from reconnecting.
- Fixed duplicate reconnection error notifications and missing session discovery notifications on Windows.
- Fixed permanent console closure when R is busy or waiting for input. Confirmed closure now discards pending input and stops R without executing remaining commands, interrupt handlers or `.Last()`.

**Upgrade note**

Previously saved console output is not restored after upgrading from v0.6.1. On the first reconnection, the console may show only the R prompt. The running R session and its workspace remain available.

## [0.6.1] - 2026-12-06

### Fixed

- Fixed potential console delays caused by persistent console saving for session reconnection. Saves now wait until R is idle and only run when there are changes to save.

### Added

- Added GitHub build attestations for release packages and bundled runtime binaries, allowing their build origin to be verified.

### Recent major update: v0.6.0

For users upgrading from v0.5.x, v0.6.0 introduced:

- **Enhanced security:** Session credentials and encryption keys stay in runtime memory, reconnection verifies the runtime's identity, and saved console output is encrypted. Live completion avoids executing inspected expressions, and package monitoring checks library folders for unexpected changes.
- **Optional static analysis:** Enable `r.console.completion.staticAnalysis` to get suggestions inferred from unsubmitted code and supported function-call results without executing that code. This uses R's `languageserver` package and is disabled by default.
- **Live completion and package monitoring:** Suggestions use live R objects and function arguments, and follow changes to R's library paths and installed packages.
- **Session recovery:** Running sessions can reconnect even when saved console output is missing or damaged, with options to retry failed connections, saving and cleanup.
- **Pasting and saved output:** Pasted code stays editable until Enter is pressed. Unsubmitted input is excluded from saved console output.

**Upgrade note:** Persistent sessions from v0.5.x cannot reconnect after the connection protocol change. Create new sessions after upgrading. Legacy vscode-R session integration is no longer supported.

See the [full v0.6.0 release notes](https://github.com/Fred-Wu/vscode-R-console/releases/tag/v0.6.0) for details.

## [0.6.0] - 2026-12-01

### Breaking Changes

- The console connection protocol has changed from version 2 to version 4 to support library path synchronisation and enhanced security. Persistent sessions using earlier protocols can no longer reconnect, and their saved console output and drafts are not restored.
- Removed legacy [vscode-R](https://marketplace.visualstudio.com/items?itemName=REditorSupport.r) session integration. Versions of vscode-R without the supported session API no longer provide workspace, plot, help or data-viewer integration in R Console.

### Added

- Expanded the **R Console Language Server** output channel with detailed package-monitoring logs, including library search order, package counts, installations, updates and removals, completion refreshes, and monitoring warnings and recovery.
- Added the `r.console.completion.staticAnalysis` setting for optional static completion. R's `languageserver` 0.3.22 infers suggestions from unsubmitted code and supported function-call results without executing those calls.
- Enabled recovery of running persistent sessions even when their saved display state is missing or damaged. Connection failures offer **Retry** and **Close** actions; recovered sessions without saved display state open with an empty view.
- Added **Retry Saving and Cleanup** to persistent session management to retry saving console replay files and removing files left by ended sessions.

### Changed

- Replaced live completion requests through [vscode-R](https://marketplace.visualstudio.com/items?itemName=REditorSupport.r)'s `sess` with R Console's internal inspection of live objects for member and function-argument suggestions in both Quick Pick and inline mode, avoiding expression evaluation and custom accessor calls during inspection.
- Code pasted into R Console is no longer submitted automatically; it now stays editable until Enter is pressed.
- Persistent session console replay excludes unexecuted codes, including after VS Code closes or reloads.
- Removed unnecessary extension activation triggers.
- Included incompatible sessions launched with an older version of R Console in the **Close Session** and **Close All Sessions** actions.
- Completion now receives library-path updates directly from the R runtime and follows the session's library search order.
- Moved package-change checks from completion requests to filesystem monitoring. Changes are now collected while R is busy and applied at the next main prompt, with language-server restarts when required.
- Updated the bundled runtime from 0.2.6 to 0.2.11.

### Security Enhancements

- Session credentials, encryption keys and reconnection metadata are now stored in runtime memory and accessed through private local IPC. Unix sockets use owner-only permissions; Windows named pipes restrict access to the current operating-system user and reject remote clients. Processes running under that account remain trusted.
- Reconnection now verifies the runtime's process identity before attaching.
- Encrypted console replay and display state with AES-256-GCM, providing tamper detection and binding records to their session and workspace. Keys remain available only while their corresponding R processes are alive. Command history remains separately stored and is not covered by this encryption.
- Live-session completion avoids evaluation side effects: inspecting members and function arguments does not evaluate expressions, invoke custom accessors or force deferred values. When safe inspection is unavailable, suggestions are omitted or inferred from source when static analysis is enabled.
- Package monitoring validates library locations and their parent directories, suspending monitoring when a directory is replaced or a symbolic link or junction is redirected. New locations require review before monitoring resumes, and links inside package libraries are not followed. This boundary protects background monitoring; R code and package loading retain their normal filesystem access.

### Fixed

- Fixed incorrect text replacement when refining Quick Pick completions for quoted member names containing backticks.

## [0.5.6] - 2026-11-19

### Changed

- Refactored console autocompletion, improved suggestions in Quick Pick and inline mode, and updated the appearance of the inline suggestion list.
- The inline suggestion list now has clickable group buttons when space permits. Use them to jump directly to fields, arguments or functions.

### Fixed

- Separate VS Code windows opened without a folder now keep independent persistent R sessions. Saving sessions in one window could previously overwrite the other window’s records.
- A negative `r.console.tabSize` no longer breaks Tab indentation. Set it to `0` for zero-width indentation. Backspace still removes a leading space.

### Maintenance

- Switched to trusted publishing for the VS Code Marketplace and Open VSX.
- Improved the security of the release process.

## [0.5.5] - 2026-11-09

### Added

- `r.console.inlineCompletion.minCharacters` (default: `3`): choose how many characters to type before automatic suggestions appear. Applies only to inline completion with the typing trigger.
- `r.console.inlineCompletion.acceptOnEnter` (default: `true`): disable to submit input with Enter and accept suggestions with Tab. Applies only to inline completion.

### Changed

- Raised the minimum supported VS Code version to 1.101.0.
- Improved the security, stability, and responsiveness of R Console.
- Improved the appearance and usability of inline autocompletion.

### Fixed

- Older persistent sessions that can no longer reconnect now show a notice offering to close them.
- Fixed missing argument suggestions after accepting a partial function name match in automatic inline completion, such as `libr` to `library()`.
- Fixed code suggestions sometimes failing when typing or pressing Tab just after opening an R Console.

## [0.5.4] - 2026-10-23

### Added

- Inline terminal completion:
  - Set `r.console.completionUI` to `inline` to show completion suggestions directly in the terminal. Quick Pick remains the default (`quickPick`).
  - Set `r.console.inlineCompletion.trigger` to `typing` for automatic suggestions or keep the default `tab` to open suggestions with Tab. This setting applies only to inline completion and does not affect Quick Pick.
  - Use Up/Down to select a suggestion, Tab or Enter to insert it, and Escape to dismiss the list.

### Fixed

- Fixed missing package and function completions when the active R session uses project-specific package folders, including those managed by uvr or renv. Completions now follow the session's package folders as they change, search them first, and keep folders configured in `r.libPaths` as fallbacks.
- Fixed Unicode column names, variable names, and text input in Windows consoles.

## [0.5.3] - 2026-10-15

### Added

- Workspace-aware console history:
  - Command history is now kept separately for each workspace folder and shared between its consoles. `r.console.historyScope` defaults to `workspace`, with an option to use a single `global` history. Consoles outside a workspace automatically use global history.
  - `F8` opens **Command History**, a searchable history picker. A toggle collapses exact duplicate entries without deleting stored commands and remembers your choice across consoles and VS Code restarts.
- Added native checkbox multi-selection and Select All in the history picker, with toolbar controls for deleting selected entries and loading more history. Deleting a collapsed duplicate entry removes all matching occurrences.
- Added `R Console: Delete All Command History` to delete all saved history in the active console's history scope, with confirmation.

### Changed

- Updated vscode-R compatibility requirements: R Console v0.5.3 requires vscode-R v3.2.0 or later. For vscode-R v3.0.1 or earlier, use R Console v0.5.2.
- History is now loaded on demand from the on-disk history file, both in the paginated history picker and during console Up/Down navigation.
- Multiple checked history entries can be restored together as one editable multiline input without executing them.
- Adapted to the latest vscode-R APIs for workspace commands, session attachment, concurrent sessions, and persistent reconnection ([#1837](https://github.com/REditorSupport/vscode-R/pull/1837), [#1868](https://github.com/REditorSupport/vscode-R/pull/1868), [#1870](https://github.com/REditorSupport/vscode-R/pull/1870), [#1871](https://github.com/REditorSupport/vscode-R/pull/1871)), thanks to [@eitsupi](https://github.com/eitsupi) and the vscode-R contributors.

## [0.5.2] - 2026-10-08

### Changed

- Further improved console completion responsiveness and reliability, including package completions and updates when installed packages change during a session.
- Improved compatibility with current and upcoming vscode-R releases.

## [0.5.1] - 2026-09-27

### Recent changes

- Added support for vscode-R 3.0's `sess` package, which connects R sessions to VS Code, while retaining the older session watcher for earlier vscode-R versions.
- Each console has its own connection bridge to vscode-R, keeping workspace data and `$`, `@`, and data-frame bracket completions tied to the correct R session.
- Added support for the `jgd` and `httpgd` plot viewers, following vscode-R's resolved plot settings.
- Persistent consoles reuse their connections when detached and reattached. After a window reload, they obtain a new connection and reconnect when focused at an empty main prompt, preserving the busy state of sessions that are still running.
- The older session watcher and the new `sess` integration share common startup and session handling. Local connection sockets on macOS and Linux are accessible only to their owner.
- Plots can open in R's normal graphics windows, such as Quartz on macOS, when vscode-R's Session Watcher is turned off.

### Changes in 0.5.1

#### Added

- Added cross-platform release checks on Linux, Windows, and macOS to improve release reliability.

#### Changed

- Aligned session connections with the latest vscode-R public APIs so the focused R Console is reliably matched to the correct vscode-R session.
- R Console now uses `r.executablePath` for the selected R installation while retaining deprecated `r.rpath.*` settings as a fallback. It no longer writes detected paths to global settings or uses an existing `R_HOME` environment variable to select R.
- R Console now uses `r.consoleArgs` for R startup arguments while retaining deprecated `r.rterm.option` as a fallback.

#### Fixed

- Reduced console language-server startup delays, especially for larger projects.
- Function-argument suggestions now remember the package selected in the completion picker. Manually typed calls continue to follow R's package search order.

#### Deprecated

- Support for vscode-R versions earlier than 3.0 is deprecated and may be removed in a future R Console version.

## [0.5.0] - 2026-09-04 - vscode-R 3.0 architecture compatibility introduced

### Added

- Added a console-scoped `sess` IPC proxy for vscode-R's pipe-based transport, allowing R Console to forward vscode-R session traffic while requesting workspace data and runtime member completions from the current embedded R session.
- Added `jgd` plot-hook support alongside `httpgd` when selected through vscode-R's plot settings.

### Changed

- R Console now detects vscode-R's pipe-based `r.connectToSession` architecture while retaining the legacy file-based watcher integration for older vscode-R versions.
- Runtime `$`, `@`, and data-frame bracket completion in vscode-R 3.0 `sess` mode now uses the active console session through `sess` JSON-RPC.
- Legacy watcher and `sess` integrations now use a common runtime interface with isolated implementation directories and R bootstrap files.
- Persistent consoles now reuse their existing `sess` proxy when the console UI is detached and reattached, refresh their pipe metadata after a vscode-R extension-host restart, preserve an executing session's busy state, and defer `sess` reconnection until the focused session reaches a top-level prompt.
- Unix `sess` proxy sockets and persistent-session connection files now use owner-only permissions consistent with vscode-R 3.0.

### Fixed

- Fixed plots not appearing when vscode-R's Session Watcher is turned off. R can now use its normal graphics device and show native plot windows, such as Quartz on macOS. As a result, the R Console runtime binaries for macOS and Linux were rebuilt.

## [0.4.4] - 2026-08-05

### Fixed

- Fixed some valid R commands with balanced square brackets being incorrectly treated as incomplete during execution.

## [0.4.3] - 2026-07-16

### Recent changes

- Added a dedicated `R Console Language Server` output channel that reports server starts, stops, errors and the R executable location, without showing language-server protocol traffic.
- Added `F7` to open console completions anywhere, including positions without a completion prefix or context.
- Added `Restore Default Name` to the console tab menu for returning a renamed console to `R Console (PID)`.

### Fixed

- Fixed R errors not appearing in the output channel, while keeping debug and language-server protocol traffic hidden.

## [0.4.2] - 2026-07-15

### Added

- Added a dedicated `R Console Language Server` output channel that reports server starts, stops, errors and the R executable location, without showing language-server protocol traffic.

## [0.4.1] - 2026-07-11

### Added

- Added `F7` to open console completions anywhere, including positions without a completion prefix or context.
- Added `Restore Default Name` to the console tab menu for returning a renamed console to `R Console (PID)`.

### Changed

- Console syntax highlighting now follows the active VS Code theme without depending on the language server.
- Persistent-session reattachment now warns when the configured R path differs from the running session, with options to close the session or open the R path setting.
- Completion suggestions now keep runtime and language-server results in their existing groups.
- Runtime completions now appear immediately while language-server suggestions continue loading.
- Completions opened without a prefix now update as you type, including inside empty `[]` / `()` contexts and when using the completion shortcut.
- Runtime and language-server completions are now both available in normal expression positions, including function calls and data-frame/table expressions; `pkg::`, `pkg:::`, `$`, `@`, quoted column-name, and `[[` completions remain limited to their matching context.
- Further reduced the delay when opening language-server suggestions.
- Renamed consoles and their session-manager labels now keep their names when the console is reopened or detached and reattached.

### Fixed

- Improved how the console language server starts, runs, and stops.
- Fixed runtime session completions becoming unavailable when language-server completion is still starting or unavailable.
- Fixed the Close button hiding a renamed or moved console while its R session remained running.

## [0.3.1] - 2026-06-29

### Fixed

- Reduced the delay when opening console suggestions by avoiding duplicate workspace refreshes when Tab is pressed.

## [0.3.0] - 2026-06-24

### Fixed

- Improved autocompletion inside function calls so session objects appear with the usual completion groups.
- Fixed deduplication across different completion groups.

### Changed

* Updated README, and moved the local development descriptions to the Contributing section.

## [0.2.9] - 2026-06-19

### Fixed

- Fixed completion search for packages with large list of members

## [0.2.8] - 2026-06-16

### Fixed

- Fixed top-level console completion for objects created in the active R session using live session server workspace data instead of relying on stale watcher files.
- Fixed console semantic syntax highlighting to resolve colors from the active VS Code theme, including auto-detected preferred themes.
- Fixed console semantic token handling with current R `languageserver` workspace internals.

## [0.2.7] - 2026-05-24

### Added

- Added the Command Palette command `R Console: Insert Pipe Operator`.
- Added a configurable pipe-insertion keybinding, set to `Ctrl+Alt+M` by default in active R Console terminals.
- Added `r.console.pipeOperator` to choose whether pipe insertion uses R's native pipe `|>` or the magrittr pipe `%>%`.

### Changed

- Improved console completions in data-aware contexts.
- Field completions now quote column names such as `a b` correctly in member and bracket contexts.

## [0.2.6] - 2026-05-20

### Changed

- Clarified R logo asset licensing in the project license.
- Documented how to restore a dropped custom pseudoterminal UI from persistent sessions.

### Fixed

- Fixed duplicate R> prompts after console resize.

## [0.2.5] - 2026-05-15

### Changed

- Release packaging now reuses unchanged sidecar binaries from the previous GitHub release VSIX instead of rebuilding them for every extension release.
- Release workflow now publishes the target-specific VSIX packages to the Open VSX Registry.

### Fixed

- Fixed leading blank echo after stripped R comments.

## [0.2.4] - 2026-05-13

### Fixed

- Fixed console LSP startup on Windows by using a consistent loopback host between VS Code and the R language server helper.
- Preserved the inherited environment when spawning the console LSP R process.
- Avoided repeated semantic token retry loops when semantic tokens are unavailable.

## [0.2.3] - 2026-05-10

### Added

- Added persistent-session detach actions that remove the VS Code console UI without closing the running R backend session.

### Changed

- Removed the old `reload-sessions.json` persistent-session compatibility path; current sessions now use only `persistent-sessions.json`.
- Removed redundant source comments while keeping comments that document non-obvious terminal, R, and platform behavior.

## [0.2.2] - 2026-05-03

### Changed

- Changed the Marketplace package identity to `RConsole.vsc-r-console`.
- Changed the Marketplace display name to `R Console for VS Code`.
- Updated the extension icon to a 128x128 PNG.

## [0.2.1] - 2026-05-03

### Fixed

- Fixed R 4.6 startup compatibility with vscode-R's legacy deferred `.First.sys` attach hook.

## [0.2.0] - 2026-05-02

### Added

- Persistent self-managed console sessions that can survive VS Code terminal UI detaches.
- A session manager for attaching to or closing running R Console sessions.
- Backend/UI transport over a TCP session server with reconnect metadata.
- Persistence for console runtime state, terminal replay state, prompt/input state, and terminal location for later reattach.

### Fixed

- Nested prompt handling now preserves reply input and multiline paste behavior while R is waiting for input.
- R event and input-handler pumping now keeps interactive event loops responsive and interruptible.

## [0.1.1] - 2026-04-16

### Changed

- Console resize now rebuilds the visible terminal from the headless replay buffer so wrapped output and prompt placement stay stable after width changes.
- Console completion now falls back to recent console/session identifiers when the language server does not return a useful symbol.

### Fixed

- `Ctrl+L` now performs a true clear by resetting both the visible console and the replay buffer, so cleared output does not come back after resize or reattach.
- Empty prompt submissions now preserve the visible `R> ` line during replay-driven resize restores instead of dropping it.
- Console-scoped LSP documents now close cleanly for `r-console://` URIs, and diagnostics are disabled for console buffers.
- Nested prompts such as `browser()` now stay on the nested-input path instead of being misclassified as top-level prompts.
- Submission preprocessing now strips real full-line R comments without removing quoted `#...` text such as `Rcpp::sourceCpp()` headers.
- Embedded console startup now advertises ANSI color and dynamic redraw capabilities for packages such as `cli` and `crayon`.
- Fixed a Windows R console Unicode regression, where some CJK characters and emoji could be evaluated or displayed incorrectly.

## [0.1.0] - 2026-04-13

### Added

- Pre-release build of the `R Console` VS Code extension ahead of VS Code Marketplace publication.
- Custom R console hosted in the VS Code terminal area.
- Embedded Rust `R_CONSOLE_HOST` runtime for macOS, Linux, and Windows.
- Multiline console editing with bracket matching, indentation, bracketed paste, history, and reverse history search.
- Parser-backed completeness checks and immediate console syntax highlighting.
- Console language-server bridge for completion, signature help, and semantic tokens.
- vscode-R session watcher integration for search path updates, workspace data, and member completion.
- Terminal reattach support with scrollback, cursor, and styled screen restoration.

### Notes

- Requires VS Code 1.85.0 or later.
- Requires vscode-R and a local R installation resolvable through `r.rpath.*`, ambient `R_HOME`, or `PATH`.
- Runtime selection now prefers `r.rpath.*`, then ambient `R_HOME`, then `PATH`, and derives `R_HOME` from the selected executable.
- Release packages are target-specific and include one matching `R_CONSOLE_HOST` binary per VSIX.
