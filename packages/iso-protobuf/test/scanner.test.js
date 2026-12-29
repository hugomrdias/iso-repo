import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { f, message, ProtobufError } from '../src/index.js'
import {
  DelimitedScanner,
  readDelimited,
  readDelimitedSync,
  scanFrameBoundary,
  validateWire,
  writeDelimited,
} from '../src/scanner.js'

/**
 * Concatenate an array of Uint8Arrays.
 *
 * @param {Uint8Array[]} parts
 * @returns {Uint8Array}
 */
function concat(parts) {
  let total = 0
  for (const p of parts) total += p.length
  const out = new Uint8Array(total)
  let off = 0
  for (const p of parts) {
    out.set(p, off)
    off += p.length
  }
  return out
}

describe('iso-protobuf/scanner', () => {
  const Item = message({
    id: f.uint32(1),
    text: f.string(2),
    payload: f.bytes(3),
  })

  const frames = [
    Item.encode({ id: 1, text: 'hello' }),
    new Uint8Array(0), // valid zero-length empty protobuf message
    Item.encode({
      id: 2,
      text: 'medium-frame',
      payload: new Uint8Array(300).fill(0x5a),
    }),
    Item.encode({
      id: 3,
      text: 'large-frame',
      payload: new Uint8Array(20_000).fill(0x3c),
    }),
  ]
  const streamBytes = concat(frames.map((fr) => writeDelimited(fr)))

  it('scans single-chunk, 1-byte-chunked, and arbitrary-chunked streams identically', () => {
    // 1. All at once
    const scannerAll = new DelimitedScanner()
    const gotAll = scannerAll.update(streamBytes)
    scannerAll.finish()
    assert.equal(gotAll.length, frames.length)
    assert.equal(scannerAll.frameCount, frames.length)
    assert.equal(scannerAll.totalBytes, streamBytes.length)
    assert.equal(scannerAll.pending, false)
    for (let i = 0; i < frames.length; i++) {
      assert.deepEqual(gotAll[i], frames[i])
    }

    // 2. 1-byte chunks (splits every multi-byte varint and payload)
    const scanner1 = new DelimitedScanner({ validateWire: true })
    /** @type {Uint8Array[]} */
    const got1 = []
    for (let i = 0; i < streamBytes.length; i++) {
      const emitted = scanner1.update(streamBytes.subarray(i, i + 1))
      got1.push(...emitted)
    }
    scanner1.finish()
    assert.equal(got1.length, frames.length)
    for (let i = 0; i < frames.length; i++) {
      assert.deepEqual(got1[i], frames[i])
    }

    // 3. Odd prime chunk size (17 bytes)
    const chunks17 = []
    for (let i = 0; i < streamBytes.length; i += 17) {
      chunks17.push(streamBytes.subarray(i, i + 17))
    }
    const got17 = [...readDelimitedSync(chunks17, { validateWire: true })]
    assert.equal(got17.length, frames.length)
    for (let i = 0; i < frames.length; i++) {
      assert.deepEqual(got17[i], frames[i])
    }
  })

  it('streams frames over AsyncIterable and Web ReadableStream via readDelimited', async () => {
    async function* asyncChunks() {
      for (let i = 0; i < streamBytes.length; i += 257) {
        await Promise.resolve()
        yield streamBytes.subarray(i, i + 257)
      }
    }

    const fromAsync = []
    for await (const frame of readDelimited(asyncChunks(), {
      validateWire: true,
    })) {
      fromAsync.push(frame)
    }
    assert.equal(fromAsync.length, frames.length)
    assert.deepEqual(Item.decode(fromAsync[0]), {
      id: 1,
      text: 'hello',
      payload: new Uint8Array(0),
    })
    assert.equal(fromAsync[1].length, 0)
    assert.equal(Item.decode(fromAsync[3]).id, 3)

    // Web ReadableStream
    const readable = new ReadableStream({
      start(controller) {
        controller.enqueue(streamBytes.subarray(0, 10))
        controller.enqueue(streamBytes.subarray(10, 500))
        controller.enqueue(streamBytes.subarray(500))
        controller.close()
      },
    })
    const fromReadable = []
    for await (const frame of readDelimited(readable)) {
      fromReadable.push(frame)
    }
    assert.equal(fromReadable.length, frames.length)
    for (let i = 0; i < frames.length; i++) {
      assert.deepEqual(fromReadable[i], frames[i])
    }

    // Early break cancels the underlying ReadableStream
    let cancelledOnBreak = false
    const cancelableStream = new ReadableStream({
      start(controller) {
        controller.enqueue(writeDelimited(frames[0]))
        controller.enqueue(writeDelimited(frames[2]))
      },
      cancel() {
        cancelledOnBreak = true
      },
    })
    for await (const frame of readDelimited(cancelableStream)) {
      assert.deepEqual(frame, frames[0])
      break
    }
    assert.equal(cancelledOnBreak, true)

    // Scanner error cancels the underlying ReadableStream
    let cancelledOnError = false
    const badStream = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array([0xff, 0xff, 0xff, 0xff, 0x0f]))
      },
      cancel() {
        cancelledOnError = true
      },
    })
    await assert.rejects(async () => {
      for await (const _ of readDelimited(badStream, { maxFrameBytes: 16 })) {
        // should throw before yielding
      }
    })
    assert.equal(cancelledOnError, true)
  })

  it('supports scanFrameBoundary, copyFrames, and reset()', () => {
    let off = 0
    let idx = 0
    while (off < streamBytes.length) {
      const b = scanFrameBoundary(streamBytes, off)
      assert.ok(b !== undefined)
      assert.deepEqual(
        streamBytes.subarray(b.offset, b.nextOffset),
        frames[idx++]
      )
      off = b.nextOffset
    }
    assert.equal(idx, frames.length)
    // Incomplete frame returns undefined
    assert.equal(
      scanFrameBoundary(streamBytes.subarray(0, streamBytes.length - 1), 0)
        ?.nextOffset,
      writeDelimited(frames[0]).length
    )
    assert.equal(scanFrameBoundary(new Uint8Array([0x80]), 0), undefined)

    // Zero-copy vs copyFrames
    const src = writeDelimited(frames[0])
    const sZero = new DelimitedScanner({ copyFrames: false })
    const [zFrame] = sZero.update(src)
    assert.equal(zFrame.buffer, src.buffer)

    const sCopy = new DelimitedScanner({ copyFrames: true })
    const [cFrame] = sCopy.update(src)
    assert.notEqual(cFrame.buffer, src.buffer)
    sCopy.reset()
    assert.equal(sCopy.frameCount, 0)
    assert.equal(sCopy.totalBytes, 0)
    assert.equal(sCopy.pending, false)
  })

  it('rejects truncated trailing varint or payload on finish()', () => {
    // Truncated varint
    const s1 = new DelimitedScanner()
    assert.deepEqual(s1.update(new Uint8Array([0x80])), [])
    assert.equal(s1.pending, true)
    assert.throws(
      () => s1.finish(),
      (err) =>
        err instanceof ProtobufError && err.code === 'ERR_PROTOBUF_TRUNCATED'
    )

    // Truncated payload
    const s2 = new DelimitedScanner()
    assert.deepEqual(s2.update(new Uint8Array([0x05, 0x08, 0x01])), [])
    assert.equal(s2.pending, true)
    assert.throws(
      () => s2.finish(),
      (err) =>
        err instanceof ProtobufError && err.code === 'ERR_PROTOBUF_TRUNCATED'
    )
  })

  it('yields earlier valid frames in the same chunk before throwing on a bad later frame', async () => {
    const good = writeDelimited(frames[0])
    // Second frame has an overflowing length varint (> maxFrameBytes)
    const combined = concat([
      good,
      new Uint8Array([0xff, 0xff, 0xff, 0xff, 0x0f]),
    ])

    /** @type {Uint8Array[]} */
    const syncYielded = []
    assert.throws(
      () => {
        for (const frame of readDelimitedSync(combined, {
          maxFrameBytes: 1024,
        })) {
          syncYielded.push(frame)
        }
      },
      (err) =>
        err instanceof ProtobufError && err.code === 'ERR_PROTOBUF_MAX_BYTES'
    )
    assert.equal(syncYielded.length, 1)
    assert.deepEqual(syncYielded[0], frames[0])

    /** @type {Uint8Array[]} */
    const asyncYielded = []
    await assert.rejects(
      async () => {
        for await (const frame of readDelimited(combined, {
          maxFrameBytes: 1024,
        })) {
          asyncYielded.push(frame)
        }
      },
      (err) =>
        err instanceof ProtobufError && err.code === 'ERR_PROTOBUF_MAX_BYTES'
    )
    assert.equal(asyncYielded.length, 1)
    assert.deepEqual(asyncYielded[0], frames[0])

    // Direct DelimitedScanner.scan(chunk) yields incrementally too
    const scanner = new DelimitedScanner({ maxFrameBytes: 1024 })
    /** @type {Uint8Array[]} */
    const scanYielded = []
    assert.throws(
      () => {
        for (const frame of scanner.scan(combined)) {
          scanYielded.push(frame)
        }
      },
      (err) =>
        err instanceof ProtobufError && err.code === 'ERR_PROTOBUF_MAX_BYTES'
    )
    assert.equal(scanYielded.length, 1)
    assert.deepEqual(scanYielded[0], frames[0])
  })

  it('validates wire structure with validateWire()', () => {
    validateWire(frames[0])
    validateWire(new Uint8Array(0))
    // Invalid field 0
    assert.throws(
      () => validateWire(new Uint8Array([0x00, 0x01])),
      (err) =>
        err instanceof ProtobufError && err.code === 'ERR_PROTOBUF_INVALID_TAG'
    )
    // Invalid wire type 6
    assert.throws(
      () => validateWire(new Uint8Array([0x0e])),
      (err) =>
        err instanceof ProtobufError &&
        err.code === 'ERR_PROTOBUF_INVALID_WIRE_TYPE'
    )
  })
})
