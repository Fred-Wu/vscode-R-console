# Contributing

This document covers local development, build, packaging, and implementation notes for R Console contributors.

Implementation details are documented in [docs/IMPLEMENTATION.md](docs/IMPLEMENTATION.md), including the current vscode-R integration and R executable resolution.

## Requirements

- VS Code 1.101.0 or later.
- Node.js 24.x for the extension build and packaging scripts.
- A local R installation. R Console resolves `r.executablePath`, then deprecated `r.rpath.*`, then `PATH`, with the Windows registry as the final Windows fallback.
- [vscode-R](https://marketplace.visualstudio.com/items?itemName=REditorSupport.r). R Console declares `REditorSupport.r` in `extensionDependencies` and depends on [vscode-R](https://marketplace.visualstudio.com/items?itemName=REditorSupport.r) session bootstrap/configuration.
- The R package `languageserver` for language-server completion during local testing.
- Rust/Cargo and a C compiler toolchain for the target platform when building the sidecar from source. The runtime build compiles `sidecar/pty-host/src/runtime/r_api_guard.c` alongside the Rust code.

## Local Build

```bash
npm install
npm run compile
npm run build:sidecar
npm run stage:sidecar
```

`compile` type-checks the extension and bundles the extension host, history worker
and package inventory worker into `dist/extension.js`, `dist/historyWorker.js`
and `dist/packageInventoryWorker.js`.

The extension uses VS Code's bundled Node.js runtime. Its Node.js 22 bundle target
and type definitions align with the runtime in VS Code 1.101. Node.js 24 is used
separately for build and packaging tools and CI.

`stage:sidecar` copies the current platform's `R_CONSOLE_HOST` into `bundled/bin/`.

`dist/`, `bundled/`, and `sidecar/pty-host/target/` are generated build outputs and are intentionally not committed.

## Packaging

```bash
npm run package
```

This produces a target-specific VSIX for the current host platform, for example `vsc-r-console-<version>-win32-x64.vsix`.

`vscode:prepublish` prepares the production bundle and stages the current platform binary into `bundled/bin/`.

Each target-specific VSIX contains exactly one platform-matching `R_CONSOLE_HOST` binary in `bundled/bin/`.

The release workflow reuses the exact unsigned executable when the runtime inputs
are unchanged. Before staging it, the workflow checks its SHA-256 against
`sidecar/pty-host/runtime-checksums.json` for the target and runtime version.
The initial digests match the executables published in both the v0.5.5 GitHub
release and Open VSX. After a new runtime build, record the digest from each
trusted build artifact in a reviewed commit before reusing it in another release.
Changes to the Windows manifest, build script, or icon require a Windows runtime version bump.

The [release workflow](.github/workflows/release.yml) publishes the platform VSIX
packages to the VS Code Marketplace and Open VSX using trusted publishing
when a `v*` version tag is pushed.

## Implementation and Testing

Run the fast unit tests with `npm test`. They use Node's built-in test runner and
the existing esbuild dependency; VS Code and R are not required.

For the same checks as CI, with Node.js 24, Rust, R and `Rscript` on `PATH`,
and the required C toolchains available:

```bash
npm ci
npm run audit:dependencies
npm run build:sidecar
npm run stage:sidecar
npm run package:extension
npm test
Rscript -e "packages <- c('digest', 'languageserver', 'magrittr', 'data.table', 'R6', 'S7'); needed <- setdiff(packages, rownames(installed.packages())); if (length(needed)) install.packages(needed, repos = 'https://cloud.r-project.org'); stopifnot(all(vapply(packages, requireNamespace, logical(1), quietly = TRUE)))"
npm run test:lsp
npm run test:extension-host
cargo test --locked --manifest-path sidecar/pty-host/Cargo.toml
npm run test:runtime
npm run package:vsix
npm run test:package
```

Build and stage the runtime before running the LSP and extension-host suites;
the persistent-session LSP tests start the bundled runtime. `test:lsp` runs
`test:lsp:startup` followed by `test:lsp:completion`.

On Linux, CI installs `libuv1-dev` for R's `fs` dependency. Headless Linux runs
the extension-host suite with `xvfb-run -a npm run test:extension-host`.

The extension host tests run on VS Code 1.101.0 and current stable, install
declared extension dependencies, activate R Console, and check its core commands
and completion results through the real VS Code API.
The R test dependencies used by CI are `digest`, `languageserver`, `magrittr`,
`data.table`, `R6` and `S7`. The language server tests
exercise startup, authenticated connections, and completion during session updates
and server restarts, using the production R server with a simulated VS Code host.
Set `R_TEST_EXECUTABLE` to choose the R executable for these lifecycle tests;
the authentication and protocol tests also require `Rscript` on `PATH`.
The runtime smoke test starts an isolated R session using a temporary profile,
checks evaluation, nested input, interruption, persistence, and shutdown, then
cleans up. Set `R_TEST_EXECUTABLE` to choose the R executable used to locate R.
The runtime member tests compile a temporary native safety fixture with
`R CMD SHLIB`, so R's configured C compiler must be available (Rtools on
Windows). The fixture verifies that completion never invokes ALTREP or
custom-database callbacks. CI builds and runs it on Linux, macOS, and Windows.
Live member inspection validates function lookup for every operator in the path
and the final accessor before inspecting storage. Keep this query-wide check
separate from object/method dispatch checks: an ordinary list does not imply
that `$`, `@`, `[` or `[[` resolves to the standard primitive. The regression
matrix covers masked operators, active and deferred bindings, forced promises,
primitive aliases, and non-function bindings skipped by R's function lookup.
Definitive safety refusals must not fall back to cached receiver suggestions.
The package test inspects the generated VSIX for the current platform.

CI runs on Linux, Windows and macOS for pull requests and pushes to `dev` when
the changed files pass its path filters. Changes confined to Markdown files,
`docs/` or the release workflow files skip CI. Eligible pushes to `main` and
version tags run the same tests before packaging. A newer push to `main`
cancels older tests and packaging. To publish a development build manually,
open **Actions → Development VSIX → Run workflow** and select `main`.
Manual development runs and merges share the same build cancellation rule.
Using **Re-run jobs** gives that run a separate build slot, so it cannot cancel
another run's tests or packaging.
Once a development release starts publishing, it finishes before another can
replace it. Publication skips commits that precede the current development
release. Documentation-only changes to `main` still allow the preceding build
to publish. Formal releases are triggered by version tags.
The runtime build workflow checks all six target platforms when relevant files change in pull requests or pushes to `main` and `dev`.
Native graphics, interactive VS Code UI behavior, and external package integrations
remain covered by the manual checklist.

### Temporary dependency audit exception

`npm run audit:dependencies` checks all dependencies and fails on findings at any
severity, except the reviewed development-only VSCE dependency chain for
[GHSA-fc5q-39xc-vjpf](https://github.com/advisories/GHSA-fc5q-39xc-vjpf).
As of 2026-11-18, picomatch has no patched release. npm's suggested downgrade to
VSCE 3.9.2 would remove the `--oidc` support used for Marketplace publishing.

The advisory concerns denial of service from malicious repeated extglob patterns.
VSCE's file collector uses fixed `**` and `node_modules/**` patterns during
packaging. This dependency is not part of the extension's runtime dependency tree.
The locked Open VSX CLI inherits the same advisory through VSCE. The release
workflow passes prebuilt VSIX files, which bypass its VSCE packaging path.
The exception is restricted to the reviewed package versions, installation paths,
and development-only lockfile entries, including findings inherited from this
single advisory. Other advisories, production dependencies, changed versions or
paths, and audit errors still fail CI. Each use of the exception emits a warning.

When an upstream fix is available, update the dependency lockfile and remove the
exception from `scripts/audit-dependencies.js` (or restore the direct
`npm audit --audit-level=low` check). Do not extend the exception to other findings.

- [Implementation notes](docs/IMPLEMENTATION.md)
- [Manual test checklist](docs/MANUALTEST.Rmd)
