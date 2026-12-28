import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { crc32 as nodeCrc32 } from 'node:zlib'
import { crc32 } from '../src/crc32.js'

describe('CRC-32 cross-check against Node.js zlib.crc32', () => {
  it('matches node:zlib crc32 across lengths 0..4096 and init chaining', () => {
    const buf = new Uint8Array(4096)
    for (let i = 0; i < buf.length; i++) buf[i] = (i * 97 + 13) & 0xff

    for (let len = 0; len <= 512; len++) {
      const slice = buf.subarray(0, len)
      assert.strictEqual(crc32(slice), nodeCrc32(slice))
    }
    for (const len of [1000, 1024, 2047, 2048, 2049, 4095, 4096]) {
      const slice = buf.subarray(0, len)
      assert.strictEqual(crc32(slice), nodeCrc32(slice))
    }

    const a = buf.subarray(0, 777)
    const b = buf.subarray(777, 3333)
    assert.strictEqual(crc32(b, crc32(a)), nodeCrc32(b, nodeCrc32(a)))
  })
})
