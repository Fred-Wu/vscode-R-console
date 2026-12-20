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
  staticAnalysis = false, sourceBinding?: NativeSourceBinding, unmaskedInput?: string
) {
  const text = document.getText();
  const hasContext = !!sourceBinding || text.includes("(") || text.includes("[") || text.includes("|>") || text.includes("%>%");
  const contextOffset = hasContext ? document.offsetAt(serverPosition) : 0;
  const syntax = getCompletionSyntax(text, contextOffset);
  const call = syntax.call;
  const pipe = syntax.pipe;
  const bracket = syntax.bracket;
  // A block inside an argument may mask the start of a completed call in
  // runtime mode. Recover only its stored head and names at the same offset.
  const chain = (unmaskedInput ?? text).includes("(") && /[$@]/.test(text)
    ? (unmaskedInput ? getCompletionSyntax(unmaskedInput, document.offsetAt(serverPosition)) : syntax).member?.chain
    : undefined;
  // Projected package qualifications decide whether a live binding still
  // shadows this callable. All supplemental parameters use the same document.
  let opaquePosition: vscode.Position | undefined;
  if (staticAnalysis && sourceBinding && sourceBinding.body === undefined) {
    const before = text.slice(0, contextOffset), line = before.split("\n").at(-1)!;
    const visible = getCompletionContext(line, line.length, before, text.slice(contextOffset), syntax);
    const receiverContext = getStaticFallbackContext(line, line.length, before, text.slice(contextOffset), visible, syntax) ?? visible;
    const receiver = receiverContext && storedCompletionReceiver(receiverContext, text, contextOffset, syntax);
    const root = visible?.objectName && parseRuntimeMemberQuery(visible.objectName)?.root;
    if (sourceBinding.opaqueReceiver && root === sourceBinding.name) {
      opaquePosition = serverPosition;
    }
    if (receiver?.name === sourceBinding.name && (sourceBinding.opaqueReceiver || receiver.target !== "binding")) {
      opaquePosition = document.positionAt(receiver.start);
    }
  }
  return {
    ...client.code2ProtocolConverter.asCompletionParams(document, serverPosition, context),
    ...(staticAnalysis ? { rConsoleStaticAnalysis: true } : {}),
    ...(chain ? { rConsoleMethodChain: chain } : {}),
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
