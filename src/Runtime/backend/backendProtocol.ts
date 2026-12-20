import type { WorkspaceData } from "../VSCR/types";

const FRAME_HEADER_LEN = 12;
export const BACKEND_PROTOCOL_VERSION = 4;
export const MAX_BACKEND_FRAME_BYTES = 16 * 1024 * 1024;
const MAX_WORKSPACE_BINDINGS = 10_000;

export class BackendProtocolVersionError extends Error {
  constructor(version: unknown) {
    super(`R Console protocol version ${version ?? "unknown"} is incompatible with version ${BACKEND_PROTOCOL_VERSION}. Close the old session and start a new R Console.`);
    this.name = "BackendProtocolVersionError";
  }
}

export function assertBackendProtocolVersion(version: unknown): void {
  if (version !== BACKEND_PROTOCOL_VERSION) throw new BackendProtocolVersionError(version);
}

export class BackendFrameSizeError extends Error {
  constructor(bytes: number) {
    super(`R Console command exceeds the 16 MiB backend frame limit (${bytes} bytes). Nothing was sent to R.`);
    this.name = "BackendFrameSizeError";
  }
}

function assertBackendFrameSize(bytes: number): void {
  if (bytes > MAX_BACKEND_FRAME_BYTES) {
    throw new BackendFrameSizeError(bytes);
  }
}

const FrameKind = {
  BackendReady: 1,
  HostConnected: 2,
  Prompt: 4,
  Busy: 5,
  InputRequest: 6,
  InputEnd: 7,
  Output: 8,
  OutputFlush: 9,
  ParseStatusRequest: 10,
  ParseStatusResult: 11,
  Submit: 12,
  ReplyInput: 13,
  Interrupt: 14,
  SetWidth: 15,
  DialogRequest: 16,
  Shutdown: 17,
  DialogResult: 18,
  HostError: 19,
  SessionState: 20,
  LibraryPaths: 21,
  MemberNamesRequest: 25,
  MemberNamesResult: 26,
} as const;

export type BackendCapability =
  | "ephemeral-session"
  | "control-channel"
  | "shutdown"
  | "session-control"
  | "top-level-submit"
  | "nested-input"
  | "parse-status"
  | "set-width"
  | "member-inspection"
  | "member-inspection-utf8-escapes"
  | "member-inspection-search-path"
  | "member-inspection-classes"
  | "workspace-inspection"
  | "function-source"
  | "function-source-value"
  | "function-arguments";

export type BackendDialogRequest =
  | {
      kind: "choose-file";
      newFile: boolean;
    }
  | {
      kind: "edit-expression";
      path: string;
    }
  | {
      kind: "edit-files";
      paths: string[];
    };

export type BackendDialogResult =
  | {
      kind: "choose-file";
      path?: string;
    }
  | {
      kind: "edit-expression";
      completed: boolean;
    }
  | {
      kind: "edit-files";
      completed: boolean;
    };

export type MemberInspectionStep =
  | { kind: "field" | "slot" | "named-index" | "slice-name" | "variable-index" | "variable-slice"; name: string }
  | { kind: "index" | "slice-index"; index: number };

export type MemberInspectionTarget = "$" | "@" | "[" | "[[" | "source" | "arguments" | "binding" | "source-value" | "workspace";

type ReceiverMetadata = {
  classes: string[];
  accessor: "$" | "@" | `${"$" | "@"}.${string}` | null;
};

export type MemberInspectionResult =
  | { status: "workspace"; data: WorkspaceData }
  | ({ status: "available"; names: string[]; kinds?: number[]; bracketKind?: "data.frame" | "data.table" }
      & Partial<ReceiverMetadata>)
  | { status: "missing" }
  | { status: "not-callable" }
  | { status: "package" }
  | { status: "opaque" }
  | { status: "source"; text: string }
  | { status: "arguments"; names: string[] }
  | { status: "suppressed"; reason: "active-binding" | "deferred-binding" |
      "unsafe-dispatch" | "unsafe-altrep" | "unsafe-environment" }
  | { status: "unavailable" };

export type MemberInspectionQuery = {
  root: string;
  steps: MemberInspectionStep[];
  target: MemberInspectionTarget;
  // Non-ASCII byte escapes require R's current native locale to be UTF-8.
  utf8ByteEscapes?: boolean;
  // Negotiates search-path lookup and its package/opaque response statuses.
  searchPath?: boolean;
  classMetadata?: boolean;
};

export type BackendControlEvent =
  | {
      type: "backend-ready";
      protocolVersion: number;
      backend: string;
      capabilities: BackendCapability[];
    }
  | {
      type: "host-connected";
      host: string;
      capabilities: BackendCapability[];
    }
  | {
      type: "prompt";
      kind: "main" | "cont";
    }
  | {
      type: "busy";
      value: boolean;
    }
  | {
      type: "input-request";
      prompt: string;
    }
  | {
      type: "input-end";
    }
  | {
      type: "dialog-request";
      dialog: BackendDialogRequest;
    }
  | {
      type: "output-flush";
    }
  | {
      type: "parse-status-result";
      requestId: number;
      status: number;
    }
  | {
      type: "member-names-result";
      requestId: number;
      result: MemberInspectionResult;
    }
  | {
      type: "host-error";
      message: string;
    }
  | {
      type: "library-paths";
      paths: string[];
    }
  | {
      type: "session-state";
      pid?: number;
      busy: boolean;
      wait:
        | {
            kind: "none";
          }
        | {
            kind: "top-level";
            prompt: "main" | "cont";
          }
        | {
            kind: "nested";
            prompt: string;
          };
    };

type BackendFrameParseResult = {
  events: BackendControlEvent[];
  output: Array<{
    stream: "stdout" | "stderr";
    data: Buffer;
  }>;
  carry: Buffer;
  error?: string;
};

type StringListPayload = {
  label: string;
  capabilities: BackendCapability[];
  offset: number;
};

function isBackendCapability(value: string): value is BackendCapability {
  return (
    value === "control-channel" ||
    value === "shutdown" ||
    value === "session-control" ||
    value === "ephemeral-session" ||
    value === "top-level-submit" ||
    value === "nested-input" ||
    value === "parse-status" ||
    value === "set-width" ||
    value === "member-inspection" ||
    value === "member-inspection-utf8-escapes" ||
    value === "member-inspection-search-path" ||
    value === "member-inspection-classes" ||
    value === "workspace-inspection" ||
    value === "function-source" ||
    value === "function-source-value" ||
    value === "function-arguments"
  );
}

function parseI32(payload: Buffer, offset: number): number {
  if (offset + 4 > payload.length) {
    throw new Error("truncated i32");
  }
  return payload.readInt32LE(offset);
}

function parseU32(payload: Buffer, offset: number): number {
  if (offset + 4 > payload.length) {
    throw new Error("truncated u32");
  }
  return payload.readUInt32LE(offset);
}

function parseString(
  payload: Buffer,
  offset: number
): { value: string; offset: number } {
  const length = parseU32(payload, offset);
  const start = offset + 4;
  const end = start + length;
  if (end > payload.length) {
    throw new Error("truncated string");
  }
  return {
    value: payload.toString("utf8", start, end),
    offset: end,
  };
}

function parseStringListPayload(payload: Buffer): StringListPayload {
  const labelResult = parseString(payload, 0);
  let offset = labelResult.offset;
  const capabilityCount = parseU32(payload, offset);
  offset += 4;
  const capabilities: BackendCapability[] = [];
  for (let index = 0; index < capabilityCount; index += 1) {
    const result = parseString(payload, offset);
    offset = result.offset;
    if (isBackendCapability(result.value)) {
      capabilities.push(result.value);
    }
  }
  return {
    label: labelResult.value,
    capabilities,
    offset,
  };
}

function parseStringArray(
  payload: Buffer,
  offset: number = 0,
  strictUtf8 = false
): { values: string[]; offset: number } {
  const count = parseU32(payload, offset);
  offset += 4;
  const values: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const result = parseString(payload, offset);
    if (strictUtf8 && !Buffer.from(result.value, "utf8").equals(payload.subarray(offset + 4, result.offset))) {
      throw new Error("invalid inspected argument encoding");
    }
    values.push(result.value);
    offset = result.offset;
  }
  return { values, offset };
}

function parseWorkspace(payload: Buffer): WorkspaceData {
  let offset = 1;
  const read = () => {
    const item = parseString(payload, offset);
    if (!Buffer.from(item.value).equals(payload.subarray(offset + 4, item.offset)) || item.value.includes("\0")) {
      throw new Error("invalid workspace string");
    }
    offset = item.offset;
    return item.value;
  };
  const list = (limit = 1000) => {
    const count = parseU32(payload, offset);
    if (count > limit) throw new Error("oversized workspace list");
    offset += 4;
    return Array.from({ length: count }, read);
  };
  const number = (text: string) => {
    if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text))) throw new Error("invalid workspace size");
    return Number(text);
  };
  const search = list();
  const loaded_namespaces = list(MAX_WORKSPACE_BINDINGS);
  const globalenv: WorkspaceData["globalenv"] = Object.create(null);
  let count = 0;
  while (offset < payload.length) {
    const name = read(), type = read(), size = read(), signature = read();
    if (++count > MAX_WORKSPACE_BINDINGS || !name || !type || Object.hasOwn(globalenv, name)) throw new Error("invalid workspace item");
    const classes = list(), names = list(), slots = list(), dim = list().map(number);
    const length = size ? number(size) : undefined;
    if (!classes.length) {
      if (dim.length === 2) classes.push("matrix", "array");
      else if (dim.length) classes.push("array");
      else classes.push(["closure", "builtin", "special"].includes(type) ? "function" :
        type === "double" ? "numeric" : type);
    }
    const label = classes[0];
    const str = signature || (type === "active_binding" ? "(active-binding)" :
      type === "promise" ? "(unevaluated)" : dim.length ? `${label}: ${dim.join(" x ")}` :
      type === "environment" ? "<environment>" : length === undefined ? label : `${label}, length ${length}`);
    globalenv[name] = {
      type, class: classes, str, ...(length !== undefined ? { length } : {}),
      ...(names.length ? { names } : {}), ...(slots.length ? { slots } : {}), ...(dim.length ? { dim } : {}),
      has_children: slots.length > 0 || (["environment", "list", "pairlist"].includes(type) &&
        !classes.includes("POSIXlt") && length !== 0),
    };
  }
  return { search, loaded_namespaces, globalenv };
}

function parseDialogRequest(payload: Buffer): BackendDialogRequest {
  if (payload.length === 0) {
    throw new Error("missing dialog-request kind");
  }

  switch (payload[0]) {
    case 0:
      return { kind: "choose-file", newFile: false };
    case 1:
      return { kind: "choose-file", newFile: true };
    case 2:
      return {
        kind: "edit-expression",
        path: parseString(payload, 1).value,
      };
    case 3:
      return {
        kind: "edit-files",
        paths: parseStringArray(payload, 1).values,
      };
    default:
      throw new Error(`unknown dialog-request kind ${payload[0]}`);
  }
}

function parseControlFrame(
  kind: number,
  requestId: number,
  payload: Buffer
): BackendControlEvent | undefined {
  switch (kind) {
    case FrameKind.BackendReady: {
      const protocolVersion = parseU32(payload, 0);
      const info = parseStringListPayload(payload.subarray(4));
      return {
        type: "backend-ready",
        protocolVersion,
        backend: info.label,
        capabilities: info.capabilities,
      };
    }
    case FrameKind.HostConnected: {
      const info = parseStringListPayload(payload);
      return {
        type: "host-connected",
        host: info.label,
        capabilities: info.capabilities,
      };
    }
    case FrameKind.Prompt:
      if (payload.length !== 1) {
        throw new Error("invalid prompt payload");
      }
      return {
        type: "prompt",
        kind: payload[0] === 1 ? "cont" : "main",
      };
    case FrameKind.Busy:
      if (payload.length !== 1) {
        throw new Error("invalid busy payload");
      }
      return {
        type: "busy",
        value: payload[0] !== 0,
      };
    case FrameKind.InputRequest:
      return {
        type: "input-request",
        prompt: payload.toString("utf8"),
      };
    case FrameKind.InputEnd:
      return { type: "input-end" };
    case FrameKind.DialogRequest:
      return {
        type: "dialog-request",
        dialog: parseDialogRequest(payload),
      };
    case FrameKind.OutputFlush:
      return { type: "output-flush" };
    case FrameKind.MemberNamesResult: {
      // Whole-workspace snapshots use the frame limit checked by parseBackendFrames.
      if (payload[0] === 16) {
        return { type: "member-names-result", requestId, result: { status: "workspace", data: parseWorkspace(payload) } };
      }
      if (payload.length > 1024 * 1024 || payload.length === 0 || payload[0] > 15 || (payload[0] === 15 && payload.length < 10)) {
        throw new Error("invalid member inspection result");
      }
      if (payload[0] === 11) {
        if (parseU32(payload, 1) > 128) throw new Error("too many inspected arguments");
        const parsed = parseStringArray(payload, 1, true);
        if (parsed.offset !== payload.length || new Set(parsed.values).size !== parsed.values.length ||
            parsed.values.some(name => !name || name.includes("\0") || Buffer.byteLength(name, "utf8") > 4096)) {
          throw new Error("invalid inspected arguments");
        }
        return { type: "member-names-result", requestId, result: { status: "arguments", names: parsed.values } };
      }
      if (payload[0] === 10) {
        const bytes = payload.subarray(1);
        if (!bytes.length || bytes.length > 64 * 1024) throw new Error("invalid function source length");
        const text = bytes.toString("utf8");
        if (text.includes("\0") || !Buffer.from(text, "utf8").equals(bytes)) {
          throw new Error("invalid function source encoding");
        }
        return { type: "member-names-result", requestId, result: { status: "source", text } };
      }
      if (payload[0] !== 1 && payload[0] !== 7 && payload[0] !== 8 && payload[0] !== 15) {
        if (payload.length !== 1) throw new Error("invalid member inspection status");
        if (payload[0] === 9) {
          return { type: "member-names-result", requestId, result: { status: "missing" } };
        }
        if (payload[0] === 12) {
          return { type: "member-names-result", requestId, result: { status: "not-callable" } };
        }
        if (payload[0] === 13 || payload[0] === 14) {
          return { type: "member-names-result", requestId,
            result: { status: payload[0] === 13 ? "package" : "opaque" } };
        }
        const reasons = {
          2: "active-binding", 3: "deferred-binding",
          4: "unsafe-dispatch", 5: "unsafe-altrep", 6: "unsafe-environment",
        } as const;
        return { type: "member-names-result", requestId,
          result: payload[0] === 0 ? { status: "unavailable" } :
            { status: "suppressed", reason: reasons[payload[0] as keyof typeof reasons] } };
      }
      let offset = 1;
      let receiver: ReceiverMetadata | undefined;
      if (payload[0] === 15) {
        const code = payload[1];
        const method = code === 3 || code === 4;
        const start = method ? 3 : 2;
        if (parseU32(payload, start) > 128) throw new Error("too many inspected classes");
        const { values: classes, offset: next } = parseStringArray(payload, start, true);
        if (code > 4 || (method && payload[2] >= classes.length) || classes.some(name =>
          !name || name.includes("\0") || Buffer.byteLength(name, "utf8") > 4096)) {
          throw new Error("invalid inspected accessor");
        }
        const operator = code === 1 || code === 3 ? "$" : "@";
        receiver = { classes, accessor: method ? `${operator}.${classes[payload[2]]}` :
          code === 0 ? null : operator };
        offset = next;
      }
      const count = parseU32(payload, offset);
      if (count > 1000) throw new Error("too many inspected members");
      const parsed = parseStringArray(payload, offset, !!receiver);
      const trailing = payload.subarray(parsed.offset);
      if (((receiver || trailing.length !== 0) && trailing.length !== parsed.values.length) ||
          trailing.some(kind => kind > 3 || (receiver?.accessor === null && kind !== 0 && kind !== 2)) ||
          parsed.values.some(name => Buffer.byteLength(name, "utf8") > 4096)) {
        throw new Error("invalid inspected member names");
      }
      return { type: "member-names-result", requestId, result: {
        status: "available", names: parsed.values, ...receiver,
        ...(trailing.length ? { kinds: [...trailing] } : {}),
        ...(payload[0] === 7 ? { bracketKind: "data.frame" as const } :
          payload[0] === 8 ? { bracketKind: "data.table" as const } : {}),
      } };
    }
    case FrameKind.ParseStatusResult:
      return {
        type: "parse-status-result",
        requestId,
        status: parseI32(payload, 0),
      };
    case FrameKind.HostError:
      return {
        type: "host-error",
        message: payload.toString("utf8"),
      };
    case FrameKind.LibraryPaths: {
      if (payload.length > 128 * 1024 + 4) {
        throw new Error("library-paths payload exceeds size limit");
      }
      const count = parseU32(payload, 0);
      if (count > 256) {
        throw new Error("too many library paths");
      }
      const result = parseStringArray(payload);
      if (result.offset !== payload.length) {
        throw new Error("invalid library-paths payload length");
      }
      return { type: "library-paths", paths: result.values };
    }
    case FrameKind.SessionState: {
      if (payload.length < 6) {
        throw new Error("invalid session-state payload");
      }
      const pid = payload.readUInt32LE(0);
      const busy = payload[4] !== 0;
      const waitKind = payload[5];
      if (waitKind === 0) {
        return {
          type: "session-state",
          pid: pid > 0 ? pid : undefined,
          busy,
          wait: { kind: "none" },
        };
      }
      if (waitKind === 1 || waitKind === 2) {
        return {
          type: "session-state",
          pid: pid > 0 ? pid : undefined,
          busy,
          wait: {
            kind: "top-level",
            prompt: waitKind === 2 ? "cont" : "main",
          },
        };
      }
      if (waitKind === 3) {
        const prompt = payload.toString("utf8", 6);
        return {
          type: "session-state",
          pid: pid > 0 ? pid : undefined,
          busy,
          wait: {
            kind: "nested",
            prompt,
          },
        };
      }
      throw new Error(`unknown session-state kind ${waitKind}`);
    }
    default:
      return undefined;
  }
}

function parseOutputPayload(payload: Buffer): {
  stream: "stdout" | "stderr";
  data: Buffer;
} {
  if (payload.length === 0) {
    return {
      stream: "stdout",
      data: Buffer.alloc(0),
    };
  }

  if (payload[0] === 0 || payload[0] === 1) {
    return {
      stream: payload[0] === 1 ? "stderr" : "stdout",
      data: Buffer.from(payload.subarray(1)),
    };
  }

  return {
    stream: "stdout",
    data: Buffer.from(payload),
  };
}

function createFrame(kind: number, requestId: number, payload: Buffer): Buffer {
  assertBackendFrameSize(payload.length);
  const frame = Buffer.allocUnsafe(FRAME_HEADER_LEN + payload.length);
  frame.writeUInt32LE(payload.length, 0);
  frame.writeUInt16LE(kind, 4);
  frame.writeUInt16LE(0, 6);
  frame.writeUInt32LE(requestId, 8);
  payload.copy(frame, FRAME_HEADER_LEN);
  return frame;
}

// Keep fragments on the owning socket. A workspace frame can span hundreds
// of reads. Join them once the validated frame length has arrived.
export function createBackendFrameReader() {
  let fragments: Buffer[] = [];
  let received = 0;
  let required = 0;
  return (chunk: Buffer): Omit<BackendFrameParseResult, "carry"> => {
    if (received) {
      fragments.push(chunk);
      received += chunk.length;
      if (received < required) return { events: [], output: [] };
      chunk = Buffer.concat(fragments, received);
      fragments = [];
    }
    const { carry, ...result } = parseBackendFrames(chunk);
    received = carry.length;
    if (received) {
      fragments.push(carry);
      required = received < FRAME_HEADER_LEN ? FRAME_HEADER_LEN : FRAME_HEADER_LEN + carry.readUInt32LE(0);
    }
    return result;
  };
}

export function parseBackendFrames(
  chunk: Buffer,
  carry: Buffer = Buffer.alloc(0)
): BackendFrameParseResult {
  const combined =
    carry.length === 0 ? chunk : Buffer.concat([carry, chunk], carry.length + chunk.length);
  const events: BackendControlEvent[] = [];
  const output: Array<{
    stream: "stdout" | "stderr";
    data: Buffer;
  }> = [];
  let cursor = 0;

  while (cursor + FRAME_HEADER_LEN <= combined.length) {
    const payloadLength = combined.readUInt32LE(cursor);
    const kind = combined.readUInt16LE(cursor + 4);
    if (payloadLength > MAX_BACKEND_FRAME_BYTES) {
      return { events, output, carry: Buffer.alloc(0), error: "Backend frame exceeds size limit" };
    }
    const frameLength = FRAME_HEADER_LEN + payloadLength;
    if (cursor + frameLength > combined.length) {
      break;
    }

    const requestId = combined.readUInt32LE(cursor + 8);
    const payload = combined.subarray(cursor + FRAME_HEADER_LEN, cursor + frameLength);

    try {
      if (kind === FrameKind.Output) {
        output.push(parseOutputPayload(payload));
      } else {
        const event = parseControlFrame(kind, requestId, payload);
        if (event) {
          events.push(event);
        } else {
          return {
            events,
            output,
            carry: Buffer.alloc(0),
            error: `Unknown backend frame kind ${kind}`,
          };
        }
      }
    } catch (error) {
      return {
        events,
        output,
        carry: Buffer.alloc(0),
        error:
          error instanceof Error
            ? `Invalid backend frame ${kind}: ${error.message}`
            : `Invalid backend frame ${kind}`,
      };
    }

    cursor += frameLength;
  }

  return {
    events,
    output,
    carry: Buffer.from(combined.subarray(cursor)),
  };
}

export function encodeSubmitFrame(code: string): Buffer {
  return createFrame(FrameKind.Submit, 0, Buffer.from(code, "utf8"));
}

export function encodeReplyInputFrame(text: string): Buffer {
  return createFrame(FrameKind.ReplyInput, 0, Buffer.from(text, "utf8"));
}

export function encodeInterruptFrame(): Buffer {
  return createFrame(FrameKind.Interrupt, 0, Buffer.alloc(0));
}

export function encodeSetWidthFrame(columns: number): Buffer {
  const payload = Buffer.allocUnsafe(4);
  payload.writeUInt32LE(Math.max(1, Math.floor(columns)), 0);
  return createFrame(FrameKind.SetWidth, 0, payload);
}

export function encodeDialogResultFrame(result: BackendDialogResult): Buffer {
  switch (result.kind) {
    case "choose-file": {
      if (!result.path) {
        return createFrame(FrameKind.DialogResult, 0, Buffer.from([0, 0]));
      }
      assertBackendFrameSize(6 + Buffer.byteLength(result.path, "utf8"));
      const pathPayload = Buffer.from(result.path, "utf8");
      const payload = Buffer.allocUnsafe(2 + 4 + pathPayload.length);
      payload[0] = 0;
      payload[1] = 1;
      payload.writeUInt32LE(pathPayload.length, 2);
      pathPayload.copy(payload, 6);
      return createFrame(FrameKind.DialogResult, 0, payload);
    }
    case "edit-expression":
      return createFrame(
        FrameKind.DialogResult,
        0,
        Buffer.from([1, result.completed ? 1 : 0])
      );
    case "edit-files":
      return createFrame(
        FrameKind.DialogResult,
        0,
        Buffer.from([2, result.completed ? 1 : 0])
      );
  }
}

export function encodeParseStatusRequestFrame(
  requestId: number,
  code: string
): Buffer {
  return createFrame(FrameKind.ParseStatusRequest, requestId, Buffer.from(code, "utf8"));
}

export function encodeShutdownFrame(): Buffer {
  return createFrame(FrameKind.Shutdown, 0, Buffer.alloc(0));
}

export function encodeMemberNamesRequestFrame(requestId: number, query: MemberInspectionQuery): Buffer {
  if (query.steps.length > 12 || (["source", "source-value", "binding"].includes(query.target) && (query.steps.length !== 0 || query.utf8ByteEscapes)) || query.root.length === 0 ||
      Buffer.byteLength(query.root, "utf8") > 4096) {
    throw new Error("invalid member inspection request");
  }
  if (query.target === "source-value" && !query.searchPath) {
    throw new Error("value source inspection requires search-path lookup");
  }
  const encodeString = (value: string): Buffer => {
    const bytes = Buffer.from(value, "utf8");
    if (!bytes.length || bytes.length > 4096 || value.includes("\0")) throw new Error("invalid member name");
    const result = Buffer.allocUnsafe(4 + bytes.length);
    result.writeUInt32LE(bytes.length, 0);
    bytes.copy(result, 4);
    return result;
  };
  if (query.target === "workspace" && (query.root !== ".GlobalEnv" || query.steps.length || query.utf8ByteEscapes || query.searchPath)) {
    throw new Error("workspace inspection only supports the global environment");
  }
  const targetCodes: Record<MemberInspectionTarget, number> = { "$": 0, "@": 1, "[": 2, "[[": 3, source: 4, arguments: 5, binding: 6, "source-value": 7, workspace: 10 };
  const stepCodes = {
    field: 0, slot: 1, index: 2, "named-index": 3,
    "slice-index": 4, "slice-name": 5, "variable-index": 6, "variable-slice": 7,
  } as const;
  const target = query.classMetadata && query.searchPath && (query.target === "$" || query.target === "@")
    ? targetCodes[query.target] + 8 : targetCodes[query.target];
  const parts: Buffer[] = [Buffer.from([target |
    (query.utf8ByteEscapes ? 0x80 : 0) | (query.searchPath ? 0x40 : 0), query.steps.length]), encodeString(query.root)];
  for (const step of query.steps) {
    if ("index" in step) {
      if (!Number.isSafeInteger(step.index) || step.index < 1 || step.index > 100000) {
        throw new Error("invalid member index");
      }
      const part = Buffer.allocUnsafe(5);
      part[0] = stepCodes[step.kind];
      part.writeUInt32LE(step.index, 1);
      parts.push(part);
    } else {
      parts.push(Buffer.from([stepCodes[step.kind]]), encodeString(step.name));
    }
  }
  return createFrame(FrameKind.MemberNamesRequest, requestId, Buffer.concat(parts));
}
