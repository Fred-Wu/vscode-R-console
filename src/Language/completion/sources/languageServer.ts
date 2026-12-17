import * as vscode from "vscode";
import { createGuardedBindingResolver } from "../static/bindings";
import { requestStaticCompletion } from "../static/staticProvider";
import { adaptNativeCompletionResult } from "./nativeMetadata";
import type { CompletionAnalysisMode, CompletionCandidate, CompletionContext, CompletionEntry, CompletionProvider, StaticCompletionAccess, StaticCompletionOutcome, StaticCompletionResult } from "../types";
import { allowsSymbolCompletions } from "../policy";
import { staticCompletionUnavailableReason, type StaticCompletionUnavailableReason, type CompletionSuppressionReason } from "../diagnostics/diagnostics";
import { isCallableName } from "../context/contextParser";
import { getFieldInsertText, isCallableCompletionKind } from "../presentation/candidates";
import { backtickRName, escapeRControls, quoteRNameIfNeeded } from "../context/rText";

export async function getLanguageServerCompletions(
  context: CompletionContext,
  doc: vscode.TextDocument,
  position: vscode.Position,
  multilineBuffer: string[],
  completionProvider?: CompletionProvider,
  runtimeBracketKind?: "data.frame" | "data.table" | null,
  analysisMode?: CompletionAnalysisMode,
  staticAccess?: StaticCompletionAccess
): Promise<{ entries: CompletionEntry[]; isIncomplete: boolean; staticStatus?: StaticCompletionOutcome["status"]; rConsoleLocalFunction?: boolean; runtimeOnly?: boolean; memberResolved?: boolean; staticUnavailableReason?: StaticCompletionUnavailableReason; bindingSuppressionReason?: CompletionSuppressionReason; workspaceFunction?: boolean; nativeArguments?: boolean; argumentsExhausted?: boolean; argumentsResolved?: boolean; argumentSuppressionReason?: CompletionSuppressionReason }> {
  if (!completionProvider) {
    return { entries: [], isIncomplete: true, staticUnavailableReason: "provider-unavailable" };
  }
  try {
    const input = doc.getText();
    const documentUri = doc.uri?.toString();
    const inputLines = input.split("\n");
    const lineOffsets: number[] = [];
    let offset = 0;
    for (const line of inputLines) {
      lineOffsets.push(offset);
      offset += line.length + 1;
    }
    let result: StaticCompletionResult | undefined;
    if (analysisMode === "static") {
      result = await requestStaticCompletion(completionProvider, {
        ...(staticAccess ?? { bindings: createGuardedBindingResolver() }),
        document: doc, input, cursor: lineOffsets[position.line] + position.character,
        position, triggerCharacter: context.triggerCharacter,
      });
    } else {
      const reply = await completionProvider.provideCompletionItems?.(doc, position, context.triggerCharacter,
        runtimeBracketKind, analysisMode);
      if (reply) result = adaptNativeCompletionResult(reply, context);
    }
    const workspaceFunction = result?.rConsoleWorkspaceFunction === true;
    const filteredItems = (result?.items ?? []).filter(item =>
      !(workspaceFunction && !context.argumentValue && item.role === "value") &&
      isLanguageServerCompletionItem(context, item, documentUri) &&
      (context.kind === "static"
        ? result?.staticStatus === "resolved" && validStaticEdit(item, inputLines, position)
        : analysisMode !== "static" || !item.range || validStaticEdit(item, inputLines, position, false)));

    return {
      entries: filteredItems.map((item) => ({
        label: getCompletionLabel(item),
        insertText: getCompletionInsertText(item, context),
        kind: item.kind,
        detail: item.detail,
        role: item.role,
        ...(item.bracketSpecial ? { bracketSpecial: true } : {}),
        source: "lsp",
        replaceStart: getCompletionReplaceStart(item, context, multilineBuffer),
        ...getCompletionReplaceEnd(item, lineOffsets, position),
        packageName: getCompletionPackage(item),
      })),
      isIncomplete: result?.staticStatus === "pending" || result?.isIncomplete === true,
      staticStatus: result?.staticStatus,
      rConsoleLocalFunction: result?.rConsoleLocalFunction === true,
      runtimeOnly: result?.rConsoleRuntimeOnly === true,
      memberResolved: result?.rConsoleMemberResolved === true || result?.staticStatus === "resolved-empty",
      staticUnavailableReason: result == null ? "no-response" :
        staticCompletionUnavailableReason(result.rConsoleStaticUnavailableReason),
      bindingSuppressionReason: result?.rConsoleBindingSuppressionReason,
      workspaceFunction,
      nativeArguments: result?.rConsoleNativeArguments === true,
      argumentsExhausted: result?.rConsoleArgumentsExhausted === true,
      argumentsResolved: result?.rConsoleArgumentsResolved,
      argumentSuppressionReason: result?.rConsoleArgumentSuppressionReason,
    };
  } catch {
    return { entries: [], isIncomplete: true, staticUnavailableReason: "request-failed" };
  }
}

function getCompletionPackage(item: CompletionCandidate): string | undefined {
  if (!isCallableCompletionKind(item.kind)) {
    return undefined;
  }
  return item.packageName && /^[A-Za-z][A-Za-z0-9.]*$/.test(item.packageName) ? item.packageName : undefined;
}

function restrictsBracketSymbols(context: CompletionContext): boolean {
  return context.kind === "bracket" &&
    (context.bracketOperator === "[[" || !!context.bracketQuote || !context.prefix);
}

function isLanguageServerCompletionItem(
  context: CompletionContext,
  item: CompletionCandidate,
  documentUri?: string
): boolean {
  const role = item.role;
  const subscriptParameter = context.kind === "bracket" && item.subscriptParameter === true;
  if (context.suppressAutomatic) return false;
  if (item.kind === vscode.CompletionItemKind.Text) {
    return false;
  }

  if (item.workspaceOrigin) {
    // Only definitions from this console's virtual document are authoritative.
    // Other workspace/editor symbols must not leak into the console session.
    if (!(isCallableCompletionKind(item.kind) && documentUri !== undefined &&
      item.workspaceOrigin.definitionUri === documentUri && item.workspaceOrigin.contextUri === documentUri)) return false;
  }

  // Generic static contexts use the provider's explicit resolution and edits.
  if (context.kind === "static") return true;
  if (context.kind !== "member" && context.kind !== "package" && !allowsSymbolCompletions(context) &&
      role !== "argument" && role !== "value" && role !== "member" &&
      !(role === "scope" && item.kind === vscode.CompletionItemKind.Field)) return false;
  if (role === "argument" && !context.argumentTags && !subscriptParameter) return false;
  if (role === "value" && !context.argumentTags && !context.argumentValue) return false;
  // Native call detection can still see an outer call while our cursor is in
  // its subscript or member expression. Its arguments do not belong there.
  if ((role === "argument" || role === "value") &&
      context.kind !== "argument" && !subscriptParameter) return false;
  if (context.pipe && !isCallableCompletionKind(item.kind)) return false;
  if (context.argumentValue?.quote && role !== "value") return false;
  if (context.kind === "member" && role !== "member") return false;
  // Double-bracket indices and empty/quoted subscript slots used to exclude
  // generic LSP symbols. Preserve that boundary while allowing native fields
  // and literal index values inferred from this receiver.
  if (restrictsBracketSymbols(context) &&
      !subscriptParameter && role !== "member" &&
      !(role === "scope" && item.kind === vscode.CompletionItemKind.Field)) return false;

  if (
    (context.kind === "argument" || context.kind === "package") &&
    item.kind === vscode.CompletionItemKind.Snippet
  ) {
    return false;
  }

  return true;
}

function getCompletionLabel(item: vscode.CompletionItem): string {
  return typeof item.label === "string" ? item.label : item.label.label;
}

/** Expand numeric LSP tab stops while preserving escaped R names and literals. */
function stripSnippetSyntax(text: string): string {
  let offset = 0;
  const expand = (nested = false): string => {
    let result = "";
    while (offset < text.length) {
      const char = text[offset++];
      if (char === "\\" && /[$}\\,|]/.test(text[offset] ?? "")) {
        result += text[offset++];
      } else if (char === "}" && nested) {
        break;
      } else if (char === "$" && /[0-9]/.test(text[offset] ?? "")) {
        while (/[0-9]/.test(text[offset] ?? "")) offset++;
      } else if (char === "$" && text[offset] === "{" && /[0-9]/.test(text[offset + 1] ?? "")) {
        offset++;
        while (/[0-9]/.test(text[offset] ?? "")) offset++;
        const delimiter = text[offset++];
        if (delimiter === ":") result += expand(true);
        else if (delimiter === "|") {
          let first = true;
          while (offset < text.length && !(text[offset] === "|" && text[offset + 1] === "}")) {
            const choice = text[offset++];
            if (choice === "\\" && offset < text.length) {
              const escaped = text[offset++];
              if (first) result += escaped;
            } else if (choice === ",") first = false;
            else if (first) result += choice;
          }
          offset += 2;
        }
      } else result += char;
    }
    return result;
  };
  return expand();
}

function getCompletionInsertText(item: CompletionCandidate, context: CompletionContext): string {
  if (context.kind === "static" || item.role === "value") {
    if (typeof item.insertText === "object") return stripSnippetSyntax(item.insertText.value);
    if (typeof item.insertText === "string") {
      return (item as vscode.CompletionItem & { insertTextFormat?: number }).insertTextFormat === 2
        ? stripSnippetSyntax(item.insertText) : item.insertText;
    }
    return getCompletionLabel(item);
  }
  if (item.role === "argument" && getCompletionLabel(item) === "...") return "...";
  let text: string;

  if (typeof item.insertText === "string") {
    text = item.insertText;
  } else if ((typeof item.insertText === "object" && "value" in item.insertText)) {
    text = item.insertText.value;
  } else {
    text = getCompletionLabel(item);
  }

  // The R server builds callable snippets from literal symbol names. Protect
  // those names before expanding tab stops (foo$1 is an R name, not $1).
  const label = getCompletionLabel(item);
  if (isCallableCompletionKind(item.kind) &&
      (text === label || text === `${label}()` || text === `${label}($0)`)) {
    const name = label.startsWith("`") && isCallableName(label) ? escapeRControls(label) : quoteRNameIfNeeded(label);
    return name + (text !== label || context.kind === "package" ? "()" : "");
  }
  const protocolFormat = (item as vscode.CompletionItem & { insertTextFormat?: number }).insertTextFormat;
  const result = (typeof item.insertText === "object" && "value" in item.insertText) || protocolFormat === 2
    ? stripSnippetSyntax(text) : text;
  const role = item.role;
  // Inferred members may supply only a display label. A raw label is not
  // necessarily valid R code: quote $/@ names and escape quoted [[ keys.
  // Preserve explicitly formatted LSP insertion text.
  if (role === "member" && result === label) {
    return getFieldInsertText(label, context);
  }
  if (role === "member" || item.kind === vscode.CompletionItemKind.Field) {
    if (result === label && escapeRControls(label) !== label) {
      return getFieldInsertText(label, context, role === "scope");
    }
    // Some R locales encode even printable characters as Unicode escapes.
    // Build backticked member names from the label so R can parse them.
    if (!context.bracketQuote && result !== label && result.startsWith("`")) {
      if (result.endsWith("`")) return backtickRName(label);
      if (isCallableCompletionKind(item.kind) && result.endsWith("`()")) return backtickRName(label) + "()";
    }
    return escapeRControls(result);
  }
  if (context.kind === "package" && isCallableCompletionKind(item.kind) &&
      isCallableName(result)) return result + "()";
  return result;
}

function getCompletionReplaceStart(
  item: vscode.CompletionItem,
  context: CompletionContext,
  multilineBuffer: string[]
): number {
  const range = item.range;
  if (range) {
    const start = "start" in range ? range.start : range.replacing.start;
    if (start.line === multilineBuffer.length) {
      return start.character;
    }
  }
  return context.replaceStart;
}

function getCompletionReplaceEnd(
  item: vscode.CompletionItem, lineOffsets: number[], position: vscode.Position
): { replaceEnd?: number } {
  if (!item.range) return {};
  const end = "end" in item.range ? item.range.end : item.range.replacing.end;
  if (end.line === position.line) return { replaceEnd: end.character };
  if (end.line < position.line || end.line >= lineOffsets.length) return {};
  return { replaceEnd: lineOffsets[end.line] - lineOffsets[position.line] + end.character };
}

/** The terminal can apply only edits beginning on the cursor's line. */
function validStaticEdit(item: vscode.CompletionItem, lines: string[], position: vscode.Position, requireText = true): boolean {
  if (!item.range || (requireText && typeof item.insertText !== "string" &&
      !(typeof item.insertText === "object" && typeof item.insertText?.value === "string"))) return false;
  const range = "start" in item.range ? item.range : item.range.replacing;
  if (!range?.start || !range?.end) return false;
  const { start, end } = range;
  return Number.isInteger(start.line) && Number.isInteger(start.character) &&
    Number.isInteger(end.line) && Number.isInteger(end.character) &&
    start.line === position.line && start.character >= 0 && start.character <= position.character &&
    end.line >= start.line && end.line < lines.length && end.character >= 0 &&
    end.character <= lines[end.line].length &&
    (end.line > position.line || end.character >= position.character);
}
