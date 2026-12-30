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

async function selectedData(
  context: CompletionContext,
  data: RuntimeWorkspace | undefined,
  inspect: RuntimeMemberCompletionRequester | undefined
): Promise<{ object: string; names?: string[] } | undefined> {
  const object = context.dataObjectName;
  if (!object) return;
  const receiver = parseRuntimeMemberQuery(object);
  if (!receiver) return;
  // Keep ordinary index-variable probes local to known globals. Grouping
  // within a data-mask call preserves that call's search-path scope.
  if (context.subscriptScope && data?.globalenv && !Object.hasOwn(data.globalenv, receiver.root)) return;
  if (context.columnSlice === undefined) return { object };
  const { path, explicit } = context.columnSlice;
  const binding = snapshotBinding(data?.globalenv, receiver);
  if (binding) {
    const classes = binding.class;
    if (binding.type === "list" && classes?.length === 2 &&
        classes[0] === "data.table" && classes[1] === "data.frame") return explicit ? undefined : { object };
  } else {
    // Nested objects and missing snapshots need live bracket semantics.
    // A data.table row filter also keeps the names from this response.
    const bracket = await Promise.resolve(inspect?.(object, "[")).catch(() => undefined);
    if (bracket?.status !== "available") return;
    if (bracket.bracketKind === "data.table") return explicit ? undefined : { object, names: bracket.names };
  }
  if (path) return { object: path };
}

// Resolve the pipe input once before bracket prefetch or member routing.
// Keep any element or field extraction written after the placeholder.
export async function resolvePipeReceiver(
  context: CompletionContext,
  data: RuntimeWorkspace | undefined,
  inspect: RuntimeMemberCompletionRequester | undefined
): Promise<CompletionContext> {
  const selected = await selectedData(context, data, inspect);
  if (!selected || !context.objectName || !context.dataObjectName) return { ...context, suppressAutomatic: true };
  const suffix = context.objectName.slice(context.dataObjectName.length);
  return { ...context, dataObjectName: selected.object, objectName: selected.object + suffix, columnSlice: undefined };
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
  let names = selected.names;
  if (!names) {
    const result = await Promise.resolve(inspect(object, "columns")).catch(() => undefined);
    if (result?.status !== "available") return [];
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
