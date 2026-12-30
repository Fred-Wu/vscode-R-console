// Live-session fallback only: languageserver 0.3.22 has no data-mask provider
// for with/subset/dplyr, as verified by native protocol integration tests.
// Native scope fields, when available, suppress this fallback's runtime probes.
import { TokenType, tokenize, continuesExpressionLine, isNameAccessor, isCompleteIdentifier, type Token } from "../../syntax/lexer";
import type { QualifiedCompletionContext } from "./contextParser";
import type { CompletionContext } from "../types";
import { decodeRArgumentName, parseRuntimeMemberQuery } from "./runtimeMembers";

const DATA_MASK_PACKAGES: Record<string, string> = {
  with: "base", subset: "base", transform: "base", within: "base",
  mutate: "dplyr", filter: "dplyr", select: "dplyr", summarize: "dplyr",
  summarise: "dplyr", arrange: "dplyr", group_by: "dplyr",
};
const DATA_MASK_ARGUMENTS: Record<string, string> = {
  with: "data", within: "data", subset: "x", transform: "_data",
};

type DataScope = { dataObjectName: string; pipeReceiver?: string } & Pick<CompletionContext, "columnSlice" | "subscriptScope">;

// Subscript arguments arrive right to left. Only commas at the outer
// bracket depth separate dimensions, and drop is an option in either slot.
function columnSelection(parts: Token[][]): { slice?: string | null; explicit?: boolean; mayDrop?: boolean } | undefined {
  const option = parts.find(part => part[1]?.value === "=" && decodeRArgumentName(part[0].value) === "drop");
  const dimensions = parts.filter(part => part !== option);
  if (dimensions.length > 2) return;
  // Only i can name a row filter. In particular, j can replace the
  // entire schema even when it is the only argument inside the brackets.
  if (dimensions.some(part => part[1]?.value === "=" && decodeRArgumentName(part[0].value) !== "i")) return;
  const column = dimensions[0];
  const explicit = dimensions.length === 2;
  const mayDrop = explicit && !(option?.length === 3 && option[2].value === "FALSE");
  if (!column?.length) return { mayDrop };
  // A scalar j normally drops the data-frame dimension.
  if (mayDrop) return;
  return { explicit, slice: column.length === 1 ? `[${column[0].value}]` : null };
}

function dataReceiver(object: QualifiedCompletionContext | undefined, subscriptScope = false): DataScope | undefined {
  if (!object) return;
  if (!object.hasSubscript) return { dataObjectName: object.objectName };
  const tokens = tokenize(object.objectName).filter(token =>
    token.type !== TokenType.EOF && token.type !== TokenType.Newline && token.type !== TokenType.Comment);
  let end = object.objectName.length;
  let depth = 0;
  let stop = tokens.length;
  const indices: Token[][] = [];
  const slices: (string | null)[] = [];
  let explicitColumn = false;
  let drop: "input" | "projected" | undefined;
  for (let i = tokens.length - 1; i >= 0; i--) {
    const token = tokens[i];
    if (depth === 0 && token.type !== TokenType.RightBracket) break;
    if (token.type === TokenType.RightBracket || token.type === TokenType.RightParen || token.type === TokenType.RightBrace) {
      if (depth === 0) stop = i;
      depth += token.value.length;
    } else if (depth === 1 && token.type === TokenType.Comma) {
      if (indices.length === 2) return;
      indices.push(tokens.slice(i + 1, stop));
      stop = i;
    } else if (token.type === TokenType.LeftBracket || token.type === TokenType.LeftParen || token.type === TokenType.LeftBrace) {
      depth -= token.value.length;
      if (depth !== 0) continue;
      if (token.value !== "[") break;
      end = token.position;
      indices.push(tokens.slice(i + 1, stop));
      const selection = columnSelection(indices);
      indices.length = 0;
      if (!selection) return;
      if (selection.explicit) explicitColumn = true;
      // Scanning backwards, a column selection to the left of [i, ]
      // determines the width at the point where R may drop a dimension.
      if (selection.mayDrop) drop ??= "input";
      if (selection.slice !== undefined) {
        if (drop) drop = "projected";
        slices.push(selection.slice);
      }
    }
  }
  const receiver = object.objectName.slice(0, end);
  const base = parseRuntimeMemberQuery(receiver);
  if (!base) return;
  if (!slices.length && !drop) return { dataObjectName: receiver };
  const path = receiver + slices.reverse().join("");
  const query = slices.includes(null) ? undefined : parseRuntimeMemberQuery(path);
  if (explicitColumn && !query) return;
  // Use the same guarded positional traversal as direct $ and bracket
  // completion. Inside an index expression the input supplies the scope.
  if (!drop && !subscriptScope && !explicitColumn &&
      query?.steps.slice(base.steps.length).every(step => step.kind === "slice-index")) {
    return { dataObjectName: path };
  }
  return { dataObjectName: receiver, columnSlice: { path: query ? path : undefined, explicit: explicitColumn, drop } };
}

/** Resolve only active data scopes. Completed calls and earlier statements
 * cannot contribute columns; delimiters in literals and comments are inert. */
export function getDataCompletionScope(code: string, sourceTokens: Token[],
  getQualifiedCompletionContext: (code: string, tokens: Token[]) => QualifiedCompletionContext | undefined,
  receiver?: Pick<QualifiedCompletionContext, "baseObject" | "basePosition">): DataScope | null | undefined {
  type Frame = { opening?: string; index: number; dataArgument?: string; pipe?: number; lastPipeIndex?: number; pipeInput?: number };
  const frames: Frame[] = [{ index: -1 }];
  const tokens: Token[] = [];
  let lineBreak = false;
  for (const token of sourceTokens) {
    if (token.type === TokenType.EOF) break;
    if (token.type === TokenType.Comment) continue;
    if (token.type === TokenType.Newline) { lineBreak = true; continue; }
    const frame = frames.at(-1)!;
    const previous = tokens.at(-1);
    const continues = continuesExpressionLine(lineBreak, frame.opening, previous);
    if (!continues) frame.pipe = undefined;
    lineBreak = false;
    const index = tokens.length;
    tokens.push(token);
    if (token.type === TokenType.Operator && (token.value === "|>" || token.value === "%>%")) {
      frame.pipe ??= token.position;
      frame.lastPipeIndex = index;
    } else if (token.type === TokenType.Comma || token.type === TokenType.Semicolon || token.type === TokenType.Else ||
        (token.type === TokenType.Operator && !isNameAccessor(token) && token.value !== ":" && token.value !== "^")) {
      // A lower-precedence operator ends the pipe at this depth. Operators
      // inside its arguments or indices belong to their own frames.
      frame.pipe = undefined;
    } else if ([TokenType.LeftParen, TokenType.LeftBracket, TokenType.LeftBrace].includes(token.type)) {
      const call = token.type === TokenType.LeftParen && continues && previous?.type === TokenType.Identifier
        ? previous.value : undefined;
      let head = index - 1;
      if (call) while (head >= 2 && isNameAccessor(tokens[head - 1]) && isCompleteIdentifier(tokens[head - 2])) head -= 2;
      const accessor = tokens[index - 2];
      const qualified = isNameAccessor(accessor);
      const masksData = !!call && Object.hasOwn(DATA_MASK_PACKAGES, call) &&
        (!qualified || ((accessor.value === "::" || accessor.value === ":::") &&
          head === index - 3 && tokens[head].value === DATA_MASK_PACKAGES[call]));
      const operator = tokens[head - 1];
      const pipeInput = call && operator?.type === TokenType.Operator && (operator.value === "|>" || operator.value === "%>%")
        ? frame.pipe : undefined;
      for (const opening of token.value) frames.push({ opening, index,
        dataArgument: masksData ? DATA_MASK_ARGUMENTS[call!] ?? ".data" : undefined, pipeInput });
    } else if ([TokenType.RightParen, TokenType.RightBracket, TokenType.RightBrace].includes(token.type)) {
      for (const closing of token.value) {
        if (frames.length === 1 || frames.pop()?.opening !== ({ ")": "(", "]": "[", "}": "{" }[closing])) return undefined;
      }
    }
  }
  if (lineBreak && !continuesExpressionLine(true, frames.at(-1)?.opening, tokens.at(-1))) {
    frames.at(-1)!.pipe = undefined;
  }
  const objectBefore = (position: number) => getQualifiedCompletionContext(code.slice(0, position) + "$", [
    ...sourceTokens.filter(token => token.position < position && token.type !== TokenType.EOF),
    { type: TokenType.Operator, value: "$", position },
  ]);
  const pipeScope = (first: number, last: Token) => {
    // A filter can preserve names while changing every row. Keep the
    // original receiver for a placeholder that extracts a value.
    if (last.position !== first) return null;
    const input = objectBefore(first);
    const scope = dataReceiver(input);
    return input && scope ? { ...scope, pipeReceiver: input.objectName } : null;
  };
  // A direct extraction binds only the token immediately after the pipe.
  // Magrittr also binds dot in every nested call, index and block in its RHS.
  if (receiver?.baseObject === "." || receiver?.baseObject === "_") {
    const dot = receiver.baseObject === ".";
    for (let i = frames.length - 1; i >= 0; i--) {
      const { pipe, lastPipeIndex } = frames[i];
      if (pipe === undefined || lastPipeIndex === undefined || tokens[lastPipeIndex].value !== (dot ? "%>%" : "|>")) continue;
      if (tokens[lastPipeIndex + 1]?.position === receiver.basePosition || (dot && i + 1 < frames.length)) {
        return pipeScope(pipe, tokens[lastPipeIndex]);
      }
    }
    return;
  }
  const ordinaryCallPipes = new Set<number>();
  for (const frame of frames.reverse()) {
    if (frame.pipe !== undefined && frame.lastPipeIndex !== undefined && !ordinaryCallPipes.has(frame.pipe)) {
      const operator = tokens[frame.lastPipeIndex];
      const placeholder = operator.value === "|>" ? "_" : ".";
      if (tokens[frame.lastPipeIndex + 1]?.value !== placeholder) return;
      return pipeScope(frame.pipe, operator);
    }
    // A direct pipe target receives its data before explicitly written
    // arguments. A nested data-mask call can establish its own object instead.
    if (frame.pipeInput !== undefined) {
      if (frame.dataArgument) return dataReceiver(objectBefore(frame.pipeInput));
      // Passing an object as the first argument does not expose its columns.
      ordinaryCallPipes.add(frame.pipeInput);
    }
    if (frame.opening === "[") {
      const input = objectBefore(tokens[frame.index].position);
      if (input?.baseObject === "_" || input?.baseObject === ".") continue;
      const scope = dataReceiver(input, true);
      return scope && { ...scope, subscriptScope: true };
    }
    if (frame.dataArgument) {
      let start = frame.index + 1, depth = 0;
      let positional: Token[] | undefined, named: Token[] | undefined;
      for (let index = start; index < tokens.length; index++) {
        const token = tokens[index];
        if (token.type === TokenType.Comma && depth === 0) {
          const argument = tokens.slice(start, index);
          if (argument[1]?.type === TokenType.Operator && argument[1].value === "=") {
            if (argument[0].value.replace(/^[`"']|[`"']$/g, "") === frame.dataArgument) named = argument.slice(2);
          } else positional ??= argument;
          start = index + 1;
        } else if ([TokenType.LeftParen, TokenType.LeftBracket, TokenType.LeftBrace].includes(token.type)) depth += token.value.length;
        else if ([TokenType.RightParen, TokenType.RightBracket, TokenType.RightBrace].includes(token.type)) depth -= token.value.length;
      }
      const argument = named ?? positional;
      if (argument?.length) {
        const first = argument[0].position, last = argument.at(-1)!;
        const expression = code.slice(first, last.position + last.value.length);
        const object = getQualifiedCompletionContext(expression + "$",
          [...argument.map(token => ({ ...token, position: token.position - first })),
            { type: TokenType.Operator, value: "$", position: expression.length }]);
        // Only a whole receiver is safe: never use the suffix of f() or a + b.
        const receiverTokens = object && tokenize(object.objectName)
          .filter(token => token.type !== TokenType.Newline && token.type !== TokenType.Comment && token.type !== TokenType.EOF);
        if (object && receiverTokens?.length === argument.length &&
            receiverTokens.every((token, index) => token.value === argument[index].value)) {
          return dataReceiver(object);
        }
        return undefined;
      }
    }
  }
  return undefined;
}

