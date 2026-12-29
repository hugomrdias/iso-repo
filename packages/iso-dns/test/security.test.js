import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  DnsError,
  decode,
  encode,
  streamDecode,
  streamEncode,
} from '../src/index.js'
import { decodeName } from '../src/name.js'

/**
 * @param {string} hex
 * @returns {Uint8Array}
 */
function fromHex(hex) {
  const clean = hex.replace(/\s+/g, '')
  const out = new Uint8Array(clean.length / 2)
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16)
  }
  return out
}

describe('DNS wire codec security & strictness', () => {
  it('blocks direct, indirect, and forward compression pointer loops', () => {
    // 1. Direct self-pointer at offset 12: 0xc0 0x0c
    const selfLoop = fromHex('0001 0100 0001 0000 0000 0000 c00c 0001 0001')
    assert.throws(
      () => decode(selfLoop),
      (err) => err instanceof DnsError && err.code === 'ERR_DNS_POINTER_LOOP'
    )

    // 2. Label followed by self-loop back to label start (offset 12)
    const labelLoop = fromHex(
      '0001 0100 0001 0000 0000 0000 03666f6f c00c 0001 0001'
    )
    assert.throws(
      () => decode(labelLoop),
      (err) => err instanceof DnsError && err.code === 'ERR_DNS_POINTER_LOOP'
    )

    // 3. Pointer jumping into middle of current label (12: 0x03 'f' 'o' 'o', 16: ptr->14)
    const midLabelLoop = fromHex(
      '0001 0100 0001 0000 0000 0000 03666f6f c00e 0001 0001'
    )
    assert.throws(
      () => decode(midLabelLoop),
      (err) => err instanceof DnsError && err.code === 'ERR_DNS_POINTER_LOOP'
    )

    // 4. Two-hop cycle: offset 12 -> offset 14 -> offset 12
    const twoHopCycle = fromHex(
      '0001 0100 0001 0000 0000 0000 c00e c00c 0001 0001'
    )
    assert.throws(
      () => decode(twoHopCycle),
      (err) => err instanceof DnsError && err.code === 'ERR_DNS_INVALID_POINTER'
    )
    assert.throws(
      () => decode(twoHopCycle, { allowForwardPointers: true }),
      (err) => err instanceof DnsError && err.code === 'ERR_DNS_POINTER_LOOP'
    )

    // 5. Three-hop cycle with allowForwardPointers: true
    // offset 0 -> 2 -> 4 -> 0
    const threeHop = new Uint8Array([0xc0, 0x02, 0xc0, 0x04, 0xc0, 0x00])
    assert.throws(
      () => decodeName(threeHop, 0, { allowForwardPointers: true }),
      (err) => err instanceof DnsError && err.code === 'ERR_DNS_POINTER_LOOP'
    )

    // 6. Pointer jumping into 12-byte header (offset 0 or offset 11)
    const headerPtr = fromHex('0001 0100 0001 0000 0000 0000 c000 0001 0001')
    assert.throws(
      () => decode(headerPtr),
      (err) => err instanceof DnsError && err.code === 'ERR_DNS_INVALID_POINTER'
    )
    const headerEndPtr = fromHex('0001 0100 0001 0000 0000 0000 c00b 0001 0001')
    assert.throws(
      () => decode(headerEndPtr),
      (err) => err instanceof DnsError && err.code === 'ERR_DNS_INVALID_POINTER'
    )

    // 7. Pointer out of packet bounds
    const oobPtr = fromHex('0001 0100 0001 0000 0000 0000 c0ff 0001 0001')
    assert.throws(
      () => decode(oobPtr),
      (err) => err instanceof DnsError && err.code === 'ERR_DNS_INVALID_POINTER'
    )
  })

  it('blocks pointer-chain and label-amplification DoS attacks', () => {
    // Chain of 70 backward pointers: [0x00] at 0, then 70 pointers each pointing 2 bytes back
    const chain = new Uint8Array(1 + 70 * 2)
    chain[0] = 0
    for (let i = 0; i < 70; i++) {
      const target = i === 0 ? 0 : 1 + (i - 1) * 2
      chain[1 + i * 2] = 0xc0 | (target >>> 8)
      chain[1 + i * 2 + 1] = target & 0xff
    }
    assert.throws(
      () => decodeName(chain, chain.byteLength - 2, { maxPointers: 64 }),
      (err) => err instanceof DnsError && err.code === 'ERR_DNS_MAX_POINTERS'
    )

    // Amplification exceeding 255-byte uncompressed wire length:
    // 5 chained 60-byte labels -> 5 * 61 + 1 = 306 wire octets > 255
    const ampParts = []
    let off = 0
    let prevOff = -1
    for (let i = 0; i < 5; i++) {
      const chunk = new Uint8Array(prevOff === -1 ? 62 : 63)
      chunk[0] = 60
      chunk.fill(0x61 + i, 1, 61)
      if (prevOff === -1) {
        chunk[61] = 0
      } else {
        chunk[61] = 0xc0 | (prevOff >>> 8)
        chunk[62] = prevOff & 0xff
      }
      prevOff = off
      off += chunk.byteLength
      ampParts.push(chunk)
    }
    const ampBuf = new Uint8Array(off)
    let p = 0
    for (const part of ampParts) {
      ampBuf.set(part, p)
      p += part.byteLength
    }
    assert.throws(
      () => decodeName(ampBuf, prevOff),
      (err) => err instanceof DnsError && err.code === 'ERR_DNS_NAME_TOO_LONG'
    )
  })

  it('rejects every single truncated prefix of a rich packet and TCP frame', () => {
    const richPacket = {
      id: 0x1234,
      type: /** @type {const} */ ('response'),
      rd: true,
      ra: true,
      questions: [{ name: 'example.com', type: /** @type {const} */ ('A') }],
      answers: [
        {
          name: 'example.com',
          type: /** @type {const} */ ('A'),
          ttl: 60,
          data: '93.184.216.34',
        },
        {
          name: 'example.com',
          type: /** @type {const} */ ('AAAA'),
          ttl: 60,
          data: '2606:2800:220:1::1',
        },
        {
          name: 'example.com',
          type: /** @type {const} */ ('MX'),
          ttl: 60,
          data: { preference: 10, exchange: 'mail.example.com' },
        },
        {
          name: 'example.com',
          type: /** @type {const} */ ('TXT'),
          ttl: 60,
          data: ['hello', 'world'],
        },
        {
          name: 'example.com',
          type: /** @type {const} */ ('SOA'),
          ttl: 60,
          data: {
            mname: 'ns1.example.com',
            rname: 'admin.example.com',
            serial: 1,
            refresh: 2,
            retry: 3,
            expire: 4,
            minimum: 5,
          },
        },
        {
          name: '_https._tcp.example.com',
          type: /** @type {const} */ ('SRV'),
          ttl: 60,
          data: { priority: 1, weight: 2, port: 443, target: 'a.example.com' },
        },
        {
          name: 'example.com',
          type: /** @type {const} */ ('CAA'),
          ttl: 60,
          data: { flags: 0, tag: 'issue', value: 'ca.example' },
        },
        {
          name: 'example.com',
          type: /** @type {const} */ ('NAPTR'),
          ttl: 60,
          data: {
            order: 1,
            preference: 2,
            flags: 'S',
            services: 'SIP+D2U',
            regexp: '',
            replacement: '_sip._udp.example.com',
          },
        },
        {
          name: 'example.com',
          type: /** @type {const} */ ('HTTPS'),
          ttl: 60,
          data: {
            priority: 1,
            target: '.',
            params: [
              { key: /** @type {const} */ ('alpn'), value: ['h3'] },
              { key: /** @type {const} */ ('port'), value: 443 },
            ],
          },
        },
        {
          name: 'example.com',
          type: /** @type {const} */ ('RRSIG'),
          ttl: 60,
          data: {
            typeCovered: /** @type {const} */ ('A'),
            algorithm: 13,
            labels: 2,
            originalTtl: 60,
            expiration: 200,
            inception: 100,
            keyTag: 1,
            signerName: 'example.com',
            signature: new Uint8Array([1, 2, 3, 4]),
          },
        },
        {
          name: 'example.com',
          type: /** @type {const} */ ('NSEC'),
          ttl: 60,
          data: {
            nextDomain: 'z.example.com',
            rrTypes: [
              /** @type {const} */ ('A'),
              /** @type {const} */ ('NSEC'),
            ],
          },
        },
        {
          name: 'a.example.com',
          type: /** @type {const} */ ('NSEC3'),
          ttl: 60,
          data: {
            algorithm: 1,
            flags: 0,
            iterations: 0,
            salt: new Uint8Array([0xaa]),
            nextDomain: new Uint8Array([1, 2, 3, 4]),
            rrTypes: [/** @type {const} */ ('A')],
          },
        },
      ],
      additionals: [
        {
          type: /** @type {const} */ ('OPT'),
          udpPayloadSize: 1232,
          options: [
            { code: 10, data: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]) },
          ],
        },
      ],
    }

    const wire = encode(richPacket)
    for (let i = 0; i < wire.byteLength; i++) {
      assert.throws(
        () => decode(wire.subarray(0, i)),
        (err) => err instanceof DnsError,
        `Expected DnsError when truncated to ${i}/${wire.byteLength} bytes`
      )
    }

    const tcp = streamEncode(richPacket)
    for (let i = 0; i < tcp.byteLength; i++) {
      assert.throws(
        () => streamDecode(tcp.subarray(0, i)),
        (err) => err instanceof DnsError,
        `Expected DnsError for TCP truncated to ${i}/${tcp.byteLength} bytes`
      )
    }
  })

  it('enforces maxBytes, maxRecords, impossible counts, and trailing-bytes guards', () => {
    const query = encode({
      id: 1,
      rd: true,
      questions: [{ name: 'example.com', type: 'A' }],
    })

    // maxBytes
    assert.throws(
      () => decode(query, { maxBytes: query.byteLength - 1 }),
      (err) => err instanceof DnsError && err.code === 'ERR_DNS_MAX_BYTES'
    )

    // maxRecords
    assert.throws(
      () => decode(query, { maxRecords: 0 }),
      (err) => err instanceof DnsError && err.code === 'ERR_DNS_MAX_RECORDS'
    )

    // 12-byte record-count bomb (QDCOUNT=65535, ANCOUNT=65535)
    const countBomb = fromHex('0001 0000 ffff ffff ffff ffff')
    assert.throws(
      () => decode(countBomb),
      (err) => err instanceof DnsError && err.code === 'ERR_DNS_MAX_RECORDS'
    )
    assert.throws(
      () => decode(countBomb, { maxRecords: 1_000_000 }),
      (err) => err instanceof DnsError && err.code === 'ERR_DNS_TRUNCATED'
    )

    // Trailing bytes rejected by default, allowed with option
    const withTrailing = new Uint8Array(query.byteLength + 2)
    withTrailing.set(query)
    withTrailing[query.byteLength] = 0xde
    withTrailing[query.byteLength + 1] = 0xad
    assert.throws(
      () => decode(withTrailing),
      (err) => err instanceof DnsError && err.code === 'ERR_DNS_TRAILING_BYTES'
    )
    assert.equal(decode(withTrailing, { allowTrailingBytes: true }).id, 1)

    // TCP trailing bytes
    const tcp = streamEncode({
      id: 7,
      questions: [{ name: 'example.com', type: 'A' }],
    })
    const tcpTrailing = new Uint8Array(tcp.byteLength + 1)
    tcpTrailing.set(tcp)
    assert.throws(
      () => streamDecode(tcpTrailing),
      (err) => err instanceof DnsError && err.code === 'ERR_DNS_TRAILING_BYTES'
    )
    assert.equal(streamDecode(tcpTrailing, { allowTrailingBytes: true }).id, 7)
  })

  it('rejects malformed RDATA, strict IPv4/IPv6, NSEC bitmaps, SVCB params, and OPT violations', () => {
    // Invalid IPv4
    for (const badV4 of [
      '01.2.3.4',
      '256.0.0.1',
      '1.2.3',
      '1.2.3.4.5',
      '1.2.3.4 ',
      '1.2.-1.4',
      '1.2.3.a',
    ]) {
      assert.throws(
        () =>
          encode({
            type: 'response',
            answers: [{ name: 'a.test', type: 'A', data: badV4 }],
          }),
        (err) =>
          err instanceof DnsError && err.code === 'ERR_DNS_INVALID_RDATA',
        `Expected invalid IPv4 for ${badV4}`
      )
    }

    // Invalid IPv6
    for (const badV6 of [
      '1:2::3::4',
      ':::1',
      '1:2:3:4:5:6:7:8:9',
      '1:2:3:4:5:6:7',
      '12345::1',
      '1:2:3:4:5:6:7:8::',
      '2001:db8:',
      ':2001:db8::1',
      '2001:db8::192.0.2.1:1',
      'gggg::1',
    ]) {
      assert.throws(
        () =>
          encode({
            type: 'response',
            answers: [{ name: 'a.test', type: 'AAAA', data: badV6 }],
          }),
        (err) =>
          err instanceof DnsError && err.code === 'ERR_DNS_INVALID_RDATA',
        `Expected invalid IPv6 for ${badV6}`
      )
    }

    // A record with RDLENGTH != 4
    const badARdlen = fromHex(
      '0001 8000 0000 0001 0000 0000 00 0001 0001 0000003c 0003 010203'
    )
    assert.throws(
      () => decode(badARdlen),
      (err) => err instanceof DnsError && err.code === 'ERR_DNS_INVALID_RDATA'
    )

    // RDATA with trailing garbage byte inside CNAME
    const cnameGarbage = fromHex(
      '0001 8000 0000 0001 0000 0000 00 0005 0001 0000003c 0002 00 ff'
    )
    assert.throws(
      () => decode(cnameGarbage),
      (err) => err instanceof DnsError && err.code === 'ERR_DNS_INVALID_RDATA'
    )

    // NSEC with trailing zero octet in bitmap
    const badNsecBitmap = fromHex(
      '0001 8000 0000 0001 0000 0000 00 002f 0001 0000003c 0005 00 00 02 4000'
    )
    assert.throws(
      () => decode(badNsecBitmap),
      (err) => err instanceof DnsError && err.code === 'ERR_DNS_INVALID_RDATA'
    )

    // SVCB with out-of-order SvcParam keys (key 3 before key 1)
    const badSvcbOrder = fromHex(
      '0001 8000 0000 0001 0000 0000 00 0041 0001 0000003c 0010' +
        '0001 00' + // priority 1, target '.'
        '0003 0002 01bb' + // port=443
        '0001 0003 026832' // alpn=h2 (out of order!)
    )
    assert.throws(
      () => decode(badSvcbOrder),
      (err) => err instanceof DnsError && err.code === 'ERR_DNS_INVALID_RDATA'
    )

    // OPT in answers section -> ERR_DNS_INVALID_PACKET
    const optInAnswers = fromHex(
      '0001 8000 0000 0001 0000 0000 00 0029 04d0 00008000 0000'
    )
    assert.throws(
      () => decode(optInAnswers),
      (err) => err instanceof DnsError && err.code === 'ERR_DNS_INVALID_PACKET'
    )

    // Duplicate OPT in additionals -> ERR_DNS_INVALID_PACKET
    const dupOpt = fromHex(
      '0001 8000 0000 0000 0000 0002' +
        '00 0029 04d0 00008000 0000' +
        '00 0029 04d0 00008000 0000'
    )
    assert.throws(
      () => decode(dupOpt),
      (err) => err instanceof DnsError && err.code === 'ERR_DNS_INVALID_PACKET'
    )

    // OPT with non-root name -> ERR_DNS_INVALID_PACKET
    const nonRootOpt = fromHex(
      '0001 8000 0000 0000 0000 0001' + '0161 00 0029 04d0 00008000 0000'
    )
    assert.throws(
      () => decode(nonRootOpt),
      (err) => err instanceof DnsError && err.code === 'ERR_DNS_INVALID_PACKET'
    )
  })

  it('enforces packet size caps during encode() and streamEncode()', () => {
    const bigChunk = new Uint8Array(60000).fill(0x41)
    assert.throws(
      () =>
        encode({
          type: 'response',
          answers: [
            { name: 'a.test', type: 65280, data: bigChunk },
            { name: 'b.test', type: 65280, data: bigChunk },
          ],
        }),
      (err) =>
        err instanceof DnsError && err.code === 'ERR_DNS_PACKET_TOO_LARGE'
    )
    assert.throws(
      () =>
        streamEncode({
          type: 'response',
          answers: [
            { name: 'a.test', type: 65280, data: bigChunk },
            { name: 'b.test', type: 65280, data: bigChunk },
          ],
        }),
      (err) =>
        err instanceof DnsError && err.code === 'ERR_DNS_PACKET_TOO_LARGE'
    )
    assert.throws(
      () =>
        encode(
          {
            questions: [{ name: 'www.example.com', type: 'A' }],
          },
          { maxBytes: 20 }
        ),
      (err) =>
        err instanceof DnsError && err.code === 'ERR_DNS_PACKET_TOO_LARGE'
    )
    const q = encode(
      { questions: [{ name: 'www.example.com', type: 'A' }] },
      { maxBytes: 33 }
    )
    assert.equal(q.byteLength, 33)

    // Oversized TXT string fails before allocating a huge UTF-8 buffer
    assert.throws(
      () =>
        encode({
          type: 'response',
          answers: [
            { name: 'txt.test', type: 'TXT', data: 'a'.repeat(100_000) },
          ],
        }),
      (err) =>
        err instanceof DnsError && err.code === 'ERR_DNS_PACKET_TOO_LARGE'
    )

    // Oversized escaped label fails immediately at byte 64 without accumulating the whole string
    assert.throws(
      () =>
        encode({
          questions: [{ name: `\\.${'a'.repeat(100_000)}.test`, type: 'A' }],
        }),
      (err) =>
        err instanceof DnsError &&
        err.code === 'ERR_DNS_INVALID_LABEL' &&
        err.offset < 100
    )
  })

  it('caps compression pointer chain depth on encode so default decode() always succeeds', () => {
    // 80 nested suffix names ("a", "a.a", ..., 80 labels; max wire length = 161 <= 255)
    const answers = []
    let name = 'a'
    for (let i = 0; i < 80; i++) {
      answers.push({
        name,
        type: /** @type {const} */ ('A'),
        ttl: 60,
        data: `10.0.0.${i + 1}`,
      })
      name = `a.${name}`
    }
    const wire = encode({ type: 'response', answers }, { compress: true })
    const decoded = decode(wire)
    assert.equal(decoded.answers.length, 80)
    assert.equal(decoded.answers[79].name, answers[79].name)
  })

  it('validates SVCB/HTTPS ServiceMode mandatory and no-default-alpn dependencies (RFC 9460 §§7.1.1 & 7.4)', () => {
    // Encode: no-default-alpn without alpn -> rejected
    assert.throws(
      () =>
        encode({
          type: 'response',
          answers: [
            {
              name: 'svc.example.com',
              type: 'HTTPS',
              data: {
                priority: 1,
                target: '.',
                params: [{ key: 'no-default-alpn' }],
              },
            },
          ],
        }),
      (err) => err instanceof DnsError && err.code === 'ERR_DNS_INVALID_RDATA'
    )

    // Encode: mandatory referencing missing key -> rejected
    assert.throws(
      () =>
        encode({
          type: 'response',
          answers: [
            {
              name: 'svc.example.com',
              type: 'HTTPS',
              data: {
                priority: 1,
                target: '.',
                params: [
                  { key: 'mandatory', value: ['alpn', 'port'] },
                  { key: 'alpn', value: ['h2'] },
                ],
              },
            },
          ],
        }),
      (err) => err instanceof DnsError && err.code === 'ERR_DNS_INVALID_RDATA'
    )

    // Decode: no-default-alpn without alpn in ServiceMode -> rejected
    const badNoDefaultAlpn = fromHex(
      '0001 8000 0000 0001 0000 0000 00 0041 0001 0000003c 0007' +
        '0001 00' +
        '0002 0000'
    )
    assert.throws(
      () => decode(badNoDefaultAlpn),
      (err) => err instanceof DnsError && err.code === 'ERR_DNS_INVALID_RDATA'
    )

    // Decode: mandatory=[port(3)] without port in ServiceMode -> rejected
    const badMandatory = fromHex(
      '0001 8000 0000 0001 0000 0000 00 0041 0001 0000003c 0009' +
        '0001 00' +
        '0000 0002 0003'
    )
    assert.throws(
      () => decode(badMandatory),
      (err) => err instanceof DnsError && err.code === 'ERR_DNS_INVALID_RDATA'
    )

    // Decode: invalid UTF-8 bytes in ALPN (0x8a 0x8a) or CAA rejected instead of silent U+FFFD
    const badAlpnUtf8 = fromHex(
      '0001 8000 0000 0001 0000 0000 00 0041 0001 0000003c 000a' +
        '0001 00' +
        '0001 0003 028a8a'
    )
    assert.throws(
      () => decode(badAlpnUtf8),
      (err) => err instanceof DnsError && err.code === 'ERR_DNS_INVALID_RDATA'
    )
    const badCaaUtf8 = fromHex(
      '0001 8000 0000 0001 0000 0000 00 0101 0001 0000003c 0009' +
        '00 05 6973737565 8a8a'
    )
    assert.throws(
      () => decode(badCaaUtf8),
      (err) => err instanceof DnsError && err.code === 'ERR_DNS_INVALID_RDATA'
    )
  })

  it('rejects Object.prototype property names in enum lookups', () => {
    for (const protoKey of [
      'constructor',
      'toString',
      'valueOf',
      '__proto__',
    ]) {
      assert.throws(
        () =>
          encode({
            questions: [
              { name: 'a.test', type: /** @type {any} */ (protoKey) },
            ],
          }),
        (err) =>
          err instanceof DnsError && err.code === 'ERR_DNS_INVALID_PACKET'
      )
      assert.throws(
        () =>
          encode({
            questions: [
              {
                name: 'a.test',
                type: 'A',
                class: /** @type {any} */ (protoKey),
              },
            ],
          }),
        (err) =>
          err instanceof DnsError && err.code === 'ERR_DNS_INVALID_PACKET'
      )
      assert.throws(
        () => encode({ opcode: /** @type {any} */ (protoKey) }),
        (err) =>
          err instanceof DnsError && err.code === 'ERR_DNS_INVALID_PACKET'
      )
      assert.throws(
        () => encode({ rcode: /** @type {any} */ (protoKey) }),
        (err) =>
          err instanceof DnsError && err.code === 'ERR_DNS_INVALID_PACKET'
      )
      assert.throws(
        () =>
          encode({
            type: 'response',
            answers: [
              {
                name: 'a.test',
                type: 'HTTPS',
                data: {
                  priority: 1,
                  target: '.',
                  params: [
                    {
                      key: /** @type {any} */ (protoKey),
                      value: new Uint8Array([1]),
                    },
                  ],
                },
              },
            ],
          }),
        (err) => err instanceof DnsError && err.code === 'ERR_DNS_INVALID_RDATA'
      )
    }
  })

  it('remains safe under reentrant encode() calls inside getters', () => {
    /** @type {Uint8Array | undefined} */
    let nestedWire
    const outerPacket = {
      id: 0x1111,
      rd: true,
      get questions() {
        if (nestedWire === undefined) {
          nestedWire = encode({
            id: 0x2222,
            rd: true,
            questions: [{ name: 'inner.example.com', type: 'AAAA' }],
          })
        }
        return [
          {
            name: 'outer.example.com',
            type: /** @type {const} */ ('A'),
          },
        ]
      },
    }
    const outerWire = encode(outerPacket)
    assert.ok(nestedWire instanceof Uint8Array)
    const outerDec = decode(outerWire)
    const innerDec = decode(nestedWire)
    assert.equal(outerDec.id, 0x1111)
    assert.equal(outerDec.questions[0].name, 'outer.example.com')
    assert.equal(innerDec.id, 0x2222)
    assert.equal(innerDec.questions[0].name, 'inner.example.com')
  })

  it('never leaks private domain names or RDATA secrets into DnsError messages', () => {
    const secret = 'SUPER_SECRET_TENANT_TOKEN_9942'
    assert.throws(
      () => encode({ questions: [{ name: `${secret}..bad`, type: 'A' }] }),
      (err) => err instanceof DnsError && !err.message.includes(secret)
    )
    assert.throws(
      () =>
        encode({
          type: 'response',
          answers: [{ name: 'a.test', type: 'A', data: secret }],
        }),
      (err) => err instanceof DnsError && !err.message.includes(secret)
    )
    assert.throws(
      () =>
        encode({
          type: 'response',
          answers: [{ name: 'a.test', type: 'AAAA', data: secret }],
        }),
      (err) => err instanceof DnsError && !err.message.includes(secret)
    )
    assert.throws(
      () =>
        encode({
          questions: [
            {
              name: 'a.test',
              type: /** @type {any} */ (secret),
            },
          ],
        }),
      (err) => err instanceof DnsError && !err.message.includes(secret)
    )
  })

  it('supports DnsError.is() and conditional cause forwarding', () => {
    const err = new DnsError('ERR_DNS_INVALID_INPUT', 'Invalid input')
    assert.equal(DnsError.is(err), true)
    assert.equal(err.name, 'DnsError')
    assert.equal(err.code, 'ERR_DNS_INVALID_INPUT')
    assert.equal(err.offset, 0)
    assert.equal('cause' in err, false)

    const rootCause = new TypeError('root failure')
    const withCause = new DnsError('ERR_DNS_INVALID_RDATA', 'Invalid RDATA', {
      offset: 12,
      cause: rootCause,
    })
    assert.equal(DnsError.is(withCause), true)
    assert.equal('cause' in withCause, true)
    assert.equal(withCause.cause, rootCause)
    assert.equal(withCause.offset, 12)

    // Cross-realm / dual-package symbol-marked object
    const sym = Symbol.for('iso-repo/dns-error')
    assert.equal(DnsError.is({ [sym]: true }), true)
    assert.equal(
      Object.prototype.propertyIsEnumerable.call(DnsError.prototype, sym),
      false
    )

    // Non-errors
    assert.equal(DnsError.is(new Error('other')), false)
    assert.equal(DnsError.is(null), false)
    assert.equal(DnsError.is(undefined), false)
    assert.equal(DnsError.is('ERR_DNS_INVALID_INPUT'), false)
    assert.equal(DnsError.is({}), false)

    // Rethrown IPv4 and UTF-8 errors forward the underlying cause
    assert.throws(
      () =>
        encode({
          type: 'response',
          answers: [{ name: 'a.test', type: 'A', data: '999.0.0.1' }],
        }),
      (thrown) =>
        DnsError.is(thrown) &&
        thrown.code === 'ERR_DNS_INVALID_RDATA' &&
        thrown.cause instanceof Error
    )
    const badCaaUtf8 = fromHex(
      '0001 8000 0000 0001 0000 0000 00 0101 0001 0000003c 0009' +
        '00 05 6973737565 8a8a'
    )
    assert.throws(
      () => decode(badCaaUtf8),
      (thrown) =>
        DnsError.is(thrown) &&
        thrown.code === 'ERR_DNS_INVALID_RDATA' &&
        thrown.cause instanceof TypeError
    )
  })
})
