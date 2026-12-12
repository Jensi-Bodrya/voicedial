const PATTERNS: Array<{ type: string; re: RegExp }> = [
  { type: 'PHONE', re: /\+?\d[\d\s-]{8,}\d/g },
  { type: 'EMAIL', re: /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi },
  { type: 'ORDER_ID', re: /\b(?:ORD|ORDER)[-_ ]?\d{3,}\b/gi },
  { type: 'CARD', re: /\b(?:\d[ -]*?){13,16}\b/g },
];

export function redactPii(text: string): string {
  let out = text;
  for (const { type, re } of PATTERNS) {
    out = out.replace(re, `[${type}]`);
  }
  return out;
}
