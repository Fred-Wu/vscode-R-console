import type { WorkspaceStrings } from "./workspaceMetadata";

type GlobalEnvItem = {
  class: WorkspaceStrings;
  type: string;
  length?: number;
  has_children?: boolean;
  str: string;
  size?: number;
  dim?: number[];
  names?: WorkspaceStrings;
  slots?: WorkspaceStrings;
};

export type WorkspaceData = {
  revision?: number;
  search: string[];
  loaded_namespaces: string[];
  globalenv: Record<string, GlobalEnvItem>;
};

export type VscodeRIntegrationOptions =
  | { kind: "disabled" }
  | { kind: "sess" };
