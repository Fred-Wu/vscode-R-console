// R JSON serializers may unbox single strings and encode NA entries as null.
// Normalize metadata at its consumers without changing the shared snapshot.
export type WorkspaceStrings = string | (string | null)[] | null;

export function workspaceStrings(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === "string" && item.length > 0);
  }
  return typeof value === "string" && value.length > 0 ? [value] : [];
}

// Cached bracket arguments and insertion rules require the same exact
// class sequence as native inspection. Subclasses can replace [.
export function workspaceFrameKind(classes: readonly string[]): "data.frame" | "data.table" | undefined {
  if (classes.length === 1 && classes[0] === "data.frame") return "data.frame";
  if (classes.length === 2 && classes[0] === "data.table" && classes[1] === "data.frame") return "data.table";
  return undefined;
}
