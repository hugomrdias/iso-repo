import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { Asn1Error } from 'iso-asn1'
import {
  BITSTRING_TAG,
  encodeBitString,
  encodeDERLength,
  encodeInt,
  encodeOctetString,
  encodeSequence,
  enterSequence,
  INT_TAG,
  into,
  NULL_TAG,
  OBJECT_TAG,
  OCTET_STRING_TAG,
  readBitString,
  readDERLength,
  readInt,
  readOctetString,
  readSequence,
  readSequenceWith,
  SEQUENCE_TAG,
  skip,
  skipInt,
  skipSequence,
  UNUSED_BIT_PAD,
} from '../src/asn1.js'

describe('asn1', () => {
  it('exports expected ASN.1 tag constants', () => {
    assert.strictEqual(INT_TAG, 0x02)
    assert.strictEqual(BITSTRING_TAG, 0x03)
    assert.strictEqual(OCTET_STRING_TAG, 0x04)
    assert.strictEqual(NULL_TAG, 0x05)
    assert.strictEqual(OBJECT_TAG, 0x06)
    assert.strictEqual(SEQUENCE_TAG, 0x30)
    assert.strictEqual(UNUSED_BIT_PAD, 0x00)
  })

  describe('encodeDERLength / readDERLength', () => {
    const vectors = [
      { length: 0, bytes: new Uint8Array([0x00]) },
      { length: 1, bytes: new Uint8Array([0x01]) },
      { length: 127, bytes: new Uint8Array([0x7f]) },
      { length: 128, bytes: new Uint8Array([0x81, 0x80]) },
      { length: 255, bytes: new Uint8Array([0x81, 0xff]) },
      { length: 256, bytes: new Uint8Array([0x82, 0x01, 0x00]) },
      { length: 65535, bytes: new Uint8Array([0x82, 0xff, 0xff]) },
      { length: 65536, bytes: new Uint8Array([0x83, 0x01, 0x00, 0x00]) },
      {
        length: 0x1000000,
        bytes: new Uint8Array([0x84, 0x01, 0x00, 0x00, 0x00]),
      },
    ]

    it('encodes and decodes canonical DER lengths', () => {
      for (const { length, bytes } of vectors) {
        assert.deepStrictEqual(encodeDERLength(length), bytes)
        assert.deepStrictEqual(readDERLength(bytes), {
          number: length,
          consumed: bytes.length,
        })
      }

      // non-zero offset
      const padded = new Uint8Array([0xaa, 0xbb, 0x82, 0x01, 0x2c, 0xcc])
      assert.deepStrictEqual(readDERLength(padded, 2), {
        number: 300,
        consumed: 3,
      })
    })

    it('rejects non-canonical and invalid DER lengths', () => {
      // indefinite length (0x80)
      assert.throws(() => readDERLength(new Uint8Array([0x80])), Asn1Error)
      // reserved length (0xff)
      assert.throws(() => readDERLength(new Uint8Array([0xff])), Asn1Error)
      // non-canonical long form for length < 128
      assert.throws(
        () => readDERLength(new Uint8Array([0x81, 0x05])),
        Asn1Error
      )
      assert.throws(
        () => readDERLength(new Uint8Array([0x81, 0x7f])),
        Asn1Error
      )
      // leading zero octet in long form
      assert.throws(
        () => readDERLength(new Uint8Array([0x82, 0x00, 0x80])),
        Asn1Error
      )
      // truncated long form
      assert.throws(
        () => readDERLength(new Uint8Array([0x82, 0x01])),
        Asn1Error
      )
      assert.throws(() => readDERLength(new Uint8Array([0x81])), Asn1Error)
      // empty / out-of-bounds offset
      assert.throws(() => readDERLength(new Uint8Array([])), Asn1Error)
      assert.throws(() => readDERLength(new Uint8Array([0x05]), 1), Asn1Error)
      assert.throws(() => readDERLength(new Uint8Array([0x05]), -1), Asn1Error)
      // invalid encode lengths
      assert.throws(() => encodeDERLength(-1), Asn1Error)
      assert.throws(() => encodeDERLength(1.5), Asn1Error)
      assert.throws(() => encodeDERLength(Number.NaN), Asn1Error)
      assert.throws(() => encodeDERLength(0x80000000), Asn1Error)
    })
  })

  describe('encodeInt / readInt / skipInt', () => {
    it('encodes, reads, and skips canonical DER integers', () => {
      // zero (empty or [0])
      assert.deepStrictEqual(
        encodeInt(new Uint8Array([])),
        new Uint8Array([0x02, 0x01, 0x00])
      )
      assert.deepStrictEqual(
        encodeInt(new Uint8Array([0x00])),
        new Uint8Array([0x02, 0x01, 0x00])
      )
      assert.deepStrictEqual(
        readInt(new Uint8Array([0x02, 0x01, 0x00])),
        new Uint8Array([0x00])
      )

      // high bit clear
      assert.deepStrictEqual(
        encodeInt(new Uint8Array([0x01, 0x00, 0x01])),
        new Uint8Array([0x02, 0x03, 0x01, 0x00, 0x01])
      )
      assert.deepStrictEqual(
        readInt(new Uint8Array([0x02, 0x03, 0x01, 0x00, 0x01])),
        new Uint8Array([0x01, 0x00, 0x01])
      )

      // high bit set -> leading 0x00 sign pad
      assert.deepStrictEqual(
        encodeInt(new Uint8Array([0x80, 0x01])),
        new Uint8Array([0x02, 0x03, 0x00, 0x80, 0x01])
      )
      assert.deepStrictEqual(
        readInt(new Uint8Array([0x02, 0x03, 0x00, 0x80, 0x01])),
        new Uint8Array([0x80, 0x01])
      )

      // leading zero bytes in input are canonicalized
      assert.deepStrictEqual(
        encodeInt(new Uint8Array([0x00, 0x00, 0x05])),
        new Uint8Array([0x02, 0x01, 0x05])
      )

      // long integer (> 127 bytes)
      const large = new Uint8Array(256).fill(0xab)
      const encodedLarge = encodeInt(large)
      assert.strictEqual(encodedLarge[0], INT_TAG)
      assert.deepStrictEqual(
        encodedLarge.subarray(1, 5),
        new Uint8Array([0x82, 0x01, 0x01, 0x00])
      )
      assert.deepStrictEqual(readInt(encodedLarge), large)

      // skipInt
      const twoInts = new Uint8Array([0x02, 0x01, 0x07, 0x02, 0x02, 0x00, 0x80])
      const next = skipInt(twoInts, 0)
      assert.strictEqual(next, 3)
      assert.deepStrictEqual(readInt(twoInts, next), new Uint8Array([0x80]))
      assert.strictEqual(skipInt(twoInts, next), 7)
    })

    it('rejects non-canonical and invalid DER integers', () => {
      // empty integer
      assert.throws(() => readInt(new Uint8Array([0x02, 0x00])), Asn1Error)
      assert.throws(() => skipInt(new Uint8Array([0x02, 0x00])), Asn1Error)
      // non-canonical leading zero
      assert.throws(
        () => readInt(new Uint8Array([0x02, 0x02, 0x00, 0x7f])),
        Asn1Error
      )
      assert.throws(
        () => skipInt(new Uint8Array([0x02, 0x02, 0x00, 0x7f])),
        Asn1Error
      )
      assert.throws(
        () => readInt(new Uint8Array([0x02, 0x02, 0x00, 0x00])),
        Asn1Error
      )
      // negative integer
      assert.throws(
        () => readInt(new Uint8Array([0x02, 0x01, 0x80])),
        Asn1Error
      )
      // non-canonical length
      assert.throws(
        () => readInt(new Uint8Array([0x02, 0x81, 0x01, 0x05])),
        Asn1Error
      )
      // truncated
      assert.throws(
        () => readInt(new Uint8Array([0x02, 0x03, 0x01])),
        Asn1Error
      )
      // wrong tag
      assert.throws(
        () => readInt(new Uint8Array([0x04, 0x01, 0x01])),
        Asn1Error
      )
      assert.throws(
        () => skipInt(new Uint8Array([0x04, 0x01, 0x01])),
        Asn1Error
      )
    })
  })

  describe('encodeBitString / readBitString', () => {
    it('encodes and reads aligned DER bit strings', () => {
      assert.deepStrictEqual(
        encodeBitString(new Uint8Array([])),
        new Uint8Array([0x03, 0x01, 0x00])
      )
      assert.deepStrictEqual(
        readBitString(new Uint8Array([0x03, 0x01, 0x00])),
        new Uint8Array([])
      )

      const payload = new Uint8Array([0xde, 0xad, 0xbe, 0xef])
      const encoded = encodeBitString(payload)
      assert.deepStrictEqual(
        encoded,
        new Uint8Array([0x03, 0x05, 0x00, 0xde, 0xad, 0xbe, 0xef])
      )
      assert.deepStrictEqual(readBitString(encoded), payload)

      const large = new Uint8Array(200).fill(0x55)
      assert.deepStrictEqual(readBitString(encodeBitString(large)), large)
    })

    it('rejects malformed and non-canonical bit strings', () => {
      // empty bit string missing unused-bits octet
      assert.throws(
        () => readBitString(new Uint8Array([0x03, 0x00])),
        Asn1Error
      )
      // non-zero unused bits
      assert.throws(
        () => readBitString(new Uint8Array([0x03, 0x02, 0x01, 0xfe])),
        Asn1Error
      )
      // non-canonical padding bits
      assert.throws(
        () => readBitString(new Uint8Array([0x03, 0x02, 0x01, 0xff])),
        Asn1Error
      )
      // invalid unused bits > 7
      assert.throws(
        () => readBitString(new Uint8Array([0x03, 0x02, 0x08, 0x00])),
        Asn1Error
      )
      // constructed bit string (BER only)
      assert.throws(
        () =>
          readBitString(new Uint8Array([0x23, 0x04, 0x03, 0x02, 0x00, 0xaa])),
        Asn1Error
      )
      // non-canonical length
      assert.throws(
        () => readBitString(new Uint8Array([0x03, 0x81, 0x02, 0x00, 0xaa])),
        Asn1Error
      )
      // truncated
      assert.throws(
        () => readBitString(new Uint8Array([0x03, 0x05, 0x00, 0xaa])),
        Asn1Error
      )
      // wrong tag
      assert.throws(
        () => readBitString(new Uint8Array([0x04, 0x02, 0x00, 0xaa])),
        Asn1Error
      )
    })
  })

  describe('encodeOctetString / readOctetString', () => {
    it('encodes and reads DER octet strings', () => {
      assert.deepStrictEqual(
        encodeOctetString(new Uint8Array([])),
        new Uint8Array([0x04, 0x00])
      )
      assert.deepStrictEqual(
        readOctetString(new Uint8Array([0x04, 0x00])),
        new Uint8Array([])
      )

      const payload = new Uint8Array([0x01, 0x02, 0x03])
      const encoded = encodeOctetString(payload)
      assert.deepStrictEqual(
        encoded,
        new Uint8Array([0x04, 0x03, 0x01, 0x02, 0x03])
      )
      assert.deepStrictEqual(readOctetString(encoded), payload)

      const large = new Uint8Array(300).fill(0x42)
      assert.deepStrictEqual(readOctetString(encodeOctetString(large)), large)
    })

    it('rejects malformed and non-canonical octet strings', () => {
      // constructed octet string (BER only)
      assert.throws(
        () => readOctetString(new Uint8Array([0x24, 0x03, 0x04, 0x01, 0xaa])),
        Asn1Error
      )
      // non-canonical length
      assert.throws(
        () => readOctetString(new Uint8Array([0x04, 0x81, 0x01, 0xaa])),
        Asn1Error
      )
      // truncated
      assert.throws(
        () => readOctetString(new Uint8Array([0x04, 0x05, 0xaa])),
        Asn1Error
      )
      // wrong tag
      assert.throws(
        () => readOctetString(new Uint8Array([0x02, 0x01, 0x01])),
        Asn1Error
      )
    })
  })

  describe('sequences, into, skip, and readSequenceWith', () => {
    it('encodes, enters, skips, and reads sequences with heterogeneous readers', () => {
      const inner = encodeSequence([
        encodeInt(new Uint8Array([0x00])),
        encodeInt(new Uint8Array([0x80, 0x01])),
      ])
      const outer = encodeSequence([
        inner,
        encodeOctetString(new Uint8Array([])),
        encodeBitString(new Uint8Array([0xca, 0xfe])),
      ])

      const innerOffset = enterSequence(outer, 0)
      assert.strictEqual(innerOffset, 2)
      const afterInner = skipSequence(outer, innerOffset)
      assert.strictEqual(afterInner, innerOffset + inner.length)
      assert.deepStrictEqual(
        readOctetString(outer, afterInner),
        new Uint8Array([])
      )

      const [innerBytes, emptyOctets, bitBytes] = readSequenceWith(
        [readSequence, readOctetString, readBitString],
        outer
      )
      assert.deepStrictEqual(
        innerBytes,
        new Uint8Array([0x02, 0x01, 0x00, 0x02, 0x03, 0x00, 0x80, 0x01])
      )
      assert.deepStrictEqual(emptyOctets, new Uint8Array([]))
      assert.deepStrictEqual(bitBytes, new Uint8Array([0xca, 0xfe]))

      const [zero, num] = readSequenceWith([readInt, readInt], inner)
      assert.deepStrictEqual(zero, new Uint8Array([0x00]))
      assert.deepStrictEqual(num, new Uint8Array([0x80, 0x01]))
    })

    it('supports into and skip on canonical TLVs and rejects malformed DER', () => {
      const buf = encodeSequence([
        encodeInt(new Uint8Array([0x05])),
        encodeOctetString(new Uint8Array([0xaa, 0xbb])),
      ])
      assert.deepStrictEqual(into(buf, SEQUENCE_TAG, 0), {
        position: 2,
        length: 7,
      })
      assert.strictEqual(skip(buf, INT_TAG, 2), 5)
      assert.strictEqual(skip(buf, OCTET_STRING_TAG, 5), 9)

      // wrong tag
      assert.throws(() => into(buf, INT_TAG, 0), Asn1Error)
      // truncated content
      assert.throws(
        () =>
          into(new Uint8Array([0x30, 0x05, 0x02, 0x01, 0x01]), SEQUENCE_TAG, 0),
        Asn1Error
      )
      // indefinite length
      assert.throws(
        () =>
          into(
            new Uint8Array([0x30, 0x80, 0x02, 0x01, 0x01, 0x00, 0x00]),
            SEQUENCE_TAG,
            0
          ),
        Asn1Error
      )
      // non-canonical length
      assert.throws(
        () =>
          into(
            new Uint8Array([0x30, 0x81, 0x03, 0x02, 0x01, 0x01]),
            SEQUENCE_TAG,
            0
          ),
        Asn1Error
      )
      // out-of-bounds offset
      assert.throws(() => into(buf, SEQUENCE_TAG, buf.length), Asn1Error)
      assert.throws(() => into(buf, SEQUENCE_TAG, -1), Asn1Error)

      // strict DER checks on readSequence / enterSequence / skipSequence
      // primitive SEQUENCE (0x10 instead of constructed 0x30)
      assert.throws(() => readSequence(new Uint8Array([0x10, 0x00])), Asn1Error)
      // malformed child inside SEQUENCE
      assert.throws(
        () => readSequence(new Uint8Array([0x30, 0x03, 0x02, 0x05, 0x01])),
        Asn1Error
      )
      assert.throws(
        () => enterSequence(new Uint8Array([0x30, 0x81, 0x00])),
        Asn1Error
      )
      assert.throws(
        () => skipSequence(new Uint8Array([0x30, 0x80, 0x00, 0x00])),
        Asn1Error
      )
    })

    it('normalizes Uint8Array subclasses (e.g. Buffer) to plain Uint8Array views', () => {
      class SubU8 extends Uint8Array {}

      const intBytes = encodeInt(new Uint8Array([0x80, 0x01]))
      const bitBytes = encodeBitString(new Uint8Array([0xca, 0xfe]))
      const octetBytes = encodeOctetString(new Uint8Array([0x01, 0x02]))
      const seqBytes = encodeSequence([intBytes, bitBytes, octetBytes])

      /** @type {Array<(bytes: Uint8Array) => Uint8Array>} */
      const wrappers = [(bytes) => new SubU8(bytes)]
      if (typeof globalThis.Buffer === 'function') {
        wrappers.push((bytes) => globalThis.Buffer.from(bytes))
      }

      for (const wrap of wrappers) {
        const readIntRes = readInt(wrap(intBytes))
        assert.strictEqual(readIntRes.constructor, Uint8Array)
        assert.deepStrictEqual(readIntRes, new Uint8Array([0x80, 0x01]))

        const readBitRes = readBitString(wrap(bitBytes))
        assert.strictEqual(readBitRes.constructor, Uint8Array)
        assert.deepStrictEqual(readBitRes, new Uint8Array([0xca, 0xfe]))

        const readOctetRes = readOctetString(wrap(octetBytes))
        assert.strictEqual(readOctetRes.constructor, Uint8Array)
        assert.deepStrictEqual(readOctetRes, new Uint8Array([0x01, 0x02]))

        const readSeqRes = readSequence(wrap(seqBytes))
        assert.strictEqual(readSeqRes.constructor, Uint8Array)
        assert.strictEqual(readSeqRes.byteLength, seqBytes.byteLength - 2)

        const [i, b, o] = readSequenceWith(
          [readInt, readBitString, readOctetString],
          wrap(seqBytes)
        )
        assert.strictEqual(i.constructor, Uint8Array)
        assert.strictEqual(b.constructor, Uint8Array)
        assert.strictEqual(o.constructor, Uint8Array)
        assert.deepStrictEqual(i, new Uint8Array([0x80, 0x01]))
        assert.deepStrictEqual(b, new Uint8Array([0xca, 0xfe]))
        assert.deepStrictEqual(o, new Uint8Array([0x01, 0x02]))
      }
    })
  })
})
