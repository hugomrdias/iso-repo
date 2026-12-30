import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { crc32 } from 'iso-hash/crc32'
import {
  openZip,
  readZipStream,
  streamZip,
  unzip,
  ZipError,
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

describe('iso-zip-codec ZIP64 support', () => {
  it('round-trips forced ZIP64 archives (known-size STORE & DEFLATE + readZipStream)', async () => {
    const bytes = await zip(
      [
        { name: 'store64.txt', data: 'stored in zip64', method: 'store' },
        {
          name: 'deflate64.txt',
          data: 'deflated in zip64 '.repeat(50),
          method: 'deflate',
        },
        { name: 'dir64/', isDirectory: true },
      ],
      { forceZip64: true, comment: 'zip64 comment' }
    )

    const archive = await openZip(bytes)
    assert.equal(archive.isZip64, true)
    assert.equal(archive.comment, 'zip64 comment')
    assert.equal(archive.entries.length, 3)
    assert.equal(archive.get('store64.txt')?.isZip64, true)
    assert.equal(archive.get('deflate64.txt')?.isZip64, true)

    assert.equal(await archive.get('store64.txt')?.text(), 'stored in zip64')
    assert.equal(
      await archive.get('deflate64.txt')?.text(),
      'deflated in zip64 '.repeat(50)
    )

    // Forward-only readZipStream also handles ZIP64 local headers
    /** @type {Record<string, string>} */
    const streamed = {}
    for await (const entry of readZipStream(bytes)) {
      assert.equal(entry.isZip64, true)
      streamed[entry.name] = await entry.text()
    }
    assert.equal(streamed['store64.txt'], 'stored in zip64')
    assert.equal(streamed['deflate64.txt'], 'deflated in zip64 '.repeat(50))
  })

  it('round-trips streaming bit-3 ZIP64 Data Descriptors (24-byte DD)', async () => {
    async function* chunks() {
      yield enc.encode('part-1-')
      await Promise.resolve()
      yield enc.encode('part-2-zip64')
    }

    const bytes = await collect(
      streamZip(
        [
          { name: 'stream64-deflate.txt', data: chunks(), method: 'deflate' },
          {
            name: 'stream64-store.txt',
            data: [enc.encode('abc'), enc.encode('def')],
            method: 'store',
          },
        ],
        { forceZip64: true }
      )
    )

    const archive = await openZip(bytes)
    assert.equal(archive.isZip64, true)
    const out = await unzip(bytes)
    assert.equal(dec.decode(out['stream64-deflate.txt']), 'part-1-part-2-zip64')
    assert.equal(dec.decode(out['stream64-store.txt']), 'abcdef')
  })

  it('reads an archive with > 4 GiB offsets via sparse ZipRandomAccessSource', async () => {
    // Construct a valid synthetic ZIP64 archive where the entry sits at offset 0x1_0000_1000 (> 4 GiB)
    const BIG_OFFSET = 0x1_0000_1000 // 4,294,971,392 bytes
    const payload = enc.encode('hello from past 4 GiB!')
    const nameBytes = enc.encode('beyond4gb.txt')
    const crc = crc32(payload)

    // LFH at BIG_OFFSET (30 + nameLen + payload)
    const lfh = new Uint8Array(30 + nameBytes.length + payload.length)
    const lv = new DataView(lfh.buffer)
    lv.setUint32(0, 0x04034b50, true)
    lv.setUint16(4, 45, true)
    lv.setUint16(6, 0x0800, true)
    lv.setUint16(8, 0, true) // STORE
    lv.setUint32(14, crc, true)
    lv.setUint32(18, payload.length, true)
    lv.setUint32(22, payload.length, true)
    lv.setUint16(26, nameBytes.length, true)
    lv.setUint16(28, 0, true)
    lfh.set(nameBytes, 30)
    lfh.set(payload, 30 + nameBytes.length)

    // CD at BIG_OFFSET + lfh.length (uses ZIP64 extra field 0x0001 for 64-bit localHeaderOffset)
    const cdOffset = BIG_OFFSET + lfh.length
    const cdfh = new Uint8Array(46 + nameBytes.length + 12)
    const cv = new DataView(cdfh.buffer)
    cv.setUint32(0, 0x02014b50, true)
    cv.setUint16(4, (3 << 8) | 45, true)
    cv.setUint16(6, 45, true)
    cv.setUint16(8, 0x0800, true)
    cv.setUint16(10, 0, true)
    cv.setUint32(16, crc, true)
    cv.setUint32(20, payload.length, true)
    cv.setUint32(24, payload.length, true)
    cv.setUint16(28, nameBytes.length, true)
    cv.setUint16(30, 12, true) // ZIP64 extra: 4 header + 8 offset
    cv.setUint32(42, 0xffffffff, true) // sentinel -> read from ZIP64 extra
    cdfh.set(nameBytes, 46)
    const zPos = 46 + nameBytes.length
    cv.setUint16(zPos, 0x0001, true)
    cv.setUint16(zPos + 2, 8, true)
    cv.setBigUint64(zPos + 4, BigInt(BIG_OFFSET), true)

    // EOCD64 + Locator + EOCD32 immediately after CD
    const eocd64Offset = cdOffset + cdfh.length
    const tail = new Uint8Array(56 + 20 + 22)
    const tv = new DataView(tail.buffer)
    // EOCD64
    tv.setUint32(0, 0x06064b50, true)
    tv.setBigUint64(4, 44n, true)
    tv.setUint16(12, 45, true)
    tv.setUint16(14, 45, true)
    tv.setUint32(16, 0, true)
    tv.setUint32(20, 0, true)
    tv.setBigUint64(24, 1n, true)
    tv.setBigUint64(32, 1n, true)
    tv.setBigUint64(40, BigInt(cdfh.length), true)
    tv.setBigUint64(48, BigInt(cdOffset), true)
    // Locator
    tv.setUint32(56, 0x07064b50, true)
    tv.setUint32(60, 0, true)
    tv.setBigUint64(64, BigInt(eocd64Offset), true)
    tv.setUint32(72, 1, true)
    // EOCD32
    tv.setUint32(76, 0x06054b50, true)
    tv.setUint16(84, 1, true)
    tv.setUint16(86, 1, true)
    tv.setUint32(88, cdfh.length, true)
    tv.setUint32(92, 0xffffffff, true) // cdOffset sentinel

    const fullTail = new Uint8Array(lfh.length + cdfh.length + tail.length)
    fullTail.set(lfh, 0)
    fullTail.set(cdfh, lfh.length)
    fullTail.set(tail, lfh.length + cdfh.length)

    const totalSize = BIG_OFFSET + fullTail.length
    const archive = await openZip({
      size: totalSize,
      read(offset, length) {
        const out = new Uint8Array(length)
        const start = Math.max(offset, BIG_OFFSET)
        const end = Math.min(offset + length, totalSize)
        if (end > start) {
          out.set(
            fullTail.subarray(start - BIG_OFFSET, end - BIG_OFFSET),
            start - offset
          )
        }
        return out
      },
    })

    assert.equal(archive.isZip64, true)
    assert.equal(archive.size, totalSize)
    const entry = archive.get('beyond4gb.txt')
    assert.ok(entry)
    assert.equal(entry.localHeaderOffset, BIG_OFFSET)
    assert.equal(entry.isZip64, true)
    assert.equal(await entry.text(), 'hello from past 4 GiB!')
  })

  it('rejects malformed ZIP64 sentinels, contradictory classic fields, missing locator, and unsafe 64-bit integers', async () => {
    // EOCD32 with cdSize sentinel 0xffffffff but no ZIP64 locator
    const badSentinel = new Uint8Array(22)
    const v = new DataView(badSentinel.buffer)
    v.setUint32(0, 0x06054b50, true)
    v.setUint32(12, 0xffffffff, true)
    await assert.rejects(
      () => openZip(badSentinel),
      (err) => ZipError.is(err) && err.code === 'ERR_ZIP_INVALID_ARCHIVE'
    )

    // ZIP64 archive with contradictory non-sentinel classic disk/entry fields
    const validZip64 = await zip([{ name: 'a.txt', data: 'hi' }], {
      forceZip64: true,
    })
    const badDisk32 = validZip64.slice()
    const bdv = new DataView(badDisk32.buffer)
    // Classic EOCD is the last 22 bytes; set classic diskNum32 = 1 (non-sentinel contradiction)
    bdv.setUint16(badDisk32.byteLength - 22 + 4, 1, true)
    await assert.rejects(
      () => openZip(badDisk32),
      (err) => ZipError.is(err) && err.code === 'ERR_ZIP_INVALID_ARCHIVE'
    )

    const badDiskEntries32 = validZip64.slice()
    const bev = new DataView(badDiskEntries32.buffer)
    // Set classic diskEntries32 = 2 when EOCD64 has 1
    bev.setUint16(badDiskEntries32.byteLength - 22 + 8, 2, true)
    await assert.rejects(
      () => openZip(badDiskEntries32),
      (err) => ZipError.is(err) && err.code === 'ERR_ZIP_INVALID_ARCHIVE'
    )

    // ZIP64 locator with eocd64Offset exceeding Number.MAX_SAFE_INTEGER
    const hugeOffset = new Uint8Array(20 + 22)
    const hv = new DataView(hugeOffset.buffer)
    hv.setUint32(0, 0x07064b50, true)
    hv.setUint32(4, 0, true)
    hv.setBigUint64(8, 0xffffffffffffffffn, true)
    hv.setUint32(16, 1, true)
    hv.setUint32(20, 0x06054b50, true)
    await assert.rejects(
      () => openZip(hugeOffset),
      (err) => ZipError.is(err) && err.code === 'ERR_ZIP_INVALID_ARCHIVE'
    )
  })
})
