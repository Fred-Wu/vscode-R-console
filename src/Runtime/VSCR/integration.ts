import type * as vscode from "vscode";
import type { RuntimeHost } from "../../Terminal/rTerminal/runtime";
import type {
  WorkspaceData,
} from "./types";

export interface VscodeRSessionIntegration {
  resetForStart(): void;
  prepareStart(env: NodeJS.ProcessEnv): Promise<void>;
  afterRuntimeStarted(): void;
  primeAttach(): void;
  attachRuntime(): void;
  handleHostConnected(): void;
  handleRuntimeState(): void;
  requestAttachment(): void;
  handleMainPrompt(): void;
  handleInputChanged(): void;
  handleRuntimePid(pid: number): void;
  handleRuntimeExit(): void;
  setActive(active: boolean, terminal?: vscode.Terminal): void;
  setTerminal(terminal: vscode.Terminal | undefined): void;

  getDisplayPid(): number | undefined;
  getCachedWorkspaceData(): WorkspaceData | undefined;
  filterRuntimeOutput(text: string): string;
  disposeUi(): void;
}

export abstract class BaseVscodeRSessionIntegration
  implements VscodeRSessionIntegration
{
  constructor(protected readonly host: RuntimeHost) {}

  resetForStart(): void {}
  async prepareStart(_env: NodeJS.ProcessEnv): Promise<void> {}
  afterRuntimeStarted(): void {}
  primeAttach(): void {}
  attachRuntime(): void {}
  handleHostConnected(): void {}
  handleRuntimeState(): void { this.host.attachment?.ready(); }
  requestAttachment(): void { this.host.attachment?.ready(); }
  handleMainPrompt(): void {}
  handleInputChanged(): void {}
  handleRuntimePid(_pid: number): void {}
  handleRuntimeExit(): void {}
  setActive(_active: boolean, _terminal?: vscode.Terminal): void {}
  setTerminal(_terminal: vscode.Terminal | undefined): void {}

  getDisplayPid(): number | undefined {
    return undefined;
  }

  getCachedWorkspaceData(): WorkspaceData | undefined {
    return undefined;
  }

  filterRuntimeOutput(text: string): string {
    return text;
  }

  disposeUi(): void {}
}
