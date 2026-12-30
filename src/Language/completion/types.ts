import type * as vscode from "vscode";
import type { CallCompletionContext } from "./context/contextParser";
import type { DollarClass, MemberInspectionResult, MemberInspectionTarget } from "../../Runtime/backend/backendProtocol";
import type { CompletionSuppressionReason, StaticCompletionUnavailableReason } from "./diagnostics/diagnostics";
export type CompletionContext = {
  kind: "member" | "package" | "bracket" | "argument" | "default" | "static";
  prefix: string;
  replaceStart: number;
  // Line-relative offset, potentially past this line for a multiline string.
  replaceEnd?: number;
  triggerCharacter?: string;
  objectName?: string;
  operator?: "$" | "@";
  bracketOperator?: "[" | "[[";
  bracketQuote?: "\"" | "'";
  bracketDimension?: number;
  bracketDimensions?: number;
  bracketArgumentName?: string;
  argumentValue?: CallCompletionContext["argumentValue"];
  pipe?: boolean;
  nativePipeExtraction?: boolean;
  autoTrigger?: boolean;
  suppressAutomatic?: boolean;
  rejectionReason?: "executable-receiver";
  // Parser-rejected receiver selected for source-only LSP fallback.
  staticFallback?: boolean;
  functionName?: string;
  functionOperator?: "$" | "@" | "::" | ":::";
  // Source tags from the lexer, available only at an argument-name position.
  argumentTags?: CallCompletionContext["argumentTags"];
  dataObjectName?: string;
  // A column path can be synthesized from an explicit j only on a data
  // frame. A single data.table index can instead be a row filter.
  columnSlice?: { path?: string; explicit: boolean; drop?: "input" | "projected"; rowSelection?: string };
  // Names verified while resolving a row selection. No selected values
  // or callable metadata are available without executing the filter.
  selectedColumns?: Extract<MemberInspectionResult, { status: "available" }>;
  subscriptScope?: boolean;
  snapshotInput: string;
  snapshotCursor: number;
};

export type CompletionEntry = {
  label: string;
  insertText: string;
  kind?: vscode.CompletionItemKind;
  detail?: string;
  source: "lsp" | "session" | "buffer";
  replaceStart?: number;
  replaceEnd?: number;
  role?: "argument" | "value" | "member" | "scope" | "symbol";
  // Explicit bracket-context symbol supplied by installed package metadata.
  bracketSpecial?: boolean;
  packageName?: string;
};

export type CompletionEntries = CompletionEntry[] & {
  isIncomplete?: boolean;
  // Whether static analysis resolved the requested member/column receiver.
  staticResolved?: boolean;
  staticUnavailableReason?: StaticCompletionUnavailableReason;
  staticSuppressionReason?: CompletionSuppressionReason;
  argumentsResolved?: boolean;
  argumentSuppressionReason?: CompletionSuppressionReason;
};

export type CompletionPickItem = vscode.QuickPickItem & {
  packageName?: string;
  insertText: string;
  isCallable?: boolean;
  replaceStart: number;
  replaceEnd?: number;
  snapshotInput: string;
  snapshotCursor: number;
  source: "lsp" | "session" | "buffer";
};

export type CompletionQuickPickItem = CompletionPickItem | vscode.QuickPickItem;

/** Candidate semantics used by console filtering, independent of provider metadata. */
export type CompletionCandidate = vscode.CompletionItem & {
  role?: CompletionEntry["role"];
  subscriptParameter?: boolean;
  bracketSpecial?: boolean;
  packageName?: string;
  workspaceOrigin?: { definitionUri?: string; contextUri?: string };
};

/** One terminal insertion/replacement, with explicit candidate provenance.
 * Auxiliary text edits, commands and completion-item resolution are unsupported. */
export type StaticCompletionCandidate = Pick<CompletionCandidate,
  "label" | "kind" | "detail" | "insertText" | "range" | "subscriptParameter" |
  "bracketSpecial" | "packageName" | "workspaceOrigin"
> & {
  role: NonNullable<CompletionCandidate["role"]>;
};

type CompletionMetadata = {
  staticStatus?: StaticCompletionOutcome["status"];
  rConsoleBindingSuppressionReason?: CompletionSuppressionReason;
  // Applies even when filtering leaves no arguments or the definition has none.
  rConsoleRuntimeOnly?: boolean;
  rConsoleLocalFunction?: boolean;
  rConsoleWorkspaceFunction?: boolean;
  rConsoleMemberResolved?: boolean;
  rConsoleStaticUnavailableReason?: StaticCompletionUnavailableReason;
  rConsoleNativeArguments?: boolean;
  rConsoleArgumentsExhausted?: boolean;
  rConsoleArgumentsResolved?: boolean;
  rConsoleArgumentSuppressionReason?: CompletionSuppressionReason;
};

export type CompletionResult = (vscode.CompletionList<CompletionCandidate> | CompletionCandidate[]) & CompletionMetadata;
export type StaticCompletionResult = vscode.CompletionList<StaticCompletionCandidate> & CompletionMetadata;

export type CompletionAnalysisMode = "runtime" | "static";

type BindingLookup = "function" | "value" | "identity" | "function-identity";
export type StaticBindingQuery = {
  name: string;
  lookup: BindingLookup;
};
export type StaticBindingResult =
  | { status: "source"; source: string }
  | { status: "package"; packageName?: string }
  | { status: "missing" | "not-callable" | "opaque" }
  | { status: "unavailable"; reason: "invalid-request" | "cancelled" | "analysis-limit" | "runtime-unavailable" }
  | { status: "suppressed"; reason: CompletionSuppressionReason };

/** Request-local capability. Each lookup independently enforces runtime safety. */
export interface GuardedBindingResolver {
  resolve(query: StaticBindingQuery): Promise<StaticBindingResult>;
  isCurrent(): boolean;
  readonly signal?: AbortSignal;
}

export type StaticCompletionAccess = {
  bindings: GuardedBindingResolver;
  runtimeSchema?: DollarClass & { root: string; expression: string; kind: "member" | "chain" | "argument"; storedNames: string[] };
  runtimePackage?: { expression: string; packageName: string };
  runtimeRefusal?: { expression: string; reason: CompletionSuppressionReason };
};

export type StaticCompletionRequest = StaticCompletionAccess & {
  document: vscode.TextDocument;
  /** Immutable input snapshot and UTF-16 offset of the user's actual cursor. */
  input: string;
  cursor: number;
  position: vscode.Position;
  triggerCharacter?: string;
};

export type StaticCompletionOutcome =
  | { status: "resolved" | "resolved-empty"; completion: StaticCompletionResult }
  | { status: "unresolved" | "pending"; reason: StaticCompletionUnavailableReason; completion?: StaticCompletionResult };

export interface CompletionProvider {
  provideStaticCompletion?(request: StaticCompletionRequest): Promise<StaticCompletionOutcome>;
  // A selected package function can be qualified in the LSP projection while
  // its name remains unqualified in the visible console input.
  getCallContext?(doc: vscode.TextDocument, position: vscode.Position): CallCompletionContext | undefined;
  provideCompletionItems?(
    doc: vscode.TextDocument,
    position: vscode.Position,
    triggerCharacter?: string,
    // Safe, already-inspected receiver class; null means no supported class.
    runtimeBracketKind?: "data.frame" | "data.table" | null,
    analysisMode?: CompletionAnalysisMode
  ): Promise<CompletionResult | undefined>;
}

export type RuntimeFunctionSourceTarget = "source" | "source-value" | "binding" | "function-binding";
export type RuntimeFunctionSourceRequester = (name: string, target?: RuntimeFunctionSourceTarget) =>
  Promise<MemberInspectionResult | undefined> | undefined;

export type RuntimeFunctionArgumentsRequester = (expression: string) =>
  Promise<MemberInspectionResult | undefined> | undefined;

export type RuntimeMemberCompletionRequester = (
  expression: string,
  operator: Exclude<MemberInspectionTarget, RuntimeFunctionSourceTarget | "arguments">
) => Promise<
  MemberInspectionResult | undefined
> | undefined;
