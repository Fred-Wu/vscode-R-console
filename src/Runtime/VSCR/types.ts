import type { WorkspaceStrings } from "./workspaceMetadata";

type GlobalEnvItem = {
  class: WorkspaceStrings;
  type: string;
  str: string;
  names?: WorkspaceStrings;
  slots?: WorkspaceStrings;
};

export type WorkspaceData = {
  revision?: number;
  stale?: boolean;
  search: string[];
  globalenv: Record<string, GlobalEnvItem>;
};

export type VscodeRIntegrationOptions =
  | { kind: "disabled" }
  | { kind: "sess" };
