import type { CompletionContext } from "./types";

export function isMemberCallOperator(operator: CompletionContext["functionOperator"]): boolean {
  return operator === "$" || operator === "@" || operator === "[[";
}

/** Ambient names require a typed token inside contextual expressions.
 * R utils::rcompgen suppresses basic name completion for an empty token.
 * Explicit top-level browsing and pipe callable discovery remain supported.
 */
export function allowsSymbolCompletions(context: CompletionContext): boolean {
  if (context.suppressAutomatic || context.bracketQuote || context.argumentValue?.quote ||
      context.kind === "member" || context.kind === "package" || context.kind === "static") return false;
  return context.prefix.length > 0 || !!context.pipe ||
    (context.kind === "default" && !context.dataObjectName);
}
