import type { CompletionContext, GlobalEnvItem, StaticCompletionAccess, WorkspaceData } from "../types";
import { workspaceStrings } from "../../../Runtime/VSCR/workspaceMetadata";
import type { MemberInspectionResult } from "../../../Runtime/backend/backendProtocol";
import { parseRuntimeMemberQuery } from "../context/runtimeMembers";
import { backtickRName } from "../context/rText";
import { storedCompletionReceiver } from "./sourceReceiver";

type Receiver = { root: string; expression: string; metadata: GlobalEnvItem; kind: "member" | "chain" | "argument" };

// The workspace publishes only top-level schemas. A chain may start at a
// published object, but a nested live path cannot inherit its root's type.
export function workspaceReceiver(context: CompletionContext, input: string, cursor: number,
  session: WorkspaceData | undefined): Receiver | undefined {
  const globals = session?.globalenv;
  if (!globals || (context.kind === "argument" ? context.functionOperator !== "$" :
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
  if (!Object.hasOwn(globals, root)) return;
  const metadata = globals[root];
  if (metadata?.type !== "environment" && metadata?.type !== "list") return;
  const classes = workspaceStrings(metadata.class);
  if (!classes.length || classes[0] === metadata.type || classes.includes("data.frame") ||
      (Array.isArray(metadata.names) && metadata.names.length > 1000)) return;
  return { root, expression: direct ? context.objectName! : backtickRName(root), metadata,
    kind: direct ? "member" : context.kind === "argument" ? "argument" : "chain" };
}

export function verifiedWorkspaceSchema(receiver: Receiver,
  result: MemberInspectionResult | undefined): StaticCompletionAccess["runtimeSchema"] {
  if (result?.status !== "available" || !result.dollarClass) return;
  const { classes, packageName, version, packagePath, fieldClasses, boundMethods, dispatchIndex } = result.dollarClass;
  const cached = workspaceStrings(receiver.metadata.class);
  if (classes.length !== cached.length || classes.some((c, i) => c !== cached[i]) ||
      !/^[A-Za-z][A-Za-z0-9.]*$/.test(packageName)) return;
  // An inherited accessor identifies the owner of the bound R6 methods.
  // Only a primary match supplies a catalog for the instance's virtual methods.
  if (dispatchIndex && (receiver.kind !== "argument" || !boundMethods?.length)) return;
  // sess can report just the class for environments and raw storage names
  // for lists. In that case the package index supplies the virtual methods
  // and every live binding must be excluded, including active bindings.
  const stored = new Set(result.names);
  const published = workspaceStrings(receiver.metadata.names);
  const names = published.filter(name => !stored.has(name));
  const storageOnly = receiver.metadata.names == null ||
    (receiver.metadata.type === "list" && !names.length && new Set(published).size === stored.size);
  const visible = storageOnly ? result.names : published;
  if (visible.some(name => name.includes("\0") || Buffer.byteLength(name) > 4096) ||
      visible.reduce((n, name) => n + Buffer.byteLength(name), 0) > 65536) return;
  const schema = { root: receiver.root, kind: receiver.kind, packageName, version, packagePath, classes,
    ...(dispatchIndex ? { dispatchIndex } : {}),
    ...(!dispatchIndex && receiver.kind !== "member" && fieldClasses ? { fieldClasses } : {}),
    ...(receiver.kind === "argument" && boundMethods ? {
      boundMethods: boundMethods.filter(method => storageOnly || published.includes(method.name)),
    } : {}) };
  if (storageOnly) return { ...schema, storedNames: result.names };
  if (!names.length && !schema.boundMethods?.length) return;
  const storedNames = published.filter(name => stored.has(name));
  return { ...schema, names, storedNames };
}
