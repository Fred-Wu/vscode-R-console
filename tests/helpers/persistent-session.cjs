const { randomUUID } = require("node:crypto");

function session({ pid = process.pid, cwd = "/original/project", protocolVersion = 4, ...runtime } = {}) {
  return {
    terminalName: "Saved console",
    location: { kind: "panel" },
    terminal: {
      options: { rPath: "/R/bin/R", rArgs: ["--quiet"], bracketedPaste: true, cwd },
      runtime: { sessionId: randomUUID(), port: 12345, pid, protocolVersion,
        ...(protocolVersion === 2 ? { authToken: "a".repeat(64) } : {}), ...runtime },
      ui: {
        replay: { lines: ["R> x <- 42"], finalRow: 0, cursorRow: 0, cursorCol: 0 },
        replayColumns: 80, replayRows: 24, mode: "ready", promptKind: "main",
        promptReady: true, promptVisible: true, replyPromptText: "", pendingPromptToken: false,
        pendingInitialPromptGap: false, lastWriteEndedWithNewline: true, hasReceivedOutput: true,
        backendChildPid: pid,
      },
    },
  };
}
// Tests inspecting the empty file must wait for the optional background attempt.
function trackReplayCreation(t, storage) {
  const { mock } = t.mock.method(storage.replay, "create");
  return () => Promise.all(mock.calls.map(call => call.result));
}

module.exports = { session, trackReplayCreation };
