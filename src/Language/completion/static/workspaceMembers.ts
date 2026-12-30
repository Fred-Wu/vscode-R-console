import type { CompletionContext, StaticCompletionAccess } from "../types";
import type { MemberInspectionResult, RuntimeWorkspace } from "../../../Runtime/backend/backendProtocol";
import { parseRuntimeMemberQuery } from "../context/runtimeMembers";
import { backtickRName } from "../context/rText";
import { storedCompletionReceiver } from "./sourceReceiver";

type Receiver = { root: string; expression: string; classes?: string[]; kind: "member" | "chain" | "argument" };

// The native snapshot supplies classes for top-level bindings only.
export function workspaceReceiver(context: CompletionContext, input: string, cursor: number,
  workspace: RuntimeWorkspace | undefined): Receiver | undefined {
  const globals = workspace?.globalenv;
  if (!workspace || (context.kind === "argument" ? context.functionOperator !== "$" :
    context.kind !== "member" || context.operator !== "$")) return;
  const direct = context.kind === "member" && !context.staticFallback;
  let root: string;
  if (direct) {
    const query = context.objectName && parseRuntimeMemberQuery(context.objectName);
    if (!query || query.steps.length || query.utf8ByteEscapes) return;
    root = query.root;
  } else {
    const receiver = storedCompletionReceiver(context, input, cursor);
    if (receiver?.target !== "binding") return;
    root = receiver.name;
  }
  // A package-only snapshot can still use the verified class of this one binding.
  const metadata = globals?.[root];
  const classes = metadata?.class;
  if (globals && (!Object.hasOwn(globals, root) ||
      (metadata?.type !== "environment" && metadata?.type !== "list") ||
      !classes?.length || classes[0] === metadata.type || classes.includes("data.frame"))) return;
  return { root, expression: direct ? context.objectName! : backtickRName(root), classes,
    kind: direct ? "member" : context.kind === "argument" ? "argument" : "chain" };
}

export function verifiedWorkspaceSchema(receiver: Receiver,
  result: MemberInspectionResult | undefined): StaticCompletionAccess["runtimeSchema"] {
  if (result?.status !== "available" || !result.dollarClass) return;
  const { classes, packageName, version, packagePath, fieldClasses, boundMethods, dispatchIndex } = result.dollarClass;
  const cached = receiver.classes;
  if (!classes.length || classes.includes("data.frame") ||
      (cached && (classes.length !== cached.length || classes.some((c, i) => c !== cached[i]))) ||
      !/^[A-Za-z][A-Za-z0-9.]*$/.test(packageName)) return;
  // An inherited accessor identifies the owner of the bound R6 methods.
  // Only a primary match supplies a catalog for the instance's virtual methods.
  if (dispatchIndex && (receiver.kind !== "argument" || !boundMethods?.length)) return;
  if (result.names.some(name => name.includes("\0") || Buffer.byteLength(name) > 4096) ||
      result.names.reduce((n, name) => n + Buffer.byteLength(name), 0) > 65536) return;
  return { root: receiver.root, kind: receiver.kind, packageName, version, packagePath, classes,
    storedNames: result.names,
    ...(dispatchIndex ? { dispatchIndex } : {}),
    ...(!dispatchIndex && receiver.kind !== "member" && fieldClasses ? { fieldClasses } : {}),
    ...(receiver.kind === "argument" && boundMethods ? { boundMethods } : {}) };
}
