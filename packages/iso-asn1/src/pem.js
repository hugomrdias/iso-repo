/**
 * Strict, zero-dependency RFC 7468 PEM framing codec (`iso-asn1/pem`).
 *
 * @module
 */

import { Asn1Error } from './errors.js'

/**
 * @import {
 *   PemBlock,
 *   PemDecodeAllOptions,
 *   PemDecodeOptions,
 *   PemEncodeOptions,
 * } from './types.js'
 */

const DEFAULT_MAX_BYTES = 16 * 1024 * 1024
const DEFAULT_MAX_BLOCKS = 1024

const BEGIN_PREFIX = '-----BEGIN '
const END_PREFIX = '-----END '
const BOUNDARY_SUFFIX = '-----'

const B64_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

/**
 * 128-entry ASCII lookup table for strict RFC 4648 base64 decoding.
 * `-1` = invalid character, `0..63` = sextet value.
 */
const B64_LUT = new Int8Array(128).fill(-1)
for (let i = 0; i < B64_ALPHABET.length; i++) {
  B64_LUT[B64_ALPHABET.charCodeAt(i)] = i
}

/** @type {TextDecoder | undefined} */
let asciiDecoder

/**
 * Validate an RFC 7468 §3 PEM encapsulation label.
 *
 * `label = [ labelchar *( [ "-" / SP ] labelchar ) ]` (non-empty here),
 * where `labelchar = %x21-2C / %x2E-7E` (printable ASCII excluding space and hyphen).
 *
 * @param {string} label
 * @returns {boolean}
 */
function isValidPemLabel(label) {
  const len = label.length
  if (len === 0) {
    return false
  }
  let prevSep = true
  for (let i = 0; i < len; i++) {
    const c = label.charCodeAt(i)
    if (c === 32 || c === 45) {
      // Space or hyphen: not allowed at start, end, or consecutively
      if (prevSep || i === len - 1) {
        return false
      }
      prevSep = true
    } else if (c >= 0x21 && c <= 0x7e) {
      prevSep = false
    } else {
      return false
    }
  }
  return true
}

/**
 * Check if `str[start..end)` contains only ASCII whitespace (` `, `\t`, `\r`, `\n`).
 *
 * @param {string} str
 * @param {number} start
 * @param {number} end
 * @returns {boolean}
 */
function isAsciiWhitespaceOnly(str, start, end) {
  for (let i = start; i < end; i++) {
    const c = str.charCodeAt(i)
    if (c !== 32 && c !== 9 && c !== 10 && c !== 13) {
      return false
    }
  }
  return true
}

/**
 * Convert `string | Uint8Array` input to string with upfront `maxBytes` enforcement.
 *
 * @param {string | Uint8Array} input
 * @param {number} maxBytes
 * @returns {string}
 */
function normalizePemInput(input, maxBytes) {
  if (typeof input === 'string') {
    if (input.length > maxBytes) {
      throw new Asn1Error(
        'MAX_BYTES_EXCEEDED',
        `PEM input exceeds maximum size (${maxBytes})`,
        0
      )
    }
    return input
  }
  if (input instanceof Uint8Array) {
    if (input.byteLength > maxBytes) {
      throw new Asn1Error(
        'MAX_BYTES_EXCEEDED',
        `PEM input exceeds maximum size (${maxBytes})`,
        0
      )
    }
    if (asciiDecoder === undefined) {
      asciiDecoder = new TextDecoder('utf-8', { fatal: true })
    }
    try {
      return asciiDecoder.decode(input)
    } catch {
      throw new Asn1Error('INVALID_PEM', 'Invalid UTF-8 in PEM input', 0)
    }
  }
  throw new Asn1Error(
    'INVALID_INPUT',
    'Expected string or Uint8Array PEM input',
    0
  )
}

/**
 * Decode strict RFC 4648 base64 payload inside `str[start..end)`, permitting
 * only `\r` and `\n` line breaks between base64 characters.
 *
 * Rejects non-base64 characters (including legacy RFC 1421 headers), bad
 * padding, and non-zero canonical padding bits.
 *
 * @param {string} str
 * @param {number} start
 * @param {number} end
 * @returns {Uint8Array<ArrayBuffer>}
 */
function decodeStrictBase64(str, start, end) {
  const maxOut = ((end - start) >>> 2) * 3 + 3
  const out = new Uint8Array(maxOut)
  let outPos = 0

  let v0 = 0
  let v1 = 0
  let v2 = 0
  let qCount = 0
  let padCount = 0
  let sawPad = false

  for (let i = start; i < end; i++) {
    const c = str.charCodeAt(i)
    if (c === 10 || c === 13) {
      continue
    }
    if (c === 61 /* '=' */) {
      if (qCount < 2 || padCount >= 2) {
        throw new Asn1Error(
          'INVALID_BASE64',
          'Invalid base64 padding in PEM body',
          i
        )
      }
      sawPad = true
      padCount++
      qCount++
      if (qCount === 4) {
        if (padCount === 2) {
          if ((v1 & 0x0f) !== 0) {
            throw new Asn1Error(
              'INVALID_BASE64',
              'Non-canonical non-zero base64 padding bits',
              i
            )
          }
          out[outPos++] = (v0 << 2) | (v1 >>> 4)
        } else {
          if ((v2 & 0x03) !== 0) {
            throw new Asn1Error(
              'INVALID_BASE64',
              'Non-canonical non-zero base64 padding bits',
              i
            )
          }
          out[outPos++] = (v0 << 2) | (v1 >>> 4)
          out[outPos++] = ((v1 & 0x0f) << 4) | (v2 >>> 2)
        }
        qCount = 0
      }
      continue
    }

    if (sawPad) {
      throw new Asn1Error(
        'INVALID_BASE64',
        'Unexpected base64 data after padding',
        i
      )
    }

    const val = c < 128 ? B64_LUT[c] : -1
    if (val < 0) {
      throw new Asn1Error(
        'INVALID_BASE64',
        'Invalid character in PEM base64 body',
        i
      )
    }

    if (qCount === 0) {
      v0 = val
      qCount = 1
    } else if (qCount === 1) {
      v1 = val
      qCount = 2
    } else if (qCount === 2) {
      v2 = val
      qCount = 3
    } else {
      out[outPos++] = (v0 << 2) | (v1 >>> 4)
      out[outPos++] = ((v1 & 0x0f) << 4) | (v2 >>> 2)
      out[outPos++] = ((v2 & 0x03) << 6) | val
      qCount = 0
    }
  }

  if (qCount !== 0) {
    throw new Asn1Error(
      'INVALID_BASE64',
      'Truncated base64 quantum in PEM body',
      end
    )
  }

  return outPos === out.length ? out : out.subarray(0, outPos)
}

/**
 * Find the next PEM block starting at or after `searchFrom`.
 *
 * @param {string} str
 * @param {number} searchFrom
 * @param {boolean} allowExplanatoryText
 * @returns {{ block: PemBlock, nextPos: number } | undefined}
 */
function findNextPemBlock(str, searchFrom, allowExplanatoryText) {
  const len = str.length
  let pos = searchFrom

  while (pos < len) {
    const lineEndIdx = str.indexOf('\n', pos)
    const rawLineEnd = lineEndIdx === -1 ? len : lineEndIdx
    const lineEnd =
      rawLineEnd > pos && str.charCodeAt(rawLineEnd - 1) === 13
        ? rawLineEnd - 1
        : rawLineEnd
    const nextLine = lineEndIdx === -1 ? len : lineEndIdx + 1

    if (str.startsWith(BEGIN_PREFIX, pos)) {
      if (
        lineEnd - pos <= BEGIN_PREFIX.length + BOUNDARY_SUFFIX.length ||
        !str.startsWith(BOUNDARY_SUFFIX, lineEnd - BOUNDARY_SUFFIX.length)
      ) {
        throw new Asn1Error(
          'INVALID_PEM',
          'Malformed PEM BEGIN encapsulation boundary',
          pos
        )
      }
      const label = str.slice(
        pos + BEGIN_PREFIX.length,
        lineEnd - BOUNDARY_SUFFIX.length
      )
      if (!isValidPemLabel(label)) {
        throw new Asn1Error(
          'INVALID_PEM',
          'Invalid RFC 7468 PEM encapsulation label',
          pos
        )
      }

      if (
        !allowExplanatoryText &&
        !isAsciiWhitespaceOnly(str, searchFrom, pos)
      ) {
        throw new Asn1Error(
          'INVALID_PEM',
          'Unexpected non-whitespace text before PEM boundary',
          searchFrom
        )
      }

      // Scan forward for line-anchored `-----END ...-----`
      const bodyStart = nextLine
      let cur = bodyStart
      while (cur < len) {
        const curNl = str.indexOf('\n', cur)
        const curRawEnd = curNl === -1 ? len : curNl
        const curEnd =
          curRawEnd > cur && str.charCodeAt(curRawEnd - 1) === 13
            ? curRawEnd - 1
            : curRawEnd
        const afterEndLine = curNl === -1 ? len : curNl + 1

        if (str.startsWith(END_PREFIX, cur)) {
          if (
            curEnd - cur <= END_PREFIX.length + BOUNDARY_SUFFIX.length ||
            !str.startsWith(BOUNDARY_SUFFIX, curEnd - BOUNDARY_SUFFIX.length)
          ) {
            throw new Asn1Error(
              'INVALID_PEM',
              'Malformed PEM END encapsulation boundary',
              cur
            )
          }
          const endLabel = str.slice(
            cur + END_PREFIX.length,
            curEnd - BOUNDARY_SUFFIX.length
          )
          if (endLabel !== label) {
            throw new Asn1Error(
              'PEM_LABEL_MISMATCH',
              'PEM END label does not match BEGIN label',
              cur
            )
          }
          const bytes = decodeStrictBase64(str, bodyStart, cur)
          return {
            block: { label, bytes },
            nextPos: afterEndLine,
          }
        }
        cur = afterEndLine
      }

      throw new Asn1Error(
        'INVALID_PEM',
        'Missing PEM END encapsulation boundary',
        pos
      )
    }

    if (str.startsWith(END_PREFIX, pos)) {
      throw new Asn1Error(
        'INVALID_PEM',
        'Unexpected PEM END boundary without matching BEGIN',
        pos
      )
    }

    if (!allowExplanatoryText && !isAsciiWhitespaceOnly(str, pos, lineEnd)) {
      throw new Asn1Error(
        'INVALID_PEM',
        'Unexpected non-whitespace text outside PEM block',
        pos
      )
    }

    pos = nextLine
  }

  return undefined
}

/**
 * Validate `label` against `expectedLabel` option if specified.
 *
 * @param {string} label
 * @param {string | readonly string[] | undefined} expectedLabel
 * @param {number} offset
 */
function assertExpectedLabel(label, expectedLabel, offset) {
  if (expectedLabel === undefined) {
    return
  }
  if (typeof expectedLabel === 'string') {
    if (label !== expectedLabel) {
      throw new Asn1Error(
        'PEM_UNEXPECTED_LABEL',
        'PEM encapsulation label did not match expected label',
        offset
      )
    }
    return
  }
  for (let i = 0; i < expectedLabel.length; i++) {
    if (label === expectedLabel[i]) {
      return
    }
  }
  throw new Asn1Error(
    'PEM_UNEXPECTED_LABEL',
    'PEM encapsulation label did not match any expected label',
    offset
  )
}

/**
 * Decode a single strict RFC 7468 PEM block into `{ label, bytes }`.
 *
 * Rejects missing boundaries, mismatched BEGIN/END labels, malformed base64,
 * non-zero padding bits, legacy Proc-Type headers, and multiple blocks.
 *
 * @param {string | Uint8Array} input
 * @param {PemDecodeOptions} [options]
 * @returns {PemBlock}
 */
export function decodePem(input, options) {
  const maxBytes = options?.maxBytes ?? DEFAULT_MAX_BYTES
  const allowExplanatoryText = options?.allowExplanatoryText ?? false
  const str = normalizePemInput(input, maxBytes)

  const found = findNextPemBlock(str, 0, allowExplanatoryText)
  if (found === undefined) {
    throw new Asn1Error('INVALID_PEM', 'No PEM encapsulation block found', 0)
  }

  if (found.nextPos < str.length) {
    if (allowExplanatoryText) {
      // Even with explanatory text allowed, single decodePem rejects a 2nd block
      const second = findNextPemBlock(str, found.nextPos, true)
      if (second !== undefined) {
        throw new Asn1Error(
          'INVALID_PEM',
          'Multiple PEM blocks found (use decodePemAll)',
          found.nextPos
        )
      }
    } else if (!isAsciiWhitespaceOnly(str, found.nextPos, str.length)) {
      throw new Asn1Error(
        'INVALID_PEM',
        'Unexpected trailing data after PEM block',
        found.nextPos
      )
    }
  }

  assertExpectedLabel(found.block.label, options?.expectedLabel, 0)
  return found.block
}

/**
 * Decode all RFC 7468 PEM blocks in `input` (e.g. certificate chains or CA bundles).
 *
 * Explanatory text between blocks is allowed by default per RFC 7468 §2
 * (pass `{ allowExplanatoryText: false }` to forbid it).
 *
 * @param {string | Uint8Array} input
 * @param {PemDecodeAllOptions} [options]
 * @returns {PemBlock[]}
 */
export function decodePemAll(input, options) {
  const maxBytes = options?.maxBytes ?? DEFAULT_MAX_BYTES
  const maxBlocks = options?.maxBlocks ?? DEFAULT_MAX_BLOCKS
  const allowExplanatoryText = options?.allowExplanatoryText ?? true
  const str = normalizePemInput(input, maxBytes)

  /** @type {PemBlock[]} */
  const blocks = []
  let pos = 0

  while (pos < str.length) {
    const found = findNextPemBlock(str, pos, allowExplanatoryText)
    if (found === undefined) {
      break
    }
    if (blocks.length >= maxBlocks) {
      throw new Asn1Error(
        'MAX_NODES_EXCEEDED',
        `PEM bundle exceeds maximum block limit (${maxBlocks})`,
        pos
      )
    }
    assertExpectedLabel(found.block.label, options?.expectedLabel, pos)
    blocks.push(found.block)
    pos = found.nextPos
  }

  return blocks
}

/**
 * Encode `bytes` with an RFC 7468 PEM encapsulation boundary.
 *
 * @param {string} label
 * @param {Uint8Array} bytes
 * @param {PemEncodeOptions} [options]
 * @returns {string}
 */
export function encodePem(label, bytes, options) {
  if (typeof label !== 'string' || !isValidPemLabel(label)) {
    throw new Asn1Error(
      'INVALID_PEM',
      'Invalid RFC 7468 PEM encapsulation label',
      0
    )
  }
  if (!(bytes instanceof Uint8Array)) {
    throw new Asn1Error(
      'INVALID_INPUT',
      'Expected Uint8Array payload for PEM',
      0
    )
  }

  const lineLength = options?.lineLength ?? 64
  if (
    !Number.isSafeInteger(lineLength) ||
    lineLength < 4 ||
    lineLength > 1_048_576 ||
    lineLength % 4 !== 0
  ) {
    throw new Asn1Error(
      'INVALID_INPUT',
      'PEM lineLength must be a positive multiple of 4 (<= 1,048,576)',
      0
    )
  }

  const eol = options?.eol ?? '\n'
  if (eol !== '\n' && eol !== '\r\n') {
    throw new Asn1Error('INVALID_INPUT', 'PEM eol must be "\\n" or "\\r\\n"', 0)
  }

  const header = `${BEGIN_PREFIX}${label}${BOUNDARY_SUFFIX}${eol}`
  const footer = `${END_PREFIX}${label}${BOUNDARY_SUFFIX}${eol}`

  const len = bytes.length
  if (len === 0) {
    return `${header}${footer}`
  }

  // Encode base64 wrapped at `lineLength` characters (always a multiple of 4)
  /** @type {string[]} */
  const lines = []
  const bytesPerLine = (lineLength / 4) * 3
  let pos = 0

  while (pos < len) {
    const chunkEnd = Math.min(pos + bytesPerLine, len)
    let line = ''
    let i = pos
    const fullEnd = chunkEnd - ((chunkEnd - pos) % 3)

    for (; i < fullEnd; i += 3) {
      const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2]
      line +=
        B64_ALPHABET[(n >>> 18) & 63] +
        B64_ALPHABET[(n >>> 12) & 63] +
        B64_ALPHABET[(n >>> 6) & 63] +
        B64_ALPHABET[n & 63]
    }

    const rem = chunkEnd - i
    if (rem === 1) {
      const b0 = bytes[i]
      line += `${B64_ALPHABET[b0 >>> 2]}${B64_ALPHABET[(b0 & 0x03) << 4]}==`
    } else if (rem === 2) {
      const n = (bytes[i] << 8) | bytes[i + 1]
      line += `${B64_ALPHABET[(n >>> 10) & 63]}${B64_ALPHABET[(n >>> 4) & 63]}${B64_ALPHABET[(n & 0x0f) << 2]}=`
    }

    lines.push(line)
    pos = chunkEnd
  }

  return `${header}${lines.join(eol)}${eol}${footer}`
}
