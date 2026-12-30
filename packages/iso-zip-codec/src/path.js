/**
 * Strict ZIP entry name validation (Zip Slip & Windows path hygiene),
 * UTF-8 / CP437 decoding, and O(path-bytes) trie-based duplicate / canonical
 * collision tracking.
 *
 * @module
 */

import { DEFAULT_ZIP_LIMITS, UINT16_MAX } from './constants.js'
import { zipError } from './errors.js'

/**
 * @import { NormalizeEntryNameOptions } from './types.js'
 */

const utf8Encoder = new TextEncoder()
const utf8DecoderStrict = new TextDecoder('utf-8', {
  fatal: true,
  ignoreBOM: true,
})

// CP437 high-byte mapping (0x80..0xFF) for legacy ZIP archives without UTF-8 flag.
const CP437_HIGH =
  'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»' +
  '░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀' +
  'αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0'

const WINDOWS_RESERVED_RE =
  /^(?:con|prn|aux|nul|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3])$/i
const SHORT_ASCII_MAX = 64

/**
 * Encode a JS string as UTF-8 bytes.
 *
 * @param {string} str
 * @returns {Uint8Array}
 */
export function encodeUtf8(str) {
  return utf8Encoder.encode(str)
}

/**
 * Strictly decode UTF-8 bytes (preserving any leading UTF-8 BOM), throwing
 * `ZipError` on invalid UTF-8 sequences.
 *
 * @param {Uint8Array} bytes
 * @param {'ERR_ZIP_INVALID_NAME' | 'ERR_ZIP_INVALID_ARCHIVE'} [code='ERR_ZIP_INVALID_ARCHIVE']
 * @param {number} [offset]
 * @returns {string}
 */
export function decodeUtf8Strict(
  bytes,
  code = 'ERR_ZIP_INVALID_ARCHIVE',
  offset = undefined
) {
  try {
    return utf8DecoderStrict.decode(bytes)
  } catch (err) {
    throw zipError(code, { offset, cause: err }, 'Invalid UTF-8 byte sequence')
  }
}

/**
 * Decode a ZIP header string (filename or comment) honoring bit 11 (UTF-8).
 * Uses a fast ASCII path only for short strings (`<= 64` bytes) and delegates
 * longer strings to `TextDecoder` to avoid V8 ConsString memory amplification.
 *
 * @param {Uint8Array} bytes
 * @param {boolean} isUtf8
 * @param {boolean} strictUtf8
 * @param {'ERR_ZIP_INVALID_NAME' | 'ERR_ZIP_INVALID_ARCHIVE'} code
 * @param {number} [offset]
 * @returns {string}
 */
export function decodeZipString(bytes, isUtf8, strictUtf8, code, offset) {
  const len = bytes.byteLength
  if (len === 0) return ''

  // Fast flat-string path for short pure-ASCII filenames
  if (len <= SHORT_ASCII_MAX) {
    let isAscii = true
    for (let i = 0; i < len; i++) {
      if (bytes[i] >= 0x80) {
        isAscii = false
        break
      }
    }
    if (isAscii) {
      return String.fromCharCode(...bytes)
    }
  }

  if (isUtf8 || strictUtf8) {
    return decodeUtf8Strict(bytes, code, offset)
  }

  // Legacy archive without UTF-8 flag: prefer valid UTF-8, fall back to CP437.
  try {
    return utf8DecoderStrict.decode(bytes)
  } catch {
    const chars = new Array(len)
    for (let i = 0; i < len; i++) {
      const b = bytes[i]
      chars[i] = b < 0x80 ? String.fromCharCode(b) : CP437_HIGH[b - 0x80]
    }
    return chars.join('')
  }
}

/**
 * Check whether a single path segment matches a Windows reserved device name
 * (bare or before the first `.`, e.g. `CON`, `nul.txt`, `COM1.tar.gz`).
 *
 * @param {string} seg
 * @returns {boolean}
 */
function isWindowsReservedName(seg) {
  const dot = seg.indexOf('.')
  const stem = (dot === -1 ? seg : seg.slice(0, dot)).trimEnd()
  if (stem.length < 3 || stem.length > 4) return false
  return WINDOWS_RESERVED_RE.test(stem)
}

/**
 * Validate and normalize a ZIP entry name against Zip Slip and cross-platform
 * path-hygiene hazards. Unsafe paths are rejected with
 * `ZipError('ERR_ZIP_INVALID_NAME')` rather than silently rewritten.
 *
 * Rejects:
 * - Empty names, non-string values, and unpaired UTF-16 surrogates
 * - Embedded NUL (`\0`) or ASCII control characters (`0x00..0x1F`, `0x7F`)
 * - Backslashes (`\`) and colons (`:`, blocking Windows drive prefixes & NTFS ADS)
 * - Leading slashes (`/`, UNC `//...`)
 * - Empty path segments (`a//b`), `.` / `..` segments, trailing `.` or space on
 *   segments, and Windows reserved device names (`CON`, `PRN`, `AUX`, `NUL`,
 *   `COM1`–`COM9`, `LPT1`–`LPT9`)
 * - Names exceeding `maxNameBytes` (default `1_024`, hard limit `65_535`)
 *
 * @param {string} name
 * @param {NormalizeEntryNameOptions} [options]
 * @returns {string}
 */
export function normalizeEntryName(name, options) {
  if (typeof name !== 'string' || name.length === 0) {
    throw zipError('ERR_ZIP_INVALID_NAME')
  }

  const maxNameBytes = Math.min(
    UINT16_MAX,
    options?.maxNameBytes ?? DEFAULT_ZIP_LIMITS.maxNameBytes
  )

  const normalized =
    options?.isDirectory === true && !name.endsWith('/') ? `${name}/` : name
  const len = normalized.length

  // Reject unpaired UTF-16 surrogates so written names always round-trip cleanly
  if (!normalized.isWellFormed()) {
    throw zipError('ERR_ZIP_INVALID_NAME')
  }

  // Reject leading slash (absolute POSIX path or UNC path)
  if (normalized.charCodeAt(0) === 0x2f) {
    throw zipError('ERR_ZIP_INVALID_NAME')
  }

  const bodyEnd = normalized.charCodeAt(len - 1) === 0x2f ? len - 1 : len
  if (bodyEnd === 0) {
    throw zipError('ERR_ZIP_INVALID_NAME')
  }

  let hasNonAscii = false
  let segStart = 0
  for (let i = 0; i <= bodyEnd; i++) {
    if (i < bodyEnd) {
      const ch = normalized.charCodeAt(i)
      // Reject C0/DEL control chars, backslash, and colon (drives + NTFS ADS)
      if (ch <= 0x1f || ch === 0x7f || ch === 0x5c || ch === 0x3a) {
        throw zipError('ERR_ZIP_INVALID_NAME')
      }
      if (ch >= 0x80) hasNonAscii = true
      if (ch !== 0x2f) continue
    }

    const segLen = i - segStart
    if (segLen === 0) {
      throw zipError('ERR_ZIP_INVALID_NAME')
    }
    const lastChar = normalized.charCodeAt(i - 1)
    // Reject '.', '..', and any trailing '.' or space on a segment
    if (lastChar === 0x2e || lastChar === 0x20) {
      throw zipError('ERR_ZIP_INVALID_NAME')
    }
    if (segLen >= 3 && isWindowsReservedName(normalized.slice(segStart, i))) {
      throw zipError('ERR_ZIP_INVALID_NAME')
    }
    segStart = i + 1
  }

  const byteLength = hasNonAscii
    ? utf8Encoder.encode(normalized).byteLength
    : len
  if (byteLength > maxNameBytes) {
    throw byteLength > UINT16_MAX
      ? zipError('ERR_ZIP_INVALID_NAME')
      : zipError('ERR_ZIP_LIMIT_EXCEEDED', { limit: 'maxNameBytes' })
  }

  return normalized
}

/**
 * Compute canonical segment key for collision detection.
 * Pure ASCII uses `.toLowerCase()`; non-ASCII applies NFC + full Unicode
 * case-folding (`.toUpperCase().toLowerCase()`) so variants like Greek
 * `σ`/`ς` collide consistently.
 *
 * @param {string} seg
 * @param {boolean} allowCaseCollisions
 * @returns {string}
 */
function canonicalSegment(seg, allowCaseCollisions) {
  if (allowCaseCollisions) return seg
  for (let i = 0; i < seg.length; i++) {
    if (seg.charCodeAt(i) >= 0x80) {
      return seg.normalize('NFC').toLowerCase().toUpperCase().toLowerCase()
    }
  }
  return seg.toLowerCase()
}

/**
 * @typedef {object} TrieNode
 * @property {'implicit' | 'dir' | 'file'} kind
 * @property {Map<string, TrieNode> | null} children
 */

/**
 * Segment-based prefix trie tracking entry names in `O(total path bytes)`
 * memory to reject exact duplicates, canonical (case/Unicode) collisions, and
 * file-vs-directory prefix conflicts without quadratic prefix string growth.
 */
export class EntryNameTracker {
  /** @type {TrieNode} */
  #root = { kind: 'implicit', children: new Map() }
  /** @type {boolean} */
  #allowCaseCollisions

  /**
   * @param {boolean} [allowCaseCollisions=false]
   */
  constructor(allowCaseCollisions = false) {
    this.#allowCaseCollisions = allowCaseCollisions
  }

  /**
   * Register a validated entry name or throw `ERR_ZIP_DUPLICATE_ENTRY`.
   *
   * @param {string} normalizedName
   * @param {number} [entryIndex]
   * @param {number} [offset]
   */
  add(normalizedName, entryIndex, offset) {
    const isDir = normalizedName.endsWith('/')
    const bodyEnd = isDir ? normalizedName.length - 1 : normalizedName.length

    let node = this.#root
    let segStart = 0

    while (segStart < bodyEnd) {
      const slash = normalizedName.indexOf('/', segStart)
      const isLast = slash === -1 || slash >= bodyEnd
      const segEnd = isLast ? bodyEnd : slash
      const key = canonicalSegment(
        normalizedName.slice(segStart, segEnd),
        this.#allowCaseCollisions
      )

      if (node.children === null) {
        node.children = new Map()
      }
      const existing = node.children.get(key)

      if (isLast) {
        if (existing !== undefined) {
          if (isDir && existing.kind === 'implicit') {
            existing.kind = 'dir'
            return
          }
          throw zipError('ERR_ZIP_DUPLICATE_ENTRY', { entryIndex, offset })
        }
        node.children.set(key, {
          kind: isDir ? 'dir' : 'file',
          children: null,
        })
        return
      }

      if (existing === undefined) {
        /** @type {TrieNode} */
        const next = { kind: 'implicit', children: new Map() }
        node.children.set(key, next)
        node = next
      } else {
        if (existing.kind === 'file') {
          throw zipError('ERR_ZIP_DUPLICATE_ENTRY', { entryIndex, offset })
        }
        node = existing
      }

      segStart = segEnd + 1
    }
  }
}
