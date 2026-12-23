const { Terminal } = require("@xterm/headless");
const loadSource = require("./load-source.cjs");

// Exercise production keyboard handling, completion state and rendering with
// a headless terminal in place of the VS Code UI.
function createTerminal(t, columns = 80, rows = 24, trigger = "typing", settings = {}) {
  const scrollCommands = [];
  const { RTerminal } = loadSource("src/Terminal/rTerminal.ts", {
    "./history": { HistoryManager: class { load() {} setSearchNoDuplicates() {} } },
    "./rendering/consoleSyntax": { ConsoleSyntax: class {
      setSource() {}
      highlightLines(lines) { return lines; }
    } },
    "./rTerminal/lang": { RTermLang: class {
      constructor(options) { this.options = options; }
      cancelCompletion() {}
      updateInput() {}
      refineInlineCompletion() {}
    } },
    vscode: {
      EventEmitter: class {
        event = listener => { this.listener = listener; };
        fire(value) { this.listener?.(value); }
      },
      window: { onDidChangeActiveColorTheme() {} },
      commands: { executeCommand(command) { scrollCommands.push(command); return Promise.resolve(); } },
      workspace: { onDidChangeConfiguration() {}, getConfiguration: () => ({ get: (key, fallback) =>
        key in settings ? settings[key] : key === "completionUI" ? "inline" : key === "inlineCompletion.trigger" ? trigger : fallback }) },
    },
  });
  const screen = new Terminal({ cols: columns, rows, allowProposedApi: true });
  const terminal = new RTerminal({ rArgs: [], vscodeR: { kind: "disabled" } },
    "", undefined, undefined, { folder: "" });
  Object.assign(terminal, {
    mode: "ready", promptReady: true, promptVisible: true, dimensions: { columns, rows },
    applyCompletion(selection) { this.accepted = selection; },
    handleEnterKey() { this.submitted = this.inputState.text; },
  });
  terminal.syncReplayTerminalSize();
  terminal.onDidWrite(text => screen._core._writeBuffer.writeSync(text));
  terminal.renderer.setContinuationPrompt("   ");
  screen.onData(data => terminal.handleInput(data));
  t.after(() => {
    terminal.dismissInlineCompletion(false);
    terminal.terminalState.dispose();
    screen.dispose();
  });
  return { terminal, screen, scrollCommands };
}

module.exports = { createTerminal };
