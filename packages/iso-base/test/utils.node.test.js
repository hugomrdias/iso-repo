import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import vm from 'node:vm'
import { isUint8Array } from '../src/utils.js'

describe('utils (node)', () => {
  it('isUint8Array detects cross-realm Uint8Array and Buffer subclasses', () => {
    const crossU8 = vm.runInNewContext('new Uint8Array([1, 2, 3])')
    assert.equal(crossU8 instanceof Uint8Array, false)
    assert.equal(isUint8Array(crossU8), true)

    const crossBufSubclass = vm.runInNewContext(
      'class Buffer extends Uint8Array {}; new Buffer([1, 2, 3])'
    )
    assert.equal(crossBufSubclass instanceof Uint8Array, false)
    assert.equal(crossBufSubclass.constructor.name, 'Buffer')
    assert.equal(isUint8Array(crossBufSubclass), true)

    assert.equal(
      isUint8Array(vm.runInNewContext('new Uint16Array([1, 2])')),
      false
    )
  })
})
