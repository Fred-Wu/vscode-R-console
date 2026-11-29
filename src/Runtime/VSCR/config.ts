import * as vscode from "vscode";
import type { VscodeRIntegrationOptions } from "./types";

const VSCODE_R_EXTENSION_ID = "REditorSupport.r";

export function resolveVscodeRIntegrationOptions(
  enabled: boolean
): VscodeRIntegrationOptions {
  if (!enabled) {
    return { kind: "disabled" };
  }

  const extension = vscode.extensions.getExtension(VSCODE_R_EXTENSION_ID);
  if (!extension) {
    void vscode.window.showWarningMessage(
      "R Console could not find vscode-R; session integration will be disabled."
    );
    return { kind: "disabled" };
  }

  return { kind: "sess" };
}

export function sanitizeVscodeRIntegrationEnv(env: NodeJS.ProcessEnv): void {
  delete env.VSCODE_INIT_R;
  delete env.VSCODE_WATCHER_DIR;
  delete env.R_CONSOLE_SESSION_MODE;
  delete env.R_CONSOLE_SESSION_BOOTSTRAP;
  delete env.SESS_ENDPOINT;
  delete env.SESS_DISCOVERY_FILE;
  delete env.SESS_PIPE;
  delete env.SESS_PORT;
  delete env.SESS_TOKEN;
  delete env.SESS_HOST;
  delete env.SESS_RSTUDIOAPI;
  delete env.SESS_PLOT_BACKEND;
}
