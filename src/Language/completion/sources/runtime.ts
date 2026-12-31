import * as vscode from "vscode";
import type { CompletionContext, CompletionEntry, RuntimeMemberCompletionRequester } from "../types";
import type { RuntimeWorkspace, RuntimeBinding } from "../../../Runtime/backend/backendProtocol";
import { quoteRNameIfNeeded } from "../context/rText";
import { getFieldInsertText } from "../presentation/candidates";
import { parseRuntimeMemberQuery, snapshotBinding } from "../context/runtimeMembers";
import { allowsSymbolCompletions } from "../policy";

function isSessionFunction(item: RuntimeBinding): boolean {
  return item.type === "closure" || item.type === "builtin" || item.type === "special" ||
    /^\s*function\s*\(/.test(item.str || "");
}

export function isSessionFunctionCall(context: CompletionContext, data: RuntimeWorkspace | undefined): boolean {
  if (context.functionOperator || !context.functionName) return false;
  const item = snapshotBinding(data?.globalenv, parseRuntimeMemberQuery(context.functionName, "arguments"));
  return !!item && isSessionFunction(item);
}

export function getSessionCompletions(
  context: CompletionContext,
  data: RuntimeWorkspace | undefined
): CompletionEntry[] {
  if (!data || !data.globalenv) {
    return [];
  }

  if (!allowsSymbolCompletions(context)) {
    return [];
  }

  return Object.entries(data.globalenv).flatMap(([name, obj]) => {
    const isFunction = isSessionFunction(obj);
    if (context.pipe && !isFunction) return [];
    return [{
      label: name,
      insertText: quoteRNameIfNeeded(name) + (isFunction ? "()" : ""),
      kind: isFunction
        ? vscode.CompletionItemKind.Function
        : vscode.CompletionItemKind.Variable,
      detail: "session",
      source: "session" as const,
    }];
  });
}

// For member lookup, undefined permits source inference. A null result
// means live indexing rules or a safety check ruled out the selection.
async function selectedData(
  context: CompletionContext,
  data: RuntimeWorkspace | undefined,
  inspect: RuntimeMemberCompletionRequester | undefined
): Promise<{ object: string; columns?: CompletionContext["selectedColumns"] } | null | undefined> {
  const object = context.dataObjectName;
  if (!object) return;
  const receiver = parseRuntimeMemberQuery(object);
  if (!receiver) return;
  // Keep ordinary index-variable probes local to known globals. Grouping
  // within a data-mask call preserves that call's search-path scope.
  if (context.subscriptScope && data?.globalenv && !Object.hasOwn(data.globalenv, receiver.root)) return;
  if (context.columnSlice === undefined) return { object };
  const { path, explicit, drop, rowSelection } = context.columnSlice;
  const binding = snapshotBinding(data?.globalenv, receiver);
  // A lexical mask can read storage independently of a masked [ binding.
  // A class tag alone cannot establish row semantics after deserialization.
  if (binding && !drop && !context.objectName) {
    const classes = binding.class;
    if (binding.type === "list" && classes?.length === 2 &&
        classes[0] === "data.table" && classes[1] === "data.frame") {
      if (explicit) return;
      const columns = await Promise.resolve(inspect?.(object, "columns")).catch(() => undefined);
      if (columns?.status === "available" && columns.bracketKind === "data.table") return { object, columns };
      return;
    }
  } else {
    // The snapshot has no width. A one-column data frame drops to its
    // column on [i, ], while a data.table keeps its column scope.
    // Request both operators in one inspection so a masked final accessor
    // cannot borrow the row filter's columns.
    const target = rowSelection && context.operator === "$" ? "row-dollar" :
      rowSelection && context.bracketOperator === "[[" ? "row-double-bracket" : "[";
    const bracket = await Promise.resolve(inspect?.(object, target)).catch(() => undefined);
    if (bracket?.status === "suppressed") return null;
    if (bracket?.status !== "available") return;
    if (bracket.bracketKind === "data.table") return explicit ? null : { object, columns: bracket };
    if (context.subscriptScope) return;
    // Only a row-only selection preserves the inspected frame's names.
    if (rowSelection && (path !== object || bracket.bracketKind !== "data.frame")) return;
    // Erasing a row dimension for extraction requires verified frame
    // indexing. A custom [ method can change every column name.
    if (context.objectName && bracket.bracketKind !== "data.frame") return null;
    if (drop && bracket.bracketKind === "data.frame" &&
        (drop === "projected" || !bracket.multipleColumns)) return null;
    if (path === object) return { object, columns: bracket };
  }
  if (path) return { object: path };
}

// Resolve the selection once before bracket prefetch or member routing.
export async function resolveColumnReceiver(
  context: CompletionContext,
  data: RuntimeWorkspace | undefined,
  inspect: RuntimeMemberCompletionRequester | undefined,
  staticEnabled = false
): Promise<CompletionContext> {
  const selected = await selectedData(context, data, inspect);
  if (selected === null) return { ...context, suppressAutomatic: true };
  const original = context.columnSlice?.rowSelection;
  if (original && selected?.columns) {
    const { names, bracketKind } = selected.columns;
    return { ...context, columnSlice: undefined,
      selectedColumns: { status: "available", names, bracketKind } };
  }
  if (!selected || original) {
    // Let the language server see the full selection when live lookup
    // cannot supply it. Never substitute the parent object's columns.
    return { ...context, objectName: original, dataObjectName: undefined, columnSlice: undefined,
      staticFallback: staticEnabled, suppressAutomatic: !staticEnabled };
  }
  return { ...context, dataObjectName: selected.object, objectName: selected.object, columnSlice: undefined };
}

export async function getDataColumnCompletions(
  context: CompletionContext,
  data: RuntimeWorkspace | undefined,
  inspect: RuntimeMemberCompletionRequester | undefined
): Promise<CompletionEntry[]> {
  if (!inspect || !context.dataObjectName) return [];
  const selected = await selectedData(context, data, inspect);
  if (!selected) return [];
  const { object } = selected;
  let names = selected.columns?.names;
  if (!names) {
    const result = await Promise.resolve(inspect(object, "columns")).catch(() => undefined);
    if (result?.status !== "available") return [];
    // Ordinary index expressions resolve bare names in the caller.
    if (context.subscriptScope && result.bracketKind !== "data.table") return [];
    names = result.names;
  }

  return names.map((name) => ({
    label: name,
    insertText: getFieldInsertText(name, context),
    kind: vscode.CompletionItemKind.Field,
    detail: object,
    source: "session" as const,
  }));
}
