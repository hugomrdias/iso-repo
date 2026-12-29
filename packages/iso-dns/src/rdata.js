/**
 * RFC 1035, EDNS0 (RFC 6891), DNSSEC (RFC 4034/5155), CAA (RFC 8659),
 * TLSA (RFC 6698), SSHFP (RFC 4255), NAPTR (RFC 3403), SRV (RFC 2782),
 * and SVCB/HTTPS (RFC 9460/9461) RDATA encoders and decoders.
 *
 * @module
 */

import { readIpv4, readIpv6, writeIpv4, writeIpv6 } from 'iso-ip-codec/wire'
import {
  assertUint,
  RECORD_TYPE,
  resolveEnum,
  SVCB_PARAM,
  svcParamCodeToName,
  typeCodeToName,
} from './constants.js'
import { DnsError } from './errors.js'
import { lastNameBytesRead, readName, writeName } from './name.js'
import { readU16, readU32 } from './writer.js'

/**
 * @import {
 *   OptOption,
 *   RecordTypeName,
 *   SvcParam,
 *   SvcParamKeyName,
 * } from './types.js'
 * @import { ByteWriter } from './writer.js'
 */

const textEncoder = new TextEncoder()
const textDecoderStrict = new TextDecoder('utf-8', {
  fatal: true,
  ignoreBOM: true,
})

/**
 * @param {string} msg
 * @param {number} [offset]
 * @param {unknown} [cause]
 * @returns {never}
 */
function badRdata(msg, offset = 0, cause = undefined) {
  throw new DnsError('ERR_DNS_INVALID_RDATA', msg, { offset, cause })
}

/**
 * @param {string} msg
 * @param {number} offset
 * @returns {never}
 */
function trunc(msg, offset) {
  throw new DnsError('ERR_DNS_TRUNCATED', msg, { offset })
}

/**
 * @param {unknown} data
 * @param {string} label
 */
function requireObject(data, label) {
  if (!data || typeof data !== 'object') {
    badRdata(`Invalid ${label} RDATA`)
  }
}

/**
 * @param {unknown} val
 * @param {string} label
 */
function requireBytes(val, label) {
  if (!(val instanceof Uint8Array)) {
    badRdata(`Invalid ${label}`)
  }
}

/**
 * @param {unknown} ip
 * @param {Uint8Array} out
 * @param {number} offset
 */
function encodeV4(ip, out, offset) {
  if (typeof ip !== 'string') {
    badRdata('Invalid IPv4 address')
  }
  try {
    writeIpv4(ip, out, offset)
  } catch (err) {
    badRdata('Invalid IPv4 address', 0, err)
  }
}

/**
 * @param {unknown} ip
 * @param {Uint8Array} out
 * @param {number} offset
 */
function encodeV6(ip, out, offset) {
  if (typeof ip !== 'string') {
    badRdata('Invalid IPv6 address')
  }
  try {
    writeIpv6(ip, out, offset)
  } catch (err) {
    badRdata('Invalid IPv6 address', 0, err)
  }
}

/**
 * Resolve a record type name or numeric code to uint16.
 *
 * @param {RecordTypeName | number} type
 * @returns {number}
 */
export function resolveRecordType(type) {
  if (typeof type === 'string' && Object.hasOwn(RECORD_TYPE, type)) {
    return /** @type {Record<string, number>} */ (RECORD_TYPE)[type]
  }
  if (typeof type === 'number') {
    return assertUint(type, 0xffff, 'record type')
  }
  throw new DnsError('ERR_DNS_INVALID_PACKET', 'Unknown record type')
}

/**
 * Resolve an SVCB/HTTPS parameter key name or numeric code to uint16.
 *
 * @param {SvcParamKeyName | number} key
 * @returns {number}
 */
function resolveSvcParamKey(key) {
  return resolveEnum(
    SVCB_PARAM,
    key,
    0xffff,
    'ERR_DNS_INVALID_RDATA',
    'SVCB param key'
  )
}

/**
 * Read a domain name inside RDATA and verify it does not exceed `end` (or
 * matches `end` exactly when `exact` is true).
 *
 * @param {Uint8Array} bytes
 * @param {number} pos
 * @param {number} end
 * @param {number} maxPointers
 * @param {boolean} allowForward
 * @param {boolean} allowPointers
 * @param {boolean} exact
 * @returns {string}
 */
function readRdataName(
  bytes,
  pos,
  end,
  maxPointers,
  allowForward,
  allowPointers,
  exact
) {
  if (pos >= end) {
    trunc('Truncated domain name in RDATA', pos)
  }
  const name = readName(
    bytes,
    pos,
    allowPointers ? maxPointers : 0,
    255,
    63,
    allowPointers,
    allowPointers && allowForward,
    12
  )
  const next = pos + lastNameBytesRead
  if (next > end) {
    trunc('Domain name exceeds RDATA bounds', next)
  }
  if (exact && next !== end) {
    badRdata('RDATA length mismatch', next)
  }
  return name
}

/**
 * Decode an ASCII byte range as a string, falling back to strict UTF-8
 * (rejecting invalid UTF-8 byte sequences instead of silently inserting U+FFFD).
 *
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {number} end
 * @returns {string}
 */
function readUtf8Fast(bytes, start, end) {
  let s = ''
  for (let i = start; i < end; i++) {
    const b = bytes[i]
    if (b >= 0x80) {
      try {
        return textDecoderStrict.decode(bytes.subarray(start, end))
      } catch (err) {
        badRdata('Invalid UTF-8 in RDATA', start, err)
      }
    }
    s += String.fromCharCode(b)
  }
  return s
}

/**
 * Decode a single `<character-string>` (1-byte length + octets) as UTF-8.
 *
 * @param {Uint8Array} bytes
 * @param {number} pos
 * @param {number} end
 * @returns {{ value: string, nextPos: number }}
 */
function decodeCharString(bytes, pos, end) {
  if (pos >= end) {
    trunc('Truncated DNS character-string', pos)
  }
  const nextPos = pos + 1 + bytes[pos]
  if (nextPos > end) {
    trunc('Truncated DNS character-string', pos)
  }
  return { value: readUtf8Fast(bytes, pos + 1, nextPos), nextPos }
}

/**
 * Encode a length-prefixed UTF-8 `<character-string>` (`<= 255` octets).
 *
 * @param {ByteWriter} writer
 * @param {unknown} value
 * @param {boolean} [allowEmpty]
 */
function writeCharString(writer, value, allowEmpty = true) {
  if (typeof value !== 'string') {
    badRdata('DNS character-string must be a string')
  }
  if (value.length > 255 || (!allowEmpty && value.length === 0)) {
    badRdata('Invalid DNS character-string length')
  }
  const encoded = textEncoder.encode(value)
  if (encoded.byteLength > 255 || (!allowEmpty && encoded.byteLength === 0)) {
    badRdata('Invalid DNS character-string length')
  }
  writer.u8(encoded.byteLength)
  writer.bytes(encoded)
}

/**
 * Encode a UTF-8 string after verifying it cannot exceed packet `maxBytes`.
 *
 * @param {ByteWriter} writer
 * @param {string} value
 * @returns {Uint8Array}
 */
function encodeBoundedUtf8(writer, value) {
  // UTF-8 byte length is always >= UTF-16 length; fail before allocating
  if (value.length > 0xffff || value.length > writer.maxBytes - writer.pos) {
    throw new DnsError(
      'ERR_DNS_PACKET_TOO_LARGE',
      'Encoded DNS packet exceeds maximum byte length',
      { offset: writer.pos }
    )
  }
  return textEncoder.encode(value)
}

/**
 * Write a 1-byte length-prefixed `Uint8Array` (`<= 255` bytes).
 *
 * @param {ByteWriter} writer
 * @param {unknown} data
 * @param {string} label
 */
function writeU8Bytes(writer, data, label) {
  requireBytes(data, label)
  const arr = /** @type {Uint8Array} */ (data)
  if (arr.byteLength > 255) {
    badRdata(`${label} exceeds 255 octets`)
  }
  writer.u8(arr.byteLength)
  writer.bytes(arr)
}

/**
 * Decode RFC 4034 §4.1.2 / RFC 5155 type bit maps used in NSEC and NSEC3.
 *
 * @param {Uint8Array} bytes
 * @param {number} pos
 * @param {number} end
 * @param {boolean} allowEmpty
 * @returns {(RecordTypeName | number)[]}
 */
function decodeTypeBitMaps(bytes, pos, end, allowEmpty) {
  if (pos === end) {
    if (allowEmpty) {
      return []
    }
    badRdata('NSEC type bit map cannot be empty', pos)
  }
  /** @type {(RecordTypeName | number)[]} */
  const types = []
  let prevWindow = -1

  while (pos < end) {
    if (pos + 2 > end) {
      trunc('Truncated NSEC type bit map window', pos)
    }
    const windowBlock = bytes[pos]
    const bitmapLen = bytes[pos + 1]
    pos += 2

    if (windowBlock <= prevWindow) {
      badRdata('NSEC window blocks must be strictly increasing', pos - 2)
    }
    if (bitmapLen < 1 || bitmapLen > 32) {
      badRdata('NSEC bitmap length must be between 1 and 32', pos - 1)
    }
    if (pos + bitmapLen > end) {
      trunc('Truncated NSEC type bit map', pos)
    }
    if (bytes[pos + bitmapLen - 1] === 0) {
      badRdata(
        'NSEC bitmap must not contain trailing zero octets',
        pos + bitmapLen - 1
      )
    }

    const base = windowBlock << 8
    for (let i = 0; i < bitmapLen; i++) {
      const octet = bytes[pos + i]
      if (octet === 0) {
        continue
      }
      const octetBase = base + (i << 3)
      for (let bit = 0; bit < 8; bit++) {
        if ((octet & (0x80 >>> bit)) !== 0) {
          types.push(typeCodeToName(octetBase + bit))
        }
      }
    }

    prevWindow = windowBlock
    pos += bitmapLen
  }

  return types
}

/**
 * Encode RFC 4034 §4.1.2 / RFC 5155 type bit maps.
 *
 * @param {ByteWriter} writer
 * @param {readonly (RecordTypeName | number)[]} rrTypes
 * @param {boolean} allowEmpty
 */
function encodeTypeBitMaps(writer, rrTypes, allowEmpty) {
  if (!Array.isArray(rrTypes)) {
    badRdata('rrTypes must be an array')
  }
  if (rrTypes.length === 0) {
    if (allowEmpty) {
      return
    }
    badRdata('NSEC rrTypes cannot be empty')
  }

  const codes = rrTypes.map(resolveRecordType).sort((a, b) => a - b)
  const bitmap = new Uint8Array(32)
  let i = 0
  while (i < codes.length) {
    const windowBlock = codes[i] >>> 8
    bitmap.fill(0)
    let maxOctet = 0
    while (i < codes.length && codes[i] >>> 8 === windowBlock) {
      const low = codes[i++] & 0xff
      const octetIdx = low >>> 3
      bitmap[octetIdx] |= 0x80 >>> (low & 7)
      if (octetIdx > maxOctet) {
        maxOctet = octetIdx
      }
    }
    writer.u8(windowBlock)
    writer.u8(maxOctet + 1)
    writer.bytes(bitmap.subarray(0, maxOctet + 1))
  }
}

/**
 * Decode SVCB / HTTPS SvcParams (RFC 9460 §2.2 & §7, RFC 9461).
 *
 * @param {Uint8Array} bytes
 * @param {number} pos
 * @param {number} end
 * @param {number} priority
 * @returns {SvcParam[]}
 */
function decodeSvcParams(bytes, pos, end, priority) {
  const startPos = pos
  /** @type {SvcParam[]} */
  const params = []
  let prevKey = -1
  let hasAlpn = false
  let hasNoDefaultAlpn = false
  /** @type {number[] | undefined} */
  let mandatoryCodes
  /** @type {Set<number> | undefined} */
  let seenKeys

  while (pos < end) {
    if (pos + 4 > end) {
      trunc('Truncated SVCB parameter header', pos)
    }
    const key = readU16(bytes, pos)
    const valLen = readU16(bytes, pos + 2)
    pos += 4

    if (key <= prevKey) {
      badRdata('SVCB parameter keys must be strictly increasing', pos - 4)
    }
    const valEnd = pos + valLen
    if (valEnd > end) {
      trunc('Truncated SVCB parameter value', pos)
    }
    seenKeys?.add(key)

    switch (key) {
      case 0: {
        if (valLen === 0 || (valLen & 1) !== 0) {
          badRdata('Invalid SVCB mandatory parameter length', pos)
        }
        /** @type {(SvcParamKeyName | number)[]} */
        const keys = []
        mandatoryCodes = []
        seenKeys = new Set()
        let prevM = 0
        for (let p = pos; p < valEnd; p += 2) {
          const mk = readU16(bytes, p)
          if (mk <= prevM) {
            badRdata(
              'SVCB mandatory keys must be non-zero and strictly increasing',
              p
            )
          }
          prevM = mk
          mandatoryCodes.push(mk)
          keys.push(svcParamCodeToName(mk))
        }
        params.push({ key: 'mandatory', value: keys })
        break
      }
      case 1: {
        if (valLen === 0) {
          badRdata('SVCB alpn parameter cannot be empty', pos)
        }
        hasAlpn = true
        /** @type {string[]} */
        const alpns = []
        let p = pos
        while (p < valEnd) {
          const idLen = bytes[p]
          if (idLen === 0 || p + 1 + idLen > valEnd) {
            badRdata('Invalid SVCB alpn entry', p)
          }
          alpns.push(readUtf8Fast(bytes, p + 1, p + 1 + idLen))
          p += 1 + idLen
        }
        params.push({ key: 'alpn', value: alpns })
        break
      }
      case 2: {
        if (valLen !== 0) {
          badRdata('SVCB no-default-alpn value must be empty', pos)
        }
        hasNoDefaultAlpn = true
        params.push({ key: 'no-default-alpn' })
        break
      }
      case 3: {
        if (valLen !== 2) {
          badRdata('SVCB port value must be 2 bytes', pos)
        }
        params.push({ key: 'port', value: readU16(bytes, pos) })
        break
      }
      case 4:
      case 6: {
        const step = key === 4 ? 4 : 16
        if (valLen === 0 || (valLen & (step - 1)) !== 0) {
          badRdata('Invalid SVCB IP hint length', pos)
        }
        /** @type {string[]} */
        const ips = []
        for (let p = pos; p < valEnd; p += step) {
          ips.push(key === 4 ? readIpv4(bytes, p) : readIpv6(bytes, p))
        }
        params.push(
          key === 4
            ? { key: 'ipv4hint', value: ips }
            : { key: 'ipv6hint', value: ips }
        )
        break
      }
      case 5: {
        params.push({ key: 'ech', value: bytes.slice(pos, valEnd) })
        break
      }
      case 7: {
        try {
          params.push({
            key: 'dohpath',
            value: textDecoderStrict.decode(bytes.subarray(pos, valEnd)),
          })
        } catch (err) {
          badRdata('Invalid UTF-8 in SVCB dohpath', pos, err)
        }
        break
      }
      default: {
        params.push({ key, value: bytes.slice(pos, valEnd) })
        break
      }
    }

    prevKey = key
    pos = valEnd
  }

  // RFC 9460 §§7.1.1 & 7.4 ServiceMode parameter dependency validation
  if (priority > 0) {
    if (hasNoDefaultAlpn && !hasAlpn) {
      badRdata('SVCB no-default-alpn requires alpn parameter', startPos)
    }
    if (mandatoryCodes !== undefined && seenKeys !== undefined) {
      for (let i = 0; i < mandatoryCodes.length; i++) {
        if (!seenKeys.has(mandatoryCodes[i])) {
          badRdata('SVCB mandatory parameter references missing key', startPos)
        }
      }
    }
  }

  return params
}

/**
 * Encode SVCB / HTTPS SvcParams in RFC 9460 canonical key order.
 *
 * @param {ByteWriter} writer
 * @param {readonly SvcParam[]} params
 * @param {number} priority
 */
function encodeSvcParams(writer, params, priority) {
  if (!Array.isArray(params)) {
    badRdata('SVCB params must be an array')
  }
  if (params.length === 0) {
    return
  }

  const sorted = params
    .map((param) => ({ code: resolveSvcParamKey(param.key), param }))
    .sort((a, b) => a.code - b.code)

  let hasAlpn = false
  let hasNoDefaultAlpn = false
  /** @type {Set<number> | undefined} */
  const presentKeys = priority > 0 ? new Set() : undefined
  for (let i = 0; i < sorted.length; i++) {
    const code = sorted[i].code
    if (i > 0 && sorted[i - 1].code === code) {
      badRdata('Duplicate SVCB parameter key')
    }
    if (code === 1) {
      hasAlpn = true
    } else if (code === 2) {
      hasNoDefaultAlpn = true
    }
    presentKeys?.add(code)
  }

  if (priority > 0 && hasNoDefaultAlpn && !hasAlpn) {
    badRdata('SVCB no-default-alpn requires alpn parameter')
  }

  for (let i = 0; i < sorted.length; i++) {
    const { code, param } = sorted[i]
    const value = 'value' in param ? param.value : undefined

    writer.u16(code)
    const lenPos = writer.pos
    writer.u16(0)
    const valStart = writer.pos

    switch (code) {
      case 0: {
        if (!Array.isArray(value) || value.length === 0) {
          badRdata('SVCB mandatory value must be a non-empty array')
        }
        const mKeys = /** @type {readonly (SvcParamKeyName | number)[]} */ (
          value
        )
          .map(resolveSvcParamKey)
          .sort((a, b) => a - b)
        for (let k = 0; k < mKeys.length; k++) {
          if (mKeys[k] === 0 || (k > 0 && mKeys[k] === mKeys[k - 1])) {
            badRdata('SVCB mandatory keys must be non-zero and unique')
          }
          if (presentKeys !== undefined && !presentKeys.has(mKeys[k])) {
            badRdata('SVCB mandatory parameter references missing key')
          }
          writer.u16(mKeys[k])
        }
        break
      }
      case 1: {
        if (!Array.isArray(value) || value.length === 0) {
          badRdata('SVCB alpn value must be a non-empty string array')
        }
        for (let k = 0; k < value.length; k++) {
          writeCharString(writer, value[k], false)
        }
        break
      }
      case 2:
        break
      case 3: {
        writer.u16(assertUint(value, 0xffff, 'SVCB port'))
        break
      }
      case 4:
      case 6: {
        if (!Array.isArray(value) || value.length === 0) {
          badRdata('SVCB IP hint must be a non-empty array')
        }
        const step = code === 4 ? 4 : 16
        writer.ensure(value.length * step)
        for (let k = 0; k < value.length; k++) {
          if (code === 4) {
            encodeV4(value[k], writer.buf, writer.pos)
          } else {
            encodeV6(value[k], writer.buf, writer.pos)
          }
          writer.pos += step
        }
        break
      }
      case 7: {
        if (typeof value !== 'string') {
          badRdata('SVCB dohpath must be a string')
        }
        writer.bytes(encodeBoundedUtf8(writer, value))
        break
      }
      default: {
        requireBytes(value, 'SVCB parameter value')
        writer.bytes(/** @type {Uint8Array} */ (value))
        break
      }
    }

    const valLen = writer.pos - valStart
    if (valLen > 0xffff) {
      badRdata('SVCB parameter value exceeds 65535 bytes')
    }
    writer.setU16(lenPos, valLen)
  }
}

/**
 * Decode EDNS0 OPT RDATA options (RFC 6891 §6.1.2).
 *
 * @param {Uint8Array} bytes
 * @param {number} pos
 * @param {number} end
 * @returns {OptOption[]}
 */
export function decodeOptOptions(bytes, pos, end) {
  /** @type {OptOption[]} */
  const options = []
  while (pos < end) {
    if (pos + 4 > end) {
      trunc('Truncated EDNS0 OPT option header', pos)
    }
    const code = readU16(bytes, pos)
    const optLen = readU16(bytes, pos + 2)
    pos += 4
    if (pos + optLen > end) {
      trunc('Truncated EDNS0 OPT option data', pos)
    }
    options.push({ code, data: bytes.slice(pos, pos + optLen) })
    pos += optLen
  }
  return options
}

/**
 * Encode EDNS0 OPT RDATA options.
 *
 * @param {ByteWriter} writer
 * @param {readonly OptOption[]} options
 */
export function encodeOptOptions(writer, options) {
  if (!Array.isArray(options)) {
    badRdata('OPT options must be an array')
  }
  for (let i = 0; i < options.length; i++) {
    const opt = options[i]
    requireObject(opt, 'OPT option')
    requireBytes(opt.data, 'OPT option data')
    const code = assertUint(opt.code, 0xffff, 'OPT option code')
    if (opt.data.byteLength > 0xffff) {
      badRdata('OPT option data exceeds 65535 bytes')
    }
    writer.u16(code)
    writer.u16(opt.data.byteLength)
    writer.bytes(opt.data)
  }
}

/**
 * Decode a non-OPT resource record's RDATA.
 *
 * @param {number} typeCode
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {number} end
 * @param {number} maxPointers
 * @param {boolean} allowForwardPointers
 * @param {boolean} [allowCompressedNsec]
 * @returns {unknown}
 */
export function decodeRdata(
  typeCode,
  bytes,
  start,
  end,
  maxPointers,
  allowForwardPointers,
  allowCompressedNsec = false
) {
  const rdlen = end - start

  switch (typeCode) {
    case RECORD_TYPE.A: {
      if (rdlen !== 4) {
        badRdata('A record RDATA must be 4 bytes', start)
      }
      return readIpv4(bytes, start)
    }

    case RECORD_TYPE.AAAA: {
      if (rdlen !== 16) {
        badRdata('AAAA record RDATA must be 16 bytes', start)
      }
      return readIpv6(bytes, start)
    }

    case RECORD_TYPE.NS:
    case RECORD_TYPE.CNAME:
    case RECORD_TYPE.PTR:
      return readRdataName(
        bytes,
        start,
        end,
        maxPointers,
        allowForwardPointers,
        true,
        true
      )

    case RECORD_TYPE.MX: {
      if (rdlen < 3) {
        trunc('Truncated MX RDATA', start)
      }
      return {
        preference: readU16(bytes, start),
        exchange: readRdataName(
          bytes,
          start + 2,
          end,
          maxPointers,
          allowForwardPointers,
          true,
          true
        ),
      }
    }

    case RECORD_TYPE.TXT: {
      if (rdlen === 0) {
        badRdata('TXT record must contain at least one character-string', start)
      }
      /** @type {Uint8Array[]} */
      const chunks = []
      let pos = start
      while (pos < end) {
        const nextPos = pos + 1 + bytes[pos]
        if (nextPos > end) {
          trunc('Truncated TXT character-string', pos)
        }
        chunks.push(bytes.slice(pos + 1, nextPos))
        pos = nextPos
      }
      return chunks
    }

    case RECORD_TYPE.SOA: {
      const mname = readRdataName(
        bytes,
        start,
        end,
        maxPointers,
        allowForwardPointers,
        true,
        false
      )
      let pos = start + lastNameBytesRead
      const rname = readRdataName(
        bytes,
        pos,
        end,
        maxPointers,
        allowForwardPointers,
        true,
        false
      )
      pos += lastNameBytesRead
      if (pos + 20 !== end) {
        badRdata('Invalid SOA RDATA length', pos)
      }
      return {
        mname,
        rname,
        serial: readU32(bytes, pos),
        refresh: readU32(bytes, pos + 4),
        retry: readU32(bytes, pos + 8),
        expire: readU32(bytes, pos + 12),
        minimum: readU32(bytes, pos + 16),
      }
    }

    case RECORD_TYPE.SRV: {
      if (rdlen < 7) {
        trunc('Truncated SRV RDATA', start)
      }
      return {
        priority: readU16(bytes, start),
        weight: readU16(bytes, start + 2),
        port: readU16(bytes, start + 4),
        target: readRdataName(
          bytes,
          start + 6,
          end,
          maxPointers,
          allowForwardPointers,
          true,
          true
        ),
      }
    }

    case RECORD_TYPE.CAA: {
      if (rdlen < 2) {
        trunc('Truncated CAA RDATA', start)
      }
      const tagLen = bytes[start + 1]
      const valStart = start + 2 + tagLen
      if (tagLen === 0 || valStart > end) {
        badRdata('Invalid CAA tag length', start + 1)
      }
      return {
        flags: bytes[start],
        tag: readUtf8Fast(bytes, start + 2, valStart),
        value: readUtf8Fast(bytes, valStart, end),
      }
    }

    case RECORD_TYPE.NAPTR: {
      if (rdlen < 8) {
        trunc('Truncated NAPTR RDATA', start)
      }
      const f = decodeCharString(bytes, start + 4, end)
      const s = decodeCharString(bytes, f.nextPos, end)
      const re = decodeCharString(bytes, s.nextPos, end)
      return {
        order: readU16(bytes, start),
        preference: readU16(bytes, start + 2),
        flags: f.value,
        services: s.value,
        regexp: re.value,
        replacement: readRdataName(
          bytes,
          re.nextPos,
          end,
          maxPointers,
          allowForwardPointers,
          true,
          true
        ),
      }
    }

    case RECORD_TYPE.TLSA: {
      if (rdlen < 3) {
        trunc('Truncated TLSA RDATA', start)
      }
      return {
        usage: bytes[start],
        selector: bytes[start + 1],
        matchingType: bytes[start + 2],
        certificate: bytes.slice(start + 3, end),
      }
    }

    case RECORD_TYPE.SSHFP: {
      if (rdlen < 2) {
        trunc('Truncated SSHFP RDATA', start)
      }
      return {
        algorithm: bytes[start],
        fingerprintType: bytes[start + 1],
        fingerprint: bytes.slice(start + 2, end),
      }
    }

    case RECORD_TYPE.SVCB:
    case RECORD_TYPE.HTTPS: {
      if (rdlen < 3) {
        trunc('Truncated SVCB/HTTPS RDATA', start)
      }
      const priority = readU16(bytes, start)
      // RFC 9460 §2.2: TargetName MUST be uncompressed
      const target = readRdataName(
        bytes,
        start + 2,
        end,
        0,
        false,
        false,
        false
      )
      return {
        priority,
        target,
        params: decodeSvcParams(
          bytes,
          start + 2 + lastNameBytesRead,
          end,
          priority
        ),
      }
    }

    case RECORD_TYPE.DNSKEY: {
      if (rdlen < 4) {
        trunc('Truncated DNSKEY RDATA', start)
      }
      return {
        flags: readU16(bytes, start),
        protocol: bytes[start + 2],
        algorithm: bytes[start + 3],
        key: bytes.slice(start + 4, end),
      }
    }

    case RECORD_TYPE.DS: {
      if (rdlen < 4) {
        trunc('Truncated DS RDATA', start)
      }
      return {
        keyTag: readU16(bytes, start),
        algorithm: bytes[start + 2],
        digestType: bytes[start + 3],
        digest: bytes.slice(start + 4, end),
      }
    }

    case RECORD_TYPE.RRSIG: {
      if (rdlen < 19) {
        trunc('Truncated RRSIG RDATA', start)
      }
      // RFC 4034 §3.1.7: Signer's Name MUST NOT be compressed
      const signerName = readRdataName(
        bytes,
        start + 18,
        end,
        0,
        false,
        false,
        false
      )
      return {
        typeCovered: typeCodeToName(readU16(bytes, start)),
        algorithm: bytes[start + 2],
        labels: bytes[start + 3],
        originalTtl: readU32(bytes, start + 4),
        expiration: readU32(bytes, start + 8),
        inception: readU32(bytes, start + 12),
        keyTag: readU16(bytes, start + 16),
        signerName,
        signature: bytes.slice(start + 18 + lastNameBytesRead, end),
      }
    }

    case RECORD_TYPE.NSEC: {
      // RFC 4034 §4.1.1 forbids compression; RFC 6762 §18.14 permits it in mDNS
      const nextDomain = readRdataName(
        bytes,
        start,
        end,
        maxPointers,
        allowForwardPointers,
        allowCompressedNsec,
        false
      )
      return {
        nextDomain,
        rrTypes: decodeTypeBitMaps(
          bytes,
          start + lastNameBytesRead,
          end,
          false
        ),
      }
    }

    case RECORD_TYPE.NSEC3:
    case RECORD_TYPE.NSEC3PARAM: {
      const isNsec3 = typeCode === RECORD_TYPE.NSEC3
      if (rdlen < (isNsec3 ? 6 : 5)) {
        trunc('Truncated NSEC3 RDATA', start)
      }
      const algorithm = bytes[start]
      const flags = bytes[start + 1]
      const iterations = readU16(bytes, start + 2)
      const saltLen = bytes[start + 4]
      let pos = start + 5
      if (pos + saltLen + (isNsec3 ? 1 : 0) > end) {
        trunc('Truncated NSEC3 salt', pos)
      }
      const salt = bytes.slice(pos, pos + saltLen)
      pos += saltLen
      if (!isNsec3) {
        if (pos !== end) {
          badRdata('NSEC3PARAM RDATA length mismatch', pos)
        }
        return { algorithm, flags, iterations, salt }
      }
      const hashLen = bytes[pos++]
      if (pos + hashLen > end) {
        trunc('Truncated NSEC3 next hashed owner', pos)
      }
      const nextDomain = bytes.slice(pos, pos + hashLen)
      return {
        algorithm,
        flags,
        iterations,
        salt,
        nextDomain,
        rrTypes: decodeTypeBitMaps(bytes, pos + hashLen, end, true),
      }
    }

    default:
      return bytes.slice(start, end)
  }
}

/**
 * Encode a non-OPT resource record's RDATA into `writer`.
 *
 * @param {ByteWriter} writer
 * @param {number} typeCode
 * @param {any} data
 * @param {Map<string, number> | undefined} compression
 * @param {number} baseOffset
 */
export function encodeRdata(writer, typeCode, data, compression, baseOffset) {
  switch (typeCode) {
    case RECORD_TYPE.A: {
      writer.ensure(4)
      encodeV4(data, writer.buf, writer.pos)
      writer.pos += 4
      return
    }

    case RECORD_TYPE.AAAA: {
      writer.ensure(16)
      encodeV6(data, writer.buf, writer.pos)
      writer.pos += 16
      return
    }

    case RECORD_TYPE.NS:
    case RECORD_TYPE.CNAME:
    case RECORD_TYPE.PTR: {
      writeName(writer, data, compression, baseOffset)
      return
    }

    case RECORD_TYPE.MX: {
      requireObject(data, 'MX')
      writer.u16(assertUint(data.preference, 0xffff, 'MX preference'))
      writeName(writer, data.exchange, compression, baseOffset)
      return
    }

    case RECORD_TYPE.TXT: {
      if (typeof data === 'string' || data instanceof Uint8Array) {
        const raw =
          typeof data === 'string' ? encodeBoundedUtf8(writer, data) : data
        if (raw.byteLength === 0) {
          writer.u8(0)
          return
        }
        for (let i = 0; i < raw.byteLength; i += 255) {
          const slice = raw.subarray(i, Math.min(i + 255, raw.byteLength))
          writer.u8(slice.byteLength)
          writer.bytes(slice)
        }
        return
      }
      if (!Array.isArray(data) || data.length === 0) {
        badRdata('TXT RDATA must be a string, Uint8Array, or non-empty array')
      }
      for (let i = 0; i < data.length; i++) {
        const item = data[i]
        if (typeof item === 'string') {
          writeCharString(writer, item)
        } else {
          writeU8Bytes(writer, item, 'TXT entry')
        }
      }
      return
    }

    case RECORD_TYPE.SOA: {
      requireObject(data, 'SOA')
      writeName(writer, data.mname, compression, baseOffset)
      writeName(writer, data.rname, compression, baseOffset)
      writer.u32(assertUint(data.serial, 0xffffffff, 'SOA serial'))
      writer.u32(assertUint(data.refresh, 0xffffffff, 'SOA refresh'))
      writer.u32(assertUint(data.retry, 0xffffffff, 'SOA retry'))
      writer.u32(assertUint(data.expire, 0xffffffff, 'SOA expire'))
      writer.u32(assertUint(data.minimum, 0xffffffff, 'SOA minimum'))
      return
    }

    case RECORD_TYPE.SRV: {
      requireObject(data, 'SRV')
      writer.u16(assertUint(data.priority, 0xffff, 'SRV priority'))
      writer.u16(assertUint(data.weight, 0xffff, 'SRV weight'))
      writer.u16(assertUint(data.port, 0xffff, 'SRV port'))
      // RFC 2782 & RFC 3597 §4: SRV target MUST NOT be compressed
      writeName(writer, data.target, undefined, baseOffset)
      return
    }

    case RECORD_TYPE.CAA: {
      requireObject(data, 'CAA')
      const flags =
        data.flags === undefined
          ? data.issuerCritical
            ? 0x80
            : 0
          : assertUint(data.flags, 0xff, 'CAA flags')
      if (typeof data.value !== 'string') {
        badRdata('CAA value must be a string')
      }
      writer.u8(flags)
      writeCharString(writer, data.tag, false)
      writer.bytes(encodeBoundedUtf8(writer, data.value))
      return
    }

    case RECORD_TYPE.NAPTR: {
      requireObject(data, 'NAPTR')
      writer.u16(assertUint(data.order, 0xffff, 'NAPTR order'))
      writer.u16(assertUint(data.preference, 0xffff, 'NAPTR preference'))
      writeCharString(writer, data.flags)
      writeCharString(writer, data.services)
      writeCharString(writer, data.regexp)
      // RFC 3403 §4.1: NAPTR replacement MUST NOT be compressed
      writeName(writer, data.replacement, undefined, baseOffset)
      return
    }

    case RECORD_TYPE.TLSA: {
      requireObject(data, 'TLSA')
      requireBytes(data.certificate, 'TLSA certificate')
      writer.u8(assertUint(data.usage, 0xff, 'TLSA usage'))
      writer.u8(assertUint(data.selector, 0xff, 'TLSA selector'))
      writer.u8(assertUint(data.matchingType, 0xff, 'TLSA matchingType'))
      writer.bytes(data.certificate)
      return
    }

    case RECORD_TYPE.SSHFP: {
      requireObject(data, 'SSHFP')
      requireBytes(data.fingerprint, 'SSHFP fingerprint')
      writer.u8(assertUint(data.algorithm, 0xff, 'SSHFP algorithm'))
      writer.u8(assertUint(data.fingerprintType, 0xff, 'SSHFP fingerprintType'))
      writer.bytes(data.fingerprint)
      return
    }

    case RECORD_TYPE.SVCB:
    case RECORD_TYPE.HTTPS: {
      requireObject(data, 'SVCB/HTTPS')
      const priority = assertUint(data.priority, 0xffff, 'SVCB priority')
      writer.u16(priority)
      // RFC 9460 §2.2: TargetName MUST NOT be compressed
      writeName(writer, data.target, undefined, baseOffset)
      if (data.params !== undefined) {
        encodeSvcParams(writer, data.params, priority)
      }
      return
    }

    case RECORD_TYPE.DNSKEY: {
      requireObject(data, 'DNSKEY')
      requireBytes(data.key, 'DNSKEY key')
      writer.u16(assertUint(data.flags, 0xffff, 'DNSKEY flags'))
      writer.u8(assertUint(data.protocol ?? 3, 0xff, 'DNSKEY protocol'))
      writer.u8(assertUint(data.algorithm, 0xff, 'DNSKEY algorithm'))
      writer.bytes(data.key)
      return
    }

    case RECORD_TYPE.DS: {
      requireObject(data, 'DS')
      requireBytes(data.digest, 'DS digest')
      writer.u16(assertUint(data.keyTag, 0xffff, 'DS keyTag'))
      writer.u8(assertUint(data.algorithm, 0xff, 'DS algorithm'))
      writer.u8(assertUint(data.digestType, 0xff, 'DS digestType'))
      writer.bytes(data.digest)
      return
    }

    case RECORD_TYPE.RRSIG: {
      requireObject(data, 'RRSIG')
      requireBytes(data.signature, 'RRSIG signature')
      writer.u16(resolveRecordType(data.typeCovered))
      writer.u8(assertUint(data.algorithm, 0xff, 'RRSIG algorithm'))
      writer.u8(assertUint(data.labels, 0xff, 'RRSIG labels'))
      writer.u32(assertUint(data.originalTtl, 0xffffffff, 'RRSIG originalTtl'))
      writer.u32(assertUint(data.expiration, 0xffffffff, 'RRSIG expiration'))
      writer.u32(assertUint(data.inception, 0xffffffff, 'RRSIG inception'))
      writer.u16(assertUint(data.keyTag, 0xffff, 'RRSIG keyTag'))
      // RFC 4034 §3.1.7: Signer's Name MUST NOT be compressed
      writeName(writer, data.signerName, undefined, baseOffset)
      writer.bytes(data.signature)
      return
    }

    case RECORD_TYPE.NSEC: {
      requireObject(data, 'NSEC')
      // RFC 4034 §4.1.1: Next Domain Name MUST NOT be compressed
      writeName(writer, data.nextDomain, undefined, baseOffset)
      encodeTypeBitMaps(writer, data.rrTypes, false)
      return
    }

    case RECORD_TYPE.NSEC3:
    case RECORD_TYPE.NSEC3PARAM: {
      requireObject(data, 'NSEC3')
      writer.u8(assertUint(data.algorithm, 0xff, 'NSEC3 algorithm'))
      writer.u8(assertUint(data.flags, 0xff, 'NSEC3 flags'))
      writer.u16(assertUint(data.iterations, 0xffff, 'NSEC3 iterations'))
      writeU8Bytes(writer, data.salt, 'NSEC3 salt')
      if (typeCode === RECORD_TYPE.NSEC3) {
        writeU8Bytes(writer, data.nextDomain, 'NSEC3 nextDomain')
        encodeTypeBitMaps(writer, data.rrTypes, true)
      }
      return
    }

    default: {
      requireBytes(data, 'opaque RR data')
      writer.bytes(data)
    }
  }
}
