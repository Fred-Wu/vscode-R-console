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

// Request only the object already selected by the console's data-scope parser.
export async function getDataColumnCompletions(
  context: CompletionContext,
  data: RuntimeWorkspace | undefined,
  inspect: RuntimeMemberCompletionRequester | undefined
): Promise<CompletionEntry[]> {
  const object = context.dataObjectName;
  if (!object || !inspect) return [];
  const receiver = parseRuntimeMemberQuery(object);
  if (!receiver) return [];
  // A data-mask call can name a search-path object. For ordinary expression
  // typing (including index variables), keep probes local to known globals.
  if (context.kind === "default" && data?.globalenv && !Object.hasOwn(data.globalenv, receiver.root)) return [];
  const result = await Promise.resolve(inspect(object, "columns")).catch(() => undefined);
  if (result?.status !== "available") return [];

  return result.names.map((name) => ({
    label: name,
    insertText: getFieldInsertText(name, context),
    kind: vscode.CompletionItemKind.Field,
    detail: object,
    source: "session" as const,
  }));
}
