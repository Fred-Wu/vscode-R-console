import { getCompletionContext, getStaticFallbackContext } from "../context/syntax";
import { storedCompletionReceiver } from "../static/sourceReceiver";
import { parseRuntimeMemberQuery } from "../context/runtimeMembers";
import type { NativeSourceBinding } from "../static/nativeStaticProvider";
import type * as vscode from "vscode";
import type { LanguageClient } from "vscode-languageclient/node";
import { getCompletionSyntax } from "../context/contextParser";

// Supplemental syntax belongs to the console adapter. Standard completion
// position and document contents remain available to the native LSP handler.
export function createCompletionParams(
  client: LanguageClient, document: vscode.TextDocument,
  serverPosition: vscode.Position, context: vscode.CompletionContext,
  staticAnalysis = false, sourceBinding?: NativeSourceBinding
) {
  const text = document.getText();
  const hasContext = staticAnalysis || text.includes("(") || text.includes("[") || text.includes("|>") || text.includes("%>%");
  const contextOffset = hasContext ? document.offsetAt(serverPosition) : 0;
  const syntax = getCompletionSyntax(text, contextOffset);
  const call = syntax.call;
  const pipe = syntax.pipe;
  const bracket = syntax.bracket;
  // Projected package qualifications decide whether a live binding still
  // shadows this callable. All supplemental parameters use the same document.
  let opaquePosition: vscode.Position | undefined;
  let draftReceiver: { name: string; position: vscode.Position } | undefined;
  // Without an assignment there is no draft receiver definition to verify.
  const opaque = sourceBinding && sourceBinding.body === undefined;
  if (staticAnalysis && (opaque || syntax.prefixTokens.some(t =>
    ["<-", "<<-", "=", "->", "->>"].includes(t.value)))) {
    const before = text.slice(0, contextOffset), line = before.split("\n").at(-1)!;
    const visible = getCompletionContext(line, line.length, before, text.slice(contextOffset), syntax);
    const receiverContext = getStaticFallbackContext(line, line.length, before, text.slice(contextOffset), visible, syntax) ?? visible;
    const receiver = receiverContext && storedCompletionReceiver(receiverContext, text, contextOffset, syntax);
    if (sourceBinding?.opaqueReceiver && visible?.objectName &&
        parseRuntimeMemberQuery(visible.objectName)?.root === sourceBinding.name) {
      opaquePosition = serverPosition;
    }
    if (receiver) {
      if (opaque && receiver.name === sourceBinding.name &&
          (sourceBinding.opaqueReceiver || receiver.target !== "binding")) {
        opaquePosition = document.positionAt(receiver.start);
      } else if (receiver.start > 0 && receiverContext?.kind !== "argument") {
        draftReceiver = { name: receiver.name, position: document.positionAt(receiver.start) };
      }
    }
  }
  return {
    ...client.code2ProtocolConverter.asCompletionParams(document, serverPosition, context),
    ...(staticAnalysis ? { rConsoleStaticAnalysis: true } : {}),
    ...(draftReceiver ? { rConsoleDraftReceiver: draftReceiver } : {}),
    ...(opaquePosition ? { rConsoleOpaqueFunction: sourceBinding!.name,
      rConsoleOpaqueFunctionPosition: opaquePosition } : {}),
    ...(bracket ? {
      rConsoleDataObject: bracket.objectName,
      rConsoleSubscriptOperator: bracket.operator,
      rConsoleSubscriptTags: bracket.argumentTags,
      ...(bracket.argumentName ? { rConsoleSubscriptArgument: bracket.argumentName } : {}),
    } : {}),
    ...((call?.argumentTags || call?.argumentValue)
      ? { rConsoleCall: call.name } : {}),
    ...(call?.packageLoader ? { rConsolePackageLoader: call.argumentValue?.quote ? "quoted" : "bare" } : {}),
    ...(call?.argumentTags
      ? { rConsoleArgumentTags: call.argumentTags } : {}),
    ...(call?.argumentValue ? {
      rConsoleArgument: call.argumentValue.name,
      rConsoleValueTags: call.argumentValue.argumentTags,
      rConsolePrefix: call.argumentValue.prefix,
    } : {}),
    ...(pipe?.prefix === "" ? { rConsoleEmptyPipe: true } : {}),
  };
}
