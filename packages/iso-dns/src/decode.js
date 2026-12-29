/**
 * Strict RFC 1035, EDNS0 (RFC 6891), DoH (RFC 8484), and
 * TCP (RFC 1035 §4.2.2) DNS wire packet decoder.
 *
 * @module
 */

import {
  classCodeToName,
  FLAGS,
  OPCODE,
  opcodeCodeToName,
  RECORD_CLASS,
  RECORD_TYPE,
  rcodeCodeToName,
  typeCodeToName,
} from './constants.js'
import { DnsError } from './errors.js'
import { lastNameBytesRead, readName } from './name.js'
import { decodeOptOptions, decodeRdata } from './rdata.js'
import { readU16, readU32 } from './writer.js'

/**
 * @import {
 *   DecodeOptions,
 *   DnsPacket,
 *   DnsQuestion,
 *   DnsRecord,
 * } from './types.js'
 */

const HEADER_LENGTH = 12
const DEFAULT_MAX_BYTES = 65535
const DEFAULT_MAX_RECORDS = 1024
const DEFAULT_MAX_POINTERS = 64

/**
 * Decode a resource record section.
 *
 * @param {Uint8Array} bytes
 * @param {number} pos
 * @param {number} count
 * @param {boolean} allowOpt
 * @param {number} maxPointers
 * @param {boolean} allowForwardPointers
 * @param {boolean} allowCompressedNsec
 * @param {boolean} isUpdate
 * @returns {{ records: DnsRecord[], nextPos: number, extendedRcode: number }}
 */
function decodeRecordSection(
  bytes,
  pos,
  count,
  allowOpt,
  maxPointers,
  allowForwardPointers,
  allowCompressedNsec,
  isUpdate
) {
  const len = bytes.byteLength
  /** @type {DnsRecord[]} */
  const records = new Array(count)
  let sawOpt = false
  let extendedRcode = 0

  for (let i = 0; i < count; i++) {
    const ownerStart = pos
    const ownerName = readName(
      bytes,
      pos,
      maxPointers,
      255,
      63,
      true,
      allowForwardPointers,
      HEADER_LENGTH
    )
    pos += lastNameBytesRead

    if (pos + 10 > len) {
      throw new DnsError(
        'ERR_DNS_TRUNCATED',
        'Truncated DNS resource record header',
        { offset: pos }
      )
    }

    const typeCode = readU16(bytes, pos)
    const rawClass = readU16(bytes, pos + 2)
    const ttl = readU32(bytes, pos + 4)
    const rdataStart = pos + 10
    const rdataEnd = rdataStart + readU16(bytes, pos + 8)

    if (rdataEnd > len) {
      throw new DnsError(
        'ERR_DNS_TRUNCATED',
        'Truncated DNS resource record RDATA',
        { offset: pos }
      )
    }

    if (typeCode === RECORD_TYPE.OPT) {
      if (!allowOpt || sawOpt) {
        throw new DnsError(
          'ERR_DNS_INVALID_PACKET',
          allowOpt
            ? 'DNS packet cannot contain more than one EDNS0 OPT record'
            : 'EDNS0 OPT record is only permitted in additionals',
          { offset: pos }
        )
      }
      if (ownerName !== '.') {
        throw new DnsError(
          'ERR_DNS_INVALID_PACKET',
          'EDNS0 OPT record name must be root "."',
          { offset: ownerStart }
        )
      }
      sawOpt = true
      extendedRcode = (ttl >>> 24) & 0xff
      const optFlags = ttl & 0xffff
      records[i] = {
        name: '.',
        type: 'OPT',
        udpPayloadSize: rawClass,
        extendedRcode,
        ednsVersion: (ttl >>> 16) & 0xff,
        flags: optFlags,
        flagDo: (optFlags & 0x8000) !== 0,
        options: decodeOptOptions(bytes, rdataStart, rdataEnd),
      }
      pos = rdataEnd
      continue
    }

    const flush = (rawClass & 0x8000) !== 0
    const classCode = rawClass & 0x7fff
    const rrClass = classCodeToName(classCode)
    // RFC 2136 §§2.4-2.5: UPDATE prerequisites/deletions use ANY/NONE class with empty RDATA
    const isEmptyUpdate =
      isUpdate &&
      rdataStart === rdataEnd &&
      (classCode === RECORD_CLASS.ANY || classCode === RECORD_CLASS.NONE)
    const data = isEmptyUpdate
      ? new Uint8Array(0)
      : decodeRdata(
          typeCode,
          bytes,
          rdataStart,
          rdataEnd,
          maxPointers,
          allowForwardPointers,
          allowCompressedNsec
        )
    const type =
      isEmptyUpdate ||
      typeCode === RECORD_TYPE.ANY ||
      typeCode === RECORD_TYPE.AXFR ||
      typeCode === RECORD_TYPE.IXFR
        ? typeCode
        : typeCodeToName(typeCode)

    records[i] = /** @type {DnsRecord} */ (
      flush
        ? { name: ownerName, type, class: rrClass, ttl, flush: true, data }
        : { name: ownerName, type, class: rrClass, ttl, data }
    )
    pos = rdataEnd
  }

  return { records, nextPos: pos, extendedRcode }
}

/**
 * Decode a raw RFC 1035 / RFC 8484 (DoH) DNS wire packet.
 *
 * @param {Uint8Array} bytes
 * @param {DecodeOptions} [options]
 * @returns {DnsPacket}
 */
export function decode(bytes, options) {
  if (!(bytes instanceof Uint8Array)) {
    throw new DnsError('ERR_DNS_INVALID_INPUT', 'Input must be a Uint8Array')
  }

  const maxBytes = options?.maxBytes ?? DEFAULT_MAX_BYTES
  const maxRecords = options?.maxRecords ?? DEFAULT_MAX_RECORDS
  const maxPointers = options?.maxPointers ?? DEFAULT_MAX_POINTERS
  const allowForwardPointers = options?.allowForwardPointers ?? false
  const allowTrailingBytes = options?.allowTrailingBytes ?? false
  const allowCompressedNsec = options?.allowCompressedNsec ?? false

  const len = bytes.byteLength
  if (len > maxBytes) {
    throw new DnsError(
      'ERR_DNS_MAX_BYTES',
      'DNS packet exceeds maximum byte length',
      { offset: len }
    )
  }
  if (len < HEADER_LENGTH) {
    throw new DnsError(
      'ERR_DNS_TRUNCATED',
      'DNS packet shorter than 12-byte header',
      { offset: len }
    )
  }

  const id = readU16(bytes, 0)
  const flags = readU16(bytes, 2)
  const qdCount = readU16(bytes, 4)
  const anCount = readU16(bytes, 6)
  const nsCount = readU16(bytes, 8)
  const arCount = readU16(bytes, 10)

  if (qdCount + anCount + nsCount + arCount > maxRecords) {
    throw new DnsError(
      'ERR_DNS_MAX_RECORDS',
      'DNS packet record count exceeds limit',
      { offset: HEADER_LENGTH }
    )
  }
  // Minimum wire size check before allocating section arrays (5 B/question, 11 B/RR)
  if (HEADER_LENGTH + qdCount * 5 + (anCount + nsCount + arCount) * 11 > len) {
    throw new DnsError(
      'ERR_DNS_TRUNCATED',
      'DNS packet truncated before all declared records',
      { offset: HEADER_LENGTH }
    )
  }

  let pos = HEADER_LENGTH

  /** @type {DnsQuestion[]} */
  const questions = new Array(qdCount)
  for (let i = 0; i < qdCount; i++) {
    const qname = readName(
      bytes,
      pos,
      maxPointers,
      255,
      63,
      true,
      allowForwardPointers,
      HEADER_LENGTH
    )
    pos += lastNameBytesRead
    if (pos + 4 > len) {
      throw new DnsError('ERR_DNS_TRUNCATED', 'Truncated DNS question', {
        offset: pos,
      })
    }
    const qtype = typeCodeToName(readU16(bytes, pos))
    const rawClass = readU16(bytes, pos + 2)
    const qclass = classCodeToName(rawClass & 0x7fff)
    questions[i] =
      (rawClass & 0x8000) === 0
        ? { name: qname, type: qtype, class: qclass }
        : { name: qname, type: qtype, class: qclass, qu: true }
    pos += 4
  }

  const isUpdate = ((flags >>> 11) & 0x0f) === OPCODE.UPDATE

  /** @type {DnsRecord[]} */
  let answers = []
  if (anCount > 0) {
    const res = decodeRecordSection(
      bytes,
      pos,
      anCount,
      false,
      maxPointers,
      allowForwardPointers,
      allowCompressedNsec,
      isUpdate
    )
    answers = res.records
    pos = res.nextPos
  }

  /** @type {DnsRecord[]} */
  let authorities = []
  if (nsCount > 0) {
    const res = decodeRecordSection(
      bytes,
      pos,
      nsCount,
      false,
      maxPointers,
      allowForwardPointers,
      allowCompressedNsec,
      isUpdate
    )
    authorities = res.records
    pos = res.nextPos
  }

  /** @type {DnsRecord[]} */
  let additionals = []
  let extendedRcode = 0
  if (arCount > 0) {
    const res = decodeRecordSection(
      bytes,
      pos,
      arCount,
      true,
      maxPointers,
      allowForwardPointers,
      allowCompressedNsec,
      false
    )
    additionals = res.records
    pos = res.nextPos
    extendedRcode = res.extendedRcode
  }

  if (!allowTrailingBytes && pos !== len) {
    throw new DnsError(
      'ERR_DNS_TRAILING_BYTES',
      'Unexpected trailing bytes after DNS packet',
      { offset: pos }
    )
  }

  return {
    id,
    type: (flags & FLAGS.QR) === 0 ? 'query' : 'response',
    opcode: opcodeCodeToName((flags >>> 11) & 0x0f),
    rcode: rcodeCodeToName((extendedRcode << 4) | (flags & 0x000f)),
    flags,
    aa: (flags & FLAGS.AA) !== 0,
    tc: (flags & FLAGS.TC) !== 0,
    rd: (flags & FLAGS.RD) !== 0,
    ra: (flags & FLAGS.RA) !== 0,
    ad: (flags & FLAGS.AD) !== 0,
    cd: (flags & FLAGS.CD) !== 0,
    questions,
    answers,
    authorities,
    additionals,
  }
}

/**
 * Decode a TCP-framed DNS packet prefixed with a 2-byte big-endian length
 * (RFC 1035 §4.2.2).
 *
 * @param {Uint8Array} bytes
 * @param {DecodeOptions} [options]
 * @returns {DnsPacket}
 */
export function streamDecode(bytes, options) {
  if (!(bytes instanceof Uint8Array)) {
    throw new DnsError('ERR_DNS_INVALID_INPUT', 'Input must be a Uint8Array')
  }
  const len = bytes.byteLength
  if (len < 2) {
    throw new DnsError(
      'ERR_DNS_TRUNCATED',
      'TCP DNS frame shorter than 2-byte length prefix',
      { offset: len }
    )
  }
  const frameLen = readU16(bytes, 0)
  const maxBytes = options?.maxBytes ?? DEFAULT_MAX_BYTES
  if (frameLen > maxBytes) {
    throw new DnsError(
      'ERR_DNS_MAX_BYTES',
      'TCP DNS frame exceeds maximum byte length',
      { offset: 2 }
    )
  }
  if (frameLen < HEADER_LENGTH) {
    throw new DnsError(
      'ERR_DNS_TRUNCATED',
      'TCP DNS frame length shorter than 12-byte header',
      { offset: 2 }
    )
  }
  if (len < 2 + frameLen) {
    throw new DnsError('ERR_DNS_TRUNCATED', 'Truncated TCP DNS frame payload', {
      offset: len,
    })
  }
  if (!(options?.allowTrailingBytes ?? false) && len > 2 + frameLen) {
    throw new DnsError(
      'ERR_DNS_TRAILING_BYTES',
      'Unexpected trailing bytes after TCP DNS frame',
      { offset: 2 + frameLen }
    )
  }
  return decode(bytes.subarray(2, 2 + frameLen), options)
}
