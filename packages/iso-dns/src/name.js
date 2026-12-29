/**
 * RFC 1035 §3.1 & §4.1.4 DNS domain-name label and compression-pointer codec.
 *
 * @module
 */

import { DnsError } from './errors.js'

/**
 * @import { DecodedName, DecodeNameOptions } from './types.js'
 * @import { ByteWriter } from './writer.js'
 */

const MAX_NAME_LENGTH = 255
const MAX_LABEL_LENGTH = 63
const MAX_POINTER_OFFSET = 0x3fff
const DEFAULT_MAX_POINTERS = 64

const textEncoder = new TextEncoder()
const textDecoderStrict = new TextDecoder('utf-8', {
  fatal: true,
  ignoreBOM: true,
})

/** Reusable scratch buffers for suffix-compression depth tracking in `writeName`. */
/** @type {string[]} */
const pendingKeys = []
/** @type {number[]} */
const pendingOffsets = []

/**
 * Encode a DNS name containing backslash escapes (`\.`, `\\`, `\DDD`) or
 * non-ASCII UTF-8 into its exact uncompressed RFC 1035 wire bytes (`<= 255 B`).
 *
 * @param {string} name
 * @returns {Uint8Array}
 */
function encodeEscapedWire(name) {
  const len = name.length
  if (len === 0 || name === '.') {
    return new Uint8Array(1)
  }

  const out = new Uint8Array(MAX_NAME_LENGTH)
  let outPos = 0
  let labelStart = 0
  let labelLen = 0
  let i = 0

  /** @param {number} at */
  const finishLabel = (at) => {
    if (labelLen === 0) {
      throw new DnsError('ERR_DNS_INVALID_NAME', 'Empty DNS label', {
        offset: at,
      })
    }
    out[labelStart] = labelLen
    outPos = labelStart + 1 + labelLen
    labelStart = outPos
    labelLen = 0
  }

  /**
   * @param {number} byte
   * @param {number} at
   */
  const pushByte = (byte, at) => {
    labelLen++
    if (labelLen > MAX_LABEL_LENGTH) {
      throw new DnsError(
        'ERR_DNS_INVALID_LABEL',
        'DNS label exceeds maximum length of 63 octets',
        { offset: at }
      )
    }
    const writePos = labelStart + labelLen
    // Reserve final byte for terminating 0x00 root octet
    if (writePos >= MAX_NAME_LENGTH) {
      throw new DnsError(
        'ERR_DNS_NAME_TOO_LONG',
        'DNS name exceeds maximum wire length of 255 octets',
        { offset: at }
      )
    }
    out[writePos] = byte
  }

  /**
   * @param {number} pos
   * @returns {number}
   */
  const pushCodePoint = (pos) => {
    const cp = name.codePointAt(pos)
    if (cp === undefined) {
      throw new DnsError(
        'ERR_DNS_INVALID_NAME',
        'Incomplete escape in DNS name',
        { offset: pos }
      )
    }
    if (cp < 0x80) {
      pushByte(cp, pos)
      return 1
    }
    const step = cp > 0xffff ? 2 : 1
    const encoded = textEncoder.encode(name.slice(pos, pos + step))
    for (let k = 0; k < encoded.length; k++) {
      pushByte(encoded[k], pos)
    }
    return step
  }

  while (i < len) {
    const ch = name.charCodeAt(i)
    if (ch === 0x2e) {
      finishLabel(i)
      i++
      if (i === len) {
        out[outPos++] = 0
        return out.subarray(0, outPos)
      }
      continue
    }

    if (ch === 0x5c) {
      if (i + 1 >= len) {
        throw new DnsError(
          'ERR_DNS_INVALID_NAME',
          'Incomplete escape in DNS name',
          { offset: i }
        )
      }
      const d1 = name.charCodeAt(i + 1)
      if (d1 >= 0x30 && d1 <= 0x39) {
        const d2 = i + 2 < len ? name.charCodeAt(i + 2) : -1
        const d3 = i + 3 < len ? name.charCodeAt(i + 3) : -1
        if (d2 < 0x30 || d2 > 0x39 || d3 < 0x30 || d3 > 0x39) {
          throw new DnsError(
            'ERR_DNS_INVALID_NAME',
            'Invalid decimal escape in DNS name',
            { offset: i }
          )
        }
        const octet = (d1 - 0x30) * 100 + (d2 - 0x30) * 10 + (d3 - 0x30)
        if (octet > 255) {
          throw new DnsError(
            'ERR_DNS_INVALID_NAME',
            'Decimal escape value out of byte range',
            { offset: i }
          )
        }
        pushByte(octet, i)
        i += 4
      } else {
        i += 1 + pushCodePoint(i + 1)
      }
    } else if (ch < 0x80) {
      pushByte(ch, i)
      i++
    } else {
      i += pushCodePoint(i)
    }
  }

  if (labelLen > 0) {
    finishLabel(len)
  }
  out[outPos++] = 0
  return out.subarray(0, outPos)
}

/**
 * Validate a pure-ASCII name without backslash escapes.
 * Returns the effective end index (excluding a single trailing dot), or `-1`
 * if the slow escape/UTF-8 path is needed.
 *
 * @param {string} name
 * @returns {number}
 */
function validateFastAsciiName(name) {
  let end = name.length
  if (end > 0 && name.charCodeAt(end - 1) === 0x2e) {
    if (end >= 2 && name.charCodeAt(end - 2) === 0x5c) {
      return -1
    }
    end--
  }
  if (end === 0) {
    return 0
  }

  let labelLen = 0
  for (let i = 0; i < end; i++) {
    const c = name.charCodeAt(i)
    if (c === 0x5c || c >= 0x80) {
      return -1
    }
    if (c === 0x2e) {
      if (labelLen === 0) {
        throw new DnsError('ERR_DNS_INVALID_NAME', 'Empty DNS label', {
          offset: i,
        })
      }
      labelLen = 0
    } else {
      labelLen++
      if (labelLen > MAX_LABEL_LENGTH) {
        throw new DnsError(
          'ERR_DNS_INVALID_LABEL',
          'DNS label exceeds maximum length of 63 octets',
          { offset: i }
        )
      }
    }
  }
  if (labelLen === 0) {
    throw new DnsError('ERR_DNS_INVALID_NAME', 'Empty DNS label', {
      offset: end,
    })
  }
  if (end + 2 > MAX_NAME_LENGTH) {
    throw new DnsError(
      'ERR_DNS_NAME_TOO_LONG',
      'DNS name exceeds maximum wire length of 255 octets',
      { offset: end }
    )
  }
  return end
}

/**
 * Write uncompressed ASCII labels `[0..fastEnd)` into `target` at `offset`.
 *
 * @param {string} name
 * @param {number} fastEnd
 * @param {Uint8Array} target
 * @param {number} offset
 * @returns {number} Next byte offset after trailing `0x00`.
 */
function writeAsciiLabels(name, fastEnd, target, offset) {
  let pos = offset
  let start = 0
  while (start < fastEnd) {
    let dot = name.indexOf('.', start)
    if (dot === -1 || dot > fastEnd) {
      dot = fastEnd
    }
    target[pos++] = dot - start
    for (let i = start; i < dot; i++) {
      target[pos++] = name.charCodeAt(i)
    }
    start = dot + 1
  }
  target[pos++] = 0
  return pos
}

/**
 * Compute the uncompressed RFC 1035 wire byte length of a domain name.
 *
 * @param {string} name
 * @returns {number}
 */
export function nameLength(name) {
  if (typeof name !== 'string') {
    throw new DnsError('ERR_DNS_INVALID_INPUT', 'DNS name must be a string')
  }
  const fastEnd = validateFastAsciiName(name)
  return fastEnd >= 0
    ? fastEnd === 0
      ? 1
      : fastEnd + 2
    : encodeEscapedWire(name).byteLength
}

/**
 * Encode a domain name in uncompressed RFC 1035 wire format.
 *
 * When `out` is provided, writes into `out` starting at `offset` and returns a
 * `subarray` view covering the written bytes.
 *
 * @param {string} name
 * @param {Uint8Array} [out]
 * @param {number} [offset]
 * @returns {Uint8Array}
 */
export function encodeName(name, out, offset = 0) {
  if (typeof name !== 'string') {
    throw new DnsError('ERR_DNS_INVALID_INPUT', 'DNS name must be a string')
  }
  if (out !== undefined) {
    if (!(out instanceof Uint8Array)) {
      throw new DnsError(
        'ERR_DNS_INVALID_INPUT',
        'Output buffer must be a Uint8Array'
      )
    }
    if (!Number.isInteger(offset) || offset < 0) {
      throw new DnsError(
        'ERR_DNS_INVALID_INPUT',
        'Offset must be a non-negative integer'
      )
    }
  }

  const fastEnd = validateFastAsciiName(name)
  if (fastEnd >= 0) {
    const wireLen = fastEnd === 0 ? 1 : fastEnd + 2
    const target = out ?? new Uint8Array(wireLen)
    if (offset + wireLen > target.byteLength) {
      throw new DnsError(
        'ERR_DNS_TRUNCATED',
        'Output buffer too small for DNS name',
        { offset }
      )
    }
    const endPos = writeAsciiLabels(name, fastEnd, target, offset)
    return out ? target.subarray(offset, endPos) : target
  }

  const encoded = encodeEscapedWire(name)
  if (out === undefined) {
    return encoded.slice()
  }
  if (offset + encoded.byteLength > out.byteLength) {
    throw new DnsError(
      'ERR_DNS_TRUNCATED',
      'Output buffer too small for DNS name',
      { offset }
    )
  }
  out.set(encoded, offset)
  return out.subarray(offset, offset + encoded.byteLength)
}

/**
 * Internal helper: write a domain name into a {@link ByteWriter} with optional
 * RFC 1035 §4.1.4 suffix compression (bounded to `DEFAULT_MAX_POINTERS`).
 *
 * @param {ByteWriter} writer
 * @param {string} name
 * @param {Map<string, number> | undefined} compression
 * @param {number} baseOffset
 */
export function writeName(writer, name, compression, baseOffset) {
  if (typeof name !== 'string') {
    throw new DnsError('ERR_DNS_INVALID_INPUT', 'DNS name must be a string')
  }
  const fastEnd = validateFastAsciiName(name)
  if (fastEnd === 0) {
    writer.u8(0)
    return
  }
  if (fastEnd < 0) {
    writer.bytes(encodeEscapedWire(name))
    return
  }
  if (compression === undefined) {
    writer.ensure(fastEnd + 2)
    writer.pos = writeAsciiLabels(name, fastEnd, writer.buf, writer.pos)
    return
  }

  let pendingCount = 0
  let start = 0
  while (start < fastEnd) {
    const suffix =
      start === 0 && fastEnd === name.length ? name : name.slice(start, fastEnd)
    const entry = compression.get(suffix)
    if (entry !== undefined) {
      const targetDepth = entry >>> 14
      if (targetDepth < DEFAULT_MAX_POINTERS) {
        writer.u16(0xc000 | (entry & MAX_POINTER_OFFSET))
        const finalDepth = targetDepth + 1
        if (finalDepth < DEFAULT_MAX_POINTERS) {
          const packedDepth = finalDepth << 14
          for (let k = 0; k < pendingCount; k++) {
            compression.set(pendingKeys[k], packedDepth | pendingOffsets[k])
            pendingKeys[k] = ''
          }
        } else {
          for (let k = 0; k < pendingCount; k++) {
            pendingKeys[k] = ''
          }
        }
        return
      }
    }
    const wireOffset = writer.pos - baseOffset
    if (wireOffset <= MAX_POINTER_OFFSET) {
      pendingKeys[pendingCount] = suffix
      pendingOffsets[pendingCount] = wireOffset
      pendingCount++
    }
    let dot = name.indexOf('.', start)
    if (dot === -1 || dot > fastEnd) {
      dot = fastEnd
    }
    const labelLen = dot - start
    writer.ensure(1 + labelLen)
    const buf = writer.buf
    let pos = writer.pos
    buf[pos++] = labelLen
    for (let i = start; i < dot; i++) {
      buf[pos++] = name.charCodeAt(i)
    }
    writer.pos = pos
    start = dot + 1
  }
  writer.u8(0)
  for (let k = 0; k < pendingCount; k++) {
    compression.set(pendingKeys[k], pendingOffsets[k])
    pendingKeys[k] = ''
  }
}

/**
 * Format a byte as a 3-digit zero-padded decimal escape (`\DDD`).
 *
 * @param {number} b
 * @returns {string}
 */
function escapeOctet(b) {
  return b < 10 ? `\\00${b}` : b < 100 ? `\\0${b}` : `\\${b}`
}

/**
 * Decode a DNS label containing `.`, `\`, control chars, or non-ASCII octets.
 * Preserves valid UTF-8 and escapes `.`, `\`, control chars, and invalid UTF-8
 * octets per RFC 1035 §5.1 for lossless round-tripping.
 *
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {number} end
 * @returns {string}
 */
function decodeComplexLabel(bytes, start, end) {
  let hasHigh = false
  for (let i = start; i < end; i++) {
    if (bytes[i] >= 0x80) {
      hasHigh = true
      break
    }
  }

  let decoded
  if (hasHigh) {
    try {
      decoded = textDecoderStrict.decode(bytes.subarray(start, end))
    } catch {
      decoded = undefined
    }
  }

  let out = ''
  if (decoded !== undefined) {
    for (let i = 0; i < decoded.length; i++) {
      const c = decoded.charCodeAt(i)
      out +=
        c === 0x2e
          ? '\\.'
          : c === 0x5c
            ? '\\\\'
            : c < 0x20 || c === 0x7f
              ? escapeOctet(c)
              : decoded[i]
    }
    return out
  }

  for (let i = start; i < end; i++) {
    const b = bytes[i]
    out +=
      b === 0x2e
        ? '\\.'
        : b === 0x5c
          ? '\\\\'
          : b < 0x20 || b >= 0x7f
            ? escapeOctet(b)
            : String.fromCharCode(b)
  }
  return out
}

/** Bytes consumed by the most recent {@link readName} call. */
export let lastNameBytesRead = 0

/**
 * Internal zero-wrapper domain name decoder. Sets {@link lastNameBytesRead}
 * and returns the decoded domain name string directly.
 *
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @param {number} maxPointers
 * @param {number} maxNameLength
 * @param {number} maxLabelLength
 * @param {boolean} allowPointers
 * @param {boolean} allowForwardPointers
 * @param {number} minPointerOffset
 * @returns {string}
 */
export function readName(
  bytes,
  offset,
  maxPointers,
  maxNameLength,
  maxLabelLength,
  allowPointers,
  allowForwardPointers,
  minPointerOffset
) {
  const len = bytes.byteLength
  if (offset < 0 || offset >= len) {
    throw new DnsError(
      'ERR_DNS_TRUNCATED',
      'Unexpected end of input while decoding domain name',
      { offset }
    )
  }

  let pos = offset
  let jumped = false
  let bytesRead = 0
  let jumps = 0
  let wireLen = 0
  let minTarget = offset
  /** @type {Set<number> | undefined} */
  let visited
  let out = ''

  while (true) {
    if (pos >= len) {
      throw new DnsError(
        'ERR_DNS_TRUNCATED',
        'Unexpected end of input while decoding domain name',
        { offset: pos }
      )
    }
    const b = bytes[pos]
    if (b === 0) {
      if (++wireLen > maxNameLength) {
        throw new DnsError(
          'ERR_DNS_NAME_TOO_LONG',
          'Decoded domain name exceeds maximum wire length',
          { offset: pos }
        )
      }
      if (!jumped) {
        bytesRead = pos + 1 - offset
      }
      break
    }

    const tag = b & 0xc0
    if (tag === 0xc0) {
      if (!allowPointers) {
        throw new DnsError(
          'ERR_DNS_INVALID_POINTER',
          'Compression pointer is not allowed in this context',
          { offset: pos }
        )
      }
      if (pos + 1 >= len) {
        throw new DnsError(
          'ERR_DNS_TRUNCATED',
          'Truncated compression pointer',
          { offset: pos }
        )
      }
      const ptr = ((b & 0x3f) << 8) | bytes[pos + 1]
      if (!jumped) {
        bytesRead = pos + 2 - offset
        jumped = true
      }
      if (++jumps > maxPointers) {
        throw new DnsError(
          'ERR_DNS_MAX_POINTERS',
          'Compression pointer jump limit exceeded',
          { offset: pos }
        )
      }
      if (ptr < minPointerOffset || ptr >= len) {
        throw new DnsError(
          'ERR_DNS_INVALID_POINTER',
          'Compression pointer out of bounds',
          { offset: pos }
        )
      }
      if (allowForwardPointers) {
        if (ptr === pos || visited?.has(ptr)) {
          throw new DnsError(
            'ERR_DNS_POINTER_LOOP',
            'Compression pointer loop detected',
            { offset: pos }
          )
        }
        if (visited === undefined) {
          visited = new Set([offset])
        }
        visited.add(ptr)
      } else {
        if (ptr >= minTarget) {
          throw new DnsError(
            ptr > pos ? 'ERR_DNS_INVALID_POINTER' : 'ERR_DNS_POINTER_LOOP',
            ptr > pos
              ? 'Forward compression pointer is not allowed'
              : 'Compression pointer loop detected',
            { offset: pos }
          )
        }
        minTarget = ptr
      }
      pos = ptr
      continue
    }

    if (tag !== 0 || b > maxLabelLength) {
      throw new DnsError(
        'ERR_DNS_INVALID_LABEL',
        tag === 0
          ? 'DNS label exceeds maximum length'
          : 'Unsupported or reserved DNS label type',
        { offset: pos }
      )
    }

    wireLen += 1 + b
    // Account for the mandatory terminating 0x00 root octet
    if (wireLen >= maxNameLength) {
      throw new DnsError(
        'ERR_DNS_NAME_TOO_LONG',
        'Decoded domain name exceeds maximum wire length',
        { offset: pos }
      )
    }

    const labelStart = pos + 1
    const labelEnd = labelStart + b
    if (labelEnd > len) {
      throw new DnsError('ERR_DNS_TRUNCATED', 'Truncated DNS label', {
        offset: pos,
      })
    }

    // Single-pass fast ASCII decode; bail to complex decoder only on special bytes
    let label = ''
    let simple = true
    for (let i = labelStart; i < labelEnd; i++) {
      const c = bytes[i]
      if (c < 0x20 || c >= 0x7f || c === 0x2e || c === 0x5c) {
        simple = false
        break
      }
      label += String.fromCharCode(c)
    }
    if (!simple) {
      label = decodeComplexLabel(bytes, labelStart, labelEnd)
    }

    out = out.length === 0 ? label : `${out}.${label}`
    pos = labelEnd
  }

  lastNameBytesRead = bytesRead
  return out.length === 0 ? '.' : out
}

/**
 * Decode a DNS domain name from `bytes` starting at `offset`, resolving
 * RFC 1035 §4.1.4 compression pointers with loop and amplification protection.
 *
 * @param {Uint8Array} bytes
 * @param {number} [offset]
 * @param {DecodeNameOptions} [options]
 * @returns {DecodedName}
 */
export function decodeName(bytes, offset = 0, options = undefined) {
  if (!(bytes instanceof Uint8Array)) {
    throw new DnsError('ERR_DNS_INVALID_INPUT', 'Input must be a Uint8Array')
  }
  if (!Number.isInteger(offset) || offset < 0 || offset >= bytes.byteLength) {
    throw new DnsError(
      'ERR_DNS_TRUNCATED',
      'Unexpected end of input while decoding domain name',
      { offset }
    )
  }

  const name = readName(
    bytes,
    offset,
    options?.maxPointers ?? DEFAULT_MAX_POINTERS,
    options?.maxNameLength ?? MAX_NAME_LENGTH,
    options?.maxLabelLength ?? MAX_LABEL_LENGTH,
    options?.allowPointers ?? true,
    options?.allowForwardPointers ?? false,
    options?.minPointerOffset ?? 0
  )
  return { name, bytesRead: lastNameBytesRead }
}
