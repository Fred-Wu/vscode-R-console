const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { test } = require("node:test");
const loadSource = require("./helpers/load-source.cjs");
const { startInspector } = require("./helpers/live-inspector.cjs");
const { nativeStaticEvidence } = require("./helpers/native-static-evidence.cjs");
const { createGuardedBindingResolver } = loadSource("src/Language/completion/static/bindings.ts");
const { RustSidecarRuntimeBackend, getBundledRustSidecarPath } = loadSource("src/Runtime/backend/runtimeBackend.ts");
const { parseRuntimeMemberQuery } = loadSource("src/Language/completion/context/runtimeMembers.ts");
const completion = loadSource("src/Language/completion.ts", { vscode: {
  CompletionItemKind: { Method: 1, Field: 4, Property: 9, Variable: 5, Function: 2, Text: 0 },
} });

test("automatic workspace metadata leaves active bindings, promises and accessors untouched", async t => {
  let output = "";
  const { backend, session, submit, inspect } = await startInspector(t, text => { output += text; });
  assert.ok(backend.hasCapability(session, "workspace-inspection"));
  assert.ok(backend.hasCapability(session, "search-path-inspection"));
  await submit([
    'flag <- tempfile()',
    'delayedAssign("report", {file.create(flag); list(id=1)})',
    'hits <- 0L',
    'makeActiveBinding("meter", function() { hits <<- hits + 1L; 42 }, .GlobalEnv)',
    'box <- new.env()',
    'delayedAssign("child", { hits <<- hits + 1L; list(id=2) }, assign.env=box)',
    'obj <- structure(list(field = 1), class = "guarded")',
    'length.guarded <- names.guarded <- str.guarded <- function(...) { hits <<- hits + 1L; stop("unexpected") }',
    'fn <- function(x, choice = c("red", "green")) NULL',
    'frame <- data.frame(x=1:3, y=4:6)',
    '`__proto__` <- 1',
  ].join("; "));
  for (let i = 0; i < 2; i++) {
    const snapshot = await inspect(".GlobalEnv", "workspace");
    assert.equal(snapshot.status, "workspace", output);
    assert.ok(snapshot.data.search.includes("package:base"));
    const packages = await inspect(".GlobalEnv", "search-path");
    assert.equal(packages.status, "workspace");
    assert.deepEqual(packages.data.search, snapshot.data.search);
    assert.deepEqual(Object.keys(packages.data.globalenv), []);
    const globals = snapshot.data.globalenv;
    assert.equal(globals.report.type, "promise");
    assert.equal(globals.meter.type, "active_binding");
    assert.deepEqual(globals.obj.names, ["field"]);
    assert.deepEqual(globals.frame.class, ["data.frame"]);
    assert.deepEqual(globals.frame.names, ["x", "y"]);
    assert.match(globals.fn.str, /^function\(.*choice.*red.*green/);
    assert.equal(globals.__proto__.type, "double");
    assert.equal((await inspect("report")).reason, "deferred-binding");
    assert.equal((await inspect("box$child")).reason, "deferred-binding");
  }
  await submit('stopifnot(!file.exists(flag), hits == 0L); invisible(report); invisible(box$child); stopifnot(file.exists(flag), hits == 1L); cat("EXPLICIT_ONLY\\n")');
  assert.match(output, /EXPLICIT_ONLY/);
  assert.deepEqual((await inspect(".GlobalEnv", "workspace")).data.globalenv.report.names, ["id"]);
  for (const receiver of ["report", "box$child"]) {
    assert.deepEqual((await inspect(receiver)).names, ["id"], receiver);
  }
  await submit('stopifnot(hits == 1L); cat("CACHED_ONLY\\n")');
  assert.match(output, /CACHED_ONLY/);
});

test("standalone console follows attached packages through the native search path", async t => {
  const { DisabledVscodeRIntegration } = loadSource("src/Runtime/VSCR/disabled/integration.ts");
  const { submit, backend, session, until } = await startInspector(t);
  let snapshot;
  const integration = new DisabledVscodeRIntegration({
    runtimeBackend: backend, rProcess: session, mode: "ready", promptReady: true, promptKind: "main",
    onSessionDataChanged: data => { snapshot = data; },
  });
  const packages = async () => {
    snapshot = undefined;
    integration.handleMainPrompt();
    await until(() => snapshot, "attached package list after a live main prompt");
    assert.deepEqual(Object.keys(snapshot.globalenv), []);
    return snapshot.search;
  };
  await submit("example <- function(x) x");
  const initial = await packages();
  await submit('library(splines)');
  assert.deepEqual(await packages(), ["package:splines", ...initial]);
  await submit('detach("package:splines")');
  assert.deepEqual(await packages(), initial);
});

test("workspace completion agrees with R and installed sess across exported functions and stored objects", async t => {
  let output = "";
  const { cwd, submit, inspect, backend, session } = await startInspector(t, text => { output += text; });
  fs.copyFileSync(path.join(__dirname, "fixtures", "workspace-parity.R"), path.join(cwd, "parity.R"));
  await submit('{ source("parity.R"); cat("PARITY_READY\\n") }');
  assert.match(output, /PARITY_READY/);
  const initial = (await inspect(".GlobalEnv", "workspace")).data.globalenv;
  assert.deepEqual(initial.showImpl.slots, (await inspect("showImpl", "@")).names);
  assert.ok(initial.showImpl.slots.includes("signature"));
  assert.equal(initial.pairs.names.length, 1000);
  assert.deepEqual(await inspect("generated", "source"), { status: "suppressed", reason: "unsafe-dispatch" },
    "metadata for vector choices must never be substituted into static source");
  let signatures = 0, choices = 0, direct = 0, opaque = 0, reference;
  const packages = fs.readFileSync(path.join(cwd, "packages.txt"), "utf8").trim().split(/\r?\n/);
  for (const pkg of [null, ...packages]) {
    output = "";
    if (pkg) {
      await submit(`{ .load_aliases("${pkg}"); cat("ALIASES_READY\\n") }`);
      assert.match(output, /ALIASES_READY/, pkg + ": " + output);
    }
    const snapshot = await inspect(".GlobalEnv", "workspace");
    assert.equal(snapshot.status, "workspace", pkg);
    // Compare all stored callables, including ones whose sess display cannot
    // be parsed. Use the exact binding name for operators and other aliases.
    for (const [root, item] of Object.entries(snapshot.data.globalenv)) {
      if (!["closure", "builtin", "special"].includes(item.type)) continue;
      const result = await backend.inspectMemberNames(session, { root, target: "signature", steps: [] });
      if (item.str) {
        assert.deepEqual(result, { status: "signature", text: item.str }, `${pkg} ${root}`);
        direct++;
      } else {
        assert.equal(result.status, "opaque", `${pkg} ${root}`);
        opaque++;
      }
    }
    fs.writeFileSync(path.join(cwd, "native.json"), JSON.stringify(snapshot.data));
    await submit('.compare_workspace("native.json")');
    const result = output.match(/COMPARED (sess|R) (\d+) (\d+)/);
    assert.ok(result, pkg + ": " + output);
    reference = result[1];
    signatures += Number(result[2]);
    choices += Number(result[3]);
  }
  assert.ok(signatures > 1000 && choices > 100);
  t.diagnostic(`Compared fixtures and ${packages.length} packages with ${reference} (${signatures} signatures, ${choices} choice sets)`);
  t.diagnostic(`Compared direct and cached inspection of ${direct} signatures and ${opaque} opaque callables`);
});

test("stored argument values use the same guarded formals through direct and workspace lookup", async t => {
  let output = "";
  const { submit, inspect, backend, session } = await startInspector(t, text => { output += text; });
  assert.ok(backend.hasCapability(session, "function-signature"));
  await submit([
    'hits <- character()',
    'record <- function(tag) { hits <<- c(hits, tag); "executed" }',
    'readout <- function(mode = c("discrete", record("default"), "continuous"), z = 1i) { force(mode); record("body") }',
    'generated <- as.function(list(style = c("striped", "dashed"), quote(style)))',
    'store <- new.env(parent = emptyenv())',
    'store$run <- readout',
    'store$draw <- generated',
    'delayedAssign("pending", { record("promise"); readout }, assign.env = store)',
    'makeActiveBinding("property", function() { record("active"); generated }, store)',
    'items <- list(data = store)',
    'wrapper <- structure(list(run = readout), class = "opaque")',
    '`$.opaque` <- function(x, name) { record("getter"); readout }',
    'alias <- sum',
    'str <- args <- deparse <- function(...) record("display")',
  ].join("; "));
  const { globalenv } = (await inspect(".GlobalEnv", "workspace")).data;
  for (const [path, name] of [["readout", "readout"], ["alias", "alias"],
    ["store$run", "readout"], ['items[["data"]]$draw', "generated"], ["items$data$run", "readout"]]) {
    assert.deepEqual(await inspect(path, "signature"), { status: "signature", text: globalenv[name].str }, path);
  }
  assert.match(globalenv.readout.str, /discrete.*continuous/);
  assert.doesNotMatch(globalenv.readout.str, /body/);
  for (const [path, reason] of [["store$pending", "deferred-binding"], ["store$property", "active-binding"],
    ["wrapper$run", "unsafe-dispatch"]]) {
    assert.deepEqual(await inspect(path, "signature"), { status: "suppressed", reason }, path);
  }
  await submit([
    '{ stopifnot(!length(hits))',
    'invisible(store$pending); invisible(store$property); invisible(wrapper$run()); invisible(str(alias))',
    'stopifnot(identical(hits, c("promise", "active", "getter", "default", "body", "display")))',
    'cat("GUARDED_VALUES_OK\\n") }',
  ].join("; "));
  assert.match(output, /GUARDED_VALUES_OK/);
  assert.deepEqual(await inspect("store$pending", "signature"), { status: "signature", text: globalenv.readout.str });
  await submit('store$run <- generated');
  assert.deepEqual(await inspect("items$data$run", "signature"), { status: "signature", text: globalenv.generated.str });
});

test("indexed calls complete verified live formals and literal choices in both modes", { timeout: 90000 }, async t => {
  let output = "";
  const { submit, inspect } = await startInspector(t, text => { output += text; });
  await submit([
    'hits <- 0L',
    'obj <- list(run = function(arg, mode = c("fast", "slow")) { hits <<- hits + 1L })',
    'jobs <- structure(obj, class = "job_table")',
    'box <- list(jobs = jobs)',
    'key <- "run"',
    'nested <- list(run = obj)',
    'other <- "run"',
    'makeActiveBinding("active_key", function() { hits <<- hits + 1L; "run" }, .GlobalEnv)',
    'delayedAssign("lazy_key", { hits <<- hits + 1L; "run" })',
    '`obj[[1]]` <- function(unrelated) NULL',
  ].join("; "));
  const { client } = require("./helpers/console-lsp.cjs").createConsoleLsp(t, {
    requestRuntimeFunctionArguments: inspect,
  });
  const snapshot = (await inspect(".GlobalEnv", "workspace")).data;
  client.setRuntimeSignatures({ "obj[[1]]": snapshot.globalenv["obj[[1]]"].str });
  const complete = async (text, enabled, operator = "[[") => {
    const context = (enabled ? completion.getStaticCompletionContext : completion.getCompletionContext)(text, text.length);
    assert.equal(context?.functionOperator, operator, text);
    return completion.collectCompletionEntries(context, { getText: () => text, uri: client.inputDocument.uri },
      { line: 0, character: text.length }, snapshot, [], [], client, inspect, text, undefined, enabled ? "static" : "runtime");
  };
  const args = async (text, enabled, operator) => (await complete(text, enabled, operator))
    .filter(item => item.role === "argument").map(item => item.label);
  const draft = 'obj <- list(run = function(draft) NULL); obj[["run"]](';
  // Older providers cannot locate an indexed draft callee. In either case
  // the draft binding shadows the live signature in static mode.
  const draftArgs = nativeStaticEvidence(draft + "│").signature === null ? [] : ["draft"];
  for (const enabled of [false, true]) {
    for (const head of ['obj[["run"]]', 'obj[[1]]', 'jobs[[1L]]', 'box$jobs[[key]]', 'box[[1]][["run"]]']) {
      assert.deepEqual(await args(head + "(", enabled), ["arg", "mode"], head);
    }
    assert.deepEqual(await args('obj[[1]](arg = 1, ', enabled), ["mode"]);
    assert.deepEqual(await args('obj[[1]](arg = 1, mode = "fast", ', enabled), []);
    assert.deepEqual((await complete('obj[[1]](mode = ', enabled)).map(item => item.insertText), ['"fast"', '"slow"']);
    assert.deepEqual((await complete('obj[["run"]](1, "fa', enabled)).map(item => item.insertText), ["fast"]);
    for (const key of ["active_key", "lazy_key"]) {
      assert.deepEqual(await args('obj[[' + key + ']](', enabled), []);
    }
    assert.deepEqual(await args(draft, enabled), enabled ? draftArgs : ["arg", "mode"]);
    assert.deepEqual(await args('key <- "other"; nested[[key]]$run(', enabled, "$"), enabled ? [] : ["arg", "mode"]);
    for (const text of [
      'key <- "other"; obj[[key]](',
      'other <- "other"; nested[[key]][[other]](',
      'key <- "other"; obj[key][[1]](',
      'wrapper <- function(key) { obj[[key]](',
    ]) {
      assert.deepEqual(await args(text, enabled), enabled ? [] : ["arg", "mode"], text);
    }
    for (const text of [
      'key <- "other"; obj[[key]](mode = "fa',
      'wrapper <- function(key) { obj[[key]](mode = "fa',
      'wrapper <- function(obj) { obj[[1]](mode = "fa',
    ]) {
      assert.deepEqual((await complete(text, enabled)).filter(item => item.role === "value")
        .map(item => item.label), enabled ? [] : ["fast"], text);
    }
    for (const text of ['key <- "other"; obj[["run"]](', 'wrapper <- function(key) NULL; obj[[key]](']) {
      assert.deepEqual(await args(text, enabled), ["arg", "mode"], text);
    }
  }
  await submit('`[[.job_table` <- function(x, ...) { hits <<- hits + 1L; x }');
  for (const enabled of [false, true]) {
    assert.deepEqual(await args('jobs[[1]](', enabled), []);
  }
  await submit('cat("INDEXED_HITS", hits, "\\n")');
  assert.match(output, /INDEXED_HITS 0/);
});

test("primitive aliases use stored R prototypes without running user code", async t => {
  let output = "";
  const { submit, inspect } = await startInspector(t, text => { output += text; });
  await submit([
    'test <- sum', 'makeSeq <- seq.int', 'roundIt <- round', 'syntax <- `if`',
    'ops <- list(total = test, silent = invisible)',
    'hits <- character()',
    'record <- function(tag) { hits <<- c(hits, tag); base::sum }',
    'makeActiveBinding("active", function() record("active"), .GlobalEnv)',
    'delayedAssign("pending", record("promise"))',
    'args <- str <- function(...) record("display")',
    'sum <- function(masked) record("mask")',
    'stopifnot(identical(class(test), "function"), typeof(test) == "builtin", is.null(formals(test)))',
  ].join("; "));
  const snapshot = await inspect(".GlobalEnv", "workspace");
  assert.equal(snapshot.status, "workspace", output);
  const globals = snapshot.data.globalenv;
  assert.equal(globals.test.str, "function(`...`, `na.rm` = FALSE)");
  assert.match(globals.makeSeq.str, /length\.out/);
  assert.match(globals.roundIt.str, /digits/);
  assert.equal(globals.syntax.str, "");
  for (const [name, names] of [
    ["test", ["...", "na.rm"]], ["makeSeq", ["from", "to", "by", "length.out", "along.with", "..."]],
    ["roundIt", ["x", "digits", "..."]], ["ops$total", ["...", "na.rm"]],
    ["ops$silent", ["x"]], ["sum", ["masked"]],
  ]) {
    assert.deepEqual(await inspect(name, "arguments"), { status: "arguments", names }, name);
  }
  assert.equal((await inspect("syntax", "arguments")).status, "opaque");
  assert.equal((await inspect("pending", "arguments")).reason, "deferred-binding");
  assert.equal((await inspect("active", "arguments")).reason, "active-binding");
  await submit('test <- function(replacement) NULL');
  assert.deepEqual(await inspect("test", "arguments"), { status: "arguments", names: ["replacement"] });
  assert.match((await inspect(".GlobalEnv", "workspace")).data.globalenv.test.str, /replacement/);
  await submit([
    '{ stopifnot(!length(hits))',
    'invisible(active); invisible(pending); invisible(args(test)); invisible(sum(1))',
    'stopifnot(identical(hits, c("active", "promise", "display", "mask")))',
    'cat("PRIMITIVE_GUARDS_OK\\n") }',
  ].join("; "));
  assert.match(output, /PRIMITIVE_GUARDS_OK/);
});

test("native signatures agree with args() for all base primitives in this R version", async t => {
  let output = "";
  const { cwd, submit, inspect } = await startInspector(t, text => { output += text; });
  await submit([
    'keys <- Filter(function(k) !bindingIsActive(k, baseenv()) && is.primitive(get(k, baseenv())), ls(baseenv(), all.names = TRUE))',
    'for (i in seq_along(keys)) assign(paste0("alias", i), get(keys[i], baseenv(), inherits = FALSE))',
    'writeLines(keys, "primitives.txt")',
  ].join("; "));
  const keys = fs.readFileSync(path.join(cwd, "primitives.txt"), "utf8").trimEnd().split(/\r?\n/);
  assert.ok(keys.includes("sum") && keys.includes("seq.int") && keys.includes("invisible"), output);
  const { globalenv } = (await inspect(".GlobalEnv", "workspace")).data;
  const signatures = keys.map((key, i) => {
    const item = globalenv["alias" + (i + 1)];
    assert.equal(typeof item.str, "string", key);
    return item.str;
  });
  // Only the explicit R control calls args(). Compare syntax including defaults.
  fs.writeFileSync(path.join(cwd, "signatures.txt"), signatures.join("\n") + "\n");
  await submit([
    '{ sigs <- readLines("signatures.txt")',
    'for (i in seq_along(keys)) { expected <- args(get(keys[i], baseenv()))',
    'if (is.null(expected)) { if (nzchar(sigs[i])) stop(keys[i]); next }',
    'if (!nzchar(sigs[i]) || !identical(str2lang(paste(sigs[i], "NULL"))[[2L]], formals(expected))) stop(keys[i]) }',
    'cat("PROTOTYPES_OK", length(keys), "\\n") }',
  ].join("; "));
  assert.ok(output.includes("PROTOTYPES_OK " + keys.length), output);
  t.diagnostic("Compared " + keys.length + " primitives, including " +
    signatures.filter(Boolean).length + " signatures with their defaults");
});

test("verified accessors and S4 declarations agree with the live workspace and nested receivers", async t => {
  let output = "";
  const { submit, inspect } = await startInspector(t, text => { output += text; });
  await submit([
    'api <- list(publicField = TRUE)',
    'rec <- structure(list(privateField = 123), class = "view")',
    '`$.view` <- function(x, name) api[[name]]',
    'stopifnot(is.null(rec$privateField), identical(rec$publicField, TRUE))',
    'methods::setClass("Measurement", contains = "numeric", slots = c(unit = "character"))',
    'item <- methods::new("Measurement", 1:3, unit = "mm")',
    'methods::setClass("Grid", contains = "matrix", slots = c(read = "function"))',
    'grid <- methods::new("Grid", matrix(1:4, 2), read = function(index) stop("do not call"))',
    'container <- list(rec = rec, item = item, grid = grid)',
    'stopifnot(identical(methods::slotNames(item), c(".Data", "unit")), identical(methods::slotNames(grid), c(".Data", "read")))',
    'cat("VERIFIED_R_OBJECTS\\n")',
  ].join("; "));
  assert.match(output, /VERIFIED_R_OBJECTS/);
  const snapshot = await inspect(".GlobalEnv", "workspace");
  assert.equal(snapshot.status, "workspace");
  const globals = snapshot.data.globalenv;
  assert.deepEqual(globals.rec.names, ["privateField"]);
  assert.deepEqual(globals.item.slots, [".Data", "unit"]);
  assert.deepEqual(globals.grid.slots, [".Data", "read"]);
  for (const root of ["", "container$"]) {
    for (const [suffix, expected] of [
      ["rec$", ["publicField"]], ["rec$priv", []], ["item@.Da", [".Data"]],
      ["item@un", ["unit"]], ["grid@", [".Data", "read()"]],
    ]) {
      const text = root + suffix;
      const entries = await completion.collectCompletionEntries(
        completion.getCompletionContext(text, text.length), undefined, undefined,
        snapshot.data, [], [], undefined, inspect);
      assert.deepEqual(entries.map(item => item.insertText), expected, text);
    }
  }
  assert.equal((await inspect("grid@.Data")).reason, "unsafe-dispatch");
});

test("S3 accessor lookup prefers the effective method in class order without forcing overrides", async t => {
  let output = "";
  const { submit, inspect } = await startInspector(t, text => { output += text; });
  await submit([
    'hits <- 0L',
    'registered <- list(fromRegistry = function(regArg) NULL)',
    'overrides <- list(local = function(localArg) NULL)',
    'obj <- structure(list(secret = 1), class = c("lookup", "parent"))',
    'box <- list(obj = obj)',
    'registerS3method("$", "lookup", function(x, name) registered[[name]], envir = baseenv())',
    '`$.parent` <- function(x, name) overrides[[name]]',
    'stopifnot(identical(obj$fromRegistry, registered$fromRegistry))',
    '`$.lookup` <- function(x, name) overrides[[name]]',
    'stopifnot(identical(obj$local, overrides$local), is.null(obj$secret), is.null(obj$fromRegistry))',
    'cat("OVERRIDE_VERIFIED\\n")',
  ].join("; "));
  assert.match(output, /OVERRIDE_VERIFIED/);
  const snapshot = (await inspect(".GlobalEnv", "workspace")).data;
  for (const root of ["obj", "box$obj"]) {
    const input = root + "$";
    const entries = await completion.collectCompletionEntries(completion.getCompletionContext(input, input.length),
      undefined, undefined, snapshot, [], [], undefined, inspect);
    assert.deepEqual(entries.map(item => item.insertText), ["local()"]);
    assert.deepEqual((await inspect(root + "$local", "arguments")).names, ["localArg"]);
    assert.match((await inspect(root + "$local", "signature")).text, /localArg/);
  }
  for (const change of ['rm("$.lookup")', '`$.lookup` <- 42']) {
    await submit(change);
    assert.deepEqual((await inspect("obj")).names, ["fromRegistry"]);
    assert.deepEqual((await inspect("obj$fromRegistry", "arguments")).names, ["regArg"]);
  }
  for (const setup of [
    'delayedAssign("$.lookup", { hits <<- hits + 1L; function(x, name) NULL })',
    'makeActiveBinding("$.lookup", function() { hits <<- hits + 1L; function(x, name) NULL }, .GlobalEnv)',
  ]) {
    await submit('rm("$.lookup"); ' + setup);
    assert.equal((await inspect("obj$fromRegistry", "arguments")).reason, "unsafe-dispatch");
  }
  await submit('cat("OVERRIDE_HITS", hits, "\\n")');
  assert.match(output, /OVERRIDE_HITS 0/);
});

test("opaque dollar methods cannot expose raw storage through live or cached completion", async t => {
  let output = "";
  const { submit, inspect } = await startInspector(t, text => { output += text; });
  await submit([
    'hits <- 0L',
    'obj <- structure(list(secret = 42), class = "view")',
    'long_class <- structure(list(secret = 42), class = c("view", rep("other", 128L)))',
    'env <- list2env(list(secret = 42), parent = emptyenv())',
    'makeActiveBinding("hidden", function() { hits <<- hits + 1L; 42 }, env)',
    'class(env) <- "view"',
    'box <- list(obj = obj, env = env)',
    '.DollarNames.view <- function(x, pattern) { hits <<- hits + 1L; "public" }',
    '`$.view` <- function(x, name) { if (name == "public") return(42); stop("Unknown property") }',
    'stopifnot(obj$public == 42, inherits(try(obj$secret, silent = TRUE), "try-error"))',
    'cat("VIEW_READY\\n")',
  ].join("; "));
  assert.match(output, /VIEW_READY/);
  const snapshot = (await inspect(".GlobalEnv", "workspace")).data;
  assert.deepEqual(snapshot.globalenv.obj.names, ["secret"]);
  assert.deepEqual(snapshot.globalenv.long_class.class, []);
  const cached = await completion.collectCompletionEntries(completion.getCompletionContext("long_class$", 11),
    undefined, undefined, snapshot, [], [], undefined, async () => ({ status: "unavailable" }));
  assert.deepEqual(cached.map(entry => entry.label), [], "a class beyond the inspection limit is not an ordinary list");
  for (const root of ["obj", "env", "box$obj", "box$env"]) {
    const text = root + "$";
    const context = completion.getCompletionContext(text, text.length);
    for (const workspace of [undefined, snapshot]) {
      const entries = await completion.collectCompletionEntries(context, undefined, undefined,
        workspace, [], [], undefined, inspect);
      assert.deepEqual(entries.map(entry => entry.label), [], text);
    }
    assert.deepEqual((await inspect(root)).names, [], root);
  }
  assert.deepEqual((await inspect("obj", "[[")).names, ["secret"], "ordinary indexing is independent of $");
  await submit('stopifnot(hits == 0L); rm("$.view"); cat("VIEW_CHECKED\\n")');
  assert.match(output, /VIEW_CHECKED/);
  assert.deepEqual((await inspect("obj")).names, ["secret"]);
});

test("double-bracket completion verifies dispatch before suggesting stored keys", async t => {
  let output = "";
  const { submit, inspect } = await startInspector(t, text => { output += text; });
  await submit([
    'hits <- 0L',
    'obj <- structure(list(private = 123), class = "view")',
    'child <- structure(obj, class = c("child", "view"))',
    'box <- list(inner = child)',
    'private_index <- "public"',
    '`[[.view` <- function(x, i, ...) { hits <<- hits + 1L; if (i == "public") return(42); stop("Unknown property") }',
    'stopifnot(obj[["public"]] == 42, inherits(try(obj[["private"]], silent = TRUE), "try-error"))',
    'hits <- 0L; cat("INDEX_READY\\n")',
  ].join("; "));
  assert.match(output, /INDEX_READY/);
  const snapshot = (await inspect(".GlobalEnv", "workspace")).data;
  assert.deepEqual(snapshot.globalenv.obj.names, ["private"]);
  const collect = (text, data, request) => completion.collectCompletionEntries(
    completion.getCompletionContext(text, text.length), undefined, undefined, data, [], [], undefined, request);
  const refused = { status: "suppressed", reason: "unsafe-dispatch" };
  for (const root of ["obj", "child", "box$inner"]) {
    assert.deepEqual(await inspect(root, "[["), refused, root);
    assert.deepEqual(await inspect(root + '[["private"]]'), refused, root);
    for (const suffix of ['[["', "[['pr", "[["]) {
      for (const data of [undefined, snapshot]) {
        const entries = await collect(root + suffix, data, inspect);
        assert.deepEqual(entries.map(item => item.label), [], root + suffix);
      }
    }
  }
  const indices = await collect("obj[[pri", snapshot, inspect);
  assert.deepEqual(indices.map(item => item.insertText), ["private_index"]);
  const pending = await collect('obj[["', snapshot, async () => ({ status: "unavailable" }));
  assert.equal(pending.length, 0);
  assert.equal(pending.isIncomplete, true);
  assert.deepEqual((await inspect("obj", "$")).names, ["private"]);
  await submit('stopifnot(hits == 0L); rm("[[.view"); cat("INDEX_CHECKED\\n")');
  assert.match(output, /INDEX_CHECKED/);
  const restored = await collect('box$inner[["', snapshot, inspect);
  assert.deepEqual(restored.map(item => item.insertText), ["private"]);
});

test("verified double-bracket previews retain bounded keys for wide classed lists", async t => {
  const { submit, inspect } = await startInspector(t);
  await submit([
    'fields <- setNames(as.list(1:1501), sprintf("field%04d", 1:1501))',
    'frame <- as.data.frame(fields)',
    'pairs <- structure(as.pairlist(fields), class = "view")',
  ].join("; "));
  for (const name of ["frame", "pairs"]) {
    const result = await inspect(name, "[[");
    assert.equal(result.status, "available", name);
    assert.equal(result.names.length, 1000);
    assert.equal(result.names[0], "field0001");
    assert.equal(result.names[999], "field1000");
  }
  await submit('`[[.data.frame` <- `[[.view` <- function(...) stop("no stored keys")');
  for (const name of ["frame", "pairs"]) {
    assert.deepEqual(await inspect(name, "[["), { status: "suppressed", reason: "unsafe-dispatch" }, name);
  }
});

test("unverified S3 branches shadow matching keys without contributing candidates", async t => {
  let output = "";
  const { submit, inspect } = await startInspector(t, text => { output += text; });
  await submit([
    'blocked <- list(secret = TRUE, overlap = TRUE)',
    'obj <- structure(list(public = 1, overlap = function(hidden) NULL), class = "view")',
    '`$.view` <- function(x, name) if (name %in% names(blocked)) stop("Private property") else NextMethod()',
    'stopifnot(obj$public == 1, inherits(try(obj$secret, silent = TRUE), "try-error"), inherits(try(obj$overlap, silent = TRUE), "try-error"))',
    'cat("REJECTION_VERIFIED\\n")',
  ].join("; "));
  assert.match(output, /REJECTION_VERIFIED/);
  const snapshot = (await inspect(".GlobalEnv", "workspace")).data;
  const entries = await completion.collectCompletionEntries(completion.getCompletionContext("obj$", 4),
    undefined, undefined, snapshot, [], [], undefined, inspect);
  assert.deepEqual(entries.map(entry => entry.insertText), ["public"]);
  assert.equal((await inspect("obj$overlap", "arguments")).reason, "unsafe-dispatch");
  await submit([
    'hits <- 0L',
    'denied <- list2env(blocked, parent = emptyenv())',
    'api <- list(overlap = function(hidden) NULL, run = function(visible) NULL)',
    '`$.view` <- function(x, name) if (name %in% ls(denied)) { hits <<- hits + 1L; NULL } else api[[name]]',
  ].join("; "));
  assert.deepEqual((await inspect("obj")).names, ["run"]);
  assert.deepEqual((await inspect("obj$run", "arguments")).names, ["visible"]);
  assert.equal((await inspect("obj$overlap", "arguments")).reason, "unsafe-dispatch");
  await submit('cat("BRANCH_HITS", hits, "\\n")');
  assert.match(output, /BRANCH_HITS 0/);
  await submit('api <- setNames(rep(list(1L), 1000L), paste0("key", 1:1000))');
  assert.equal((await inspect("obj")).status, "unavailable",
    "shadowed keys share the inspection limit with public names");
});

test("NextMethod follows verified dollar fallbacks in class order without calling them", async t => {
  let output = "";
  const { submit, inspect } = await startInspector(t, text => { output += text; });
  await submit([
    'hits <- 0L',
    'api <- list(extra = 2, run = function(public) NULL)',
    'obj <- structure(list(public_field = 42L, run = function(private) NULL, child = list(go = function(arg) NULL)), class = "view")',
    '`$.view` <- function(x, name) if (name %in% names(api)) api[[name]] else NextMethod()',
    'stopifnot(obj$public_field == 42L, obj$extra == 2, identical(obj$run, api$run), is.function(obj$child$go))',
    'box <- list(obj = obj)',
    'cat("FALLBACK_VERIFIED\\n")',
  ].join("; "));
  assert.match(output, /FALLBACK_VERIFIED/);
  const snapshot = await inspect(".GlobalEnv", "workspace");
  for (const root of ["obj", "box$obj"]) {
    const text = root + "$pub";
    const entries = await completion.collectCompletionEntries(completion.getCompletionContext(text, text.length),
      undefined, undefined, snapshot.data, [], [], undefined, inspect);
    assert.deepEqual(entries.map(item => item.insertText), ["public_field"]);
    const members = await inspect(root);
    assert.equal(members.accessor, "$.view");
    assert.deepEqual(members.names, ["extra", "run", "public_field", "child"]);
    assert.deepEqual(members.kinds, [0, 1, 0, 0]);
    assert.deepEqual((await inspect(root + "$run", "arguments")).names, ["public"]);
    assert.deepEqual((await inspect(root + "$chi$go", "arguments")).names, ["arg"]);
  }
  await submit([
    'class(obj) <- c("view", "parent")',
    'parent_api <- list(child = list(go = function(parent_arg) NULL), run = FALSE)',
    '`$.parent` <- function(x, name) if (name %in% names(parent_api)) parent_api[[name]] else { NextMethod("$") }',
    'stopifnot(identical(obj$child, parent_api$child), obj$public_field == 42L, identical(obj$run, api$run))',
    'cat("PARENT_VERIFIED\\n")',
  ].join("; "));
  assert.match(output, /PARENT_VERIFIED/);
  assert.deepEqual((await inspect("obj")).names, ["extra", "run", "child", "public_field"]);
  assert.deepEqual((await inspect("obj$child$go", "arguments")).names, ["parent_arg"]);
  await submit('`$.default` <- function(x, name) { hits <<- hits + 1L; NULL }');
  assert.deepEqual((await inspect("obj")).names, ["extra", "run", "child"]);
  assert.equal((await inspect("obj$public_field")).reason, "unsafe-dispatch");
  await submit('rm("$.default", "$.parent"); delayedAssign("$.parent", { hits <<- hits + 1L; function(x, name) NULL })');
  assert.deepEqual((await inspect("obj")).names, ["extra", "run"]);
  assert.equal((await inspect("obj$child")).reason, "unsafe-dispatch");
  await submit('rm("$.parent"); NextMethod <- function(...) { hits <<- hits + 1L; NULL }');
  assert.deepEqual((await inspect("obj")).names, ["extra", "run"]);
  assert.equal((await inspect("obj$child")).reason, "unsafe-dispatch");
  await submit([
    'rm(NextMethod)',
    'env <- new.env(parent = emptyenv())',
    'makeActiveBinding("active", function() { hits <<- hits + 1L; NULL }, env)',
    'delayedAssign("late", { hits <<- hits + 1L; NULL }, assign.env = env)',
    'class(env) <- "view"',
  ].join("; "));
  assert.deepEqual((await inspect("env")).kinds, [0, 1, 2, 3]);
  assert.equal((await inspect("env$active")).reason, "active-binding");
  assert.equal((await inspect("env$late")).reason, "deferred-binding");
  await submit('stopifnot(hits == 0L); cat("NO_FALLBACK_CALLS\\n")');
  assert.match(output, /NO_FALLBACK_CALLS/);
});

test("qualified and returned S3 fallbacks preserve dispatch, exact reads and shadowing", async t => {
  let output = "";
  const { submit, inspect } = await startInspector(t, text => { output += text; });
  await submit([
    'hits <- 0L',
    'api <- list(extra = 2, run = function(public) NULL)',
    'obj <- structure(list(public_field = 42L, run = function(private) NULL, child = list(go = function(arg) NULL)), class = "view")',
    'box <- list(obj = obj)',
    'NextMethod <- function(...) { hits <<- hits + 1L; NULL }',
  ].join("; "));
  const snapshot = await inspect(".GlobalEnv", "workspace");
  const method = tail => '`$.view` <- function(x, name) if (name %in% names(api)) api[[name]] else ' + tail;
  const tails = ["base::NextMethod()", "return(NextMethod())", '{ return(base::NextMethod("$")) }',
    'NextMethod(generic = "$")', 'base::NextMethod(generic = "$")',
    ".subset2(x, name)", "base::.subset2(x, name, exact = TRUE)", ".subset2(x, exact = TRUE, name)",
    "x[[name, exact = TRUE]]", "unclass(x)[[exact = TRUE, name]]",
    "unclass(x)[[name]]", "unclass(x)[[name, exact = TRUE]]", "return(base::unclass(x)[[name]])"];
  for (const tail of tails) {
    if (tail === "return(NextMethod())") await submit("rm(NextMethod)");
    await submit(method(tail));
    for (const root of ["obj", "box$obj"]) {
      const text = root + "$pub";
      const entries = await completion.collectCompletionEntries(completion.getCompletionContext(text, text.length),
        undefined, undefined, snapshot.data, [], [], undefined, inspect);
      assert.deepEqual(entries.map(item => item.insertText), ["public_field"], tail);
      assert.deepEqual((await inspect(root)).names, ["extra", "run", "public_field", "child"], tail);
      assert.deepEqual((await inspect(root + "$run", "arguments")).names, ["public"], tail);
      assert.deepEqual((await inspect(root + "$child$go", "arguments")).names, ["arg"], tail);
      assert.equal((await inspect(root + "$chi$go", "arguments")).status,
        tail.includes("NextMethod") ? "arguments" : "suppressed", tail);
    }
    await submit('stopifnot(obj$public_field == 42L, obj$extra == 2, identical(obj$run, api$run), hits == 0L); cat("CHECKED\\n")');
  }
  assert.equal(output.match(/CHECKED/g)?.length, tails.length, output);
  await submit('`[[.view` <- function(...) { hits <<- hits + 1L; NULL }');
  for (const tail of ["x[[name, exact = TRUE]]", "unclass(x)[[name, exact = FALSE]]",
    ".subset2(x, name, exact = { hits <<- hits + 1L; TRUE })", ".subset2(x, toupper(name))",
    'NextMethod(generic = { hits <<- hits + 1L; "$" })', 'NextMethod(generic = "$", object = api)']) {
    await submit(method(tail));
    assert.deepEqual((await inspect("obj")).names, ["extra", "run"], tail);
    assert.equal((await inspect("obj$child")).reason, "unsafe-dispatch", tail);
  }
  for (const tail of [".subset2(x, name)", "unclass(x)[[name, exact = TRUE]]"]) {
    await submit(method(tail));
    assert.deepEqual((await inspect("obj$child$go", "arguments")).names, ["arg"], tail);
  }
  await submit('rm("[[.view")');
  await submit('class(obj) <- c("view", "parent"); `$.parent` <- function(x, name) { hits <<- hits + 1L; NULL }');
  await submit(method("base::NextMethod()"));
  assert.deepEqual((await inspect("obj")).names, ["extra", "run"]);
  await submit(method("unclass(x)[[name]]"));
  assert.deepEqual((await inspect("obj$child$go", "arguments")).names, ["arg"]);
  await submit('rm("$.parent"); methods_env <- list2env(api, parent = emptyenv())');
  await submit('env <- new.env(); class(env) <- "view"; env$child <- obj; ' +
    'delayedAssign("late", { hits <<- hits + 1L; NULL }, assign.env = env); ' +
    'makeActiveBinding("active", function() { hits <<- hits + 1L; NULL }, env)');
  await submit(method(".subset2(x, name)"));
  assert.deepEqual((await inspect("env")).names, ["extra", "run", "active", "child", "late"]);
  assert.deepEqual((await inspect("env$child$run", "arguments")).names, ["public"]);
  assert.equal((await inspect("env$active")).reason, "active-binding");
  assert.equal((await inspect("env$late")).reason, "deferred-binding");
  for (const [masked, tail] of [["::", "base::NextMethod()"], ["return", "return(NextMethod())"],
    ["NextMethod", 'NextMethod(generic = "$")'], [".subset2", ".subset2(x, name)"],
    ["unclass", "unclass(x)[[name]]"], ["[[", "unclass(x)[[name, exact = TRUE]]"]]) {
    await submit('`$.view` <- local({ `' + masked + '` <- function(...) { hits <<- hits + 1L; NULL }; ' +
      'function(x, name) if (name %in% ls(methods_env)) get(name, methods_env) else ' + tail + ' })');
    assert.deepEqual((await inspect("obj")).names, ["extra", "run"], masked);
    assert.equal((await inspect("obj$child")).reason, "unsafe-dispatch", masked);
  }
  await submit('stopifnot(hits == 0L); cat("GUARDS_OK\\n")');
  assert.match(output, /GUARDS_OK/);
});

test("stored accessor tables share native member lookup while keeping exact keys", async t => {
  let output = "";
  const { submit, inspect } = await startInspector(t, text => { output += text; });
  await submit([
    'api <- list(start = function(topic) NULL, branch = list(child = 1))',
    'handle <- structure(1L, class = "catalog")',
    '`$.catalog` <- function(x, key) ops[[key]]',
    '`@.catalog` <- function(x, key) if (key %in% base::names(ops)) ops[[key]] else NULL',
  ].join("; "));
  for (const expression of ["api", "as.pairlist(api)", "as.expression(api)", "as.call(c(list(quote(f)), api))"]) {
    await submit('ops <- ' + expression + '; stopifnot(identical(ops$sta, api$start), is.null(handle$sta), ' +
      'identical(handle$start, api$start), identical(handle@branch, api$branch)); cat("EXACT_KEYS_OK\\n")');
    assert.deepEqual((await inspect("ops$sta", "arguments")).names, ["topic"], expression);
    for (const op of ["$", "@"]) {
      assert.deepEqual((await inspect("handle", op)).names, ["start", "branch"], expression);
      assert.deepEqual((await inspect("handle" + op + "start", "arguments")).names, ["topic"]);
      assert.deepEqual((await inspect("handle" + op + "branch")).names, ["child"]);
      assert.equal((await inspect("handle" + op + "sta", "arguments")).status, "suppressed");
    }
  }
  assert.equal(output.match(/EXACT_KEYS_OK/g)?.length, 4, output);
  await submit('task <- structure(list(step = api), class = "work_item"); stopifnot(identical(task[["step"]], task$step), is.null(task[["ste"]])); cat("STORED_STEP_OK\\n")');
  assert.match(output, /STORED_STEP_OK/, output);
  for (const path of ["task$ste", 'task[["step"]]', "task[[1]]"]) {
    assert.deepEqual((await inspect(path)).names, ["start", "branch"], path);
    assert.deepEqual((await inspect(path + "$start", "arguments")).names, ["topic"], path);
  }
  assert.deepEqual((await inspect('task[["ste"]]')).names, []);
  await submit('hits <- 0L; `[[.work_item` <- function(x, i, ...) { hits <<- hits + 1L; list(other = 1) }');
  assert.equal((await inspect('task[["step"]]')).reason, "unsafe-dispatch");
  assert.equal((await inspect("task[[1]]$start", "arguments")).reason, "unsafe-dispatch");
  await submit('stopifnot(hits == 0L, identical(names(task[["step"]]), "other"), hits == 1L); cat("CUSTOM_INDEX_OK\\n")');
  assert.match(output, /CUSTOM_INDEX_OK/, output);
  await submit([
    'hits <- 0L',
    'ops <- list2env(api, parent = emptyenv())',
    'ops$.hidden <- 1',
    'delayedAssign("later", { hits <<- hits + 1L; 1 }, assign.env = ops)',
    'makeActiveBinding("active", function() { hits <<- hits + 1L; 1 }, ops)',
    '`$.catalog` <- function(x, key) { fields <- base::ls(envir = ops); if (key %in% fields) base::get(key, envir = ops, inherits = FALSE) else NULL }',
    '`@.catalog` <- function(x, key) if (key %in% ls(envir = ops, all.names = TRUE)) get(key, envir = ops) else NULL',
    'stopifnot(is.null(handle$.hidden), handle@.hidden == 1, identical(handle$start, api$start))',
    'cat("LOCAL_KEYS_OK\\n")',
  ].join("; "));
  assert.match(output, /LOCAL_KEYS_OK/);
  for (const op of ["$", "@"]) {
    assert.equal((await inspect("handle", op)).names.includes(".hidden"), op === "@");
    assert.deepEqual((await inspect("handle" + op + "start", "arguments")).names, ["topic"]);
    assert.equal((await inspect("handle" + op + "later")).reason, "deferred-binding");
    assert.equal((await inspect("handle" + op + "active")).reason, "active-binding");
  }
  await submit('stopifnot(hits == 0L, handle$active == 1, handle@later == 1, hits == 2L); cat("READS_VERIFIED\\n")');
  assert.match(output, /READS_VERIFIED/, output);
});

test("S7 property storage respects reserved names, unrelated attributes and getters", async t => {
  let output = "";
  const { submit, inspect } = await startInspector(t, text => { output += text; });
  const reserved = ["names", "dim", "dimnames", "class", "tsp", "comment", "row.names"];
  await submit([
    'hits <- 0L',
    'keys <- c(' + reserved.map(name => JSON.stringify(name)).join(", ") + ')',
    'fields <- setNames(rep(list(S7::class_function), length(keys)), keys)',
    'Widget <- S7::new_class("Widget", properties = c(fields, list(run = S7::class_function, info = S7::class_list, note = S7::class_any, computed = S7::new_property(S7::class_function, getter = function(self) { hits <<- hits + 1L; function(actual) NULL }))))',
    'w <- do.call(Widget, c(setNames(rep(list(function(input) NULL), length(keys)), keys), list(run = function(public_arg) NULL, info = list(public_name = 1), note = NULL)))',
    'attr(w, "_run") <- attr(w, "_note") <- attr(w, "computed") <- function(unrelated) NULL',
    'attr(w, "_info") <- list(extra_name = 1)',
    'stopifnot(identical(names(w@info), "public_name"), identical(names(formals(w@run)), "public_arg"), is.null(w@note), is.function(w@names))',
    'cat("PROPERTY_NAMES_OK\\n")',
  ].join("; "));
  assert.match(output, /PROPERTY_NAMES_OK/, output);
  const members = await inspect("w", "@");
  for (const name of reserved) {
    assert.deepEqual((await inspect("w@" + name, "arguments")).names, ["input"], name);
  }
  assert.deepEqual((await inspect("w@run", "arguments")).names, ["public_arg"]);
  assert.deepEqual((await inspect("w@info")).names, ["public_name"]);
  assert.equal(members.kinds[members.names.indexOf("note")], 2);
  assert.equal((await inspect("w@computed", "arguments")).reason, "unsafe-dispatch");
  await submit('stopifnot(hits == 0L, is.function(w@computed), hits == 1L); cat("GETTER_VERIFIED\\n")');
  assert.match(output, /GETTER_VERIFIED/, output);
});

test("oversized workspaces drop old globals and retain package metadata and direct inspection", async t => {
  let output = "";
  const { submit, inspect } = await startInspector(t, text => { output += text; });
  const snapshot = async () => {
    const result = await inspect(".GlobalEnv", "workspace");
    assert.equal(result?.status, "workspace", output);
    return result.data;
  };
  await submit("priorReport <- 1");
  const before = await snapshot();
  assert.ok(before.globalenv.priorReport);
  await submit([
    "rm(priorReport)",
    "latestReport <- list(field = 42)",
    'delayedAssign("cold", { cat("FORCED"); 1 })',
    'invisible(list2env(setNames(as.list(1:10000), paste0("feature_", 1:10000)), envir = .GlobalEnv))',
  ].join("; "));
  const large = await snapshot();
  assert.deepEqual(Object.keys(large.globalenv), []);
  assert.deepEqual(large.search, before.search);
  assert.equal((await inspect("priorReport")).status, "missing");
  assert.deepEqual((await inspect("latestReport")).names, ["field"]);
  assert.equal((await inspect(".GlobalEnv")).status, "unavailable");
  await submit('rm(list = ls(pattern = "^feature_"))');
  const after = await snapshot();
  assert.deepEqual(after.globalenv.latestReport.names, ["field"]);
  assert.equal(after.globalenv.cold.type, "promise");
  assert.doesNotMatch(output, /FORCED/);
});

test("wide workspaces publish current console symbols even when column metadata is too expensive", async t => {
  let output = "";
  const { submit, inspect } = await startInspector(t, text => { output += text; });
  const snapshot = async () => {
    const result = await inspect(".GlobalEnv", "workspace");
    assert.equal(result?.status, "workspace", output);
    return result.data;
  };
  await submit('stage_before <- TRUE');
  assert.ok((await snapshot()).globalenv.stage_before);
  await submit([
    'tbl <- as.data.frame(matrix(0, 2, 1000))',
    'for (i in 1:1000) assign(paste0("batch_", i), tbl)',
    'rm(stage_before)',
    'stage_after <- TRUE',
    'stopifnot(length(ls()) == 1003L)',
    'cat("WIDE_READY\\n")',
  ].join("; "));
  assert.match(output, /WIDE_READY/);
  const data = await snapshot();
  assert.equal(Object.keys(data.globalenv).length, 1003);
  assert.equal(data.globalenv.stage_after.type, "logical");
  assert.ok(!Object.hasOwn(data.globalenv, "stage_before"));
  for (const [prefix, expected] of [["stage_be", []], ["stage_af", ["stage_after"]]]) {
    const entries = await completion.collectCompletionEntries(completion.getCompletionContext(prefix, prefix.length),
      undefined, undefined, data, [], [], undefined, inspect);
    assert.deepEqual(entries.map(item => item.insertText), expected);
  }
  // Preview work is bounded across the snapshot. Later bindings retain
  // their own metadata and can still be inspected directly.
  const previews = Object.values(data.globalenv).filter(item => item.names);
  assert.ok(previews.length * 1000 <= 65536);
  assert.ok(previews.every(item => item.names.length === 1000));
  assert.deepEqual(data.globalenv.tbl.class, ["data.frame"]);
  assert.equal(data.globalenv.tbl.names, undefined);
  assert.equal((await inspect("tbl")).names[999], "V1000");
  await submit([
    'hits <- 0L',
    'zz_small <- list(id = 1L)',
    'delayedAssign("zz_late", { hits <<- hits + 1L; tbl })',
    'makeActiveBinding("zz_active", function() { hits <<- hits + 1L; tbl }, .GlobalEnv)',
  ].join("; "));
  const mixed = await snapshot();
  assert.deepEqual(mixed.globalenv.zz_small.names, ["id"]);
  assert.equal(mixed.globalenv.zz_late.type, "promise");
  assert.equal(mixed.globalenv.zz_active.type, "active_binding");
  await submit('stopifnot(hits == 0L); cat("WIDE_GUARDS_VERIFIED\\n")');
  assert.match(output, /WIDE_GUARDS_VERIFIED/);
  await submit('rm(list = ls(pattern = "^batch_"))');
  assert.equal((await snapshot()).globalenv.tbl.names[999], "V1000");
});

test("workspace snapshots accommodate wide tables and thousands of bindings without enlarging member queries", async t => {
  let output = "";
  const { submit, inspect } = await startInspector(t, text => { output += text; });
  const snapshot = async () => {
    const result = await inspect(".GlobalEnv", "workspace");
    assert.equal(result?.status, "workspace", output);
    return result.data.globalenv;
  };
  // Each column contributes 16 UTF-8 bytes and a four-byte length prefix.
  await submit([
    'hits <- 0L',
    'delayedAssign("report", { hits <<- hits + 1L; 42 })',
    'for (i in 1:53) assign(sprintf("batch_%02d", i), setNames(as.data.frame(matrix(0, 2, 1000)), sprintf("measurement_%04d", 1:1000)))',
  ].join("; "));
  const wide = await snapshot();
  assert.equal(wide.batch_01.names[0], "measurement_0001");
  assert.equal(wide.batch_53.names[999], "measurement_1000");
  assert.equal(wide.report.type, "promise");

  await submit('rm(list = ls(pattern = "^batch_")); for (i in 1:1000) assign(paste0("item_", i), i)');
  const many = await snapshot();
  assert.equal(many.item_1000.type, "integer");
  assert.equal(many.report.type, "promise");
  await submit('stopifnot(hits == 0L); invisible(report); stopifnot(hits == 1L); cat("LARGE_WORKSPACE_VERIFIED\\n")');
  assert.match(output, /LARGE_WORKSPACE_VERIFIED/);
  assert.equal((await inspect(".GlobalEnv", "$")).status, "unavailable");
});

test("class-aware completion follows live accessors and local overrides without evaluation", { timeout: 90000 }, async t => {
  let output = "";
  const { backend, session, submit, inspect } = await startInspector(t, text => { output += text; });
  assert.ok(backend.hasCapability(session, "member-inspection-classes"));
  const { client } = require("./helpers/console-lsp.cjs").createConsoleLsp(t, {
    requestRuntimeFunctionArguments: inspect,
  });
  const entries = text => {
    const context = completion.getCompletionContext(text, text.length, text);
    const doc = context.kind === "member" ? undefined :
      { getText: () => text, uri: client.inputDocument.uri };
    return completion.collectCompletionEntries(context, doc, { line: 0, character: text.length },
      undefined, [], [], doc && client, inspect);
  };
  const argumentsFor = async text => (await entries(text)).filter(item => item.role === "argument").map(item => item.label);
  const item = async (expression, name, operator = "$") => {
    const matches = (await entries(expression + operator)).filter(entry => entry.label === name);
    assert.equal(matches.length, 1, expression + operator + name + ": " + output);
    return matches[0];
  };

  // Only the later input reaches completion. The live accessor and the table
  // it closes over need no constructor, source document or session snapshot.
  await submit([
    'hits <- 0L',
    'ops <- new.env(parent = emptyenv())',
    'ops$filter <- function(column, value = { hits <<- hits + 1L; 1 }) { hits <<- hits + 1L }',
    'ops$run <- function(x) NULL',
    'ops$late <- ops$run',
    'ops$computed <- ops$run',
    'first <- new.env(parent = emptyenv())',
    'first$child <- list(nested = function(alpha) NULL)',
    'first$run <- 1L',
    'makeActiveBinding("computed", function() { hits <<- hits + 1L; function(secret) NULL }, first)',
    'delayedAssign("late", { hits <<- hits + 1L; function(secret) NULL }, assign.env = first)',
    'second <- new.env(parent = emptyenv())',
    'class(first) <- class(second) <- c("derived", "container")',
    '`$.container` <- function(obj, key) { if (key %in% ls(obj)) get(key, obj) else if (key %in% names(ops)) ops[[key]] else { hits <<- hits + 1L; NULL } }',
    '.DollarNames.container <- function(x, pattern) { hits <<- hits + 1L; "wrong" }',
    'box <- list(obj = first)',
    'unrelated <- 42',
  ].join("; "));
  await submit('stopifnot(identical(first$run, 1L), identical(second$run, ops$run), identical(first$filter, ops$filter)); cat("CLASS_LOOKUP_VERIFIED\\n")');
  assert.match(output, /CLASS_LOOKUP_VERIFIED/);
  const snapshot = await inspect("box$obj");
  assert.deepEqual(snapshot.classes, ["derived", "container"], output);
  assert.equal(snapshot.accessor, "$.container");
  assert.equal((await item("box$obj", "filter")).kind, 1);
  assert.equal((await item("first", "filter")).insertText, "filter()");
  assert.equal((await item("first", "run")).insertText, "run");
  assert.equal((await item("second", "run")).insertText, "run()");
  assert.equal((await item("first", "computed")).kind, 9);
  assert.equal((await item("first", "late")).insertText, "late");
  assert.equal((await item("box$obj$child", "nested")).insertText, "nested()");
  for (const [name, reason] of [["computed", "active-binding"], ["late", "deferred-binding"], ["absent", "unsafe-dispatch"]]) {
    assert.deepEqual(await inspect("first$" + name, "arguments"), { status: "suppressed", reason });
  }
  for (const enabled of [false, true]) {
    client.setStaticAnalysis(enabled);
    assert.deepEqual(await argumentsFor("box$obj$filter(column = 1, "), ["value"]);
    assert.deepEqual(await argumentsFor("first$run("), []);
    assert.deepEqual(await argumentsFor("second$run("), ["x"]);
  }
  await submit('assign("filter", function(override) NULL, envir = first)');
  assert.deepEqual(await argumentsFor("first$filter("), ["override"]);
  assert.deepEqual(await argumentsFor("second$filter("), ["column", "value"]);
  await submit('`$.derived` <- function(x, name) { hits <<- hits + 1L; function(other) NULL }');
  assert.equal((await inspect("first")).accessor, null);
  assert.deepEqual((await entries("first$")).map(entry => entry.label), []);
  assert.deepEqual(await inspect("first$filter", "arguments"), { status: "suppressed", reason: "unsafe-dispatch" });
  await submit('rm("$.derived"); ops$filter <- function(new_arg) NULL');
  assert.deepEqual(await argumentsFor("second$filter("), ["new_arg"]);
  await submit('wrapped <- structure(list(method = function(input) NULL), class = "plain_list")');
  assert.deepEqual(await inspect("wrapped$method", "arguments"), { status: "arguments", names: ["input"] });
  await submit('catalog <- list(run = function(shared_arg) NULL, reset = function(force) NULL); `$.collection` <- function(x, key) if (key %in% names(x)) x[[key]] else catalog[[key]]; record <- structure(list(run = function(local_arg) NULL), class = "collection")');
  assert.equal((await item("record", "reset")).insertText, "reset()");
  assert.deepEqual(await argumentsFor("record$run("), ["local_arg"]);
  assert.deepEqual(await argumentsFor("record$reset("), ["force"]);
  await submit([
    'ref <- structure(42, class = "handle")',
    '`$.handle` <- function(x, key) catalog[[key]]',
    '`@.collection` <- function(x, key) if (key %in% names(catalog)) catalog[[key]] else x[[key]]',
    'stopifnot(identical(ref$run, catalog$run), identical(record@run, catalog$run), !identical(record$run, record@run))',
    'cat("LOOKUP_ORDER_VERIFIED\\n")',
  ].join("; "));
  assert.match(output, /LOOKUP_ORDER_VERIFIED/);
  assert.equal((await item("ref", "run")).insertText, "run()");
  assert.deepEqual(await argumentsFor("ref$run("), ["shared_arg"]);
  assert.equal((await item("record", "run", "@")).insertText, "run()");
  assert.deepEqual(await argumentsFor("record@run("), ["shared_arg"]);
  await submit('`[[.collection` <- function(x, ...) { hits <<- hits + 1L; NULL }');
  assert.deepEqual((await entries("record$")).map(entry => entry.label), ["reset"]);
  assert.deepEqual(await inspect("record$run", "arguments"), { status: "suppressed", reason: "unsafe-dispatch" });
  await submit([
    'obj <- structure(list(foo = function(arg) NULL), class = "Special")',
    '`$.Special` <- local({ `[[.Special` <- function(x, ...) 42; function(obj, key) obj[[key]] })',
    'stopifnot(identical(obj$foo, 42))',
    'cat("LOCAL_DISPATCH_VERIFIED\\n")',
  ].join("; "));
  assert.match(output, /LOCAL_DISPATCH_VERIFIED/);
  assert.deepEqual((await entries("obj$")).map(entry => entry.label), []);
  assert.deepEqual(await inspect("obj$foo", "arguments"), { status: "suppressed", reason: "unsafe-dispatch" });
  await submit('`$.Special` <- local({ names.Special <- function(x) { hits <<- hits + 1L; character() }; function(x, key) if (key %in% names(x)) x[[key]] else NULL })');
  assert.equal((await inspect("obj")).accessor, null);
  await submit('ls <- function(...) { hits <<- hits + 1L; character() }');
  assert.equal((await inspect("first")).accessor, null);
  await submit('rm(ls); rm(ops); delayedAssign("ops", { hits <<- hits + 1L; new.env() })');
  assert.deepEqual((await inspect("second")).names, []);
  assert.deepEqual(await inspect("second$filter", "arguments"), { status: "suppressed", reason: "unsafe-dispatch" });
  await submit('rm(ops); makeActiveBinding("ops", function() { hits <<- hits + 1L; new.env() }, .GlobalEnv)');
  assert.deepEqual((await inspect("second")).names, []);
  await submit('rm(ops); other <- new.env(); class(other) <- ""');
  assert.deepEqual(await inspect("other"), { status: "suppressed", reason: "unsafe-dispatch" });
  await submit([
    'Child <- R6::R6Class("Child", inherit = R6::R6Class("Base", public = list(run = function(data) NULL)), active = list(size = function() { hits <<- hits + 1L; 1L }))',
    'child <- Child$new()',
    'methods::setClass("BaseFour", slots = c(callable = "function"))',
    'methods::setClass("ChildFour", contains = "BaseFour", slots = c(child = "ANY"))',
    'four <- methods::new("ChildFour", callable = function(from_slot) NULL, child = child)',
    'ParentSeven <- S7::new_class("ParentSeven", properties = list(action = S7::class_function, computed = S7::new_property(S7::class_function, getter = function(self) { hits <<- hits + 1L; function(fake) NULL })))',
    'ChildSeven <- S7::new_class("ChildSeven", parent = ParentSeven, properties = list(child = S7::class_any, empty = S7::class_any))',
    'seven <- ChildSeven(action = function(from_property) NULL, child = four)',
    'rm(ParentSeven, Child)',
    'cat("MIXED_CLASSES_READY\\n")',
  ].join("; "));
  assert.match(output, /MIXED_CLASSES_READY/);
  const definition = await inspect("ChildSeven", "@");
  assert.ok(definition.names.includes("properties"));
  assert.ok(!definition.names.includes("S7_dispatch"));
  assert.equal((await item("ChildSeven", "constructor", "@")).insertText, "constructor()");
  assert.deepEqual(await argumentsFor("ChildSeven@constructor("), ["action", "child", "empty"]);
  await submit('rm(ChildSeven)');
  const props = await inspect("seven", "@");
  assert.deepEqual(props.classes, ["ChildSeven", "ParentSeven", "S7_object"], output);
  assert.equal(props.accessor, "@.S7_object");
  assert.deepEqual(props.names.sort(), ["action", "child", "computed", "empty"]);
  assert.equal((await item("seven", "computed", "@")).kind, 9);
  assert.equal((await item("seven", "action", "@")).insertText, "action()");
  assert.equal((await item("seven@child", "child", "@")).slot, true);
  assert.equal((await item("seven@child@child", "run")).insertText, "run()");
  assert.equal((await item("seven@child@child", "size")).kind, 9);
  assert.deepEqual(await inspect("seven@computed", "arguments"), { status: "suppressed", reason: "unsafe-dispatch" });
  assert.deepEqual(await inspect("child$size"), { status: "suppressed", reason: "active-binding" });
  for (const enabled of [false, true]) {
    client.setStaticAnalysis(enabled);
    assert.deepEqual(await argumentsFor("seven@action("), ["from_property"]);
    assert.deepEqual(await argumentsFor("seven@child@callable("), ["from_slot"]);
    assert.deepEqual(await argumentsFor("seven@child@child$run("), ["data"]);
  }
  await submit('stopifnot(identical(names(formals(seven@action)), "from_property"), is.function(seven@child@child$run)); cat("MIXED_CLASSES_VERIFIED\\n")');
  assert.match(output, /MIXED_CLASSES_VERIFIED/);
  await submit('`@.ChildSeven` <- function(x, name) { hits <<- hits + 1L; function(wrong) NULL }');
  assert.deepEqual(await inspect("seven@action", "arguments"), { status: "suppressed", reason: "unsafe-dispatch" });
  await submit('rm("@.ChildSeven"); alt <- new.env(); alt$go <- function(v) NULL; class(alt) <- "alternate"; `@.alternate` <- function(x, name) if (name %in% ls(x)) get(name, x) else NULL');
  assert.equal((await inspect("alt", "@")).accessor, "@.alternate");
  assert.deepEqual(await argumentsFor("alt@go("), ["v"]);
  // A class may publish names only through an active binding. Neither
  // enumerating properties nor completing a call may request those names.
  await submit('table_obj <- new.env(parent = emptyenv()); makeActiveBinding("columns", function() { hits <<- hits + 1L; "secret_field" }, table_obj); class(table_obj) <- "hidden_table"; names.hidden_table <- function(x) { hits <<- hits + 1L; x$columns }');
  assert.equal((await item("table_obj", "columns")).kind, 9);
  assert.deepEqual(await inspect("table_obj$columns", "arguments"), { status: "suppressed", reason: "active-binding" });
  assert.equal((await entries("table_obj$secret")).length, 0);
  assert.ok(!(await entries('table_obj[["secret')).some(x => x.label === "secret_field"));
  await submit('cat("INSPECTION_HITS", hits, "\\n")');
  assert.match(output, /INSPECTION_HITS\s+0/);

  // Exercise the public APIs when installed, including a column that shares
  // a method name. Package installation stays optional for contributors.
  await submit('if (requireNamespace("polars", quietly = TRUE)) cat("HAVE_POLARS\\n"); if (requireNamespace("arrow", quietly = TRUE)) cat("HAVE_ARROW\\n")');
  if (output.includes("HAVE_POLARS")) {
    t.diagnostic("Checking live polars methods and delayed S3 dispatch");
    await submit('df <- polars::as_polars_df(iris); chain_lazy <- function() rlang::env_binding_are_lazy(asNamespace("polars"), c("$.polars_data_frame", "polars_dataframe__methods", "$.polars_group_by")); cold <- chain_lazy()');
    for (const enabled of [false, true]) {
      client.setStaticAnalysis(enabled);
      // Never infer that an unexecuted transformation has a particular
      // return class. An unmaterialized method table supplies no formals.
      if ((await inspect("df")).accessor === null) {
        assert.deepEqual(await argumentsFor("df$group_by("), []);
        assert.equal((await entries("df$gro")).length, 0);
        assert.equal((await entries("df$col")).length, 0);
      } else {
        assert.equal((await item("df", "columns")).kind, 9);
      }
      assert.deepEqual(await argumentsFor('df$group_by("Species")$agg(n = polars::pl$len())$sort(descend'), []);
      assert.deepEqual(await entries('df$unpivot(index="Species")$coll'), []);
      for (const text of ['df$Sp', 'df[["Sp', 'df$group_by("Sp', 'df$filter(pl$col("Sp']) {
        assert.ok(!(await entries(text)).some(x => x.label === "Species"), text);
      }
      for (const text of ['df$group_by()$ag', 'df$group_by("Species")$',
        'df$group_by({ hits <<- hits + 1L; "Species" })$agg',
        'df$filter(polars::pl$col("Sepal.Length") > 5)$group_by("Species")$ag']) {
        assert.equal((await entries(text)).length, 0, text);
      }
      assert.equal((await entries('df$unknown()$')).length, 0);
    }
    await submit('`$.polars_data_frame` <- function(x, key) { hits <<- hits + 1L; NULL }');
    for (const enabled of [false, true]) {
      client.setStaticAnalysis(enabled);
      assert.equal((await inspect("df")).accessor, null);
      assert.deepEqual(await argumentsFor("df$group_by("), []);
      assert.deepEqual(await argumentsFor('df$group_by("Species")$agg()$sort('), []);
      assert.equal((await entries('df$group_by("Species")$ag')).length, 0);
    }
    await submit('rm("$.polars_data_frame")');
    await submit('stopifnot(identical(cold, chain_lazy()), hits == 0L); cat("CHAIN_LAZY_VERIFIED\\n")');
    assert.match(output, /CHAIN_LAZY_VERIFIED/);
    await submit('frame <- polars::pl$DataFrame(a = 1:3); container <- list(frame = frame); s3 <- get(".__S3MethodsTable__.", baseenv()); lazy <- function() rlang::env_binding_are_lazy(s3, "$.polars_data_frame"); before <- lazy()');
    assert.equal((await item("container$frame", "columns")).kind, 9);
    assert.equal((await item("container$frame", "sort")).insertText, "sort()");
    assert.equal((await item("frame", "height")).kind, 9);
    assert.ok((await argumentsFor("frame$sort(descending = TRUE, ")).includes("nulls_last"));
    await submit('stopifnot(identical(before, lazy()), is.function(frame$sort)); cat("SORT_VERIFIED\\n")');
    assert.match(output, /SORT_VERIFIED/);
    assert.equal((await inspect("frame$sort", "arguments")).status, "arguments");
    await submit('result <- df$group_by("Species")$agg(mean_sepal = polars::pl$col("Sepal.Length")$mean()); stopifnot(result$height == 3L); cat("IRIS_VERIFIED\\n")');
    assert.match(output, /IRIS_VERIFIED/);
    await submit('stopifnot(bindingIsActive("columns", df), identical(names(df), names(iris)), df[["Species"]]$len() == 150L); cat("COLUMNS_VERIFIED\\n")');
    assert.match(output, /COLUMNS_VERIFIED/);
    assert.ok(!(await entries('df[["col')).some(entry => entry.label === "columns"));
    for (const object of ["df", "result"]) {
      assert.equal((await item(object, "columns")).kind, 9);
      assert.equal((await entries(object + "$Sp")).some(x => x.label === "Species"), false);
    }
    await submit('grouped <- df$group_by("Species"); invisible(grouped$agg); u <- df$unpivot(index="Species")');
    assert.equal((await item("grouped", "agg")).insertText, "agg()");
    assert.equal((await item("u", "write_csv")).insertText, "write_csv()");
    assert.ok(!(await entries("u$coll")).some(entry => entry.label === "collect"));
    assert.ok((await argumentsFor("result$sort(descend")).includes("descending"));
    await submit('lazy_frame <- frame$lazy(); series <- polars::pl$Series("x", 1:3); invisible(series$len())');
    assert.equal((await item("lazy_frame", "select")).insertText, "select()");
    assert.equal((await item("series", "slice")).insertText, "slice()");
    assert.deepEqual(await argumentsFor("series$slice("), ["offset", "length"]);
  }
  if (output.includes("HAVE_ARROW")) {
    t.diagnostic("Checking live arrow methods and column precedence");
    await submit('tab <- arrow::Table$create(Slice = 1:3)');
    assert.equal((await item("tab", "Slice")).insertText, "Slice()");
    assert.equal((await item("tab", "num_rows")).kind, 9);
    assert.deepEqual(await argumentsFor("tab$Slice(offset = 1, "), ["length"]);
    await submit('stopifnot(is.function(tab$Slice)); cat("SLICE_VERIFIED\\n")');
    assert.match(output, /SLICE_VERIFIED/);
  }
});

// This test starts two language servers and compiles the native callback fixture.
// The compiler alone has a 60-second allowance. Keep individual query deadlines.
test("real embedded R completion inspects nested storage without running user code", { timeout: 120000 }, async t => {
  let output = "";
  const { root, cwd, rPath, env, backend, session, submit, until } =
    await startInspector(t, text => { output += text; });
  const inspectTyped = (root, steps = [], target = "$") =>
    backend.inspectMemberNames(session, { root, steps, target });
  const inspect = async (root, steps = [], target = "$") => {
    const result = await inspectTyped(root, steps, target);
    return result?.status === "available" ? { status: "available", names: result.names } : result;
  };
  const available = (names) => ({ status: "available", names });

  // Real idle R source inspection feeds the real, separate language server.
  // The frontend document deliberately contains only the later completion input.
  const { client: sourceClient } = require("./helpers/console-lsp.cjs").createConsoleLsp(t);
  const completeStored = async (text, cursor = text.length, useStoredSource = true) => {
    const before = text.slice(0, cursor).split("\n");
    const lines = text.split("\n");
    const row = before.length - 1, col = before.at(-1).length;
    const context = completion.getStaticCompletionContext(lines[row], col, text.slice(0, cursor), text.slice(cursor));
    const bindings = createGuardedBindingResolver(useStoredSource
      ? (name, target) => inspect(name, [], target)
      : async () => ({ status: 'missing' }));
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
  await submit('mixed_default <- function(choice = c("red", "blue")) NULL; formals(mixed_default)$other <- attr(native_safety$names, "names"); .Call("member_safety_reset")');
  await submit('alt_dim <- list(list(inner = 1)); dim(alt_dim) <- alt_index; plain_dim <- array(list(list(inner = 1)), dim = 1L, dimnames = list("entry")); .Call("member_safety_reset")');
  for (const expression of ["alt_dim", "alt_dim$entry", 'alt_dim[["entry"]]', "alt_dim[1]"]) {
    assert.deepEqual(await backend.inspectMemberNames(session, parseRuntimeMemberQuery(expression)),
      { status: "suppressed", reason: "unsafe-altrep" }, expression);
  }
  assert.deepEqual((await inspectTyped("plain_dim")).names, ["entry"]);
  assert.deepEqual((await inspectTyped("plain_dim", [{ kind: "field", name: "entry" }])).names, ["inner"]);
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
  const snapshot = await inspectTyped(".GlobalEnv", [], "workspace");
  assert.equal(snapshot.status, "workspace");
  assert.equal(snapshot.data.globalenv.alt_index.type, "integer");
  assert.equal(snapshot.data.globalenv.alt_dim.type, "list");
  assert.equal(snapshot.data.globalenv.alt_dim.names, undefined);
  assert.deepEqual(snapshot.data.globalenv.plain_dim.names, ["entry"]);
  assert.match(snapshot.data.globalenv.mixed_default.str, /choice.*red.*blue.*other/);
  assert.deepEqual(await inspectTyped("mixed_default", [], "signature"),
    { status: "signature", text: snapshot.data.globalenv.mixed_default.str });
  assert.deepEqual(await inspect("mixed_default", [], "source"), { status: "suppressed", reason: "unsafe-altrep" });
  assert.equal(snapshot.data.globalenv.native_database.type, "environment");
  await submit('cat("NATIVE_SAFETY_COUNTS:", paste(.Call("member_safety_counts"), collapse = ","), "\\n")');
  await until(() => output.includes("NATIVE_SAFETY_COUNTS:"), "native safety counters");
  assert.match(output, /NATIVE_SAFETY_COUNTS:\s*0,0,0,0,0/,
    "inspection must not run ALTREP length/element or database exists/get/objects callbacks");
  await submit('invisible(length(dim(alt_dim))); cat("DIM_CALLBACK_LIVE:", .Call("member_safety_counts")[1] > 0L, "\\n"); .Call("member_safety_reset")');
  assert.match(output, /DIM_CALLBACK_LIVE:\s*TRUE/);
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
  // Combine the real native response with an R-serialized workspace snapshot.
  // A missing name is JSON null; it must not abort either UI before native
  // results or independent global index variables can reach the user.
  await submit('x <- setNames(list(list(wrong = 1), list(right = 2)), c(NA_character_, "NA")); idx <- NA_character_; x$stale <- 1; cat("MISSING_NAMES_SNAPSHOT:", jsonlite::toJSON(list(globalenv = list(x = list(type = typeof(x), class = class(x), names = names(x)), idx = list(type = typeof(idx)))), auto_unbox = TRUE, null = "null", force = TRUE, digits = NA), "\\n", sep = "")');
  const missingSnapshot = JSON.parse(output.match(/MISSING_NAMES_SNAPSHOT:([^\r\n]+)/)[1]);
  assert.deepEqual(missingSnapshot.globalenv.x.names, [null, "NA", "stale"]);
  assert.equal(missingSnapshot.globalenv.x.class, "list");
  // Fresh native results must also supersede stale names for unboxed classes.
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
      ["x$", ["`NA`"]], ["x[[id", ["idx"]], ["x[[idx", ["idx"]],
      ['x[["NA"]]$', ["right"]], ["x[[idx]]$", []],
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
      const showing = lang.handleAutocomplete({ input, force: true,
        getCurrentInput: () => input, getWorkspaceData: () => missingSnapshot,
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
  assert.deepEqual(await inspectTyped("custom_env", [], "[["), unsafeDispatch,
    "a custom [[ can expose keys unrelated to the stored bindings");
  await submit('assign("callable", function() NULL, envir = custom_env)');
  assert.deepEqual((await inspectTyped("custom_env")).names, []);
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
  assert.deepEqual(await inspect("s4data", [], "@"), available([".Data", "inner"]));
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
  const argumentsFor = (expression, target = "arguments") => backend.inspectMemberNames(session, parseRuntimeMemberQuery(expression, target));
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
  assert.deepEqual(await inspect("classed", [], "$"), available([]));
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
  assert.deepEqual(await inspect("wide_limit"), { status: "unavailable" });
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
  // [ on data.table selects rows (or joins); it cannot use a list-column view.
  await submit('slice_dt <- data.table::data.table(alpha = 1:3, beta = 4:6); slice_df <- as.data.frame(slice_dt); slice_list <- list(alpha = list(child = 1), beta = 2); slice_nested <- list(tbl = slice_dt); slice_index <- 2L; slice_name <- "alpha"; stopifnot(identical(names(slice_dt[1]), c("alpha", "beta")), identical(names(slice_dt[2]), c("alpha", "beta")))');
  for (const expression of ["slice_dt[1]", "slice_dt[2]", "slice_dt[3]",
    'slice_dt["alpha"]', "slice_dt[slice_index]", "slice_dt[slice_name]",
    "slice_nested$tbl[1]", "slice_dt[1][[1]]"]) {
    for (const target of ["$", "[", "[["]) {
      const result = await backend.inspectMemberNames(session, parseRuntimeMemberQuery(expression, target));
      assert.deepEqual(result, { status: "suppressed", reason: "unsafe-dispatch" }, expression + target);
      const input = expression + target;
      const context = completion.getCompletionContext(input, input.length);
      const items = await completion.collectCompletionEntries(context, undefined, undefined,
        undefined, [], [], undefined, (receiver, operator) =>
          backend.inspectMemberNames(session, parseRuntimeMemberQuery(receiver, operator)));
      assert.deepEqual(items, [], "suppressed rows must not become cached columns: " + input);
    }
  }
  for (const expression of ["slice_df[1]", "slice_list[1]"]) {
    const result = await backend.inspectMemberNames(session, parseRuntimeMemberQuery(expression));
    assert.equal(result.status, "available", expression);
    assert.deepEqual(result.names, ["alpha"], expression);
  }
  // Safe slices retain R's receiver semantics through literal, stored and
  // repeated selectors. Check the native result and the frontend merge without
  // a workspace snapshot so cached top-level columns cannot conceal a regression.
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
        if (accessor === "[[" || accessor === "$") {
          if (accessor === "[[") {
            assert.deepEqual(await inspectTyped(root, [], accessor), unsafeDispatch, location + " " + name);
          }
          if (klass === "data.frame") {
            assert.deepEqual(await inspectTyped(root, [{kind:"slice-index", index:1}], accessor),
              unsafeDispatch, location + " " + name);
          }
        }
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
      {status:"available",names:["child"],kinds:[0],classes:[],accessor:"$"}, receiver);
  }
  await submit('invisible(Sys.setlocale("LC_CTYPE", "C"))');
  for (const receiver of paths) {
    assert.deepEqual(await backend.inspectMemberNames(session, parseRuntimeMemberQuery(receiver)),
      {status:"unavailable"}, receiver);
  }
  await submit('invisible(Sys.setlocale("LC_CTYPE", saved_ctype))');
  assert.deepEqual(await backend.inspectMemberNames(session, parseRuntimeMemberQuery(paths[0])),
    {status:"available",names:["child"],kinds:[0],classes:[],accessor:"$"});
  output = "";
  await submit('cat("SAFE_HITS:", hits, "\\n")');
  await until(() => /SAFE_HITS:\s*0/.test(output), "counter output");
  assert.match(output, /SAFE_HITS:\s*0/);
});


test("static routing preserves search-path identity, opaque callables and stored factory signatures", { timeout: 120000 }, async (t) => {
  const root = path.resolve(__dirname, "..");
  const vscode = { Position: class {
    constructor(line, character) {
      Object.assign(this, { line, character });
    }
  }, CompletionItemKind: { Method: 1, Function: 2, Field: 4, Variable: 5, Property: 9, Text: 0, Snippet: 14 }, QuickPickItemKind: { Separator: -1 }, window: { createOutputChannel: () => ({ appendLine() {
  }, dispose() {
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
  const library = path.join(cwd, 'library'), pkg = path.join(cwd, 'rconsolebindingtest');
  fs.mkdirSync(library);
  fs.mkdirSync(path.join(pkg, 'R'), { recursive: true });
  fs.writeFileSync(path.join(pkg, 'DESCRIPTION'), [
    'Package: rconsolebindingtest', 'Version: 1.0', 'Title: Binding Inspection Test',
    'Description: A test package.', 'Author: Test', 'Maintainer: Test <test@example.org>', 'License: MIT', '',
  ].join('\n'));
  fs.writeFileSync(path.join(pkg, 'NAMESPACE'), [
    'export(api)', 'export(new_report)', 'S3method("$", rconsolebindingtest_report)',
    'S3method("$", rconsolebindingtest_summary)', '',
  ].join('\n'));
  fs.writeFileSync(path.join(pkg, 'R', 'api.R'), [
    'api <- list(scan = function(path) NULL)',
    'new_report <- function(...) structure(list(...), class = "rconsolebindingtest_report")',
    'report__build <- function(...) structure(list(...), class = "rconsolebindingtest_summary")',
    'summary__save <- function(...) new_report(...)',
    'report__maybe <- function(...) if (length(list(...))) report__build(...) else NULL',
    '`$.rconsolebindingtest_report` <- function(x, name) {',
    '  options(rconsole.accessed = TRUE)',
    '  if (name %in% names(x)) x[[name]] else switch(name, build = report__build, maybe = report__maybe)',
    '}',
    '`$.rconsolebindingtest_summary` <- function(x, name) if (name == "save") summary__save', '',
  ].join('\n'));
  execFileSync(rPath, ['CMD', 'INSTALL', '--no-byte-compile', '--no-test-load', '-l', library, pkg],
    { stdio: 'pipe', timeout: 30000 });
  const { client } = require("./helpers/console-lsp.cjs").createConsoleLsp(t, {
    libraries: [library], requestRuntimeFunctionArguments: inspect,
  });
  const lang = new RTermLang({ extensionPath: root, rPath: "R", env: {}, getStaticAnalysisEnabled: () => true, requestRuntimeMemberCompletions: inspect, requestRuntimeFunctionSource: (name, target = "source") => backend.inspectMemberNames(session, { root: name, steps: [], target }) });
  lang.getCompletionProvider = async () => ({ provideStaticCompletion: async request => {
    const outcome = await client.provideStaticCompletion(request);
    const r = outcome.completion;
    return { ...outcome, completion: r && { ...r, items: r.items.map(x => ({ ...x, kind: x.kind - 1 })) } };
  } });
  lang.getOrOpenCompletionDocument = async (text) => ({ getText: () => text, uri: client.inputDocument.uri });
  const complete = async (text) => {
    const lines = text.split("\n"), input = { text, lines, currentLine: lines.at(-1), cursorRow: lines.length - 1, cursorCol: lines.at(-1).length, textBeforeCursor: text };
    let entries = [];
    await lang.handleAutocomplete({ input, getCurrentInput: () => input, getWorkspaceData: () => void 0, applyCompletion() {
    }, onInlineEntries: (e) => {
      entries = e;
    } });
    return entries.filter((x) => "insertText" in x).map((x) => ({ label: x.label, insert: x.insertText }));
  };
  // Routing is under test here, not the separate R language server's cold
  // start. Startup and native package indexing can exceed a single static
  // completion request's 10-second budget on slower macOS runners.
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
  assert.deepEqual(await inspect('iris', '$'), { status: 'package' }, 'lazy package datasets remain unforced');
  assert.deepEqual(await inspect('data.frame', 'source'), { status: 'package' });
  await expectPackageMember('iris$', 'Sepal.Length');
  assert.deepEqual(await inspect('iris', 'binding'), { status: 'package' });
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
    assert.deepEqual(await complete(text), [], text);
    assert.deepEqual((await complete('iris <- data.frame(draft=1)\n' + text)).map(x => x.insert), ['draft']);
  }
  await submit('stopifnot(review_hits == 0L); rm(iris, computed_index)');

  await submit(`library(rconsolebindingtest, lib.loc=${JSON.stringify(library.replaceAll('\\', '/'))})`);
  await client.syncSessionState({ attachedPackages: ['rconsolebindingtest', 'stats', 'graphics', 'grDevices', 'utils', 'datasets', 'methods', 'base'] });
  assert.deepEqual(await inspect('api$scan', 'arguments'), { status: 'package' });
  const deadline = Date.now() + 15000;
  while (!(await complete('rconsolebindingtest::api$scan(')).some(x => x.insert === 'path = ')) {
    assert.ok(Date.now() < deadline, 'installed fixture metadata is available');
    await delay(50);
  }
  assert.deepEqual((await complete('api$scan(')).map(x => x.insert), ['path = ']);
  await submit('report <- new_report(); other <- new_report(build = function() NULL)');
  assert.deepEqual(await complete('report$bu'), [], 'an opaque accessor cannot expose an unverified method');
  assert.deepEqual((await complete('report <- list(build = function(own_arg) NULL)\nreport$bu')).map(x => x.insert),
    ['build()'], 'a draft definition can supply a member when live dispatch is unknown');
  assert.deepEqual(await complete('report$build(review_hits <<- 1L)$'), []);
  assert.deepEqual(await complete('report$build()$save()$bu'), []);
  assert.deepEqual(await complete('report$build()$save('), []);
  assert.deepEqual((await complete('report <- list(build = function() list(draft = function(arg) NULL))\nreport$build()$draft(')).map(x => x.insert),
    ['arg = '], 'the language server can infer arguments from an editable chain');
  assert.deepEqual((await complete('report <- list(build = function() list(draft = 1))\nreport$build()$')).map(x => x.insert),
    ['draft'], 'the language server can infer members of an editable chain');
  assert.deepEqual(await complete('report$maybe()$'), [], 'an ambiguous return type is insufficient');
  assert.deepEqual(await complete('other$build()$'), [], 'the instance supplies its own method');
  await submit('`$.rconsolebindingtest_summary` <- function(x, name) NULL');
  assert.deepEqual(await complete('report$build()$'), [], 'a masked accessor cannot prove a return type');
  await submit('rm("$.rconsolebindingtest_summary"); stopifnot(review_hits == 0L, is.null(getOption("rconsole.accessed")), is.function(report$build()$save)); cat("REPORT_VERIFIED\\n")');
  assert.match(output, /REPORT_VERIFIED/);
  await submit('api <- list(scan = base::sum)');
  assert.deepEqual(await inspect('api$scan', 'arguments'), { status: 'arguments', names: ['...', 'na.rm'] });
  assert.deepEqual((await complete('api$scan(na.r')).map(x => x.insert), ['na.rm = ']);
  assert.deepEqual((await complete('api <- list(scan=function(draft) NULL)\napi$scan(')).map(x => x.insert), ['draft = ']);
  assert.deepEqual((await complete('rconsolebindingtest::api$scan(')).map(x => x.insert), ['path = ']);
  for (const setup of [
    'api <- list(scan = base::`[`)',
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
  assert.deepEqual(await complete('api[[identity("scan")]]('), [], 'computed callable selectors cannot borrow package formals');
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
  await submit(' { stopifnot(review_hits == 0L); cat("STATIC_ROUTING_SAFE\\n") }');
  assert.ok(output.includes("STATIC_ROUTING_SAFE\r\n") || output.includes("STATIC_ROUTING_SAFE\n"));
});
