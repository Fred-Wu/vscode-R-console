const assert = require("node:assert/strict");
const path = require("node:path");
const loadSource = require("../helpers/load-source.cjs");
const { packageCompletionEdit, waitFor } = require("../helpers/console-lsp.cjs");
const { nativeStaticEvidence } = require("../helpers/native-static-evidence.cjs");

// Observe real Quick Picks alongside inline entries without invoking a
// selection. Both frontends must apply edits to the original console buffer.
function completionHarness(options) {
  const vscode = require("vscode");
  let picker;
  const { RTermLang } = loadSource("src/Terminal/rTerminal/lang.ts", {
    "vscode-languageclient/node": require("vscode-languageclient/node"),
    // Copy descriptors without reading unrelated proposed-API getters.
    vscode: Object.create(null, {
      ...Object.getOwnPropertyDescriptors(vscode),
      window: { value: Object.create(vscode.window, {
        createQuickPick: { value: (...args) => {
          picker = vscode.window.createQuickPick(...args);
          // Let the test close the picker after the server replies, even in a background window.
          picker.ignoreFocusOut = true;
          return picker;
        } },
      }) },
    }),
  });
  const lang = new RTermLang({
    extensionPath: path.resolve(__dirname, "../.."),
    rPath: process.env.R_TEST_EXECUTABLE || "R", env: { ...process.env }, ...options,
  });
  async function complete(mode, marked, expected, search) {
    const cursorCol = marked.indexOf("│"), text = marked.replace("│", "");
    const input = { text, currentLine: text, lines: [text], cursorRow: 0,
      cursorCol, textBeforeCursor: text.slice(0, cursorCol) };
    picker = undefined;
    let items = [];
    const showing = lang.handleAutocomplete({ input, force: mode === "F7", getCurrentInput: () => input,
      getWorkspaceData: () => undefined, applyCompletion() {},
      onInlineEntries: mode === "inline" ? result => { items = result; } : undefined });
    try {
      const waitMs = 10000;
      if (search !== undefined) {
        const openDeadline = Date.now() + waitMs;
        while (!picker && Date.now() < openDeadline) await new Promise(resolve => setTimeout(resolve, 20));
        assert.ok(picker, "Quick Pick did not open");
        picker.value = search;
      }
      const results = () => mode === "inline" ? items : picker?.items ?? [];
      const hasExpected = () => results().some(item => item.insertText === expected);
      // Observe local results immediately while R starts. Give the server
      // its reply window only once startup finishes.
      await waitFor(() => hasExpected() || !lang.consoleLsp?.startPromise, "R language server startup timed out");
      const replyDeadline = Date.now() + waitMs;
      while (!hasExpected() && Date.now() < replyDeadline) {
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.ok(hasExpected(),
        `${mode} ${marked} (search ${JSON.stringify(search)}, static ${options.getStaticAnalysisEnabled()}) ` +
        `missing ${expected}, received ${JSON.stringify(results().map(item => item.insertText ?? item.label))}`);
      return results().filter(item => "insertText" in item);
    } finally {
      picker?.hide();
      await showing;
    }
  }
  return { lang, complete };
}

suite("Completion in the VS Code extension host", () => {
  test("F7 on empty input finds a qualified function typed inside Quick Pick", async () => {
    let staticMode = false;
    const { lang, complete } = completionHarness({ getStaticAnalysisEnabled: () => staticMode });
    try {
      for (staticMode of [false, true]) {
        const [first] = await complete("F7", "│", "stats::lm()", "stats::lm");
        assert.match(first.label, /stats::lm$/);
        assert.equal(first.insertText, "stats::lm()");
        assert.deepEqual([first.snapshotInput, first.replaceStart, first.replaceEnd], ["", 0, 0]);
      }
    } finally { await lang.dispose(); }
  });

  test("inline, Tab and F7 show late package exports before a prefix is typed", async () => {
    let staticMode = false;
    const { lang, complete } = completionHarness({ getStaticAnalysisEnabled: () => staticMode });
    try {
      const packages = [["base::", "rowSums()"]];
      const { runRJson } = require("../helpers/run-r-json.cjs");
      if (runRJson('cat(jsonlite::toJSON(length(find.package("Matrix", quiet = TRUE)) > 0L, auto_unbox = TRUE))')) {
        packages.push(["Matrix::", "rowSums()"]);
      }
      for (staticMode of [false, true]) {
        for (const mode of ["inline", "Tab", "F7"]) {
          for (const [prefix, expected] of packages) {
            const items = await complete(mode, prefix + "│", expected);
            const choice = items.find(item => item.insertText === expected);
            assert.equal(choice.replaceStart, prefix.length);
            assert.equal(choice.source, "lsp");
          }
        }
      }
    } finally { await lang.dispose(); }
  });

  test("inline, Tab and F7 match consecutive letters in workspace names regardless of case", async () => {
    let staticMode = false;
    const { lang, complete } = completionHarness({ getStaticAnalysisEnabled: () => staticMode });
    try {
      const globalenv = {
        my_reading: { type: "double" }, m_e_a_n: { type: "double" },
        previous_Mean: { type: "double" }, mean_total: { type: "double" },
      };
      lang.updateSessionData({ search: ["package:stats", "package:base"], globalenv });
      for (staticMode of [false, true]) {
        for (const mode of ["inline", "Tab", "F7"]) {
          const entries = await complete(mode, "mEaN│", "mean_total");
          const matches = entries.map(entry => entry.insertText).filter(name => Object.hasOwn(globalenv, name));
          assert.deepEqual(matches.sort(), ["mean_total", "previous_Mean"], mode);
        }
      }
    } finally { await lang.dispose(); }
  });

  test("package edits and loader bindings reach inline, Tab and F7 in both modes", async () => {
    let staticMode = false;
    const { lang, complete } = completionHarness({ getStaticAnalysisEnabled: () => staticMode });
    try {
      for (staticMode of [false, true]) {
        const session = { search: ["package:stats", "package:base"], globalenv: {} };
        lang.updateSessionData(session);
        // A standalone identifier can receive an early workspace-only reply.
        const expression = "x <- stat";
        const edit = await packageCompletionEdit(await lang.getCompletionProvider(), expression, "stats");
        const items = await complete("inline", expression + "│", edit);
        assert.ok(items.some(item => item.source === "lsp" && item.insertText === edit &&
          item.replaceStart === "x <- ".length));
        for (const mode of ["inline", "Tab", "F7"]) {
          for (const marked of ["library(package = stat│)", 'library(package = "stat│old")',
            'library("stat│old")', "requireNamespace('stat│old')"]) {
            const entries = await complete(mode, marked, "stats");
            const text = marked.replace("│", ""), item = entries.find(item => item.insertText === "stats");
            assert.equal(text.slice(0, item.replaceStart) + item.insertText + text.slice(item.replaceEnd ?? marked.indexOf("│")),
              marked.replace(/stat│(old)?/, "stats"), marked);
          }
        }
        lang.updateSessionData({ ...session, globalenv: {
          library: { type: "closure", str: 'function(package = c("starter", "status"))' },
        } });
        for (const mode of ["inline", "Tab", "F7"]) {
          const entries = await complete(mode, 'library(package = "sta│")', "starter");
          assert.deepEqual(entries.map(item => item.insertText).sort(), ["starter", "status"]);
          await complete(mode, 'base::library("sta│")', "stats");
        }
      }
    } finally { await lang.dispose(); }
  });

  test("quoted positional method values keep their quotes and surrounding arguments", async () => {
    const { lang, complete } = completionHarness({ getStaticAnalysisEnabled: () => true });
    try {
      const source = 'obj <- list(fn = function(mode = c("blue", "black"), n = 1) NULL); ';
      for (const mode of ["inline", "Tab", "F7"]) {
        for (const call of ['obj$fn("bl│old", n = 2)', "obj$fn(n = 2, 'bl│old')"]) {
          const marked = source + call;
          const text = marked.replace("│", "");
          const entries = await complete(mode, marked, "blue");
          assert.deepEqual(entries.map(item => item.insertText).sort(), ["black", "blue"], marked);
          const item = entries.find(item => item.insertText === "blue");
          assert.equal(text.slice(0, item.replaceStart) + item.insertText + text.slice(item.replaceEnd),
            marked.replace("bl│old", "blue"), marked);
        }
      }
    } finally { await lang.dispose(); }
  });

  test("class-aware live methods reach inline, Tab and F7 through both operators", async () => {
    const { startInspector } = require("../helpers/live-inspector.cjs");
    let close, lang, staticMode = false;
    let output = "";
    try {
      const { submit, inspect } = await startInspector({ after: fn => { close = fn; } }, text => { output += text; });
      await submit('if (requireNamespace("polars", quietly = TRUE)) cat("HAVE_POLARS\\n")');
      if (output.includes("HAVE_POLARS")) {
        await submit('df <- polars::as_polars_df(iris); lazy_methods <- function() rlang::env_binding_are_lazy(asNamespace("polars"), c("$.polars_data_frame", "polars_dataframe__methods", "$.polars_group_by")); before <- lazy_methods()');
      }
      await submit('registered <- list(other = function(wrong) NULL); registerS3method("$", "model", function(x, name) registered[[name]], envir = baseenv())');
      await submit('ops <- list(fit = function(data, weights) stop("do not call")); `$.model` <- function(x, name) if (name %in% names(x)) x[[name]] else ops[[name]]; model <- structure(list(title = "example"), class = "model")');
      await submit('blocked <- list(secret = TRUE, private_field = TRUE); `$.view` <- function(x, name) if (name %in% names(blocked)) stop("private") else if (name %in% names(ops)) ops[[name]] else NextMethod(generic = "$"); obj <- structure(list(public_field = 42L, private_field = 1), class = "view")');
      await submit('private_index <- "public"; `[[.view` <- function(x, i, ...) if (i == "public") 42L else stop("private")');
      await submit('methods::setClass("ModelHolder", slots = c(model = "ANY", reset = "function")); holder <- methods::new("ModelHolder", model = model, reset = function(seed) NULL)');
      const harness = completionHarness({
        getStaticAnalysisEnabled: () => staticMode,
        requestRuntimeMemberCompletions: inspect,
        requestRuntimeFunctionArguments: inspect,
      });
      lang = harness.lang;
      lang.updateSessionData((await inspect(".GlobalEnv", "workspace")).data);
      for (staticMode of [false, true]) {
        if (output.includes("HAVE_POLARS")) {
          for (const text of ['df$unpivot(index = "Species")$coll',
            'df$group_by({ stop("never run"); "Species" })$ag',
            'df$group_by("Species")$agg(n = polars::pl$len())$sort(descend']) {
            const input = { text, lines: [text], cursorRow: 0, currentLine: text,
              cursorCol: text.length, textBeforeCursor: text };
            let items;
            await lang.handleAutocomplete({ input, getCurrentInput: () => input,
              getWorkspaceData: () => undefined, applyCompletion() {}, onInlineEntries: result => { items = result; } });
            assert.deepEqual(items.filter(item => item.insertText), [], text);
          }
        }
        for (const mode of ["inline", "Tab", "F7"]) {
          for (const [marked, expected] of [["holder@re│", "reset()"], ["holder@model$fi│", "fit()"]]) {
            const entries = await harness.complete(mode, marked, expected);
            const pick = entries.find(entry => entry.insertText === expected);
            assert.equal(pick.description, "method");
            assert.equal(pick.isCallable, true);
          }
          await harness.complete(mode, "holder@model$fit(data = 1, we│)", "weights = ");
          const fields = await harness.complete(mode, "obj$│", "public_field");
          assert.deepEqual(fields.map(item => item.insertText).sort(), ["fit()", "public_field"]);
          await harness.complete(mode, "obj$pub│", "public_field");
          await harness.complete(mode, "obj$fi│", "fit()");
          if (!staticMode) {
            const indices = await harness.complete(mode, "obj[[priv│]]", "private_index");
            assert.ok(!indices.some(item => item.insertText === '"private_field"'), mode);
          }
        }
      }
      if (output.includes("HAVE_POLARS")) {
        await submit('stopifnot(identical(before, lazy_methods())); cat("STILL_LAZY\\n")');
        assert.match(output, /STILL_LAZY/);
        await submit('grouped <- df$group_by("Species"); result <- grouped$agg(n = polars::pl$len())');
        for (staticMode of [false, true]) {
          for (const mode of ["inline", "Tab", "F7"]) {
            const choices = await harness.complete(mode, "df$col│", "columns");
            assert.equal(choices.find(entry => entry.insertText === "columns").isCallable, false);
            await harness.complete(mode, "df$gro│", "group_by()");
            await harness.complete(mode, "df$group_by(.main│)", ".maintain_order = ");
            await harness.complete(mode, "grouped$ag│", "agg()");
            await harness.complete(mode, "result$sort(descend│)", "descending = ");
          }
        }
      }
    } finally {
      try { await lang?.dispose(); } finally { await close?.(); }
    }
  });

  test("inline, Tab and F7 use the current function while a workspace update is pending", async () => {
    const { startInspector } = require("../helpers/live-inspector.cjs");
    let close, lang, staticMode = false;
    try {
      const { submit, inspect } = await startInspector({ after: fn => { close = fn; } });
      await submit("probe <- function(oldArg) NULL");
      const prior = (await inspect(".GlobalEnv", "workspace")).data;
      const harness = completionHarness({
        getStaticAnalysisEnabled: () => staticMode,
        requestRuntimeFunctionArguments: inspect,
      });
      lang = harness.lang;
      lang.updateSessionData({ ...prior, revision: 1 });
      await harness.complete("inline", "probe(ol│", "oldArg = ");
      await submit("probe <- function(newArg) NULL");
      lang.updateSessionData({ ...prior, revision: 1, stale: true });
      for (staticMode of [false, true]) {
        for (const mode of ["inline", "Tab", "F7"]) {
          const items = await harness.complete(mode, "probe(│", "newArg = ");
          assert.ok(!items.some(item => item.insertText === "oldArg = "), mode);
        }
      }
    } finally {
      try { await lang?.dispose(); } finally { await close?.(); }
    }
  });

  test("primitive aliases complete named arguments from live and cached signatures", async () => {
    const { startInspector } = require("../helpers/live-inspector.cjs");
    let close, lang, staticMode = false;
    try {
      const { submit, inspect } = await startInspector({ after: fn => { close = fn; } });
      await submit('test <- sum; makeSeq <- seq.int');
      const requests = new Set();
      const harness = completionHarness({
        getStaticAnalysisEnabled: () => staticMode,
        requestRuntimeFunctionArguments: (expression, target) => {
          requests.add(expression);
          return inspect(expression, target);
        },
      });
      lang = harness.lang;
      for (const cached of [false, true]) {
        requests.clear();
        if (cached) lang.updateSessionData((await inspect(".GlobalEnv", "workspace")).data);
        for (staticMode of [false, true]) {
          for (const mode of ["inline", "Tab", "F7"]) {
            await harness.complete(mode, "makeSeq(1, 4, length.ou│", "length.out = ");
            await harness.complete(mode, "test(c(1, NA), na.r│", "na.rm = ");
          }
        }
        assert.deepEqual([...requests].sort(), cached ? [] : ["makeSeq", "test"]);
      }
    } finally {
      try { await lang?.dispose(); } finally { await close?.(); }
    }
  });

  // Give direct and cached lookup independent sessions and timeout budgets.
  for (const cached of [false, true]) {
    const scenario = cached
      ? "native workspace choices, S4 slots and wide pairlists"
      : "native workspace choices without a cached snapshot";
    test(`${scenario} reach inline, Tab and F7`, async () => {
      const { startInspector } = require("../helpers/live-inspector.cjs");
      let close, lang, staticMode = false;
      try {
        const { submit, inspect } = await startInspector({ after: fn => { close = fn; } });
        await submit([
          'plain <- function(mode = c("real", "imaginary"), z = 1) mode',
          'assign("x$y", function(correct, mode = c("apple", "pear")) NULL)',
          'assign("`x$y`", function(literal, mode = c("lemon", "lime")) NULL)',
          'wave <- function(mode = c("real", "imaginary"), z = 1i) mode',
          'chooseFormat <- as.function(list(format = c("json", "csv"), quote(format)))',
          'line <- function(style = base::c("solid", base::I("dotted"))) style',
          'holder <- list(nested = list(choose = chooseFormat), draw = line, run = function(flavor = c("cranberry", "pear")) flavor)',
          '.pick <- wave',
          'methods::setClass("Chooser", slots = c(run = "function"))',
          'picker <- methods::new("Chooser", run = plain)',
          'showImpl <- methods::show',
          'pairs <- as.pairlist(c(list(measuredRate = 47L), setNames(as.list(1:1000), paste0("x", 1:1000))))',
        ].join("; "));
        const harness = completionHarness({
          getStaticAnalysisEnabled: () => staticMode,
          requestRuntimeMemberCompletions: inspect,
          requestRuntimeFunctionArguments: inspect,
        });
        lang = harness.lang;
        if (cached) {
          const snapshot = await inspect(".GlobalEnv", "workspace");
          assert.equal(snapshot.status, "workspace");
          lang.updateSessionData(snapshot.data);
        }
        for (staticMode of [false, true]) {
          for (const mode of ["inline", "Tab", "F7"]) {
            await harness.complete(mode, 'plain(mode = "ima│', "imaginary");
            const args = await harness.complete(mode, "`x$y`(│)", "correct = ");
            assert.ok(!args.some(item => item.insertText === "literal = "));
            await harness.complete(mode, "`\\`x$y\\``(│)", "literal = ");
            await harness.complete(mode, '`x$y`(mode = "app│', "apple");
            await harness.complete(mode, 'wave(mode = "ima│', "imaginary");
            await harness.complete(mode, 'chooseFormat(format = "jso│', "json");
            await harness.complete(mode, 'line(style = "dot│', "dotted");
            await harness.complete(mode, '.pick(mode = "rea│', "real");
            await harness.complete(mode, 'holder$nested$choose(format = "cs│', "csv");
            await harness.complete(mode, 'holder[["run"]](│)', "flavor = ");
            await harness.complete(mode, 'holder[[1]][[1]](format = "cs│', "csv");
            await harness.complete(mode, 'holder$draw("dot│', "dotted");
            await harness.complete(mode, 'picker@run(mode = "ima│', "imaginary");
            const values = await harness.complete(mode,
              'holder <- list(run = function(flavor = c("crab", "cod")) flavor); holder$run(flavor = "cra│',
              staticMode ? "crab" : "cranberry");
            assert.ok(!values.some(item => item.insertText === (staticMode ? "cranberry" : "crab")));
            if (cached) {
              await harness.complete(mode, "showImpl@signat│", "signature");
              await harness.complete(mode, "pairs$measuredR│", "measuredRate");
            }
          }
        }
      } finally {
        try { await lang?.dispose(); } finally { await close?.(); }
      }
    });
  }

  test("stored method argument names use the real converter and preserve source precedence", async () => {
    const { RTermLang } = loadSource('src/Terminal/rTerminal/lang.ts', {
      'vscode-languageclient/node': require('vscode-languageclient/node'),
    });
    let staticMode = true;
    const inspected = [];
    const lang = new RTermLang({
      extensionPath: path.resolve(__dirname, '../..'), rPath: process.env.R_TEST_EXECUTABLE || 'R', env: { ...process.env },
      getStaticAnalysisEnabled: () => staticMode,
      requestRuntimeFunctionArguments: async expression => {
        inspected.push(expression);
        return { status: 'arguments', names: ['cols'] };
      },
    });
    try {
      for (const mode of [true, false]) {
        staticMode = mode;
        for (const [marked, expected] of [
          ['task$levels(│)', ['cols = ']], ['task$levels(co│)', ['cols = ']],
          ['task$levels(NULL, │)', []],
          ['task <- list(levels = function(source_arg) NULL)\ntask$levels(│)', mode ? ['source_arg = '] : ['cols = ']],
          ['task <- unknown_factory()\ntask$levels(│)', mode ? [] : ['cols = ']],
          ['{ task <- unknown_factory(); task$levels(│', mode ? [] : ['cols = ']],
          ['key <- "other"\ntask[[key]]$levels(│)', mode ? [] : ['cols = ']],
          ['task[[key]]$levels(│)\nkey <- "other"', ['cols = ']],
        ]) {
          const text = marked.replace('│', ''), cursor = marked.indexOf('│');
          const lines = text.split('\n'), before = text.slice(0, cursor);
          const cursorRow = before.split('\n').length - 1;
          const input = { text, lines, cursorRow, currentLine: lines[cursorRow],
            cursorCol: before.split('\n').at(-1).length, textBeforeCursor: before };
          let entries;
          await lang.handleAutocomplete({ input, getCurrentInput: () => input,
            getWorkspaceData: () => undefined, applyCompletion() {}, onInlineEntries: value => { entries = value; } });
          assert.ok(Array.isArray(entries), `completion results for ${marked} (static analysis: ${mode})`);
          const picks = entries.filter(item => 'insertText' in item && item.detail === 'parameter');
          assert.deepEqual(picks.map(item => item.insertText), expected, marked);
          for (const item of picks) {
            assert.equal(item.replaceStart, input.currentLine.lastIndexOf('(') + 1);
            assert.equal(item.isCallable, false);
          }
        }
      }
      assert.ok(inspected.length >= 10);
      assert.deepEqual(new Set(inspected), new Set(['task$levels', 'task[[key]]$levels']));
    } finally { await lang.dispose(); }
  });

  test("real language-client results preserve argument order and alphabetize namespaces", async () => {
    // Use the actual VS Code API and language-client converters, not the Node
    // integration suite's host adapter or injected completion candidates.
    const { RTermLang } = loadSource("src/Terminal/rTerminal/lang.ts", {
      "vscode-languageclient/node": require("vscode-languageclient/node"),
    });
    let staticMode = true;
    const lang = new RTermLang({
      extensionPath: path.resolve(__dirname, "../.."),
      rPath: process.env.R_TEST_EXECUTABLE || "R", env: { ...process.env },
      // These legacy cases deliberately exercise the opt-in source analyzer.
      getStaticAnalysisEnabled: () => staticMode,
    });
    const snapshot = (text, cursor = text.length) => {
      const lines = text.split("\n"), before = text.slice(0, cursor);
      const cursorRow = before.split("\n").length - 1;
      return { text, currentLine: lines[cursorRow], lines, cursorRow,
        cursorCol: before.split("\n").at(-1).length, textBeforeCursor: before };
    };
    let lastGroupedItems;
    const complete = async (text, session, cursor = text.length, force = false) => {
      const input = snapshot(text, cursor);
      let items;
      await lang.handleAutocomplete({ input, force, getCurrentInput: () => input,
        getWorkspaceData: () => session, applyCompletion() {},
        onInlineEntries: result => { items = result; } });
      assert.ok(Array.isArray(items), `completion results for ${text}`);
      lastGroupedItems = items;
      return items.filter(item => "insertText" in item);
    };
    try {
      for (const head of ["stats::lm", "stats:::lm"]) {
        const items = await complete(`${head}(`);
        assert.deepEqual(items.filter(item => item.detail === "parameter").slice(0, 4).map(item => item.insertText),
          ["formula = ", "data = ", "subset = ", "weights = "]);
      }
      const values = await complete('stats::cor(method = "');
      assert.ok(values.some(item => item.insertText === "spearman"));
      assert.ok(values.every(item => item.detail !== "parameter"));
      const filtered = lang.refineInlineCompletion(snapshot('stats::cor(method = "sp'));
      assert.deepEqual(filtered.filter(item => "insertText" in item).map(item => item.insertText), ["spearman"]);
      const runtime = { globalenv: { runtime_function: { type: 'closure' } } };
      for (const [formals, args, expected] of [
        ["first, second, ...", "..., ", ["first = ", "second = ", "..."]],
        ["first, ..., second", "", ["first = ", "...", "second = "]],
      ]) {
        const text = `obj <- list(fn = function(${formals}) NULL)\nwrap <- function(...) obj$fn(${args})`;
        const items = await complete(text, undefined, text.length - 1);
        assert.deepEqual(items.filter(item => item.detail === "parameter").map(item => item.insertText), expected, text);
      }
      for (const text of ['data.frame(', 'data.frame(..., row.names = NULL, ',
        'f <- function(...) NULL\nf(1,2, ']) {
        const dots = (await complete(text)).find(item => item.insertText === '...');
        assert.ok(dots, `variadic indicator for ${text}`);
        assert.equal(dots.isCallable, false);
      }
      const exhaustedText = 'base::atan2(1,2, )';
      assert.deepEqual(await complete(exhaustedText, runtime, exhaustedText.length - 1), []);
      for (const text of ['g <- function(f) { f(run',
        'g <- function(atan2) { atan2(1,2, run']) {
        const items = await complete(text, runtime);
        assert.ok(items.some(item => item.insertText === 'runtime_function()'), text);
        assert.ok(items.every(item => item.detail !== 'parameter'), text);
      }
      const arithmetic = await complete('stats::cor(method = x + pea');
      assert.ok(arithmetic.every(item => !item.detail?.startsWith('value for ')));
      for (const text of ['with(data = df, ', 'subset(x = df, ', 'transform(`_data` = df, ']) {
        const items = await complete(text, { globalenv: { df: { names: ['alpha'] } } });
        assert.ok(items.some(item => item.insertText === 'alpha'), text);
      }
      const indexText = 'lst <- list(alpha = 10, beta = 20)\nindex <- "beta"\nlst[[ind]]';
      const indexItems = await complete(indexText, { globalenv: {
        lst: { names: ['alpha', 'beta'] }, index: { type: 'character' },
      } }, indexText.length - 2);
      assert.deepEqual(indexItems.map(item => item.insertText), ['index']);
      const indexSession = { globalenv: {
        lst: { names: ['alpha', 'beta'] }, index: { type: 'character' },
        unrelated_function: { type: 'closure' },
      } };
      const emptyIndex = await complete('lst[[', indexSession);
      assert.deepEqual(emptyIndex.map(item => item.insertText), ['"alpha"', '"beta"']);
      assert.equal(lang.refineInlineCompletion(snapshot('lst[[ind')), undefined,
        'typing in an empty index must request newly eligible symbols');
      assert.deepEqual((await complete('lst[[ind', indexSession)).map(item => item.insertText), ['index']);
      for (const text of ['base::atan2(y = ', '# unrelated', '"unrelated', '# ', '"', 'r"--(']) {
        assert.deepEqual(await complete(text, indexSession, text.length, true), [], text);
      }

      const unfinished = '{\n  g <- function(`a b`, normal) NULL\n  g(`a b` = 1, ';
      const remaining = await complete(unfinished);
      assert.deepEqual(remaining.filter(item => item.detail === "parameter").map(item => item.insertText), ["normal = "]);
      assert.equal(remaining.find(item => item.detail === "parameter").replaceStart, snapshot(unfinished).cursorCol);
      // The actual language-client converter must retain source precedence,
      // including a zero-argument signature with no parameter items to inspect.
      const session = { globalenv: { f: { type: "closure" } } };
      for (const [definition, expected] of [["function(new_arg)", ["new_arg = "]], ["function()", []]]) {
        const items = await complete(`{\n f <- ${definition} NULL\n f(`, session);
        assert.deepEqual(items.filter(item => item.detail === "parameter").map(item => item.insertText), expected);
      }
      const wrapped = await complete('f <- (function(new_arg) NULL)\nf(', session);
      assert.deepEqual(wrapped.filter(item => item.detail === "parameter").map(item => item.insertText), ['new_arg = ']);
      for (const [body, expected, nativeMayDecline = false] of [
        ['g <- function(f = function(inner_arg) NULL) { f(', ['inner_arg = '], true],
        ['g <- function(f) { f(', []],
        ['g <- function(f) { f <- function(inner_arg) NULL; f(', ['inner_arg = ']],
      ]) {
        const text = `f <- function(outer_arg) NULL\n${body}`;
        const items = await complete(text, session);
        // Only independent native evidence can justify an unavailable signature.
        const unresolved = nativeMayDecline && nativeStaticEvidence(text + '│').signature === null;
        assert.deepEqual(items.filter(item => item.detail === 'parameter').map(item => item.insertText),
          unresolved ? [] : expected);
      }
      const exhausted = await complete('f <- function(method = c("one", "two")) NULL\nf(method = "one", ');
      assert.ok(exhausted.every(item => !item.detail?.startsWith('value for ')));
      const literalValues = await complete('f <- function(`$1` = c("$2", "${3:text}")) NULL\nf(`$1` = "');
      assert.deepEqual(literalValues.map(item => item.insertText), ['$2', '${3:text}']);
      assert.ok(literalValues.every(item => item.detail === 'value for $1'));
      const partial = await complete('stats::cor(met = "sp');
      assert.ok(partial.some(item => item.insertText === 'spearman' && item.isCallable === false));
      for (const name of ['foo$1', 'foo${2:text}', 'foo bar']) {
        const items = await complete('`' + name + '` <- function(x) NULL\nfoo');
        assert.ok(items.some(item => item.insertText === '`' + name + '`()'), name);
      }
      for (const [tail, required] of [['1 %>% my_fr', true], ['1 |> my_fr()', true], ['1 |> my_fr', false]]) {
        const text = `my_frob <- function(x) x\n${tail}`;
        const cursor = text.endsWith('()') ? text.length - 2 : text.length;
        const items = await complete(text, undefined, cursor);
        const suffix = tail.endsWith('()') ? '' : '()';
        if (required) assert.ok(items.some(item => item.insertText === 'my_frob' + suffix && item.isCallable === true), tail);
        const native = nativeStaticEvidence(text.slice(0, cursor) + '│' + text.slice(cursor), 'my_fr');
        assert.deepEqual(items.map(item => item.insertText), native.functions.map(name => name + suffix), tail);
      }
      const shadowPrint = { search: [], globalenv: { print: {
        type: 'closure', str: 'function(x, old_arg)',
      } } };
      lang.updateSessionData(shadowPrint);
      staticMode = false;
      const shadowed = await complete('print(data.frame(a=1), ', shadowPrint);
      assert.ok(shadowed.some(item => item.insertText === 'old_arg = '),
        'native S3 metadata must not suppress the session function signature');
      const qualifiedPrint = await complete('base::print(data.frame(a=1), ', shadowPrint);
      assert.ok(qualifiedPrint.some(item => item.insertText === 'digits = '));
      assert.ok(qualifiedPrint.every(item => item.insertText !== 'old_arg = '));
      staticMode = true;
      for (const [marked, expected] of [
        ['{ print <- function(x, source_arg) NULL; print(data.frame(a=1), │) }', ['source_arg = ']],
        ['{ print <- function(x, source_arg) NULL; print(x=data.frame(a=1), │) }', ['source_arg = ']],
        ['{ print <- function(x, source_arg) NULL; print(data.frame(a=1), source_arg=1, │) }', []],
        ['g <- function(print) { print(data.frame(a=1), │) }', []],
      ]) {
        const text = marked.replace('│', '');
        const items = await complete(text, shadowPrint, marked.indexOf('│'));
        assert.deepEqual(items.map(item => item.insertText), expected, marked);
      }
      const memberText = 'obj <- list(alpha = 1)\nobj$alpha';
      const memberCursor = memberText.length - 4;
      const memberItems = await complete(memberText, undefined, memberCursor);
      const member = memberItems.find(item => item.insertText === 'alpha');
      assert.ok(member);
      assert.equal(member.replaceStart, 4);
      assert.equal(member.replaceEnd, 9);
      const refinedMemberText = memberText.replace('obj$alpha', 'obj$allpha');
      const refinedMember = lang.refineInlineCompletion(snapshot(refinedMemberText, memberCursor + 1))
        .find(item => item.insertText === 'alpha');
      assert.equal(refinedMember.replaceEnd, 10);
      const callable = await complete('obj <- list(`fun$1` = function(arg) NULL)\nobj$fu');
      assert.ok(callable.some(item => item.insertText === '`fun$1`()'));
      const emptyMembers = await complete('obj <- list()\nobj$');
      assert.equal(emptyMembers.length, 0);
      const constructor = await complete('Thing <- R6::R6Class("Thing", public = list(initialize = function(value, other) NULL))\nThing$new(value=1, ');
      assert.ok(constructor.some(item => item.insertText === 'other = '));
      assert.ok(constructor.every(item => item.insertText !== 'value = '));
      const collator = new Intl.Collator("en", { sensitivity: "base" });
      for (const operator of ["::", ":::"]) {
        const items = await complete(`data.table${operator}`);
        const labels = items.map(item => item.label.replace(/^\$\([^)]+\) /, ""));
        assert.ok(labels.length > 2, `namespace candidates for ${operator}`);
        if (operator === "::") {
          assert.ok(labels.includes("setorderv"));
          assert.ok(labels.includes("frank"));
        } else {
          assert.ok(labels.some(label => label.startsWith(".")), "internal namespace candidates");
        }
        const groups = new Map();
        let group;
        for (const item of lastGroupedItems) {
          if (!("insertText" in item)) { group = item.label; groups.set(group, []); }
          else groups.get(group).push(item.label.replace(/^\$\([^)]+\) /, ""));
        }
        assert.ok(groups.has('Functions'), `function group for ${operator}`);
        assert.ok(groups.has('Fields'), `native nonfunction group for ${operator}`);
        if (operator === '::') assert.ok(groups.get('Functions').includes('setorderv'));
        assert.ok(groups.get('Fields').includes('.N'));
        for (const [group, names] of groups) {
          assert.deepEqual(names, [...names].sort((a, b) => collator.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0)), group);
        }
        const refined = await complete(`data.table${operator}set`);
        assert.ok(refined.some(item => item.insertText === "setorderv()"), "prefix request retains matching exports");
        const prefixed = refined.map(item => item.label.replace(/^\$\([^)]+\) /, "")).filter(label => label.startsWith('set'));
        assert.deepEqual(prefixed, [...prefixed].sort((a, b) => collator.compare(a, b)));
        const cached = lang.refineInlineCompletion(snapshot(`data.table${operator}seta`));
        assert.ok(cached.some(item => item.label === 'Functions' && !("insertText" in item)));
        assert.ok(cached.some(item => item.insertText === 'setattr()'));
      }
      const { Terminal } = require('@xterm/headless');
      const { InlineCompletion } = loadSource('src/Terminal/completion/inlineCompletion.ts');
      const screen = new Terminal({ cols: 80, rows: 24 });
      try {
        const panel = new InlineCompletion(screen._core.unicodeService);
        const session = { search: ['package:data.table', 'package:stats', 'package:base'], globalenv: {
          test: { class: ['data.table', 'data.frame'], names: ['col.name'] },
        } };
        lang.updateSessionData(session);
        const broad = await complete('test[, .', session);
        panel.set(lastGroupedItems, panel.token, '.');
        const functionIndex = broad.findIndex(item => item.isCallable);
        assert.ok(functionIndex >= 0);
        panel.move(functionIndex);
        const narrowed = await complete('test[, .N', session);
        assert.ok(narrowed.some(item => item.insertText === '.N'));
        panel.set(lastGroupedItems, panel.invalidate(), '.N');
        assert.equal(panel.current(), narrowed[0], 'new query starts at the first displayed suggestion');
        assert.equal(panel.selected, 0);
        panel.lines(80, 12);
        assert.equal(panel.scrollStart, 0, 'the viewport returns to the beginning');
      } finally {
        screen.dispose();
      }
    } finally {
      await lang.dispose();
    }
  });
});

suite("Subscript completion in the VS Code extension host", () => {
  test("draft bracket expressions retain standalone functions through inline, Tab and F7", async () => {
    const { startInspector } = require("../helpers/live-inspector.cjs");
    let close, lang;
    let output = "";
    try {
      const { submit, inspect } = await startInspector({ after: fn => { close = fn; } }, text => { output += text; });
      await submit("library(data.table)");
      const harness = completionHarness({
        getStaticAnalysisEnabled: () => true,
        requestRuntimeMemberCompletions: inspect,
        requestRuntimeFunctionSource: inspect,
      });
      lang = harness.lang;
      lang.updateSessionData((await inspect(".GlobalEnv", "search-path")).data);
      await lang.start();
      // Attached package metadata loads asynchronously in the language server.
      await harness.complete("inline", "data.table::fca│", "fcase()");
      const draft = "DT <- data.table::data.table(alpha = 1, beta = 2); df <- as.data.frame(DT); result <- ";
      for (const mode of ["inline", "Tab", "F7"]) {
        await harness.complete(mode, draft + "df[, mea│]", "mean()");
        await harness.complete(mode, draft + "DT[, fca│", "fcase()");
      }
      await submit('if (!exists("DT", inherits = FALSE) && !exists("df", inherits = FALSE)) cat("DRAFT_UNSUBMITTED\\n")');
      assert.match(output, /DRAFT_UNSUBMITTED/);
    } finally {
      try { await lang?.dispose(); } finally { await close?.(); }
    }
  });

  test("live bracket arguments reach inline, Tab and F7 through the real language client", async () => {
    const { lang, complete } = completionHarness({
      getStaticAnalysisEnabled: () => false,
      requestRuntimeMemberCompletions: async receiver => ({
        status: 'available', names: ['alpha'],
        bracketKind: receiver === 'DT' ? 'data.table' : 'data.frame',
      }),
    });
    try {
      for (const mode of ['inline', 'Tab', 'F7']) {
        for (const [marked, expected] of [
          ['DT[, key│', 'keyby = '], ['DT[, on│]', 'on = '], ['df[, dr│]', 'drop = '],
          ['DT[, │]', 'keyby = '], ['df[, │', 'drop = '], ['DT[, .S│]', '.SD'],
        ]) {
          await complete(mode, marked, expected);
        }
      }
    } finally {
      await lang.dispose();
    }
  });

  test("workspace columns and source-inferred arguments retain separate groups", async () => {
    const { RTermLang } = loadSource('src/Terminal/rTerminal/lang.ts', {
      'vscode-languageclient/node': require('vscode-languageclient/node'),
    });
    const inspectedReceivers = [];
    const lang = new RTermLang({
      extensionPath: path.resolve(__dirname, '../..'),
      rPath: process.env.R_TEST_EXECUTABLE || 'R', env: { ...process.env },
      // These legacy cases deliberately exercise the opt-in source analyzer.
      getStaticAnalysisEnabled: () => true,
      requestRuntimeMemberCompletions: async expression => { inspectedReceivers.push(expression); return undefined; },
    });
    const session = { search: [], globalenv: {
      DT: { type: 'list', class: ['data.table', 'data.frame'], names: ['zebra', 'alpha'] },
      df: { type: 'list', class: ['data.frame'], names: ['zebra', 'alpha'] },
    } };
    const complete = async text => {
      const lines = text.split('\n'), currentLine = lines.at(-1);
      const input = { text, currentLine, lines, cursorRow: lines.length - 1,
        cursorCol: currentLine.length, textBeforeCursor: text };
      let items, publish;
      const ready = new Promise(resolve => { publish = resolve; });
      await lang.handleAutocomplete({ input, getCurrentInput: () => input,
        getWorkspaceData: () => session, applyCompletion() {}, onInlineEntries: result => { items = result; publish(); } });
      await ready;
      assert.ok(Array.isArray(items));
      return items;
    };
    try {
      const dataTable = await complete('DT[, ');
      assert.ok(dataTable.some(item => !('insertText' in item) && item.label === 'Fields'));
      assert.deepEqual(dataTable.filter(item => item.detail === 'DT').map(item => item.insertText),
        ['zebra', 'alpha']);

      const dataFrame = await complete('df[, ');
      assert.deepEqual(dataFrame.filter(item => item.detail === 'df').map(item => item.insertText),
        ['"zebra"', '"alpha"']);

      // Unlike runtime-only receivers, a source-defined receiver gives the
      // language server enough information to infer S3 method arguments.
      const sourced = await complete('df <- data.frame(zebra = 1, alpha = 2)\nsubset(df, ');
      const groups = sourced.filter(item => !('insertText' in item)).map(item => item.label);
      assert.ok(groups.includes('Fields'), 'cached columns remain available in the data mask');
      assert.ok(groups.includes('Arguments'), 'native S3 arguments remain available');
      assert.ok(groups.indexOf('Fields') < groups.indexOf('Arguments'));
      assert.ok(sourced.some(item => item.insertText === 'drop = '));

      const value = await complete('DT[, keyby = al');
      assert.ok(value.every(item => item.detail !== 'parameter'));
      assert.ok(inspectedReceivers.length > 0, 'exercise the wired native inspection hook');
      assert.ok(inspectedReceivers.every(expression => expression === 'DT' || expression === 'df'),
        'only stored receivers may reach native inspection');
    } finally {
      await lang.dispose();
    }
  });
});

suite("Static fallback routing in the VS Code extension host", () => {
  test("guarded live inspection falls back to source inference without calling an executable receiver", async () => {
    const { RTermLang } = loadSource("src/Terminal/rTerminal/lang.ts", {
      "vscode-languageclient/node": require("vscode-languageclient/node"),
    });
    let staticEnabled = true;
    const native = [], sourceRequests = [];
    let storedDefinition = "function() list(stored_alpha = 1)";
    const lang = new RTermLang({
      extensionPath: path.resolve(__dirname, "../.."),
      rPath: process.env.R_TEST_EXECUTABLE || "R", env: { ...process.env },
      getStaticAnalysisEnabled: () => staticEnabled,
      requestRuntimeFunctionSource: async name => {
        sourceRequests.push(name);
        if (name === "data.frame") return { status: "unavailable" };
        return name === "make_data" ? { status: "source", text: storedDefinition } : { status: "missing" };
      },
      requestRuntimeMemberCompletions: async (receiver, target) => {
        native.push([receiver, target]);
        if (receiver === "new_obj") return { status: "missing" };
        if (receiver === "empty_obj") return { status: "available", names: [] };
        return { status: "suppressed", reason: "unsafe-dispatch" };
      },
    });
    const completeItems = async (text, cursor = text.length) => {
      const lines = text.split("\n");
      const before = text.slice(0, cursor).split("\n");
      const cursorRow = before.length - 1;
      const input = { text, lines, cursorRow, currentLine: lines[cursorRow],
        cursorCol: before.at(-1).length, textBeforeCursor: text.slice(0, cursor) };
      let entries = [];
      await lang.handleAutocomplete({ input, getCurrentInput: () => input,
        getWorkspaceData: () => ({ search: [], globalenv: {} }),
        applyCompletion() {}, onInlineEntries: items => { entries = items; } });
      return entries.filter(item => "insertText" in item);
    };
    const complete = async text => (await completeItems(text)).map(item => item.insertText);
    try {
      const suppressed = await complete("obj <- list(alpha = 1)\nobj$");
      assert.ok(suppressed.includes("alpha"), "suppressed live inspection uses the existing R source analyzer");
      assert.deepEqual(native, [["obj", "$"]]);

      const callable = await complete("make_data <- function() list(data = 1, metadata = 2)\nmake_data()$");
      assert.ok(callable.includes("data") && callable.includes("metadata"),
        "source-defined factory members are inferred without evaluating the call");
      assert.equal(native.length, 1, "executable receivers must never reach the native inspector");
      // Previously submitted definitions are absent from the editable buffer,
      // but their current stored closure must still be available to the LSP.
      const stored = await complete("make_data()$");
      assert.ok(stored.includes("stored_alpha"),
        "source inference must inspect a function defined before this input");
      assert.ok(!stored.includes("data"), "earlier projection is not retained");
      storedDefinition = "function() list(redefined_beta = 2)";
      const redefined = await complete("make_data()$");
      assert.ok(redefined.includes("redefined_beta") && !redefined.includes("stored_alpha"),
        "a redefined stored function is re-inferred, not served from a source journal");
      assert.deepEqual(sourceRequests, ["make_data", "make_data", "make_data"]);
      assert.deepEqual(native, [["obj", "$"]], "function source lookup never executes an accessor");

      storedDefinition = "function() list(alpha = 1, `odd field` = 2)";
      for (const [marked, expected] of [
        ["(make_data())$al│old", "(make_data())$alpha"],
        ["((make_data()))$al│", "((make_data()))$alpha"],
        ["( # group\n  make_data()\n)$al│old", ")$alpha"],
        ["make_data()$\n  al│old", "  alpha"],
        ["make_data()$ # continuation\n# comment\n  al│", "  alpha"],
        ["make_data()$`odd│", "make_data()$`odd field`"],
        ["make_data()$`odd│old`", "make_data()$`odd field`"],
        ["make_data()$\n  `odd│old`", "  `odd field`"],
      ]) {
        const cursor = marked.indexOf("│"), source = marked.replace("│", "");
        const items = await completeItems(source, cursor);
        assert.equal(items.length, 1, `only the receiver's matching member belongs in ${marked}`);
        const line = source.split("\n").at(-1), col = source.slice(0, cursor).split("\n").at(-1).length;
        assert.equal(line.slice(0, items[0].replaceStart) + items[0].insertText +
          line.slice(items[0].replaceEnd ?? col), expected, marked);
        assert.equal(sourceRequests.at(-1), "make_data");
      }
      assert.deepEqual(native, [["obj", "$"]], "continued and quoted receivers remain source-only");
      assert.deepEqual(await complete('data.frame(fake = 1)$'), [],
        'an opaque live callable cannot borrow the package function');
      assert.deepEqual(await complete('{ data.frame <- function(...) list(draft = 1); data.frame(fake = 1)$'), ['draft']);
      storedDefinition = 'function() list("odd\\nfield" = 1)';
      assert.deepEqual(await complete("make_data()$`odd\nfi"), [],
        "literal names begun on another line must not expose invalid replacement columns");


      // Older released languageserver versions do not infer quoted [[ keys.
      // Route without executing receivers, and validate any member edit when
      // a newer server provides source-only quoted-key inference.
      // Unquoted [[ and single [ must remain safe without invented source fields.
      for (const [definition, marked, expected, memberSuffix] of [
        ["make_data <- function() list(alpha = 1)",
          String.raw`make_data()[["al│old"]]`, 'make_data()[["alpha"]]', "alpha"],
        ["make_data <- function() list(alpha = 1)",
          String.raw`make_data()[['al│old']]`, "make_data()[['alpha']]", "alpha"],
        [String.raw`make_data <- function() list("line\nitem" = 1)`,
          String.raw`make_data()[["line\n│old"]]`, String.raw`make_data()[["line\nitem"]]`, "item"],
      ]) {
        const caret = marked.indexOf("│");
        const line = marked.replace("│", "");
        const source = definition + "\n" + line;
        const items = await completeItems(source, definition.length + 1 + caret);
        assert.ok(items.every(item => item.insertText.includes(memberSuffix)),
          `quoted source-only routing must not borrow unrelated candidates: ${marked}`);
        for (const member of items) {
          assert.equal(line.slice(0, member.replaceStart) + member.insertText +
            line.slice(member.replaceEnd ?? caret), expected,
            `real-provider replacement must preserve the whole quoted key: ${marked}`);
        }
        assert.equal(native.length, 1, "static quoted keys never inspect executable receivers");
      }
      for (const input of ["make_data()[[al", "make_data()[al"]) {
        assert.deepEqual(await complete("make_data <- function() list(alpha = 1)\n" + input), [],
          `${input} cannot borrow symbols or claim unsupported source member inference`);
        assert.equal(native.length, 1, "unquoted executable indices must remain source-only");
      }

      const missing = await complete("new_obj <- list(alpha = 1)\nnew_obj$");
      assert.ok(missing.includes("alpha"), "only native-confirmed absence permits unsubmitted source members");
      assert.deepEqual(native.at(-1), ["new_obj", "$"]);

      const empty = await complete("empty_obj <- list(alpha = 1)\nempty_obj$");
      assert.deepEqual(empty, [], "empty stored members override conflicting unsubmitted source without metadata");
      assert.deepEqual(native.at(-1), ["empty_obj", "$"]);

      const suppressedBracket = await complete('obj <- list(alpha = 1)\nobj[["al');
      assert.ok(suppressedBracket.every(item => item.includes("alpha")),
        "a suppressed stored bracket receiver cannot borrow unrelated symbols");
      // A released server may return no quoted [[ members. Either way it
      // must never bypass native suppression or suggest lexical scope fields.
      assert.deepEqual(native.at(-1), ["obj", "[["]);

      staticEnabled = false;
      assert.deepEqual(await complete("make_data()$"), [],
        "the default runtime-only policy still rejects executable receivers");
      assert.equal(native.length, 4);
    } finally {
      await lang.dispose();
    }
  });
});

suite("Library discovery in the VS Code extension host", () => {
  test("late higher-priority discovery preserves an in-flight completion through the real client", async () => {
    const fs = require('node:fs'), os = require('node:os');
    const { Worker } = require('node:worker_threads');
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'rconsole-discovery-')));
    const gate = new Int32Array(new SharedArrayBuffer(4));
    const { RTermLang } = loadSource('src/Terminal/rTerminal/lang.ts', {
      'vscode-languageclient/node': require('vscode-languageclient/node'),
      worker_threads: { ...require('node:worker_threads'), Worker: class extends Worker {
        constructor(file, options) {
          super(`
            const {workerData} = require('node:worker_threads');
            if (require('node:path').resolve(workerData.library) === require('node:path').resolve(workerData.delayed)) {
              const gate = new Int32Array(workerData.gate);
              while (!Atomics.load(gate, 0)) Atomics.wait(gate, 0, 0);
            }
            require(workerData.file);
          `, { ...options, eval: true, workerData: { ...options.workerData, file, delayed: root, gate: gate.buffer } });
        }
      } },
    });
    let invalidated = 0, releaseCompletion;
    const lang = new RTermLang({
      extensionPath: path.resolve(__dirname, '../..'), rPath: process.env.R_TEST_EXECUTABLE || 'R',
      env: { ...process.env, R_LIBS_USER: root + path.delimiter + (process.env.R_LIBS_USER || ''),
        R_PROFILE: path.join(root, 'no-profile'), R_PROFILE_USER: path.join(root, 'no-profile'),
        R_ENVIRON: path.join(root, 'no-environ'), R_ENVIRON_USER: path.join(root, 'no-environ') },
      getStaticAnalysisEnabled: () => false, onPackagesChanged: () => invalidated++,
    });
    const until = async (predicate, description) => {
      const deadline = Date.now() + 15000;
      while (!predicate()) {
        assert.ok(Date.now() < deadline, description);
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    };
    let completing;
    try {
      const lsp = await lang.getCompletionProvider();
      const inventory = lsp.packageInventory;
      await until(() => inventory.libraries.some(row => row.packages.has('stats')) && !inventory.pending,
        'the later library is observed while the earlier library is pending');
      assert.ok(inventory.libraries.find(row => path.resolve(row.path) === root)?.initializing);
      const send = lsp.client.sendRequest.bind(lsp.client);
      let held = false;
      const pendingCompletion = new Promise(resolve => { releaseCompletion = resolve; });
      lsp.client.sendRequest = async (method, ...args) => {
        if (!held && (method.method ?? method) === 'textDocument/completion') {
          held = true;
          await pendingCompletion;
        }
        return send(method, ...args);
      };
      const text = 'stats::lm(';
      const input = { text, currentLine: text, lines: [text], cursorRow: 0,
        cursorCol: text.length, textBeforeCursor: text };
      let entries;
      completing = lang.handleAutocomplete({ input, getCurrentInput: () => input,
        getWorkspaceData: () => undefined, applyCompletion() {}, onInlineEntries: value => { entries = value; } });
      await until(() => held, 'completion reached the real language client');
      Atomics.store(gate, 0, 1); Atomics.notify(gate, 0);
      await until(() => inventory.libraries.every(row => !row.initializing && !row.unavailable) &&
        !inventory.pending && !lsp.packageRefreshPromise, 'both library baselines are reconciled');
      releaseCompletion();
      await completing;
      assert.equal(invalidated, 0, 'baseline selection must not cancel completion');
      assert.ok(entries?.some(item => item.insertText === 'formula = '), 'the original request publishes its arguments');
    } finally {
      Atomics.store(gate, 0, 1); Atomics.notify(gate, 0);
      releaseCompletion?.();
      await completing;
      await lang.dispose();
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
