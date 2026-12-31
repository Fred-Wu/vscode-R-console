const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { test } = require("node:test");
const loadSource = require("./helpers/load-source.cjs");
const { createGuardedBindingResolver } = loadSource("src/Language/completion/static/bindings.ts");
const { RustSidecarRuntimeBackend, getBundledRustSidecarPath } = loadSource("src/Runtime/backend/runtimeBackend.ts");
const { parseRuntimeMemberQuery } = loadSource("src/Language/completion/context/runtimeMembers.ts");
const completion = loadSource("src/Language/completion.ts", { vscode: {
  CompletionItemKind: { Field: 4, Property: 9, Variable: 5, Function: 2, Text: 0 },
} });

test("real embedded R completion inspects nested storage without running user code", { timeout: 60000 }, async t => {
  const root = path.resolve(__dirname, "..");
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "r-console-member-inspection-"));
  const rHome = execFileSync(process.env.R_TEST_EXECUTABLE || "R", ["RHOME"], { encoding: "utf8" }).trim();
  const rPath = path.join(rHome, "bin", process.platform === "win32" ? "R.exe" : "R");
  const backend = new RustSidecarRuntimeBackend(getBundledRustSidecarPath(root));
  // The direct sidecar launch bypasses the normal R Console launcher, which
  // configures the dynamic loader path before starting embedded R.
  const env = { ...process.env, R_HOME: rHome };
  if (process.platform === "linux") {
    env.LD_LIBRARY_PATH = [path.join(rHome, "lib"), env.LD_LIBRARY_PATH].filter(Boolean).join(":");
  }
  const session = backend.start([rPath, "--vanilla", "--quiet"], { cwd, env });
  let mainPrompts = 0;
  let output = "";
  let failure;
  t.after(async () => {
    const pid = backend.getPid(session);
    backend.close(session);
    backend.detach(session);
    await delay(100);
    if (pid) { try { process.kill(pid, "SIGKILL"); } catch {} }
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(path.join(os.tmpdir(), `r-console-session-${session.sessionId}.json`), { force: true });
  });
  backend.attach(session, {
    onStdout: text => { output += text; },
    onStderr: text => { output += text; },
    onControl: event => {
      if (event.type === "prompt" && event.kind === "main") mainPrompts++;
    },
    onError: error => { failure = error; },
  });
  const until = async (predicate, label) => {
    const deadline = Date.now() + 15000;
    while (!predicate()) {
      if (failure) throw failure;
      assert.ok(Date.now() < deadline, label + ": " + output);
      await delay(20, undefined, { signal: t.signal });
    }
  };
  // Attach replays buffered prompts before announcing the command channel.
  await until(() => mainPrompts > 0 && backend.canUseSessionCommands(session),
    "initial R prompt and authenticated command channel");
  assert.equal(backend.hasCapability(session, "member-inspection"), true,
    "supported R installations must provide native guarded binding inspection");

  const submit = async code => {
    const previous = mainPrompts;
    assert.equal(backend.sendSessionCommand(session, { type: "submit", code }), true);
    await until(() => mainPrompts > previous, "main prompt after execution");
  };
  const inspectTyped = (root, steps = [], target = "$") =>
    backend.inspectMemberNames(session, { root, steps, target });
  const inspect = async (root, steps = [], target = "$") => {
    const result = await inspectTyped(root, steps, target);
    return result?.status === "available" ? { status: "available", names: result.names } : result;
  };
  const available = (names) => ({ status: "available", names });

  // A persisted class tag survives even when the new session has no
  // data.table method. Compare the same binding before and after registration.
  execFileSync(rPath, ["--vanilla", "--slave", "-e",
    'saveRDS(data.table::data.table(first = 1:3, only_table = 4:6), "saved-table.rds")'], { cwd, env });
  await submit('restored <- readRDS("saved-table.rds"); restored_rows <- 1:2; ' +
    'stopifnot(is.null(getS3method("[", "data.table", optional = TRUE)), identical(names(restored[1]), "first")); ' +
    'cat("FRAME_FALLBACK_VERIFIED\\n")');
  assert.match(output, /FRAME_FALLBACK_VERIFIED/);
  const restoredEntries = async (input) => completion.collectCompletionEntries(
    completion.getCompletionContext(input, input.length), undefined, undefined,
    { globalenv: { restored: { type: "list", class: ["data.table", "data.frame"] } } }, [], [], undefined,
    (expression, target) => backend.inspectMemberNames(session, parseRuntimeMemberQuery(expression, target)));
  const restoredInputs = ["restored[1]$only_tab", "restored[1:1]$only_tab", "restored[restored_rows]$only_tab",
    "restored[1] |> _$only_tab", "restored[1:1] %>% .$only_tab", "with(restored[1:1], only_tab"];
  assert.equal((await inspectTyped("restored", [], "[")).bracketKind, undefined);
  for (const input of restoredInputs) assert.deepEqual(await restoredEntries(input), [], input);

  // Real idle R source inspection feeds the real, separate language server.
  // The frontend document deliberately contains only the later completion input.
  const { client: sourceClient } = require("./helpers/console-lsp.cjs").createConsoleLsp(t);
  const completeStored = async (text, cursor = text.length, useStoredSource = true) => {
    const before = text.slice(0, cursor).split("\n");
    const lines = text.split("\n");
    const row = before.length - 1, col = before.at(-1).length;
    const context = completion.getStaticCompletionContext(lines[row], col, text.slice(0, cursor), text.slice(cursor));
    const bindings = createGuardedBindingResolver((name, target) =>
      useStoredSource || target === "function-binding" ? inspect(name, [], target) : { status: 'missing' });
    return completion.collectStaticFallbackEntries(context, {
      getText: () => text, uri: { toString: () => "r-console://real-lifecycle-test/console.R" },
    }, { line: row, character: col }, lines.slice(0, row), sourceClient, { bindings });
  };
  // The wire protocol must distinguish a non-existent live root from an
  // existing root whose storage is authoritatively empty.
  assert.deepEqual(await inspect("unbound_completion_root"), { status: "missing" });
  await submit("empty_completion_root <- list()");
  assert.deepEqual(await inspect("empty_completion_root"), available([]));
  await submit("rm(empty_completion_root)");
  assert.deepEqual(await inspect("empty_completion_root"), { status: "missing" });

  assert.equal(backend.hasCapability(session, "function-source"), true,
    "supported R installations must provide guarded source inspection");
  await submit("source_counter <- 0L; make_data <- function() { source_counter <<- source_counter + 1L; list(alpha = 1L) }");
  const first = await inspect("make_data", [], "source");
  assert.equal(first?.status, "source");
  assert.match(first.text, /alpha/);
  assert.match(first.text, /function/);
  await submit("unrelated_value <- 100L");
  assert.deepEqual(await inspect("make_data", [], "source"), first,
    "separate unrelated submissions do not lose stored closure source");
  assert.deepEqual((await completeStored("make_data()$")).map(item => item.label), ["alpha"]);
  assert.equal(backend.hasCapability(session, "function-source-value"), true);
  assert.deepEqual(await inspect("make_data", [], "source-value"), first);
  // Provider capability can vary by languageserver version. Every named call
  // form must see the same source as an equivalent editable definition.
  for (const text of ['"make_data"()$', "(make_data)()$", "((make_data))()$"]) {
    const draft = "`make_data` <- " + first.text + "\n" + text;
    const actual = await completeStored(text);
    const expected = await completeStored(draft, draft.length, false);
    assert.deepEqual(actual.map(item => item.label), expected.map(item => item.label), text);
  }
  for (const marked of [
    "(make_data())$│", "((make_data()))$al│old",
    "( # group\n  make_data()\n)$al│old",
  ]) {
    const cursor = marked.indexOf("│"), text = marked.replace("│", "");
    const entries = await completeStored(text, cursor);
    assert.deepEqual(entries.map(item => item.label), ["alpha"], marked);
    const line = text.split("\n").at(-1), col = text.slice(0, cursor).split("\n").at(-1).length;
    assert.equal(line.slice(0, entries[0].replaceStart) + entries[0].insertText +
      line.slice(entries[0].replaceEnd ?? col), line.slice(0, line.lastIndexOf("$") + 1) + "alpha", marked);
  }
  const middle = (await completeStored("make_data()$alold", "make_data()$al".length))[0];
  assert.equal(middle?.insertText, "alpha");
  assert.equal(middle.replaceStart, "make_data()$".length);
  await submit("stopifnot(source_counter == 0L)");
  await submit("make_data <- function() list(beta = 2L)");
  const replaced = await inspect("make_data", [], "source");
  assert.equal(replaced?.status, "source");
  assert.match(replaced.text, /beta/);
  assert.doesNotMatch(replaced.text, /alpha/);
  assert.deepEqual((await completeStored("make_data()$")).map(item => item.label), ["beta"]);
  assert.deepEqual(await inspect("make_data", [], "source-value"), replaced);
  // Value lookup must not skip a nearer non-callable binding. A bare call
  // still uses the normal function search and may find an attached closure.
  await submit('attach(list(lookup_factory=function() list(inherited=1)), name="source_value_test"); lookup_factory <- 1L');
  assert.equal((await inspect("lookup_factory", [], "source")).status, "source");
  assert.deepEqual(await inspect("lookup_factory", [], "source-value"), { status: "opaque" });
  assert.deepEqual(Array.from(await completeStored("(lookup_factory)()$")), []);
  await submit('rm(lookup_factory); detach("source_value_test")');
  await submit('data.frame <- 1L');
  assert.deepEqual((await completeStored('data.frame(fake=1)$')).map(item => item.label), ['fake']);
  assert.deepEqual(await inspect('data.frame', [], 'source-value'), { status: 'opaque' });
  assert.deepEqual(Array.from(await completeStored('(data.frame)(fake=1)$')), []);
  await submit('rm(data.frame)');
  await submit('assign("(", function(x) { source_counter <<- source_counter+1L; x }, .GlobalEnv)');
  assert.deepEqual(await inspect('make_data', [], 'source-value'), { status: 'suppressed', reason: 'unsafe-dispatch' });
  await submit('rm(list="("); stopifnot(source_counter == 0L)');
  for (const setup of [
    'makeActiveBinding("lookup_factory", function() { source_counter <<- source_counter+1L; function() list(wrong=1) }, .GlobalEnv)',
    'delayedAssign("lookup_factory", { source_counter <<- source_counter+1L; function() list(wrong=1) })',
  ]) {
    await submit(setup);
    assert.equal((await inspect("lookup_factory", [], "source-value")).status, "suppressed");
    assert.deepEqual(Array.from(await completeStored("(lookup_factory)()$")), []);
    await submit("stopifnot(source_counter == 0L); rm(lookup_factory)");
  }
  for (const expression of [
    "list(piped = 1) |> identity()",
    "list(piped = 1) |> identity() |> identity()",
    "list(piped = 1) |> (function(x) x)()",
  ]) {
    await submit(`make_data <- function(x = stop('default executed')) { source_counter <<- source_counter + 1L; ${expression} }`);
    assert.equal((await inspect("make_data", [], "source"))?.status, "source", expression);
    assert.deepEqual((await completeStored("make_data()$")).map(item => item.label), ["piped"], expression);
    await submit("stopifnot(source_counter == 0L)");
  }
  // Stored source projection must preserve lexical binding identity.
  for (const definition of [
    'local({ x <- list(correct = 1); function() x })',
    'local({ x <- list(correct = 1); compiler::cmpfun(function() x) })',
    'local({ x <- list(correct = 1); function(value = x) value })',
  ]) {
    await submit('captured_source <- ' + definition);
    assert.deepEqual(await inspect('captured_source', [], 'source'), { status: 'unavailable' });
    assert.deepEqual(Array.from(await completeStored('x <- list(wrong = 2)\ncaptured_source()$')), []);
    await submit('stopifnot(identical(names(captured_source()), "correct"))');
  }
  await submit('captured_source <- base::identity');
  assert.deepEqual(await inspect('captured_source', [], 'source'), { status: 'unavailable' });
  await submit('captured_source <- function() list(global = 1)');
  assert.deepEqual((await completeStored('captured_source()$')).map(item => item.label), ['global']);
  // A refused/unavailable live callable still shadows its package namesake.
  // Counters cover active bindings, promises and function bodies independently.
  await submit('shadow_hits <- 0L');
  for (const setup of [
    'data.frame <- local({ function(...) { shadow_hits <<- shadow_hits + 1L; list(actual = 1) } })',
    'data.frame <- local({ compiler::cmpfun(function(...) list(actual = 1)) })',
    'makeActiveBinding("data.frame", function() { shadow_hits <<- shadow_hits + 1L; function(...) list(actual = 1) }, .GlobalEnv)',
    'delayedAssign("data.frame", { shadow_hits <<- shadow_hits + 1L; function(...) list(actual = 1) })',
    'data.frame <- base::list',
  ]) {
    await submit(setup);
    for (const text of ['data.frame(fake = 1)$', '(data.frame(fake = 1))$fa',
      'label <- "🙂"; `data.frame`(fake = 1)$']) {
      const entries = await completeStored(text);
      assert.deepEqual(Array.from(entries), [], setup + ': ' + text);
      assert.equal(entries.staticResolved, false);
      assert.equal(entries.isIncomplete, true);
    }
    for (const text of [
      'data.frame <- function(...) list(draft = 1)\ndata.frame(fake = 1)$',
      '{ data.frame <- function(...) list(draft = 1); data.frame(fake = 1)$',
      'fresh_factory <- function(...) list(draft = 1)\ndata.frame <- fresh_factory\ndata.frame(fake = 1)$',
    ]) {
      assert.deepEqual((await completeStored(text)).map(item => item.label), ['draft'], text);
    }
    for (const text of ['function(data.frame) data.frame(fake = 1)$',
      'data.frame <- unknown_factory()\ndata.frame(fake = 1)$',
      'quote(data.frame <- function(...) list(wrong = 1)); data.frame(fake = 1)$']) {
      assert.deepEqual(Array.from(await completeStored(text)), [], text);
    }
    await submit('stopifnot(shadow_hits == 0L); rm(data.frame)');
  }
  for (const setup of ['', 'data.frame <- 1']) {
    if (setup) await submit(setup);
    assert.deepEqual((await completeStored('data.frame(inherited = 1)$')).map(item => item.label), ['inherited']);
  }
  await submit('rm(data.frame)');
  await submit("make_data <- compiler::cmpfun(function(x = stop('default executed')) list(compiled = 1))");
  assert.deepEqual((await completeStored("make_data()$")).map(item => item.label), ["compiled"]);
  await submit("make_data <- function() { local_fn <- function(x = NA_real_) list(nested = x); local_fn() }");
  assert.deepEqual((await completeStored("make_data()$")).map(item => item.label), ["nested"]);
  await submit('`make data` <- function(`odd arg` = "\\\"\\n") list(`odd field` = 1)');
  assert.deepEqual((await completeStored("`make data`()$")).map(item => item.label), ["odd field"]);
  for (const marked of [
    "`make data`()$`odd│", "`make data`()$`odd│old`",
    "`make data`()$\n  `odd│old`", "`make data`()$ # continuation\n  odd│old",
  ]) {
    const cursor = marked.indexOf("│"), text = marked.replace("│", "");
    const entries = await completeStored(text, cursor);
    assert.deepEqual(entries.map(item => item.label), ["odd field"], marked);
    const line = text.split("\n").at(-1), col = text.slice(0, cursor).split("\n").at(-1).length;
    assert.equal(line.slice(0, entries[0].replaceStart) + entries[0].insertText + line.slice(entries[0].replaceEnd ?? col),
      line.slice(0, line.indexOf("odd") - Number(line.includes("`odd"))) + "`odd field`", marked);
  }
  await submit('makeActiveBinding("active_source", function(...) stop("executed active binding"), .GlobalEnv)');
  assert.deepEqual(await inspect("active_source", [], "source"),
    { status: "suppressed", reason: "active-binding" });
  assert.deepEqual(Array.from(await completeStored("active_source()$")), []);
  assert.deepEqual(Array.from(await completeStored("((active_source()))$")), []);
  await submit('delayedAssign("deferred_source", { stop("forced promise"); function() list(secret = 1) })');
  assert.deepEqual(await inspect("deferred_source", [], "source"),
    { status: "suppressed", reason: "deferred-binding" });
  assert.deepEqual(Array.from(await completeStored("((deferred_source()))$")), []);
  await submit("not_a_closure <- list(alpha = 1)");
  assert.deepEqual(await inspect("not_a_closure", [], "source"), { status: "not-callable" });
  await submit('wide_source <- function() NULL; body(wide_source) <- as.call(c(list(as.name("list")), rep(list(1L), 5000L))); deep_source <- function() NULL; deep_expr <- quote(list(alpha = 1)); for (i in 1:80) deep_expr <- as.call(list(as.name("identity"), deep_expr)); body(deep_source) <- deep_expr');
  for (const name of ["wide_source", "deep_source"]) {
    assert.deepEqual(await inspect(name, [], "source"), { status: "unavailable" },
      "stored syntax traversal must remain bounded before it is serialized");
  }
  assert.equal((await inspect("make_data", [], "source"))?.status, "source",
    "a bounded refusal releases native state for the next request");
  await submit("rm(make_data)");
  assert.deepEqual(await inspect("make_data", [], "source"), { status: "missing" });
  assert.deepEqual(Array.from(await completeStored("make_data()$")), []);
  await sourceClient.dispose();

  // Compile against this installation of R. CI installs Rtools on Windows;
  // missing compilers or callback support fail the safety test, never skip it.
  const fixture = `member_safety${process.platform === "win32" ? ".dll" : ".so"}`;
  fs.copyFileSync(path.join(__dirname, "fixtures", "member_safety.c"), path.join(cwd, "member_safety.c"));
  fs.copyFileSync(path.join(root, "sidecar", "pty-host", "src", "runtime", "r_api_guard.c"), path.join(cwd, "r_api_guard.c"));
  execFileSync(rPath, ["CMD", "SHLIB", "-o", fixture, "member_safety.c"],
    { cwd, env, encoding: "utf8", timeout: 60000 });
  await submit(`dyn.load(${JSON.stringify(path.join(cwd, fixture).replaceAll("\\", "/"))}); native_safety <- .Call("member_safety_objects"); alt_index <- native_safety$index; native_database <- attach(native_safety$database, name = "member_safety_database", warn.conflicts = FALSE); detach("member_safety_database"); native_holder <- list(db = native_database); .Call("member_safety_reset")`);
  await submit('alt_body <- function() NULL; body(alt_body) <- substitute(list(alpha = VALUE), list(VALUE = alt_index)); alt_default <- function(x) list(alpha = 1); formals(alt_default) <- list(x = alt_index); alt_string <- function() NULL; body(alt_string) <- substitute(list(alpha = VALUE), list(VALUE = attr(native_safety$names, "names"))); .Call("member_safety_reset")');
  await submit('mixed_defaults <- function(x, choice = c("yes", "no")) NULL; formals(mixed_defaults)$x <- alt_index');
  const signatures = (await inspectTyped(".GlobalEnv", [], "workspace")).workspace.globalenv;
  assert.equal(signatures.mixed_defaults.str, 'function(`x`, `choice` = `c`("yes", "no"))');
  assert.deepEqual(await inspect("mixed_defaults", [], "source"), { status: "suppressed", reason: "unsafe-altrep" });
  for (const name of ["alt_body", "alt_default", "alt_string"]) {
    assert.deepEqual(await inspect(name, [], "source"), { status: "suppressed", reason: "unsafe-altrep" },
      "source inspection rejects embedded ALTREP before length/element callbacks");
    assert.deepEqual(await inspect(name, [], "arguments"), {
      status: 'arguments', names: name === 'alt_default' ? ['x'] : [],
    }, 'argument inspection never reads callback-bearing defaults or bodies');
  }
  for (const expression of ["native_safety$names", "native_safety$class$inner",
    "native_safety$list", "native_safety$list[[1]]", "native_safety[[alt_index]]"]) {
    assert.deepEqual(await backend.inspectMemberNames(session, parseRuntimeMemberQuery(expression)),
      { status: "suppressed", reason: "unsafe-altrep" }, expression);
  }
  for (const expression of ["native_database", "native_database$inner",
    'native_database[["inner"]]', "native_holder$db", "native_holder$db$inner"]) {
    for (const target of ["$", "[["]) {
      assert.deepEqual(await backend.inspectMemberNames(session, parseRuntimeMemberQuery(expression, target)),
        { status: "suppressed", reason: "unsafe-environment" }, expression + target);
    }
  }
  await submit('cat("NATIVE_SAFETY_COUNTS:", paste(.Call("member_safety_counts"), collapse = ","), "\\n")');
  await until(() => output.includes("NATIVE_SAFETY_COUNTS:"), "native safety counters");
  assert.match(output, /NATIVE_SAFETY_COUNTS:\s*0,0,0,0,0/,
    "inspection must not run ALTREP length/element or database exists/get/objects callbacks");
  await submit('invisible(deparse(alt_string)); cat("DEPARSE_CALLBACKS_LIVE:", any(.Call("member_safety_counts")[1:2] > 0L), "\\n")');
  assert.match(output, /DEPARSE_CALLBACKS_LIVE:\s*TRUE/,
    "the original general-deparser path would invoke callbacks in stored function syntax");
  // Positive controls prove these are live callbacks, not inert class labels.
  await submit('invisible(length(alt_index)); invisible(alt_index[[1]]); invisible(exists("inner", envir = native_database, inherits = FALSE)); invisible(get("inner", envir = native_database, inherits = FALSE)); invisible(ls(native_database)); cat("NATIVE_CALLBACKS_LIVE:", all(.Call("member_safety_counts") > 0L), "\\n")');
  await until(() => output.includes("NATIVE_CALLBACKS_LIVE:"), "native callback positive controls");
  assert.match(output, /NATIVE_CALLBACKS_LIVE:\s*TRUE/);
  // R_ToplevelExec alone catches jumps only after options(error) has run.
  // Both invalid selectors and untranslatable names must remain inert, and
  // an unexpected API error must be caught before either global error hook.
  await submit('error_hits <- 0L; global_error_hits <- 0L; options(error = function() { error_hits <<- error_hits + 1L }); globalCallingHandlers(error = function(e) { global_error_hits <<- global_error_hits + 1L }); index_obj <- list(inner = list(alpha = 1)); null_index <- NULL; function_index <- function() 1; environment_index <- new.env(); symbol_index <- quote(inner); call_index <- quote(f(x)); bytes_name <- rawToChar(as.raw(255)); Encoding(bytes_name) <- "bytes"; bytes_obj <- setNames(list(1, 2), c(bytes_name, "safe"))');
  output = "";
  for (const name of ["null_index", "function_index", "environment_index", "symbol_index", "call_index"]) {
    assert.deepEqual(await inspect("index_obj", [{ kind: "variable-index", name }]), available([]), name);
  }
  assert.deepEqual(await inspect("bytes_obj"), available(["safe"]));
  await submit('cat("ERROR_GUARD:", .Call("member_safety_error_guard"), error_hits, global_error_hits, "\\n")');
  assert.match(output, /ERROR_GUARD:\s*TRUE\s+0\s+0/);
  assert.doesNotMatch(output, /Error:|native guard test error|LENGTH or similar|translating strings/);
  await submit('stop("error hook positive control")');
  await submit('cat("ERROR_HOOKS_LIVE:", error_hits, global_error_hits, "\\n"); options(error = NULL); globalCallingHandlers(NULL)');
  assert.match(output, /ERROR_HOOKS_LIVE:\s*1\s+1/);
  await submit('obj <- list(inner = list(alpha = 1, beta = 2), df = data.frame("a b" = 1, check.names = FALSE))');
  assert.deepEqual(await inspect("obj", [{ kind: "field", name: "inner" }]), available(["alpha", "beta"]));
  assert.deepEqual(await inspect("obj", [{ kind: "index", index: 2 }]), available(["a b"]));
  const frameBracket = await inspectTyped("obj", [{ kind: "field", name: "df" }], "[");
  assert.equal(frameBracket.status, "available");
  assert.equal(frameBracket.bracketKind, "data.frame");
  assert.deepEqual(frameBracket.names, ["a b"]);
  assert.deepEqual(await inspect("obj", [{ kind: "field", name: "missing" }]), available([]));
  await submit('missing_names <- setNames(list(list(wrong = 1), list(right = 2), list(child = 3)), c(NA_character_, "NA", "inner")); missing_index <- NA_character_; literal_index <- "NA"; stopifnot(identical(names(missing_names[["NA"]]), "right"), is.null(missing_names[[missing_index]]), identical(names(missing_names$inn), "child"))');
  assert.deepEqual(await inspect("missing_names"), available(["NA", "inner"]));
  for (const step of [{ kind: "named-index", name: "NA" }, { kind: "field", name: "NA" },
    { kind: "variable-index", name: "literal_index" }]) {
    assert.deepEqual(await inspect("missing_names", [step]), available(["right"]));
  }
  for (const kind of ["variable-index", "variable-slice"]) {
    assert.deepEqual(await inspect("missing_names", [{ kind, name: "missing_index" }]), available([]));
  }
  assert.deepEqual(await inspect("missing_names", [{ kind: "field", name: "inn" }]), available(["child"]));
  assert.deepEqual(await inspect("missing_names", [{ kind: "slice-index", index: 1 }]), available([]));
  // Lossy UTF-8 replacement would alias an undecodable R name to a real U+FFFD
  // member and inspect the wrong value. Keep exact identities across listing,
  // literal selectors, stored selectors, slices and the frontend merge.
  await submit('invalid_utf8 <- rawToChar(as.raw(255)); Encoding(invalid_utf8) <- "UTF-8"; replacement_name <- "\\uFFFD"; encoding_names <- setNames(list(list(wrong = 1), list(right = 2)), c(invalid_utf8, replacement_name)); encoding_only_invalid <- setNames(list(1), invalid_utf8); encoding_valid <- setNames(list(list(right = 2)), replacement_name); stopifnot(identical(names(encoding_names[[replacement_name]]), "right")); cat("ENCODING_IDENTITY_VERIFIED\\n")');
  assert.match(output, /ENCODING_IDENTITY_VERIFIED/);
  assert.deepEqual(await inspect("encoding_only_invalid"), available([]));
  assert.deepEqual(await inspect("encoding_names"), available(["\uFFFD"]));
  for (const step of [{ kind: "field", name: "\uFFFD" },
    { kind: "named-index", name: "\uFFFD" }, { kind: "variable-index", name: "replacement_name" }]) {
    assert.deepEqual(await inspect("encoding_names", [step]), available(["right"]));
  }
  for (const kind of ["variable-index", "variable-slice"]) {
    assert.deepEqual(await inspect("encoding_valid", [{ kind, name: "invalid_utf8" }]), available([]),
      "undecodable selectors must not alias a valid member");
  }
  assert.deepEqual(await inspect("encoding_names", [{ kind: "slice-index", index: 1 }]), available([]));
  assert.deepEqual(await inspect("encoding_names", [{ kind: "slice-name", name: "\uFFFD" },
    { kind: "index", index: 1 }]), available(["right"]));
  for (const input of ['encoding_names[["\uFFFD"]]$', 'encoding_names$`\uFFFD`$',
    'encoding_names[replacement_name][[1]]$']) {
    const entries = await completion.collectCompletionEntries(
      completion.getCompletionContext(input, input.length), undefined, undefined, undefined, [], [], undefined,
      (receiver, target) => backend.inspectMemberNames(session, parseRuntimeMemberQuery(receiver, target)));
    assert.deepEqual(entries.map(entry => entry.insertText), ["right"], input);
  }
  // Read globals and fields independently from the running console. A
  // missing field name must not conceal the literal NA name or the index.
  await submit('x <- setNames(list(list(wrong = 1), list(right = 2)), c(NA_character_, "NA")); literal_idx <- NA_character_; x$stale <- 1');
  const snapshot = await backend.inspectMemberNames(session, { root: '.GlobalEnv', steps: [], target: 'workspace' });
  assert.equal(snapshot.workspace.globalenv.literal_idx.type, 'character');
  await submit("x$stale <- NULL");
  let currentPick;
  const { RTermLang } = loadSource("src/Terminal/rTerminal/lang.ts", {
    vscode: {
      Position: class { constructor(line, character) { Object.assign(this, { line, character }); } },
      CompletionItemKind: { Field: 4, Property: 9, Variable: 5, Function: 2, Text: 0 },
      QuickPickItemKind: { Separator: -1 },
      window: { createQuickPick: () => currentPick },
    },
    "../../Language/consoleLspClient": { ConsoleLspClient: class {} },
    "../../Language/consoleLspClient/virtualRDocument": { VirtualRDocument: class {} },
  });
  for (const inline of [true, false]) {
    for (const [text, expected] of [
      ["x$", ["`NA`"]], ["x[[literal_id", ["literal_idx"]], ["x[[literal_idx", ["literal_idx"]],
      ['x[["NA"]]$', ["right"]], ["x[[literal_idx]]$", []],
    ]) {
      let items = [], selected, hide, accept;
      currentPick = { items: [], value: "", activeItems: [], selectedItems: [],
        onDidChangeValue() {}, onDidAccept(fn) { accept = fn; }, onDidHide(fn) { hide = fn; },
        show() {}, hide() { hide?.(); }, dispose() {} };
      const requests = [];
      const lang = new RTermLang({ extensionPath: root, rPath, env,
        getStaticAnalysisEnabled: () => false,
        requestRuntimeMemberCompletions: (receiver, target) => {
          const request = backend.inspectMemberNames(session, parseRuntimeMemberQuery(receiver, target));
          requests.push(request);
          return request;
        } });
      lang.getCompletionProvider = async () => undefined;
      lang.getOrOpenCompletionDocument = async () => undefined;
      const input = { text, currentLine: text, cursorCol: text.length,
        cursorRow: 0, lines: [text], textBeforeCursor: text };
      lang.updateSessionData(snapshot.workspace);
      const showing = lang.handleAutocomplete({ input, force: true,
        getCurrentInput: () => input,
        applyCompletion(item) { selected = item; },
        ...(inline ? { onInlineEntries(next) { items = next; } } : {}) });
      try {
        await until(() => requests.length > 0, "native UI request: " + text);
        await Promise.all(requests);
        await new Promise(resolve => setImmediate(resolve));
        if (!inline) items = currentPick.items;
        const picks = items.filter(item => "insertText" in item);
        assert.deepEqual(picks.map(item => item.insertText), expected,
          `${inline ? "inline" : "Quick Pick"}: ${text}`);
        if (!inline && picks.length) {
          currentPick.selectedItems = [picks[0]];
          accept();
          await showing;
          assert.equal(selected.insertText, expected[0]);
          assert.equal(selected.snapshotInput, text);
        }
      } finally {
        if (!inline) currentPick.hide();
        await showing;
        lang.cancelCompletion();
      }
    }
  }
  await submit('obj$inner <- list(changed = TRUE)');
  assert.deepEqual(await inspect("obj", [{ kind: "field", name: "inner" }]), available(["changed"]));

  await submit('hits <- 0L; makeActiveBinding("active_root", function() { hits <<- hits + 1L; list(inner = list(secret = 1)) }, .GlobalEnv); classed <- structure(list(inner = list(secret = 2)), class = "custom"); `$.custom` <- function(x, name) { hits <<- hits + 1L; x[[name]] }; delayedAssign("lazy_root", { hits <<- hits + 1L; list(inner = list(secret = 3)) })');
  for (const [root, expected] of [
    ["active_root", "active-binding"],
    ["classed", "unsafe-dispatch"],
    ["lazy_root", "deferred-binding"],
  ]) {
    const query = { root, steps: [{ kind: "field", name: "inner" }], target: "$" };
    assert.deepEqual(await backend.inspectMemberNames(session, query),
      { status: "suppressed", reason: expected }, root);
    assert.deepEqual(await inspect(root, query.steps),
      { status: "suppressed", reason: expected }, root);
  }
  output = "";
  await submit('plain <- list(inner = list(alpha = 1), empty = list(), scalar = 1); named <- c(alpha = 10, beta = 20); idx <- 1L; nm <- "inner"; env <- new.env(parent = emptyenv()); env$inner <- list(value = TRUE); env$empty <- list(); s4name <- "CompletionInspect"; methods::setClass(s4name, slots = c(inner = "list"), where = .GlobalEnv); s4 <- methods::new(s4name, inner = list(slot_value = TRUE)); cat("S4_CONSTRUCTED:", exists("s4", envir = .GlobalEnv, inherits = FALSE), "\\n")');
  await until(() => output.includes("S4_CONSTRUCTED:"), "R fixture construction");
  assert.match(output, /S4_CONSTRUCTED:\s*TRUE/, "S4 creation must finish before inspection");
  assert.deepEqual(await inspect("plain", [{ kind: "field", name: "inner" }]), available(["alpha"]));
  assert.deepEqual(await inspect("plain", [{ kind: "named-index", name: "inner" }]), available(["alpha"]));
  await submit('partial <- list(inner = list(alpha = 1)); partial_pair <- as.pairlist(partial); partial_frame <- structure(partial, class = "data.frame", row.names = 1L); ambiguous <- list(inner = list(alpha = 1), innate = list(beta = 2)); exact_first <- list(inner = list(alpha = 1), inn = list(exact = 2)); duplicate_partial <- structure(list(list(alpha = 1), list(beta = 2)), names = c("inner", "inner")); stopifnot(identical(names(partial$inn), "alpha"), identical(names(partial_pair$inn), "alpha"), identical(names(partial_frame$inn), "alpha"), is.null(ambiguous$inn), is.null(duplicate_partial$inn), identical(names(exact_first$inn), "exact")); cat("PARTIAL_MATCH_READY\\n")');
  assert.match(output, /PARTIAL_MATCH_READY/);
  for (const root of ["partial", "partial_pair", "partial_frame"]) {
    assert.deepEqual(await inspect(root, [{ kind: "field", name: "inn" }]), available(["alpha"]), root);
    assert.deepEqual(await inspect(root, [{ kind: "named-index", name: "inn" }]), available([]), root);
  }
  assert.deepEqual(await inspect("partial", [{ kind: "slice-index", index: 1 },
    { kind: "field", name: "inn" }]), available(["alpha"]));
  assert.deepEqual(await inspect("partial", [{ kind: "slice-index", index: 1 },
    { kind: "named-index", name: "inn" }]), available([]));
  assert.deepEqual(await inspect("exact_first", [{ kind: "field", name: "inn" }]), available(["exact"]));
  for (const root of ["ambiguous", "duplicate_partial"]) {
    assert.deepEqual(await inspect(root, [{ kind: "field", name: "inn" }]), available([]), root);
  }
  assert.deepEqual(await inspect("plain", [{ kind: "variable-index", name: "nm" }]), available(["alpha"]));
  assert.deepEqual(await inspect("plain", [{ kind: "variable-index", name: "idx" }]), available(["alpha"]));
  assert.deepEqual(await inspect("plain", [{ kind: "slice-index", index: 1 }]), available(["inner"]));
  assert.deepEqual(await inspect("plain", [{ kind: "field", name: "empty" }]), available([]));
  assert.deepEqual(await inspect("plain", [{ kind: "field", name: "scalar" }]), available([]));
  assert.deepEqual(await inspect("plain", [{ kind: "field", name: "scalar" },
    { kind: "field", name: "further" }]), available([]));
  assert.deepEqual(await inspect("plain", [{ kind: "field", name: "missing" }]), available([]));
  assert.deepEqual(await inspect("named", [], "$"), available([]));
  assert.deepEqual(await inspect("named", [], "[["), available(["alpha", "beta"]));
  assert.deepEqual(await inspect("named", [{ kind: "slice-index", index: 1 }], "$"), available([]));
  output = "";
  await submit('duplicate <- structure(list(1, 2), names = c("same", "same")); cat("DUPLICATE_READY\\n")');
  await until(() => output.includes("DUPLICATE_READY"), "duplicated-name fixture ready");
  assert.deepEqual(await inspect("duplicate", [], "$"), available(["same"]));
  assert.deepEqual(await inspect("duplicate", [{ kind: "slice-index", index: 2 }]), available(["same"]));
  assert.deepEqual((await inspect("env", [], "$")).names.sort(), ["empty", "inner"]);
  const envBracket = await inspectTyped("env", [], "[[");
  assert.equal(envBracket.status, "available");
  assert.deepEqual([...envBracket.names].sort(), ["empty", "inner"]);
  assert.deepEqual(await inspect("env", [{ kind: "field", name: "inner" }]), available(["value"]));
  assert.deepEqual(await inspect("env", [{ kind: "field", name: "inn" }]), available([]),
    "environment access never partially matches bindings");
  assert.deepEqual(await inspect("env", [{ kind: "named-index", name: "inner" }]), available(["value"]));
  assert.deepEqual(await inspect("env", [{ kind: "field", name: "empty" }]), available([]));
  await submit('dispatch_hits <- 0L; custom_env <- new.env(parent = emptyenv()); custom_env$inner <- list(storage = 1); class(custom_env) <- c("child_env", "completion_custom_env")');
  const fieldStep = [{ kind: "field", name: "inner" }];
  const indexStep = [{ kind: "named-index", name: "inner" }];
  const unsafeDispatch = { status: "suppressed", reason: "unsafe-dispatch" };
  // A class alone is not a reason to disable ordinary environment/R6 access.
  assert.deepEqual(await inspect("custom_env", fieldStep), available(["storage"]));
  assert.deepEqual(await inspect("custom_env", indexStep), available(["storage"]));
  await submit('`$.completion_custom_env` <- function(x, name) { dispatch_hits <<- dispatch_hits + 1L; list(actual = 2) }; registerS3method("[[", "completion_custom_env", function(x, ...) { dispatch_hits <<- dispatch_hits + 1L; list(actual_index = 3) }, envir = asNamespace("base"))');
  assert.deepEqual(await inspect("custom_env", fieldStep), unsafeDispatch);
  assert.deepEqual(await inspect("custom_env", indexStep), unsafeDispatch);
  await submit('assign("callable", function() NULL, envir = custom_env)');
  const customEnvNames = await inspectTyped("custom_env");
  assert.equal(customEnvNames.status, "available");
  assert.equal(customEnvNames.kinds[customEnvNames.names.indexOf("callable")], 0,
    "custom accessors cannot promise the callable kind of a stored binding");
  await submit('stopifnot(dispatch_hits == 0L, identical(names(custom_env$inner), "actual"), identical(names(custom_env[["inner"]]), "actual_index"), dispatch_hits == 2L); dispatch_hits <- 0L; rm("$.completion_custom_env"); rm(list = "[[.completion_custom_env", envir = get(".__S3MethodsTable__.", asNamespace("base"))); cat("ENV_DISPATCH_VERIFIED\\n")');
  assert.match(output, /ENV_DISPATCH_VERIFIED/);
  await submit('attach(setNames(list(function(x, name) { dispatch_hits <<- dispatch_hits + 1L; list(attached = 1) }), "$.completion_custom_env"), name = "completion_method_fixture")');
  assert.deepEqual(await inspect("custom_env", fieldStep), unsafeDispatch);
  assert.deepEqual(await inspect("custom_env", indexStep), available(["storage"]));
  await submit('detach("completion_method_fixture"); delayedAssign("$.completion_custom_env", { dispatch_hits <<- dispatch_hits + 1L; function(x, name) NULL })');
  assert.deepEqual(await inspect("custom_env", fieldStep), unsafeDispatch);
  await submit('rm("$.completion_custom_env"); makeActiveBinding("$.completion_custom_env", function() { dispatch_hits <<- dispatch_hits + 1L; function(x, name) NULL }, .GlobalEnv)');
  assert.deepEqual(await inspect("custom_env", fieldStep), unsafeDispatch);
  await submit('rm("$.completion_custom_env"); `$.default` <- function(x, name) { dispatch_hits <<- dispatch_hits + 1L; list(default = 1) }');
  assert.deepEqual(await inspect("custom_env", fieldStep), unsafeDispatch);
  await submit('rm("$.default"); stopifnot(dispatch_hits == 0L); cat("ENV_METHODS_NOT_FORCED\\n")');
  assert.match(output, /ENV_METHODS_NOT_FORCED/);
  assert.deepEqual(await inspect("custom_env", fieldStep), available(["storage"]));
  output = "";
  await submit('cat("S4_READY:", exists("s4", envir = .GlobalEnv, inherits = FALSE), if (exists("s4", envir = .GlobalEnv, inherits = FALSE)) isS4(s4) else FALSE, if (exists("s4", envir = .GlobalEnv, inherits = FALSE)) paste(names(attributes(s4)), collapse = ",") else "", "\\n")');
  await until(() => output.includes("S4_READY:"), "S4 fixture state");
  assert.match(output, /S4_READY:\s*TRUE\s+TRUE/, "S4 object must exist before native inspection");
  assert.deepEqual(await inspect("s4", [], "@"), available(["inner"]), output);
  assert.deepEqual(await inspect("s4", [{ kind: "slot", name: "inner" }]), available(["slot_value"]));
  await submit('methods::setClass("CompletionNumeric", contains = "numeric", slots = c(inner = "list")); s4data <- methods::new("CompletionNumeric", 1:3, inner = list(child = 1)); cat("DATA_SLOTS:", paste(methods::slotNames(s4data), collapse = ","), "\\n")');
  assert.match(output, /DATA_SLOTS:\s*\.Data,inner/);
  await submit('attr(s4data, "extra") <- TRUE');
  assert.deepEqual(await inspect("s4data", [], "@"), available([".Data", "inner"]));
  const s4input = "s4data@";
  const s4entries = await completion.collectCompletionEntries(
    completion.getCompletionContext(s4input, s4input.length), undefined, undefined,
    (await inspectTyped(".GlobalEnv", [], "workspace")).workspace, [], [], undefined,
    (expression, target) => backend.inspectMemberNames(session, parseRuntimeMemberQuery(expression, target)));
  assert.deepEqual(s4entries.map(entry => entry.label), [".Data", "inner"]);
  await submit('methods::setClass("CompletionDotSlot", slots = c(.hidden = "list"), where = .GlobalEnv); s4dot <- methods::new("CompletionDotSlot", .hidden = list(child = TRUE))');
  assert.deepEqual(await inspect("s4dot", [], "@"), available([".hidden"]));
  assert.deepEqual(await inspect("s4dot", [{ kind: "slot", name: ".hidden" }]),
    available(["child"]));
  await submit('makeActiveBinding("active_child", function() { hits <<- hits + 1L; list(secret = 1) }, env); delayedAssign("pending_idx", { hits <<- hits + 1L; 1L })');
  assert.deepEqual((await inspect("env", [], "$")).names.sort(), ["active_child", "empty", "inner"]);
  assert.deepEqual(await inspect("env", [{ kind: "field", name: "active_child" }]),
    { status: "suppressed", reason: "active-binding" });
  const envBracketActive = await inspectTyped("env", [], "[[");
  assert.equal(envBracketActive.status, "available");
  assert.equal(envBracketActive.kinds[envBracketActive.names.indexOf("active_child")], 2);
  assert.deepEqual(await inspect("env", [{ kind: "named-index", name: "active_child" }]),
    { status: "suppressed", reason: "active-binding" });
  assert.deepEqual(await inspect("plain", [{ kind: "variable-index", name: "pending_idx" }]),
    { status: "suppressed", reason: "deferred-binding" });
  await submit('R6Foo <- R6::R6Class("R6Foo", public = list(inner = list(item = 1), method = function() stop("must not call")), active = list(active = function(value) { hits <<- hits + 1L; 1L })); r6 <- R6Foo$new()');
  assert.equal(backend.hasCapability(session, "function-arguments"), true);
  const argumentsFor = expression => backend.inspectMemberNames(session, parseRuntimeMemberQuery(expression, "arguments"));
  const { client: methodClient } = require("./helpers/console-lsp.cjs").createConsoleLsp(t, {
    requestRuntimeFunctionArguments: argumentsFor,
  });
  await submit('argument_hits <- 0L; MethodParent <- R6::R6Class("MethodParent", public = list(levels = function(cols = { argument_hits <<- argument_hits + 1L; NULL }) { argument_hits <<- argument_hits + 1L; NULL })); MethodChild <- R6::R6Class("MethodChild", inherit = MethodParent); task <- MethodChild$new(); methods_obj <- new.env(parent = emptyenv()); methods_obj$method <- function(first, second = { argument_hits <<- argument_hits + 1L; NULL }, ..., after_dots = NULL) { argument_hits <<- argument_hits + 1L }; methods_obj$zero <- function() { argument_hits <<- argument_hits + 1L }; methods_obj$scalar <- 1; makeActiveBinding("active_method", function() { argument_hits <<- argument_hits + 1L; function(active_arg) NULL }, methods_obj); delayedAssign("lazy_method", { argument_hits <<- argument_hits + 1L; function(lazy_arg) NULL }, assign.env = methods_obj)');
  assert.deepEqual(await argumentsFor('task$levels'), { status: 'arguments', names: ['cols'] });
  assert.deepEqual(await argumentsFor('methods_obj$method'), { status: 'arguments', names: ['first', 'second', '...', 'after_dots'] });
  assert.deepEqual(await argumentsFor('methods_obj$zero'), { status: 'arguments', names: [] });
  await submit('method_holder <- list(inner = methods_obj); method_index <- "inner"; quoted_method <- list(method = function(`a b`, `中文`, ...) stop("must not call")); too_many_args <- function() NULL; formals(too_many_args) <- as.pairlist(setNames(rep(list(NULL), 129L), paste0("arg", seq_len(129L))))');
  for (const expression of ['method_holder$inner$method', 'method_holder[["inner"]]$method',
    'method_holder[[method_index]]$method', 'method_holder[1][[1]]$method']) {
    assert.deepEqual(await argumentsFor(expression), { status: 'arguments', names: ['first', 'second', '...', 'after_dots'] }, expression);
  }
  assert.deepEqual(await argumentsFor('quoted_method$method'), { status: 'arguments', names: ['a b', '中文', '...'] });
  assert.deepEqual(await argumentsFor('too_many_args'), { status: 'opaque' });
  for (const expression of ['methods_obj$scalar', 'methods_obj$absent', 'methods_obj$absent$method']) {
    assert.deepEqual(await argumentsFor(expression), { status: 'opaque' }, expression);
  }
  assert.deepEqual(await argumentsFor('methods_obj$active_method'), { status: 'suppressed', reason: 'active-binding' });
  assert.deepEqual(await argumentsFor('methods_obj$lazy_method'), { status: 'suppressed', reason: 'deferred-binding' });
  await submit('class(methods_obj) <- "unsafe_method_container"; `$.unsafe_method_container` <- function(x, name) { argument_hits <<- argument_hits + 1L; function(wrong) NULL }');
  assert.deepEqual(await argumentsFor('methods_obj$method'), { status: 'suppressed', reason: 'unsafe-dispatch' });
  await submit('rm("$.unsafe_method_container"); class(methods_obj) <- NULL');
  const completeArguments = async text => {
    const lines = text.split('\n'), line = lines.at(-1);
    const context = completion.getCompletionContext(line, line.length, text);
    return completion.collectCompletionEntries(context, {
      getText: () => text, uri: methodClient.inputDocument.uri,
    }, { line: lines.length - 1, character: line.length }, undefined, lines.slice(0, -1), [], methodClient);
  };
  await submit('plain_callable <- function(x, cols = { argument_hits <<- argument_hits + 1L }) stop("must not call"); decorated_callable <- structure(plain_callable, class = "completion_callable"); str.completion_callable <- function(...) { argument_hits <<- argument_hits + 1L; cat("custom display") }; methods::setGeneric("completion_generic4", function(x, cols = NULL) methods::standardGeneric("completion_generic4")); GenericClass7 <- S7::new_class("GenericClass7"); generic_obj7 <- GenericClass7(); completion_generic7 <- S7::new_generic("completion_generic7", "x", function(x, cols = NULL) S7::S7_dispatch()); S7::method(completion_generic7, GenericClass7) <- function(x, cols = NULL) stop("must not call"); delayedAssign("deferred_callable", { argument_hits <<- argument_hits + 1L; function(cols) NULL }); makeActiveBinding("lm", function() { argument_hits <<- argument_hits + 1L; function(secret) NULL }, .GlobalEnv)');
  methodClient.setRuntimeSignatures({ decorated_callable: '<custom display>',
    completion_generic7: '<S7_generic> function (x, cols = NULL)\n @ name: chr "completion_generic7"' });
  for (const staticAnalysis of [true, false]) {
    methodClient.setStaticAnalysis(staticAnalysis);
    for (const name of ['plain_callable', 'decorated_callable', 'completion_generic4', 'completion_generic7']) {
      assert.deepEqual(await argumentsFor(name), { status: 'arguments', names: ['x', 'cols'] });
      assert.deepEqual((await completeArguments(name + '(1, ')).filter(entry => entry.role === 'argument')
        .map(entry => entry.label), ['cols'], name);
    }
    for (const text of ['lm(', 'deferred_callable(']) {
      assert.deepEqual((await completeArguments(text)).filter(entry => entry.role === 'argument'), [], text);
    }
  }
  methodClient.setStaticAnalysis(true);
  const draft = 'lm <- function(local_arg) NULL\nlm(';
  const draftResult = await methodClient.provideCompletionItems({ getText: () => draft,
    uri: methodClient.inputDocument.uri }, { line: 1, character: 3 });
  assert.equal(draftResult.rConsoleArgumentSuppressionReason, undefined,
    'a refused older binding does not describe a new source definition');
  assert.deepEqual((await completeArguments(draft)).filter(entry => entry.role === 'argument')
    .map(entry => entry.label), ['local_arg']);
  await submit('rm(lm); stopifnot(argument_hits == 0L)');
  for (const text of ['decorated_callable <- unknown_factory()\ndecorated_callable(',
    '{ decorated_callable <- unknown_factory(); decorated_callable(',
    'function(decorated_callable) decorated_callable(']) {
    assert.deepEqual((await completeArguments(text)).filter(entry => entry.role === 'argument'), [], text);
  }
  for (const [text, expected] of [
    ['task$levels(', ['cols']], ['task$levels(co', ['cols']], ['task$levels(cols = NULL, ', []],
    ['task$levels(NULL, ', []], ['methods_obj$zero(', []],
    ['methods_obj$method(first = 1, ', ['second', '...', 'after_dots']],
    ['methods_obj$method(1, sec = 2, ', ['...', 'after_dots']],
    ['task <- list(levels = function(source_arg) NULL)\ntask$levels(', ['source_arg']],
    ['task <- unknown_factory()\ntask$levels(', []],
    ['task = unknown_factory()\ntask$levels(', []],
    ['unknown_factory() -> task\ntask$levels(', []],
    ['{ task <- unknown_factory(); task$levels(', []],
    ['task$levels <- unknown_factory()\ntask$levels(', []],
    ['f <- function(task) task$levels(', []],
    ['methods_obj$active_method(', []], ['methods_obj$lazy_method(', []],
    ['methods_obj <- list(active_method = function(source_arg) NULL)\nmethods_obj$active_method(', ['source_arg']],
    ['quoted_method$method(', ['`a b`', '中文', '...']],
  ]) {
    const entries = await completeArguments(text);
    assert.deepEqual(entries.filter(entry => entry.role === 'argument').map(entry => entry.label), expected, text);
  }
  for (const staticAnalysis of [false, true]) {
    methodClient.setStaticAnalysis(staticAnalysis);
    assert.deepEqual((await completeArguments('task$levels(')).map(entry => entry.insertText), ['cols = ']);
    const refused = await completeArguments('methods_obj$active_method(');
    assert.equal(refused.argumentsResolved, false);
    assert.equal(refused.argumentSuppressionReason, 'active-binding');
    assert.deepEqual((await completeArguments('task <- unknown_factory()\ntask$levels('))
      .filter(entry => entry.role === 'argument').map(entry => entry.label), staticAnalysis ? [] : ['cols']);
  }
  await submit('methods_obj$method <- function(replaced) stop("must not call"); stopifnot(argument_hits == 0L); cat("ARGUMENTS_NOT_EVALUATED\\n")');
  assert.match(output, /ARGUMENTS_NOT_EVALUATED/);
  assert.deepEqual((await completeArguments('methods_obj$method(')).map(entry => entry.label), ['replaced']);
  await submit('if (requireNamespace("mlr3", quietly=TRUE)) { task <- mlr3::tsk("iris"); cat("MLR3_METHOD_READY\\n") }');
  if (output.includes('MLR3_METHOD_READY')) {
    assert.deepEqual(await argumentsFor('task$levels'), { status: 'arguments', names: ['cols'] });
    assert.deepEqual((await completeArguments('task$levels(')).map(entry => entry.label), ['cols']);
  }
  await methodClient.dispose();
  const r6names = await inspect("r6", [], "$");
  assert.equal(r6names.status, "available");
  for (const name of ["inner", "method", "active"]) assert.ok(r6names.names.includes(name));
  assert.deepEqual(await inspect("r6", [{ kind: "field", name: "inner" }]), available(["item"]));
  assert.deepEqual(await inspect("r6", [{ kind: "field", name: "active" }]),
    { status: "suppressed", reason: "active-binding" });
  assert.deepEqual(await inspect("r6", [{ kind: "field", name: "method" }]), available([]));
  assert.deepEqual(await inspect("classed", [], "$"), available(["inner"]));
  await submit('virtual_hits <- 0L; virtual_obj <- structure(list(storage = 1), class = "completion_virtual"); .DollarNames.completion_virtual <- function(x, pattern) { virtual_hits <<- virtual_hits + 1L; "public" }; `$.completion_virtual` <- function(x, name) { stop("must not execute") }; stopifnot(identical(utils::.DollarNames(virtual_obj), "public")); virtual_hits <- 0L');
  const virtualInput = "virtual_obj$";
  const virtualEntries = await completion.collectCompletionEntries(
    completion.getCompletionContext(virtualInput, virtualInput.length), undefined, undefined,
    (await inspectTyped(".GlobalEnv", [], "workspace")).workspace,
    [], [], undefined, (expression, target) =>
      backend.inspectMemberNames(session, parseRuntimeMemberQuery(expression, target)));
  assert.deepEqual(virtualEntries.map(entry => entry.label), ["storage"]);
  await submit('cat("VIRTUAL_HITS:", virtual_hits, "\\n")');
  assert.match(output, /VIRTUAL_HITS:\s*0/);
  await submit('typed <- list(method = function() { hits <<- hits + 1L }, value = list(child = 1), constant = TRUE); env$method <- function() { hits <<- hits + 1L }; env$pending <- 1L; s4function <- "CompletionInspectFunction"; methods::setClass(s4function, slots = c(method = "function", value = "numeric")); sf <- methods::new(s4function, method = function() { hits <<- hits + 1L }, value = 1)');
  const classify = result => Object.fromEntries(result.names.map((name, index) => [name, result.kinds[index]]));
  const listMembers = await inspectTyped("typed");
  assert.equal(listMembers.status, "available");
  assert.equal(classify(listMembers).method, 1);
  assert.equal(classify(listMembers).value, 0);
  assert.equal(classify(listMembers).constant, 0);
  const envMembers = await inspectTyped("env");
  assert.equal(envMembers.status, "available");
  assert.equal(classify(envMembers).method, 1);
  assert.equal(classify(envMembers).active_child, 2);
  assert.equal(classify(envMembers).inner, 0);
  const r6Members = await inspectTyped("r6");
  assert.equal(r6Members.status, "available");
  assert.equal(classify(r6Members).method, 1);
  assert.equal(classify(r6Members).active, 2);
  assert.equal(classify(r6Members).inner, 0);
  const slotMembers = await inspectTyped("sf", [], "@");
  assert.equal(slotMembers.status, "available");
  assert.equal(classify(slotMembers).method, 1);
  assert.equal(classify(slotMembers).value, 0);
  assert.deepEqual(await argumentsFor('sf@method'), { status: 'arguments', names: [] });
  await submit('delayedAssign("pending_member", { hits <<- hits + 1L; function() NULL }, assign.env = env)');
  const deferredMembers = await inspectTyped("env");
  assert.equal(classify(deferredMembers).pending_member, 3);
  // A nested promise must be suppressed without running its initializer.
  await submit('delayedAssign("lazy", { hits <<- hits + 1L; list(inner = 42) }, assign.env = env)');
  assert.deepEqual(await inspect("env", [{ kind: "field", name: "lazy" }]),
    { status: "suppressed", reason: "deferred-binding" });
  assert.deepEqual(await inspect("env", [{ kind: "named-index", name: "lazy" }]),
    { status: "suppressed", reason: "deferred-binding" });
  // Test the native response and frontend logging together for the exact
  // nested delayed-value scenario that previously produced no log.
  const logLines = [];
  const { logConsoleCompletionDecision } = loadSource("src/Language/completion/diagnostics/outputChannel.ts", {
    vscode: { window: { createOutputChannel: () => ({
      appendLine: line => logLines.push(line), dispose() {},
    }) } },
  });
  const nestedInput = "env$lazy$";
  const nested = completion.getCompletionContext(nestedInput, nestedInput.length);
  assert.equal(nested?.objectName, "env$lazy");
  const entries = await completion.collectCompletionEntries(nested, undefined, undefined,
    undefined, [], [], undefined, async (expression, operator) => {
      const query = parseRuntimeMemberQuery(expression, operator);
      assert.deepEqual(query, { root: "env",
        steps: [{ kind: "field", name: "lazy" }], target: "$" });
      const result = await backend.inspectMemberNames(session, query);
      if (result.status === "suppressed") {
        logConsoleCompletionDecision({ kind: "Suppressed", reason: result.reason },
          expression + operator);
      }
      return result;
    });
  assert.deepEqual(entries, []);
  assert.equal(logLines.length, 1, "native suppression must be visible in completion diagnostics");
  assert.match(logLines[0], /Request completion could evaluate a deferred value/);
  assert.match(logLines[0], /Inspection stopped without evaluating it/);

  // Exercise the R-owned names vector across repeated allocations and GC.
  // The enumeration result must be protected inside its C callback before
  // control returns to Rust (the next R API call is too late).
  await submit('gc_env <- new.env(parent = emptyenv()); for (i in seq_len(200L)) assign(sprintf("entry_%03d", i), i, envir = gc_env)');
  for (let iteration = 0; iteration < 12; iteration++) {
    const result = await inspect("gc_env");
    assert.equal(result?.status, "available");
    assert.equal(result.names.length, 200);
    assert.ok(result.names.includes("entry_001"));
    assert.ok(result.names.includes("entry_200"));
    if (iteration % 4 === 3) await submit('invisible(gc())');
  }
  await submit('gc_env_limit <- new.env(parent = emptyenv()); for (i in seq_len(1001L)) assign(paste0("member", i), i, envir = gc_env_limit)');
  assert.deepEqual(await inspect("gc_env_limit"), { status: "unavailable" },
    "avoid sorting more environment names than the protocol can return");

  // Bound native work before allocating names for large environments and
  // before traversing long, mostly unnamed pairlists.
  await submit('large_env <- new.env(hash = TRUE, size = 8192L); for (i in seq_len(4200L)) assign(paste0("entry", i), i, envir = large_env); large_pair <- as.pairlist(setNames(rep(list(1L), 4200L), c(rep("", 4199L), "late"))); cat("LARGE_READY\\n")');
  await until(() => output.includes("LARGE_READY"), "large-object fixtures ready");
  assert.deepEqual(await inspect("large_env"), { status: "unavailable" });
  assert.deepEqual(await inspect("large_pair"), { status: "unavailable" });
  assert.deepEqual(await inspect("large_pair", [{ kind: "field", name: "late" }]), { status: "unavailable" });
  await submit('partial_limit <- setNames(rep(list(list(alpha = 1)), 4097L), c("inner", rep("unrelated", 4095L), "innate")); partial_unknown <- setNames(list(list(alpha = 1), list(beta = 2)), c("inner", bytes_name))');
  for (const root of ["partial_limit", "partial_unknown"]) {
    assert.deepEqual(await inspect(root, [{ kind: "field", name: "inn" }]), { status: "unavailable" },
      "do not claim a unique partial match when not every name can be checked");
    assert.deepEqual(await inspect(root, [{ kind: "field", name: "inner" }]), available(["alpha"]),
      "an exact match does not require checking later names");
  }
  await submit('wide_limit <- as.list(seq_len(1001L)); names(wide_limit) <- paste0("column", seq_len(1001L))');
  assert.deepEqual(await inspect("wide_limit"), available(Array.from({ length: 1000 }, (_, i) => "column" + (i + 1))));
  // A single oversized label must be rejected before allocating a translated
  // UTF-8 string; completion may still report the other bounded labels.
  await submit('long_label <- setNames(list(1L, 2L), c(strrep("é", 6000L), "short"))');
  assert.deepEqual(await inspect("long_label"), available(["short"]));
  assert.deepEqual(await inspect("long_label", [{ kind: "field", name: "short" }]),
    available([]));
  // Latin-1 CHARSXPs require R_alloc-backed UTF-8 conversion. Repeated idle
  // completion must copy their names before resetting transient R storage.
  await submit('latin_names <- iconv(sprintf("caf\\u00e9_%03d", seq_len(80L)), from = "UTF-8", to = "latin1"); Encoding(latin_names) <- "latin1"; latin <- as.list(seq_along(latin_names)); names(latin) <- latin_names; rm(latin_names)');
  for (let iteration = 0; iteration < 80; ++iteration) {
    const names = await inspect("latin");
    assert.equal(names.status, "available");
    assert.equal(names.names.length, 80);
    assert.ok(names.names.includes("café_001"));
    assert.ok(names.names.includes("café_080"));
  }
  // A wide list must classify each member in a single pass, without repeatedly
  // looking up each name in the R thread. Include a callable at the last index.
  await submit('wide <- as.list(seq_len(999L)); names(wide) <- sprintf("column_%04d", seq_len(999L)); wide$method <- function() TRUE');
  const wideMembers = await inspectTyped("wide");
  assert.equal(wideMembers.status, "available");
  assert.equal(wideMembers.names.length, 1000);
  assert.equal(wideMembers.kinds[wideMembers.names.indexOf("method")], 1);
  assert.ok(wideMembers.names.includes("column_0999"));

  // Submitting R code invalidates stale completion work; inspecting the new
  // state must not be delayed by requests queued for the previous state.
  const obsolete = Array.from({ length: 12 }, () => inspectTyped("wide"));
  // Give the R thread an opportunity to enter the native inspector before
  // submission, then measure its impact on code execution. The R inspector
  // deadline is 450 ms; allow ample CI scheduling margin on slower hosts.
  await delay(5);
  const submissionStarted = Date.now();
  await submit('submission_priority <- list(ready = TRUE)');
  const submissionLatency = Date.now() - submissionStarted;
  assert.ok(submissionLatency < 3000,
    `in-flight inspection delayed code submission by ${submissionLatency} ms`);
  await Promise.all(obsolete);
  assert.deepEqual(await inspect("submission_priority"), available(["ready"]));
  // Parse-status requests belong to submission and must beat queued member
  // completions, even before the executable Submit frame is sent.
  const pendingCompletion = Array.from({ length: 12 }, () => inspectTyped("wide"));
  assert.equal(await backend.requestParseStatus(session, 'submission_priority$ready <- TRUE'), 1);
  await Promise.all(pendingCompletion);

  // Ordinary safe environments still complete within the preflight budget.
  assert.ok((await inspect("env")).names.includes("inner"));
  await submit('test <- data.table::data.table(xtest = 1:100); test2 <- as.data.frame(test)');
  assert.equal((await inspectTyped("restored", [], "[")).bracketKind, "data.table");
  for (const input of restoredInputs) {
    assert.deepEqual((await restoredEntries(input)).map(item => item.insertText), ["only_table"], input);
  }
  assert.deepEqual(await inspect("test", [{ kind: "field", name: "xtest" }], "$"), available([]),
    "data.table stored scalar fields exhaust completion without suppression");
  assert.deepEqual(await inspect("test2", [{ kind: "field", name: "xtest" }], "$"), available([]),
    "data.frame stored scalar fields exhaust completion without suppression");
  assert.deepEqual(await inspect("test", [{ kind: "field", name: "xtest" },
    { kind: "field", name: "other" }], "$"), available([]),
    "further access on a scalar leaf exhausts completion without suppression");
  await submit('nested_table <- list(inner = data.table::data.table(value = 1L)); classed_table <- structure(list(value = 1L), class = c("custom", "data.table", "data.frame"))');
  assert.deepEqual(await inspect("nested_table", [{ kind: "field", name: "inner" },
    { kind: "field", name: "value" }], "$"), available([]),
    "nested stored scalar fields exhaust silently");
  assert.deepEqual(await inspect("classed_table", [{ kind: "field", name: "value" }], "$"),
    { status: "suppressed", reason: "unsafe-dispatch" },
    "custom-class accessor dispatch remains suppressed");
  const customBracket = await inspectTyped("classed_table", [], "[");
  assert.equal(customBracket.status, "available");
  assert.equal(customBracket.bracketKind, undefined,
    "custom classes must not masquerade as built-in method providers");
  // Native scalar exhaustion and the frontend decision log are both checked:
  // available-but-empty is not an unsafe completion rejection.
  const priorDiagnostics = logLines.length;
  for (const expression of ["plain$scalar", "test$xtest", "test2$xtest",
    "nested_table$inner$value"]) {
    const context = completion.getCompletionContext(expression + "$", expression.length + 1);
    assert.equal(context?.kind, "member", expression);
    const entries = await completion.collectCompletionEntries(context, undefined, undefined,
      undefined, [], [], undefined, async (receiver, operator) => {
        assert.equal(receiver, expression);
        const result = await backend.inspectMemberNames(session,
          parseRuntimeMemberQuery(receiver, operator));
        if (result.status === "suppressed") {
          logConsoleCompletionDecision({ kind: "Suppressed", reason: result.reason },
            receiver + operator);
        }
        return result;
      });
    assert.deepEqual(entries, [], expression);
  }
  assert.equal(logLines.length, priorDiagnostics,
    "proven scalar leaves never log suppression");

  const realTable = await inspectTyped("test", [], "[");
  assert.equal(realTable.status, "available");
  assert.equal(realTable.bracketKind, "data.table");
  assert.deepEqual(realTable.names, ["xtest"]);
  await submit('nested_dt <- list(tbl = data.table::data.table(amount = 1, code = "a"))');
  const tableBracket = await inspectTyped("nested_dt", [{ kind: "field", name: "tbl" }], "[");
  assert.equal(tableBracket.status, "available");
  assert.equal(tableBracket.bracketKind, "data.table");
  assert.deepEqual(tableBracket.names, ["amount", "code"]);
  for (const [marked, expected] of [
    ['nested_dt$tbl[1, mult = "│"]', undefined],
    ['nested_dt$tbl[1, roll = │]', undefined],
    ['nested_dt$tbl[, by = │]', 'code'],
    ['nested_dt$tbl[, .SDcols = │]', '"code"'],
    ['nested_dt$tbl[1, on = │]', '"code"'],
    ['test2[i = │]', '"xtest"'], ['test2[j = │]', undefined],
    ['test2[, j = │]', '"xtest"'], ['test2[i = │, ]', undefined],
  ]) {
    const cursor = marked.indexOf("│"), input = marked.replace("│", "");
    const entries = await completion.collectCompletionEntries(
      completion.getCompletionContext(input, cursor), undefined, undefined, undefined, [], [], undefined,
      (receiver, target) => backend.inspectMemberNames(session, parseRuntimeMemberQuery(receiver, target)));
    const column = marked.startsWith("test2") ? "xtest" : "code";
    assert.equal(entries.find(entry => entry.label === column)?.insertText, expected, marked);
  }
  await submit('stopifnot(identical(names(nested_dt$tbl[, .SD, .SDcols = "code"]), "code"), identical(names(nested_dt$tbl[, .N, by = code]), c("code", "N")), nrow(nested_dt$tbl[list("a"), on = "code"]) == 1L); cat("COLUMN_ARGUMENTS_VERIFIED\\n")');
  assert.match(output, /COLUMN_ARGUMENTS_VERIFIED/);
  await submit('stopifnot(identical(test2[i = "xtest"], test2["xtest"]), identical(test2[, j = "xtest"], test2[["xtest"]])); cat("FRAME_ARGUMENTS_VERIFIED\\n")');
  assert.match(output, /FRAME_ARGUMENTS_VERIFIED/);
  // Numeric data.table subscripts preserve column names, including on nested
  // receivers. Compare with the names R returns for the same row selection.
  await submit('slice_dt <- data.table::data.table(alpha = 1:3, beta = 4:6); slice_df <- as.data.frame(slice_dt); slice_list <- list(alpha = list(child = 1), beta = 2); slice_nested <- list(tbl = slice_dt); slice_index <- 2L; slice_name <- "alpha"; stopifnot(identical(names(slice_dt[1]), c("alpha", "beta")), identical(names(slice_dt[2]), c("alpha", "beta")))');
  await submit('slice_int <- c(1L, 3L); slice_real <- c(2, 3); slice_seq <- 1:2; slice_keep <- slice_dt$beta > 4; ' +
    'slice_class <- structure(slice_int, class="custom"); slice_hits <- 0L; ' +
    'makeActiveBinding("slice_active", function() { slice_hits <<- slice_hits + 1L; slice_int }, .GlobalEnv); ' +
    'delayedAssign("slice_lazy", { slice_hits <<- slice_hits + 1L; slice_int }); ' +
    'stopifnot(identical(names(slice_dt[slice_keep]), names(slice_dt[slice_int])))');
  await submit('stopifnot(identical(slice_dt[.N], slice_dt[3L])); cat("LAST_ROW_VERIFIED\\n")');
  assert.match(output, /LAST_ROW_VERIFIED/);
  for (const expression of ["slice_dt[1]", "slice_dt[2L]", "slice_dt[3]",
    "slice_dt[.N]", "slice_nested$tbl[.N]", "slice_dt[slice_keep][.N]",
    "slice_dt[slice_int]", "slice_nested$tbl[slice_real]", "slice_dt[slice_seq]", "slice_dt[slice_keep]", "slice_dt[1][slice_int]",
    "slice_dt[slice_index]", "slice_nested$tbl[1]", "slice_dt[2][1]"]) {
    for (const target of ["$", "dollar-class", "[", "[[", "columns"]) {
      const result = await backend.inspectMemberNames(session, parseRuntimeMemberQuery(expression, target));
      assert.equal(result.status, "available", expression + target);
      assert.deepEqual(result.names, ["alpha", "beta"], expression + target);
      assert.equal(result.bracketKind, target === "[" ? "data.table" : undefined);
      assert.equal(result.dollarClass, undefined);
    }
    for (const [suffix, expected] of [['$be', 'beta'], ['[, be', 'beta'], ['[["be', 'beta']]) {
      const input = expression + suffix;
      const entries = await completion.collectCompletionEntries(
        completion.getCompletionContext(input, input.length), undefined, undefined, undefined, [], [], undefined,
        (receiver, operator) => backend.inspectMemberNames(session, parseRuntimeMemberQuery(receiver, operator)));
      assert.deepEqual(entries.map(item => item.insertText), [expected], input);
    }
  }
  // Only the verified table row method binds .N. Other receivers still
  // use the ordinary selector, even in the same session.
  await submit('.N <- "alpha"; stopifnot(identical(slice_dt[.N], slice_dt[3L]), identical(slice_df[.N], slice_df[1])); ' +
    'cat("ROW_BINDING_VERIFIED\\n")');
  assert.match(output, /ROW_BINDING_VERIFIED/);
  for (const [expression, expected] of [["slice_dt[.N]", ["alpha", "beta"]], ["slice_df[.N]", ["alpha"]]]) {
    const result = await backend.inspectMemberNames(session, parseRuntimeMemberQuery(expression));
    assert.deepEqual(result.names, expected, expression);
  }
  await submit('rm(.N)');
  for (const [name, reason] of [["slice_active", "active-binding"], ["slice_lazy", "deferred-binding"],
    ["slice_class", "unsafe-dispatch"]]) {
    assert.deepEqual(await backend.inspectMemberNames(session, parseRuntimeMemberQuery(`slice_dt[${name}]`)),
      { status: "suppressed", reason });
  }
  await submit('stopifnot(slice_hits == 0L); cat("ROW_SELECTORS_VERIFIED\\n")');
  assert.match(output, /ROW_SELECTORS_VERIFIED/);
  for (const expression of ["slice_df[slice_int]", "slice_list[slice_real]", "slice_dt[[slice_int]]"]) {
    assert.deepEqual(await backend.inspectMemberNames(session, parseRuntimeMemberQuery(expression)), available([]), expression);
  }
  // Joins and further extraction need more than the row selection's schema.
  for (const expression of ['slice_dt["alpha"]', "slice_dt[slice_name]", "slice_dt[1][[1]]",
    "slice_dt[1]$alpha", 'slice_dt[1]["alpha"]', "slice_dt[slice_keep]$alpha", "slice_dt[slice_seq][[1]]",
    "slice_dt[.N]$alpha", 'slice_dt[".N"]']) {
    for (const target of ["$", "[", "[["]) {
      const result = await backend.inspectMemberNames(session, parseRuntimeMemberQuery(expression, target));
      assert.deepEqual(result, { status: "suppressed", reason: "unsafe-dispatch" }, expression + target);
      const input = expression + target;
      const context = completion.getCompletionContext(input, input.length);
      const items = await completion.collectCompletionEntries(context, undefined, undefined,
        undefined, [], [], undefined, (receiver, operator) =>
          backend.inspectMemberNames(session, parseRuntimeMemberQuery(receiver, operator)));
      assert.deepEqual(items, [], "unresolved results must not borrow parent columns: " + input);
    }
  }
  for (const expression of ["slice_df[1]", "slice_list[1]"]) {
    const result = await backend.inspectMemberNames(session, parseRuntimeMemberQuery(expression));
    assert.equal(result.status, "available", expression);
    assert.deepEqual(result.names, ["alpha"], expression);
  }
  // Safe slices retain R's receiver semantics through literal, stored and
  // repeated selectors. Check the native result and the frontend merge without
  // sess metadata, so cached top-level columns cannot conceal a regression.
  await submit('slice_frames <- list(frame = slice_df); slice_expr <- expression(inner = stop("must not evaluate"), other = 2); slice_expr_name <- "inner"; stopifnot(identical(class(slice_df[1][1]), "data.frame"), identical(slice_df[1][, j = "alpha"], slice_df$alpha), identical(names(slice_expr[1]), "inner"), identical(slice_expr[1]$inner, quote(stop("must not evaluate")))); cat("SLICE_SEMANTICS_VERIFIED\\n")');
  assert.match(output, /SLICE_SEMANTICS_VERIFIED/);
  for (const receiver of ["slice_df[1]", 'slice_df["alpha"]', "slice_df[slice_name]",
    "slice_df[1][1]", 'slice_frames$frame[1]["alpha"]']) {
    const result = await backend.inspectMemberNames(session, parseRuntimeMemberQuery(receiver, "["));
    assert.equal(result.bracketKind, "data.frame", receiver);
    assert.deepEqual(result.names, ["alpha"], receiver);
    for (const [suffix, expected] of [['[, j = "a│', 'alpha'], ['[i = a│', '"alpha"'],
      ['[i = a│, ]', undefined]]) {
      const marked = receiver + suffix;
      const cursor = marked.indexOf("│"), input = marked.replace("│", "");
      const entries = await completion.collectCompletionEntries(
        completion.getCompletionContext(input, cursor), undefined, undefined, undefined, [], [], undefined,
        (expression, target) => backend.inspectMemberNames(session, parseRuntimeMemberQuery(expression, target)));
      assert.equal(entries.find(entry => entry.label === "alpha")?.insertText, expected, input);
    }
  }
  const ordinarySlice = await backend.inspectMemberNames(session, parseRuntimeMemberQuery("slice_list[1]", "["));
  assert.equal(ordinarySlice.bracketKind, undefined, "list slices must not acquire data-frame semantics");
  for (const receiver of ["slice_expr[1]", 'slice_expr["inner"]', "slice_expr[slice_expr_name]",
    "slice_expr[1][1]", 'slice_expr[1]["inner"]']) {
    const result = await backend.inspectMemberNames(session, parseRuntimeMemberQuery(receiver));
    assert.equal(result.status, "available", receiver);
    assert.deepEqual(result.names, ["inner"], receiver);
    assert.equal(result.bracketKind, undefined, receiver);
    const input = receiver + "$in";
    const entries = await completion.collectCompletionEntries(
      completion.getCompletionContext(input, input.length), undefined, undefined, undefined, [], [], undefined,
      (expression, target) => backend.inspectMemberNames(session, parseRuntimeMemberQuery(expression, target)));
    assert.deepEqual(entries.map(entry => entry.insertText), ["inner"], input);
  }
  for (const [expression, names] of [["slice_dt", ["alpha", "beta"]], ["slice_dt[[1]]", []],
    ["slice_list[1][[1]]", ["child"]]]) {
    const result = await backend.inspectMemberNames(session, parseRuntimeMemberQuery(expression));
    assert.equal(result.status, "available", expression);
    assert.deepEqual(result.names, names, expression);
  }
  await submit('escaped <- list(); escaped[["a\\\"b"]] <- list(inner = TRUE)');
  const escapedQuery = parseRuntimeMemberQuery('escaped[["a\\"b"]]', "$");
  assert.equal(escapedQuery.steps[0].name, 'a"b');
  assert.deepEqual(await inspect(escapedQuery.root, escapedQuery.steps), available(["inner"]));

  // Exact storage classes are not proof that their accessors are unchanged.
  // Exercise each supported accessor through global, attached and registered
  // replacements, including slices and unforced/active method bindings.
  await submit('method_hits <- 0L; override_df <- structure(list(inner = list(storage = 1)), class = "data.frame", row.names = 1L); override_dt <- data.table::data.table(inner = list(list(storage = 1))); override_method <- function(x, ...) { method_hits <<- method_hits + 1L; list(actual = 2) }; method_table <- get(".__S3MethodsTable__.", asNamespace("base"))');
  for (const [klass, root] of [["data.frame", "override_df"], ["data.table", "override_dt"]]) {
    for (const [accessor, suffix] of [["$", "$inner"], ["[[", '[["inner"]]'], ["[", "[1]"]]) {
      const name = accessor + "." + klass;
      for (const location of ["global", "attached", "registry"]) {
        const code = location === "global" ? `assign(${JSON.stringify(name)}, override_method, .GlobalEnv)`
          : location === "attached" ? `attach(setNames(list(override_method), ${JSON.stringify(name)}), name="override_methods")`
          : `saved_method <- get0(${JSON.stringify(name)}, method_table, inherits=FALSE); registerS3method(${JSON.stringify(accessor)}, ${JSON.stringify(klass)}, override_method, envir=asNamespace("base"))`;
        await submit(code);
        assert.deepEqual(await backend.inspectMemberNames(session, parseRuntimeMemberQuery(root + suffix)),
          {status: "suppressed", reason: "unsafe-dispatch"}, location + " " + name);
        if (accessor === "$") {
          assert.deepEqual(await inspect("override_df", [{kind:"slice-index", index:1}, {kind:"field", name:"inner"}]),
            klass === "data.frame" ? {status:"suppressed",reason:"unsafe-dispatch"} : available(["storage"]));
        }
        if (accessor === "[") {
          assert.equal((await inspectTyped(root, [], "[")).bracketKind, undefined,
            "overridden bracket methods cannot borrow installed method metadata");
        }
        await submit(location === "global" ? `rm(list=${JSON.stringify(name)}, envir=.GlobalEnv)`
          : location === "attached" ? 'detach("override_methods")'
          : `if (is.null(saved_method)) rm(list=${JSON.stringify(name)}, envir=method_table) else assign(${JSON.stringify(name)}, saved_method, method_table)`);
      }
    }
  }
  await submit('delayedAssign("$.data.frame", { method_hits <<- method_hits + 1L; override_method })');
  assert.deepEqual(await inspect("override_df", [{kind:"field",name:"inner"}]), unsafeDispatch);
  await submit('rm("$.data.frame"); makeActiveBinding("$.data.frame", function() { method_hits <<- method_hits + 1L; override_method }, .GlobalEnv)');
  assert.deepEqual(await inspect("override_df", [{kind:"field",name:"inner"}]), unsafeDispatch);
  await submit('rm("$.data.frame"); `$.default` <- override_method');
  assert.deepEqual(await inspect("override_df", [{kind:"field",name:"inner"}]), unsafeDispatch);
  await submit('rm("$.default"); saved_method <- get("[[.data.frame", method_table); local({ method <- "[[.data.frame"; home <- baseenv(); get <- function(...) { method_hits <<- method_hits + 1L; base::get(...) }; delayedAssign("[[.data.frame", get(method, envir=home), assign.env=method_table) })');
  assert.deepEqual(await inspect("override_df", [{kind:"named-index",name:"inner"}]), unsafeDispatch,
    "a lookalike registration promise with a replaced get must not be trusted or forced");
  await submit('assign("[[.data.frame", saved_method, method_table); stopifnot(method_hits == 0L); `$.data.frame` <- override_method; stopifnot(identical(names(override_df$inner), "actual"), method_hits == 1L); rm("$.data.frame"); cat("OVERRIDDEN_METHODS_VERIFIED\\n")');
  assert.match(output, /OVERRIDDEN_METHODS_VERIFIED/);
  assert.deepEqual(await inspect("override_df", [{kind:"field",name:"inner"}]), available(["storage"]));
  assert.deepEqual(await inspect("override_df", [{kind:"named-index",name:"inner"}]), available(["storage"]));

  // Function lookup is a separate boundary from S3 dispatch. Exercise the
  // entire selector grammar and final targets against each kind of masking
  // binding, including bindings R legitimately skips during function lookup.
  await submit('operator_hits <- 0L; mask_plain <- list(inner=list(storage=1), method=function() NULL); mask_pair <- as.pairlist(mask_plain); mask_expr <- as.expression(mask_plain); mask_env <- list2env(mask_plain); mask_frame <- structure(list(inner=list(storage=1)), class="data.frame", row.names=1L); mask_holder <- list(s4=s4); mask_index <- 1L; mask_name <- "inner"; mask_override <- function(...) { operator_hits <<- operator_hits + 1L; list(actual=2) }');
  const operatorPaths = {
    '$': ['mask_plain$inner', 'mask_pair$inner', 'mask_expr$inner', 'mask_env$inner',
      'mask_frame$inner', 'mask_plain[1]$inner'],
    '@': ['s4@inner', 'mask_holder$s4@inner'],
    '[': ['mask_plain[1]', 'mask_plain["inner"]', 'mask_plain[mask_index]',
      'mask_plain[mask_name]', 'mask_plain[1][1]', 'mask_frame[1]'],
    '[[': ['mask_plain[[1]]', 'mask_plain[["inner"]]', 'mask_plain[[mask_index]]',
      'mask_plain[[mask_name]]', 'mask_pair[[1]]', 'mask_expr[[1]]',
      'mask_env[["inner"]]', 'mask_frame[[1]]', 'mask_plain[1][[1]]'],
  };
  for (const [operator, receivers] of Object.entries(operatorPaths)) {
    const quoted = JSON.stringify(operator);
    // Establish the normal answers first, then require restoration after each
    // override. This also tests both target metadata and intermediate steps.
    const queries = [
      ...receivers.map(receiver => parseRuntimeMemberQuery(receiver)),
      ...["row-dollar", "row-double-bracket"].filter(target =>
        operator === "[" || operator === (target === "row-dollar" ? "$" : "[["))
        .map(target => parseRuntimeMemberQuery("slice_dt", target)),
      ...['mask_plain', 'mask_env', 'mask_frame', 's4'].map(root =>
        parseRuntimeMemberQuery(root, operator)),
    ];
    const normal = [];
    for (const query of queries) normal.push(await backend.inspectMemberNames(session, query));
    for (const location of ['global', 'attached', 'active', 'deferred', 'other-primitive',
      'forced-function', 'forced-value', 'forced-alias', 'non-function', 'alias']) {
      const unsafe = !['forced-value', 'forced-alias', 'non-function', 'alias'].includes(location);
      await submit(location === 'attached'
        ? `attach(setNames(list(mask_override), ${quoted}), name="masked_accessors", warn.conflicts=FALSE)`
        : location === 'active'
          ? `makeActiveBinding(${quoted}, function() { operator_hits <<- operator_hits + 1L; mask_override }, .GlobalEnv)`
        : location === 'deferred'
          ? `delayedAssign(${quoted}, { operator_hits <<- operator_hits + 1L; mask_override }, assign.env=.GlobalEnv)`
        : location.startsWith('forced-')
          ? `delayedAssign(${quoted}, ${location === 'forced-function' ? 'mask_override' : location === 'forced-alias' ? `get(${quoted}, baseenv())` : '42L'}, assign.env=.GlobalEnv); invisible(get(${quoted}, .GlobalEnv))`
        : location === 'other-primitive'
          ? `assign(${quoted}, get(${JSON.stringify(operator === '$' ? '[[' : '$')}, baseenv()), .GlobalEnv)`
          : `assign(${quoted}, ${location === 'non-function' ? '42L' : location === 'alias' ? `get(${quoted}, baseenv())` : 'mask_override'}, .GlobalEnv)`);
      for (let index = 0; index < queries.length; index++) {
        const result = await backend.inspectMemberNames(session, queries[index]);
        const expected = !unsafe ? normal[index] : { status: 'suppressed', reason:
          location === 'active' ? 'active-binding' : location === 'deferred' ? 'deferred-binding' : 'unsafe-dispatch' };
        assert.deepEqual(result, expected, `${operator} ${location}: ${JSON.stringify(queries[index])}`);
      }
      await submit(location === 'attached' ? 'detach("masked_accessors")'
        : `rm(list=${quoted}, envir=.GlobalEnv)`);
      assert.deepEqual(await backend.inspectMemberNames(session, queries[0]), normal[0],
        'removing a mask must immediately restore inspection');
    }
  }
  // A non-function in .GlobalEnv must not hide a callable mask farther along
  // the search path. Nor may a deferred/active operator be forced just because
  // a later binding contains the standard primitive.
  await submit('attach(setNames(list(mask_override), "[["), name="masked_accessors", warn.conflicts=FALSE); assign("[[", 42L, .GlobalEnv)');
  assert.deepEqual(await inspect('mask_plain', [{kind:'index', index:1}]), unsafeDispatch);
  await submit('rm("[["); detach("masked_accessors"); stopifnot(operator_hits == 0L); assign("[[", mask_override, .GlobalEnv); stopifnot(identical(names(mask_plain[[1]]), "actual")); rm("[["); stopifnot(operator_hits == 1L); cat("OPERATOR_LOOKUP_VERIFIED\\n")');
  await until(() => output.includes('OPERATOR_LOOKUP_VERIFIED'), 'operator side-effect verification');
  for (const active of [true, false]) {
    await submit('mask_scope <- attach(NULL, name="masked_accessors"); assign("[[", 42L, .GlobalEnv); ' +
      (active ? 'makeActiveBinding("[[", function() { operator_hits <<- operator_hits + 1L; mask_override }, mask_scope)'
        : 'delayedAssign("[[", { operator_hits <<- operator_hits + 1L; mask_override }, assign.env=mask_scope)'));
    assert.deepEqual(await inspect('mask_plain', [{kind:'index', index:1}]),
      { status:'suppressed', reason:active ? 'active-binding' : 'deferred-binding' });
    await submit('rm("[["); detach("masked_accessors"); stopifnot(operator_hits == 1L)');
  }

  // Feed the actual insertion spelling back through the parser and native
  // inspector. Test both UI insertion paths, nested roots, and R's locale at
  // request time; never infer a legacy encoding from UTF-8-looking bytes.
  const { backtickRName, quoteCompletionValue } = loadSource("src/Language/completion/context/rText.ts");
  await submit('escaped_names <- c("line\\u2028name", "para\\u2029name", "bidi\\u202ename", "c1\\u0085name"); escaped_holder <- setNames(rep(list(list(child=1)), length(escaped_names)), escaped_names); escaped_index <- escaped_names[[1]]; assign(escaped_index, list(child=1), .GlobalEnv); assign("selector\\u2028key", escaped_index, .GlobalEnv); saved_ctype <- Sys.getlocale("LC_CTYPE"); stopifnot(l10n_info()[["UTF-8"]])');
  const escapedEntries = await completion.collectCompletionEntries(
    completion.getCompletionContext("escaped_holder$", 15), undefined, undefined, undefined, [], [], undefined,
    (receiver, target) => backend.inspectMemberNames(session, parseRuntimeMemberQuery(receiver, target)));
  assert.equal(escapedEntries.length, 4);
  const paths = [];
  for (const entry of escapedEntries) {
    for (const receiver of ["escaped_holder$" + entry.insertText,
      "escaped_holder[[" + quoteCompletionValue(entry.label) + "]]"]) {
      paths.push(receiver);
      const input = receiver + "$";
      const entries = await completion.collectCompletionEntries(
        completion.getCompletionContext(input, input.length), undefined, undefined, undefined, [], [], undefined,
        (expression, target) => backend.inspectMemberNames(session, parseRuntimeMemberQuery(expression, target)));
      assert.deepEqual(entries.map(entry => entry.insertText), ["child"], input);
      await submit('stopifnot(identical(names(' + receiver + '), "child"))');
    }
  }
  paths.push(backtickRName("line\u2028name"), "escaped_holder[[" + backtickRName("selector\u2028key") + "]]");
  for (const receiver of paths.slice(-2)) {
    assert.deepEqual(await backend.inspectMemberNames(session, parseRuntimeMemberQuery(receiver)),
      {status:"available",names:["child"],kinds:[0]}, receiver);
  }
  await submit('invisible(Sys.setlocale("LC_CTYPE", "C"))');
  for (const receiver of paths) {
    assert.deepEqual(await backend.inspectMemberNames(session, parseRuntimeMemberQuery(receiver)),
      {status:"unavailable"}, receiver);
  }
  await submit('invisible(Sys.setlocale("LC_CTYPE", saved_ctype))');
  assert.deepEqual(await backend.inspectMemberNames(session, parseRuntimeMemberQuery(paths[0])),
    {status:"available",names:["child"],kinds:[0]});
  output = "";
  await submit('cat("SAFE_HITS:", hits, "\\n")');
  await until(() => /SAFE_HITS:\s*0/.test(output), "counter output");
  assert.match(output, /SAFE_HITS:\s*0/);
});


// Windows can take two minutes to reach the package identity checks alone.
// Each completion and prompt still has its own deadline.
test("static routing preserves search-path identity, opaque callables and stored factory signatures", {
  timeout: process.platform === "win32" ? 300000 : 120000,
}, async (t) => {
  const root = path.resolve(__dirname, "..");
  const logs = [];
  let currentPick;
  const vscode = { Position: class {
    constructor(line, character) {
      Object.assign(this, { line, character });
    }
  }, CompletionItemKind: { Method: 1, Function: 2, Field: 4, Variable: 5, Property: 9, Text: 0, Snippet: 14 }, QuickPickItemKind: { Separator: -1 }, window: { createQuickPick: () => currentPick, createOutputChannel: () => ({ appendLine(line) { logs.push(line); }, dispose() {
  } }) } };
  const completion = loadSource("src/Language/completion.ts", { vscode });
  const { RTermLang } = loadSource("src/Terminal/rTerminal/lang.ts", { vscode, "../../Language/consoleLspClient": { ConsoleLspClient: class {
  } }, "../../Language/consoleLspClient/virtualRDocument": { VirtualRDocument: class {
  } } });
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "rconsole-static-routing-"));
  const rHome = execFileSync(process.env.R_TEST_EXECUTABLE || "R", ["RHOME"], { encoding: "utf8" }).trim();
  const backend = new RustSidecarRuntimeBackend(getBundledRustSidecarPath(root));
  const rPath = path.join(rHome, "bin", process.platform === "win32" ? "R.exe" : "R");
  const env = { ...process.env, R_HOME: rHome };
  if (process.platform === "linux") env.LD_LIBRARY_PATH = [path.join(rHome, "lib"), env.LD_LIBRARY_PATH].filter(Boolean).join(":");
  const session = backend.start([rPath, "--vanilla", "--quiet"], { cwd, env });
  let prompts = 0, output = "", failure;
  backend.attach(session, { onStdout: (s) => output += s, onStderr: (s) => output += s, onControl: (e) => {
    if (e.type === "prompt" && e.kind === "main") prompts++;
  }, onError: (e) => { failure = e; } });
  t.after(async () => {
    const pid = backend.getPid(session);
    backend.close(session);
    backend.detach(session);
    await delay(100);
    if (pid) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
      }
    }
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(path.join(os.tmpdir(), `r-console-session-${session.sessionId}.json`), { force: true });
  });
  const until = async (p, label) => {
    const end = Date.now() + 15e3;
    while (!p()) {
      if (failure) throw failure;
      assert.ok(Date.now() < end, label + ": " + output);
      await delay(20, undefined, { signal: t.signal });
    }
  };
  // A replayed prompt can precede host-connected in a separate socket frame.
  await until(() => prompts > 0 && backend.canUseSessionCommands(session),
    "initial R prompt and authenticated command channel");
  const submit = async (code) => {
    const old = prompts;
    assert.equal(backend.sendSessionCommand(session, { type: "submit", code }), true,
      "the command channel must accept the submission");
    await until(() => prompts > old, "main prompt after submission: " + code);
  };
  const inspect = async (expression, target) => {
    const q = completion.parseRuntimeMemberQuery(expression, target);
    return q ? backend.inspectMemberNames(session, q) : void 0;
  };
  const library = path.join(cwd, 'library');
  fs.mkdirSync(library);
  const install = (name, exports, body, namespace = '') => {
    const pkg = path.join(cwd, name);
    fs.mkdirSync(path.join(pkg, 'R'), { recursive: true });
    fs.writeFileSync(path.join(pkg, 'DESCRIPTION'), [
      'Package: ' + name, 'Version: 1.0', 'Title: Binding Inspection Test',
      'Description: A test package.', 'Author: Test', 'Maintainer: Test <test@example.org>', 'License: MIT', '',
    ].join('\n'));
    fs.writeFileSync(path.join(pkg, 'NAMESPACE'), 'export(' + exports + ')\n' + namespace);
    fs.writeFileSync(path.join(pkg, 'R', 'api.R'), body);
    execFileSync(rPath, ['CMD', 'INSTALL', '--no-byte-compile', '--no-test-load', '-l', library, pkg],
      { stdio: 'pipe', timeout: 30000 });
  };
  install('rconsolebindingtest', 'api, catalog, build_item, make_catalog',
    'build_item <- function() list(run = function(resource) NULL)\n' +
    'api <- list(scan = function(path) NULL, build = function() list(run = function(input) NULL, fields = list(id = 1)))\n' +
    'catalog <- structure(list(scan = function(path) NULL, options = list(delimiter = ",")), class = "review_catalog")\n' +
    `make_catalog <- function() {
  obj <- new.env(parent = emptyenv())
  class(obj) <- c("item_catalog", "collection")
  obj[["internal"]] <- 1
  makeActiveBinding("size", function() writeLines("read", "active-called"), obj)
  obj
}
catalog_methods <- new.env(parent = emptyenv())
catalog_methods$search <- function(pattern, ignore_case = TRUE) list(result = pattern)
catalog_methods$limit <- function(rows) make_catalog()
make_result <- function() {
  obj <- new.env(parent = emptyenv())
  class(obj) <- "result_table"
  obj
}
result_methods <- new.env(parent = emptyenv())
result_methods$show <- function(n) make_catalog()
\`$.result_table\` <- function(x, name) {
  if (name %in% names(result_methods)) return(result_methods[[name]])
}
catalog_methods$hidden <- function(secret) NULL
catalog_methods$filter_rows <- function(predicate) self$internal$show(predicate)
bind_receiver <- function(fn, self) {
  environment(fn) <- list2env(list(self = self), parent = environment(fn))
  fn
}
\`$.item_catalog\` <- function(x, name) {
  writeLines("accessed", "accessor-called")
  if (name %in% ls(x, all.names = TRUE)) return(get(name, envir = x))
  if (name %in% names(catalog_methods)) return(bind_receiver(catalog_methods[[name]], x))
  NextMethod()
}
`, 'S3method("$",item_catalog)\nS3method("$",result_table)\n');
  install('rconsolebindingother', 'catalog',
    'catalog <- structure(list(scan = function(otherarg) NULL, options = list(otherfield = 1)), class = "review_catalog")\n');
  const { client } = require("./helpers/console-lsp.cjs").createConsoleLsp(t, {
    libraries: [library], requestRuntimeFunctionArguments: (e) => inspect(e, "arguments"),
  });
  let staticMode = true;
  const lang = new RTermLang({ extensionPath: root, rPath: "R", env: {}, getStaticAnalysisEnabled: () => staticMode, requestRuntimeMemberCompletions: inspect, requestRuntimeFunctionSource: (name, target = "source") => backend.inspectMemberNames(session, { root: name, steps: [], target }) });
  client.options.getCachedWorkspaceData = () => lang.runtimeWorkspace;
  const editorKinds = r => r && { ...r, items: r.items.map(x => ({ ...x, kind: x.kind - 1 })) };
  lang.getCompletionProvider = async () => ({
    provideCompletionItems: async (...args) => editorKinds(await client.provideCompletionItems(...args)),
    provideStaticCompletion: async request => {
      const outcome = await client.provideStaticCompletion(request);
      return { ...outcome, completion: editorKinds(outcome.completion) };
    },
  });
  lang.getOrOpenCompletionDocument = async (text) => ({ getText: () => text, uri: client.inputDocument.uri });
  const complete = async (text, quickPick = false, { cursor = text.length, expectedInsert, suppressed = false } = {}) => {
    const lines = text.split("\n"), textBeforeCursor = text.slice(0, cursor);
    const before = textBeforeCursor.split("\n"), cursorRow = before.length - 1;
    const input = { text, lines, currentLine: lines[cursorRow], cursorRow,
      cursorCol: before.at(-1).length, textBeforeCursor };
    const options = { input, getCurrentInput: () => input, getWorkspaceData: () => undefined, applyCompletion() {} };
    let entries = [];
    if (quickPick) {
      let hide;
      currentPick = { items: [], value: "", activeItems: [], selectedItems: [],
        onDidChangeValue() {}, onDidAccept() {}, onDidHide(fn) { hide = fn; },
        show() { assert.ok(!suppressed, 'unexpected picker for ' + text); }, hide() { hide?.(); }, dispose() {} };
      const showing = lang.handleAutocomplete({ ...options, force: true });
      if (suppressed) {
        await showing;
        return [];
      }
      try {
        // A staged list can contain the same labels before the method edits arrive.
        await until(() => currentPick.items.some(item => "insertText" in item &&
          (!expectedInsert || item.insertText === expectedInsert)), "Quick Pick for " + text);
        entries = currentPick.items;
      } finally {
        currentPick.hide();
        await showing;
      }
    } else {
      let published = false;
      await lang.handleAutocomplete({ ...options, onInlineEntries: items => { entries = items; published = true; } });
      if (suppressed) assert.ok(published, 'missing suppression for ' + text);
      if (expectedInsert) await until(() => entries.some(item => item.insertText === expectedInsert), "inline " + text);
    }
    return entries.filter((x) => "insertText" in x).map((x) => ({ label: x.label, insert: x.insertText }));
  };
  // Routing is under test here, not the separate R language server's cold
  // start. Startup and native package indexing can exceed a single static
  // completion request on slower macOS runners.
  await client.start();
  const expectPackageMember = async (input, expected) => {
    // Allow a fresh request after the full 20-second provider deadline.
    const deadline = Date.now() + 55_000;
    while (true) {
      const entries = await complete(input);
      if (entries.some(entry => entry.insert === expected)) return;
      if (failure) throw failure;
      assert.ok(Date.now() < deadline,
        `Expected package member ${expected} for ${input}; got ${JSON.stringify(entries)}`);
      await delay(100, undefined, { signal: t.signal });
    }
  };
  await submit("review_hits <- 0L");
  assert.equal(backend.hasCapability(session, 'member-inspection-search-path'), true);
  assert.equal(backend.hasCapability(session, 'member-inspection-package-owner'), true);
  await submit('data.frame <- 42');
  const identity = target => backend.inspectMemberNames(session, { root: 'data.frame', steps: [], target });
  assert.deepEqual(await identity('binding'), { status: 'opaque' });
  assert.deepEqual(await identity('function-binding'), { status: 'package', packageName: 'base' });
  await submit('rm(data.frame)');
  assert.deepEqual(await inspect('iris', '$'), { status: 'package', packageName: 'datasets' }, 'lazy package datasets remain unforced');
  assert.deepEqual(await inspect('data.frame', 'source'), { status: 'package', packageName: 'base' });
  await expectPackageMember('iris$', 'Sepal.Length');
  assert.deepEqual(await inspect('iris', 'binding'), { status: 'package', packageName: 'datasets' });
  await expectPackageMember('iris[1,,drop=FALSE]$', 'Sepal.Length');
  assert.deepEqual((await complete('data.frame(fake=1)$')).map(x => x.insert), ['fake']);
  for (const name of ['review_attached', 'package:datasets']) {
    // Even a spoofed package name cannot authorize a namespace's different object.
    await submit(`attach(list(iris=list(actual=1), data.frame=function(...) { review_hits <<- review_hits+1L; list(actual=1) }), name=${JSON.stringify(name)})`);
    assert.deepEqual((await inspect('iris', '$')).names, ['actual']);
    assert.equal((await inspect('data.frame', 'source')).status, 'source');
    assert.deepEqual((await complete('iris$')).map(x => x.insert), ['actual']);
    assert.deepEqual(await inspect('iris', 'binding'), { status: 'opaque' });
    for (const text of ['iris[1,,drop=FALSE]$', '(iris[seq_len(1),,drop=FALSE])$', 'iris[[identity(1)]]$']) {
      assert.deepEqual(await complete(text), [], text);
    }
    assert.deepEqual((await complete('data.frame(fake=1)$')).map(x => x.insert), ['actual']);
    await submit('data.frame <- 1');
    assert.deepEqual((await complete('data.frame(fake=1)$')).map(x => x.insert), ['actual'],
      'bare function lookup skips a non-callable global and finds the attached closure');
    await submit(`rm(data.frame); stopifnot(review_hits == 0L); detach(${JSON.stringify(name)})`);
  }
  for (const setup of [
    'assign("iris", list(actual=1), envir=inherited_env); assign("data.frame", local({ function(...) list(actual=1) }), envir=inherited_env)',
    'makeActiveBinding("iris", function() { review_hits <<- review_hits+1L; list(actual=1) }, inherited_env); makeActiveBinding("data.frame", function() { review_hits <<- review_hits+1L; function(...) list(actual=1) }, inherited_env)',
    'delayedAssign("iris", { review_hits <<- review_hits+1L; list(actual=1) }, assign.env=inherited_env); delayedAssign("data.frame", { review_hits <<- review_hits+1L; function(...) list(actual=1) }, assign.env=inherited_env)',
  ]) {
    await submit('inherited_env <- attach(NULL, name="review_inherited"); ' + setup);
    if (setup.startsWith('assign')) {
      assert.deepEqual((await complete('iris$')).map(x => x.insert), ['actual']);
    } else {
      assert.deepEqual(await complete('iris$'), []);
    }
    assert.deepEqual(await complete('iris[1,,drop=FALSE]$'), [], 'computed roots preserve inherited refusals');
    assert.deepEqual(await complete('data.frame(fake=1)$'), [], 'uninspectable inherited callables stay opaque');
    assert.deepEqual((await complete('data.frame <- function(...) list(draft=1)\ndata.frame(fake=1)$')).map(x => x.insert), ['draft']);
    await submit('stopifnot(review_hits == 0L); detach("review_inherited")');
  }
  assert.deepEqual((await complete('data.frame(fake=1)$')).map(x => x.insert), ['fake'], 'detach restores package lookup');

  await submit('iris <- data.frame(actual=1); computed_index <- function() { review_hits <<- review_hits+1L; 1L }');
  for (const text of ['iris[1,,drop=FALSE]$', 'iris[computed_index(),,drop=FALSE]$']) {
    assert.deepEqual((await complete(text)).map(x => x.insert), ['actual'], text);
    assert.deepEqual((await complete('iris <- data.frame(draft=1)\n' + text)).map(x => x.insert), ['actual'],
      'the live frame wins when the selection preserves its columns');
  }
  await submit('stopifnot(review_hits == 0L); rm(iris, computed_index)');

  // The first lookup starts with a cold package index and an unattached namespace.
  await submit(`.libPaths(c(${JSON.stringify(library.replaceAll('\\', '/'))}, .libPaths())); live <- rconsolebindingtest::make_catalog()`);
  lang.refreshWorkspace();
  await lang.workspaceRequest;
  assert.ok(!lang.sessionState.attachedPackages.includes('rconsolebindingtest'));
  await client.syncSessionState(lang.sessionState);
  await expectPackageMember('live$sea', 'search()');
  for (const picker of [false, true]) {
    assert.deepEqual((await complete('live$sea', picker)).map(x => x.insert), ['search()']);
    assert.ok((await complete('live$search(ign', picker)).some(x => x.insert === 'ignore_case = '));
  }
  assert.deepEqual(await inspect('make_catalog', 'binding'), { status: 'missing' });
  assert.ok(!(await complete('make_catal')).some(x => x.insert === 'make_catalog()'));
  assert.deepEqual(await complete('make_catalog()$sea'), []);
  await submit('rm(live)');

  // The draft can introduce a package before it is attached in live R.
  // Load its catalog through explicit namespace completion first.
  const imported = 'library(rconsolebindingtest)\nobj <- api$build()\nobj$fields$';
  await expectPackageMember('rconsolebindingtest::api$build()$fields$', 'id');
  assert.deepEqual(await inspect('api', 'binding'), { status: 'missing' });
  for (const picker of [false, true]) {
    assert.deepEqual((await complete(imported, picker)).map(x => x.insert), ['id']);
  }
  await submit('api <- list()');
  assert.deepEqual(await complete(imported), []);
  await submit('rm(api)');

  await submit(`library(rconsolebindingtest, lib.loc=${JSON.stringify(library.replaceAll('\\', '/'))})`);
  assert.equal(backend.hasCapability(session, 'member-inspection-workspace'), true);
  lang.refreshWorkspace();
  await lang.workspaceRequest;
  const { attachedPackages } = lang.sessionState;
  assert.equal(attachedPackages[0], 'rconsolebindingtest');
  assert.equal(attachedPackages.at(-1), 'base');
  await client.syncSessionState(lang.sessionState);
  assert.deepEqual(await inspect('api$scan', 'arguments'), { status: 'package', packageName: 'rconsolebindingtest' });
  await expectPackageMember('rconsolebindingtest::api$scan(', 'path = ');
  assert.deepEqual((await complete('api$scan(')).map(x => x.insert), ['path = ']);
  for (const picker of [false, true]) {
    assert.deepEqual((await complete('api$build()$run(', picker)).map(x => x.insert), ['input = ']);
  }
  // At a fresh prompt, use only the console's snapshot and the real R host.
  assert.equal(backend.hasCapability(session, 'member-inspection-dollar-class'), true);
  await submit('assign("test f", function(correct) NULL); assign("`test f`", function(wrong) NULL); ' +
    'assign("test$special", function(choice = c("alpha", "beta")) NULL); ' +
    'attach(list(remote_frame = data.frame(unique_remote = 1)), name = "review_data")');
  await submit('live <- make_catalog(); aliasSum <- sum; local_fn <- function(x = c("auto", "manual"), y = {review_hits <<- review_hits + 1L}, mode = base::c("fast", "slow")) x; ' +
    'choice_fn <- function(choice = c("yes", "no"), z = 1i, nested = list(1, 2i), mode = c("fast", "slow")) TRUE; ' +
    'guarded_frame <- setNames(data.frame(x=1), paste0("unique_", "column")); ' +
    'mask_env <- list2env(list(uniqueEnvField = 1)); ' +
    'mask_list <- list(data = data.frame(unique_nested = 1), unique_parent = 2); mask_key <- "data"; mask_pair <- pairlist(unique_pair = 1); ' +
    'makeActiveBinding("active", function() {review_hits <<- review_hits + 1L}, mask_env); ' +
    'class(guarded_frame) <- c("review_frame", "data.frame"); ' +
    '`[.review_frame` <- function(...) {review_hits <<- review_hits + 1L; stop("unexpected indexing")}; ' +
    'makeActiveBinding("active_obj", function() { review_hits <<- review_hits+1L; live }, .GlobalEnv); ' +
    'delayedAssign("lazy_obj", { review_hits <<- review_hits+1L; live })');
  const classes = ['item_catalog', 'collection'];
  lang.refreshWorkspace();
  await expectPackageMember('live$', 'search()');
  const { globalenv } = lang.runtimeWorkspace;
  assert.deepEqual(globalenv.live, { type: 'environment', class: classes });
  assert.equal(globalenv.local_fn.type, 'closure');
  assert.match(globalenv.aliasSum.str, /na\.rm/);
  assert.match(globalenv.local_fn.str, /"auto", "manual"/);
  assert.equal(globalenv.choice_fn.str,
    'function(`choice` = `c`("yes", "no"), `z`, `nested`, `mode` = `c`("fast", "slow"))');
  assert.ok((await complete('choice_fn(z')).some(entry => entry.insert === 'z = '));
  for (const name of ['active_obj', 'lazy_obj']) {
    assert.deepEqual(globalenv[name], { type: 'unknown', class: [] });
  }
  for (const picker of [false, true]) {
    assert.deepEqual((await complete('live$search("abc")$', picker)).map(x => x.insert), ['result']);
    assert.ok((await complete('aliasSum(na.', picker)).some(x => x.insert === 'na.rm = '));
    assert.ok((await complete('local_f', picker)).some(x => x.insert === 'local_fn()'));
    assert.deepEqual((await complete('with(guarded_frame, unique_col', picker)).map(x => x.insert), ['unique_column']);
    assert.deepEqual((await complete('with(mask_env, uniqueEnvF', picker)).map(x => x.insert), ['uniqueEnvField']);
    for (const input of ['with(mask_list$data, unique_', 'with(mask_list[["data"]], unique_',
      'with(mask_list[[mask_key]], unique_', 'mask_list[[1]] |> subset(unique_',
      'with(mask_list$data[rows, , drop = FALSE], unique_', 'with(mask_list[[1]][1:2, , drop = FALSE], unique_']) {
      const matches = (await complete(input, picker)).map(x => x.insert);
      assert.ok(matches.includes('unique_nested') && !matches.includes('unique_parent'), input);
    }
    for (staticMode of [false, true]) {
      assert.deepEqual((await complete('choice_fn(choice = "', picker)).map(x => x.insert).sort(), ['no', 'yes']);
      assert.deepEqual((await complete('choice_fn(mode = "', picker)).map(x => x.insert), ['fast', 'slow']);
      for (const input of ['with(remote_frame, unique_rem', 'with(remote_frame, (unique_rem',
        'with(remote_frame, { unique_rem', 'remote_frame |> subset((unique_rem']) {
        const entries = await complete(input, picker, { expectedInsert: 'unique_remote' });
        assert.deepEqual(entries.map(x => x.insert), ['unique_remote'], input);
      }
    }
    assert.deepEqual((await complete('`test f`(', picker)).map(x => x.insert), ['correct = ']);
    assert.deepEqual((await complete('`test\\x20f`(', picker)).map(x => x.insert), ['correct = ']);
    assert.deepEqual((await complete('`test$special`(choice = "', picker)).map(x => x.insert), ['alpha', 'beta']);
    assert.deepEqual((await complete('with(mask_pair, unique_pa', picker)).map(x => x.insert), ['unique_pair']);
    assert.deepEqual((await complete('local_fn(x = "', picker)).map(x => x.insert), ['auto', 'manual']);
    assert.deepEqual((await complete('local_fn(mode = "', picker)).map(x => x.insert), ['fast', 'slow']);
  }
  assert.deepEqual((await complete('`test f` <- function(draft) NULL\n`test f`(')).map(x => x.insert), ['draft = ']);
  await submit('detach("review_data"); rm(list=c("test f", "`test f`", "test$special"))');
  await submit('stopifnot(review_hits == 0L); rm(active_obj, lazy_obj, local_fn, choice_fn, aliasSum, guarded_frame, mask_env, mask_list, mask_pair, `[.review_frame`)');
  lang.refreshWorkspace();
  await lang.workspaceRequest;
  assert.equal(Object.hasOwn(lang.runtimeWorkspace.globalenv, 'local_fn'), false);
  assert.equal(fs.existsSync(path.join(cwd, 'accessor-called')), false);
  assert.equal(fs.existsSync(path.join(cwd, 'active-called')), false);
  await submit('sales <- data.frame(sale_price = 1:3, region = letters[1:3]); ix <- 1:2');
  await submit('df <- data.table::as.data.table(iris); computed_index <- function() { review_hits <<- review_hits + 1L; 1:100 }');
  await submit('library(magrittr); pipe_box <- list(run = function(actual_arg, option) actual_arg, nested = list(run = function(inner) inner)); ' +
    '. <- list(apply_box = function(x) names(x), run = function(unrelated_arg) NULL); ' +
    'indices <- c(1L, 2L); selected <- df$Sepal.Width > 3; tables <- list(data = df, Sepal.Width.mean = mean(df$Sepal.Width))');
  await submit('row_table <- data.table::data.table(code = c("a", "b"), nested = list(list(first=1), list(second=2)), key = "code"); ' +
    'row_frame <- as.data.frame(row_table); row_number <- 2L; one <- data.frame(alpha = 1:3); ' +
    'duplicates <- data.frame(onlythis = 1:2, onlythis = 3:4, check.names = FALSE)');
  await submit('guarded_table <- structure(df, class = c("review_table", class(df))); ' +
    '`[.review_table` <- function(x, ...) { review_hits <<- review_hits + 1L; stop("indexing ran") }');
  lang.refreshWorkspace();
  await lang.workspaceRequest;
  await client.syncSessionState(lang.sessionState);
  for (staticMode of [false, true]) for (const picker of [false, true]) {
    const columns = ['Petal.Length', 'Petal.Width', 'Sepal.Length', 'Sepal.Width', 'Species'];
    for (const input of ['sales[ix, ]$sa', 'sales |> _[ix, ]$sa', 'sales[computed_index(), ]$sa']) {
      assert.deepEqual((await complete(input, picker)).map(x => x.insert), ['sale_price'], input);
    }
    if (staticMode) {
      for (const input of ['data.frame(alpha_item = 1) |> _$alpha_i',
        'draft_rows <- data.frame(alpha_item = 1, beta_item = 2); draft_rows[1, ] |> _$alpha_i']) {
        const entries = await complete(input, picker, { expectedInsert: 'alpha_item' });
        assert.deepEqual(entries.map(x => x.insert), ['alpha_item'], input);
      }
    }
    for (const input of ['df$', 'df[1]$', 'df[1:100]$', 'df[Sepal.Width > 3]$', 'df[computed_index()]$']) {
      const entries = await complete(input, picker, { expectedInsert: 'Species' });
      assert.deepEqual(entries.map(x => x.insert).sort(), columns, input);
    }
    assert.deepEqual((await complete('df[2]$Sepal.Wi', picker)).map(x => x.insert), ['Sepal.Width']);
    for (const [input, expectedInsert] of [
      ['df[1:100][, key', 'keyby = '],
      ['tables$data[Sepal.Width > 3][, .S', '.SD'],
      ['df[computed_index()][, .SD, .SDc', '.SDcols = '],
      ['df[1:100] |> _[, key', 'keyby = '],
      ['df[Sepal.Width > 3] %>% .[, key', 'keyby = '],
      ['tables$data %>% .[indices] %>% .[, .S', '.SD'],
      ['df[1:100, ] %>% .[, key', 'keyby = '],
      ['df[indices][, .SD, .SDcols = Sepal.Wi', '"Sepal.Width"'],
    ]) {
      await complete(input, picker, { expectedInsert });
    }
    for (const input of ['df[1:100]$Sepal.Wi', 'df[1:100][["Sepal.Wi', 'df[1:100][, Sepal.Wi',
      'df[.N]$Sepal.Wi', 'df[.N][["Sepal.Wi', 'df[.N][, Sepal.Wi', 'df[.N] |> _$Sepal.Wi',
      'tables |> _$data |> with(Sepal.Wi', 'tables %>% .$data %>% with(Sepal.Wi',
      'tables |> _[["data"]] |> subset(Sepal.Wi', 'tables %>% .$data %>% .[.N] %>% .$Sepal.Wi',
      'df[indices]$Sepal.Wi', 'df[selected][["Sepal.Wi', 'tables$data[indices][, Sepal.Wi',
      'df[selected] |> _$Sepal.Wi', 'df[indices] %>% { .$Sepal.Wi',
      'df[1:100][, Sepal.Length + Sepal.Wi', 'df[1:100][Sepal.Length > 5 & Sepal.Wi',
      'with(df[1:100], Sepal.Wi']) {
      const entries = await complete(input, picker, { expectedInsert: 'Sepal.Width' });
      assert.deepEqual(entries.map(x => x.insert), ['Sepal.Width'], input);
    }
    assert.deepEqual((await complete('row_table[2] |> _$co', picker)).map(x => x.insert), ['code']);
    assert.deepEqual((await complete('row_table[i = 2] |> _$co', picker)).map(x => x.insert), ['code']);
    for (const input of ['pipe_box |> _$ru', 'pipe_box |> _$nested$ru', 'pipe_box |> _[[2]]$ru']) {
      const entries = await complete(input, picker);
      assert.deepEqual(entries.map(x => x.insert), ['run'], input);
      assert.match(entries[0].label, /symbol-function/);
    }
    assert.deepEqual((await complete('pipe_box$ru', picker)).map(x => x.insert), ['run()']);
    assert.deepEqual((await complete('pipe_box |> .$', picker)).map(x => x.insert).sort(), ['apply_box()', 'run()']);
    assert.deepEqual((await complete('pipe_box %>% .$ru', picker)).map(x => x.insert), ['run()']);
    assert.deepEqual((await complete('pipe_box %>% (.$app', picker)).map(x => x.insert), ['apply_box()']);
    for (const [input, expected] of [
      ['pipe_box %>% { .$run(', ['actual_arg = ', 'option = ']],
      ['pipe_box %>% { `.`$run(', ['actual_arg = ', 'option = ']],
      ['pipe_box %>% (.$run(', ['unrelated_arg = ']],
      ['pipe_box %>% .$run(', ['option = ']],
      ['pipe_box %>% { .$nested$run(', ['inner = ']],
      ['pipe_box$nested %>% { .$run(', ['inner = ']],
      ['pipe_box %>% { .[["nested"]]$run(', ['inner = ']],
      ['pipe_box %>% { .$nested %>% { .$run(', ['inner = ']],
      ['pipe_box %>% { .$run(1) }; .$run(', ['unrelated_arg = ']],
    ]) {
      assert.deepEqual((await complete(input, picker)).map(x => x.insert), expected, input);
    }
    for (const input of ['df %>% { .[["', 'df %>% { sum(.[["', 'df %>% with(.[["', 'df %>% transform(x = .[["',
      'df %>% .[.[["', 'df %>% .[!is.na(.[["']) {
      const entries = await complete(input, picker, { expectedInsert: 'Species' });
      assert.deepEqual(entries.map(x => x.insert).sort(), columns, input);
    }
    for (const input of ['df |> transform(x = .[["', 'df %>% .[1, ] + .[["']) {
      const globalDot = await complete(input, picker, { expectedInsert: 'apply_box' });
      assert.deepEqual(globalDot.map(x => x.insert).sort(), ['apply_box', 'run'], input);
    }
    assert.deepEqual((await complete('df %>% .[.$Sepal.Wi', picker)).map(x => x.insert), ['Sepal.Width']);
    for (const input of ['df %>% { .[, sum(Sepal.Wi', 'df %>% { with(., Sepal.Wi',
      'df %>% { . |> with(Sepal.Wi', 'df %>% { . |> _$Sepal.Wi']) {
      const entries = await complete(input, picker, { expectedInsert: 'Sepal.Width' });
      assert.ok(entries.some(x => x.insert === 'Sepal.Width'), input);
    }
    for (const input of ['df %>% .$Sepal.Length + .$', 'df |> _$Sepal.Length + .$']) {
      assert.deepEqual((await complete(input, picker)).map(x => x.insert).sort(), ['apply_box()', 'run()'], input);
    }
    assert.deepEqual((await complete('df %>% { row_frame %>% .$code + .$Sepal.Wi', picker)).map(x => x.insert), ['Sepal.Width']);
    assert.deepEqual((await complete('df[2] %>% { .$Sepal.Wi', picker)).map(x => x.insert), ['Sepal.Width']);
    if (staticMode) {
      const entries = await complete('live |> _$sea', picker, { expectedInsert: 'search' });
      assert.match(entries.find(x => x.insert === 'search').label, /symbol-method/);
      const nested = await complete('live %>% { . |> _$sea', picker, { expectedInsert: 'search' });
      assert.match(nested.find(x => x.insert === 'search').label, /symbol-method/);
      for (const input of ['live %>% .$sea', 'live %>% { .$sea', 'live %>% { .$limit(2)$sea']) {
        const methods = await complete(input, picker, { expectedInsert: 'search()' });
        assert.match(methods.find(x => x.insert === 'search()').label, /symbol-method/, input);
      }
      assert.ok((await complete('live %>% { .$search(ign', picker)).some(x => x.insert === 'ignore_case = '));
      assert.deepEqual((await complete('live %>% { .$search("x")$', picker)).map(x => x.insert), ['result']);
    }
    assert.deepEqual((await complete('one[1, , drop = FALSE]$al', picker)).map(x => x.insert), ['alpha']);
    assert.deepEqual((await complete('one[1, , drop = FALSE] |> _$al', picker)).map(x => x.insert), ['alpha']);
    for (const input of ['duplicates[1, ] |> _$onlyth', 'duplicates[1, ] %>% .$onlyth', 'with(duplicates[1, ], onlyth']) {
      assert.deepEqual((await complete(input, picker)).map(x => x.insert), ['onlythis'], input);
    }
    assert.deepEqual((await complete('row_frame[1, ][1] |> _$co', picker)).map(x => x.insert), ['code']);
    for (const input of ['guarded_table[1, ] |> _$Sepal.Wi', 'guarded_table[1, , drop = FALSE] %>% .$Sepal.Wi',
      'guarded_table[1, ] |> _[["Sepal.Wi', 'guarded_table[1, ] %>% { .[["Sepal.Wi']) {
      assert.deepEqual(await complete(input, picker, { suppressed: true }), [], input);
    }
    if (!picker) {
      for (const input of ['row_frame %||% df |> _$Sepal.Wi', 'row_frame %||% df %>% .$Sepal.Wi',
        'pipe_box %>% lapply(function(.) .$ru', 'pipe_box %>% lapply(function(.) .$run(',
        'row_frame %||% pipe_box %>% { .$run(']) {
        assert.deepEqual(await complete(input), [], input);
      }
      assert.deepEqual(await complete('pipe_box %>% tail(1) %>% { .$run('), []);
      assert.deepEqual(await complete('row_table[j = .(nested)] |> _$co'), []);
      assert.ok(!(await complete('with(row_table[j = .(nested)], cod')).some(x => x.insert === 'code'));
      assert.deepEqual(await complete('one[1, ]$al'), []);
      assert.deepEqual(await complete('one[1, ] |> _$al'), []);
      assert.deepEqual(await complete('row_frame[1][1, ] |> _$co'), []);
      assert.deepEqual(await complete('guarded_table[1]$'), []);
      for (const input of ['guarded_table[1:100]$', 'row_table[1:2, .(nested)]$co',
        'row_table[1:2]$nested[[1]]$', 'row_frame[1:1]$nes']) {
        assert.deepEqual(await complete(input), [], input);
      }
      for (const receiver of ['row_table[row_number]', 'row_table[code == "b"]', 'row_table["b"]',
        'row_frame[2, ]', 'row_table |> tail(1)']) {
        const input = receiver + ' |> _[[2]][[1]]$';
        assert.deepEqual(await complete(input), [], input);
      }
      assert.deepEqual((await complete('row_table |> _[[2]][[1]]$')).map(x => x.insert), ['first']);
    }
  }
  const filteredMembers = ['df[1:2]$Sepal.Wi', 'df[1:2] |> _$Sepal.Wi', 'df[1:2] %>% .$Sepal.Wi', 'sales[ix, ]$sa'];
  const filteredKeys = ['df[1:2][["Sepal.Wi', 'df[1:2] |> _[["Sepal.Wi', 'df[1:2] %>% { .[["Sepal.Wi'];
  for (const [operator, inputs] of [['$', filteredMembers], ['[[', filteredKeys],
    ['[', [...filteredMembers, ...filteredKeys, 'df[1:2, , drop = FALSE] |> _$Sepal.Wi',
      'df[1:2][, Sepal.Wi', 'df[1:2] %>% .[, Sepal.Wi']]]) {
    await submit(`assign("${operator}", function(...) { review_hits <<- review_hits + 1L; 100 }, .GlobalEnv)`);
    for (const input of inputs) for (staticMode of [false, true]) for (const picker of [false, true]) {
      assert.deepEqual(await complete(input, picker, { suppressed: true }), [], input);
    }
    await submit(`rm(list="${operator}", envir=.GlobalEnv)`);
    for (const input of inputs) {
      const expectedInsert = input.startsWith('sales') ? 'sale_price' : 'Sepal.Width';
      assert.deepEqual((await complete(input, false, { expectedInsert })).map(x => x.insert), [expectedInsert]);
    }
  }
  await submit('stopifnot(review_hits == 0L, identical(as.data.frame(df), iris)); detach("package:magrittr"); ' +
    'rm(sales, ix, guarded_table, `[.review_table`, row_table, row_frame, row_number, one, duplicates, pipe_box, computed_index, indices, selected, tables, .); cat("ROW_INSPECTION_VERIFIED\\n")');
  assert.match(output, /ROW_INSPECTION_VERIFIED/);
  await submit('DT <- data.table::data.table(amount = 1:2, unique_column = 1:2); df <- as.data.frame(DT); wide <- as.data.frame(setNames(as.list(1:1001), paste0("widecol", 1:1001)))');
  await submit('mask_box <- list(df = datasets::iris, tbl = DT); mask_column <- "Sepal.Width"');
  lang.refreshWorkspace();
  await lang.workspaceRequest;
  assert.deepEqual(lang.runtimeWorkspace.globalenv.DT, { type: "list", class: ["data.table", "data.frame"] });
  const wideNames = await inspect('wide', 'columns');
  assert.equal(wideNames.names.length, 1000);
  assert.equal(wideNames.names.at(-1), 'widecol1000');
  assert.deepEqual((await complete('with(wide, widecol1000')).map(x => x.insert), ['widecol1000']);
  for (staticMode of [false, true]) for (const picker of [false, true]) {
    for (const [input, expected] of [
      ['with(mask_box[["df"]][1], Sepal.', ['Sepal.Length']],
      ['with(mask_box[["df"]][1, ], Sepal.', ['Sepal.Length', 'Sepal.Width']],
      ['mask_box$df[mask_column] |> subset(Sepal.', ['Sepal.Width']],
      ['with(mask_box$df[, 2, drop = FALSE], Sepal.', ['Sepal.Width']],
      ['with(mask_box$tbl[1], unique_co', ['unique_column']],
      ['mask_box$tbl[2][1]$unique_co', ['unique_column']],
      ['mask_box$df[1]$Sepal.', ['Sepal.Length']],
      ['DT[1] |> _[["unique_co', ['unique_column']],
      ['mask_box$tbl[amount > 1] |> _[["unique_co', ['unique_column']],
      ['mask_box$df[1] |> _[["Sepal.', ['Sepal.Length']],
    ]) {
      const entries = await complete(input, picker, { expectedInsert: expected[0] });
      assert.deepEqual(entries.map(x => x.insert).sort(), expected, input);
    }
    if (!picker) {
      assert.deepEqual(await complete('with(mask_box[["df"]][1], Sepal.Wi'), []);
      assert.deepEqual(await complete('with(mask_box$tbl[, 1, drop = FALSE], unique_co'), []);
    }
    for (const input of ['wide$widecol99', 'wide[["widecol99']) {
      const entries = await complete(input, picker, { expectedInsert: 'widecol999' });
      assert.equal(entries.length, 11, input);
      assert.ok(entries.some(x => x.insert === 'widecol999'), input);
    }
  }
  await submit('`[` <- `[[` <- function(...) { review_hits <<- review_hits+1L; stop("masked") }');
  for (const input of ['with(df, unique_co', 'subset(df, unique_co', 'with(DT[amount > 1], unique_co',
    'DT[1:2] |> subset(unique_co', 'DT[1][, sum(unique_co']) {
    assert.deepEqual((await complete(input)).map(x => x.insert), ['unique_column'], input);
  }
  await submit('rm(`[`, `[[`, wide, DT, df, mask_box, mask_column); stopifnot(review_hits == 0L)');
  await submit('big_frame <- data.table::data.table(unique_big = 1); list2env(setNames(as.list(1:1001), paste0("review_var_", 1:1001)), .GlobalEnv)');
  const limited = await inspect('.GlobalEnv', 'workspace');
  assert.equal(limited.workspace.globalenv, undefined);
  assert.deepEqual(limited.workspace.search, attachedPackages.map(pkg => 'package:' + pkg));
  lang.updateSessionData(limited.workspace);
  assert.deepEqual((await complete('with(big_frame, unique_b')).map(x => x.insert), ['unique_big']);
  assert.deepEqual((await complete('with(big_frame[unique_big > 1], unique_b')).map(x => x.insert), ['unique_big']);
  assert.deepEqual((await complete('big_frame[1:2] |> subset(unique_b')).map(x => x.insert), ['unique_big']);
  assert.deepEqual((await complete('big_frame[, sum(unique_b')).map(x => x.insert), ['unique_big']);
  assert.deepEqual((await complete('live$sea')).map(x => x.insert), ['search()']);
  assert.deepEqual((await complete('live$search("abc")$')).map(x => x.insert), ['result']);
  await submit('rm(big_frame, list=paste0("review_var_", 1:1001))');
  // Stay below the binding cap but exhaust the byte or time budget during
  // enumeration. Attached packages must survive either limit.
  await submit('large_fn <- function(x) x; formals(large_fn) <- list(x=strrep("x", 3800)); ' +
    'list2env(setNames(rep(list(large_fn), 300), paste0("review_fn_", 1:300)), .GlobalEnv)');
  const large = await inspect('.GlobalEnv', 'workspace');
  assert.deepEqual(large.workspace, { search: limited.workspace.search });
  await submit('rm(large_fn, list=paste0("review_fn_", 1:300))');
  lang.refreshWorkspace();
  await lang.workspaceRequest;
  const evidence = await inspect('live', 'dollar-class');
  const { packagePath, ...identityFields } = evidence.dollarClass;
  assert.deepEqual(identityFields, { packageName: 'rconsolebindingtest', version: '1.0', classes });
  // Windows may give Node an 8.3 temp path while R reports the long path.
  assert.equal(fs.realpathSync.native(packagePath), fs.realpathSync.native(path.join(library, 'rconsolebindingtest')));
  assert.deepEqual(evidence.names.sort(), ['internal', 'size']);
  await expectPackageMember('live$', 'search()');
  for (const picker of [false, true]) {
    const entries = await complete('live$', picker, { expectedInsert: 'search()' });
    assert.ok(entries.some(item => item.insert === 'size'));
    assert.match(entries.find(item => item.insert === 'search()').label, /symbol-method/);
    assert.deepEqual((await complete('live$sea', picker)).map(x => x.insert), ['search()']);
    assert.ok((await complete('live$search(ignore', picker)).some(x => x.insert === 'ignore_case = '));
    assert.deepEqual((await complete('live$search("abc")$', picker)).map(x => x.insert), ['result']);
  }
  await submit('box <- list(item=live); holder <- list(box=box); key <- "item"; ' +
    'methods::setClass("CatalogHolder", slots=c(item="ANY")); wrapped <- methods::new("CatalogHolder", item=live); ' +
    'wide_catalog <- structure(c(as.list(setNames(1:1000,paste0("n",1:1000))),list(search=42)), class=class(live))');
  lang.refreshWorkspace();
  await lang.workspaceRequest;
  const partial = await inspect('wide_catalog', 'dollar-class');
  assert.equal(partial.names.length, 1000);
  assert.equal(partial.dollarClass, undefined, 'partial storage cannot establish absence of search');
  for (const path of ['box$item', 'box[["item"]]', 'holder$box[[1]]', 'box[[key]]', 'wrapped@item']) {
    assert.deepEqual((await inspect(path, 'dollar-class')).dollarClass, evidence.dollarClass);
    for (const picker of [false, true]) {
      assert.deepEqual((await complete(path + '$sea', picker)).map(x => x.insert), ['search()'], path);
      assert.ok((await complete(path + '$search(ign', picker)).some(x => x.insert === 'ignore_case = '), path);
      assert.deepEqual((await complete(path + '$search("abc")$', picker)).map(x => x.insert), ['result'], path);
      assert.ok((await complete(path + '$limit(2)$search(pat', picker)).some(x => x.insert === 'pattern = '), path);
    }
  }
  for (const path of ['(live)', '(box$item)', '(box)$item', '(box)[[key]]', '((holder)$box)[[1]]']) {
    assert.deepEqual((await complete(path + '$sea')).map(x => x.insert), ['search()'], path);
    assert.ok((await complete(path + '$search(ign')).some(x => x.insert === 'ignore_case = '), path);
    assert.ok((await complete(path + '$limit(2)$search(pat')).some(x => x.insert === 'pattern = '), path);
  }
  // The native selector reads global key. A draft binding changes the
  // selected value, including when the draft only declares a formal.
  for (const prefix of ['key <- "other"\n', 'function(key) ']) {
    for (const suffix of ['$sea', '$search(', '$limit(2)$sea', '$limit(2)$search(']) {
      const input = prefix + 'box[[key]]' + suffix;
      assert.deepEqual(await complete(input), [], input);
    }
    for (const path of ['box$item', 'box[["item"]]']) {
      assert.deepEqual((await complete(prefix + path + '$sea')).map(x => x.insert), ['search()']);
    }
  }
  assert.deepEqual(await complete('`[[` <- function(x, i) list()\nbox[[key]]$sea'), []);
  assert.deepEqual(await complete('`(` <- function(x) list()\n(live)$sea'), []);
  await submit('assign("(", function(x) {review_hits <<- review_hits + 1L; list()}, .GlobalEnv)');
  lang.refreshWorkspace();
  await lang.workspaceRequest;
  for (const input of ['(live)$sea', '(live)$search(', '(live$limit(1))$sea', '(box$item)$limit(1)$sea',
    '(box)$item$sea', '(box)[[key]]$search(']) {
    assert.deepEqual(await complete(input), [], input);
  }
  assert.deepEqual((await complete('live$sea')).map(x => x.insert), ['search()']);
  await submit('rm(list="(", envir=.GlobalEnv); stopifnot(review_hits == 0L)');
  lang.refreshWorkspace();
  await lang.workspaceRequest;
  assert.deepEqual(await complete('box[[unknown()]]$sea'), []);
  assert.deepEqual(await complete('box <- unknown_factory()\nbox$item$limit(2)$sea'), []);
  // The stored path ends at live. The inferred suffix can depend on
  // operators and constructors that are independently masked in the session.
  const inferred = [
    ['live$search(1)[1]$res', 'result'],
    ['live$search(list(inner=1))[[1]]$inn', 'inner'],
    ['live$search(list(run=function(secret) NULL))[[1]]$run(sec', 'secret = '],
    ['live$search(data.frame(real=1))$result$re', 'real'],
  ];
  for (const [input, expected] of inferred) {
    assert.ok((await complete(input)).some(entry => entry.insert === expected), input);
  }
  // Native 0.3.22 cannot infer every namespace-qualified constructor.
  // A masked bare function must leave the qualified provider result intact.
  const qualifiedInput = 'live$search(base::data.frame(real=1))$result$re';
  const qualifiedResult = await complete(qualifiedInput);
  await submit('`[` <- `[[` <- data.frame <- function(...) {review_hits <<- review_hits + 1L; list(otherfield=3L)}');
  lang.refreshWorkspace();
  await lang.workspaceRequest;
  for (const [input, unexpected] of inferred) {
    assert.ok(!(await complete(input)).some(entry => entry.insert === unexpected), input);
  }
  for (const picker of [false, true]) {
    assert.deepEqual((await complete('live$limit(data.frame(x=1))$sea', picker)).map(x => x.insert), ['search()']);
    assert.deepEqual((await complete('live$search(list(real=1))$result$re', picker)).map(x => x.insert), ['real']);
  }
  assert.deepEqual(await complete(qualifiedInput), qualifiedResult);
  await submit('rm(`[`, `[[`, data.frame); stopifnot(review_hits == 0L)');
  lang.refreshWorkspace();
  await lang.workspaceRequest;
  // Method inference can use the class of an ordinary stored field without
  // evaluating the accessor, predicate, active fields or lazy bindings.
  await submit('assign("internal", rconsolebindingtest:::make_result(), envir=live); ' +
    'delayedAssign("later", {review_hits <<- review_hits + 1L; live}, assign.env=live)');
  assert.deepEqual((await inspect('live', 'dollar-class')).dollarClass.fieldClasses,
    [{ name: 'internal', classes: ['result_table'] }]);
  for (const picker of [false, true]) {
    for (const expr of ['live$filter_rows(1 > 0)', 'live$filter_rows(api$scan("x") > 2)',
      'live$filter_rows(live$size > 0)', 'live$filter_rows(settings$limit > 0)']) {
      assert.deepEqual((await complete(expr + '$sea', picker)).map(x => x.insert), ['search()'], expr);
      assert.ok((await complete(expr + '$search(pat', picker)).some(x => x.insert === 'pattern = '), expr);
    }
    assert.deepEqual((await complete('print(1); live$sea', picker, { expectedInsert: 'search()' }))
      .map(x => x.insert), ['search()']);
  }
  await submit('stopifnot(review_hits == 0L); rm(list="later", envir=live); assign("internal", 1, envir=live)');
  assert.deepEqual(await complete('live$filter_rows(TRUE)$sea'), []);
  // An inherited package accessor can coexist with bound R6 methods.
  // Method labels and formals use stored closure metadata.
  await submit('Parent <- R6::R6Class("item_catalog", public=list(parent_method=function(x={ review_hits <<- review_hits + 1L; 1 }) NULL)); ' +
    'Child <- R6::R6Class("Child", inherit=Parent, public=list(read_record=function(key) NULL), ' +
    'active=list(count=function() { review_hits <<- review_hits + 1L; 1 })); reader <- Child$new()');
  lang.refreshWorkspace();
  await lang.workspaceRequest;
  const reader = await inspect('reader', 'dollar-class');
  assert.equal(reader.dollarClass.dispatchIndex, 1);
  assert.equal(reader.kinds[reader.names.indexOf('count')], 0);
  assert.equal((await inspect('reader$read_record', 'arguments')).status, 'suppressed');
  for (const picker of [false, true]) {
    const methods = (await complete('reader$', picker)).map(x => x.insert);
    assert.ok(methods.includes('read_record()') && methods.includes('parent_method()'));
    assert.ok(methods.includes('count'));
    assert.deepEqual((await complete('reader$read_record(', picker)).map(x => x.insert), ['key = ']);
    assert.deepEqual((await complete('reader$parent_method(', picker)).map(x => x.insert), ['x = ']);
  }
  staticMode = false;
  assert.deepEqual((await complete('reader$read_rec')).map(x => x.insert), ['read_record']);
  assert.deepEqual(await complete('reader$read_record('), []);
  staticMode = true;
  await submit('stopifnot(review_hits == 0L); rm(reader, Parent, Child)');
  lang.refreshWorkspace();
  await lang.workspaceRequest;
  for (const picker of [false, true]) {
    assert.ok((await complete('live$limit(2)$search(patt', picker)).some(x => x.insert === 'pattern = '));
  }
  assert.deepEqual((await complete('live <- list(search=function(draft)NULL)\nlive$search(')).map(x => x.insert),
    ['draft = ']);
  assert.deepEqual(await complete('live <- unknown_factory()\nlive$limit(2)$'), []);
  staticMode = false;
  assert.deepEqual(await complete('live$sea'), []);
  staticMode = true;
  await submit('assign("search", 42, envir=live)');
  assert.deepEqual((await complete('live$sea')).map(x => x.insert), ['search']);
  assert.deepEqual(await complete('live$search('), []);
  assert.deepEqual(await complete('live$search("abc")$'), []);
  assert.deepEqual((await complete('box$item$sea')).map(x => x.insert), ['search']);
  assert.deepEqual(await complete('box$item$search('), []);
  assert.deepEqual((await complete('live$limit(2)$sea')).map(x => x.insert), ['search()']);
  assert.equal(fs.existsSync(path.join(cwd, 'accessor-called')), false);
  assert.equal(fs.existsSync(path.join(cwd, 'active-called')), false);
  await submit('rm(list="search",envir=live); invisible(live$search)');
  assert.deepEqual((await inspect('live', 'dollar-class')).dollarClass, evidence.dollarClass,
    'a forced package registration still supplies the same accessor');
  await submit('registerS3method("$","item_catalog",function(x,name) { review_hits <<- review_hits+1L; 42 },envir=asNamespace("base"))');
  assert.equal((await inspect('live', 'dollar-class')).dollarClass, undefined);
  assert.deepEqual(await complete('live$sea'), []);
  assert.deepEqual(await complete('live$search('), []);
  await submit('rm(live)');
  lang.refreshWorkspace();
  await lang.workspaceRequest;

  // Once the export is materialized, native traversal stops at the custom
  // accessor. Its verified package identity still permits static completion.
  await submit('invisible(catalog); `$.review_catalog` <- function(x, name) { review_hits <<- review_hits+1L; unclass(x)[[name]] }');
  assert.deepEqual(await inspect('catalog', 'binding'), { status: 'package', packageName: 'rconsolebindingtest' });
  assert.deepEqual(await inspect('catalog$options', '$'), { status: 'suppressed', reason: 'unsafe-dispatch' });
  assert.deepEqual(await inspect('catalog$scan', 'arguments'), { status: 'suppressed', reason: 'unsafe-dispatch' });
  assert.deepEqual((await complete('rconsolebindingtest::catalog$scan(')).map(x => x.insert), ['path = ']);
  assert.deepEqual((await complete('rconsolebindingtest::catalog$options$')).map(x => x.insert), ['delimiter']);
  assert.deepEqual((await complete('catalog$options$')).map(x => x.insert), ['delimiter']);
  assert.deepEqual((await complete('catalog$scan(')).map(x => x.insert), ['path = ']);
  logs.length = 0;
  assert.deepEqual(await complete('catalog$missing('), []);
  assert.ok(logs.some(line => line.includes("could run a custom method")), logs.join("\n"));
  // The language server sees a full package list. R attaches only selected exports.
  await submit(`library(rconsolebindingother, exclude="catalog", lib.loc=${JSON.stringify(library.replaceAll('\\', '/'))})`);
  await client.syncSessionState({ attachedPackages: ['rconsolebindingother', ...attachedPackages] });
  await expectPackageMember('rconsolebindingother::catalog$scan(', 'otherarg = ');
  assert.deepEqual(await inspect('catalog', 'binding'), { status: 'package', packageName: 'rconsolebindingtest' });
  for (const picker of [false, true]) {
    assert.deepEqual((await complete('catalog$options$', picker)).map(x => x.insert), ['delimiter']);
    assert.deepEqual((await complete('catalog$scan(', picker)).map(x => x.insert), ['path = ']);
  }
  assert.deepEqual(await complete('catalog <- unknown_factory()\ncatalog$scan('), []);
  await submit('detach("package:rconsolebindingother")');
  await client.syncSessionState({ attachedPackages });

  await submit('built <- structure(list(), class="review_catalog")');
  // Only the requested member must survive removal of a masked package
  // assumption. Check both missing and refused roots, including aliases.
  const intrinsic = 'obj <- head(list(id=1))\nobj$';
  assert.deepEqual((await complete(intrinsic)).map(item => item.insert), ['id']);
  await submit('head <- function(...) { review_hits <<- review_hits+1L; list(local=1) }');
  assert.deepEqual(await complete(intrinsic), []);
  await submit('rm(head)');
  // Each level shares one earlier definition. Expanding every path would
  // exhaust the dependency budget before reaching the last reference.
  const shared = ['x0 <- list(id=1)'];
  for (let i = 1; i <= 7; i++) shared.push(`x${i} <- list(left=x${i - 1}, right=x${i - 1})`);
  const sharedQuery = [...shared, 'x7$'].join('\n');
  for (const picker of [false, true]) {
    assert.deepEqual((await complete(sharedQuery, picker)).map(item => item.insert), ['left', 'right']);
  }
  // A second definition of the same name must still check its own dependencies.
  const redefined = 'part <- list(own=1)\nfirst <- part\npart <- list(tbl=iris)\n' +
    'out <- list(old=first, current=part)\nout$current$tbl$';
  assert.ok((await complete(redefined)).some(item => item.insert === 'Sepal.Length'));
  const inlineReceiver = 'list(tbl=iris)$tbl$';
  const localWrite = 'g <- function() { obj <- list(tbl=iris); obj$foo <- 12; obj$tbl$';
  assert.ok((await complete(inlineReceiver)).some(item => item.insert === 'Sepal.Length'));
  // Local field writes are inferable starting with languageserver 0.3.23.
  const supportsWrite = (await complete('g <- function() { obj <- list(); obj$foo <- 12; obj$'))
    .some(item => item.insert === 'foo');
  if (supportsWrite) assert.ok((await complete(localWrite)).some(item => item.insert === 'Sepal.Length'));
  await submit('iris <- list(local=1L)');
  for (const query of [inlineReceiver, localWrite, redefined]) assert.deepEqual(await complete(query), [], query);
  for (const picker of [false, true]) {
    const independent = supportsWrite
      ? 'g <- function() { obj <- list(tbl=iris); obj$foo <- list(own=1); obj$foo$'
      : 'g <- function() { obj <- list(tbl=iris, foo=list(own=1)); obj$foo$';
    assert.deepEqual((await complete(independent, picker)).map(item => item.insert), ['own']);
  }
  for (const root of ['obj', 'built']) {
    for (const picker of [false, true]) {
      for (const [definition, query, expected] of [
        ['list(data=iris, run=function(limit) NULL)', '$run(', 'limit = '],
        ['list(run=function(limit) iris)', '$run(', 'limit = '],
        ['list(data=iris, summary=list(count=2))', '$summary$', 'count'],
        ['list(run=function(limit) NULL, other=function() iris)', '$run(', 'limit = '],
      ]) {
        const input = root + ' <- ' + definition + '\n' + root + query;
        assert.deepEqual((await complete(input, picker)).map(x => x.insert), [expected], input);
      }
    }
    for (const definition of [
      root + ' <- list(tbl=iris)\n' + root + '$foo <- 1',
      root + ' <- list(tbl=iris)\n' + root + '$foo <- 1\n' + root + '[["bar"]] <- 2',
      'make <- function(x=iris) list(tbl=x)\n' + root + ' <- make()',
      'alias <- iris\nmake <- function(x=alias) list(tbl=x)\n' + root + ' <- make()',
    ]) assert.deepEqual(await complete(definition + '\n' + root + '$tbl$'), [], definition);
    const explicit = 'make <- function(x=iris) list(tbl=x)\n' + root + ' <- make(list(own=1))\n' + root + '$tbl$';
    assert.deepEqual((await complete(explicit)).map(x => x.insert), ['own']);
  }
  await submit('rm(iris)');
  const draft = 'alias <- api\nbuilt <- alias$build()\n';
  const run = 'built$run(', fields = 'built$fields$';
  const defaults = 'make <- function(x=api) x$build()\nbuilt <- make()\n';
  const writes = 'built <- api$build()\nbuilt$extra <- 1\n';
  assert.deepEqual((await complete(defaults + run)).map(x => x.insert), ['input = ']);
  assert.deepEqual((await complete(defaults + fields)).map(x => x.insert), ['id']);
  assert.deepEqual((await complete(draft + run)).map(x => x.insert), ['input = ']);
  assert.deepEqual((await complete(draft + fields)).map(x => x.insert), ['id']);
  for (const setup of [
    'api <- list(build = function() list(run = function(local) NULL))',
    'makeActiveBinding("api", function() { review_hits <<- review_hits+1L; list() }, .GlobalEnv)',
    'delayedAssign("api", { review_hits <<- review_hits+1L; list() })',
  ]) {
    await submit(setup);
    assert.deepEqual(await complete(draft + run), [], setup);
    assert.deepEqual(await complete(draft + fields), [], setup);
    for (const prefix of [defaults, writes]) {
      assert.deepEqual(await complete(prefix + run), [], setup + ': ' + prefix + run);
      assert.deepEqual(await complete(prefix + fields), [], setup + ': ' + prefix + fields);
    }
    const expressions = await complete('input_local <- 1\n' + draft + run + 'inp');
    assert.ok(expressions.some(x => x.insert === 'input_local'), setup);
    assert.ok(!expressions.some(x => x.insert === 'input = '), setup);
    assert.deepEqual((await complete('built <- rconsolebindingtest::api$build()\n' + run)).map(x => x.insert), ['input = ']);
    assert.deepEqual((await complete('api <- list(build=function() list(fields=list(local=1)))\n' + draft + fields))
      .map(x => x.insert), ['local']);
    await submit('rm(api)');
  }
  const namedCall = 'library(rconsolebindingtest)\nbuilt <- build_item()\n' + run;
  assert.deepEqual((await complete(namedCall)).map(x => x.insert), ['resource = ']);
  await submit('build_item <- 1');
  assert.deepEqual((await complete(namedCall)).map(x => x.insert), ['resource = ']);
  await submit('build_item <- function() { review_hits <<- review_hits+1L; list() }');
  assert.deepEqual(await complete(namedCall), []);
  await submit('rm(build_item, built)');
  await submit('catalog <- structure(list(), class="review_catalog")');
  assert.deepEqual(await complete('catalog$options$'), []);
  assert.deepEqual(await complete('catalog$scan('), []);
  assert.deepEqual((await complete('catalog <- list(scan=function(draft) NULL)\ncatalog$scan(')).map(x => x.insert), ['draft = ']);
  await submit('stopifnot(review_hits == 0L); rm(catalog, `$.review_catalog`)');

  for (const setup of [
    'api <- list(scan = base::sum)',
    'api <- list(scan = 1)',
    'api <- list()',
    'api <- list(scan = function() NULL); formals(api$scan) <- as.pairlist(setNames(rep(list(NULL),129L),paste0("arg",seq_len(129L))))',
  ]) {
    await submit(setup);
    assert.deepEqual(await inspect('api$scan', 'arguments'), { status: 'opaque' });
    assert.deepEqual(await complete('api$scan('), [], setup);
    assert.deepEqual((await complete('api <- list(scan=function(draft) NULL)\napi$scan(')).map(x => x.insert), ['draft = ']);
    assert.deepEqual((await complete('rconsolebindingtest::api$scan(')).map(x => x.insert), ['path = ']);
  }
  await submit('api <- list(scan=function(actual) NULL)');
  assert.deepEqual((await complete('api$scan(')).map(x => x.insert), ['actual = ']);
  // A position accepting an expression can also suggest live global symbols.
  assert.deepEqual((await complete('api[[identity("scan")]](')).filter(x => x.insert.endsWith(' = ')), [],
    'computed callable selectors cannot borrow package formals');
  assert.deepEqual(await complete('api[identity(1)]$scan('), [], 'computed method receivers retain their live root');
  assert.deepEqual((await complete('api <- list(scan=function(draft) NULL)\napi[identity(1)]$scan(')).map(x => x.insert), ['draft = ']);
  await submit('rm(api); detach("package:rconsolebindingtest")');
  await client.syncSessionState({ attachedPackages: ['stats', 'graphics', 'grDevices', 'utils', 'datasets', 'methods', 'base'] });

  for (const setup of [
    'makeActiveBinding("iris", function() { review_hits <<- review_hits+1L; list(actual=1) }, .GlobalEnv)',
    'delayedAssign("iris", { review_hits <<- review_hits+1L; list(actual=1) })',
    'iris <- structure(list(actual=1), class="review_object"); `$.review_object` <- function(x, name) { review_hits <<- review_hits+1L; NULL }'
  ]) {
    await submit(setup);
    const query = setup.startsWith("iris <-") ? "iris$actual$" : "iris$";
    assert.equal((await inspect(query.slice(0, -1), "$")).status, "suppressed");
    assert.deepEqual(await complete(query), []);
    assert.deepEqual((await complete(setup.startsWith("iris <-") ? "iris <- list(actual=list(draft=1))\niris$actual$" : "iris <- list(draft=1)\niris$")).map((x) => x.insert), ["draft"]);
    assert.deepEqual(await complete("iris <- unknown_factory()\n" + query), []);
    await submit("stopifnot(review_hits == 0L); rm(iris)");
  }
  await submit("make_data <- function() { review_hits <<- review_hits+1L; list(method=function(alpha=c(\"first\", \"second\")) NULL) }");
  assert.ok((await complete("make_data()$")).some((x) => x.insert === "method()"));
  for (const text of ["make_data()$method(", "(make_data())$method("]) {
    assert.deepEqual((await complete(text)).map((x) => x.insert).filter(value => value.endsWith(" = ")), ["alpha = "], text);
  }
  assert.ok((await complete("make_data()$method(al")).some(x => x.insert === "alpha = "));
  assert.ok((await complete('make_data()$method(alpha="se')).some(x => x.insert === "second"));
  await submit("make_data <- function() list(method=function(beta) NULL)");
  assert.deepEqual((await complete("make_data()$method(")).map((x) => x.insert), ["beta = "]);
  assert.deepEqual((await complete("make_data <- function() list(method=function(draft) NULL)\nmake_data()$method(")).map((x) => x.insert), ["draft = "]);
  await submit('data.frame <- function(...) { review_hits <<- review_hits+1L; list(actual=1) }');
  assert.deepEqual(await complete('obj <- list(res=data.frame(fake=1))\nobj$res$'), []);
  assert.deepEqual(await complete('make <- function(x=data.frame(fake=1)) list(tbl=x)\nobj <- make()\nobj$tbl$'), []);
  await submit('rm(data.frame)');
  await submit(' { stopifnot(review_hits == 0L); cat("STATIC_ROUTING_SAFE\\n") }');
  assert.ok(output.includes("STATIC_ROUTING_SAFE\r\n") || output.includes("STATIC_ROUTING_SAFE\n"));
});
