const assert = require("node:assert/strict");
const vscode = require("vscode");

suite("Extension Host Smoke Test", () => {
  test("activates R Console only through a contributed command and registers core commands", async () => {
    const dependency = vscode.extensions.getExtension("REditorSupport.r");
    assert.ok(dependency, "vscode-R extension dependency was not installed");

    const extension = vscode.extensions.getExtension("RConsole.vsc-r-console");
    assert.ok(extension, "R Console extension was not loaded");

    assert.equal(extension.isActive, false, "VS Code startup must leave R Console inactive");
    for (const language of ["r", "rmd"]) {
      const document = await vscode.workspace.openTextDocument({ language, content: "# activation check" });
      await vscode.window.showTextDocument(document);
    }
    await new Promise(resolve => setTimeout(resolve, 1000));
    assert.equal(extension.isActive, false, "R and Rmd editors must leave R Console inactive");
    await vscode.commands.executeCommand("r-console.insertPipeOperator");
    assert.equal(extension.isActive, true);
    const settings = vscode.workspace.getConfiguration("r.console");
    assert.equal(settings.inspect("externalMathLibraryFolder")?.defaultValue, "");
    assert.equal(settings.inspect("inlineCompletion.minCharacters")?.defaultValue, 3);
    assert.equal(settings.inspect("inlineCompletion.acceptOnEnter")?.defaultValue, true);

    const commands = await vscode.commands.getCommands(true);
    for (const command of [
      "r-console.createTerminal",
      "r-console.createTerminalSide",
      "r-console.createTerminalWithExternalMath",
      "r-console.managePersistentSessions",
      "r-console.insertPipeOperator",
      "r-console.triggerCompletion",
      "r-console.searchHistory",
      "r-console.clearHistory",
      "r-console.restoreDefaultName",
    ]) {
      assert.ok(commands.includes(command), `${command} was not registered`);
    }
  });
});
