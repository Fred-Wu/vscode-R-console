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

type DataScope = { dataObjectName: string } & Pick<CompletionContext, "columnSlice" | "subscriptScope">;
type Receiver = Pick<QualifiedCompletionContext, "objectName" | "baseObject" | "basePosition"> & {
  operator: QualifiedCompletionContext["operator"] | "[" | "[[";
};
type Pipe = { indices: number[]; computed: boolean };

export function isMagrittrDot(name: string): boolean {
  return name === "." || (name.startsWith("`") && decodeRArgumentName(name) === ".");
}

// R groups special infix operators and pipes left-to-right. Ranges,
// powers and unary signs also bind before a pipe. In any of these
// cases a trailing stored path alone cannot identify the pipe input.
function bindsBeforePipe(token: Token, previous: Token | undefined, continues: boolean): boolean {
  if (token.type !== TokenType.Operator) return false;
  if (token.value === ":" || token.value === "^" || token.value.startsWith("%")) return true;
  if (token.value === "*") return previous?.value === "*" && previous.position + 1 === token.position;
  if (token.value !== "+" && token.value !== "-") return false;
  return !continues || !previous || ![TokenType.Identifier, TokenType.Number, TokenType.String, TokenType.RawString,
    TokenType.RightParen, TokenType.RightBracket, TokenType.RightBrace].includes(previous.type);
}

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

function dataReceiver(object: Pick<QualifiedCompletionContext, "objectName" | "hasSubscript"> | undefined,
  subscriptScope = false): DataScope | undefined {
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
export function getDataScopes(code: string, sourceTokens: Token[],
  getQualifiedCompletionContext: (code: string, tokens: Token[]) => QualifiedCompletionContext | undefined) {
  type Frame = { opening?: string; index: number; dataArgument?: string; pipe?: Pipe;
    pipeInput?: Pipe; computed?: boolean; dotFormal?: boolean; dotBody?: number };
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
    if (frame.dotBody !== undefined && (token.type === TokenType.Comma || token.type === TokenType.Semicolon ||
        (!continues && frame.dotBody !== tokens.length))) frame.dotBody = undefined;
    if (!continues) {
      frame.pipe = undefined;
      frame.computed = false;
    }
    lineBreak = false;
    const index = tokens.length;
    tokens.push(token);
    // A one-sided formula argument can bind its own dot, like function(.).
    if (token.value === "~" && (index === frame.index + 1 || previous?.type === TokenType.Comma ||
        previous?.value === "=")) frame.dotBody = index + 1;
    if (token.type === TokenType.Operator && (token.value === "|>" || token.value === "%>%")) {
      frame.pipe ??= { indices: [], computed: !!frame.computed };
      frame.pipe.indices.push(index);
    } else if (bindsBeforePipe(token, previous, continues)) {
      if (token.value.startsWith("%")) frame.pipe = undefined;
      frame.computed = true;
    } else if (token.type === TokenType.Comma || token.type === TokenType.Semicolon || token.type === TokenType.Else ||
        (token.type === TokenType.Operator && !isNameAccessor(token))) {
      // A lower-precedence operator ends the pipe at this depth. Operators
      // inside its arguments or indices belong to their own frames.
      frame.pipe = undefined;
      frame.computed = false;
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
        dotFormal: opening === "(" && (previous?.type === TokenType.Function || previous?.value === "\\") ? false : undefined,
        dataArgument: masksData ? DATA_MASK_ARGUMENTS[call!] ?? ".data" : undefined, pipeInput });
    } else if ([TokenType.RightParen, TokenType.RightBracket, TokenType.RightBrace].includes(token.type)) {
      for (const closing of token.value) {
        const closed = frames.pop();
        if (!closed || !frames.length || closed.opening !== ({ ")": "(", "]": "[", "}": "{" }[closing])) return undefined;
        if (closed.dotFormal) frames.at(-1)!.dotBody = index + 1;
      }
    } else if (frame.dotFormal !== undefined && (index === frame.index + 1 || previous?.type === TokenType.Comma) &&
        token.type === TokenType.Identifier && isMagrittrDot(token.value)) {
      frame.dotFormal = true;
    }
  }
  if (lineBreak && !continuesExpressionLine(true, frames.at(-1)?.opening, tokens.at(-1))) {
    frames.at(-1)!.pipe = undefined;
  }
  const objectBefore = (position: number, receiverTokens = sourceTokens.filter(token =>
    token.position < position && token.type !== TokenType.EOF)) => getQualifiedCompletionContext(code.slice(0, position) + "$", [
    ...receiverTokens,
    { type: TokenType.Operator, value: "$", position },
  ]);
  // Fold completed extractions into one receiver path. A data mask can
  // retain column hints through calls such as subset(), but a later
  // extraction requires the exact value produced by the preceding stage.
  const pipeReceiver = ({ indices, computed }: Pipe, dataMask = false) => {
    if (computed) return;
    const input = objectBefore(tokens[indices[0]].position);
    // A bare dot on the left of %>% creates a functional sequence.
    if (!input || (tokens[indices[0]].value === "%>%" && isMagrittrDot(input.objectName))) return;
    let throughCall = false;
    for (let i = 1; i < indices.length; i++) {
      const previous = indices[i - 1];
      const root = tokens[previous + 1];
      const placeholder = tokens[previous].value === "|>" ? root.value === "_" : isMagrittrDot(root.value);
      if (!placeholder) {
        if (!dataMask) return;
        throughCall = true;
        continue;
      }
      if (throughCall) return;
      const selection = objectBefore(tokens[indices[i]].position, tokens.slice(previous + 1, indices[i]));
      if (!selection || selection.basePosition !== root.position || selection.objectName === selection.baseObject) return;
      input.objectName += selection.objectName.slice(selection.baseObject.length);
      input.hasSubscript ||= selection.hasSubscript;
    }
    return input;
  };
  // Resolve placeholders from the inside out, including an outer dot used
  // as the input of a nested native pipe. Undefined means an ordinary name,
  // null means a bound placeholder whose input cannot be inspected.
  const resolvePlaceholder = (object: Omit<Receiver, "operator">) => {
    let resolved: QualifiedCompletionContext | undefined;
    let dotRoot: { start: number; replaced: number; suffix: string } | undefined;
    for (let i = frames.length - 1; i >= 0; i--) {
      const current = resolved ?? object;
      const dot = isMagrittrDot(current.baseObject);
      if (!dot && current.baseObject !== "_") break;
      const { pipe, dotBody, dotFormal } = frames[i];
      const lastPipeIndex = pipe?.indices.at(-1);
      // A callback formal shadows the outer pipe. A new pipe inside
      // that callback can still introduce its own placeholder.
      const localDot = dotFormal || dotBody !== undefined;
      if (dot && localDot && (dotBody === undefined || lastPipeIndex === undefined ||
          lastPipeIndex < dotBody || current.basePosition < tokens[lastPipeIndex].position || tokens[lastPipeIndex].value !== "%>%")) return null;
      if (pipe === undefined || lastPipeIndex === undefined || tokens[lastPipeIndex].value !== (dot ? "%>%" : "|>")) continue;
      const direct = tokens[lastPipeIndex + 1]?.position === current.basePosition;
      const child = frames[i + 1];
      // Magrittr evaluates a parenthesized RHS in the caller first.
      if (dot && child?.opening === "(" && child.index === lastPipeIndex + 1) {
        if (localDot) return null;
        continue;
      }
      if (!direct && !(dot && child && tokens[child.index].position < current.basePosition)) continue;
      const input = pipeReceiver(pipe);
      if (!input || (localDot && isMagrittrDot(input.baseObject))) return null;
      const suffix = current.objectName.slice(current.baseObject.length);
      // A nested native pipe can consume .$field. Expand just the dot
      // and leave both the field and native extraction in the source.
      if (dot) dotRoot ??= { start: current.basePosition, replaced: current.baseObject.length, suffix };
      resolved = { ...input, objectName: input.objectName + suffix,
        hasSubscript: input.hasSubscript || suffix.includes("[") };
    }
    if (!resolved) return;
    const projection = dotRoot && { start: dotRoot.start, replaced: dotRoot.replaced,
      text: resolved.objectName.slice(0, resolved.objectName.length - dotRoot.suffix.length) };
    return { ...resolved, projection };
  };
  return { code, tokens, frames, getQualifiedCompletionContext, objectBefore, pipeReceiver, resolvePlaceholder };
}

export function getDataCompletionScope(scopes: NonNullable<ReturnType<typeof getDataScopes>>,
  receiver?: Receiver): DataScope | null | undefined {
  const { code, tokens, frames, getQualifiedCompletionContext, objectBefore, pipeReceiver, resolvePlaceholder } = scopes;
  if (receiver) {
    const input = resolvePlaceholder(receiver);
    if (input === null) return null;
    const objectName = input?.objectName ?? receiver.objectName;
    // Keep stored paths on the native traversal. For a computed row filter,
    // use the same input as with() and require live evidence of row indexing.
    if (objectName.endsWith("]") && ["$", "[", "[["].includes(receiver.operator)) {
      if (parseRuntimeMemberQuery(objectName)) return input ? { dataObjectName: objectName } : undefined;
      const scope = dataReceiver({ objectName, hasSubscript: true });
      if (scope && input && receiver.objectName === receiver.baseObject) {
        // A projected frame can keep a stored column path even though
        // the row dimension was removed. Verify [ before using that path.
        if (scope.columnSlice?.path) return scope;
        if (!scope.columnSlice) return { ...scope, columnSlice: { path: scope.dataObjectName, explicit: false } };
      }
      if (scope && !scope.columnSlice?.explicit) {
        return { dataObjectName: scope.dataObjectName,
          columnSlice: { explicit: false, rowSelection: objectName } };
      }
    }
    if (!input) return;
    // A filter can preserve names while changing every row. Nested
    // extraction needs the full path to the selected values.
    if (receiver.objectName !== receiver.baseObject) {
      return parseRuntimeMemberQuery(input.objectName) ? { dataObjectName: input.objectName } : null;
    }
    return dataReceiver(input) ?? null;
  }
  const scopeFor = (object: QualifiedCompletionContext | undefined, subscript = false) => {
    if (!object) return;
    const input = resolvePlaceholder(object);
    if (input === null) return;
    return dataReceiver(input ?? object, subscript);
  };
  const ordinaryCallPipes = new Set<Pipe>();
  for (let i = frames.length - 1; i >= 0; i--) {
    const frame = frames[i];
    if (frame.pipe !== undefined && !ordinaryCallPipes.has(frame.pipe)) return;
    // A direct pipe target receives its data before explicitly written
    // arguments. A nested data-mask call can establish its own object instead.
    if (frame.pipeInput !== undefined) {
      if (frame.dataArgument) return scopeFor(pipeReceiver(frame.pipeInput, true));
      // Passing an object as the first argument does not expose its columns.
      ordinaryCallPipes.add(frame.pipeInput);
    }
    if (frame.opening === "[") {
      const scope = scopeFor(objectBefore(tokens[frame.index].position), true);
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
          return scopeFor({ ...object, basePosition: first + object.basePosition });
        }
        return undefined;
      }
    }
  }
  return undefined;
}

