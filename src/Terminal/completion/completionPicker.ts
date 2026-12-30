import * as vscode from "vscode";
import {
  type CompletionContext, type CompletionEntries, type CompletionPickItem,
  getCompletionContext, getStaticCompletionContext, rankCompletionEntries, isCompletionPickItem,
  toCompletionQuickPickItems,
} from "../../Language/completion";
import { getQualifiedCompletionContext } from "../../Language/completion/context/contextParser";
import { composeCompletionPreviewEdits } from "../../Language/completion/presentation/refinement";
import { backtickRName, quoteCompletionValue } from "../../Language/completion/context/rText";
import type { InputSnapshot } from "../rTerminal/lang";

/** Quick Pick presentation and preview lifecycle, independent of LSP processes. */
export async function pickCompletion({
  context, latestInput, initialEntries, stagedEntries, delayedEntries, force, isCurrent, collect, signal, cancelPending, watchMember,
}: {
  context: CompletionContext;
  latestInput: InputSnapshot;
  initialEntries: CompletionEntries;
  stagedEntries?: Promise<CompletionEntries | undefined>;
  delayedEntries?: Promise<CompletionEntries | undefined>;
  force: boolean;
  signal?: AbortSignal;
  cancelPending?: () => void;
  watchMember?: (refresh: () => void) => void;
  isCurrent: () => boolean;
  collect: (context: CompletionContext, text: string, lines: string[], cursorCol: number,
    onStagedEntries: (entries: CompletionEntries) => void) => Promise<CompletionEntries | undefined>;
}): Promise<CompletionPickItem | undefined> {
  const completionPlaceHolder = "R console completions";
  const shouldPrefillQuickPick =
    context.prefix.length > 0 &&
    context.kind !== "package" &&
    context.kind !== "member";
  const prefillQuickPick = (pick: vscode.QuickPick<vscode.QuickPickItem>): ReturnType<typeof setTimeout> | undefined => {
    if (!shouldPrefillQuickPick) {
      return;
    }
    return setTimeout(() => { if (pick.value.length === 0) { pick.value = context.prefix; } }, 0);
  };
  const canSearchNamespace = context.kind === "default" ||
    (context.kind === "argument" && !context.argumentValue?.quote);
  const pickerQuery = (value: string) => {
    // A namespace typed in the search box changes the candidate source. Keep
    // literal searches and namespaces already present in the console intact.
    const parsed = canSearchNamespace && value.includes("::") ? getQualifiedCompletionContext(value) : undefined;
    if ((parsed?.operator === "::" || parsed?.operator === ":::") &&
        value.slice(0, parsed.replaceStart) === parsed.objectName + parsed.operator) {
      return { context: { ...context, kind: "package" as const, prefix: parsed.prefix },
        qualifier: parsed.objectName + parsed.operator };
    }
    let prefix = value;
    if (context.kind === "member" && !value) prefix = context.prefix;
    if (context.kind === "package" && value && !value.startsWith(context.prefix)) prefix = context.prefix + value;
    return { context: { ...context, prefix }, qualifier: "" };
  };
  const showCompletionQuickPick = async (
    initialEntries: CompletionEntries,
    stagedEntries?: Promise<CompletionEntries | undefined>,
    delayedEntries?: Promise<CompletionEntries | undefined>
  ): Promise<CompletionPickItem | undefined> => await new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(undefined);
      return;
    }
    const pick = vscode.window.createQuickPick<vscode.QuickPickItem>();
    const cancel = () => pick.hide();
    signal?.addEventListener("abort", cancel, { once: true });
    let active = true;
    let prefillTimer: ReturnType<typeof setTimeout> | undefined;
    let request = 0;
    let refinedPrefix: string | undefined;
    let baselineEntries = initialEntries;
    let baselineIncomplete = initialEntries.isIncomplete === true;
    let baselineReady = !stagedEntries && !delayedEntries;
    let baselineGeneration = 0;
    let sourceEntries = initialEntries;
    let sourceIncomplete = baselineIncomplete;
    let baselinePhase = 0;
    let query = pickerQuery("");
    const showItems = (): void => {
      const { context: display, qualifier } = query;
      const ranked = rankCompletionEntries(sourceEntries, display.prefix, display);
      // VS Code filters labels against the full search box. Rank export names
      // first, then include the qualifier in labels as well as the preview edit.
      const items = toCompletionQuickPickItems(
        qualifier ? ranked.map(entry => ({ ...entry, label: qualifier + entry.label })) : ranked,
        {
          ...display, prefix: qualifier + display.prefix,
          snapshotInput: latestInput.currentLine, snapshotCursor: latestInput.cursorCol,
        }
      );
      pick.items = items;
      const first = items.find(isCompletionPickItem);
      if (first) pick.activeItems = [first];
    };
    Object.assign(pick, {
      matchOnDescription: false,
      matchOnDetail: false,
      sortByLabel: false,
      placeholder: completionPlaceHolder,
    });
    showItems();
    const updateBaseline = (phase: number, nextEntries: CompletionEntries | undefined, generation = 0): void => {
      if (!active || !nextEntries || !isCurrent() || generation !== baselineGeneration || phase < baselinePhase) return;
      // A slower native-only result must not replace the completed LSP merge.
      baselinePhase = phase;
      baselineEntries = nextEntries;
      baselineIncomplete = nextEntries.isIncomplete === true;
      baselineReady = phase === 2;
      if (refinedPrefix !== undefined) return;
      sourceEntries = nextEntries;
      sourceIncomplete = baselineIncomplete || !baselineReady;
      if (pick.value) void changeValue(pick.value).catch(() => undefined);
      else showItems();
    };
    void stagedEntries?.then(entries => updateBaseline(delayedEntries ? 1 : 2, entries)).catch(() => undefined);
    void delayedEntries?.then(entries => updateBaseline(2, entries)).catch(() => undefined);
    const requestBaseline = async (currentRequest: number): Promise<void> => {
      const generation = ++baselineGeneration;
      baselinePhase = 0;
      baselineReady = false;
      let finished = false;
      const publish = (phase: number, entries: CompletionEntries | undefined) => {
        if (currentRequest === request) updateBaseline(phase, entries, generation);
      };
      try {
        // Restore the exact source snapshot, including escaped prefixes and
        // suffixes. A cancelled initial query may have supplied only staging.
        const entries = await collect(context, latestInput.text, [...latestInput.lines], latestInput.cursorCol,
          staged => { if (!finished) publish(1, staged); });
        finished = true;
        publish(2, entries);
      } finally {
        finished = true;
      }
    };
    const changeValue = async (value: string): Promise<void> => {
      const previous = query.qualifier;
      query = pickerQuery(value);
      const refinesBlankContext =
        context.prefix.length === 0 &&
        ((context.kind === "default" && (force || !!context.dataObjectName)) ||
          context.kind === "argument" ||
          (context.kind === "bracket" && !!context.dataObjectName));
      if (value.length === 0) {
        const wasRefined = refinedPrefix !== undefined;
        if (wasRefined) cancelPending?.();
        refinedPrefix = undefined;
        // Clearing a local filter keeps the pending snapshot refresh alive.
        const currentRequest = wasRefined ? ++request : request;
        sourceEntries = baselineEntries;
        sourceIncomplete = baselineIncomplete || !baselineReady;
        showItems();
        if (wasRefined && sourceIncomplete) await requestBaseline(currentRequest);
        return;
      }

      const namespaceChanged = previous !== query.qualifier;
      if (namespaceChanged) sourceEntries = [];
      showItems();
      const needsQuery = refinedPrefix !== undefined
        ? !value.startsWith(refinedPrefix)
        : refinesBlankContext || (context.kind !== "package" && !value.startsWith(context.prefix));
      if (namespaceChanged || sourceIncomplete || needsQuery) {
        refinedPrefix = value;
        const currentRequest = ++request;
        await requestRefinedEntries(value, currentRequest);
      }
    };
    watchMember?.(() => {
      if (!active || !isCurrent()) return;
      baselineEntries = sourceEntries = [];
      baselineIncomplete = sourceIncomplete = true;
      pick.activeItems = [];
      pick.items = [];
      refinedPrefix = undefined;
      void requestBaseline(++request).catch(() => undefined);
    });
    pick.onDidChangeValue(value => void changeValue(value).catch(() => undefined));
    const requestRefinedEntries = async (
      value: string,
      currentRequest: number
    ): Promise<void> => {
      const prefix = query.qualifier ? value : query.context.prefix;
      // The picker edits a decoded search query, while the preview is R
      // source. Retain an opening backtick and escape the replacement prefix;
      // existing suffixes (including a closing quote) stay after the cursor.
      const quote = context.bracketQuote ?? context.argumentValue?.quote;
      const spelling = quote ? quoteCompletionValue(prefix, quote) : (context.kind === "member" || context.kind === "static") && latestInput.currentLine[context.replaceStart] === "`"
        ? backtickRName(prefix).slice(0, -1) : prefix;
      const cursorCol = context.replaceStart + spelling.length;
      const currentLine = latestInput.currentLine.slice(0, context.replaceStart) + spelling + latestInput.currentLine.slice(latestInput.cursorCol);
      const lines = [...latestInput.lines];
      lines[latestInput.cursorRow] = currentLine;
      const fullTextBeforeCursor = [
        ...lines.slice(0, latestInput.cursorRow),
        currentLine.slice(0, cursorCol),
      ].join("\n");
      const nextInputText = lines.join("\n");
      const nextContext = context.kind === "package"
        ? { ...context, prefix, triggerCharacter: prefix.length === 0 ? context.triggerCharacter : undefined,
            replaceEnd: context.replaceEnd === undefined ? undefined : context.replaceEnd + cursorCol - latestInput.cursorCol,
            snapshotInput: currentLine, snapshotCursor: cursorCol }
        : context.staticFallback
          ? getStaticCompletionContext(currentLine, cursorCol, fullTextBeforeCursor,
              nextInputText.slice(fullTextBeforeCursor.length))
          : getCompletionContext(currentLine, cursorCol, fullTextBeforeCursor,
            nextInputText.slice(fullTextBeforeCursor.length));
      if (!nextContext) {
        cancelPending?.();
        return;
      }
      // At pkg:: the preview has no export prefix yet. A complete reply can
      // be reused as the user types, so retain the original token boundary.
      if (query.qualifier && context.replaceEnd !== undefined) {
        nextContext.replaceEnd ??= context.replaceEnd + cursorCol - latestInput.cursorCol;
      }
      if (query.context.prefix.length > 0) {
        nextContext.triggerCharacter = undefined;
      }
      const publish = (nextEntries: CompletionEntries): boolean => {
        if (!active || !isCurrent() || currentRequest !== request) return false;
        // LSP edits target the preview, but acceptance edits the actual input.
        sourceEntries = composeCompletionPreviewEdits(nextEntries, {
          prefixStart: context.replaceStart, originalCursor: latestInput.cursorCol,
          originalLength: latestInput.text.length - latestInput.textBeforeCursor.length + latestInput.cursorCol,
          previewContext: nextContext,
        });
        sourceIncomplete = nextEntries.isIncomplete === true;
        showItems();
        return true;
      };
      let finished = false;
      let nextEntries: CompletionEntries | undefined;
      try {
        nextEntries = await collect(nextContext, nextInputText, lines, cursorCol, staged => {
          if (!finished) publish(staged);
        });
      } finally {
        finished = true;
      }
      if (!nextEntries || !publish(nextEntries)) return;
      // Typing may have refined a complete baseline while this request was
      // pending. A truncated reply cannot cover that newer query locally.
      if (sourceIncomplete && pick.value !== value && pick.value.startsWith(value)) {
        await changeValue(pick.value);
      }
    };
    pick.onDidAccept(() => {
      const item = pick.selectedItems[0];
      if (!isCompletionPickItem(item) || !pick.items.includes(item)) {
        return;
      }
      active = false;
      request += 1;
      resolve(item);
      pick.hide();
    });
    pick.onDidHide(() => {
      signal?.removeEventListener("abort", cancel);
      clearTimeout(prefillTimer);
      const cancelled = active;
      active = false;
      request += 1;
      pick.dispose();
      if (cancelled) {
        resolve(undefined);
      }
    });
    pick.show();
    if (active) prefillTimer = prefillQuickPick(pick);
  });
  return showCompletionQuickPick(initialEntries, stagedEntries, delayedEntries);
}
