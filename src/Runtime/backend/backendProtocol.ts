const FRAME_HEADER_LEN = 12;
export const BACKEND_PROTOCOL_VERSION = 4;
export const MAX_BACKEND_FRAME_BYTES = 16 * 1024 * 1024;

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
  | "member-inspection-package-owner"
  | "member-inspection-dollar-class"
  | "member-inspection-workspace"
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

export type MemberInspectionTarget =
  | "$" | "dollar-class" | "@" | "[" | "[[" | "source" | "arguments" | "binding" | "source-value"
  | "function-binding" | "workspace" | "columns" | "row-dollar" | "row-double-bracket";

export type RuntimeBinding = { type: string; class: string[]; str?: string };

export type RuntimeWorkspace = {
  search: string[];
  // Absent when enumeration exceeded the inspector's budget. An empty map
  // is a successful inspection of an empty global environment.
  globalenv?: Record<string, RuntimeBinding>;
};

export type DollarClass = {
  packageName: string;
  version: string;
  packagePath: string;
  classes: string[];
  dispatchIndex?: number;
  fieldClasses?: { name: string; classes: string[] }[];
  boundMethods?: { name: string; parameters: string[] }[];
};

export type MemberInspectionResult =
  | { status: "workspace"; workspace: RuntimeWorkspace }
  | { status: "available"; names: string[]; dollarClass?: DollarClass; kinds?: number[];
      bracketKind?: "data.frame" | "data.table"; multipleColumns?: boolean }
  | { status: "missing" }
  | { status: "not-callable" }
  | { status: "package"; packageName?: string }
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
  packageOwner?: boolean;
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
    value === "member-inspection-package-owner" ||
    value === "member-inspection-dollar-class" ||
    value === "member-inspection-workspace" ||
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
      if (payload.length > 1024 * 1024 || payload.length === 0 || payload[0] > 19) {
        throw new Error("invalid member inspection result");
      }
      if (payload[0] === 18) {
        const { values: search, offset } = parseStringArray(payload, 2, true);
        if (payload[1] > 1 || (!payload[1] && offset !== payload.length) ||
            search.length > 128 || search.some(name => !/^package:[A-Za-z][A-Za-z0-9.]*$/.test(name))) {
          throw new Error("invalid workspace search path");
        }
        const globalenv: NonNullable<RuntimeWorkspace["globalenv"]> = Object.create(null);
        let pos = offset;
        for (let count = 0; pos < payload.length; count++) {
          const row = parseStringArray(payload, pos, true);
          const [name, type, ...classes] = row.values;
          const callable = type === "closure" || type === "builtin" || type === "special";
          const signature = callable ? classes.shift() : undefined;
          if (count >= 1000 || !name || !type || classes.length > 128 || Object.hasOwn(globalenv, name) ||
              (callable && (signature === undefined || (signature && !signature.startsWith("function(")))) ||
              row.values.some(value => value.includes("\0") || Buffer.byteLength(value) > 4096)) {
            throw new Error("invalid workspace binding");
          }
          globalenv[name] = { type, class: classes, ...(signature ? { str: signature } : {}) };
          pos = row.offset;
        }
        const workspace = payload[1] ? { search, globalenv } : { search };
        return { type: "member-names-result", requestId, result: { status: "workspace", workspace } };
      }
      if (payload[0] === 15) {
        const packageName = payload.subarray(1).toString("utf8");
        if (payload.length > 4097 || !/^[A-Za-z][A-Za-z0-9.]*$/.test(packageName)) {
          throw new Error("invalid member inspection result package");
        }
        return { type: "member-names-result", requestId, result: { status: "package", packageName } };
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
      if (![1, 7, 8, 16, 17, 19].includes(payload[0])) {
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
      let dollarClass: DollarClass | undefined;
      const fields = new Map<number, string[]>();
      if (payload[0] === 16 || payload[0] === 17) {
        const readMetadata = (prefix = 0) => {
          const size = parseU32(payload, offset) - prefix;
          if (size < (prefix ? 1 : 0) || size > 128) throw new Error("invalid member metadata size");
          const descriptor = parseStringArray(payload, offset, true);
          if (descriptor.values.some(s => !s || s.includes("\0") || Buffer.byteLength(s) > 4096)) {
            throw new Error("invalid dollar class descriptor");
          }
          offset = descriptor.offset;
          return descriptor.values;
        };
        const [packageName, version, packagePath, ...classes] = readMetadata(3);
        dollarClass = { packageName, version, packagePath, classes };
        if (payload[0] === 17) {
          const dispatchIndex = payload[offset++];
          if (dispatchIndex >= classes.length) throw new Error("invalid dollar dispatch index");
          if (dispatchIndex) dollarClass.dispatchIndex = dispatchIndex;
          const count = parseU32(payload, offset);
          if (!count || count > 1000) throw new Error("invalid field metadata count");
          offset += 4;
          const start = offset;
          for (let i = 0; i < count; i++) {
            const index = parseU32(payload, offset);
            if (fields.has(index)) throw new Error("duplicate field metadata");
            offset += 4;
            fields.set(index, readMetadata());
            if (offset - start > 65536) throw new Error("field metadata exceeds inspection limit");
          }
        }
      }
      const count = parseU32(payload, offset);
      if (count > 1000) throw new Error("too many inspected members");
      const parsed = parseStringArray(payload, offset, fields.size > 0);
      const trailing = payload.subarray(parsed.offset);
      if ((trailing.length !== 0 && trailing.length !== parsed.values.length) ||
          trailing.some(kind => kind > 3) ||
          parsed.values.some(name => Buffer.byteLength(name, "utf8") > 4096)) {
        throw new Error("invalid inspected member names");
      }
      if (dollarClass) {
        for (const [index, values] of fields) {
          const name = parsed.values[index];
          if (!name || name.includes("\0")) throw new Error("invalid inspected field");
          if (trailing[index] === 1 && new Set(values).size === values.length) {
            (dollarClass.boundMethods ??= []).push({ name, parameters: values });
          } else if (trailing[index] === 0 && values.length) {
            (dollarClass.fieldClasses ??= []).push({ name, classes: values });
          } else throw new Error("invalid field metadata");
        }
      }
      return { type: "member-names-result", requestId, result: {
        status: "available", names: parsed.values,
        ...(dollarClass ? { dollarClass } : {}),
        ...(trailing.length ? { kinds: [...trailing] } : {}),
        ...(payload[0] === 7 ? { bracketKind: "data.frame" as const } :
          payload[0] === 19 ? { bracketKind: "data.frame" as const, multipleColumns: true } :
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
  if (query.target === "workspace" && (query.root !== ".GlobalEnv" || query.steps.length || query.utf8ByteEscapes)) {
    throw new Error("invalid workspace inspection request");
  }
  const rootOnly = ["source", "source-value", "binding", "function-binding"].includes(query.target);
  if (query.steps.length > 12 || (rootOnly && query.steps.length !== 0) ||
      ((rootOnly || query.target === "dollar-class") && query.utf8ByteEscapes) || query.root.length === 0 ||
      Buffer.byteLength(query.root, "utf8") > 4096) {
    throw new Error("invalid member inspection request");
  }
  if ((query.packageOwner && !query.searchPath) || ((query.target === "function-binding" || query.target === "dollar-class") && !query.packageOwner)) {
    throw new Error("package owner inspection requires negotiated search-path lookup");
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
  const targetCodes: Record<MemberInspectionTarget, number> = {
    "$": 0, "@": 1, "[": 2, "[[": 3, source: 4, arguments: 5, binding: 6, "source-value": 7,
    "function-binding": 8, "dollar-class": 9, workspace: 10, columns: 11, "row-dollar": 12, "row-double-bracket": 13,
  };
  const stepCodes = {
    field: 0, slot: 1, index: 2, "named-index": 3,
    "slice-index": 4, "slice-name": 5, "variable-index": 6, "variable-slice": 7,
  } as const;
  // Flags are negotiated separately for persistent backends.
  const parts: Buffer[] = [Buffer.from([targetCodes[query.target] |
    (query.utf8ByteEscapes ? 0x80 : 0) | (query.searchPath ? 0x40 : 0) |
    (query.packageOwner ? 0x20 : 0), query.steps.length]), encodeString(query.root)];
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
