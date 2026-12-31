import * as vscode from "vscode";
import { getCallOpenings, tokenizeForHighlighting } from "../syntax/parser";
import { runtimeCompletionText } from "../completion/sources/runtimeDocument";
import { backtickRName } from "../completion/context/rText";
import { magrittrReceiver } from "../completion/static/sourceReceiver";
import type { NativeSourceBinding } from "../completion/static/nativeStaticProvider";

const VIRTUAL_DOCUMENT_SCHEME = "r-console";

function sanitizePathPart(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]/g, "_");
}

export class VirtualRDocument {
  readonly uri: vscode.Uri;
  readonly languageId = "r";
  version = 1;
  private text: string;
  private lineOffsets: number[] | undefined;
  private selections: { start: number; name: string; packageName: string }[] = [];
  private projectedDocument: VirtualRDocument | undefined;

  constructor(private readonly id: string, initialText = "") {
    this.uri = vscode.Uri.parse(
      `${VIRTUAL_DOCUMENT_SCHEME}://${sanitizePathPart(id)}/console.R`
    );
    this.text = initialText;
  }

  update(nextText: string): void {
    if (nextText === this.text) {
      return;
    }
    this.selections = this.getSelections(nextText);
    this.text = nextText;
    this.lineOffsets = undefined;
    this.version += 1;
  }

  selectFunction(start: number, insertedText: string, packageName?: string): void {
    this.selections = this.selections.filter((selection) =>
      selection.start + selection.name.length <= start || selection.start >= start + insertedText.length
    );
    const token = tokenizeForHighlighting(insertedText)[0];
    if (packageName && token?.position === 0 && (token.kind === "function" || token.kind === "identifier")) {
      this.selections.push({ start, name: token.value, packageName });
      this.selections.sort((a, b) => a.start - b.start);
    }
  }

  project(content: string, staticAnalysis = true, cursor?: vscode.Position,
    sourceBinding?: NativeSourceBinding, masked: readonly string[] = []) {
    // Picker previews must not change the selections saved with the actual input.
    const visible = new VirtualRDocument(this.id, content);
    const selections = this.getSelections(content);
    const openings = selections.length ? getCallOpenings(content) : undefined;
    const position = visible.offsetAt(cursor ?? visible.positionAt(content.length));
    const dot = magrittrReceiver(content, position, staticAnalysis);
    const edits = selections.filter(selection => openings?.has(selection.start + selection.name.length))
      .map(selection => ({ start: selection.start, text: `${selection.packageName}::`, replaced: 0 }));
    if (dot) {
      edits.push(dot);
      edits.sort((a, b) => a.start - b.start);
    }
    const parts: string[] = [];
    let previous = 0;
    for (const edit of edits) {
      parts.push(content.slice(previous, edit.start), edit.text);
      previous = edit.start + edit.replaced;
    }
    parts.push(content.slice(previous));
    const text = parts.join("");
    const projectOffset = (offset: number) => edits.reduce((sum, edit) =>
      sum + (edit.start + edit.replaced <= offset ? edit.text.length - edit.replaced : 0), offset);
    // Project a guarded closure or verified export ahead of the draft so
    // lexical redefinitions win. Mapping stays local to this request.
    // Unbound formals keep conflicting package names opaque even when the
    // provider has a catalog for an attached package. Only the parser sees
    // this unfinished scope. The console text and edits stay outside it.
    const scope = masked.length ? `function(${masked.map(backtickRName).join(", ")}) {\n` : "";
    const prelude = staticAnalysis ? scope +
      (sourceBinding?.body ? `${backtickRName(sourceBinding.name)} <- ${sourceBinding.body}\n` : "") : "";
    const completionText = staticAnalysis ? prelude + text : runtimeCompletionText(text, projectOffset(position));
    if (!this.projectedDocument || this.projectedDocument.getText() !== completionText) {
      const version = (this.projectedDocument?.version ?? 0) + 1;
      this.projectedDocument = new VirtualRDocument(this.id, completionText);
      this.projectedDocument.version = version;
    }
    const document = this.projectedDocument;
    return {
      unresolvedPlaceholder: dot === null,
      document: document as unknown as vscode.TextDocument,
      toServerPosition(position: vscode.Position): vscode.Position {
        return document.positionAt(prelude.length + projectOffset(visible.offsetAt(position)));
      },
      toConsolePosition(position: vscode.Position): vscode.Position {
        let offset = Math.max(0, document.offsetAt(position) - prelude.length);
        for (const edit of edits) {
          if (offset < edit.start) break;
          if (offset < edit.start + edit.text.length) return visible.positionAt(edit.start);
          offset -= edit.text.length - edit.replaced;
        }
        return visible.positionAt(offset);
      },
    };
  }

  private getSelections(content: string): typeof this.selections {
    if (this.selections.length === 0) return [];
    let start = 0;
    while (start < this.text.length && start < content.length && this.text[start] === content[start]) start++;
    let oldEnd = this.text.length;
    let newEnd = content.length;
    while (oldEnd > start && newEnd > start && this.text[oldEnd - 1] === content[newEnd - 1]) {
      oldEnd--;
      newEnd--;
    }
    const meaningful = tokenizeForHighlighting(content).filter(token => token.kind !== "comment");
    const tokens = new Map(meaningful.map((token, index) => [token.position, { token, previous: meaningful[index - 1] }]));
    return this.selections.flatMap((selection) => {
      if (oldEnd <= selection.start) {
        selection = { ...selection, start: selection.start + newEnd - oldEnd };
      } else if (start < selection.start + selection.name.length) {
        return [];
      }
      const { token, previous } = tokens.get(selection.start) ?? {};
      return token?.value === selection.name && (token.kind === "identifier" || token.kind === "function") &&
        !(previous?.kind === "operator" && ["$", "@", "::", ":::"].includes(previous.value)) ? [selection] : [];
    });
  }

  getText(): string {
    return this.text;
  }

  positionAt(offset: number): vscode.Position {
    const clamped = Math.max(0, Math.min(offset, this.text.length));
    const offsets = this.getLineOffsets();
    let low = 0, high = offsets.length;
    while (low + 1 < high) {
      const middle = Math.floor((low + high) / 2);
      if (offsets[middle] <= clamped) low = middle;
      else high = middle;
    }
    return new vscode.Position(low, clamped - offsets[low]);
  }

  offsetAt(position: vscode.Position): number {
    const offsets = this.getLineOffsets();
    const line = Math.max(0, Math.min(position.line, offsets.length - 1));
    const end = line + 1 < offsets.length ? offsets[line + 1] - 1 : this.text.length;
    return offsets[line] + Math.max(0, Math.min(position.character, end - offsets[line]));
  }

  private getLineOffsets(): number[] {
    if (!this.lineOffsets) {
      const offsets = [0];
      for (let next = this.text.indexOf("\n"); next >= 0; next = this.text.indexOf("\n", next + 1)) {
        offsets.push(next + 1);
      }
      this.lineOffsets = offsets;
    }
    return this.lineOffsets;
  }
}
