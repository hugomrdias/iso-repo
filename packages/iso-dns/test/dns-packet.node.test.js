import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
// @ts-expect-error dns-packet has no bundled TypeScript declarations
import dnsPacket from 'dns-packet'
import { decode, encode, streamDecode, streamEncode } from '../src/index.js'

describe('Cross-verification against dns-packet (Node)', () => {
  it('decodes packets encoded by dns-packet and vice versa across RFC 1035 / EDNS0 / DNSSEC RRs', () => {
    const packetForDnsPacket = {
      id: 0x4242,
      type: 'response',
      flags:
        dnsPacket.AUTHORITATIVE_ANSWER |
        dnsPacket.RECURSION_DESIRED |
        dnsPacket.RECURSION_AVAILABLE |
        dnsPacket.AUTHENTIC_DATA,
      questions: [
        { type: 'A', class: 'IN', name: 'example.com' },
        { type: 'MX', class: 'IN', name: 'example.com' },
      ],
      answers: [
        {
          type: 'A',
          class: 'IN',
          name: 'example.com',
          ttl: 300,
          data: '93.184.216.34',
        },
        {
          type: 'AAAA',
          class: 'IN',
          name: 'example.com',
          ttl: 300,
          data: '2606:2800:220:1:248:1893:25c8:1946',
        },
        {
          type: 'CNAME',
          class: 'IN',
          name: 'www.example.com',
          ttl: 600,
          data: 'example.com',
        },
        {
          type: 'NS',
          class: 'IN',
          name: 'example.com',
          ttl: 86400,
          data: 'ns1.example.com',
        },
        {
          type: 'PTR',
          class: 'IN',
          name: '34.216.184.93.in-addr.arpa',
          ttl: 3600,
          data: 'example.com',
        },
        {
          type: 'MX',
          class: 'IN',
          name: 'example.com',
          ttl: 3600,
          data: { preference: 10, exchange: 'mail.example.com' },
        },
        {
          type: 'TXT',
          class: 'IN',
          name: 'example.com',
          ttl: 120,
          data: [
            Buffer.from('v=spf1 -all'),
            Buffer.from('dnslink=/ipfs/QmTest'),
          ],
        },
        {
          type: 'SOA',
          class: 'IN',
          name: 'example.com',
          ttl: 3600,
          data: {
            mname: 'ns1.example.com',
            rname: 'hostmaster.example.com',
            serial: 2026010101,
            refresh: 7200,
            retry: 3600,
            expire: 1209600,
            minimum: 3600,
          },
        },
        {
          type: 'SRV',
          class: 'IN',
          name: '_https._tcp.example.com',
          ttl: 300,
          data: {
            priority: 10,
            weight: 20,
            port: 443,
            target: 'edge.example.com',
          },
        },
        {
          type: 'CAA',
          class: 'IN',
          name: 'example.com',
          ttl: 3600,
          data: { flags: 128, tag: 'issue', value: 'letsencrypt.org' },
        },
        {
          type: 'TLSA',
          class: 'IN',
          name: '_443._tcp.example.com',
          ttl: 3600,
          data: {
            usage: 3,
            selector: 1,
            matchingType: 1,
            certificate: Buffer.from([1, 2, 3, 4]),
          },
        },
        {
          type: 'DNSKEY',
          class: 'IN',
          name: 'example.com',
          ttl: 3600,
          data: {
            flags: 257,
            algorithm: 13,
            key: Buffer.from([10, 20, 30, 40]),
          },
        },
        {
          type: 'DS',
          class: 'IN',
          name: 'example.com',
          ttl: 3600,
          data: {
            keyTag: 2371,
            algorithm: 13,
            digestType: 2,
            digest: Buffer.from([0xaa, 0xbb, 0xcc, 0xdd]),
          },
        },
        {
          type: 'RRSIG',
          class: 'IN',
          name: 'example.com',
          ttl: 3600,
          data: {
            typeCovered: 'A',
            algorithm: 13,
            labels: 2,
            originalTTL: 300,
            expiration: 1767225600,
            inception: 1764633600,
            keyTag: 2371,
            signersName: 'example.com',
            signature: Buffer.from([0x11, 0x22, 0x33, 0x44]),
          },
        },
        {
          type: 'NSEC',
          class: 'IN',
          name: 'example.com',
          ttl: 3600,
          data: {
            nextDomain: 'www.example.com',
            rrtypes: ['A', 'AAAA', 'RRSIG', 'NSEC'],
          },
        },
      ],
      additionals: [
        {
          type: 'OPT',
          name: '.',
          udpPayloadSize: 1232,
          extendedRcode: 0,
          ednsVersion: 0,
          flags: 0x8000,
          flag_do: true,
          options: [{ code: 10, data: Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]) }],
        },
      ],
    }

    // 1. dns-packet encode -> iso-dns decode
    const dpWire = new Uint8Array(dnsPacket.encode(packetForDnsPacket))
    const isoDecoded = decode(dpWire)

    assert.equal(isoDecoded.id, 0x4242)
    assert.equal(isoDecoded.type, 'response')
    assert.equal(isoDecoded.aa, true)
    assert.equal(isoDecoded.rd, true)
    assert.equal(isoDecoded.ra, true)
    assert.equal(isoDecoded.ad, true)
    assert.equal(isoDecoded.questions.length, 2)
    assert.equal(isoDecoded.answers.length, 15)
    assert.equal(isoDecoded.additionals.length, 1)

    // 2. iso-dns re-encode (uncompressed) matches dns-packet byte-for-byte!
    const isoUncomp = encode(isoDecoded, { compress: false })
    assert.deepEqual(isoUncomp, dpWire)

    // 3. iso-dns compressed encode -> dns-packet decode matches!
    const isoComp = encode(isoDecoded, { compress: true })
    assert.ok(isoComp.byteLength < dpWire.byteLength)
    const dpDecodedFromIso = dnsPacket.decode(Buffer.from(isoComp))
    assert.equal(dpDecodedFromIso.id, 0x4242)
    assert.equal(dpDecodedFromIso.answers?.length, 15)
    assert.deepEqual(dpDecodedFromIso.questions, packetForDnsPacket.questions)

    // 4. TCP framing interop both ways
    const dpTcp = new Uint8Array(dnsPacket.streamEncode(packetForDnsPacket))
    assert.deepEqual(streamDecode(dpTcp), isoDecoded)

    const isoTcp = streamEncode(isoDecoded, { compress: true })
    const dpFromIsoTcp = dnsPacket.streamDecode(Buffer.from(isoTcp))
    assert.equal(dpFromIsoTcp?.id, 0x4242)
    assert.equal(dpFromIsoTcp?.answers?.length, 15)
  })
})
