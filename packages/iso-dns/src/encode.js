/**
 * RFC 1035, EDNS0 (RFC 6891), DoH (RFC 8484), and TCP (RFC 1035 §4.2.2)
 * DNS wire packet encoder.
 *
 * @module
 */

import {
  assertUint,
  FLAGS,
  OPCODE,
  RCODE,
  RECORD_CLASS,
  RECORD_TYPE,
  resolveEnum,
} from './constants.js'
import { DnsError } from './errors.js'
import { writeName } from './name.js'
import { encodeOptOptions, encodeRdata, resolveRecordType } from './rdata.js'
import { ByteWriter, sharedWriter } from './writer.js'

/**
 * @import {
 *   DnsPacketInput,
 *   DnsRecordInput,
 *   EncodeOptions,
 *   OptRecordInput,
 * } from './types.js'
 */

const DEFAULT_MAX_BYTES = 65535

/** Guard preventing concurrent/reentrant clobbering of `sharedWriter`. */
let sharedWriterInUse = false

/**
 * Set or clear a single flag bit when `val` is an explicit boolean.
 *
 * @param {number} flags
 * @param {boolean | undefined} val
 * @param {number} bit
 * @returns {number}
 */
function applyBit(flags, val, bit) {
  return val === true ? flags | bit : val === false ? flags & ~bit : flags
}

/**
 * Write a section of DNS resource records.
 *
 * @param {ByteWriter} writer
 * @param {readonly DnsRecordInput[]} records
 * @param {Map<string, number> | undefined} compression
 * @param {number} baseOffset
 * @param {boolean} allowOpt
 * @param {number} packetExtendedRcode
 * @param {boolean} hasExplicitRcode
 * @param {boolean} isUpdate
 * @returns {boolean} Whether an OPT record was written in this section.
 */
function writeRecordSection(
  writer,
  records,
  compression,
  baseOffset,
  allowOpt,
  packetExtendedRcode,
  hasExplicitRcode,
  isUpdate
) {
  let sawOpt = false
  for (let i = 0; i < records.length; i++) {
    const rr = records[i]
    if (!rr || typeof rr !== 'object') {
      throw new DnsError(
        'ERR_DNS_INVALID_PACKET',
        'Invalid DNS resource record'
      )
    }
    const typeCode = resolveRecordType(rr.type)

    if (typeCode === RECORD_TYPE.OPT) {
      if (!allowOpt || sawOpt) {
        throw new DnsError(
          'ERR_DNS_INVALID_PACKET',
          allowOpt
            ? 'DNS packet cannot contain more than one EDNS0 OPT record'
            : 'EDNS0 OPT record is only permitted in additionals'
        )
      }
      sawOpt = true
      const opt = /** @type {OptRecordInput} */ (rr)
      if (opt.name !== undefined && opt.name !== '' && opt.name !== '.') {
        throw new DnsError(
          'ERR_DNS_INVALID_PACKET',
          'EDNS0 OPT record name must be root "."'
        )
      }
      const extRcode =
        opt.extendedRcode === undefined
          ? packetExtendedRcode
          : assertUint(opt.extendedRcode, 0xff, 'OPT extendedRcode')
      if (
        hasExplicitRcode &&
        opt.extendedRcode !== undefined &&
        extRcode !== packetExtendedRcode
      ) {
        throw new DnsError(
          'ERR_DNS_INVALID_PACKET',
          'OPT extendedRcode conflicts with packet rcode'
        )
      }
      const optFlags = applyBit(
        opt.flags === undefined
          ? 0
          : assertUint(opt.flags, 0xffff, 'OPT flags'),
        opt.flagDo,
        0x8000
      )

      writer.u8(0)
      writer.u16(RECORD_TYPE.OPT)
      writer.u16(assertUint(opt.udpPayloadSize ?? 1232, 0xffff, 'OPT payload'))
      writer.u8(extRcode)
      writer.u8(assertUint(opt.ednsVersion ?? 0, 0xff, 'OPT ednsVersion'))
      writer.u16(optFlags)
      const rdlenPos = writer.pos
      writer.u16(0)
      const rdataStart = writer.pos
      if (opt.options !== undefined && opt.options.length > 0) {
        encodeOptOptions(writer, opt.options)
      }
      const rdlen = writer.pos - rdataStart
      if (rdlen > 0xffff) {
        throw new DnsError(
          'ERR_DNS_PACKET_TOO_LARGE',
          'OPT RDATA exceeds 65535 bytes'
        )
      }
      writer.setU16(rdlenPos, rdlen)
      continue
    }

    const std = /** @type {Exclude<DnsRecordInput, OptRecordInput>} */ (rr)
    writeName(writer, std.name, compression, baseOffset)
    writer.u16(typeCode)

    let classCode =
      std.class === undefined || std.class === 'IN'
        ? RECORD_CLASS.IN
        : resolveEnum(
            RECORD_CLASS,
            std.class,
            0xffff,
            'ERR_DNS_INVALID_PACKET',
            'record class'
          )
    if (std.flush === true) {
      classCode |= 0x8000
    }
    writer.u16(classCode)
    writer.u32(assertUint(std.ttl ?? 0, 0xffffffff, 'TTL'))

    const rdlenPos = writer.pos
    writer.u16(0)
    const rdataStart = writer.pos
    // RFC 2136 §§2.4-2.5: UPDATE prerequisites/deletions allow empty RDATA with ANY/NONE class
    const rawClassCode = classCode & 0x7fff
    if (
      !(
        isUpdate &&
        (rawClassCode === RECORD_CLASS.ANY ||
          rawClassCode === RECORD_CLASS.NONE) &&
        (std.data === undefined ||
          (std.data instanceof Uint8Array && std.data.byteLength === 0))
      )
    ) {
      encodeRdata(writer, typeCode, std.data, compression, baseOffset)
    }
    const rdlen = writer.pos - rdataStart
    if (rdlen > 0xffff) {
      throw new DnsError(
        'ERR_DNS_PACKET_TOO_LARGE',
        'Resource record RDATA exceeds 65535 bytes'
      )
    }
    writer.setU16(rdlenPos, rdlen)
  }
  return sawOpt
}

/**
 * Core internal encoder shared by `encode()` and `streamEncode()`.
 *
 * @param {DnsPacketInput} packet
 * @param {EncodeOptions | undefined} options
 * @param {number} baseOffset - `0` for raw DNS wire, `2` for TCP length-prefixed framing.
 * @returns {Uint8Array}
 */
function encodeInternal(packet, options, baseOffset) {
  if (!packet || typeof packet !== 'object') {
    throw new DnsError('ERR_DNS_INVALID_INPUT', 'DNS packet must be an object')
  }

  const id = assertUint(packet.id ?? 0, 0xffff, 'packet id')
  let flags =
    packet.flags === undefined ? 0 : assertUint(packet.flags, 0xffff, 'flags')

  if (packet.type === 'response') {
    flags |= FLAGS.QR
  } else if (packet.type === 'query') {
    flags &= ~FLAGS.QR
  } else if (packet.type !== undefined) {
    throw new DnsError(
      'ERR_DNS_INVALID_PACKET',
      'Packet type must be "query" or "response"'
    )
  }

  if (packet.opcode !== undefined) {
    const op = resolveEnum(
      OPCODE,
      packet.opcode,
      0x0f,
      'ERR_DNS_INVALID_PACKET',
      'opcode'
    )
    flags = (flags & ~0x7800) | (op << 11)
  }
  flags = applyBit(flags, packet.aa, FLAGS.AA)
  flags = applyBit(flags, packet.tc, FLAGS.TC)
  flags = applyBit(flags, packet.rd, FLAGS.RD)
  flags = applyBit(flags, packet.ra, FLAGS.RA)
  flags = applyBit(flags, packet.ad, FLAGS.AD)
  flags = applyBit(flags, packet.cd, FLAGS.CD)

  const hasExplicitRcode = packet.rcode !== undefined
  let packetExtendedRcode = 0
  if (hasExplicitRcode) {
    const rc = resolveEnum(
      RCODE,
      packet.rcode,
      0x0fff,
      'ERR_DNS_INVALID_PACKET',
      'rcode'
    )
    flags = (flags & ~0x000f) | (rc & 0x0f)
    packetExtendedRcode = (rc >>> 4) & 0xff
  }

  let maxPacketBytes = DEFAULT_MAX_BYTES
  if (options?.maxBytes !== undefined) {
    const cap = baseOffset === 2 ? DEFAULT_MAX_BYTES : Number.MAX_SAFE_INTEGER
    if (
      typeof options.maxBytes !== 'number' ||
      !Number.isInteger(options.maxBytes) ||
      options.maxBytes < 12 ||
      options.maxBytes > cap
    ) {
      throw new DnsError(
        'ERR_DNS_INVALID_INPUT',
        'Invalid encode maxBytes option'
      )
    }
    maxPacketBytes = options.maxBytes
  }
  const maxWireBytes = maxPacketBytes + baseOffset

  const questions = packet.questions ?? []
  const answers = packet.answers ?? []
  const authorities = packet.authorities ?? []
  const additionals = packet.additionals ?? []

  if (
    !Array.isArray(questions) ||
    !Array.isArray(answers) ||
    !Array.isArray(authorities) ||
    !Array.isArray(additionals)
  ) {
    throw new DnsError(
      'ERR_DNS_INVALID_PACKET',
      'Packet sections must be arrays'
    )
  }
  if (
    questions.length > 0xffff ||
    answers.length > 0xffff ||
    authorities.length > 0xffff ||
    additionals.length > 0xffff
  ) {
    throw new DnsError(
      'ERR_DNS_PACKET_TOO_LARGE',
      'Section record count exceeds 65535'
    )
  }

  const totalRr = answers.length + authorities.length + additionals.length
  const useCompression = options?.compress ?? true
  /** @type {Map<string, number> | undefined} */
  const compression =
    useCompression && (totalRr > 0 || questions.length > 1)
      ? new Map()
      : undefined

  const useShared = !sharedWriterInUse
  const writer = useShared
    ? sharedWriter
    : new ByteWriter(
        Math.min(
          totalRr === 0 && questions.length <= 1 ? 64 : 512,
          maxWireBytes
        ),
        maxWireBytes
      )
  if (useShared) {
    sharedWriterInUse = true
    writer.reset(maxWireBytes)
  }

  try {
    if (baseOffset === 2) {
      writer.u16(0)
    }

    writer.u16(id)
    writer.u16(flags)
    writer.u16(questions.length)
    writer.u16(answers.length)
    writer.u16(authorities.length)
    writer.u16(additionals.length)

    for (let i = 0; i < questions.length; i++) {
      const q = questions[i]
      if (!q || typeof q !== 'object') {
        throw new DnsError('ERR_DNS_INVALID_PACKET', 'Invalid DNS question')
      }
      writeName(writer, q.name, compression, baseOffset)
      writer.u16(resolveRecordType(q.type))
      let qclass =
        q.class === undefined || q.class === 'IN'
          ? RECORD_CLASS.IN
          : resolveEnum(
              RECORD_CLASS,
              q.class,
              0xffff,
              'ERR_DNS_INVALID_PACKET',
              'record class'
            )
      if (q.qu === true) {
        qclass |= 0x8000
      }
      writer.u16(qclass)
    }

    const isUpdate = ((flags >>> 11) & 0x0f) === OPCODE.UPDATE
    if (answers.length > 0) {
      writeRecordSection(
        writer,
        answers,
        compression,
        baseOffset,
        false,
        0,
        false,
        isUpdate
      )
    }
    if (authorities.length > 0) {
      writeRecordSection(
        writer,
        authorities,
        compression,
        baseOffset,
        false,
        0,
        false,
        isUpdate
      )
    }
    const sawOpt =
      additionals.length > 0 &&
      writeRecordSection(
        writer,
        additionals,
        compression,
        baseOffset,
        true,
        packetExtendedRcode,
        hasExplicitRcode,
        false
      )

    if (packetExtendedRcode > 0 && !sawOpt) {
      throw new DnsError(
        'ERR_DNS_INVALID_PACKET',
        'Extended RCODE (> 15) requires an EDNS0 OPT record in additionals'
      )
    }

    if (baseOffset === 2) {
      const pktLen = writer.pos - 2
      if (pktLen > 0xffff) {
        throw new DnsError(
          'ERR_DNS_PACKET_TOO_LARGE',
          'TCP-framed DNS packet exceeds 65535 bytes'
        )
      }
      writer.setU16(0, pktLen)
    }

    return writer.finish()
  } finally {
    if (useShared) {
      sharedWriterInUse = false
    }
  }
}

/**
 * Encode a DNS packet into raw RFC 1035 / RFC 8484 (DoH) wire bytes.
 *
 * @param {DnsPacketInput} packet
 * @param {EncodeOptions} [options]
 * @returns {Uint8Array}
 */
export function encode(packet, options) {
  return encodeInternal(packet, options, 0)
}

/**
 * Encode a DNS packet with a 2-byte big-endian TCP length prefix (RFC 1035 §4.2.2).
 *
 * @param {DnsPacketInput} packet
 * @param {EncodeOptions} [options]
 * @returns {Uint8Array}
 */
export function streamEncode(packet, options) {
  return encodeInternal(packet, options, 2)
}
