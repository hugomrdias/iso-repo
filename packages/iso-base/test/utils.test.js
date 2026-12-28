import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  assertString,
  assertUint8Array,
  concat,
  equals,
  getObjectType,
  isArrayBuffer,
  isBufferSource,
  isObjectOfType,
  isTypedArray,
  isUint8Array,
  u8,
} from '../src/utils.js'

describe('utils', () => {
  describe('equals', () => {
    it('handles identical references and different lengths', () => {
      const a = new Uint8Array([1, 2, 3])
      assert.equal(equals(a, a), true)
      assert.equal(equals(a, new Uint8Array([1, 2])), false)
    })

    it('compares small arrays (<128B)', () => {
      const a = new Uint8Array([1, 2, 3, 4])
      const b = new Uint8Array([1, 2, 3, 4])
      const c = new Uint8Array([1, 2, 3, 5])
      assert.equal(equals(a, b), true)
      assert.equal(equals(a, c), false)
    })

    it('compares large aligned and unaligned arrays (>=128B) including tail bytes', () => {
      const len = 259 // non-multiple of 4
      const a = new Uint8Array(len)
      for (let i = 0; i < len; i++) a[i] = i & 0xff
      const b = new Uint8Array(a)
      assert.equal(equals(a, b), true)

      // Difference in 32-bit word region
      b[100] ^= 1
      assert.equal(equals(a, b), false)
      b[100] ^= 1

      // Difference in tail byte region
      b[len - 1] ^= 1
      assert.equal(equals(a, b), false)

      // Unaligned byteOffset
      const raw = new ArrayBuffer(len + 1)
      const unaligned = new Uint8Array(raw, 1, len)
      unaligned.set(a)
      assert.equal(equals(a, unaligned), true)
      unaligned[len - 1] ^= 1
      assert.equal(equals(a, unaligned), false)
    })
  })

  describe('concat', () => {
    it('concatenates arrays with and without explicit length', () => {
      const a = new Uint8Array([1, 2])
      const b = new Uint8Array([3, 4, 5])
      assert.deepStrictEqual(concat([a, b]), new Uint8Array([1, 2, 3, 4, 5]))
      assert.deepStrictEqual(concat([a, b], 5), new Uint8Array([1, 2, 3, 4, 5]))
      assert.deepStrictEqual(concat([]), new Uint8Array(0))
    })
  })

  describe('u8', () => {
    it('returns plain Uint8Array directly and wraps other views/buffers', () => {
      const arr = new Uint8Array([1, 2, 3])
      assert.equal(u8(arr), arr)

      const ab = new ArrayBuffer(4)
      const u16 = new Uint16Array(ab)
      u16[0] = 0x0201
      const view = u8(u16)
      assert.equal(view.constructor, Uint8Array)
      assert.equal(view.byteLength, 4)

      const fromAb = u8(ab)
      assert.equal(fromAb.constructor, Uint8Array)
      assert.equal(fromAb.byteLength, 4)
    })

    it('normalizes Node Buffer to plain Uint8Array', {
      skip: !globalThis.Buffer,
    }, () => {
      const b = Buffer.from([1, 2, 3])
      const res = u8(b)
      assert.equal(res.constructor, Uint8Array)
      assert.deepStrictEqual(res, new Uint8Array([1, 2, 3]))
    })
  })

  describe('type guards', () => {
    it('isTypedArray, isArrayBuffer, isBufferSource, isUint8Array', () => {
      const bytes = new Uint8Array([1])
      const ab = bytes.buffer
      const dv = new DataView(ab)

      assert.equal(isTypedArray(bytes), true)
      assert.equal(isTypedArray(new Int32Array(2)), true)
      assert.equal(isTypedArray(dv), false)
      assert.equal(isTypedArray(ab), false)
      assert.equal(isTypedArray('str'), false)

      assert.equal(isArrayBuffer(ab), true)
      assert.equal(isArrayBuffer(bytes), false)
      assert.equal(isArrayBuffer(null), false)

      assert.equal(isBufferSource(bytes), true)
      assert.equal(isBufferSource(ab), true)
      assert.equal(isBufferSource('str'), false)

      assert.equal(isUint8Array(bytes), true)
      assert.equal(isUint8Array('str'), false)
      assert.equal(isUint8Array(null), false)
    })

    it('getObjectType, isObjectOfType, assertions', () => {
      assert.equal(getObjectType(new Map()), 'Map')
      assert.equal(getObjectType(new Uint8Array(1)), 'Uint8Array')
      assert.equal(isObjectOfType('Map')(new Map()), true)
      assert.equal(isObjectOfType('Map')(new Set()), false)

      assert.doesNotThrow(() => assertUint8Array(new Uint8Array(1)))
      assert.throws(() => assertUint8Array('nope'), TypeError)
      assert.equal(assertString('label', 'ok'), true)
      assert.throws(() => assertString('label', 123), TypeError)
    })
  })
})
