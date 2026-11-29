const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { test } = require("node:test");
const loadSource = require("../helpers/load-source.cjs");

function fixture(t, exchangeSessionRecord) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "r-console-discovery-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const keys = loadSource("src/Runtime/sessionRegistryKey.ts");
  const { RuntimeSessionReconnectStore } = loadSource("src/Runtime/sessionReconnectStore.ts", {
    os: { tmpdir: () => directory },
    "./sessionRegistryKey": { ...keys, exchangeSessionRecord },
  });
  const add = (pid = process.pid, extra = {}) => {
    const sessionId = randomUUID();
    const file = path.join(directory, `r-console-session-${sessionId}.json`);
    fs.writeFileSync(file, JSON.stringify({ pid, port: 1234, protocolVersion: 4, ...extra }));
    return { sessionId, pid, file };
  };
  return { directory, add, store: new RuntimeSessionReconnectStore("native-helper") };
}

test("discovery treats bootstrap fields as hints and accepts only matching broker identities", async t => {
  const calls = [];
  const { add, store } = fixture(t, async (identity, scope, value, helper) => {
    calls.push({ identity, scope, value, helper });
    return { terminal: { runtime: { ...identity, authToken: "memory-only" } } };
  });
  const { file, ...identity } = add(process.pid, { authToken: "forged", endpoint: "\\\\remote\\pipe" });
  const records = await store.load("a".repeat(64));
  assert.deepEqual(records, [{ terminal: { runtime: { ...identity, authToken: "memory-only" } } }]);
  assert.deepEqual(calls, [{ identity, scope: "a".repeat(64), value: undefined, helper: "native-helper" }]);
});

test("failed and mismatched brokers cannot hide a healthy runtime", async t => {
  let rejected, mismatch;
  const { add, store } = fixture(t, async identity => {
    if (identity.sessionId === rejected) throw new Error("Other window or unavailable");
    return { terminal: { runtime: { ...identity, pid: identity.sessionId === mismatch ? process.pid + 1 : process.pid } } };
  });
  rejected = add().sessionId; mismatch = add().sessionId;
  const healthy = add();
  assert.deepEqual((await store.load("a".repeat(64))).map(record => record.terminal.runtime),
    [{ sessionId: healthy.sessionId, pid: process.pid }]);
});

test("malformed, oversized and invalid-identity discovery files never reach the broker", async t => {
  const { directory, add, store } = fixture(t, () => assert.fail("untrusted discovery candidate"));
  add(-1); add("1");
  fs.writeFileSync(add().file, "{bad");
  fs.writeFileSync(add().file, "x".repeat(4097));
  fs.mkdirSync(path.join(directory, `r-console-session-${randomUUID()}.json`));
  assert.deepEqual(await store.load("a".repeat(64)), []);
});

test("discovery limits broker concurrency and candidate count", async t => {
  let active = 0, peak = 0, calls = 0;
  const { add, store } = fixture(t, async identity => {
    calls++; peak = Math.max(peak, ++active);
    await new Promise(resolve => setTimeout(resolve, 1)); active--;
    return { terminal: { runtime: identity } };
  });
  for (let index = 0; index < 260; index++) add();
  assert.equal((await store.load("a".repeat(64))).length, 256);
  assert.equal(calls, 256); assert.equal(peak, 4);
});
