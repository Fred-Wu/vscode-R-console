const assert = require("node:assert/strict");
const { test } = require("node:test");
const loadSource = require("../helpers/load-source.cjs");
const { session } = require("../helpers/persistent-session.cjs");

function fixture({ answer, selection, failClose = false, broker } = {}) {
  const calls = [];
  const old = [session({ protocolVersion: 2, cwd: "/project-a" }), session({ protocolVersion: 2, cwd: "/project-b" })];
  const registry = {
    ...(broker ? { nativeHelper: '/helper' } : {}),
    legacySessions: old,
    resolveLegacySession: async entry => entry,
    forgetLegacySession(entry) { calls.push(["forget", entry]); return true; },
  };
  const values = new Map();
  const state = { get: (key, fallback) => values.get(key) ?? fallback, update: async (key, value) => values.set(key, value) };
  const vscode = {
    window: {
      activeTextEditor: { document: { uri: { fsPath: "/unrelated-project/file.R" } } },
      showWarningMessage: async (...args) => { calls.push(["warning", ...args]); return answer?.(...args); },
      showQuickPick: async (items, options) => {
        calls.push(["pick", items, options]);
        if (selection === -1) return undefined;
        if (selection === undefined) return items.filter(item => item.picked);
        return (Array.isArray(selection) ? selection : [selection]).map(index => items[index]);
      },
      showErrorMessage: (message) => { calls.push(["error", message]); },
      createTerminal: () => { throw new Error("must not create a replacement console"); },
    },
  };
  const api = loadSource("src/Terminal/rTerminal/legacySessionNotice.ts", {
    vscode,
    ...(broker ? {
      '../../Runtime/sessions/sessionFailure': broker.native,
      '../../Runtime/sessions/windowsRuntimeSelection': broker.runtime,
    } : {}),
    "../../Runtime/sessions/legacySession": {
      closeLegacySession: async (entry, _helper, selected) => {
        calls.push(["close", entry]);
        if (typeof failClose === "function" ? failClose(entry, old) : failClose) throw new Error("not stopped");
        if (broker) {
          const info = entry.terminal.runtime;
          const prepared = await (selected ?? broker.selection('shutdown')).prepare(info, undefined, undefined,
            { port: info.port, protocolVersion: info.protocolVersion });
          prepared.credential.fill(0); prepared.release();
        }
      },
    },
  });
  return { ...api, registry, state, calls, old };
}

test("close selects the saved session regardless of editor focus without a second confirmation", async () => {
  const f = fixture({ selection: 1, answer: () => "Close Old Session" });
  await f.manageLegacySessions(f.registry);
  assert.deepEqual(f.calls.filter(([kind]) => kind === "close" || kind === "forget"), [["close", f.old[1]], ["forget", f.old[1]]]);
  assert.equal(f.calls.filter(([kind]) => kind === "warning").length, 1);
  const items = f.calls.find(([kind]) => kind === "pick")[1];
  assert.equal(items[1].detail, undefined, "shutdown-only records need no startup directory");
  assert.match(items[1].label, /^R Console \(\d+\)$/);
});

test("Cancel leaves the process and registry alone without opening a picker", async () => {
  const f = fixture({ answer: () => "Cancel" });
  await f.manageLegacySessions(f.registry);
  assert.equal(f.calls.some(([kind]) => ["close", "forget", "pick"].includes(kind)), false);
});

test("multiple old sessions are all preselected and confirmation closes them all", async () => {
  const f = fixture({ answer: () => "Close Old Session" });
  await f.manageLegacySessions(f.registry);
  const [, items, options] = f.calls.find(([kind]) => kind === "pick");
  assert.equal(options.canPickMany, true);
  assert.equal(items.length, 2);
  assert.ok(items.every(item => item.picked === true));
  assert.deepEqual(f.calls.filter(([kind]) => kind === "close" || kind === "forget"),
    f.old.flatMap(entry => [["close", entry], ["forget", entry]]));
});

test("unchecking every session closes nothing", async () => {
  const f = fixture({ selection: [], answer: () => "Close Old Session" });
  await f.manageLegacySessions(f.registry);
  assert.equal(f.calls.some(([kind]) => kind === "close" || kind === "forget"), false);
});

test("one failed shutdown retains that record and does not prevent closing the other selections", async () => {
  const f = fixture({ answer: () => "Close Old Session", failClose: (entry, old) => entry === old[0] });
  await f.manageLegacySessions(f.registry);
  assert.deepEqual(f.calls.filter(([kind]) => kind === "close" || kind === "forget"),
    [["close", f.old[0]], ["close", f.old[1]], ["forget", f.old[1]]]);
  assert.equal(f.calls.filter(([kind]) => kind === "error").length, 1);
});

test("cancelling session selection leaves every old session untouched", async () => {
  const f = fixture({ selection: -1, answer: () => "Close Old Session" });
  await f.manageLegacySessions(f.registry);
  assert.equal(f.calls.some(([kind]) => kind === "close" || kind === "forget"), false);
});

test("a failed shutdown retains the record", async () => {
  const f = fixture({ failClose: true, answer: () => "Close Old Session" });
  await f.manageLegacySessions(f.registry);
  assert.equal(f.calls.some(([kind]) => kind === "forget"), false);
  assert.ok(f.calls.some(([kind]) => kind === "error"));
});

test('confirmed legacy shutdown reports cleanup once without claiming R could not close', async () => {
  const f = fixture({ selection: 0, answer: () => 'Close Old Session' });
  f.registry.forgetLegacySession = (_entry, reportErrors = true) => {
    if (reportErrors) f.calls.push(['error', 'Saved session cleanup failed (EACCES).']);
    return false;
  };
  await f.manageLegacySessions(f.registry);
  const errors = f.calls.filter(([kind]) => kind === 'error');
  assert.equal(errors.length, 1);
  assert.doesNotMatch(errors[0][1], /Could not close/);
  assert.match(errors[0][1], /has stopped; saved-file cleanup is pending/);
});

test("a single old session needs only the protocol-change popup with Close and Cancel", async () => {
  const f = fixture({ answer: () => "Close Old Session" });
  f.registry.legacySessions = [f.old[0]];
  await f.manageLegacySessions(f.registry);
  const warnings = f.calls.filter(([kind]) => kind === "warning");
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0][1], "The R Console connection protocol has changed. Older sessions cannot reconnect. Close old sessions now, or leave them running and start a new R Console.");
  assert.deepEqual(warnings[0].slice(2), ["Close Old Session", "Cancel"]);
  assert.equal(f.calls.some(([kind]) => kind === "pick"), false);
  assert.deepEqual(f.calls.filter(([kind]) => kind === "close" || kind === "forget"), [["close", f.old[0]], ["forget", f.old[0]]]);
});

test("a runtime change reuses Close and Cancel without claiming the protocol changed", async () => {
  let confirmed = false;
  const f = fixture({ answer: () => confirmed ? "Close Old Session" : "Cancel" });
  const old = session();
  await f.manageLegacySessions(f.registry, [old]);
  assert.equal(f.calls.length, 1);
  assert.match(f.calls[0][1], /runtime has changed/);
  assert.doesNotMatch(f.calls[0][1], /protocol/);
  assert.deepEqual(f.calls[0].slice(2), ["Close Old Session", "Cancel"]);
  confirmed = true;
  await f.manageLegacySessions(f.registry, [old]);
  assert.deepEqual(f.calls.slice(2), [["close", old], ["forget", old]]);
});

test("an authenticated older session gets the same management popup and close action", async () => {
  const f = fixture({ answer: () => "Close Old Session" });
  const old = session({ protocolVersion: 2 });
  f.registry.legacySessions = [old];
  await f.manageLegacySessions(f.registry);
  assert.equal(f.calls.filter(([kind]) => kind === "warning").length, 1);
  assert.deepEqual(f.calls.find(([kind]) => kind === "warning").slice(2), ["Close Old Session", "Cancel"]);
  assert.deepEqual(f.calls.filter(([kind]) => kind === "close" || kind === "forget"), [["close", old], ["forget", old]]);
});

test("declining upgrade then closing the old console view runs verified shutdown", async () => {
  let close = false;
  const f = fixture({ answer: () => close ? "Close Old Session" : "Cancel" });
  f.registry.legacySessions = [f.old[0]];
  await f.manageLegacySessions(f.registry);
  assert.equal(f.calls.some(([kind]) => kind === "close"), false);
  close = true;
  await f.closeLegacyConsoleView(f.registry, f.old[0].terminal.runtime.pid);
  assert.deepEqual(f.calls.filter(([kind]) => kind === "close" || kind === "forget"),
    [["close", f.old[0]], ["forget", f.old[0]]]);
  assert.match(f.calls.filter(([kind]) => kind === "warning").at(-1)[1], /cannot be reattached/);
});

test("closing an unknown or ambiguous old PID never sends shutdown", async () => {
  const f = fixture({ answer: () => "Close Old Session" });
  await f.closeLegacyConsoleView(f.registry, undefined);
  await f.closeLegacyConsoleView(f.registry, f.old[0].terminal.runtime.pid + 1);
  await f.closeLegacyConsoleView(f.registry, f.old[0].terminal.runtime.pid);
  assert.equal(f.calls.some(([kind]) => kind === "close" || kind === "forget"), false);
});

test("cancelled manual close leaves old shutdown credentials intact", async () => {
  const f = fixture({ answer: () => "Cancel" });
  f.registry.legacySessions = [f.old[0]];
  await f.closeLegacyConsoleView(f.registry, f.old[0].terminal.runtime.pid);
  assert.equal(f.calls.some(([kind]) => kind === "close" || kind === "forget"), false);
});

test("failed manual shutdown retains credentials and reports error", async () => {
  const f = fixture({ answer: () => "Close Old Session", failClose: true });
  f.registry.legacySessions = [f.old[0]];
  await f.closeLegacyConsoleView(f.registry, f.old[0].terminal.runtime.pid);
  assert.equal(f.calls.filter(([kind]) => kind === "close").length, 1);
  assert.equal(f.calls.some(([kind]) => kind === "forget"), false);
  assert.ok(f.calls.some(([kind]) => kind === "error"));
});


test('historical credentials are resolved only after explicit shutdown confirmation', async () => {
  let confirmed = false;
  const f = fixture({ answer: () => confirmed ? 'Close Old Session' : 'Cancel' });
  f.registry.legacySessions = [f.old[0]];
  let resolutions = 0;
  f.registry.resolveLegacySession = async entry => { resolutions++; return entry; };
  await f.manageLegacySessions(f.registry);
  assert.equal(resolutions, 0);
  confirmed = true;
  await f.manageLegacySessions(f.registry);
  assert.equal(resolutions, 1);
});

for (const route of ['notice', 'view']) test(`confirmed old-session ${route} Close retries a failed helper launch using one helper`,
  { skip: process.platform !== 'win32' }, async () => {
    let blocked = true, old, confirmed = true;
    const broker = require('../helpers/broker-helper.cjs').fixture(({ stage, input, reply }) => {
      const info = old.find(entry => entry.terminal.runtime.sessionId === input.toString('ascii', 20)).terminal.runtime;
      reply(stage === 1 ? info : Buffer.alloc(32));
    }, () => blocked ? Object.assign(Error('denied'), { code: 'EACCES' }) : undefined);
    const f = fixture({ broker, answer: () => confirmed ? 'Close Old Session' : 'Cancel' });
    old = f.old;
    if (route === 'view') f.registry.legacySessions = [old[0]];
    const info = old[0].terminal.runtime;
    const background = () => broker.selection('shutdown').prepare(info, undefined, undefined,
      { port: info.port, protocolVersion: info.protocolVersion });
    const close = () => route === 'notice' ? f.manageLegacySessions(f.registry) : f.closeLegacyConsoleView(f.registry, info.pid);
    await assert.rejects(background(), { stage: 'launch' });
    assert.equal(broker.launches.length, 1);
    await close();
    assert.equal(broker.launches.length, 2, 'confirmed Close tries one new helper');
    assert.equal(f.calls.some(([kind]) => kind === 'forget'), false);
    blocked = false;
    await assert.rejects(background(), { stage: 'launch' });
    assert.equal(broker.launches.length, 2);
    confirmed = false; await close();
    assert.equal(broker.launches.length, 2, 'Cancel leaves helper launches blocked');
    confirmed = true; await close();
    assert.equal(broker.launches.length, 3, 'selected old sessions share the successful helper');
    assert.equal(f.calls.filter(([kind]) => kind === 'forget').length, f.registry.legacySessions.length);
    assert.equal(broker.native.nativeHostLaunchPaused('/helper'), false);
  });
