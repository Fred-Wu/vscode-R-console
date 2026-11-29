// Shared completion API for the console, terminal picker, and inline popup.
export * from "./completion/types";
export { getCompletionContext, getStaticCompletionContext } from "./completion/context/syntax";
export { parseRuntimeMemberQuery } from "./completion/context/runtimeMembers";
export { collectCompletionEntries, collectStaticFallbackEntries } from "./completion/service";
export { rankCompletionEntries, toCompletionPick, toCompletionQuickPickItems, isCompletionPickItem } from "./completion/presentation/presentation";
