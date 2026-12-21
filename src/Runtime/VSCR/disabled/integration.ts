import { BaseVscodeRSessionIntegration } from "../integration";
import { readWorkspace, WorkspaceRefresh } from "../workspaceRefresh";

export class DisabledVscodeRIntegration extends BaseVscodeRSessionIntegration {
  // Keep the language server's package order current without subscribing to
  // sess or enumerating global bindings when session integration is disabled.
  private readonly refresh = new WorkspaceRefresh(
    () => readWorkspace(this.host, "search-path"),
    data => {
      if (data) this.host.onSessionDataChanged(data);
      return data;
    }
  );

  override handleMainPrompt(): void { void this.refresh.request(true); }
  override handleRuntimeExit(): void { this.refresh.reset(); }
  override disposeUi(): void { this.refresh.reset(); }
  override resetForStart(): void { this.refresh.reset(); }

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
