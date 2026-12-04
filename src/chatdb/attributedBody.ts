/**
 * Decodes the text of a chat.db `message.attributedBody` blob.
 *
 * Since macOS 13 Messages often leaves `message.text` NULL and keeps the text only in
 * `attributedBody`: an NSAttributedString archived with NSArchiver ("typedstream", header
 * `\x04\x0bstreamtyped`). We only need the plain string, which follows the first `NSString`
 * class record:
 *
 *   … 84 84 84 08 "NSString" 01 94 84 01 2B <length> <UTF-8 bytes> 86 …
 *                            │  │  └──┴──┴── new type encoding "+" (a counted byte string)
 *                            │  └── superclass: back-reference to NSObject
 *                            └── class version
 *
 * `<length>` is a typedstream integer: one byte for 0–127, `81` + 2 bytes little-endian,
 * or `82` + 4 bytes little-endian. This is the same length-prefix parsing the widely used
 * open-source chat.db readers do; a full typedstream parser isn't needed for the text.
 */

const encoder = new TextEncoder()
const decoder = new TextDecoder("utf-8", { fatal: true })

const STRING_CLASS_MARKERS = [encoder.encode("NSString"), encoder.encode("NSMutableString")]
/** `84 01 2B`: a new type-encoding string of length 1, "+". */
const PLUS_TYPE = Uint8Array.of(0x84, 0x01, 0x2b)
/** How far after the class name the type tag may start (class version + superclass record). */
const TYPE_SEARCH_WINDOW = 32

const indexOf = (haystack: Uint8Array, needle: Uint8Array, from = 0, until = haystack.length): number => {
  const last = Math.min(until, haystack.length) - needle.length
  outer: for (let i = from; i <= last; i++) {
    for (let j = 0; j < needle.length; j++) if (haystack[i + j] !== needle[j]) continue outer
    return i
  }
  return -1
}

/** Reads a typedstream integer at `at`. */
const readLength = (blob: Uint8Array, at: number): { readonly value: number; readonly next: number } | null => {
  const tag = blob[at]
  if (tag === undefined) return null
  if (tag < 0x80) return { value: tag, next: at + 1 }
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength)
  if (tag === 0x81 && at + 3 <= blob.length) return { value: view.getUint16(at + 1, true), next: at + 3 }
  if (tag === 0x82 && at + 5 <= blob.length) return { value: view.getUint32(at + 1, true), next: at + 5 }
  return null
}

/** The message text in an `attributedBody` blob, or null if it can't be found. */
export const decodeAttributedBody = (blob: Uint8Array | null | undefined): string | null => {
  if (!blob || blob.length === 0) return null
  for (const marker of STRING_CLASS_MARKERS) {
    const at = indexOf(blob, marker)
    if (at < 0) continue
    const afterName = at + marker.length
    const typeAt = indexOf(blob, PLUS_TYPE, afterName, afterName + TYPE_SEARCH_WINDOW)
    if (typeAt < 0) continue
    const length = readLength(blob, typeAt + PLUS_TYPE.length)
    if (!length || length.next + length.value > blob.length) continue
    try {
      return decoder.decode(blob.subarray(length.next, length.next + length.value))
    } catch {
      continue // not valid UTF-8: not the string we're after
    }
  }
  return null
}

// ── Builder (tests and the fake Messages database) ───────────────────────────

const encodeLength = (n: number): Uint8Array => {
  if (n < 0x80) return Uint8Array.of(n)
  if (n <= 0xffff) return Uint8Array.of(0x81, n & 0xff, (n >> 8) & 0xff)
  return Uint8Array.of(0x82, n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff)
}

const concat = (parts: ReadonlyArray<Uint8Array | string | ReadonlyArray<number>>): Uint8Array => {
  const chunks = parts.map((p) => (typeof p === "string" ? encoder.encode(p) : Uint8Array.from(p)))
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0))
  let i = 0
  for (const c of chunks) {
    out.set(c, i)
    i += c.length
  }
  return out
}

/**
 * Builds an `attributedBody` blob shaped like the ones Messages writes: the typedstream
 * header, an NSAttributedString holding an NSString, then the attribute run dictionary
 * (`__kIMMessagePartAttributeName` → 0).
 */
export const encodeAttributedBody = (text: string): Uint8Array => {
  const utf8 = encoder.encode(text)
  return concat([
    [0x04, 0x0b],
    "streamtyped",
    [0x81, 0xe8, 0x03, 0x84, 0x01, 0x40, 0x84, 0x84, 0x84, 0x12],
    "NSAttributedString",
    [0x00, 0x84, 0x84, 0x08],
    "NSObject",
    [0x00, 0x85, 0x92, 0x84, 0x84, 0x84, 0x08],
    "NSString",
    [0x01, 0x94, 0x84, 0x01, 0x2b],
    encodeLength(utf8.length),
    utf8,
    [0x86, 0x84, 0x02, 0x69, 0x49, 0x01],
    encodeLength(Array.from(text).length > 0x7f ? 0x7f : Array.from(text).length),
    [0x92, 0x84, 0x84, 0x84, 0x0c],
    "NSDictionary",
    [0x00, 0x94, 0x84, 0x01, 0x69, 0x01, 0x92, 0x84, 0x96, 0x96, 0x1d],
    "__kIMMessagePartAttributeName",
    [0x86, 0x92, 0x84, 0x84, 0x84, 0x08],
    "NSNumber",
    [0x00, 0x84, 0x84, 0x07],
    "NSValue",
    [0x00, 0x94, 0x84, 0x01, 0x2a, 0x84, 0x99, 0x99, 0x00, 0x86, 0x86, 0x86]
  ])
}
