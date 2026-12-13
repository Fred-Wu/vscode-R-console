export const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  italic: "\x1b[3m",
  underline: "\x1b[4m",
  red: "\x1b[31m",
  yellow: "\x1b[33m",
  brightGreen: "\x1b[92m",
};

export function stripBracketedPasteMarkers(text: string): string {
  return text.replace(/\x1b\[200~|\x1b\[201~/g, "");
}
