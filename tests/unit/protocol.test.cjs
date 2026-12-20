const assert = require("node:assert/strict");
const { test } = require("node:test");
const loadSource = require("../helpers/load-source.cjs");
const protocol = loadSource("src/Runtime/backend/backendProtocol.ts");

function frame(kind, payload, id = 0) {
  const header = Buffer.alloc(12);
  header.writeUInt32LE(payload.length);
  header.writeUInt16LE(kind, 4);
  header.writeUInt32LE(id, 8);
  return Buffer.concat([header, payload]);
}

test("backend frames survive every socket split boundary", () => {
  const bytes = Buffer.concat([
    frame(8, Buffer.from([0, ...Buffer.from("日本語\n")])),
    frame(8, Buffer.from([1, ...Buffer.from("error\n")])),
    frame(4, Buffer.from([0])),
    frame(11, Buffer.from([2, 0, 0, 0]), 42),
    frame(20, Buffer.from([123, 0, 0, 0, 1, 0])),
  ]);
  const expected = protocol.parseBackendFrames(bytes);
  assert.deepEqual(expected.events, [
    { type: "prompt", kind: "main" },
    { type: "parse-status-result", requestId: 42, status: 2 },
    { type: "session-state", pid: 123, busy: true, wait: { kind: "none" } },
  ]);
  assert.equal(expected.output[0].data.toString(), "日本語\n");
  assert.equal(expected.output[1].stream, "stderr");
  for (let split = 0; split <= bytes.length; split++) {
    const first = protocol.parseBackendFrames(bytes.subarray(0, split));
    const second = protocol.parseBackendFrames(bytes.subarray(split), first.carry);
    assert.equal(first.error ?? second.error, undefined);
    assert.equal(second.carry.length, 0);
    assert.deepEqual([...first.events, ...second.events], expected.events);
    assert.deepEqual([...first.output, ...second.output], expected.output);
  }
});

test("a socket reassembles large fragmented frames and preserves surrounding frames", () => {
  const read = protocol.createBackendFrameReader();
  const body = Buffer.alloc(2 * 1024 * 1024, 65);
  const bytes = Buffer.concat([frame(4, Buffer.from([0])), frame(8, Buffer.concat([Buffer.from([0]), body])),
    frame(11, Buffer.from([2, 0, 0, 0]), 42)]);
  let offset = 17; // The prompt and four bytes of the next frame header.
  const first = read(bytes.subarray(0, offset));
  assert.deepEqual(first.events, [{ type: "prompt", kind: "main" }]);
  for (; offset < bytes.length - 4096; offset += 4096) {
    assert.deepEqual(read(bytes.subarray(offset, offset + 4096)), { events: [], output: [] });
  }
  const end = read(bytes.subarray(offset));
  assert.deepEqual(end.output, [{ stream: "stdout", data: body }]);
  assert.deepEqual(end.events, [{ type: "parse-status-result", requestId: 42, status: 2 }]);
  const header = Buffer.alloc(12);
  header.writeUInt32LE(protocol.MAX_BACKEND_FRAME_BYTES + 1);
  read(header.subarray(0, 5));
  assert.match(read(header.subarray(5)).error, /size limit/);
});

test("workspace decoding keeps completion data from protocol 4 hosts with extra metadata", () => {
  const count = n => Buffer.from([n, 0, 0, 0]);
  const text = s => Buffer.concat([count(s.length), Buffer.from(s)]);
  const list = (...items) => Buffer.concat([count(items.length), ...items.map(text)]);
  const payload = Buffer.concat([
    Buffer.from([16]), list("package:base"), list("base", "stats"),
    text("df"), text("list"), text("1"), text(""), list("data.frame"), list("field"), list(), list("2", "1"),
    text("fn"), text("closure"), text("1"), text("function(x)"), list(), list(), list(), list(),
  ]);
  const parsed = protocol.parseBackendFrames(frame(26, payload, 12));
  assert.equal(parsed.error, undefined);
  const { result } = parsed.events[0];
  assert.equal(result.status, "workspace");
  assert.deepEqual(Object.keys(result.data).sort(), ["globalenv", "search"]);
  assert.deepEqual(result.data.search, ["package:base"]);
  assert.deepEqual(result.data.globalenv.df, { type: "list", class: ["data.frame"], names: ["field"], str: "" });
  assert.deepEqual(result.data.globalenv.fn, { type: "closure", class: [], str: "function(x)" });
});

test("invalid frames report errors; incomplete frames remain buffered", () => {
  assert.match(protocol.parseBackendFrames(frame(65535, Buffer.alloc(0))).error, /Unknown/);
  assert.match(protocol.parseBackendFrames(frame(4, Buffer.alloc(0))).error, /Invalid/);
  assert.match(protocol.parseBackendFrames(frame(16, Buffer.from([2]))).error, /truncated/);
  const partial = frame(8, Buffer.from("output")).subarray(0, 14);
  assert.deepEqual(protocol.parseBackendFrames(partial).carry, partial);
});

test("oversized incoming backend frames fail without retaining the announced payload", () => {
  const header = Buffer.alloc(12);
  header.writeUInt32LE(16 * 1024 * 1024 + 1);
  header.writeUInt16LE(8, 4);
  const result = protocol.parseBackendFrames(header);
  assert.match(result.error, /size limit/);
  assert.equal(result.carry.length, 0);
});

test("commands use the Rust wire format and UTF-8 byte lengths", () => {
  assert.deepEqual(protocol.encodeSubmitFrame("日本語"), frame(12, Buffer.from("日本語")));
  assert.deepEqual(protocol.encodeReplyInputFrame("yes"), frame(13, Buffer.from("yes")));
  assert.deepEqual(protocol.encodeParseStatusRequestFrame(42, "x["), frame(10, Buffer.from("x["), 42));
  assert.deepEqual(protocol.encodeSetWidthFrame(80), frame(15, Buffer.from([80, 0, 0, 0])));
  assert.deepEqual(protocol.encodeInterruptFrame(), frame(14, Buffer.alloc(0)));
  assert.deepEqual(protocol.encodeShutdownFrame(), frame(17, Buffer.alloc(0)));
  assert.deepEqual(protocol.encodeDialogResultFrame({ kind: "choose-file" }), frame(18, Buffer.from([0, 0])));
});

test("outbound commands enforce Rust's 16 MiB payload limit using UTF-8 bytes", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const rust = fs.readFileSync(path.join(__dirname, "../../sidecar/pty-host/src/protocol.rs"), "utf8");
  const rustLimit = /const MAX_FRAME_BYTES: usize = 16 \* 1024 \* 1024;/;
  assert.match(rust, rustLimit, "Rust and TypeScript must have matching frame limits");
  const max = protocol.MAX_BACKEND_FRAME_BYTES;
  assert.equal(max, 16 * 1024 * 1024);
  assert.equal(protocol.encodeSubmitFrame("x".repeat(max)).readUInt32LE(0), max);
  // The encoder validates the actual UTF-8 Buffer length after encoding.
  // Multibyte input at the boundary remains valid without a second byteLength scan.
  const boundary = "🙂".repeat(max / 4);
  assert.equal(protocol.encodeSubmitFrame(boundary).readUInt32LE(0), max);
  assert.equal(protocol.encodeReplyInputFrame(boundary).readUInt32LE(0), max);
  assert.equal(protocol.encodeParseStatusRequestFrame(1, boundary).readUInt32LE(0), max);
  for (const encode of [
    (text) => protocol.encodeSubmitFrame(text),
    (text) => protocol.encodeReplyInputFrame(text),
    (text) => protocol.encodeParseStatusRequestFrame(1, text),
  ]) {
    assert.throws(() => encode("x".repeat(max + 1)), /16 MiB backend frame limit.*Nothing was sent/);
    assert.throws(() => encode("🙂".repeat(max / 4) + "a"), /16 MiB backend frame limit/);
  }
  assert.equal(protocol.encodeDialogResultFrame({ kind: "choose-file", path: "x".repeat(max - 6) }).readUInt32LE(0), max);
  assert.throws(
    () => protocol.encodeDialogResultFrame({ kind: "choose-file", path: "x".repeat(max - 5) }),
    /16 MiB backend frame limit/
  );
});

function pathPayload(paths) {
  const chunks = [Buffer.alloc(4)];
  chunks[0].writeUInt32LE(paths.length);
  for (const value of paths) {
    const encoded = Buffer.from(value, "utf8");
    const len = Buffer.alloc(4);
    len.writeUInt32LE(encoded.length);
    chunks.push(len, encoded);
  }
  return Buffer.concat(chunks);
}

test("library-path control frames preserve ordered paths, Unicode and removals", () => {
  const snapshots = [
    ["C:/用户/library", "C:/base/library"],
    ["C:/base/library", "C:/用户/library"],
    ["C:/base/library"],
  ];
  const bytes = Buffer.concat(snapshots.map(paths => frame(21, pathPayload(paths))));
  const expected = snapshots.map(paths => ({ type: "library-paths", paths }));
  for (let split = 0; split <= bytes.length; split++) {
    const first = protocol.parseBackendFrames(bytes.subarray(0, split));
    const second = protocol.parseBackendFrames(bytes.subarray(split), first.carry);
    assert.equal(first.error ?? second.error, undefined);
    assert.deepEqual([...first.events, ...second.events], expected);
  }
});

test("library-path snapshots reject malformed and unbounded lists", () => {
  const extra = Buffer.concat([pathPayload(["/base"]), Buffer.from([1])]);
  assert.match(protocol.parseBackendFrames(frame(21, extra)).error, /payload length/);
  const tooMany = Buffer.alloc(4);
  tooMany.writeUInt32LE(257);
  assert.match(protocol.parseBackendFrames(frame(21, tooMany)).error, /too many library paths/);
  assert.match(protocol.parseBackendFrames(frame(21, Buffer.from([1, 0]))).error, /truncated/);
  assert.match(protocol.parseBackendFrames(frame(21, Buffer.alloc(128 * 1024 + 5))).error, /size limit/);
});
