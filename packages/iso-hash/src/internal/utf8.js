/**
 * Zero-allocation ASCII/UTF-8 string encoding helpers matching `TextEncoder`
 * byte-for-byte (including `U+FFFD` replacement for unpaired surrogates).
 *
 * All hash functions are synchronous and never invoke user callbacks, so
 * sharing the module-level `SCRATCH` buffer is re-entrancy safe.
 *
 * @module
 */

const textEncoder = new TextEncoder()

/** Reusable scratch buffer size in bytes (2 KiB). */
export const SCRATCH_SIZE = 2048

/** Max UTF-16 code units guaranteed to fit in `SCRATCH` (3 bytes/unit worst case). */
export const SCRATCH_MAX_UTF16_CHUNK = 680

/** Module-level reusable scratch buffer for zero-alloc string hashing. */
export const SCRATCH = new Uint8Array(SCRATCH_SIZE)

/**
 * Encode `str[start..end)` as UTF-8 into `target` starting at `offset`.
 * Caller must ensure `target.length - offset >= (end - start) * 3` (or that
 * the substring is pure ASCII and fits).
 *
 * Matches `TextEncoder` byte-for-byte, including replacing lone surrogates
 * (`0xD800..0xDFFF`) with `U+FFFD` (`0xEF 0xBF 0xBD`).
 *
 * @param {string} str
 * @param {number} start
 * @param {number} end
 * @param {Uint8Array} target
 * @param {number} offset
 * @returns {number} New write offset in `target`.
 */
export function encodeUtf8Range(str, start, end, target, offset) {
  let pos = offset
  for (let i = start; i < end; i++) {
    const c = str.charCodeAt(i)
    if (c < 0x80) {
      target[pos++] = c
    } else if (c < 0x800) {
      target[pos++] = 0xc0 | (c >> 6)
      target[pos++] = 0x80 | (c & 0x3f)
    } else if (c >= 0xd800 && c <= 0xdbff) {
      if (i + 1 < end) {
        const c2 = str.charCodeAt(i + 1)
        if (c2 >= 0xdc00 && c2 <= 0xdfff) {
          const cp = 0x10000 + (((c & 0x3ff) << 10) | (c2 & 0x3ff))
          target[pos++] = 0xf0 | (cp >> 18)
          target[pos++] = 0x80 | ((cp >> 12) & 0x3f)
          target[pos++] = 0x80 | ((cp >> 6) & 0x3f)
          target[pos++] = 0x80 | (cp & 0x3f)
          i++
          continue
        }
      }
      // Unpaired high surrogate -> U+FFFD
      target[pos++] = 0xef
      target[pos++] = 0xbf
      target[pos++] = 0xbd
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      // Unpaired low surrogate -> U+FFFD
      target[pos++] = 0xef
      target[pos++] = 0xbf
      target[pos++] = 0xbd
    } else {
      target[pos++] = 0xe0 | (c >> 12)
      target[pos++] = 0x80 | ((c >> 6) & 0x3f)
      target[pos++] = 0x80 | (c & 0x3f)
    }
  }
  return pos
}

/**
 * Fast-path encode `str` into `SCRATCH`.
 *
 * Returns the exact UTF-8 byte length written into `SCRATCH`, or `-1` if
 * `str` does not fit in `SCRATCH` (caller should fall back to `encodeUtf8`
 * or chunked streaming).
 *
 * @param {string} str
 * @returns {number}
 */
export function encodeStringToScratch(str) {
  const len = str.length
  if (len === 0) return 0
  if (len > SCRATCH_SIZE) return -1

  // Optimistic ASCII scan + copy into SCRATCH
  let i = 0
  const end4 = len - 3
  while (i < end4) {
    const c0 = str.charCodeAt(i)
    const c1 = str.charCodeAt(i + 1)
    const c2 = str.charCodeAt(i + 2)
    const c3 = str.charCodeAt(i + 3)
    if ((c0 | c1 | c2 | c3) > 0x7f) break
    SCRATCH[i] = c0
    SCRATCH[i + 1] = c1
    SCRATCH[i + 2] = c2
    SCRATCH[i + 3] = c3
    i += 4
  }
  while (i < len) {
    const c = str.charCodeAt(i)
    if (c > 0x7f) {
      // Remaining chars could take up to 3 bytes each
      if (i + (len - i) * 3 > SCRATCH_SIZE) return -1
      return encodeUtf8Range(str, i, len, SCRATCH, i)
    }
    SCRATCH[i] = c
    i++
  }
  return len
}

/**
 * Encode `str` to a newly allocated `Uint8Array` (fallback for large strings).
 *
 * @param {string} str
 * @returns {Uint8Array}
 */
export function encodeUtf8(str) {
  return textEncoder.encode(str)
}

/**
 * Compute a safe chunk end index `<= start + maxUnits` that does not split a
 * UTF-16 surrogate pair.
 *
 * @param {string} str
 * @param {number} start
 * @param {number} maxUnits
 * @returns {number}
 */
export function safeUtf16ChunkEnd(str, start, maxUnits) {
  const len = str.length
  let end = start + maxUnits
  if (end >= len) return len
  const last = str.charCodeAt(end - 1)
  if (last >= 0xd800 && last <= 0xdbff) {
    end--
  }
  return end
}
