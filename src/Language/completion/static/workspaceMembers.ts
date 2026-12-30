import type { CompletionContext, StaticCompletionAccess } from "../types";
import type { MemberInspectionResult, RuntimeWorkspace } from "../../../Runtime/backend/backendProtocol";
import { parseRuntimeMemberQuery } from "../context/runtimeMembers";
import { storedCompletionReceiver } from "./sourceReceiver";

type Receiver = { root: string; expression: string; groupedPath?: string; classes?: string[]; kind: "member" | "chain" | "argument" };

// The native snapshot supplies classes for top-level bindings only.
export function workspaceReceiver(context: CompletionContext, input: string, cursor: number,
  workspace: RuntimeWorkspace | undefined): Receiver | undefined {
  const globals = workspace?.globalenv;
  if (!workspace || (context.kind === "argument" ? context.functionOperator !== "$" :
    context.kind !== "member" || context.operator !== "$")) return;
  const direct = context.kind === "member" && !context.staticFallback;
  let expression = context.objectName, groupedPath: string | undefined;
  if (!direct) {
    const receiver = storedCompletionReceiver(context, input, cursor);
    if (receiver?.target !== "binding") return;
    expression = receiver.storedPath;
    groupedPath = receiver.groupedPath;
  }
  if (!expression) return;
  const query = parseRuntimeMemberQuery(expression);
  if (!query || query.utf8ByteEscapes) return;
  const { root, steps } = query;
  if (globals && !Object.hasOwn(globals, root)) return;
  // The container's class says nothing about a selected value. For a nested
  // path the native traversal supplies all class evidence for this request.
  const metadata = steps.length ? undefined : globals?.[root];
  const classes = metadata?.class;
  if (metadata && ((metadata.type !== "environment" && metadata.type !== "list") ||
      !classes?.length || classes[0] === metadata.type || classes.includes("data.frame"))) return;
  return { root, expression, groupedPath, classes,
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
  return { root: receiver.root, expression: receiver.groupedPath ?? receiver.expression, kind: receiver.kind,
    packageName, version, packagePath, classes,
    storedNames: result.names,
    ...(dispatchIndex ? { dispatchIndex } : {}),
    ...(!dispatchIndex && receiver.kind !== "member" && fieldClasses ? { fieldClasses } : {}),
    ...(receiver.kind === "argument" && boundMethods ? { boundMethods } : {}) };
}
