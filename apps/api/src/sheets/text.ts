/**
 * Decodes a text file whatever program saved it: UTF-8 with or without a BOM, UTF-16 from
 * Excel's "Unicode Text", or Windows-1252 from Excel's plain "CSV" on Windows.
 */
export function decodeText(data: Buffer): string {
  if (data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf) return new TextDecoder('utf-8').decode(data.subarray(3));
  if (data[0] === 0xff && data[1] === 0xfe) return new TextDecoder('utf-16le').decode(data.subarray(2));
  if (data[0] === 0xfe && data[1] === 0xff) return new TextDecoder('utf-16be').decode(data.subarray(2));
  const sample = data.subarray(0, 4096);
  let evenZeros = 0;
  let oddZeros = 0;
  for (let i = 0; i < sample.length; i += 1) {
    if (sample[i] !== 0) continue;
    if (i % 2) oddZeros += 1;
    else evenZeros += 1;
  }
  if (oddZeros > sample.length / 4 && evenZeros < sample.length / 50) return new TextDecoder('utf-16le').decode(data);
  if (evenZeros > sample.length / 4 && oddZeros < sample.length / 50) return new TextDecoder('utf-16be').decode(data);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(data);
  } catch {
    return new TextDecoder('windows-1252').decode(data);
  }
}

/** Text with many control characters is a binary file that was not recognised. */
export function looksBinary(text: string): boolean {
  const sample = text.slice(0, 4096);
  if (!sample.length) return false;
  let control = 0;
  for (let i = 0; i < sample.length; i += 1) {
    const code = sample.charCodeAt(i);
    if ((code < 32 && code !== 9 && code !== 10 && code !== 13 && code !== 12) || code === 0xfffd) control += 1;
  }
  return control > sample.length * 0.05;
}
