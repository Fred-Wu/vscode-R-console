import * as vscode from "vscode";
import type { CompletionContext, CompletionEntry, WorkspaceData, GlobalEnvItem } from "../types";
import { getFieldInsertText, bracketFieldMode } from "../presentation/candidates";
import { quoteRNameIfNeeded } from "../context/rText";
import { allowsSymbolCompletions } from "../policy";
import { parseRuntimeMemberQuery } from "../context/runtimeMembers";
import type { MemberInspectionQuery } from "../../../Runtime/backend/backendProtocol";
import { workspaceFrameKind, workspaceStrings } from "../../../Runtime/VSCR/workspaceMetadata";

// Snapshot keys are R binding names. Only native inspection can resolve a
// selector path or verify the session locale for non-ASCII byte escapes.
export function cachedWorkspaceBinding(
  data: WorkspaceData | undefined, query: MemberInspectionQuery | undefined
): GlobalEnvItem | undefined {
  if (!data?.globalenv || data.stale || !query || query.steps.length || query.utf8ByteEscapes) return undefined;
  return Object.hasOwn(data.globalenv, query.root) ? data.globalenv[query.root] : undefined;
}

function isSessionFunction(item: GlobalEnvItem): boolean {
  return item.type === "closure" || item.type === "builtin" || item.type === "special" ||
    /^\s*function\s*\(/.test(item.str || "");
}

export function isSessionFunctionCall(context: CompletionContext, data: WorkspaceData | undefined): boolean {
  if (context.functionOperator || !context.functionName) return false;
  const item = cachedWorkspaceBinding(data, parseRuntimeMemberQuery(context.functionName, "arguments"));
  return !!item && isSessionFunction(item);
}

export function getSessionCompletions(
  context: CompletionContext,
  data: WorkspaceData | undefined,
  receiver: GlobalEnvItem | undefined
): CompletionEntry[] {
  if (!data || !data.globalenv) {
    return [];
  }

  if (context.kind === "member" && context.objectName) {
    if (!receiver) return [];
    const members = context.operator === "@"
      ? workspaceStrings(receiver.slots)
      : workspaceStrings(receiver.names);
    return members.map((name) => ({
      label: name,
      insertText: getFieldInsertText(name, context),
      kind: vscode.CompletionItemKind.Field,
      detail: context.objectName,
      source: "session",
    }));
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

export function getDataColumnCompletions(
  context: CompletionContext,
  data: WorkspaceData | undefined
): CompletionEntry[] {
  if (!context.dataObjectName) return [];
  const obj = cachedWorkspaceBinding(data, parseRuntimeMemberQuery(context.dataObjectName));
  if (!obj) return [];
  const classes = workspaceStrings(obj.class);
  // A snapshot records storage, but only live dispatch can establish that
  // a classed object's [[ accepts those keys, even for a data frame.
  if (context.bracketOperator === "[[" && classes.length) return [];
  const mode = bracketFieldMode(context, workspaceFrameKind(classes));
  if (mode === undefined) return [];
  const bare = context.kind === "bracket" ? mode === "bare" : classes.includes("data.table");
  const names = workspaceStrings(obj.names);
  if (names.length === 0) {
    return [];
  }

  return names.map((name) => ({
    label: name,
    insertText: getFieldInsertText(name, context, bare),
    kind: vscode.CompletionItemKind.Field,
    detail: context.dataObjectName,
    source: "session" as const,
  }));
}
