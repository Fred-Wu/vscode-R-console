import { BaseVscodeRSessionIntegration } from "../integration";

export class DisabledVscodeRIntegration extends BaseVscodeRSessionIntegration {
  // Keep the language server's package order current without subscribing to
  // sess or enumerating global bindings when session integration is disabled.
  override handleMainPrompt(): void {
    const { host } = this;
    const session = host.rProcess;
    if (!session || host.attachment?.closing || host.attachment?.runtimeReady === false) return;
    const pending = host.runtimeBackend?.inspectMemberNames?.(session,
      { target: "search-path", root: ".GlobalEnv", steps: [] });
    void pending?.then(result => {
      if (result.status === "workspace" && host.rProcess === session && host.mode !== "closed" &&
          !host.attachment?.closing) host.onSessionDataChanged(result.data);
    }, () => undefined);
  }

  override async prepareStart(env: NodeJS.ProcessEnv): Promise<void> {
    delete env.R_CONSOLE_SESSION_BOOTSTRAP;
    delete env.VSCODE_INIT_R;
    delete env.VSCODE_WATCHER_DIR;
    delete env.SESS_ENDPOINT;
    delete env.SESS_DISCOVERY_FILE;
    delete env.SESS_PIPE;
    delete env.SESS_PORT;
    delete env.SESS_TOKEN;
    delete env.SESS_HOST;
    delete env.SESS_PLOT_BACKEND;
  }
}
