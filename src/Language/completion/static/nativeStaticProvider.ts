import type { CompletionResult, StaticCompletionOutcome, StaticCompletionRequest } from "../types";
import { getCompletionSyntax } from "../context/contextParser";
import { getCompletionContext, getStaticFallbackContext } from "../context/syntax";
import { allowsSymbolCompletions } from "../policy";
import { storedCompletionReceiver } from "./sourceReceiver";
import { parseRuntimeMemberQuery } from "../context/runtimeMembers";
import { backtickRName } from "../context/rText";
import { adaptNativeCompletionResult } from "../sources/nativeMetadata";
import { staticCompletionUnavailableReason, type CompletionSuppressionReason } from "../diagnostics/diagnostics";

/** Native projection payload, confined to the installed-provider adapter. */
export type NativeSourceBinding = { name: string; body?: string; opaqueReceiver?: boolean };

// Bind the exact live export ahead of the draft. A later lexical definition
// still wins, even if the live search path uses include.only or exclude.
export function packageSourceBinding(name: string, owner?: string): NativeSourceBinding | undefined {
  return owner && /^[A-Za-z][A-Za-z0-9.]*$/.test(owner)
    ? { name, body: `${backtickRName(owner)}::${backtickRName(name)}` } : undefined;
}

/** Compatibility boundary for the installed languageserver's single-source projection. */
export async function provideNativeStaticCompletion(
  completeNative: (binding?: NativeSourceBinding) => Promise<CompletionResult | undefined>,
  request: StaticCompletionRequest
): Promise<StaticCompletionOutcome> {
  const { bindings } = request;
  if (!bindings.isCurrent()) return { status: "pending", reason: "analysis-pending" };
  const { input, cursor } = request;
  const before = input.slice(0, cursor), line = before.split("\n").at(-1)!;
  const syntax = getCompletionSyntax(input, cursor);
  const runtime = getCompletionContext(line, line.length, before, input.slice(cursor), syntax);
  const context = getStaticFallbackContext(line, line.length, before, input.slice(cursor), runtime, syntax) ?? runtime;
  if (context?.rejectionReason || context?.suppressAutomatic) {
    return { status: "unresolved", reason: "unsupported-context" };
  }
  let sourceBinding: NativeSourceBinding | undefined;
  let bindingSuppression: CompletionSuppressionReason | undefined;
  const refusal = request.runtimeRefusal;
  const refused = refusal && parseRuntimeMemberQuery(refusal.expression);
  const exported = request.runtimePackage && parseRuntimeMemberQuery(request.runtimePackage.expression);
  if (exported) {
    sourceBinding = packageSourceBinding(exported.root, request.runtimePackage?.packageName);
  } else if (refused) {
    // If traversal stopped at an accessor, the root may still be a verified
    // export. Keep a refused root binding opaque without reading it again.
    const { root, steps } = refused;
    const identity = steps.length || refusal.reason === "unsafe-dispatch"
      ? await bindings.resolve({ name: root, lookup: "identity" }) : undefined;
    if (identity?.status === "package") sourceBinding = packageSourceBinding(root, identity.packageName);
    sourceBinding ??= { name: root, opaqueReceiver: true };
  } else if (context && !(context.kind === "argument" && context.functionName &&
      parseRuntimeMemberQuery(context.functionName, "arguments"))) {
    // Ordinary stored receivers already have a live inspection result.
    const stored = !context.staticFallback && (context.kind === "member" || context.kind === "bracket");
    const receiver = !stored && storedCompletionReceiver(context, input, cursor, syntax);
    if (receiver) {
      const result = await bindings.resolve({ name: receiver.name,
        lookup: receiver.target === "source" ? "function" : receiver.target === "source-value" ? "value" : "identity" });
      if (result.status === "suppressed") bindingSuppression = result.reason;
      if (result.status === "source" && receiver.target !== "binding") {
        sourceBinding = { name: receiver.name, body: result.source };
      } else if (result.status === "package") {
        if (receiver.target === "binding") sourceBinding = packageSourceBinding(receiver.name, result.packageName);
      } else if (result.status !== "missing" &&
          !(result.status === "not-callable" && receiver.target === "source")) {
        sourceBinding = { name: receiver.name, ...(receiver.target === "binding" ? { opaqueReceiver: true } : {}) };
      }
    }
  }
  if (!bindings.isCurrent()) return { status: "pending", reason: "analysis-pending" };
  const nativeResult = await completeNative(sourceBinding);
  if (!bindings.isCurrent()) return { status: "pending", reason: "analysis-pending" };
  if (!nativeResult) return { status: "pending", reason: "no-response" };
  const result = adaptNativeCompletionResult(nativeResult, context);
  if (bindingSuppression) result.rConsoleBindingSuppressionReason = bindingSuppression;
  let items = result.items;
  // Parameter inference can fail inside a valid argument expression. Retain
  // independent symbols after the native supplement has validated the reply.
  const expressionContext = context?.kind === "argument" && allowsSymbolCompletions(context);
  if (result.rConsoleArgumentsResolved === false && expressionContext) {
    items = items.filter(item => item.role === "symbol" || item.role === "scope");
    result.items = items;
  }
  const reason = staticCompletionUnavailableReason(result.rConsoleStaticUnavailableReason);
  // Native member diagnostics describe the receiver query. Package symbols,
  // call parameters and literal values have their own validated evidence.
  const receiverContext = context?.kind === "member" || context?.kind === "bracket";
  const failed = (result.rConsoleArgumentsResolved === false && !(expressionContext && items.length)) ||
    reason === "request-failed" || reason === "document-unavailable" ||
    (receiverContext && !items.length);
  if (reason && failed) return {
    status: reason === "analysis-pending" ? "pending" : "unresolved",
    reason,
    completion: result,
  };
  if (!receiverContext && result.rConsoleArgumentsResolved !== false) delete result.rConsoleStaticUnavailableReason;
  const authoritativeEmpty = !items.length && (result.rConsoleMemberResolved || result.rConsoleArgumentsExhausted);
  return { status: authoritativeEmpty ? "resolved-empty" : "resolved", completion: result };
}
