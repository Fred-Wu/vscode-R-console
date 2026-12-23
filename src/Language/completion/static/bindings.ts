import type { GuardedBindingResolver, RuntimeFunctionSourceRequester, StaticBindingQuery, StaticBindingResult } from "../types";

const targets = {
  function: "source", value: "source-value", identity: "binding", "function-identity": "function-binding",
} as const;

const STATIC_BINDING_LIMITS = { lookups: 16, sourceBytes: 64 * 1024, totalBytes: 256 * 1024, timeoutMs: 1500 };

/** Validate only identity claims from the provider. This path cannot request closure source. */
export async function verifyPackageDependencies(bindings: GuardedBindingResolver, dependencies: unknown) {
  if (!Array.isArray(dependencies) || dependencies.length > STATIC_BINDING_LIMITS.lookups) return false;
  for (const dependency of dependencies) {
    if (!dependency || typeof dependency.name !== "string" || typeof dependency.callable !== "boolean" ||
        typeof dependency.packageName !== "string") return false;
    const live = await bindings.resolve({ name: dependency.name,
      lookup: dependency.callable ? "function-identity" : "identity" });
    if (live.status !== "package" || live.packageName !== dependency.packageName) return false;
  }
  return true;
}

/** Request-local search-path reads of inert native snapshots. */
export function createGuardedBindingResolver(
  requester?: RuntimeFunctionSourceRequester,
  options: { isCurrent?: () => boolean; signal?: AbortSignal; limits?: Partial<typeof STATIC_BINDING_LIMITS> } = {}
): GuardedBindingResolver {
  const limits = { ...STATIC_BINDING_LIMITS, ...options.limits };
  const cache = new Map<string, Promise<StaticBindingResult>>();
  let bytes = 0;
  let deadline: number | undefined;
  const isCurrent = () => !options.signal?.aborted && (options.isCurrent?.() ?? true);
  const unavailable = (reason: Extract<StaticBindingResult, { status: "unavailable" }>["reason"]): StaticBindingResult =>
    ({ status: "unavailable", reason });
  return {
    signal: options.signal, isCurrent,
    async resolve(query: StaticBindingQuery): Promise<StaticBindingResult> {
      if (!isCurrent()) return unavailable("cancelled");
      if (!query || typeof query.name !== "string" || !query.name || query.name.includes("\0") ||
          Buffer.byteLength(query.name, "utf8") > 4096 ||
          typeof query.lookup !== "string" || !Object.hasOwn(targets, query.lookup) || "scope" in query ||
          Object.keys(query).some(key => key !== "name" && key !== "lookup")) return unavailable("invalid-request");
      const { name, lookup } = query;
      deadline ??= Date.now() + limits.timeoutMs;
      const key = JSON.stringify([lookup, name]);
      const previous = cache.get(key);
      if (previous) return previous.then(result => isCurrent() ? result : unavailable("cancelled"));
      // Repeated lookups in the same request share a settled snapshot.
      // Pending reads retain their original deadline and cancellation handler.
      if (Date.now() >= deadline || cache.size >= limits.lookups) return unavailable("analysis-limit");
      const pending = new Promise<StaticBindingResult>(resolve => {
        let settled = false;
        const finish = (result: StaticBindingResult) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          options.signal?.removeEventListener("abort", cancel);
          resolve(isCurrent() ? result : unavailable("cancelled"));
        };
        const cancel = () => finish(unavailable("cancelled"));
        const timer = setTimeout(() => finish(unavailable("analysis-limit")), Math.max(0, deadline! - Date.now()));
        options.signal?.addEventListener("abort", cancel, { once: true });
        // Defer invocation until the promise has been cached, including reentrant callers.
        void Promise.resolve().then(() => {
          if (!isCurrent() || settled) return undefined;
          return requester?.(name, targets[lookup]);
        }).then(result => {
          if (settled) return;
          if (result?.status === "source") {
            if (typeof result.text !== "string") return finish(unavailable("runtime-unavailable"));
            const size = Buffer.byteLength(result.text, "utf8");
            if (!size || size > limits.sourceBytes || bytes + size > limits.totalBytes) return finish(unavailable("analysis-limit"));
            bytes += size;
            finish({ status: "source", source: result.text });
          } else if (result && ["package", "missing", "not-callable", "opaque", "suppressed"].includes(result.status)) {
            finish(result as StaticBindingResult);
          } else finish(unavailable("runtime-unavailable"));
        }, () => finish(unavailable("runtime-unavailable")));
      });
      cache.set(key, pending);
      return pending;
    },
  };
}
