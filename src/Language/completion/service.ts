import * as vscode from "vscode";
import type { CompletionAnalysisMode, CompletionContext, CompletionEntry, CompletionEntries, CompletionProvider, StaticCompletionAccess, RuntimeMemberCompletionRequester, WorkspaceData } from "./types";
import { isSessionFunctionCall, getSessionCompletions, getDataColumnCompletions } from "./sources/runtime";
import { getConsoleBufferCompletions } from "./sources/buffer";
import { getLanguageServerCompletions } from "./sources/languageServer";
import { parseRuntimeMemberQuery } from "./context/runtimeMembers";
import type { MemberInspectionResult } from "../../Runtime/backend/backendProtocol";
import { workspaceStrings } from "../../Runtime/VSCR/workspaceMetadata";
import { bracketFieldMode, getFieldInsertText, filterCompletionEntries, filterShadowedBufferEntries, filterShadowedWorkspaceEntries, dedupeCompletionEntries, isGlobalSymbolContext, isArgumentCompletionEntry } from "./presentation/candidates";

export async function collectCompletionEntries(
  context: CompletionContext,
  doc: vscode.TextDocument | undefined,
  position: vscode.Position | undefined,
  sessionData: WorkspaceData | undefined,
  multilineBuffer: string[],
  recentConsoleEntries: string[] = [],
  completionProvider?: CompletionProvider,
  requestRuntimeMemberCompletions?: RuntimeMemberCompletionRequester,
  consoleInputText?: string,
  prefetchedBracketMembers?: Promise<MemberInspectionResult | undefined>,
  analysisMode?: CompletionAnalysisMode,
  staticAccess?: StaticCompletionAccess
): Promise<CompletionEntries> {
  if (context.rejectionReason || context.suppressAutomatic) return [];
  const sessionItems = getSessionCompletions(context, sessionData);
  const sessionArguments = context.kind === "argument" && isSessionFunctionCall(context, sessionData) &&
    !(doc && position && completionProvider?.getCallContext?.(doc, position)?.operator);
  const memberArguments = context.kind === "argument" &&
    (context.functionOperator === "$" || context.functionOperator === "@");
  // The bracket inspector starts independently of LSP startup. Its confirmed
  // receiver class is authoritative when sess workspace metadata is missing;
  // only await the bounded prefetched result on the final LSP-enriched pass.
  const prefetchedResult = context.kind === "bracket" && prefetchedBracketMembers
    ? await Promise.resolve(prefetchedBracketMembers).catch(() => undefined)
    : undefined;
  const runtimeBracketKind = context.kind === "bracket" && context.bracketOperator === "[" &&
    prefetchedResult?.status === "available" ? prefetchedResult.bracketKind ?? null :
    prefetchedResult?.status === "suppressed" ? null : undefined;
  const rawLspItemsRequest: ReturnType<typeof getLanguageServerCompletions> =
    !doc || !position
      ? Promise.resolve({ entries: [], isIncomplete: false })
      : getLanguageServerCompletions(
          context,
          doc,
          position,
          multilineBuffer,
          completionProvider,
          runtimeBracketKind,
          analysisMode, staticAccess
        );
  const bufferItems = getConsoleBufferCompletions(
    context,
    consoleInputText ?? doc?.getText() ?? "",
    recentConsoleEntries
  );
  // Quoted argument values accept only declared values. A live column probe
  // cannot contribute here and may wait on an unrelated busy R session.
  const includeColumns = context.kind !== "member" && !context.argumentValue?.quote;
  const cachedColumnItems = includeColumns ? getDataColumnCompletions(context, sessionData) : [];
  const runtimeQuery = context.objectName ? parseRuntimeMemberQuery(context.objectName) : undefined;
  const runtimeReceiver = runtimeQuery !== undefined;
  const rawLspResult = await rawLspItemsRequest;
  const runtimeOnly = rawLspResult.runtimeOnly === true;
  const nativeMembers = !runtimeOnly &&
    (rawLspResult.memberResolved || rawLspResult.entries.some(entry => entry.role === "member"));
  // Bracket requests can start native inspection while the language server
  // starts. Keep its parameter candidates, and avoid a second native probe.
  const shouldInspectRuntime = runtimeReceiver &&
    (context.kind === "member" || context.kind === "bracket") &&
    !nativeMembers;
  const runtimeRequested = prefetchedBracketMembers !== undefined ||
    (shouldInspectRuntime && requestRuntimeMemberCompletions !== undefined);
  const runtimeRequest = prefetchedBracketMembers ?? (shouldInspectRuntime
    ? requestRuntimeMemberCompletions?.(context.objectName!,
        context.kind === "bracket" ? context.bracketOperator ?? "[" : context.operator ?? "$")
    : undefined);
  const runtimeResult = await Promise.resolve(runtimeRequest).catch(() => undefined);
  // A definitive safety refusal must not be undone by cached receiver names
  // or package method suggestions. In particular, a masked accessor need not
  // accept the stored object's members or the installed method's arguments.
  // A confirmed absent root is authoritative for runtime candidates too.
  // Cached workspace names must not revive a binding missing from live R.
  if (runtimeResult?.status === "missing") return asCompletionEntries([], false);
  const runtimeSuppressed = runtimeResult?.status === "suppressed";
  if (runtimeSuppressed && context.kind === "member") return [];
  // An unavailable inspection is not a complete member list: later typing
  // must retry instead of refining a cached empty result forever.
  const retryableRuntime = runtimeRequested &&
    runtimeResult?.status !== "available" && !runtimeSuppressed;
  const live = runtimeResult?.status === "available" ? runtimeResult : undefined;
  const runtimeNames = live?.names ?? (runtimeSuppressed ? [] : undefined);
  const bracketKind = live?.bracketKind;
  const fieldMode = bracketFieldMode(context, bracketKind);
  const classMethod = !!live?.classes?.length && !!live.accessor;
  const runtimeMembers = runtimeNames === undefined ? undefined : fieldMode === undefined ? [] :
    runtimeNames.map((name, index) => {
      const callable = live?.kinds?.[index] === 1;
      const kind = callable ? (classMethod ? vscode.CompletionItemKind.Method : vscode.CompletionItemKind.Function)
        : live?.kinds?.[index] === 2 ? vscode.CompletionItemKind.Property
        : vscode.CompletionItemKind.Field;
      return {
        label: name,
        insertText: getFieldInsertText(name, context, fieldMode === "bare") +
          (callable && context.kind === "member" ? "()" : ""),
        kind,
        ...(live?.accessor === "@" && kind === vscode.CompletionItemKind.Field ? { slot: true } : {}),
        detail: context.objectName,
        source: "session" as const,
      };
    });
  // Package-specific symbols are not stored receiver columns, so their
  // presence must not suppress cached names when inspection is unavailable.
  const nativeFields = rawLspResult.entries.some(entry =>
    entry.role === "scope" && entry.kind === vscode.CompletionItemKind.Field && !entry.bracketSpecial);
  // A package-inferred exhaustion must not override an unresolved live member.
  if (context.argumentTags && rawLspResult.argumentsExhausted &&
      !(runtimeOnly && memberArguments && !rawLspResult.workspaceFunction)) {
    const empty = [] as CompletionEntries;
    if (memberArguments) empty.argumentsResolved = true;
    return empty;
  }
  const dataItems = runtimeMembers !== undefined && context.kind === "bracket" ? runtimeMembers :
    !includeColumns || nativeFields ||
    (context.kind === "bracket" && rawLspResult.memberResolved) ? [] : cachedColumnItems;
  if (context.kind === "member") {
    // S4 slots and custom .DollarNames metadata can expose members absent
    // from storage. Retain the published schema without calling its methods.
    // Ordinary storage still uses fresh native names, including empty lists.
    const metadata = runtimeQuery?.steps.length === 0
      ? sessionData?.globalenv?.[runtimeQuery.root] : undefined;
    const classes = workspaceStrings(metadata?.class);
    const ordinaryClass = !classes.length ||
      (classes.length === 1 && (classes[0] === metadata?.type || classes[0] === "data.frame")) ||
      (classes.length === 2 && classes[0] === "data.table" && classes[1] === "data.frame");
    const liveClasses = live?.classes;
    const sameClass = !liveClasses || (liveClasses.length === classes.length &&
      classes.every((name, index) => name === liveClasses[index]));
    const slotSchema = context.operator === "@" && (live?.accessor === undefined || live.accessor === "@");
    const namedSchema = context.operator === "$" && !ordinaryClass && live?.accessor !== "$";
    let cachedSchema: CompletionEntry[] | undefined;
    if (runtimeRequested && sameClass && sessionItems.length && (slotSchema || namedSchema)) {
      const byName = new Map(runtimeMembers?.map(member => [member.label, member]));
      cachedSchema = sessionItems.map(item => byName.get(item.label) ?? item);
      // A verified custom accessor may expose methods in addition to
      // published columns. Schema-only names remain non-callable.
      if (live?.accessor?.startsWith("$.")) cachedSchema.push(...(runtimeMembers ?? []));
    }
    const entries = cachedSchema ?? runtimeMembers ?? (nativeMembers || context.methodChain ? rawLspResult.entries : sessionItems);
    return asCompletionEntries(dedupeCompletionEntries(filterCompletionEntries(entries, context.prefix)),
      rawLspResult.isIncomplete || retryableRuntime, rawLspResult.staticUnavailableReason);
  }
  const unavailableSignature = rawLspResult.staticStatus !== "resolved" && (
    (runtimeOnly && memberArguments && !rawLspResult.workspaceFunction) ||
    (!rawLspResult.rConsoleLocalFunction && !rawLspResult.workspaceFunction &&
      (sessionArguments || (memberArguments && !rawLspResult.nativeArguments &&
        !rawLspResult.entries.some(entry => entry.role === "argument" && entry.detail !== "parameter"))))
  );
  const rawLspItems = unavailableSignature
    ? rawLspResult.entries.filter(entry => !isArgumentCompletionEntry(entry))
    : rawLspResult.entries;
  const lspItems =
    isGlobalSymbolContext(context)
      ? filterShadowedWorkspaceEntries(
          rawLspItems,
          sessionItems,
          context.kind === "argument" ? isArgumentCompletionEntry : undefined
        )
      : rawLspItems;
  const fallbackBufferItems = filterShadowedBufferEntries(bufferItems, [
    ...lspItems,
    ...sessionItems,
    ...dataItems,
  ]);

  if (context.kind === "bracket") {
    const columnFiltered = filterCompletionEntries(dataItems, context.prefix);
    // Guarded storage wins for receiver columns. Preserve unrelated installed
    // package symbols and indexing-method arguments, without resurrecting
    // fields inferred from unsubmitted source in runtime-only mode.
    const nativeLabels = new Set(runtimeMembers?.map(entry => entry.label) ?? []);
    const specialLabels = new Set(lspItems.filter(entry => entry.bracketSpecial).map(entry => entry.label));
    const bracketLspItems = lspItems.filter(entry =>
      // Independent index variables remain useful; method arguments and
      // package specials are tied to the unverified receiver/accessor.
      (!runtimeSuppressed || (!entry.bracketSpecial && !isArgumentCompletionEntry(entry))) &&
      (entry.bracketSpecial || !specialLabels.has(entry.label)) &&
      (runtimeMembers === undefined || (
        entry.role !== "member" &&
        !(entry.role === "scope" && entry.kind === vscode.CompletionItemKind.Field && !entry.bracketSpecial) &&
        (!nativeLabels.has(entry.label) || isArgumentCompletionEntry(entry))
      )));
    const lspFiltered = filterCompletionEntries(bracketLspItems, context.prefix);
    const sessionFiltered = filterCompletionEntries(sessionItems, context.prefix);
    const bufferFiltered = filterCompletionEntries(fallbackBufferItems, context.prefix);
    return asCompletionEntries(dedupeCompletionEntries([
      ...lspFiltered,
      ...columnFiltered,
      ...(!context.bracketQuote ? [...sessionFiltered, ...bufferFiltered] : []),
    ]), rawLspResult.isIncomplete || retryableRuntime, rawLspResult.staticUnavailableReason);
  }

  if (context.kind === "argument") {
    const lspFiltered = filterCompletionEntries(lspItems, context.prefix);
    const sessionFiltered = filterCompletionEntries(sessionItems, context.prefix);
    const columnFiltered = filterCompletionEntries(dataItems, context.prefix);
    const bufferFiltered = filterCompletionEntries(fallbackBufferItems, context.prefix);

    const entries = asCompletionEntries(dedupeCompletionEntries([
      ...(!context.argumentValue?.quote ? columnFiltered : []),
      ...lspFiltered,
      ...(!context.argumentValue?.quote ? [...sessionFiltered, ...bufferFiltered] : []),
    ]), rawLspResult.isIncomplete, rawLspResult.staticUnavailableReason);
    if (memberArguments) {
      entries.argumentsResolved = rawLspResult.argumentsResolved ?? (rawLspResult.rConsoleLocalFunction === true ||
        rawLspResult.workspaceFunction === true || rawLspItems.some(isArgumentCompletionEntry));
      entries.argumentSuppressionReason = rawLspResult.argumentSuppressionReason;
      if (!entries.argumentsResolved) {
        entries.staticUnavailableReason = rawLspResult.staticUnavailableReason ?? "method-arguments-unavailable";
        entries.isIncomplete = true;
      }
    }
    return entries;
  }

  const defaultColumnFiltered = filterCompletionEntries(dataItems, context.prefix);

  return asCompletionEntries(dedupeCompletionEntries(filterCompletionEntries(
    [
      ...defaultColumnFiltered,
      ...lspItems,
      ...sessionItems,
      ...fallbackBufferItems,
    ],
    context.prefix
  )), rawLspResult.isIncomplete, rawLspResult.staticUnavailableReason);
}

function asCompletionEntries(
  entries: CompletionEntry[],
  isIncomplete: boolean,
  reason?: CompletionEntries["staticUnavailableReason"]
): CompletionEntries {
  const result = entries as CompletionEntries;
  if (isIncomplete) {
    result.isIncomplete = true;
    if (reason) result.staticUnavailableReason = reason;
  }
  return result;
}


// Static fallback is an isolated source of receiver members. Do not merge
// unverified session names, global symbols, or buffered text after a native
// safety refusal; those could masquerade as members of an unsafe receiver.
export async function collectStaticFallbackEntries(
  context: CompletionContext,
  doc: vscode.TextDocument,
  position: vscode.Position,
  multilineBuffer: string[],
  completionProvider: CompletionProvider,
  staticAccess?: StaticCompletionAccess
): Promise<CompletionEntries> {
  if (context.suppressAutomatic || (context.kind !== "member" && context.kind !== "bracket" && context.kind !== "static")) {
    return [];
  }
  const result = await getLanguageServerCompletions(
    context, doc, position, multilineBuffer, completionProvider, undefined, "static", staticAccess
  );
  // Only a receiver-specific member has sufficiently strong provenance.
  // Lexical scope fields and indexing parameters are not verified receiver
  // members, even when they are labeled as fields by the language server.
  const memberItems = result.entries.filter(entry => context.kind === "static" || entry.role === "member");
  const entries = asCompletionEntries(
    dedupeCompletionEntries(filterCompletionEntries(memberItems, context.prefix)),
    result.isIncomplete
  );
  // An authoritative empty receiver is still a successful resolution. A
  // recognized but unresolved method must not be reported as inferred.
  entries.staticResolved = memberItems.length > 0 || !!(result.memberResolved && !result.staticUnavailableReason);
  if (!entries.staticResolved) {
    entries.staticUnavailableReason = result.staticUnavailableReason ?? "no-receiver-members";
    entries.staticSuppressionReason = result.bindingSuppressionReason;
    entries.isIncomplete = true;
  }
  return entries;
}
