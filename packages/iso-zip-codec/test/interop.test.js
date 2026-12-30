import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import { openZip, readZipStream, streamZip, unzip, zip } from '../src/index.js'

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

describe('iso-zip-codec <-> fflate interoperability', () => {
  it('fflate cleanly decodes buffered, streaming bit-3, and ZIP64 archives written by iso-zip-codec', async () => {
    const sampleXml =
      '<sheet><row r="1"><c r="A1"><v>42</v></c></row></sheet>'.repeat(100)

    // 1. Buffered zip() (STORE + DEFLATE + directory + UTF-8)
    const buffered = await zip([
      { name: 'hello.txt', data: 'hello fflate!', method: 'deflate' },
      {
        name: 'stored.bin',
        data: new Uint8Array([10, 20, 30, 40]),
        method: 'store',
      },
      { name: 'utf8/café.txt', data: 'crème brûlée' },
      { name: 'xl/sheet1.xml', data: sampleXml },
      { name: 'empty-dir/', isDirectory: true },
    ])
    const fflateOut1 = unzipSync(buffered)
    assert.equal(strFromU8(fflateOut1['hello.txt']), 'hello fflate!')
    assert.deepEqual(fflateOut1['stored.bin'], new Uint8Array([10, 20, 30, 40]))
    assert.equal(strFromU8(fflateOut1['utf8/café.txt']), 'crème brûlée')
    assert.equal(strFromU8(fflateOut1['xl/sheet1.xml']), sampleXml)
    assert.deepEqual(fflateOut1['empty-dir/'], new Uint8Array(0))

    // 2. Streaming bit-3 data-descriptor archive written by streamZip()
    async function* makeStream() {
      yield enc.encode('streamed-part-1-')
      await Promise.resolve()
      yield enc.encode('streamed-part-2')
    }
    const streamed = await collect(
      streamZip([
        { name: 'bit3-deflate.txt', data: makeStream(), method: 'deflate' },
        {
          name: 'bit3-store.txt',
          data: [enc.encode('abc'), enc.encode('123')],
          method: 'store',
        },
      ])
    )
    const fflateOut2 = unzipSync(streamed)
    assert.equal(
      strFromU8(fflateOut2['bit3-deflate.txt']),
      'streamed-part-1-streamed-part-2'
    )
    assert.equal(strFromU8(fflateOut2['bit3-store.txt']), 'abc123')

    // 3. ZIP64 archive written by iso-zip-codec
    const zip64Bytes = await zip(
      [
        { name: 'z64-a.txt', data: 'zip64 interop A', method: 'deflate' },
        { name: 'z64-b.txt', data: 'zip64 interop B', method: 'store' },
      ],
      { forceZip64: true }
    )
    const fflateOut3 = unzipSync(zip64Bytes)
    assert.equal(strFromU8(fflateOut3['z64-a.txt']), 'zip64 interop A')
    assert.equal(strFromU8(fflateOut3['z64-b.txt']), 'zip64 interop B')
  })

  it('iso-zip-codec cleanly decodes archives written by fflate (STORE, DEFLATE, UTF-8, comments, ZIP64)', async () => {
    const fflateArchive = zipSync(
      {
        'readme.txt': [strToU8('written by fflate'), { level: 6 }],
        'raw.bin': [new Uint8Array([1, 2, 3, 255]), { level: 0 }],
        'nested/über.txt': strToU8('UTF-8 from fflate 🚀'),
        'empty.txt': new Uint8Array(0),
      },
      { comment: 'fflate archive comment' }
    )

    const archive = await openZip(fflateArchive)
    assert.equal(archive.get('readme.txt')?.comment, 'fflate archive comment')
    assert.equal(await archive.get('readme.txt')?.text(), 'written by fflate')
    assert.deepEqual(
      await archive.get('raw.bin')?.bytes(),
      new Uint8Array([1, 2, 3, 255])
    )
    assert.equal(
      await archive.get('nested/über.txt')?.text(),
      'UTF-8 from fflate 🚀'
    )
    assert.deepEqual(await archive.get('empty.txt')?.bytes(), new Uint8Array(0))

    // Also readable via forward-only readZipStream
    /** @type {Record<string, string>} */
    const streamed = {}
    for await (const entry of readZipStream(fflateArchive)) {
      if (entry.name.endsWith('.txt')) {
        streamed[entry.name] = await entry.text()
      }
    }
    assert.equal(streamed['readme.txt'], 'written by fflate')
    assert.equal(streamed['nested/über.txt'], 'UTF-8 from fflate 🚀')
    assert.equal(streamed['empty.txt'], '')

    // Round-trip via unzip()
    const unpacked = await unzip(fflateArchive)
    assert.equal(dec.decode(unpacked['readme.txt']), 'written by fflate')
  })
})
