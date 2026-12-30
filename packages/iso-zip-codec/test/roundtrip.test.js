import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  COMPRESSION_METHOD,
  createWebDeflateCodec,
  isWebDeflateSupported,
  openZip,
  unzip,
  ZipArchive,
  ZipEntry,
  ZipError,
  zip,
} from '../src/index.js'
import { openZip as readerOpenZip } from '../src/reader.js'
import { zip as writerZip } from '../src/writer.js'

const enc = new TextEncoder()
const dec = new TextDecoder()

/** @param {ReadableStream<Uint8Array>} stream */
async function readAll(stream) {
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

describe('iso-zip-codec round-trip & API', () => {
  it('supports Web deflate-raw in this runtime and exposes subpath exports', () => {
    assert.equal(isWebDeflateSupported(), true)
    assert.equal(readerOpenZip, openZip)
    assert.equal(writerZip, zip)
  })

  it('round-trips empty archives and empty files (STORE and explicit DEFLATE)', async () => {
    const emptyBytes = await zip([])
    assert.equal(emptyBytes.byteLength, 22)
    assert.equal(Object.getPrototypeOf(emptyBytes), Uint8Array.prototype)

    const emptyArchive = await openZip(emptyBytes)
    assert.ok(emptyArchive instanceof ZipArchive)
    assert.equal(emptyArchive.entries.length, 0)
    assert.equal(emptyArchive.isZip64, false)
    assert.deepEqual(await unzip(emptyBytes), {})

    const emptyFilesArchive = await zip([
      { name: 'empty-default.txt', data: new Uint8Array(0) },
      { name: 'empty-deflate.txt', data: '', method: 'deflate' },
      { name: 'empty-dir', isDirectory: true },
      { name: 'nested/dir/' },
    ])

    const opened = await openZip(emptyFilesArchive)
    assert.equal(opened.entries.length, 4)

    const e0 = opened.get('empty-default.txt')
    const e1 = opened.get('empty-deflate.txt')
    const e2 = opened.get('empty-dir/')
    const e3 = opened.get('nested/dir/')

    assert.ok(e0 instanceof ZipEntry)
    assert.equal(e0.method, COMPRESSION_METHOD.STORE)
    assert.equal(e0.isDirectory, false)
    assert.deepEqual(await e0.bytes(), new Uint8Array(0))

    assert.ok(e1)
    assert.equal(e1.method, COMPRESSION_METHOD.DEFLATE)
    assert.equal(await e1.text(), '')

    assert.ok(e2)
    assert.equal(e2.isDirectory, true)
    assert.deepEqual(await e2.bytes(), new Uint8Array(0))

    assert.ok(e3)
    assert.equal(e3.isDirectory, true)
  })

  it('round-trips STORE, DEFLATE, UTF-8 names, comments, timestamps, and large payloads', async () => {
    const fixedDate = new Date('2025-07-14T18:23:45.000Z')
    const repeatedXml = '<row><c t="s"><v>hello world</v></c></row>\n'.repeat(
      8000
    )
    const binaryData = new Uint8Array(4096)
    for (let i = 0; i < binaryData.length; i++) {
      binaryData[i] = (i * 73 + 19) & 0xff
    }

    const archiveBytes = await zip(
      [
        {
          name: 'docs/café-日本語-🚀.txt',
          data: 'Hello UTF-8 世界 🎉',
          method: 'deflate',
          lastModified: fixedDate,
          comment: 'entry comment — café',
        },
        {
          name: 'bin/stored.dat',
          data: binaryData,
          method: 'store',
          lastModified: fixedDate,
        },
        {
          name: 'xl/worksheets/sheet1.xml',
          data: repeatedXml,
          method: 'deflate',
        },
      ],
      {
        comment: 'archive comment — iso-zip-codec',
        defaultLastModified: fixedDate,
      }
    )

    const archive = await openZip(archiveBytes, {
      limits: { maxCompressionRatio: 500 },
    })
    assert.equal(archive.comment, 'archive comment — iso-zip-codec')
    assert.equal(archive.entries.length, 3)
    assert.equal(archive.has('docs/café-日本語-🚀.txt'), true)
    assert.equal(archive.has('missing.txt'), false)

    const names = [...archive].map((e) => e.name)
    assert.deepEqual(names, [
      'docs/café-日本語-🚀.txt',
      'bin/stored.dat',
      'xl/worksheets/sheet1.xml',
    ])

    const utf8Entry = archive.get('docs/café-日本語-🚀.txt')
    assert.ok(utf8Entry)
    assert.equal(await utf8Entry.text(), 'Hello UTF-8 世界 🎉')
    assert.equal(utf8Entry.comment, 'entry comment — café')
    assert.equal(utf8Entry.lastModified.getTime(), fixedDate.getTime())

    const binEntry = archive.get('bin/stored.dat')
    assert.ok(binEntry)
    assert.equal(binEntry.method, COMPRESSION_METHOD.STORE)
    const binOut = await binEntry.bytes()
    assert.deepEqual(binOut, binaryData)
    // Verify non-aliasing: mutating returned bytes does not corrupt archive
    binOut[0] ^= 0xff
    assert.deepEqual(await binEntry.bytes(), binaryData)

    const xmlEntry = archive.get('xl/worksheets/sheet1.xml')
    assert.ok(xmlEntry)
    assert.ok(xmlEntry.compressedSize < xmlEntry.uncompressedSize / 10)
    const streamedXml = dec.decode(await readAll(xmlEntry.stream()))
    assert.equal(streamedXml, repeatedXml)
  })

  it('accepts plain record shorthand in zip() and ArrayBuffer / subarray / Blob in openZip()', async () => {
    const bytes = await zip({
      'a.txt': 'alpha',
      'b/c.bin': new Uint8Array([1, 2, 3, 4]),
    })

    // Non-zero byteOffset subarray
    const padded = new Uint8Array(bytes.byteLength + 20)
    padded.set(bytes, 11)
    const slice = padded.subarray(11, 11 + bytes.byteLength)

    const fromSlice = await unzip(slice)
    assert.equal(dec.decode(fromSlice['a.txt']), 'alpha')
    assert.deepEqual(fromSlice['b/c.bin'], new Uint8Array([1, 2, 3, 4]))

    const fromAb = await unzip(bytes.buffer)
    assert.equal(dec.decode(fromAb['a.txt']), 'alpha')

    const fromBlob = await openZip(new Blob([bytes]))
    assert.equal(await fromBlob.get('a.txt')?.text(), 'alpha')
  })

  it('reads selectively via ZipRandomAccessSource without touching other entries', async () => {
    const bigA = new Uint8Array(64 * 1024).fill(0x41)
    const target = 'selective-entry-payload'
    const bigC = new Uint8Array(64 * 1024).fill(0x43)

    const archiveBytes = await zip(
      [
        { name: 'a.bin', data: bigA, method: 'store' },
        { name: 'target.txt', data: target, method: 'deflate' },
        { name: 'c.bin', data: bigC, method: 'store' },
      ],
      { method: 'store' }
    )

    let totalBytesRead = 0
    /** @type {Array<[number, number]>} */
    const reads = []
    const archive = await openZip({
      size: archiveBytes.byteLength,
      read(offset, length) {
        reads.push([offset, length])
        totalBytesRead += length
        return archiveBytes.subarray(offset, offset + length)
      },
    })

    const content = await archive.get('target.txt')?.text()
    assert.equal(content, target)
    // Selective read should read EOCD tail + CD + target entry only (< 70 KiB vs 131 KiB archive,
    // and never touch a.bin's 64 KiB body at offset ~40..65570)
    assert.ok(totalBytesRead < 70_000, `read too many bytes: ${totalBytesRead}`)
    const targetEntry = archive.get('target.txt')
    assert.ok(targetEntry)
    assert.ok(reads.some(([off]) => off === targetEntry.localHeaderOffset))

    // Custom ZipRandomAccessSource reusing a single scratch buffer across reads
    const reused = new Uint8Array(Math.max(archiveBytes.byteLength, 1024))
    const reusedArchive = await openZip({
      size: archiveBytes.byteLength,
      read(offset, length) {
        reused.fill(0xee)
        reused.set(archiveBytes.subarray(offset, offset + length), 0)
        return reused.subarray(0, length)
      },
    })
    assert.equal(await reusedArchive.get('target.txt')?.text(), target)
    assert.deepEqual(await reusedArchive.get('a.bin')?.bytes(), bigA)

    // Large STORE entry on ZipRandomAccessSource fetches payload in one read (not 64 KiB chunks)
    const bigStore = new Uint8Array(256 * 1024).fill(0x5a)
    const bigStoreZip = await zip([
      { name: 'big.bin', data: bigStore, method: 'store' },
    ])
    let entryReads = 0
    let opened = false
    const singleReadArchive = await openZip({
      size: bigStoreZip.byteLength,
      read(offset, length) {
        if (opened) entryReads++
        return bigStoreZip.subarray(offset, offset + length)
      },
    })
    opened = true
    assert.deepEqual(await singleReadArchive.get('big.bin')?.bytes(), bigStore)
    assert.ok(entryReads <= 3, `expected <= 3 range reads, got ${entryReads}`)

    // Custom ZipRandomAccessSource I/O error surfaces directly for both STORE and DEFLATE
    const netErr = new Error('ECONNRESET')
    let failReads = false
    const errArchive = await openZip({
      size: archiveBytes.byteLength,
      read(offset, length) {
        if (failReads) throw netErr
        return archiveBytes.subarray(offset, offset + length)
      },
    })
    failReads = true
    await assert.rejects(
      () => /** @type {any} */ (errArchive.get('a.bin')).bytes(),
      (err) => err === netErr
    )
    await assert.rejects(
      () => /** @type {any} */ (errArchive.get('target.txt')).bytes(),
      (err) => err === netErr
    )

    // Aborting entry.bytes({ signal }) while a custom STORE read() is stalled rejects immediately
    let stallReads = false
    const stalledArchive = await openZip({
      size: bigStoreZip.byteLength,
      read(offset, length) {
        if (stallReads) {
          return new Promise(() => {
            // intentionally stalled
          })
        }
        return bigStoreZip.subarray(offset, offset + length)
      },
    })
    stallReads = true
    const ac = new AbortController()
    setTimeout(() => ac.abort('cancel-store-read'), 10)
    await assert.rejects(
      () =>
        /** @type {any} */ (stalledArchive.get('big.bin')).bytes({
          signal: ac.signal,
        }),
      (err) => ZipError.is(err) && err.code === 'ERR_ZIP_ABORTED'
    )

    // Pre-aborted signal on Blob & custom-source STORE bytes() rejects cleanly without unhandledRejection
    const abortedAc = new AbortController()
    abortedAc.abort('already-aborted')
    const blobStoreArchive = await openZip(new Blob([bigStoreZip]))
    await assert.rejects(
      () =>
        /** @type {any} */ (blobStoreArchive.get('big.bin')).bytes({
          signal: abortedAc.signal,
        }),
      (err) => ZipError.is(err) && err.code === 'ERR_ZIP_ABORTED'
    )
    await assert.rejects(
      () =>
        /** @type {any} */ (stalledArchive.get('big.bin')).bytes({
          signal: abortedAc.signal,
        }),
      (err) => ZipError.is(err) && err.code === 'ERR_ZIP_ABORTED'
    )

    // Aborting openZip({ signal }) while a custom source read() is stalled rejects immediately
    const openAc = new AbortController()
    setTimeout(() => openAc.abort('cancel-open'), 10)
    await assert.rejects(
      () =>
        openZip(
          {
            size: bigStoreZip.byteLength,
            read() {
              return new Promise(() => {
                // intentionally stalled
              })
            },
          },
          { signal: openAc.signal }
        ),
      (err) => ZipError.is(err) && err.code === 'ERR_ZIP_ABORTED'
    )
  })

  it('supports pluggable one-shot and streaming custom ZipCodec', async () => {
    const web = createWebDeflateCodec()
    let compressCalls = 0
    let decompressCalls = 0

    // One-shot-only custom codec (no createDeflateStream/createInflateStream)
    /** @type {import('../src/types.js').ZipCodec} */
    const customCodec = {
      compress(data) {
        compressCalls++
        return web.compress ? web.compress(data) : data
      },
      decompress(data) {
        decompressCalls++
        return web.decompress ? web.decompress(data) : data
      },
    }

    const bytes = await zip([{ name: 'hello.txt', data: 'custom codec!' }], {
      codec: customCodec,
    })
    assert.equal(compressCalls, 1)

    const out = await unzip(bytes, { codec: customCodec })
    assert.equal(decompressCalls, 1)
    assert.equal(dec.decode(out['hello.txt']), 'custom codec!')

    // Failing custom codec wraps error in ZipError('ERR_ZIP_CODEC_ERROR') with cause
    const rootCause = new Error('boom')
    const failingCodec = {
      compress() {
        throw rootCause
      },
      decompress() {
        throw rootCause
      },
    }
    await assert.rejects(
      () => zip([{ name: 'x.txt', data: 'data' }], { codec: failingCodec }),
      (err) =>
        ZipError.is(err) &&
        err.code === 'ERR_ZIP_CODEC_ERROR' &&
        err.cause === rootCause
    )
  })

  it('clamps out-of-range DOS dates and preserves ZipError.is() semantics', async () => {
    const early = new Date('1970-01-01T00:00:00Z')
    const late = new Date('2150-05-05T00:00:00Z')
    const bytes = await zip([
      { name: 'early.txt', data: 'a', lastModified: early },
      { name: 'late.txt', data: 'b', lastModified: late },
    ])
    const archive = await openZip(bytes)
    assert.equal(archive.get('early.txt')?.lastModified.getTime(), 0)
    // 2150 overflows 32-bit Unix time -> falls back to clamped DOS max (2107-12-31)
    assert.equal(archive.get('late.txt')?.lastModified.getUTCFullYear(), 2107)

    const err = new ZipError('ERR_ZIP_INVALID_NAME')
    assert.equal(ZipError.is(err), true)
    assert.equal(ZipError.is(new Error('other')), false)
    assert.equal(ZipError.is(null), false)
    assert.equal(err.name, 'ZipError')
    assert.equal(
      enc.encode(err.message).byteLength > 0,
      true,
      'error should have a default message'
    )
  })
})
