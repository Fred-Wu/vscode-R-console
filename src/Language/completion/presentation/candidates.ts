import * as vscode from "vscode";
import type { CompletionContext, CompletionEntry } from "../types";
import { completionMatch } from "./completionMatch";
import { decodeRArgumentName } from "../context/runtimeMembers";
import { quoteCompletionValue, quoteRNameIfNeeded } from "../context/rText";

export function getFieldInsertText(name: string, context: CompletionContext, bare = false): string {
  if (context.kind === "bracket" && (context.bracketQuote || context.bracketOperator === "[[" || !bare)) {
    return quoteCompletionValue(name, context.bracketQuote);
  }
  return quoteRNameIfNeeded(name);
}

/** Stored columns are valid only in index/column arguments, not every option
 * of an indexing method. Unknown named arguments conservatively get no fields.
 * Keep this policy shared by fresh inspection and cached workspace metadata. */
export function bracketFieldMode(
  context: CompletionContext, kind?: "data.frame" | "data.table"
): "bare" | "quoted" | undefined {
  if (context.kind !== "bracket") return "quoted";
  const spelling = context.bracketArgumentName;
  const name = spelling === undefined ? undefined : decodeRArgumentName(spelling);
  if (spelling !== undefined) {
    if (context.bracketOperator !== "[") return undefined;
    if (kind === "data.table") {
      if (name === "i" || name === "j" || name === "by" || name === "keyby") return "bare";
      if (name === ".SDcols" || name === "on") return "quoted";
      return undefined;
    }
    // [.data.frame uses i for one-index column selection. In two-index
    // selection i names rows and j names columns, even when tags are reordered.
    const twoDimensions = (context.bracketDimensions ?? 1) > 1;
    return kind === "data.frame" && name === (twoDimensions ? "j" : "i") ? "quoted" : undefined;
  }
  if (context.bracketOperator === "[" && kind !== "data.table" &&
      (context.bracketDimensions ?? 1) > 1 && context.bracketDimension !== 1) return undefined;
  return context.bracketOperator === "[" && kind === "data.table" ? "bare" : "quoted";
}

export function isCallableCompletionKind(kind: vscode.CompletionItemKind | undefined): boolean {
  return kind !== undefined && (
    kind === vscode.CompletionItemKind.Function ||
    kind === vscode.CompletionItemKind.Method ||
    kind === vscode.CompletionItemKind.Constructor
  );
}

function completionRole(entry: CompletionEntry): CompletionEntry["role"] {
  // Only the language server uses detail as a role hint. Live fields put
  // the receiver name there, which can itself be "parameter".
  if (entry.role !== undefined || entry.source !== "lsp") return entry.role;
  if (entry.detail === "parameter") return "argument";
  if (entry.detail?.startsWith("value for ")) return "value";
  return undefined;
}

export function isArgumentCompletionEntry(entry: CompletionEntry): boolean {
  const role = completionRole(entry);
  return role === "argument" || role === "value";
}

// Rank plain searches by the formal name. Keep the original spelling for
// display, insertion, explicit backtick searches and literal values.
export function rankingName(entry: CompletionEntry, query: string): string {
  return entry.label.startsWith("`") && !query.startsWith("`") && completionRole(entry) === "argument"
    ? decodeRArgumentName(entry.label) ?? entry.label : entry.label;
}

export function isGlobalSymbolContext(context: CompletionContext): boolean {
  return context.kind === "default" || context.kind === "argument";
}

export function filterCompletionEntries(
  entries: CompletionEntry[],
  prefix: string
): CompletionEntry[] {
  const normalizedPrefix = prefix.toLowerCase();
  const result: CompletionEntry[] = [];
  for (const entry of entries) {
    const label = entry.label;
    if (normalizedPrefix && !completionMatch(label, normalizedPrefix)) {
      continue;
    }
    result.push(entry);
  }
  return result;
}

export function filterShadowedBufferEntries(
  bufferEntries: CompletionEntry[],
  preferredEntries: CompletionEntry[]
): CompletionEntry[] {
  if (bufferEntries.length === 0 || preferredEntries.length === 0) {
    return bufferEntries;
  }

  const preferredKeys = new Set(
    preferredEntries
      .filter((entry) => entry.source !== "buffer")
      .map(entry => entry.label)
  );

  return bufferEntries.filter(
    (entry) => !preferredKeys.has(entry.label)
  );
}

export function filterShadowedWorkspaceEntries(
  entries: CompletionEntry[],
  workspaceEntries: CompletionEntry[],
  preserveEntry?: (entry: CompletionEntry) => boolean
): CompletionEntry[] {
  if (entries.length === 0 || workspaceEntries.length === 0) {
    return entries;
  }

  const workspaceLabels = new Set(
    workspaceEntries.map(getCompletionDisplayKey)
  );
  const workspaceNames = new Set(workspaceEntries.map(entry => entry.label));

  return entries.filter((entry) => {
    if (preserveEntry?.(entry)) {
      return true;
    }
    if (entry.detail === "[workspace]" && workspaceNames.has(entry.label)) return false;
    return !workspaceLabels.has(getCompletionDisplayKey(entry));
  });
}

export function dedupeCompletionEntries(
  entries: CompletionEntry[]
): CompletionEntry[] {
  const seen = new Set<string>();
  const result: CompletionEntry[] = [];
  for (const entry of entries) {
    // Identical display text can offer different operations, such as inserting
    // an argument tag or its namesake variable. Preserve those choices and
    // edits targeting different ranges or package functions.
    const key = JSON.stringify([getCompletionDisplayKey(entry), entry.role,
      entry.insertText, entry.replaceStart, entry.replaceEnd, entry.packageName]);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(entry);
  }
  return result;
}

function getCompletionDisplayKey(entry: CompletionEntry): string {
  return JSON.stringify([
    entry.label,
    entry.detail ?? "",
    getCompletionDescription(entry),
  ]);
}

export function getCompletionDescription(entry: CompletionEntry): string {
  if (entry.source === "buffer") {
    return "";
  }
  const kindName = getCompletionKindName(entry.kind);
  return kindName || "";
}

function getCompletionKindName(kind?: vscode.CompletionItemKind): string {
  switch (kind) {
    case vscode.CompletionItemKind.Function:
      return "function";
    case vscode.CompletionItemKind.Method:
      return "method";
    case vscode.CompletionItemKind.Variable:
      return "variable";
    case vscode.CompletionItemKind.Field:
      return "field";
    case vscode.CompletionItemKind.Property:
      return "property";
    case vscode.CompletionItemKind.Module:
      return "module";
    case vscode.CompletionItemKind.Class:
      return "class";
    case vscode.CompletionItemKind.Interface:
      return "interface";
    case vscode.CompletionItemKind.Enum:
      return "enum";
    case vscode.CompletionItemKind.Constant:
      return "constant";
    case vscode.CompletionItemKind.Keyword:
      return "keyword";
    case vscode.CompletionItemKind.Operator:
      return "operator";
    case vscode.CompletionItemKind.Snippet:
      return "snippet";
    case vscode.CompletionItemKind.Value:
      return "value";
    case vscode.CompletionItemKind.Unit:
      return "unit";
    case vscode.CompletionItemKind.Text:
      return "text";
    default:
      return "";
  }
}

