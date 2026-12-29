import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  DnsError,
  decode,
  EDNS_OPTION,
  encode,
  FLAGS,
  OPCODE,
  RCODE,
  RECORD_CLASS,
  RECORD_TYPE,
  streamDecode,
  streamEncode,
} from '../src/index.js'

/**
 * Decode a hex string to Uint8Array.
 *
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

describe('RFC 1035 / 6891 / 8484 / 9460 wire packet codec', () => {
  it('matches RFC 8484 §4.1 DoH wire query vector byte-for-byte', () => {
    // RFC 8484 §4.1: id=0, RD=1, QNAME=www.example.com, QTYPE=A, QCLASS=IN
    // base64url: AAABAAABAAAAAAAAA3d3dwdleGFtcGxlA2NvbQAAAQAB
    const expected = fromHex(
      '0000 0100 0001 0000 0000 0000 03777777 076578616d706c65 03636f6d 00 0001 0001'
    )
    const encoded = encode({
      id: 0,
      rd: true,
      questions: [{ name: 'www.example.com', type: 'A', class: 'IN' }],
    })
    assert.deepEqual(encoded, expected)

    const decoded = decode(expected)
    assert.equal(decoded.id, 0)
    assert.equal(decoded.type, 'query')
    assert.equal(decoded.opcode, 'QUERY')
    assert.equal(decoded.rcode, 'NOERROR')
    assert.equal(decoded.flags, FLAGS.RD)
    assert.equal(decoded.rd, true)
    assert.equal(decoded.aa, false)
    assert.equal(decoded.tc, false)
    assert.equal(decoded.ra, false)
    assert.equal(decoded.ad, false)
    assert.equal(decoded.cd, false)
    assert.deepEqual(decoded.questions, [
      { name: 'www.example.com', type: 'A', class: 'IN' },
    ])
    assert.deepEqual(decoded.answers, [])
    assert.deepEqual(decoded.authorities, [])
    assert.deepEqual(decoded.additionals, [])
  })

  it('round-trips all 22 typed RR codecs + opaque fallback with compression on and off', () => {
    const encoder = new TextEncoder()
    /** @type {import('../src/types.js').DnsPacketInput} */
    const input = {
      id: 0xabcd,
      type: 'response',
      opcode: 'QUERY',
      rcode: 'NOERROR',
      aa: true,
      rd: true,
      ra: true,
      ad: true,
      questions: [
        { name: 'example.com', type: 'A', class: 'IN' },
        { name: 'www.example.com', type: 'HTTPS', class: 'IN' },
        { name: 'example.com', type: 'ANY', class: 'IN' },
      ],
      answers: [
        { name: 'example.com', type: 'A', ttl: 300, data: '93.184.216.34' },
        {
          name: 'example.com',
          type: 'AAAA',
          ttl: 300,
          data: '2606:2800:220:1:248:1893:25c8:1946',
        },
        {
          name: 'www.example.com',
          type: 'CNAME',
          ttl: 600,
          data: 'example.com',
        },
        {
          name: 'example.com',
          type: 'NS',
          ttl: 86400,
          data: 'a.iana-servers.net',
        },
        {
          name: '34.216.184.93.in-addr.arpa',
          type: 'PTR',
          ttl: 3600,
          data: 'example.com',
        },
        {
          name: 'example.com',
          type: 'MX',
          ttl: 3600,
          data: { preference: 10, exchange: 'mail.example.com' },
        },
        {
          name: '_dnslink.example.com',
          type: 'TXT',
          ttl: 120,
          data: [
            encoder.encode('dnslink=/ipfs/QmExampleCid'),
            encoder.encode('v=spf1 -all'),
          ],
        },
        {
          name: 'example.com',
          type: 'SOA',
          ttl: 3600,
          data: {
            mname: 'ns1.example.com',
            rname: 'hostmaster.example.com',
            serial: 2026122801,
            refresh: 7200,
            retry: 3600,
            expire: 1209600,
            minimum: 3600,
          },
        },
        {
          name: '_https._tcp.example.com',
          type: 'SRV',
          ttl: 300,
          data: {
            priority: 10,
            weight: 60,
            port: 443,
            target: 'edge.example.com',
          },
        },
        {
          name: 'example.com',
          type: 'CAA',
          ttl: 3600,
          data: {
            issuerCritical: true,
            tag: 'issue',
            value: 'letsencrypt.org',
          },
        },
        {
          name: 'example.com',
          type: 'NAPTR',
          ttl: 3600,
          data: {
            order: 100,
            preference: 10,
            flags: 'U',
            services: 'E2U+sip',
            regexp: '!^.*$!sip:info@example.com!',
            replacement: '.',
          },
        },
        {
          name: '_443._tcp.example.com',
          type: 'TLSA',
          ttl: 3600,
          data: {
            usage: 3,
            selector: 1,
            matchingType: 1,
            certificate: new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
          },
        },
        {
          name: 'example.com',
          type: 'SSHFP',
          ttl: 3600,
          data: {
            algorithm: 4,
            fingerprintType: 2,
            fingerprint: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]),
          },
        },
        {
          name: 'svc.example.com',
          type: 'SVCB',
          ttl: 300,
          data: {
            priority: 0,
            target: 'alias.example.com',
            params: [],
          },
        },
        {
          name: 'www.example.com',
          type: 'HTTPS',
          ttl: 300,
          data: {
            priority: 1,
            target: '.',
            // Intentionally unsorted to verify canonical RFC 9460 sorting on encode
            params: [
              { key: 'dohpath', value: '/dns-query{?dns}' },
              { key: 'ipv6hint', value: ['2606:2800:220:1::1'] },
              { key: 'ipv4hint', value: ['93.184.216.34', '93.184.216.35'] },
              { key: 'port', value: 8443 },
              { key: 'no-default-alpn' },
              { key: 'alpn', value: ['h3', 'h2'] },
              { key: 'ech', value: new Uint8Array([0x00, 0x42, 0xfe, 0x0d]) },
              { key: 'mandatory', value: ['port', 'alpn'] },
              { key: 65280, value: new Uint8Array([9, 8, 7]) },
            ],
          },
        },
        {
          name: 'example.com',
          type: 'DNSKEY',
          ttl: 3600,
          data: {
            flags: 257,
            protocol: 3,
            algorithm: 13,
            key: new Uint8Array([10, 20, 30, 40, 50, 60]),
          },
        },
        {
          name: 'example.com',
          type: 'DS',
          ttl: 3600,
          data: {
            keyTag: 2371,
            algorithm: 13,
            digestType: 2,
            digest: new Uint8Array([0xaa, 0xbb, 0xcc, 0xdd]),
          },
        },
        {
          name: 'example.com',
          type: 'RRSIG',
          ttl: 3600,
          data: {
            typeCovered: 'A',
            algorithm: 13,
            labels: 2,
            originalTtl: 300,
            expiration: 1767225600,
            inception: 1764633600,
            keyTag: 2371,
            signerName: 'example.com',
            signature: new Uint8Array([0x11, 0x22, 0x33, 0x44, 0x55]),
          },
        },
        {
          name: 'example.com',
          type: 'NSEC',
          ttl: 3600,
          data: {
            nextDomain: 'www.example.com',
            rrTypes: ['A', 'AAAA', 'RRSIG', 'NSEC', 'CAA', 65280],
          },
        },
        {
          name: 'abc.example.com',
          type: 'NSEC3',
          ttl: 3600,
          data: {
            algorithm: 1,
            flags: 0,
            iterations: 0,
            salt: new Uint8Array([0xab, 0xcd]),
            nextDomain: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]),
            rrTypes: ['A', 'RRSIG'],
          },
        },
        {
          name: 'empty.example.com',
          type: 'NSEC3',
          ttl: 3600,
          data: {
            algorithm: 1,
            flags: 1,
            iterations: 1,
            salt: new Uint8Array(0),
            nextDomain: new Uint8Array([0xff, 0xee]),
            rrTypes: [],
          },
        },
        {
          name: 'example.com',
          type: 'NSEC3PARAM',
          ttl: 3600,
          data: {
            algorithm: 1,
            flags: 0,
            iterations: 0,
            salt: new Uint8Array([0x12, 0x34]),
          },
        },
        {
          name: 'custom.example.com',
          type: 65280,
          class: 'IN',
          ttl: 60,
          data: new Uint8Array([0xca, 0xfe, 0xba, 0xbe]),
        },
      ],
      authorities: [
        {
          name: 'example.com',
          type: 'NS',
          ttl: 86400,
          data: 'b.iana-servers.net',
        },
      ],
      additionals: [
        {
          type: 'OPT',
          udpPayloadSize: 1232,
          extendedRcode: 0,
          ednsVersion: 0,
          flagDo: true,
          options: [
            { code: EDNS_OPTION.NSID, data: new Uint8Array(0) },
            {
              code: EDNS_OPTION.COOKIE,
              data: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]),
            },
          ],
        },
      ],
    }

    const compressed = encode(input, { compress: true })
    const uncompressed = encode(input, { compress: false })
    assert.ok(
      compressed.byteLength < uncompressed.byteLength,
      `Expected compression (${compressed.byteLength} < ${uncompressed.byteLength})`
    )

    const decComp = decode(compressed)
    const decUncomp = decode(uncompressed)
    assert.deepEqual(decComp, decUncomp)

    // Verify canonical sorting of HTTPS SvcParams and CAA flags
    const httpsRec = decComp.answers.find((r) => r.type === 'HTTPS')
    assert.ok(httpsRec && httpsRec.type === 'HTTPS')
    assert.deepEqual(
      httpsRec.data.params.map((p) => p.key),
      [
        'mandatory',
        'alpn',
        'no-default-alpn',
        'port',
        'ipv4hint',
        'ech',
        'ipv6hint',
        'dohpath',
        65280,
      ]
    )
    assert.deepEqual(httpsRec.data.params[0], {
      key: 'mandatory',
      value: ['alpn', 'port'],
    })

    const caaRec = decComp.answers.find((r) => r.type === 'CAA')
    assert.ok(caaRec && caaRec.type === 'CAA')
    assert.equal(caaRec.data.flags, 0x80)
    assert.equal(caaRec.data.tag, 'issue')
    assert.equal(caaRec.data.value, 'letsencrypt.org')

    // Verify OPT record
    const optRec = decComp.additionals[0]
    assert.ok(optRec && optRec.type === 'OPT')
    assert.equal(optRec.udpPayloadSize, 1232)
    assert.equal(optRec.flagDo, true)
    assert.equal(optRec.flags, 0x8000)
    assert.equal(optRec.options.length, 2)

    // Verify TCP streamEncode / streamDecode with compression offsets
    const tcp = streamEncode(input, { compress: true })
    assert.equal(tcp.byteLength, compressed.byteLength + 2)
    assert.equal((tcp[0] << 8) | tcp[1], compressed.byteLength)
    assert.deepEqual(tcp.subarray(2), compressed)
    assert.deepEqual(streamDecode(tcp), decComp)
  })

  it('auto-chunks single long TXT strings into <=255-byte character-strings', () => {
    const longTxt = 'x'.repeat(600)
    const wire = encode({
      type: 'response',
      answers: [{ name: 'txt.example.com', type: 'TXT', data: longTxt }],
    })
    const decoded = decode(wire)
    const rr = decoded.answers[0]
    assert.ok(rr && rr.type === 'TXT')
    assert.deepEqual(
      rr.data.map((c) => c.byteLength),
      [255, 255, 90]
    )
    const combined = new TextDecoder().decode(
      Uint8Array.from(rr.data.flatMap((c) => [...c]))
    )
    assert.equal(combined, longTxt)

    // Empty string TXT encodes as 1-byte [0x00] character-string
    const emptyWire = encode({
      type: 'response',
      answers: [{ name: 'empty.example.com', type: 'TXT', data: '' }],
    })
    const emptyDecoded = decode(emptyWire)
    const emptyRr = emptyDecoded.answers[0]
    assert.ok(emptyRr && emptyRr.type === 'TXT')
    assert.equal(emptyRr.data.length, 1)
    assert.equal(emptyRr.data[0].byteLength, 0)
  })

  it('handles RFC 5952 IPv6 canonical formatting and embedded IPv4 parsing', () => {
    const cases = [
      ['0:0:0:0:0:0:0:0', '::'],
      ['0:0:0:0:0:0:0:1', '::1'],
      ['2001:0db8:0000:0001:0001:0001:0001:0001', '2001:db8:0:1:1:1:1:1'],
      ['2001:0db8:0:0:1:0:0:1', '2001:db8::1:0:0:1'],
      ['2001:0db8:0:0:1:0:0:0', '2001:db8:0:0:1::'],
      ['::ffff:192.0.2.1', '::ffff:192.0.2.1'],
      ['64:ff9b::192.0.2.33', '64:ff9b::c000:221'],
      ['fe80::1', 'fe80::1'],
    ]
    for (const [input, canonical] of cases) {
      const wire = encode({
        type: 'response',
        answers: [{ name: 'v6.example.com', type: 'AAAA', data: input }],
      })
      const decoded = decode(wire)
      const rr = decoded.answers[0]
      assert.ok(rr && rr.type === 'AAAA')
      assert.equal(rr.data, canonical)
    }
  })

  it('handles EDNS0 extended RCODEs (BADVERS=16, BADCOOKIE=23)', () => {
    const wire = encode({
      id: 42,
      type: 'response',
      rcode: 'BADCOOKIE',
      additionals: [{ type: 'OPT', udpPayloadSize: 1232 }],
    })
    const decoded = decode(wire)
    assert.equal(decoded.rcode, 'BADCOOKIE')
    const opt = decoded.additionals[0]
    assert.ok(opt && opt.type === 'OPT')
    assert.equal(opt.extendedRcode, 1)
    assert.equal(decoded.flags & 0x0f, 7)

    // Extended RCODE > 15 without OPT must throw
    assert.throws(
      () => encode({ type: 'response', rcode: RCODE.BADVERS }),
      (err) => err instanceof DnsError && err.code === 'ERR_DNS_INVALID_PACKET'
    )

    // Explicit packet.rcode (including NOERROR=0) conflicting with OPT extendedRcode must throw
    assert.throws(
      () =>
        encode({
          type: 'response',
          rcode: 'NOERROR',
          additionals: [{ type: 'OPT', extendedRcode: 1 }],
        }),
      (err) => err instanceof DnsError && err.code === 'ERR_DNS_INVALID_PACKET'
    )
    assert.throws(
      () =>
        encode({
          type: 'response',
          rcode: 'NXDOMAIN',
          additionals: [{ type: 'OPT', extendedRcode: 2 }],
        }),
      (err) => err instanceof DnsError && err.code === 'ERR_DNS_INVALID_PACKET'
    )
    // Omitted packet.rcode inherits OPT extendedRcode cleanly
    const fromOpt = decode(
      encode({
        type: 'response',
        additionals: [{ type: 'OPT', extendedRcode: 1 }],
      })
    )
    assert.equal(fromOpt.rcode, 'BADVERS')
  })

  it('supports mDNS QU and cache-flush bits and non-IN classes', () => {
    const wire = encode({
      type: 'response',
      opcode: OPCODE.QUERY,
      questions: [
        { name: '_http._tcp.local', type: 'PTR', class: 'IN', qu: true },
      ],
      answers: [
        {
          name: 'host.local',
          type: 'A',
          class: RECORD_CLASS.IN,
          ttl: 120,
          flush: true,
          data: '192.168.1.10',
        },
        {
          name: 'version.bind',
          type: 'TXT',
          class: 'CH',
          ttl: 0,
          data: 'iso-dns',
        },
      ],
    })
    const decoded = decode(wire)
    assert.equal(decoded.questions[0].qu, true)
    assert.equal(decoded.questions[0].class, 'IN')
    assert.equal(decoded.answers[0].type, 'A')
    if (decoded.answers[0].type === 'A') {
      assert.equal(decoded.answers[0].flush, true)
      assert.equal(decoded.answers[0].class, 'IN')
    }
    assert.equal(decoded.answers[1].type, 'TXT')
    if (decoded.answers[1].type === 'TXT') {
      assert.equal(decoded.answers[1].class, 'CH')
      assert.equal(decoded.answers[1].flush, undefined)
    }
  })

  it('never compresses post-RFC 1035 RDATA names (RFC 3597 §4) and rejects compressed RRSIG/NSEC/SVCB/HTTPS', () => {
    // Encode packet where example.com is already in Question at offset 12
    const wire = encode(
      {
        type: 'response',
        questions: [{ name: 'example.com', type: 'SRV' }],
        answers: [
          {
            name: 'example.com',
            type: 'SRV',
            data: { priority: 1, weight: 2, port: 443, target: 'example.com' },
          },
          {
            name: 'example.com',
            type: 'HTTPS',
            data: { priority: 0, target: 'example.com', params: [] },
          },
          {
            name: 'example.com',
            type: 'NSEC',
            data: { nextDomain: 'example.com', rrTypes: ['A'] },
          },
          {
            name: 'example.com',
            type: 'RRSIG',
            data: {
              typeCovered: 'A',
              algorithm: 13,
              labels: 2,
              originalTtl: 60,
              expiration: 100,
              inception: 50,
              keyTag: 1,
              signerName: 'example.com',
              signature: new Uint8Array([1, 2]),
            },
          },
        ],
      },
      { compress: true }
    )

    // All 4 answers decode cleanly (proving HTTPS/NSEC/RRSIG did NOT emit pointers!)
    const decoded = decode(wire)
    assert.equal(decoded.answers.length, 4)

    // Craft an HTTPS record whose target uses a compression pointer 0xc0 0x0c -> MUST reject
    const badHttps = fromHex(
      '0001 8180 0001 0001 0000 0000' +
        '076578616d706c65 03636f6d 00 0041 0001' + // question example.com HTTPS IN
        'c00c 0041 0001 0000003c 0004' + // answer ptr to 12, HTTPS, IN, ttl 60, rdlen 4
        '0000 c00c' // priority 0, target = pointer to offset 12 (FORBIDDEN by RFC 9460 §2.2)
    )
    assert.throws(
      () => decode(badHttps),
      (err) => err instanceof DnsError && err.code === 'ERR_DNS_INVALID_POINTER'
    )

    // Craft an NSEC record with compressed nextDomain -> rejected by default (RFC 4034 §4.1.1)
    const badNsec = fromHex(
      '0001 8180 0001 0001 0000 0000' +
        '076578616d706c65 03636f6d 00 002f 0001' +
        'c00c 002f 0001 0000003c 0005' +
        'c00c 0001 40' // compressed nextDomain + window 0, len 1, A bit
    )
    assert.throws(
      () => decode(badNsec),
      (err) => err instanceof DnsError && err.code === 'ERR_DNS_INVALID_POINTER'
    )
    // mDNS (RFC 6762 §18.14) permits compressed NSEC nextDomain when opted in
    const mdnsNsec = decode(badNsec, { allowCompressedNsec: true })
    assert.equal(mdnsNsec.answers[0].type, 'NSEC')
    if (mdnsNsec.answers[0].type === 'NSEC') {
      assert.equal(mdnsNsec.answers[0].data.nextDomain, 'example.com')
      assert.deepEqual(mdnsNsec.answers[0].data.rrTypes, ['A'])
    }
  })

  it('supports RFC 2136 UPDATE empty RDATA for ANY/NONE class prerequisites and deletions', () => {
    const updateWire = encode({
      id: 0x3344,
      type: 'query',
      opcode: 'UPDATE',
      questions: [{ name: 'example.com', type: 'SOA', class: 'IN' }],
      answers: [
        {
          name: 'host.example.com',
          type: 'A',
          class: 'NONE',
          ttl: 0,
          data: new Uint8Array(0),
        },
      ],
      authorities: [
        {
          name: 'old.example.com',
          type: 'A',
          class: 'ANY',
          ttl: 0,
          data: new Uint8Array(0),
        },
        {
          name: 'new.example.com',
          type: 'A',
          class: 'IN',
          ttl: 300,
          data: '192.0.2.10',
        },
      ],
    })
    const decoded = decode(updateWire)
    assert.equal(decoded.opcode, 'UPDATE')
    assert.equal(decoded.answers.length, 1)
    assert.equal(decoded.answers[0].type, RECORD_TYPE.A)
    if (typeof decoded.answers[0].type === 'number') {
      assert.equal(decoded.answers[0].class, 'NONE')
      assert.deepEqual(decoded.answers[0].data, new Uint8Array(0))
    }
    assert.equal(decoded.authorities.length, 2)
    assert.equal(decoded.authorities[0].type, RECORD_TYPE.A)
    if (typeof decoded.authorities[0].type === 'number') {
      assert.equal(decoded.authorities[0].class, 'ANY')
      assert.deepEqual(decoded.authorities[0].data, new Uint8Array(0))
    }
    assert.equal(decoded.authorities[1].type, 'A')
    if (decoded.authorities[1].type === 'A') {
      assert.equal(decoded.authorities[1].data, '192.0.2.10')
    }
    // Round-trip re-encode matches wire bytes identically
    assert.deepEqual(encode(decoded), updateWire)

    // Non-UPDATE packets with empty A RDATA remain strictly rejected
    const badQuery = fromHex(
      '0001 8000 0000 0001 0000 0000 00 0001 00ff 00000000 0000'
    )
    assert.throws(
      () => decode(badQuery),
      (err) => err instanceof DnsError && err.code === 'ERR_DNS_INVALID_RDATA'
    )
  })

  it('decodes sliced Uint8Array views with non-zero byteOffset', () => {
    const wire = encode({
      id: 0x55aa,
      type: 'response',
      rd: true,
      ra: true,
      questions: [{ name: 'example.com', type: RECORD_TYPE.A }],
      answers: [
        { name: 'example.com', type: 'A', ttl: 60, data: '1.1.1.1' },
        { name: 'example.com', type: 'A', ttl: 60, data: '1.0.0.1' },
      ],
    })
    const outer = new Uint8Array(wire.byteLength + 23)
    outer.fill(0xff)
    outer.set(wire, 11)
    const view = outer.subarray(11, 11 + wire.byteLength)
    const decoded = decode(view)
    assert.equal(decoded.id, 0x55aa)
    assert.equal(decoded.answers.length, 2)
    assert.equal(decoded.answers[0].type, 'A')
    if (decoded.answers[0].type === 'A') {
      assert.equal(decoded.answers[0].data, '1.1.1.1')
    }
  })
})
