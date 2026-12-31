import { pickCompletion } from "../completion/completionPicker";
import { refineCompletionEntries } from "../../Language/completion/presentation/refinement";
import { resolveColumnReceiver } from "../../Language/completion/sources/runtime";
import * as vscode from "vscode";
import {
  type CompletionEntries,
  type CompletionContext,
  type CompletionProvider,
  CompletionPickItem,
  type RuntimeMemberCompletionRequester,
  type RuntimeFunctionSourceRequester,
  type StaticCompletionAccess,
  type RuntimeFunctionArgumentsRequester,
  collectCompletionEntries,
  collectStaticFallbackEntries,
  getStaticCompletionContext,
  parseRuntimeMemberQuery,
  getCompletionContext,
  rankCompletionEntries,
  isCompletionPickItem,
  toCompletionQuickPickItems,
} from "../../Language/completion";
import { ConsoleLspClient } from "../../Language/consoleLspClient";
import { workspaceReceiver, verifiedWorkspaceSchema } from "../../Language/completion/static/workspaceMembers";
import { createGuardedBindingResolver } from "../../Language/completion/static/bindings";
import { clearCompletionDiagnosticsScope, logConsoleCompletionDecision, noteConsoleCompletionContext } from "../../Language/completion/diagnostics/outputChannel";
import { completionDecisionContext } from "../../Language/completion/diagnostics/diagnostics";
import { VirtualRDocument } from "../../Language/consoleLspClient/virtualRDocument";
import type { MemberInspectionResult, RuntimeWorkspace } from "../../Runtime/backend/backendProtocol";

export type InputSnapshot = {
  text: string;
  currentLine: string;
  cursorCol: number;
  cursorRow: number;
  lines: string[];
  textBeforeCursor: string;
};

type LangOptions = {
  extensionPath: string;
  rPath: string;
  env: NodeJS.ProcessEnv;
  cwd?: string;
  getRecentSessionEntries?: () => string[];
  onPackagesChanged?: () => void;
  getStaticAnalysisEnabled?: () => boolean;
  requestRuntimeMemberCompletions?: RuntimeMemberCompletionRequester;
  requestRuntimeFunctionSource?: RuntimeFunctionSourceRequester;
  requestRuntimeFunctionArguments?: RuntimeFunctionArgumentsRequester;
};

type AutocompleteRequest = {
  input: InputSnapshot;
  getCurrentInput: () => InputSnapshot;
  force?: boolean;
  applyCompletion: (selection: CompletionPickItem) => void;
  onInlineEntries?: (items: import("../../Language/completion").CompletionQuickPickItem[]) => void;
};

type ConsoleSessionState = {
  attachedPackages: string[];
};

export class RTermLang {
  private completionRequestId = 0;
  private lastStaticAnalysisEnabled: boolean | undefined;
  private inlineCache: { input: InputSnapshot; context: CompletionContext; entries: CompletionEntries } | undefined;
  private completionDocument: VirtualRDocument | undefined;
  private readonly completionDocumentId = `${process.pid}-${Date.now()}-${Math.random()
    .toString(36)
    .slice(2)}`;
  private consoleLsp: ConsoleLspClient | undefined;
  private sessionState: ConsoleSessionState | undefined;
  private runtimeLibraryPaths: string[] | undefined;
  private runtimeBusy = false;
  private runtimeWorkspace?: RuntimeWorkspace;
  private workspaceRequest?: Promise<void>;
  private silentCompletionRequest: Promise<void> | undefined;
  private disposed = false;
  private disposePromise: Promise<void> | undefined;
  private completionPickerAbort: AbortController | undefined;
  private bindingAbort: AbortController | undefined;

  constructor(private readonly options: LangOptions) {}

  get completionDiagnosticsScope(): string { return this.completionDocumentId; }

  // A native bracket lookup is independent of the language server. Start it
  // immediately, but keep LSP active for method arguments such as DT[, keyby.
  // Static-analysis mode continues to let source inference take precedence.
  private prefetchBracketMembers(context: CompletionContext): Promise<MemberInspectionResult | undefined> | undefined {
    const receiver = context.objectName;
    if (context.kind !== "bracket" || context.staticFallback || !receiver || !parseRuntimeMemberQuery(receiver)) return undefined;
    if (context.selectedColumns) return Promise.resolve(context.selectedColumns);
    const requester = this.options.requestRuntimeMemberCompletions;
    if (!requester) return undefined;
    try {
      return Promise.resolve(requester(receiver, context.bracketOperator ?? "["))
        .catch(() => undefined);
    } catch {
      return undefined;
    }
  }

  async start(): Promise<void> {
    const completionProvider = await this.getCompletionProvider();
    if (!completionProvider) {
      return;
    }
    const document = await this.getOrOpenCompletionDocument("");
    if (document && this.consoleLsp === completionProvider) {
      this.requestSilentCompletion(document, completionProvider);
    }
  }

  async handleAutocomplete({
    input,
    getCurrentInput,
    force = false,
    applyCompletion,
    onInlineEntries,
  }: AutocompleteRequest): Promise<void> {
    if (this.disposed) {
      return;
    }
    const staticEnabled = this.options.getStaticAnalysisEnabled?.() === true;
    if (this.lastStaticAnalysisEnabled !== undefined &&
        this.lastStaticAnalysisEnabled !== staticEnabled) this.cancelCompletion();
    this.lastStaticAnalysisEnabled = staticEnabled;
    this.bindingAbort?.abort();
    let requestBindings = new AbortController();
    this.bindingAbort = requestBindings;
    const bindingSignal = requestBindings.signal;
    const requestId = ++this.completionRequestId;
    let context = (staticEnabled ? getStaticCompletionContext : getCompletionContext)(
      input.currentLine,
      input.cursorCol,
      input.textBeforeCursor,
      input.text.slice(input.textBeforeCursor.length)
    );
    context ??= (force
      ? {
          kind: "default" as const,
          prefix: "",
          replaceStart: input.cursorCol,
          snapshotInput: input.currentLine,
          snapshotCursor: input.cursorCol,
        }
      : undefined);
    noteConsoleCompletionContext(completionDecisionContext(input.textBeforeCursor, context), this.completionDocumentId);
    if (context?.rejectionReason) {
      logConsoleCompletionDecision(staticEnabled
        ? { kind: "StaticUnavailable", reason: "unsupported-context" }
        : { kind: "Rejected", reason: context.rejectionReason },
        completionDecisionContext(input.textBeforeCursor, context), this.completionDocumentId);
      onInlineEntries?.([]);
      return;
    }
    if (!context || context.suppressAutomatic) {
      onInlineEntries?.([]);
      return;
    }

    {
      // A main-prompt inspection is shared by every completion at this prompt.
      // Wait for it before submitting another request to the same native queue.
      if (this.workspaceRequest) {
        await this.workspaceRequest;
        if (!this.isCurrentCompletionRequest(requestId)) return;
      }
      if (context.objectName && context.columnSlice !== undefined) {
        context = await resolveColumnReceiver(context, this.runtimeWorkspace, this.options.requestRuntimeMemberCompletions, staticEnabled);
        if (!this.isCurrentCompletionRequest(requestId)) return;
        if (context.suppressAutomatic) {
          onInlineEntries?.([]);
          return;
        }
      }
      const latestInput = getCurrentInput();
      if (
        latestInput.text !== input.text || latestInput.cursorRow !== input.cursorRow ||
        latestInput.currentLine !== context.snapshotInput ||
        latestInput.cursorCol !== context.snapshotCursor
      ) {
        return;
      }

      const recentEntries = this.options.getRecentSessionEntries?.() ?? [];

      let completionProvider: CompletionProvider | undefined;
      // Runtime-only member inspection is owned by the guarded native backend.
      // Do not make it wait for the separate language server to start or reply.
      const runtimeMember = context.kind === "member" && !context.staticFallback &&
        this.options.requestRuntimeMemberCompletions !== undefined &&
        (!staticEnabled || !!(context.objectName && parseRuntimeMemberQuery(context.objectName)));
      const query = staticEnabled && runtimeMember && context.operator === "$" && context.objectName
        ? parseRuntimeMemberQuery(context.objectName) : undefined;
      const stageLiveMember = query && !query.utf8ByteEscapes;
      const prefetchedBracketMembers = this.prefetchBracketMembers(context);
      // Publish guarded bracket names as soon as they arrive. Do not hold
      // columns hostage to a slow or restarting language server; its method
      // parameters can enrich the same suggestions afterward.
      const stagedBracketEntries = prefetchedBracketMembers?.then(result =>
        staticEnabled && (result?.status === "suppressed" || result?.status === "missing" || result?.status === "package")
          ? undefined : collectCompletionEntries(
          context, undefined, undefined,
          this.runtimeWorkspace,
          latestInput.lines.slice(0, latestInput.cursorRow),
          recentEntries, undefined, undefined, latestInput.text,
          Promise.resolve(result)
        )
      );
      // If package indexing is slow, keep verified live names usable in both
      // frontends. A warm lookup publishes the final method edits in one pass.
      let stageMember: ((items?: CompletionEntries) => void) | undefined;
      const stagedRuntimeEntries = stagedBracketEntries ?? (stageLiveMember
        ? new Promise<CompletionEntries | undefined>(resolve => { stageMember = resolve; }) : undefined);
      const documentRequest = runtimeMember
        ? Promise.resolve(undefined) : this.getOrOpenCompletionDocument(latestInput.text);
      const fullEntriesPromise = (async () => {
        completionProvider = runtimeMember ? undefined : await this.getCompletionProvider(!staticEnabled);
        if (!this.isCurrentCompletionRequest(requestId)) {
          return undefined;
        }

        const document = await documentRequest;
        if (!this.isCurrentCompletionRequest(requestId)) {
          return undefined;
        }
        const position = new vscode.Position(
          latestInput.cursorRow,
          context.snapshotCursor
        );
        const linesBefore = latestInput.lines.slice(0, latestInput.cursorRow);
        const sessionData = this.runtimeWorkspace;
        return await this.collectRoutedEntries(
          context, document, position, sessionData, linesBefore, recentEntries,
          completionProvider, latestInput.text, prefetchedBracketMembers, requestId, true, bindingSignal, stageMember
        );
      })().finally(() => stageMember?.());
      // Argument candidates must await LSP parameters; early session-only
      // results would select an unrelated runtime variable.
      const stagedEntries = context.kind === "default"
        ? await collectCompletionEntries(
            context,
            undefined,
            undefined,
            this.runtimeWorkspace,
            [],
            [],
            undefined,
            undefined,
            latestInput.text
          )
        // Tab waits for the first usable list, leaving the picker closed
        // if both live inspection and static inference have no candidates.
        : stageMember && !force && !onInlineEntries ? await stagedRuntimeEntries : undefined;
      if (!this.isCurrentCompletionRequest(requestId)) {
        return;
      }

      const opensBeforeFullResults = (force && !onInlineEntries && context.kind !== "argument") ||
        !!stagedEntries?.length || !!stagedBracketEntries || !!(stageMember && onInlineEntries);
      const entries = stagedEntries?.length
        ? stagedEntries
        : opensBeforeFullResults
        ? []
        : await fullEntriesPromise;
      if (!this.isCurrentCompletionRequest(requestId)) {
        return;
      }

      if (!entries || entries.length === 0) {
        // Tab may open an empty picker while bracket inspection is pending.
        // Its staged columns and LSP method arguments populate it afterward.
        if (!force && !onInlineEntries && !opensBeforeFullResults) {
          return;
        }
      }
      const initialEntries = entries ?? [];

      if (onInlineEntries) {
        let publishedPhase = -1;
        const publish = (results: CompletionEntries, phase: number): void => {
          if (phase < publishedPhase || !this.isCurrentCompletionRequest(requestId)) return;
          const current = getCurrentInput();
          if (current.text !== latestInput.text || current.cursorRow !== latestInput.cursorRow ||
              current.cursorCol !== context.snapshotCursor) return;
          publishedPhase = phase;
          this.inlineCache = { input: latestInput, context, entries: results };
          onInlineEntries(toCompletionQuickPickItems(rankCompletionEntries(results, context.prefix, context), context));
        };
        if (initialEntries.length || !opensBeforeFullResults) publish(initialEntries, 0);
        void stagedRuntimeEntries?.then(results => {
          if (results) publish(results, 1);
        }).catch(() => undefined);
        if (stageMember) {
          const results = await fullEntriesPromise;
          if (results) publish(results, 2);
        } else if (opensBeforeFullResults) {
          void fullEntriesPromise.then(results => {
            if (results) publish(results, 2);
          }).catch(() => undefined);
        }
        return;
      }

      this.completionPickerAbort?.abort();
      const pickerAbort = new AbortController();
      this.completionPickerAbort = pickerAbort;
      const selection = await pickCompletion({
        context, latestInput, initialEntries,
        signal: pickerAbort.signal,
        stagedEntries: stagedRuntimeEntries,
        delayedEntries: opensBeforeFullResults ? fullEntriesPromise : undefined,
        force, isCurrent: () => this.isCurrentCompletionRequest(requestId),
        cancelPending: () => requestBindings.abort(),
        collect: async (nextContext, nextInputText, lines, cursorCol, onStagedEntries) => {
          if (!this.isCurrentCompletionRequest(requestId)) return undefined;
          requestBindings.abort();
          requestBindings = new AbortController();
          this.bindingAbort = requestBindings;
          const refinementSignal = requestBindings.signal;
          if (staticEnabled) {
            nextContext = getStaticCompletionContext(lines[latestInput.cursorRow], cursorCol,
              [...lines.slice(0, latestInput.cursorRow),
                lines[latestInput.cursorRow].slice(0, cursorCol)].join("\n"),
              nextInputText.slice([...lines.slice(0, latestInput.cursorRow),
                lines[latestInput.cursorRow].slice(0, cursorCol)].join("\n").length));
          }
          if (nextContext.rejectionReason) return [];
          if (nextContext.objectName && nextContext.columnSlice !== undefined) {
            nextContext = await resolveColumnReceiver(nextContext, this.runtimeWorkspace, this.options.requestRuntimeMemberCompletions, staticEnabled);
            if (refinementSignal.aborted || !this.isCurrentCompletionRequest(requestId)) return;
            if (nextContext.suppressAutomatic) return [];
          }
          const nextRuntimeMember = nextContext.kind === "member" && !nextContext.staticFallback &&
            this.options.requestRuntimeMemberCompletions !== undefined &&
            (!staticEnabled || !!(nextContext.objectName && parseRuntimeMemberQuery(nextContext.objectName)));
          const nextBracketMembers = this.prefetchBracketMembers(nextContext);
          // Refinements need the same early native results as the initial
          // picker. The picker guards these against newer queries and the
          // final LSP merge, and rebases edits to the actual console input.
          void nextBracketMembers?.then(result => staticEnabled &&
            (result?.status === "suppressed" || result?.status === "missing" || result?.status === "package")
            ? undefined : collectCompletionEntries(
            nextContext, undefined, undefined, this.runtimeWorkspace,
            lines.slice(0, latestInput.cursorRow), recentEntries, undefined, undefined,
            nextInputText, Promise.resolve(result)
          )).then(entries => { if (entries) onStagedEntries(entries); }).catch(() => undefined);
          const nextDocumentRequest = nextRuntimeMember
            ? Promise.resolve(undefined) : this.getOrOpenCompletionDocument(nextInputText);
          if (!completionProvider && !nextRuntimeMember) {
            completionProvider = await this.getCompletionProvider(!staticEnabled);
          }
          const nextDocument = await nextDocumentRequest;
          if (refinementSignal.aborted || !this.isCurrentCompletionRequest(requestId)) {
            return;
          }
          const refinedSessionData = this.runtimeWorkspace;
          return await this.collectRoutedEntries(
            nextContext, nextDocument, new vscode.Position(latestInput.cursorRow, cursorCol),
            refinedSessionData, lines.slice(0, latestInput.cursorRow),
            recentEntries, completionProvider, nextInputText, nextBracketMembers,
            requestId, false, refinementSignal, onStagedEntries
          );
        },
      }).finally(() => {
        // Each picker owns its initial and refined requests. Closing an older
        // picker must leave a newer completion's controller intact.
        requestBindings.abort();
        if (this.bindingAbort === requestBindings) {
          this.bindingAbort = undefined;
        }
        if (this.completionPickerAbort === pickerAbort) this.completionPickerAbort = undefined;
      });

      if (!isCompletionPickItem(selection)) {
        return;
      }
      if (!this.isCurrentCompletionRequest(requestId)) {
        return;
      }

      const currentInput = getCurrentInput();
      if (
        currentInput.text !== latestInput.text || currentInput.cursorRow !== latestInput.cursorRow ||
        currentInput.currentLine !== selection.snapshotInput ||
        currentInput.cursorCol !== selection.snapshotCursor
      ) {
        return;
      }

      applyCompletion(selection);
    }
  }

  /**
   * Native inspection owns live names. Static metadata can enrich published
   * virtual members when the backend verifies the class and accessor owner.
   */
  private async collectRoutedEntries(
    context: CompletionContext,
    document: vscode.TextDocument | undefined,
    position: vscode.Position,
    sessionData: RuntimeWorkspace | undefined,
    linesBefore: string[],
    recentEntries: string[],
    provider: CompletionProvider | undefined,
    inputText: string,
    bracketInspection: Promise<MemberInspectionResult | undefined> | undefined,
    requestId: number,
    logOutcome = true,
    signal?: AbortSignal,
    stage?: (items: CompletionEntries) => void
  ): Promise<CompletionEntries | undefined> {
    const staticEnabled = this.options.getStaticAnalysisEnabled?.() === true;
    const isCurrent = () => !signal?.aborted && this.isCurrentCompletionRequest(requestId);
    if (!isCurrent()) return undefined;
    if (context.kind === "member" && context.selectedColumns) {
      return collectCompletionEntries(context, undefined, undefined, sessionData, linesBefore);
    }
    const cursor = linesBefore.reduce((offset, line) => offset + line.length + 1, position.character);
    const diagnosticContext = () => completionDecisionContext(inputText.slice(0, cursor), context);
    const access: StaticCompletionAccess = { bindings: createGuardedBindingResolver(
      this.options.requestRuntimeFunctionSource, {
        signal,
        isCurrent,
      }) };
    const requester = this.options.requestRuntimeMemberCompletions;
    let receiver = staticEnabled && requester
      ? workspaceReceiver(context, inputText, cursor, sessionData) : undefined;
    // Grouping removed from the stored path is outside both native selector
    // validation and the inferred suffix. Verify it before using that path.
    if (receiver?.groupedPath) {
      const operator = await access.bindings.resolve({ name: "(", lookup: "function-identity" });
      if (!isCurrent()) return undefined;
      if (operator.status !== "package" || operator.packageName !== "base") receiver = undefined;
    }
    const inspected = receiver && requester
      ? await Promise.resolve(requester(receiver.expression, "dollar-class")).catch(() => undefined)
      : undefined;
    if (!isCurrent()) return undefined;
    if (receiver) access.runtimeSchema = verifiedWorkspaceSchema(receiver, inspected);
    const fallback = async (inspection?: Extract<MemberInspectionResult,
      { status: "missing" | "package" | "suppressed" }>): Promise<CompletionEntries | undefined> => {
      const runtimeReason = inspection?.status === "suppressed" ? inspection.reason : undefined;
      const packageName = inspection?.status === "package" ? inspection.packageName : undefined;
      const logUnresolved = access.runtimeSchema?.kind !== "member" && (!inspection || inspection.status === "suppressed");
      const lsp = provider ?? await this.getCompletionProvider(false);
      if (!isCurrent()) return undefined;
      const doc = document ?? await this.getOrOpenCompletionDocument(inputText);
      if (!isCurrent()) return undefined;
      if (!doc || !lsp) {
        if (logOutcome && logUnresolved) {
          logConsoleCompletionDecision({ kind: "StaticUnavailable",
            reason: !lsp ? "provider-unavailable" : "document-unavailable", runtimeReason },
            diagnosticContext(), this.completionDocumentId);
        }
        // A missing language server or document is not an authoritative empty
        // result. Keep inline completion retryable after the provider recovers.
        const pending = [] as CompletionEntries;
        pending.isIncomplete = true;
        pending.staticUnavailableReason = !lsp ? "provider-unavailable" : "document-unavailable";
        return pending;
      }
      const staticAccess: StaticCompletionAccess = { ...access,
        ...(packageName && context.objectName ? { runtimePackage: { expression: context.objectName, packageName } } : {}),
        ...(runtimeReason && context.objectName ? { runtimeRefusal: { expression: context.objectName, reason: runtimeReason } } : {}) };
      const entries = await collectStaticFallbackEntries(context, doc, position, linesBefore, lsp, staticAccess);
      // Generic providers can decline ordinary literals and comments. That is
      // an expected empty typing result; service and safety failures still log.
      const unsupported = context.kind === "static" && entries.staticUnavailableReason === "unsupported-context";
      if (isCurrent() && logOutcome && !unsupported && access.runtimeSchema?.kind !== "member" &&
          (entries.staticResolved || logUnresolved)) {
        logConsoleCompletionDecision(entries.staticResolved ? { kind: "StaticInferred" } : {
          kind: "StaticUnavailable", reason: entries.staticUnavailableReason,
          runtimeReason: runtimeReason ?? entries.staticSuppressionReason,
        }, diagnosticContext(), this.completionDocumentId);
      }
      return isCurrent() ? entries : undefined;
    };

    if (context.staticFallback) return staticEnabled ? fallback() : [];
    // A cached workspace snapshot may be stale or unavailable. Only the
    // native inspector's explicit missing-root status authorizes source
    // inference for an unsubmitted definition; available([]) stays live.
    if (staticEnabled && context.kind === "member" && requester &&
        context.objectName && parseRuntimeMemberQuery(context.objectName)) {
      const result = receiver?.kind === "member" ? inspected :
        await Promise.resolve(requester(context.objectName, context.operator ?? "$")).catch(() => undefined);
      if (!isCurrent()) return undefined;
      if (result?.status === "suppressed" || result?.status === "missing" || result?.status === "package") {
        return fallback(result);
      }
      const entries = await collectCompletionEntries(context, undefined, undefined, sessionData,
        linesBefore, recentEntries, undefined, () => Promise.resolve(result), inputText);
      const schema = access.runtimeSchema;
      if (!schema || !isCurrent()) return entries;
      const timer = stage && entries.length > 0 ? setTimeout(() => {
        if (isCurrent()) stage(Object.assign([...entries], { isIncomplete: true }));
      }, 150) : undefined;
      const inferred = await fallback().finally(() => clearTimeout(timer));
      if (!isCurrent()) return undefined;
      if (inferred?.isIncomplete) entries.isIncomplete = true;
      const methods = inferred?.filter(item => item.kind === vscode.CompletionItemKind.Method) ?? [];
      const stored = new Set(schema.storedNames);
      entries.push(...methods.filter(item => !stored.has(item.label)));
      return entries;
    }
    if (staticEnabled && context.kind === "bracket" && bracketInspection) {
      const result = await bracketInspection.catch(() => undefined);
      if (!isCurrent()) return undefined;
      if (result?.status === "suppressed" || result?.status === "missing" || result?.status === "package") {
        return fallback(result);
      }
      bracketInspection = Promise.resolve(result);
    }
    if (!isCurrent()) return undefined;
    const entries = await collectCompletionEntries(context, document, document ? position : undefined,
      sessionData, linesBefore, recentEntries, provider, requester, inputText,
      bracketInspection, staticEnabled && context.kind === "bracket" && bracketInspection
        ? "runtime" : staticEnabled ? "static" : "runtime", staticEnabled ? access : undefined);
    if (!isCurrent()) return undefined;
    if (logOutcome && context.kind === "argument" && context.argumentTags &&
        (context.functionOperator === "$" || context.functionOperator === "@") &&
        entries.argumentsResolved === false && !entries.length) {
      const decision = staticEnabled ? { kind: "StaticUnavailable" as const,
        reason: entries.staticUnavailableReason, runtimeReason: entries.argumentSuppressionReason }
        : entries.argumentSuppressionReason ? { kind: "Suppressed" as const, reason: entries.argumentSuppressionReason }
        : { kind: "ArgumentsUnavailable" as const };
      logConsoleCompletionDecision(decision, diagnosticContext(), this.completionDocumentId);
    }
    return entries;
  }

  /** Reuse candidates only for a refinement of the same replacement span.
   * Rebuild edit snapshots before exposing them: an old LSP edit must never be
   * accepted against a different line, suffix, object, or multiline context. */
  refineInlineCompletion(input: InputSnapshot, context?: CompletionContext): import("../../Language/completion").CompletionQuickPickItem[] | undefined {
    if (this.lastStaticAnalysisEnabled !== undefined &&
        this.lastStaticAnalysisEnabled !== (this.options.getStaticAnalysisEnabled?.() === true)) {
      this.cancelCompletion();
      return undefined;
    }
    this.bindingAbort?.abort();
    this.completionRequestId++;
    const cached = this.inlineCache;
    if (!cached) return undefined;
    if (this.options.getStaticAnalysisEnabled?.() === true) {
      context = getStaticCompletionContext(input.currentLine, input.cursorCol,
        input.textBeforeCursor, input.text.slice(input.textBeforeCursor.length), context);
    } else {
      context ??= getCompletionContext(input.currentLine, input.cursorCol, input.textBeforeCursor,
        input.text.slice(input.textBeforeCursor.length));
    }
    if (!context) return undefined;
    const safeEntries = refineCompletionEntries(cached, input, context);
    if (!safeEntries) return undefined;
    return toCompletionQuickPickItems(rankCompletionEntries(safeEntries, context.prefix, context), context);
  }

  /** True only after a successful, complete cache refinement in the same
   * member context. Partial results and edits discarded during refinement
   * require a provider refresh. */
  hasCompleteInlineMemberCache(): boolean {
    const cache = this.inlineCache;
    return cache?.context.kind === "member" && cache.entries.isIncomplete !== true &&
      cache.entries.every(entry => entry.replaceStart === undefined ||
        entry.replaceStart === cache.context.replaceStart);
  }

  cancelCompletion(): void {
    this.bindingAbort?.abort();
    this.completionRequestId++;
    this.inlineCache = undefined;
    this.completionPickerAbort?.abort();
    this.completionPickerAbort = undefined;
  }

  dispose(): Promise<void> {
    if (this.disposePromise) {
      return this.disposePromise;
    }

    this.disposed = true;
    this.workspaceRequest = undefined;
    clearCompletionDiagnosticsScope(this.completionDocumentId);
    this.cancelCompletion();
    const lsp = this.consoleLsp;
    this.consoleLsp = undefined;
    this.completionDocument = undefined;
    this.sessionState = undefined;

    this.disposePromise = lsp ? lsp.dispose() : Promise.resolve();
    return this.disposePromise;
  }

  clearSessionState(): void {
    this.cancelCompletion();
    this.workspaceRequest = undefined;
    this.runtimeWorkspace = undefined;
    this.updateRuntimeBusy(false);
    this.sessionState = { attachedPackages: [] };
    this.runtimeLibraryPaths = undefined;
    this.consoleLsp?.resetRuntimeLibraryPaths?.();
    this.consoleLsp?.invalidateRuntimeCompletion?.();
    void this.consoleLsp?.syncSessionState(this.sessionState).catch(() => undefined);
    this.consoleLsp?.updateInput("");
  }

  updateInput(input: string): void {
    this.consoleLsp?.updateInput(input);
  }

  updateLibraryPaths(paths: string[]): void {
    if (this.disposed || this.arraysEqual(paths, this.runtimeLibraryPaths ?? [])) return;
    this.runtimeLibraryPaths = [...paths];
    this.inlineCache = undefined;
    this.cancelCompletion();
    this.consoleLsp?.updateRuntimeLibraryPaths(paths);
  }

  updateRuntimeBusy(busy: boolean): void {
    if (busy) {
      this.workspaceRequest = undefined;
      this.runtimeWorkspace = undefined;
    }
    if (this.disposed || this.runtimeBusy === busy) return;
    this.runtimeBusy = busy;
    this.consoleLsp?.setRuntimeBusy(busy);
  }

  refreshWorkspace(): void {
    if (this.disposed) return;
    this.workspaceRequest = undefined;
    this.runtimeWorkspace = undefined;
    this.inlineCache = undefined;
    this.consoleLsp?.invalidateRuntimeCompletion?.();
    const inspection = !this.runtimeBusy &&
      this.options.requestRuntimeMemberCompletions?.(".GlobalEnv", "workspace");
    if (!inspection) return;
    const request = inspection.catch(() => undefined).then(result => {
      if (this.workspaceRequest !== request) return;
      this.workspaceRequest = undefined;
      if (result?.status !== "workspace") return;
      this.updateSessionData(result.workspace);
    });
    this.workspaceRequest = request;
  }

  recordCompletion(input: string, start: number, selection: CompletionPickItem): void {
    this.consoleLsp?.recordCompletion(input, start, selection);
  }

  async refreshCompletionContextDocument(inputText: string): Promise<void> {
    this.updateInput(inputText);
    if (this.disposed || !this.completionDocument) {
      return;
    }
    try {
      const document = await this.getOrOpenCompletionDocument(inputText);
      if (document) {
        await this.consoleLsp?.prepareDocument(document);
      }
    } catch {
    }
  }

  updateSessionData(data: RuntimeWorkspace): boolean {
    if (this.disposed) return false;
    this.runtimeWorkspace = data;
    const nextState = {
      attachedPackages: data.search.filter(value => value.startsWith("package:")).map(value => value.slice(8)),
    };
    const changed = !this.sessionState ||
      !this.arraysEqual(nextState.attachedPackages, this.sessionState.attachedPackages);
    if (changed) {
      this.inlineCache = undefined;
      this.sessionState = nextState;
      void this.consoleLsp?.syncSessionState(nextState).catch(() => undefined);
    }
    return changed;
  }

  private getOrUpdateCompletionDocument(
    content: string
  ): VirtualRDocument {
    if (this.completionDocument) {
      this.completionDocument.update(content);
      return this.completionDocument;
    }

    this.completionDocument = new VirtualRDocument(
      this.completionDocumentId,
      content
    );
    return this.completionDocument;
  }

  private async getOrOpenCompletionDocument(
    content: string
  ): Promise<vscode.TextDocument | undefined> {
    if (this.disposed) {
      return undefined;
    }
    try {
      return this.getOrUpdateCompletionDocument(
        content
      ) as unknown as vscode.TextDocument;
    } catch {
      return undefined;
    }
  }

  private isCurrentCompletionRequest(requestId: number): boolean {
    return requestId === this.completionRequestId &&
      this.lastStaticAnalysisEnabled === (this.options.getStaticAnalysisEnabled?.() === true);
  }

  private requestSilentCompletion(
    document: vscode.TextDocument,
    completionProvider: CompletionProvider
  ): void {
    if (this.silentCompletionRequest) {
      return;
    }

    this.silentCompletionRequest = (async () => {
      try {
        const position = document.positionAt(document.getText().length);
        await completionProvider.provideCompletionItems?.(document, position);
      } catch {
      } finally {
        this.silentCompletionRequest = undefined;
      }
    })();
  }

  private async getCompletionProvider(waitForReady = true): Promise<ConsoleLspClient | undefined> {
    if (this.disposed) {
      return undefined;
    }

    let lsp = this.consoleLsp;
    if (!lsp) {
      lsp = new ConsoleLspClient({
        consoleId: this.completionDocumentId,
        extensionPath: this.options.extensionPath,
        rPath: this.options.rPath,
        env: this.options.env,
        cwd: this.options.cwd,
        getCachedWorkspaceData: () => this.runtimeWorkspace,
        getStaticAnalysisEnabled: this.options.getStaticAnalysisEnabled,
        requestRuntimeFunctionArguments: this.options.requestRuntimeFunctionArguments,
        onPackagesChanged: () => {
          this.cancelCompletion();
          this.options.onPackagesChanged?.();
        },
      });
      this.consoleLsp = lsp;
      if (this.runtimeBusy) lsp.setRuntimeBusy(true);
      if (this.runtimeLibraryPaths) lsp.updateRuntimeLibraryPaths(this.runtimeLibraryPaths);
    }

    // Static providers can identify dependencies while startup and session
    // preparation run. The native client awaits readiness before sending input.
    const ready = (async () => {
      try {
        const initialState = this.sessionState;
        if (initialState) {
          await lsp.syncSessionState(initialState);
        } else {
          await lsp.start();
        }
        if (this.disposed || this.consoleLsp !== lsp) {
          return undefined;
        }
        if (this.sessionState && this.sessionState !== initialState) {
          await lsp.syncSessionState(this.sessionState);
        }
        return this.disposed || this.consoleLsp !== lsp ? undefined : lsp;
      } catch {
        return undefined;
      }
    })();
    return waitForReady ? ready : lsp;
  }

  private arraysEqual(a: string[], b: string[]): boolean {
    if (a.length !== b.length) {
      return false;
    }
    for (let index = 0; index < a.length; index += 1) {
      if (a[index] !== b[index]) {
        return false;
      }
    }
    return true;
  }
}
