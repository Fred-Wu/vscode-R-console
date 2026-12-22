const assert = require("node:assert/strict");
const { test } = require("node:test");
const loadSource = require("../helpers/load-source.cjs");
const { createTerminal } = require("../helpers/inline-terminal.cjs");
const completion = loadSource("src/Language/completion.ts", { vscode: {
  CompletionItemKind: { Text: 0, Function: 2, Field: 4, Variable: 5, Value: 11 },
} });

function contextAt(marked) {
  const cursor = marked.indexOf("│");
  const text = marked.replace("│", "");
  const before = text.slice(0, cursor);
  const line = before.split("\n").length - 1;
  return completion.getCompletionContext(text.split("\n")[line], before.split("\n").at(-1).length,
    before, text.slice(cursor));
}

const keywords = ["in", "if", "else", "for", "while", "repeat", "next", "break", "function",
  "TRUE", "FALSE", "NULL", "NA", "NA_integer_", "NA_real_", "NA_complex_", "NA_character_", "Inf", "NaN"];

test("R keyword prefixes stay in member and namespace completion while typing", () => {
  for (const operator of ["$", "@", "::", ":::"]) {
    for (const keyword of keywords) {
      const input = `custom_obj${operator}${keyword}│`;
      const context = contextAt(input);
      assert.equal(context?.kind, operator === "$" || operator === "@" ? "member" : "package", input);
      assert.equal(context?.prefix, keyword, input);
      if (context.kind === "member") assert.equal(context.objectName, "custom_obj", input);
      assert.equal(context.autoTrigger, true, input);
    }
  }
  for (const prefix of ["i", "in", "inn", "inne", "inner"]) {
    const context = contextAt(`custom_obj$${prefix}│`);
    assert.equal(context?.kind, "member", prefix);
    assert.equal(context?.prefix, prefix);
  }
  assert.equal(contextAt("if│")?.kind, "default", "top-level names remain unchanged");
});

test("bracket keyword prefixes retain guarded receivers and quoted insertion throughout typing", async () => {
  for (const receiver of ['obj', 'box$inner', 'box[[1]]']) {
    for (const operator of ['[', '[[']) {
      for (const keyword of keywords) {
        const name = keyword + '_field';
        for (const prefix of [keyword.slice(0, -1), keyword, name]) {
          const input = receiver + operator + prefix;
          const context = completion.getCompletionContext(input, input.length);
          assert.equal(context.kind, 'bracket', input);
          assert.equal(context.objectName, receiver, input);
          assert.equal(context.prefix, prefix, input);
          let probes = 0;
          const entries = await completion.collectCompletionEntries(context, undefined, undefined,
            undefined, [], [], undefined, async (expression, target) => {
              probes++;
              assert.deepEqual([expression, target], [receiver, operator]);
              return { status:'available', names:[name] };
            });
          assert.equal(probes, 1, input);
          assert.deepEqual(entries.map(entry => entry.insertText), [JSON.stringify(name)], input);
        }
      }
    }
  }
  for (const marked of ['box$inner[[in│tegerColumn]]', 'df[, in│tegerColumn]', 'df[, j = in│tegerColumn]']) {
    const context = contextAt(marked);
    assert.equal(context.kind, 'bracket', marked);
    assert.equal(context.prefix, 'in', marked);
    assert.equal(context.replaceEnd, marked.indexOf('│') + 'tegerColumn'.length, marked);
  }
  // A keyword prefix must still reach the safety decision instead of falling
  // back to stale, unquoted workspace fields in an ordinary symbol context.
  const input = 'obj[in';
  const rejected = await completion.collectCompletionEntries(
    completion.getCompletionContext(input, input.length), undefined, undefined,
    { globalenv: { obj: { names:['integerColumn'] } } }, [], [], undefined,
    async () => ({ status:'suppressed', reason:'unsafe-dispatch' }));
  assert.deepEqual(rejected, []);
});

async function assertRejectedReceiver(marked) {
  const context = contextAt(marked);
  assert.equal(context?.rejectionReason, "executable-receiver", marked);
  assert.notEqual(context.kind, "default", marked);
  const before = marked.split("│")[0].split("\n");
  const calls = [];
  const entries = await completion.collectCompletionEntries(context,
    { getText: () => marked.replace("│", "") },
    { line: before.length - 1, character: before.at(-1).length },
    { globalenv: {
      make_object: { type: "closure" }, secret: { type: "double" },
      alpha: { type: "double" }, algorithm: { type: "double" },
      obj: { type: "list", names: ["unsafe", "fieldOnParent"] },
      objects: { slots: ["slotOnContainer"] },
    } }, [], [], { provideCompletionItems: async () => { calls.push("LSP"); } },
    async () => { calls.push("runtime"); });
  assert.deepEqual(calls, [], marked);
  assert.deepEqual(entries, [], marked);
  return context;
}

test("executable member receivers cannot query LSP, inspect R or fall back to global names", async () => {
  for (const input of [
    "make_object()$", "make_object()$sec", "make_object()@", "obj[[side_effect()]]$item",
    "obj[[get_index()]]$", "items[[f()]]$", "objects[[choose_index()]]@sl",
    "obj[[stop('must not execute')]]$fi",
    ...keywords.flatMap(keyword => ["make_object()$" + keyword, "make_object()@" + keyword]),
  ]) {
    const context = await assertRejectedReceiver(input + "│");
    assert.equal(context.kind, "member", input);
    if (input.includes("[[")) assert.equal(context.objectName, input.slice(0, input.lastIndexOf("]]") + 2), input);
  }
  const valid = contextAt("obj$inner$│");
  assert.equal(valid?.kind, "member");
  assert.equal(valid.suppressAutomatic, undefined);
});

test("constant prefixes keep live members throughout typing and preserve the replacement span", async () => {
  const names = ["NA_value", "TRUE_value", "FALSE_value", "Inf_value", "NaN_value"];
  for (const name of names) {
    for (let length = 1; length <= name.length; length++) {
      const prefix = name.slice(0, length);
      const input = "obj$" + prefix;
      const context = completion.getCompletionContext(input, input.length);
      assert.equal(context.kind, "member", input);
      assert.equal(context.replaceStart, 4, input);
      const entries = await completion.collectCompletionEntries(context, undefined, undefined,
        undefined, [], [], undefined, async () => ({ status: "available", names }));
      assert.ok(entries.some(item => item.label === name), input);
    }
  }
  const middle = contextAt("obj$NA│_value");
  assert.equal(middle.prefix, "NA");
  assert.equal(middle.replaceEnd, "obj$NA_value".length);
  for (const literal of ["1", "1L", "1e3", "0xff"]) {
    assert.notEqual(contextAt(`obj$${literal}│`)?.kind, "member");
  }
});

test("unsupported bracket receivers reject unrelated global fallback without inspecting R", async () => {
  for (const marked of [
    "make_object()[[│", "make_object()[[al│", "make_object()[al│",
    "make_object()[[in│", "make_object()[[al│]]",
    "obj[[choose_index()]][[al│", "make_object()$inner[[al│",
    "print(make_object()[al│", "x <- obj[[choose_index()]][[al│",
    "x <-\n  make_object()[al│",
  ]) {
    await assertRejectedReceiver(marked);
  }
  for (const marked of [
    "obj[[1]][[│", "obj[[1]][[al│", "obj[[i]][[al│",
    "obj$inner[[al│", "df[, al│", "outer(obj[[al│",
  ]) {
    const context = contextAt(marked);
    assert.equal(context?.kind, "bracket", marked);
    assert.equal(context.rejectionReason, undefined, marked);
  }
  const computedIndex = contextAt("obj[[i + al│");
  assert.equal(computedIndex?.rejectionReason, undefined,
    "typing within a computed index may still complete ordinary variable names");
});

test("enclosing source never rejects ordinary completion inside safe subscripts", async () => {
  for (const marked of [
    "print(df[x + va│])", "x <- df[x + va│]", "print(df[drop = va│])",
    "x <-\n  df[x + va│]", "print(\n  df[x +\n    va│])",
    "earlier <- 1\nx <- df[x + va│]", "{ x <- df[x + va│] }",
    "print(obj[[1]][x + va│])", "print(obj[[x + va│]])",
  ]) {
    const context = contextAt(marked);
    assert.equal(context?.kind, "default", marked);
    assert.equal(context.rejectionReason, undefined, marked);
    assert.equal(context.prefix, "va", marked);
    const entries = await completion.collectCompletionEntries(context, undefined, undefined,
      { globalenv: { variable: { type: "double" } } }, [], [], undefined,
      () => assert.fail("ordinary index variables must not inspect a receiver"));
    assert.ok(entries.some(item => item.label === "variable"), marked);
  }
});

test("bracket contexts retain the complete object, active dimension and quoted prefix", () => {
  for (const [marked, object, prefix, dimension, dimensions] of [
    ["obj[[│]]", "obj", "", 0, 1], ["obj[[\"a b│\"]]", "obj", "a b", 0, 1],
    ["obj[['a b│']]", "obj", "a b", 0, 1], ["df[, │]", "df", "", 1, 2],
    ["df[│, ]", "df", "", 0, 2], ["obj$data[[│]]", "obj$data", "", 0, 1],
    ["obj[[1]][[│]]", "obj[[1]]", "", 0, 1], ["obj[['nested']][│]", "obj[['nested']]", "", 0, 1],
    ["outer(obj$data[[\n  │]])", "obj$data", "", 0, 1],
    ["`a b`[[│]]", "`a b`", "", 0, 1], ["变量[[│]]", "变量", "", 0, 1],
  ]) {
    const context = contextAt(marked);
    assert.equal(context.kind, "bracket", marked);
    assert.equal(context.objectName, object, marked);
    assert.equal(context.prefix, prefix, marked);
    assert.equal(context.bracketDimension, dimension, marked);
    assert.equal(context.bracketDimensions, dimensions, marked);
    assert.equal(context.autoTrigger, true, marked);
    assert.ok(context.replaceStart >= 0, marked);
  }
  for (const marked of ['"obj[[│', "# obj[[│", "obj[[stop('must not run')]][[│]]", "factory()[[│]]"]) {
    assert.notEqual(contextAt(marked)?.kind, "bracket", marked);
  }
});

test("bracket insertions distinguish ordinary indexing, data.table expressions and existing quotes", async () => {
  for (const [marked, classes, expected] of [
    ["df[│]", ["data.frame"], '"a b"'], ["df[, │]", ["data.frame"], '"a b"'],
    ["df[[│]]", ["data.frame"], '"a b"'], ["df[[\"│\"]]", ["data.frame"], "a b"],
    ["df[, │]", ["data.table", "data.frame"], "`a b`"],
    ["df[, '│']", ["data.table", "data.frame"], "a b"],
  ]) {
    const context = contextAt(marked);
    const inspect = context.bracketOperator === "[[" ? async () => ({ status: "available", names: ["a b"] }) : undefined;
    const entries = await completion.collectCompletionEntries(context, undefined, undefined,
      { globalenv: { df: { class: classes, names: ["a b"] } } }, [], [], undefined, inspect);
    assert.equal(entries.find(item => item.label === "a b").insertText, expected, marked);
  }
});

test("quoted completions replace the existing value through its closing quote", async t => {
  for (const [marked, label, expected] of [
    ['stats::cor(method = "sp│ear")', "spearman", 'stats::cor(method = "spearman")'],
    ["stats::cor(method = 'sp│ear')", "spearman", "stats::cor(method = 'spearman')"],
    ['stats::cor(\n method = "sp│ear", x = 1)', "spearman", 'stats::cor(\n method = "spearman", x = 1)'],
    ['stats::cor(method = "sp│ear\nold", x = 1)', "spearman", 'stats::cor(method = "spearman", x = 1)'],
    ['stats::cor(method = "sp│ear', "spearman", 'stats::cor(method = "spearman'],
    ['obj[["al│pha"]]', "alpha", 'obj[["alpha"]]'],
    ["obj[['a│old']]", "a'b", "obj[['a\\'b']]"],
    ['obj[["a│old\\\"tail"]]', 'a"b', 'obj[["a\\"b"]]'],
    ['obj[["a│old\\\\tail"]]', 'a\\b', 'obj[["a\\\\b"]]'],
  ]) {
    const { terminal } = createTerminal(t, 80, 24, "tab");
    delete terminal.applyCompletion;
    terminal.lang.recordCompletion = () => {};
    const context = contextAt(marked);
    const text = marked.replace("│", "");
    const cursor = marked.indexOf("│");
    const entries = await completion.collectCompletionEntries(context, { getText: () => text },
      { line: text.slice(0, cursor).split("\n").length - 1, character: context.snapshotCursor },
      { globalenv: { obj: { names: [label] } } }, [], [], {
        provideCompletionItems: async () => [{ label, insertText: `"${label}"`, kind: 11, detail: "value for method" }],
      });
    const selection = completion.toCompletionPick(entries.find(entry => entry.label === label), context);
    terminal.inputState.text = text;
    terminal.inputState.cursorPosition = cursor;
    terminal.applyCompletion(selection);
    assert.equal(terminal.inputState.text, expected, marked);
    assert.equal(terminal.inputState.cursorPosition,
      text.lastIndexOf("\n", cursor - 1) + 1 + context.replaceStart + selection.insertText.length, marked);
  }
});

test("nested bracket completion uses guarded names without borrowing unrelated global fields", async () => {
  const context = contextAt("obj$data[[│]]");
  const requested = [];
  const entries = await completion.collectCompletionEntries(context, undefined, undefined,
    { globalenv: { data: { names: ["wrong_global"] } } }, [], [], undefined,
    async (expression, target) => {
      requested.push([expression, target]);
      return { status: "available", names: ["nested_field"] };
    });
  assert.deepEqual(requested, [["obj$data", "[["]]);
  assert.deepEqual(entries.filter(item => item.kind === 4).map(item => item.label), ["nested_field"]);
  assert.ok(!entries.some(item => item.label === "wrong_global"));
  const typed = await completion.collectCompletionEntries(contextAt("obj$data[[da│]]"), undefined, undefined,
    { globalenv: { data: { type: "integer" } } }, []);
  assert.ok(typed.some(item => item.insertText === "data" && item.kind === 5),
    "typed index expressions retain matching variables");
});

test("named values and pipe destinations have distinct completion contexts", () => {
  for (const marked of ["fun(│)", "fun(x, │)", "outer(fun(\n│))", "subset(df, │)", "df |> filter(│)"]) {
    const context = contextAt(marked);
    assert.equal(context.autoTrigger, true, marked);
    assert.ok(context.argumentTags, marked);
  }
  for (const [marked, prefix, quote] of [
    ["fun(method = │)", "", undefined], ["fun(method = sp│)", "sp", undefined],
    ['fun(method = "sp│")', "sp", '"'], ["fun(method = 'sp│')", "sp", "'"],
    ["outer(fun(\n method = │))", "", undefined],
  ]) {
    const context = contextAt(marked);
    assert.equal(context.argumentTags, undefined, marked);
    assert.equal(context.argumentValue.name, "method", marked);
    assert.equal(context.argumentValue.quote, quote, marked);
    assert.equal(context.prefix, prefix, marked);
    assert.equal(context.autoTrigger, true, marked);
  }
  for (const marked of ["df |> │", "df %>% │", "df |> # continue\n│", "df |> su│"]) {
    assert.equal(contextAt(marked)?.pipe, true, marked);
  }
});

test("typing opens every contextual popup without a prefix and manual mode stays manual", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const text of ["obj[[", 'obj[["', "df[", "df[, ", "obj$data[[", "obj[[1]][[",
    "fun(", "fun(x, ", "fun(method = ", 'fun(method = "', "subset(df, ", "df |> filter(", "df |> ", "df %>% "]) {
    for (const [mode, trigger] of [["inline", "typing"], ["inline", "tab"], ["quickPick", "typing"]]) {
      const automatic = mode === "inline" && trigger === "typing";
      const { terminal } = createTerminal(t, 80, 24, trigger,
        { completionUI: mode, "inlineCompletion.minCharacters": 99 });
      const requests = [];
      terminal.lang.handleAutocomplete = request => {
        requests.push(request.input.textBeforeCursor);
        request.onInlineEntries?.([{ label: "candidate", insertText: "candidate", replaceStart: request.input.cursorCol,
          snapshotInput: request.input.currentLine, snapshotCursor: request.input.cursorCol, source: "session" }]);
      };
      terminal.applyKeyAction({ type: "text", text });
      t.mock.timers.tick(150);
      assert.equal(requests.length, automatic ? 1 : 0, `${mode}/${trigger}: ${text}`);
      assert.equal(terminal.inlineCompletion.visible, automatic, text);
      if (!automatic) {
        terminal.applyKeyAction({ type: "tab" });
        assert.equal(requests.length, 1, `explicit Tab: ${mode}/${text}`);
        assert.equal(terminal.inlineCompletion.visible, mode === "inline", text);
      }
      terminal.dismissInlineCompletion(false);
    }
  }
});

test("auto-paired double brackets and quotes open suggestions at the actual caret", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { terminal } = createTerminal(t);
  terminal.autoMatch = true;
  const requests = [];
  terminal.lang.handleAutocomplete = request => { requests.push(request.input); };
  terminal.inputState.insertText("obj");
  for (const text of "[[") terminal.applyKeyAction({ type: "text", text });
  t.mock.timers.tick(150);
  assert.equal(requests.at(-1).text, "obj[[]]");
  assert.equal(requests.at(-1).textBeforeCursor, "obj[[");
  terminal.applyKeyAction({ type: "text", text: '"' });
  t.mock.timers.tick(150);
  assert.equal(requests.at(-1).text, 'obj[[""]]');
  assert.equal(requests.at(-1).textBeforeCursor, 'obj[["');
});

test("contextual lists keep filtering after one and two characters below the threshold", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const text of ["df[[", 'df[["', "df[, ", "fun(", "fun(method = ", 'fun(method = "',
    "subset(df, ", "df |> subset(", "df |> ", "df %>% "]) {
    const { terminal } = createTerminal(t, 80, 24, "typing", { "inlineCompletion.minCharacters": 99 });
    const requests = [];
    terminal.lang.handleAutocomplete = request => {
      requests.push(request.input.textBeforeCursor);
      request.onInlineEntries([{ label: "alpha", insertText: "alpha", replaceStart: text.length,
        snapshotInput: request.input.currentLine, snapshotCursor: request.input.cursorCol, source: "session" }]);
    };
    terminal.applyKeyAction({ type: "text", text });
    t.mock.timers.tick(150);
    for (const character of "al") {
      terminal.applyKeyAction({ type: "text", text: character });
      t.mock.timers.tick(150);
      assert.equal(terminal.inlineCompletion.visible, true, text);
    }
    assert.deepEqual(requests, [text, text + "a", text + "al"]);
  }
});

test("moving into brackets and recalling history never opens automatic suggestions", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const text of ["df[[]]", "fun()", "stats::", "df |> "]) {
    const { terminal } = createTerminal(t);
    let requests = 0;
    terminal.lang.handleAutocomplete = () => { requests++; };
    terminal.inputState.insertText(text);
    terminal.applyKeyAction({ type: "arrow", dir: "left" });
    terminal.applyKeyAction({ type: "arrow", dir: "right" });
    terminal.rHistory = { resetIndex() {}, navigate: () => text };
    terminal.applyKeyAction({ type: "arrow", dir: "up" });
    t.mock.timers.tick(150);
    assert.equal(terminal.inputState.text, text);
    assert.equal(requests, 0, text);
    assert.equal(terminal.inlineCompletion.visible, false, text);
  }
});

test("accepting a namespace edit opens exports only in inline mode", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const [completionUI, trigger] of [
    ["inline", "tab"], ["inline", "typing"], ["quickPick", "tab"], ["quickPick", "typing"],
  ]) {
    for (const [input, inserted, expected] of [
      ["x <- uti", "utils::", completionUI === "inline" ? ["x <- utils::"] : []],
      ["library(uti", "utils", []],
      ["uti", "utils", []],
    ]) {
      const { terminal } = createTerminal(t, 80, 24, trigger, { completionUI });
      delete terminal.applyCompletion;
      terminal.lang.recordCompletion = () => {};
      const requests = [];
      terminal.lang.handleAutocomplete = request => {
        assert.equal(!!request.onInlineEntries, completionUI === "inline");
        requests.push(request.input.textBeforeCursor);
      };
      terminal.inputState.insertText(input);
      terminal.applyCompletion({ source: "lsp", insertText: inserted, replaceStart: input.length - 3 });
      t.mock.timers.tick(300);
      assert.deepEqual(requests, expected, [completionUI, trigger, input].join(" "));
      assert.equal(terminal.submitted, undefined);
      if (completionUI === "quickPick" && inserted === "utils::") {
        terminal.applyKeyAction({ type: "tab" });
        assert.deepEqual(requests, ["x <- utils::"]);
      }
    }
  }
});

test("accepting a named argument and the pipe shortcut request follow-up suggestions", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const trigger of ["typing", "tab"]) {
    const { terminal } = createTerminal(t, 80, 24, trigger);
    delete terminal.applyCompletion;
    terminal.lang.recordCompletion = () => {};
    const requests = [];
    terminal.lang.handleAutocomplete = request => { requests.push(request.input.textBeforeCursor); };
    terminal.inputState.insertText("fun()");
    terminal.inputState.cursorPosition = 4;
    terminal.applyCompletion({ insertText: "method = ", replaceStart: 4 });
    t.mock.timers.tick(150);
    assert.deepEqual(requests, trigger === "typing" ? ["fun(method = "] : []);
    terminal.dismissInlineCompletion(false);
    terminal.inputState.text = "df";
    terminal.inputState.cursorPosition = 2;
    terminal.pipeOperator = "|>";
    terminal.insertPipeOperator();
    t.mock.timers.tick(150);
    assert.equal(requests.at(-1), trigger === "typing" ? "df |> " : undefined);
  }
});

test("comments, unrelated literals and grouping syntax do not trigger empty-prefix popups", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const text of ['"obj[[', "# obj[[", 'fun("abc', "fun(# abc", "fun(x = # abc", 'r"(abc',
    "(", "if (", "x <- ", "fun(x + ", "fun(x = 1 + "]) {
    const { terminal } = createTerminal(t);
    let requests = 0;
    terminal.lang.handleAutocomplete = () => { requests++; };
    terminal.applyKeyAction({ type: "text", text });
    t.mock.timers.tick(150);
    assert.equal(requests, 0, text);
  }
});

test("Escape cancels contextual lookups before and after their request starts", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const text of ["df[[", "fun(", "fun(x, ", "fun(method = ", "df |> "]) {
    for (const started of [false, true]) {
      const { terminal } = createTerminal(t);
      let publish;
      terminal.lang.handleAutocomplete = request => { publish = request.onInlineEntries; };
      terminal.applyKeyAction({ type: "text", text });
      if (started) t.mock.timers.tick(150);
      terminal.applyKeyAction({ type: "escape" });
      t.mock.timers.tick(150);
      if (started) publish([{ label: "late", insertText: "late", replaceStart: text.length,
        snapshotInput: text, snapshotCursor: text.length, source: "session" }]);
      else assert.equal(publish, undefined, text);
      assert.equal(terminal.inlineCompletion.visible, false, text);
    }
  }
});

test("pipe completion excludes variables and gives runtime functions callable insertions", async () => {
  const context = contextAt("df |> │");
  const entries = await completion.collectCompletionEntries(context, { getText: () => "df |> " },
    { line: 0, character: 6 }, { globalenv: { local_fn: { type: "closure" }, value: { type: "double" } } },
    [], [], { provideCompletionItems: async () => [
      { label: "sum", insertText: "sum()", kind: 2 }, { label: "wrong_variable", kind: 5 },
    ] });
  assert.deepEqual(entries.map(item => item.insertText), ["sum()", "local_fn()"]);
});
