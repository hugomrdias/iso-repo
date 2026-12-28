import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  Crc32,
  Crc32c,
  crc32,
  crc32Combine,
  crc32c,
  crc32cCombine,
} from '../src/crc32.js'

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

describe('CRC-32 (IEEE 802.3) & CRC-32C (Castagnoli)', () => {
  it('matches standard check values', () => {
    assert.strictEqual(crc32(''), 0x00000000)
    assert.strictEqual(crc32(new Uint8Array(0)), 0x00000000)
    assert.strictEqual(crc32('123456789'), 0xcbf43926)
    assert.strictEqual(
      crc32('The quick brown fox jumps over the lazy dog'),
      0x414fa339
    )

    assert.strictEqual(crc32c(''), 0x00000000)
    assert.strictEqual(crc32c(new Uint8Array(0)), 0x00000000)
    assert.strictEqual(crc32c('123456789'), 0xe3069283)
    assert.strictEqual(
      crc32c('The quick brown fox jumps over the lazy dog'),
      0x22620404
    )
  })

  it('matches official RFC 3720 Appendix B.4 CRC-32C vectors', () => {
    assert.strictEqual(crc32c(new Uint8Array(32).fill(0x00)), 0x8a9136aa)
    assert.strictEqual(crc32c(new Uint8Array(32).fill(0xff)), 0x62a8ab43)

    const inc = new Uint8Array(32)
    const dec = new Uint8Array(32)
    for (let i = 0; i < 32; i++) {
      inc[i] = i
      dec[i] = 31 - i
    }
    assert.strictEqual(crc32c(inc), 0x46dd794e)
    assert.strictEqual(crc32c(dec), 0x113fdb5c)

    // 48-byte iSCSI Read Command PDU from RFC 3720 B.4
    const pdu = fromHex(
      '01 c0 00 00 00 00 00 00 00 00 00 00 00 00 00 00' +
        '14 00 00 00 00 00 04 00 00 00 00 14 00 00 00 18' +
        '28 00 00 00 00 00 00 00 02 00 00 00 00 00 00 00'
    )
    assert.strictEqual(crc32c(pdu), 0xd9963a56)
  })

  it('matches bit-by-bit reference across slicing-by-8 boundaries (0..128 bytes)', () => {
    /**
     * @param {Uint8Array} bytes
     * @param {number} poly
     */
    const bitRef = (bytes, poly) => {
      let c = 0xffffffff
      for (let i = 0; i < bytes.length; i++) {
        c ^= bytes[i]
        for (let b = 0; b < 8; b++) {
          c = c & 1 ? poly ^ (c >>> 1) : c >>> 1
        }
      }
      return ~c >>> 0
    }

    for (let len = 0; len <= 128; len++) {
      const buf = new Uint8Array(len)
      for (let i = 0; i < len; i++) buf[i] = (i * 53 + len) & 0xff
      assert.strictEqual(crc32(buf), bitRef(buf, 0xedb88320))
      assert.strictEqual(crc32c(buf), bitRef(buf, 0x82f63b78))
    }
  })

  it('supports init chaining, streaming, and GF(2) combine', () => {
    const data = new Uint8Array(4099)
    for (let i = 0; i < data.length; i++) data[i] = (i * 131 + 7) & 0xff

    const fullIeee = crc32(data)
    const fullCast = crc32c(data)

    for (const split of [0, 1, 7, 8, 9, 63, 64, 513, 2048, 4098, 4099]) {
      const a = data.subarray(0, split)
      const b = data.subarray(split)

      // Functional init chaining
      assert.strictEqual(crc32(b, crc32(a)), fullIeee)
      assert.strictEqual(crc32c(b, crc32c(a)), fullCast)

      // Streaming class
      const sIeee = new Crc32().update(a).update(b)
      assert.strictEqual(sIeee.digest(), fullIeee)
      assert.strictEqual(
        sIeee.digestHex(),
        fullIeee.toString(16).padStart(8, '0')
      )

      const sCast = new Crc32c().update(a).update(b)
      assert.strictEqual(sCast.digest(), fullCast)
      assert.strictEqual(
        sCast.digestHex(),
        fullCast.toString(16).padStart(8, '0')
      )

      // GF(2) combine
      assert.strictEqual(crc32Combine(crc32(a), crc32(b), b.length), fullIeee)
      assert.strictEqual(
        crc32cCombine(crc32c(a), crc32c(b), b.length),
        fullCast
      )
    }

    // Reset reuse
    const hasher = new Crc32().update('abc')
    hasher.reset().update('123456789')
    assert.strictEqual(hasher.digest(), 0xcbf43926)
  })
})
