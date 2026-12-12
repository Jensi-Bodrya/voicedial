const NAMED: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

/** Decodes XML entities; `html` adds the named entities web pages use. */
export function decodeEntities(text: string, html?: Record<string, string>): string {
  if (!text.includes('&')) return text;
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (whole, name: string) => {
    if (name[0] === '#') {
      const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    }
    return NAMED[name] ?? html?.[name] ?? html?.[name.toLowerCase()] ?? whole;
  });
}

/** Excel escapes control characters inside strings as _x000D_. */
export function decodeOoxmlEscapes(text: string): string {
  if (!text.includes('_x')) return text;
  return text.replace(/_x([0-9a-f]{4})_/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

const attrPatterns = new Map<string, RegExp>();

/** An attribute value by local name, whatever namespace prefix the writer used. */
export function attr(attrs: string, name: string): string | undefined {
  let pattern = attrPatterns.get(name);
  if (!pattern) {
    // Quoted as XML requires, or unquoted as HTML allows.
    pattern = new RegExp(`(?:^|\\s)(?:[\\w.-]+:)?${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i');
    attrPatterns.set(name, pattern);
  }
  const match = pattern.exec(attrs);
  if (!match) return undefined;
  return decodeEntities(match[1] ?? match[2] ?? match[3] ?? '');
}

export type Element = { attrs: string; inner: string; start: number; end: number };

/**
 * Every element with this local name, in document order, whatever namespace prefix it has.
 * Elements of the same name are assumed not to nest, which holds for spreadsheet parts.
 */
export function* elements(xml: string, localName: string, from = 0, to = xml.length): Generator<Element> {
  const open = new RegExp(`<([\\w.-]+:)?${localName}(?=[\\s/>])([^>]*?)(/?)>`, 'g');
  open.lastIndex = from;
  for (let match = open.exec(xml); match && match.index < to; match = open.exec(xml)) {
    const [whole, prefix = '', attrs = '', selfClosing] = match;
    const innerStart = match.index + whole.length;
    if (selfClosing) {
      yield { attrs, inner: '', start: match.index, end: innerStart };
      continue;
    }
    const close = `</${prefix}${localName}>`;
    let closeAt = xml.indexOf(close, innerStart);
    if (closeAt < 0 || closeAt > to) closeAt = to;
    yield { attrs, inner: xml.slice(innerStart, closeAt), start: match.index, end: closeAt + close.length };
    open.lastIndex = closeAt + close.length;
  }
}

export function first(xml: string, localName: string): Element | undefined {
  return elements(xml, localName).next().value ?? undefined;
}

/** Text of every <t> element, skipping phonetic guides that Japanese workbooks add. */
export function runText(inner: string): string {
  const withoutPhonetic = inner.includes('rPh') ? inner.replace(/<([\w.-]+:)?rPh\b[\s\S]*?<\/\1?rPh>/g, '') : inner;
  let text = '';
  for (const t of elements(withoutPhonetic, 't')) text += t.inner;
  return decodeOoxmlEscapes(decodeEntities(text));
}
