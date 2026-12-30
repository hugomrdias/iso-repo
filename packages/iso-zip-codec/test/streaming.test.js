import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  createZipStream,
  openZip,
  readZipStream,
  streamZip,
  unzip,
  ZipError,
  ZipWriter,
  zip,
} from '../src/index.js'

const enc = new TextEncoder()
const dec = new TextDecoder()

/** @param {ReadableStream<Uint8Array>} stream */
async function collect(stream) {
  const reader = stream.getReader()
  /** @type {Uint8Array[]} */
  const chunks = []
  let total = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      chunks.push(value)
      total += value.byteLength
    }
  } finally {
    reader.releaseLock()
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const c of chunks) {
    out.set(c, offset)
    offset += c.byteLength
  }
  return out
}

/**
 * Split a `Uint8Array` into a `ReadableStream` of tiny `chunkSize`-byte chunks.
 *
 * @param {Uint8Array} bytes
 * @param {number} chunkSize
 */
function chunkedStream(bytes, chunkSize) {
  let pos = 0
  return new ReadableStream({
    pull(controller) {
      if (pos >= bytes.byteLength) {
        controller.close()
        return
      }
      const next = bytes.subarray(
        pos,
        Math.min(pos + chunkSize, bytes.byteLength)
      )
      pos += next.byteLength
      controller.enqueue(next)
    },
  })
}

describe('iso-zip-codec streaming (writer & reader)', () => {
  it('streams entries with ReadableStream, AsyncIterable, Iterable, and Blob inputs (bit-3 DD)', async () => {
    async function* asyncChunks() {
      yield enc.encode('async-')
      await Promise.resolve()
      yield enc.encode('chunk-2')
    }

    const stream = streamZip([
      {
        name: 'stream-deflate.txt',
        data: chunkedStream(
          enc.encode('hello from ReadableStream!'.repeat(50)),
          17
        ),
        method: 'deflate',
      },
      {
        name: 'stream-store.txt',
        data: asyncChunks(),
        method: 'store',
      },
      {
        name: 'sync-iter.txt',
        data: [enc.encode('one-'), enc.encode('two')],
        method: 'deflate',
      },
      {
        name: 'blob.txt',
        data: new Blob(['from blob payload']),
        method: 'deflate',
      },
      {
        name: 'known.txt',
        data: 'known upfront',
      },
    ])

    const archiveBytes = await collect(stream)
    const archive = await openZip(archiveBytes)

    // Streaming entries set bit 3 (0x0008); known-size entries do not
    assert.equal(
      (archive.get('stream-deflate.txt')?.flags ?? 0) & 0x0008,
      0x0008
    )
    assert.equal((archive.get('stream-store.txt')?.flags ?? 0) & 0x0008, 0x0008)
    assert.equal((archive.get('known.txt')?.flags ?? 0) & 0x0008, 0)

    const out = await unzip(archiveBytes)
    assert.equal(
      dec.decode(out['stream-deflate.txt']),
      'hello from ReadableStream!'.repeat(50)
    )
    assert.equal(dec.decode(out['stream-store.txt']), 'async-chunk-2')
    assert.equal(dec.decode(out['sync-iter.txt']), 'one-two')
    assert.equal(dec.decode(out['blob.txt']), 'from blob payload')
    assert.equal(dec.decode(out['known.txt']), 'known upfront')
  })

  it('supports createZipStream via pipeThrough and incremental ZipWriter', async () => {
    /** @type {ReadableStream<import('../src/types.js').ZipInputEntry>} */
    const entryStream = new ReadableStream({
      start(controller) {
        controller.enqueue({ name: 'first.txt', data: '111' })
        controller.enqueue({
          name: 'second.txt',
          data: chunkedStream(enc.encode('222222'), 2),
        })
        controller.close()
      },
    })

    const pipedBytes = await collect(entryStream.pipeThrough(createZipStream()))
    const pipedOut = await unzip(pipedBytes)
    assert.equal(dec.decode(pipedOut['first.txt']), '111')
    assert.equal(dec.decode(pipedOut['second.txt']), '222222')

    const writer = new ZipWriter({ comment: 'incremental' })
    const bytesPromise = collect(writer.readable)
    await writer.add({ name: 'a.txt', data: 'alpha' })
    await writer.add({ name: 'b.txt', data: 'beta', method: 'store' })
    await writer.close()

    const writerBytes = await bytesPromise
    const archive = await openZip(writerBytes)
    assert.equal(archive.comment, 'incremental')
    assert.equal(await archive.get('a.txt')?.text(), 'alpha')
    assert.equal(await archive.get('b.txt')?.text(), 'beta')

    // Adding after close rejects with ERR_ZIP_INVALID_STATE
    await assert.rejects(
      () => writer.add({ name: 'c.txt', data: 'gamma' }),
      (err) => ZipError.is(err) && err.code === 'ERR_ZIP_INVALID_STATE'
    )
  })

  it('enforces pull-based backpressure and propagates cancellation cleanly', async () => {
    let chunksProduced = 0
    let inputCanceled = false
    const totalChunks = 40

    const slowProducer = new ReadableStream({
      pull(controller) {
        if (chunksProduced >= totalChunks) {
          controller.close()
          return
        }
        chunksProduced++
        controller.enqueue(
          new Uint8Array(16 * 1024).fill(chunksProduced & 0xff)
        )
      },
      cancel() {
        inputCanceled = true
      },
    })

    const zipStream = streamZip([
      { name: 'big.bin', data: slowProducer, method: 'store' },
    ])
    const reader = zipStream.getReader()

    // Read only 2 output chunks — producer must NOT have eagerly produced all 40 chunks!
    const r1 = await reader.read()
    assert.equal(r1.done, false)
    const r2 = await reader.read()
    assert.equal(r2.done, false)
    assert.ok(
      chunksProduced < 10,
      `Expected backpressure to pause producer, but produced ${chunksProduced} chunks`
    )

    // Cancel downstream consumer -> upstream producer must be canceled cleanly
    await reader.cancel('consumer done')
    // Yield microtasks so cancel propagates
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(inputCanceled, true)
  })

  it('reads forward-only streams via readZipStream in O(chunk) memory across tiny chunk boundaries', async () => {
    const archiveBytes = await zip([
      { name: 'dir/', isDirectory: true },
      { name: 'skip-me.txt', data: 'will be auto-drained'.repeat(100) },
      { name: 'read-store.txt', data: 'stored content', method: 'store' },
      {
        name: 'read-deflate.txt',
        data: 'deflated content '.repeat(200),
        method: 'deflate',
      },
      { name: 'empty.txt', data: '' },
    ])

    // Feed archive in tiny 7-byte chunks crossing every header/payload boundary!
    /** @type {Record<string, string>} */
    const results = {}
    for await (const entry of readZipStream(chunkedStream(archiveBytes, 7))) {
      if (entry.name === 'skip-me.txt') {
        // Intentionally don't read -> readZipStream must auto-drain
        continue
      }
      if (entry.name === 'read-deflate.txt') {
        results[entry.name] = dec.decode(await collect(entry.stream()))
      } else {
        results[entry.name] = await entry.text()
      }
    }

    assert.equal(results['dir/'], '')
    assert.equal(results['skip-me.txt'], undefined)
    assert.equal(results['read-store.txt'], 'stored content')
    assert.equal(results['read-deflate.txt'], 'deflated content '.repeat(200))
    assert.equal(results['empty.txt'], '')

    // Empty archive yields 0 entries
    const emptyBytes = await zip([])
    let count = 0
    for await (const _e of readZipStream(chunkedStream(emptyBytes, 5))) {
      count++
    }
    assert.equal(count, 0)
  })

  it('fails fast in readZipStream on bit-3 data descriptor entries', async () => {
    const streamingZip = await collect(
      streamZip([
        {
          name: 'streamed.txt',
          data: chunkedStream(enc.encode('unknown length'), 4),
          method: 'deflate',
        },
      ])
    )

    await assert.rejects(
      async () => {
        for await (const entry of readZipStream(streamingZip)) {
          await entry.bytes()
        }
      },
      (err) =>
        ZipError.is(err) && err.code === 'ERR_ZIP_UNSUPPORTED_STREAM_DESCRIPTOR'
    )
  })

  it('enforces single-read state and AbortSignal on read/write', async () => {
    const archiveBytes = await zip([
      { name: 'a.txt', data: 'hello' },
      { name: 'b.txt', data: 'world' },
    ])

    // Reading an entry twice in readZipStream throws ERR_ZIP_INVALID_STATE
    await assert.rejects(
      async () => {
        for await (const entry of readZipStream(archiveBytes)) {
          await entry.text()
          await entry.text()
        }
      },
      (err) => ZipError.is(err) && err.code === 'ERR_ZIP_INVALID_STATE'
    )

    // Pre-aborted signal rejects with ERR_ZIP_ABORTED
    const ac = new AbortController()
    ac.abort('stop')
    await assert.rejects(
      () => openZip(archiveBytes, { signal: ac.signal }),
      (err) => ZipError.is(err) && err.code === 'ERR_ZIP_ABORTED'
    )
    await assert.rejects(
      () => zip([{ name: 'a.txt', data: 'x' }], { signal: ac.signal }),
      (err) => ZipError.is(err) && err.code === 'ERR_ZIP_ABORTED'
    )
  })

  it('releases input ReadableStream locks, aborts stalled streams mid-flight, and handles reused scratch buffers & serialized cancel+drain', async () => {
    // 1. Input ReadableStream lock is released on normal EOF
    const inputStream = chunkedStream(enc.encode('lock-release-check'), 5)
    const zBytes = await zip([
      { name: 'locked.txt', data: inputStream, method: 'deflate' },
    ])
    assert.equal(inputStream.locked, false)
    assert.equal(
      await (await openZip(zBytes)).get('locked.txt')?.text(),
      'lock-release-check'
    )

    // 2. AbortSignal immediately interrupts a stalled ReadableStream in ZipWriter & cancels it
    let stalledCanceled = false
    let pulls = 0
    const stalledInput = new ReadableStream({
      pull(controller) {
        pulls++
        if (pulls === 1) {
          controller.enqueue(enc.encode('first'))
        }
        // Second pull intentionally never enqueues or closes
      },
      cancel() {
        stalledCanceled = true
      },
    })
    const writeAc = new AbortController()
    const stalledZip = streamZip(
      [{ name: 'stall.txt', data: stalledInput, method: 'store' }],
      { signal: writeAc.signal }
    )
    const sReader = stalledZip.getReader()
    const firstOut = await sReader.read()
    assert.equal(firstOut.done, false)
    writeAc.abort('cancel-stalled')
    await assert.rejects(
      async () => {
        while (!(await sReader.read()).done) {
          // drain until abort
        }
      },
      (err) => ZipError.is(err) && err.code === 'ERR_ZIP_ABORTED'
    )
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(stalledCanceled, true)
    assert.equal(stalledInput.locked, false)

    // 3. AbortSignal interrupts a stalled readZipStream and releases source lock
    let readSourceCanceled = false
    const stalledArchive = new ReadableStream({
      pull(controller) {
        // Emit nothing after first pull; wait forever
        if (controller.desiredSize === 999) controller.close()
      },
      cancel() {
        readSourceCanceled = true
      },
    })
    const readAc = new AbortController()
    setTimeout(() => readAc.abort('stop-read'), 15)
    await assert.rejects(
      async () => {
        for await (const _e of readZipStream(stalledArchive, {
          signal: readAc.signal,
        })) {
          // unreachable
        }
      },
      (err) => ZipError.is(err) && err.code === 'ERR_ZIP_ABORTED'
    )
    assert.equal(readSourceCanceled, true)
    assert.equal(stalledArchive.locked, false)

    // 4. Reused scratch buffer in readZipStream does not corrupt headers or payloads
    const multiBytes = await zip([
      { name: 'one.txt', data: 'first-entry-content', method: 'store' },
      {
        name: 'two.txt',
        data: 'second-entry-deflated-'.repeat(20),
        method: 'deflate',
      },
    ])
    const scratch = new Uint8Array(32)
    async function* reusedScratchChunks() {
      for (
        let pos = 0;
        pos < multiBytes.byteLength;
        pos += scratch.byteLength
      ) {
        const n = Math.min(scratch.byteLength, multiBytes.byteLength - pos)
        scratch.fill(0xee)
        scratch.set(multiBytes.subarray(pos, pos + n), 0)
        await Promise.resolve()
        yield scratch.subarray(0, n)
      }
    }
    /** @type {Record<string, string>} */
    const fromScratch = {}
    for await (const entry of readZipStream(reusedScratchChunks())) {
      fromScratch[entry.name] = await entry.text()
    }
    assert.equal(fromScratch['one.txt'], 'first-entry-content')
    assert.equal(fromScratch['two.txt'], 'second-entry-deflated-'.repeat(20))

    // 5. Serialized cancel + drain in readZipStream keeps the next entry aligned
    const slowArchive = await zip([
      {
        name: 'first.bin',
        data: new Uint8Array(128 * 1024).fill(0x41),
        method: 'store',
      },
      { name: 'second.txt', data: 'aligned-after-cancel', method: 'store' },
    ])
    let sPos = 0
    const slowSource = new ReadableStream({
      async pull(controller) {
        if (sPos >= slowArchive.byteLength) {
          controller.close()
          return
        }
        await new Promise((r) => setTimeout(r, 1))
        const end = Math.min(sPos + 16 * 1024, slowArchive.byteLength)
        controller.enqueue(slowArchive.subarray(sPos, end))
        sPos = end
      },
    })
    let secondText = ''
    for await (const entry of readZipStream(slowSource)) {
      if (entry.name === 'first.bin') {
        const er = entry.stream().getReader()
        const firstChunk = await er.read()
        assert.equal(firstChunk.done, false)
        await er.cancel('skip-rest')
      } else if (entry.name === 'second.txt') {
        secondText = await entry.text()
      }
    }
    assert.equal(secondText, 'aligned-after-cancel')

    // 6. createZipStream().writable.abort() aborts even during a stalled write()
    let stalledStreamCanceled = false
    const stalledEntryData = new ReadableStream({
      pull(controller) {
        if (controller.desiredSize === 999) controller.close()
      },
      cancel() {
        stalledStreamCanceled = true
      },
    })
    const pair = createZipStream()
    const pairReader = pair.readable.getReader()
    const pairWriter = pair.writable.getWriter()
    const stalledWritePromise = pairWriter.write({
      name: 'stalled.bin',
      data: stalledEntryData,
      method: 'store',
    })
    stalledWritePromise.catch(() => {
      // expected rejection on abort
    })
    // Pull LFH so write() advances past header emission into stalled chunkSource.next()
    const lfhOut = await pairReader.read()
    assert.equal(lfhOut.done, false)
    await new Promise((r) => setTimeout(r, 10))
    await pairWriter.abort('writable-aborted')
    await assert.rejects(
      () => stalledWritePromise,
      (err) => ZipError.is(err) && err.code === 'ERR_ZIP_ABORTED'
    )
    await assert.rejects(
      async () => {
        while (!(await pairReader.read()).done) {
          // drain any header chunk until abort error
        }
      },
      (err) => ZipError.is(err) && err.code === 'ERR_ZIP_ABORTED'
    )
    assert.equal(stalledStreamCanceled, true)

    // 7. Canceling streamZip() or aborting zip() cancels a stalled entry ReadableStream
    let entryStreamCanceled = false
    /** @type {ReadableStream<import('../src/types.js').ZipInputEntry>} */
    const stalledEntryStream = new ReadableStream({
      pull(controller) {
        if (controller.desiredSize === 999) controller.close()
      },
      cancel() {
        entryStreamCanceled = true
      },
    })
    const entryAc = new AbortController()
    setTimeout(() => entryAc.abort('abort-entries'), 10)
    await assert.rejects(
      () => zip(stalledEntryStream, { signal: entryAc.signal }),
      (err) => ZipError.is(err) && err.code === 'ERR_ZIP_ABORTED'
    )
    assert.equal(entryStreamCanceled, true)
    assert.equal(stalledEntryStream.locked, false)

    // 8. Aborting readZipStream on a stalled async generator returns immediately without hanging
    async function* stalledAsyncBytes() {
      await new Promise(() => {
        // intentionally never resolves
      })
      yield new Uint8Array(0)
    }
    const genAc = new AbortController()
    setTimeout(() => genAc.abort('abort-gen'), 10)
    await assert.rejects(
      async () => {
        for await (const _e of readZipStream(stalledAsyncBytes(), {
          signal: genAc.signal,
        })) {
          // unreachable
        }
      },
      (err) => ZipError.is(err) && err.code === 'ERR_ZIP_ABORTED'
    )

    // 9. Entry-level AbortSignal interrupts a pending STORE random-access read
    const storeArchive = await zip([
      { name: 'slow.bin', data: 'delayed-store-data', method: 'store' },
    ])
    const entryReadAc = new AbortController()
    let readCalls = 0
    const slowRaArchive = await openZip({
      size: storeArchive.byteLength,
      async read(offset, length) {
        readCalls++
        // Delay payload read (after EOCD, CD, and LFH reads)
        if (readCalls >= 4) {
          await new Promise((r) => setTimeout(r, 40))
        }
        return storeArchive.subarray(offset, offset + length)
      },
    })
    const slowEntry = slowRaArchive.get('slow.bin')
    assert.ok(slowEntry)
    setTimeout(() => entryReadAc.abort('abort-entry-read'), 10)
    const storeReader = slowEntry
      .stream({ signal: entryReadAc.signal })
      .getReader()
    await assert.rejects(
      () => storeReader.read(),
      (err) => ZipError.is(err) && err.code === 'ERR_ZIP_ABORTED'
    )

    // 10. Concurrent entry.drain() calls in readZipStream do not double-skip
    const twoFiles = await zip([
      {
        name: 'skip.bin',
        data: new Uint8Array(32 * 1024).fill(0x55),
        method: 'store',
      },
      {
        name: 'after.txt',
        data: 'intact-after-concurrent-drain',
        method: 'store',
      },
    ])
    const iter = readZipStream(chunkedStream(twoFiles, 4096))
    const first = await iter.next()
    assert.equal(first.done, false)
    assert.equal(first.value.name, 'skip.bin')
    // Race drain() with itself and iter.next() concurrently
    const [, , second] = await Promise.all([
      first.value.drain(),
      first.value.drain(),
      iter.next(),
    ])
    assert.equal(second.done, false)
    assert.equal(second.value.name, 'after.txt')
    assert.equal(await second.value.text(), 'intact-after-concurrent-drain')
    const end = await iter.next()
    assert.equal(end.done, true)

    // 11. Non-byte chunks in streamed inputs reject with ERR_ZIP_INVALID_OPTIONS
    await assert.rejects(
      () =>
        zip([
          {
            name: 'bad-iter.txt',
            data: /** @type {any} */ (['hello', 'world']),
          },
        ]),
      (err) => ZipError.is(err) && err.code === 'ERR_ZIP_INVALID_OPTIONS'
    )
    let badStreamCanceled = false
    await assert.rejects(
      () =>
        zip([
          {
            name: 'bad-stream.txt',
            data: /** @type {any} */ (
              new ReadableStream({
                pull(c) {
                  c.enqueue('not-bytes')
                },
                cancel() {
                  badStreamCanceled = true
                },
              })
            ),
          },
        ]),
      (err) => ZipError.is(err) && err.code === 'ERR_ZIP_INVALID_OPTIONS'
    )
    assert.equal(badStreamCanceled, true)
    await assert.rejects(
      async () => {
        for await (const _e of readZipStream(
          /** @type {any} */ (['not-bytes'])
        )) {
          // unreachable
        }
      },
      (err) => ZipError.is(err) && err.code === 'ERR_ZIP_INVALID_OPTIONS'
    )

    // 12. Failing STORE input stream in streamZip surfaces original error (not ERR_ZIP_ABORTED)
    const ioErr = new Error('source-disk-failure')
    const failingStoreZip = streamZip([
      {
        name: 'fail.bin',
        method: 'store',
        data: new ReadableStream({
          pull() {
            throw ioErr
          },
        }),
      },
    ])
    await assert.rejects(
      () => collect(failingStoreZip),
      (err) => err === ioErr
    )
  })
})
