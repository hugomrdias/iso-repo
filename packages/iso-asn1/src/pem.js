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

const HAS_NATIVE_FROM_BASE64 =
  typeof (/** @type {any} */ (Uint8Array).fromBase64) === 'function'
const HAS_NATIVE_TO_BASE64 =
  typeof (/** @type {any} */ (Uint8Array.prototype).toBase64) === 'function'

/** @type {Int8Array | undefined} */
let b64Lut

/** @returns {Int8Array} */
function getB64Lut() {
  if (b64Lut === undefined) {
    b64Lut = new Int8Array(128).fill(-1)
    for (let i = 0; i < B64_ALPHABET.length; i++) {
      b64Lut[B64_ALPHABET.charCodeAt(i)] = i
    }
  }
  return b64Lut
}

/** @type {TextDecoder | undefined} */
let utf8Decoder

/**
 * Validate an RFC 7468 §3 PEM label (non-empty, no leading/trailing/consecutive spaces or hyphens).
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
 * @param {string | Uint8Array} input
 * @param {number} maxBytes
 * @returns {string}
 */
function normalizePemInput(input, maxBytes) {
  if (typeof input === 'string') {
    if (input.length > maxBytes) {
      throw new Asn1Error(
        'ERR_ASN1_MAX_BYTES_EXCEEDED',
        'PEM input exceeds maxBytes',
        { offset: 0 }
      )
    }
    return input
  }
  if (input instanceof Uint8Array) {
    if (input.byteLength > maxBytes) {
      throw new Asn1Error(
        'ERR_ASN1_MAX_BYTES_EXCEEDED',
        'PEM input exceeds maxBytes',
        { offset: 0 }
      )
    }
    if (utf8Decoder === undefined) {
      utf8Decoder = new TextDecoder('utf-8', { fatal: true })
    }
    try {
      return utf8Decoder.decode(input)
    } catch (err) {
      throw new Asn1Error('ERR_ASN1_INVALID_PEM', 'Invalid UTF-8 in PEM', {
        offset: 0,
        cause: err,
      })
    }
  }
  throw new Asn1Error(
    'ERR_ASN1_INVALID_INPUT',
    'Expected string or Uint8Array',
    { offset: 0 }
  )
}

/**
 * Parse a line-anchored PEM boundary (`-----BEGIN <label>-----` or `-----END <label>-----`).
 *
 * @param {string} str
 * @param {number} start
 * @param {number} end
 * @param {string} prefix
 * @returns {string}
 */
function parseBoundaryLabel(str, start, end, prefix) {
  if (
    end - start <= prefix.length + BOUNDARY_SUFFIX.length ||
    !str.startsWith(BOUNDARY_SUFFIX, end - BOUNDARY_SUFFIX.length)
  ) {
    throw new Asn1Error('ERR_ASN1_INVALID_PEM', 'Malformed PEM boundary', {
      offset: start,
    })
  }
  const label = str.slice(start + prefix.length, end - BOUNDARY_SUFFIX.length)
  if (!isValidPemLabel(label)) {
    throw new Asn1Error('ERR_ASN1_INVALID_PEM', 'Invalid PEM label', {
      offset: start,
    })
  }
  return label
}

/**
 * Decode strict RFC 4648 base64 payload in `str[start..end)` (LF/CRLF line breaks only).
 *
 * @param {string} str
 * @param {number} start
 * @param {number} end
 * @returns {Uint8Array<ArrayBuffer>}
 */
function decodeStrictBase64(str, start, end) {
  if (HAS_NATIVE_FROM_BASE64) {
    const body = str.slice(start, end)
    if (body.includes(' ') || body.includes('\t') || body.includes('\f')) {
      throw new Asn1Error(
        'ERR_ASN1_INVALID_BASE64',
        'Invalid base64 character',
        {
          offset: start,
        }
      )
    }
    try {
      return /** @type {Uint8Array<ArrayBuffer>} */ (
        /** @type {any} */ (Uint8Array).fromBase64(body, {
          lastChunkHandling: 'strict',
        })
      )
    } catch (err) {
      throw new Asn1Error(
        'ERR_ASN1_INVALID_BASE64',
        'Invalid base64 in PEM body',
        { offset: start, cause: err }
      )
    }
  }

  const lut = getB64Lut()
  const out = new Uint8Array(((end - start) >>> 2) * 3 + 3)
  let outPos = 0
  let acc = 0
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
          'ERR_ASN1_INVALID_BASE64',
          'Invalid base64 padding',
          { offset: i }
        )
      }
      sawPad = true
      padCount++
      qCount++
      if (qCount === 4) {
        if (padCount === 2) {
          if ((acc & 0x0f) !== 0) {
            throw new Asn1Error(
              'ERR_ASN1_INVALID_BASE64',
              'Non-zero padding bits',
              { offset: i }
            )
          }
          out[outPos++] = acc >>> 4
        } else {
          if ((acc & 0x03) !== 0) {
            throw new Asn1Error(
              'ERR_ASN1_INVALID_BASE64',
              'Non-zero padding bits',
              { offset: i }
            )
          }
          out[outPos++] = acc >>> 10
          out[outPos++] = (acc >>> 2) & 0xff
        }
        acc = 0
        qCount = 0
      }
      continue
    }
    if (sawPad) {
      throw new Asn1Error(
        'ERR_ASN1_INVALID_BASE64',
        'Data after base64 padding',
        { offset: i }
      )
    }
    const val = c < 128 ? lut[c] : -1
    if (val < 0) {
      throw new Asn1Error(
        'ERR_ASN1_INVALID_BASE64',
        'Invalid base64 character',
        { offset: i }
      )
    }
    acc = (acc << 6) | val
    qCount++
    if (qCount === 4) {
      out[outPos++] = acc >>> 16
      out[outPos++] = (acc >>> 8) & 0xff
      out[outPos++] = acc & 0xff
      acc = 0
      qCount = 0
    }
  }

  if (qCount !== 0) {
    throw new Asn1Error('ERR_ASN1_INVALID_BASE64', 'Truncated base64', {
      offset: end,
    })
  }
  return outPos === out.length ? out : out.subarray(0, outPos)
}

/**
 * Find the next PEM block at or after `searchFrom`.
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
    const nl = str.indexOf('\n', pos)
    const rawEnd = nl === -1 ? len : nl
    const lineEnd =
      rawEnd > pos && str.charCodeAt(rawEnd - 1) === 13 ? rawEnd - 1 : rawEnd
    const nextLine = nl === -1 ? len : nl + 1

    if (str.startsWith(BEGIN_PREFIX, pos)) {
      const label = parseBoundaryLabel(str, pos, lineEnd, BEGIN_PREFIX)
      if (
        !allowExplanatoryText &&
        !isAsciiWhitespaceOnly(str, searchFrom, pos)
      ) {
        throw new Asn1Error(
          'ERR_ASN1_INVALID_PEM',
          'Unexpected text before PEM boundary',
          { offset: searchFrom }
        )
      }

      const bodyStart = nextLine
      let cur = bodyStart
      while (cur < len) {
        const curNl = str.indexOf('\n', cur)
        const curRawEnd = curNl === -1 ? len : curNl
        const curEnd =
          curRawEnd > cur && str.charCodeAt(curRawEnd - 1) === 13
            ? curRawEnd - 1
            : curRawEnd
        const afterEnd = curNl === -1 ? len : curNl + 1

        if (str.startsWith(END_PREFIX, cur)) {
          const endLabel = parseBoundaryLabel(str, cur, curEnd, END_PREFIX)
          if (endLabel !== label) {
            throw new Asn1Error(
              'ERR_ASN1_PEM_LABEL_MISMATCH',
              'PEM label mismatch',
              { offset: cur }
            )
          }
          return {
            block: { label, bytes: decodeStrictBase64(str, bodyStart, cur) },
            nextPos: afterEnd,
          }
        }
        cur = afterEnd
      }

      throw new Asn1Error('ERR_ASN1_INVALID_PEM', 'Missing PEM END boundary', {
        offset: pos,
      })
    }

    if (str.startsWith(END_PREFIX, pos)) {
      throw new Asn1Error(
        'ERR_ASN1_INVALID_PEM',
        'Unexpected PEM END boundary',
        { offset: pos }
      )
    }
    if (!allowExplanatoryText && !isAsciiWhitespaceOnly(str, pos, lineEnd)) {
      throw new Asn1Error(
        'ERR_ASN1_INVALID_PEM',
        'Unexpected text outside PEM',
        { offset: pos }
      )
    }
    pos = nextLine
  }

  return undefined
}

/**
 * @param {string} label
 * @param {string | readonly string[] | undefined} expected
 * @param {number} offset
 */
function assertExpectedLabel(label, expected, offset) {
  if (expected === undefined) {
    return
  }
  const ok =
    typeof expected === 'string' ? label === expected : expected.includes(label)
  if (!ok) {
    throw new Asn1Error(
      'ERR_ASN1_PEM_UNEXPECTED_LABEL',
      'Unexpected PEM label',
      { offset }
    )
  }
}

/**
 * Decode a single strict RFC 7468 PEM block into `{ label, bytes }`.
 *
 * @param {string | Uint8Array} input
 * @param {PemDecodeOptions} [options]
 * @returns {PemBlock}
 */
export function decodePem(input, options) {
  const allowText = options?.allowExplanatoryText ?? false
  const str = normalizePemInput(input, options?.maxBytes ?? DEFAULT_MAX_BYTES)
  const found = findNextPemBlock(str, 0, allowText)
  if (found === undefined) {
    throw new Asn1Error('ERR_ASN1_INVALID_PEM', 'No PEM block found', {
      offset: 0,
    })
  }

  if (found.nextPos < str.length) {
    if (!allowText) {
      if (!isAsciiWhitespaceOnly(str, found.nextPos, str.length)) {
        throw new Asn1Error(
          'ERR_ASN1_INVALID_PEM',
          'Unexpected trailing data after PEM',
          { offset: found.nextPos }
        )
      }
    } else if (findNextPemBlock(str, found.nextPos, true) !== undefined) {
      throw new Asn1Error('ERR_ASN1_INVALID_PEM', 'Multiple PEM blocks found', {
        offset: found.nextPos,
      })
    }
  }

  assertExpectedLabel(found.block.label, options?.expectedLabel, 0)
  return found.block
}

/**
 * Decode all RFC 7468 PEM blocks in `input` (e.g. certificate chains or CA bundles).
 *
 * @param {string | Uint8Array} input
 * @param {PemDecodeAllOptions} [options]
 * @returns {PemBlock[]}
 */
export function decodePemAll(input, options) {
  const maxBlocks = options?.maxBlocks ?? DEFAULT_MAX_BLOCKS
  const allowText = options?.allowExplanatoryText ?? true
  const str = normalizePemInput(input, options?.maxBytes ?? DEFAULT_MAX_BYTES)

  /** @type {PemBlock[]} */
  const blocks = []
  let pos = 0
  while (pos < str.length) {
    const found = findNextPemBlock(str, pos, allowText)
    if (found === undefined) {
      break
    }
    if (blocks.length >= maxBlocks) {
      throw new Asn1Error('ERR_ASN1_MAX_NODES_EXCEEDED', 'Exceeded maxBlocks', {
        offset: pos,
      })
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
    throw new Asn1Error('ERR_ASN1_INVALID_PEM', 'Invalid PEM label', {
      offset: 0,
    })
  }
  if (!(bytes instanceof Uint8Array)) {
    throw new Asn1Error('ERR_ASN1_INVALID_INPUT', 'Expected Uint8Array', {
      offset: 0,
    })
  }

  const lineLength = options?.lineLength ?? 64
  if (
    !Number.isSafeInteger(lineLength) ||
    lineLength < 4 ||
    lineLength > 1_048_576 ||
    lineLength % 4 !== 0
  ) {
    throw new Asn1Error('ERR_ASN1_INVALID_INPUT', 'Invalid PEM lineLength', {
      offset: 0,
    })
  }

  const eol = options?.eol ?? '\n'
  if (eol !== '\n' && eol !== '\r\n') {
    throw new Asn1Error('ERR_ASN1_INVALID_INPUT', 'Invalid PEM eol', {
      offset: 0,
    })
  }

  const header = `${BEGIN_PREFIX}${label}${BOUNDARY_SUFFIX}${eol}`
  const footer = `${END_PREFIX}${label}${BOUNDARY_SUFFIX}${eol}`
  const len = bytes.length
  if (len === 0) {
    return `${header}${footer}`
  }

  if (HAS_NATIVE_TO_BASE64) {
    /** @type {string} */
    const b64 = /** @type {any} */ (bytes).toBase64()
    if (b64.length <= lineLength) {
      return `${header}${b64}${eol}${footer}`
    }
    /** @type {string[]} */
    const lines = []
    for (let i = 0; i < b64.length; i += lineLength) {
      lines.push(b64.slice(i, i + lineLength))
    }
    return `${header}${lines.join(eol)}${eol}${footer}`
  }

  /** @type {string[]} */
  const lines = []
  const bytesPerLine = (lineLength / 4) * 3
  for (let pos = 0; pos < len; pos += bytesPerLine) {
    const chunkEnd = Math.min(pos + bytesPerLine, len)
    const fullEnd = chunkEnd - ((chunkEnd - pos) % 3)
    let line = ''
    let i = pos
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
  }

  return `${header}${lines.join(eol)}${eol}${footer}`
}
