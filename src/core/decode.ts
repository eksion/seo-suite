// Decode response bytes using the declared charset, then <meta charset>, then UTF-8 (H5).
// Never fall back silently to ISO-8859-1, and never truncate the text.

const CHARSET_IN_HEADER = /charset\s*=\s*"?([A-Za-z0-9_:.+-]+)"?/i;
const CHARSET_IN_META = /<meta[^>]+charset\s*=\s*["']?\s*([A-Za-z0-9_:.+-]+)/i;
const SNIFF_BYTES = 2048;

function tryDecoder(label: string): TextDecoder | null {
  try {
    return new TextDecoder(label as ConstructorParameters<typeof TextDecoder>[0]);
  } catch {
    return null;
  }
}

export function decodeBody(bytes: Uint8Array, contentType: string | null): string {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder("utf-8").decode(bytes.subarray(3));
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes.subarray(2));
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes.subarray(2));

  const declared = contentType === null ? undefined : CHARSET_IN_HEADER.exec(contentType)?.[1];
  const sniffed =
    declared ?? CHARSET_IN_META.exec(new TextDecoder("latin1").decode(bytes.subarray(0, SNIFF_BYTES)))?.[1];

  const decoder = (sniffed === undefined ? null : tryDecoder(sniffed)) ?? new TextDecoder("utf-8");
  return decoder.decode(bytes);
}
