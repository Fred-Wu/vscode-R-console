/** UI-only state for one console's ordered runtime and vscode-R attachment. */
export type AttachmentStage = "runtime" | "vscode-r";
export type AttachmentResult =
  | { status: "ready" | "cancelled" }
  | { status: "failed"; stage: AttachmentStage; message: string };

export class SessionAttachment {
  private connected = false;
  onRuntimeReady: (() => void) | undefined;
  get runtimeReady(): boolean { return this.connected; }
  set runtimeReady(value: boolean) {
    this.connected = value;
    if (value) this.onRuntimeReady?.();
  }
  state: "pending" | "ready" | "failed" | "cancelled" = "pending";
  failure: Extract<AttachmentResult, { status: "failed" }> | undefined;
  managed = false;
  onReady: (() => void) | undefined;
  onFailure: ((failure: Extract<AttachmentResult, { status: "failed" }>) => void) | undefined;
  result!: Promise<AttachmentResult>;
  private resolve: ((result: AttachmentResult) => void) | undefined;

  constructor(managed = false) { this.begin("runtime", managed); }

  begin(stage: AttachmentStage, managed = true): Promise<AttachmentResult> {
    this.resolve?.({ status: "cancelled" });
    this.runtimeReady = stage === "vscode-r";
    this.state = "pending";
    this.failure = undefined;
    this.managed = managed;
    this.result = new Promise(resolve => { this.resolve = resolve; });
    return this.result;
  }

  ready(): void {
    if (!this.runtimeReady || this.state === "cancelled") return;
    this.finish({ status: "ready" });
    this.onReady?.();
  }

  fail(stage: AttachmentStage, error: unknown): void {
    if (this.state === "cancelled") return;
    if (stage === "runtime") this.runtimeReady = false;
    const failure = { status: "failed" as const, stage, message: error instanceof Error ? error.message : String(error) };
    this.finish(failure);
    if (!this.managed) this.onFailure?.(failure);
  }

  cancel(): void { this.onRuntimeReady = undefined; this.finish({ status: "cancelled" }); }

  private finish(result: AttachmentResult): void {
    this.state = result.status;
    this.failure = result.status === "failed" ? result : undefined;
    this.resolve?.(result);
    this.resolve = undefined;
  }
}
