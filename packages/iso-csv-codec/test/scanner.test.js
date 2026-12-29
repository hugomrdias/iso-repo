import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  CsvError,
  parse,
  parseObjects,
  semicolonCsvOptions,
  tsvOptions,
} from '../src/index.js'
import {
  CsvScanner,
  createCsvParseStream,
  createCsvStringifyStream,
  streamObjects,
  streamObjectsSync,
  streamRows,
  streamRowsSync,
} from '../src/scanner.js'

const enc = new TextEncoder()

/**
 * Split a `Uint8Array` into fixed-size chunks.
 *
 * @param {Uint8Array} bytes
 * @param {number} size
 * @returns {Uint8Array[]}
 */
function chunkBytes(bytes, size) {
  /** @type {Uint8Array[]} */
  const chunks = []
  for (let i = 0; i < bytes.byteLength; i += size) {
    chunks.push(bytes.subarray(i, Math.min(bytes.byteLength, i + size)))
  }
  return chunks
}

/**
 * Split a `string` into fixed-size chunks.
 *
 * @param {string} str
 * @param {number} size
 * @returns {string[]}
 */
function chunkString(str, size) {
  /** @type {string[]} */
  const chunks = []
  for (let i = 0; i < str.length; i += size) {
    chunks.push(str.slice(i, i + size))
  }
  return chunks
}

/**
 * Create a Web `ReadableStream` from an array of items.
 *
 * @template T
 * @param {readonly T[]} items
 * @returns {ReadableStream<T>}
 */
function toReadableStream(items) {
  let idx = 0
  return new ReadableStream({
    pull(controller) {
      if (idx < items.length) {
        controller.enqueue(items[idx++])
      } else {
        controller.close()
      }
    },
  })
}

/**
 * Collect all items from a Web `ReadableStream`.
 *
 * @template T
 * @param {ReadableStream<T>} stream
 * @returns {Promise<T[]>}
 */
async function collectStream(stream) {
  const reader = stream.getReader()
  /** @type {T[]} */
  const out = []
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      out.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return out
}

describe('Streaming CsvScanner, iterables, and Web TransformStreams', () => {
  const complexCsv = [
    '\uFEFF# initial comment',
    'id,name,memo,amount',
    '1,"Smith, John","Line 1\r\nLine ""2"" 🚀",1234.56',
    '2,Plain,"Trailing quote at end """"",0.00',
    '# mid comment',
    '3,"Café €",single,',
    '4,last,"multi\nline\rvalue",99.99',
  ].join('\r\n')

  it('matches parse() and parseObjects() identically across arbitrary byte and char chunk sizes', async () => {
    const opts = { comment: '#', skipEmptyLines: false }
    const expectedRows = parse(complexCsv, opts)
    const expectedObjects = parseObjects(complexCsv, opts)
    const bytes = enc.encode(complexCsv)

    for (const size of [1, 2, 3, 5, 7, 13, 64, 512]) {
      const byteChunks = chunkBytes(bytes, size)
      const strChunks = chunkString(complexCsv, size)

      // CsvScanner directly
      const scanner = new CsvScanner(opts)
      /** @type {string[][]} */
      const scanned = []
      for (const c of byteChunks) scanned.push(...scanner.update(c))
      scanned.push(...scanner.finish())
      assert.deepEqual(scanned, expectedRows, `byte chunk size ${size}`)

      // streamRowsSync & streamObjectsSync
      assert.deepEqual(
        [...streamRowsSync(strChunks, opts)],
        expectedRows,
        `str sync size ${size}`
      )
      assert.deepEqual(
        [...streamObjectsSync(byteChunks, opts)],
        expectedObjects,
        `obj sync size ${size}`
      )

      // streamRows & streamObjects (async)
      /** @type {string[][]} */
      const asyncRows = []
      for await (const row of streamRows(toReadableStream(byteChunks), opts)) {
        asyncRows.push(row)
      }
      assert.deepEqual(asyncRows, expectedRows, `async rows size ${size}`)

      /** @type {Record<string, string>[]} */
      const asyncObjs = []
      for await (const rec of streamObjects(
        toReadableStream(byteChunks),
        opts
      )) {
        asyncObjs.push(rec)
      }
      assert.deepEqual(asyncObjs, expectedObjects, `async objs size ${size}`)
    }
  })

  it('handles exact chunk boundaries: split BOM, split UTF-8, split CRLF, split "", trim, trailing delim', () => {
    // Split UTF-8 BOM [0xEF], [0xBB], [0xBF] + split 4-byte emoji 🚀 (F0 9F 9A 80)
    const scanner = new CsvScanner()
    const emoji = enc.encode('🚀')
    const chunks = [
      new Uint8Array([0xef]),
      new Uint8Array([0xbb]),
      new Uint8Array([0xbf]),
      enc.encode('a,b\r'),
      enc.encode('\n"he'),
      enc.encode('llo"'),
      enc.encode('"world",'),
      emoji.subarray(0, 1),
      emoji.subarray(1, 2),
      emoji.subarray(2, 3),
      emoji.subarray(3, 4),
      enc.encode('\r'),
      enc.encode('\n1,'),
    ]
    /** @type {string[][]} */
    const out = []
    for (const c of chunks) out.push(...scanner.update(c))
    out.push(...scanner.finish())

    assert.deepEqual(out, [
      ['a', 'b'],
      ['hello"world', '🚀'],
      ['1', ''],
    ])

    // Scanner reset & reuse
    scanner.reset()
    const reused = [...scanner.update('x,y\n1,2'), ...scanner.finish()]
    assert.deepEqual(reused, [
      ['x', 'y'],
      ['1', '2'],
    ])

    // Split leading/trailing whitespace around quotes with trim: true
    const trimmed = [
      ...streamRowsSync(['  ', '"hello" ', ' , ', '  world  '], { trim: true }),
    ]
    assert.deepEqual(trimmed, [['hello', 'world']])

    // Trailing standalone CR at EOF
    assert.deepEqual([...streamRowsSync(['a,b\r'])], [['a', 'b']])

    // Mixed Uint8Array and string chunks
    assert.deepEqual(
      [...streamRowsSync([enc.encode('a,b\n'), '1,2\n'])],
      [
        ['a', 'b'],
        ['1', '2'],
      ]
    )

    // Single string passed directly to streamRowsSync (must not iterate char-by-char unexpectedly)
    assert.deepEqual(
      [...streamRowsSync('a,b\n1,2')],
      [
        ['a', 'b'],
        ['1', '2'],
      ]
    )
  })

  it('tracks accurate quoted flag in streamObjects cast callback', async () => {
    /** @type {boolean[]} */
    const quotedFlags = []
    const recs = []
    for await (const rec of streamObjects(['a,b\n"1",2\n3,"4"\n'], {
      cast(value, ctx) {
        quotedFlags.push(ctx.quoted)
        return ctx.quoted ? value : Number(value)
      },
    })) {
      recs.push(rec)
    }
    assert.deepEqual(recs, [
      { a: '1', b: 2 },
      { a: 3, b: '4' },
    ])
    assert.deepEqual(quotedFlags, [true, false, false, true])
  })

  it('supports Web TransformStreams: createCsvParseStream and createCsvStringifyStream', async () => {
    const inputRecords = [
      { date: '2026-07-20', memo: 'Coffee, "Large"\nHot', amount: '4.50' },
      { date: '2026-07-21', memo: '=SUM(A1:A2)', amount: '-12.00' },
    ]

    // Stringify -> UTF-8 bytes -> chunked -> parse back to objects
    const stringifiedChunks = await collectStream(
      toReadableStream(inputRecords).pipeThrough(
        createCsvStringifyStream({
          output: 'bytes',
          bom: true,
          escapeFormulas: true,
        })
      )
    )

    // Flatten and re-chunk at 7 bytes to stress boundary parsing
    const totalLen = stringifiedChunks.reduce((n, c) => n + c.byteLength, 0)
    const merged = new Uint8Array(totalLen)
    let off = 0
    for (const c of stringifiedChunks) {
      merged.set(c, off)
      off += c.byteLength
    }

    const parsedObjects = await collectStream(
      toReadableStream(chunkBytes(merged, 7)).pipeThrough(
        createCsvParseStream({ objects: true })
      )
    )
    assert.deepEqual(parsedObjects, [
      { date: '2026-07-20', memo: 'Coffee, "Large"\nHot', amount: '4.50' },
      { date: '2026-07-21', memo: "'=SUM(A1:A2)", amount: "'-12.00" },
    ])

    // Array mode parse & stringify streams with TSV & semicolon presets
    const tsvRows = [
      ['k', 'v'],
      ['a', 'b\tc'],
    ]
    const tsvText = (
      await collectStream(
        toReadableStream(tsvRows).pipeThrough(
          createCsvStringifyStream(tsvOptions)
        )
      )
    ).join('')
    assert.equal(tsvText, 'k\tv\r\na\t"b\tc"\r\n')

    const parsedRows = await collectStream(
      toReadableStream(['a;b\n1;"2;3"\n']).pipeThrough(
        createCsvParseStream(semicolonCsvOptions)
      )
    )
    assert.deepEqual(parsedRows, [
      ['a', 'b'],
      ['1', '2;3'],
    ])

    // Empty stream with explicit columns + header: true flushes header row
    const headerOnly = await collectStream(
      toReadableStream([]).pipeThrough(
        createCsvStringifyStream({ columns: ['a', 'b'], header: true })
      )
    )
    assert.deepEqual(headerOnly, ['a,b\r\n'])
  })

  it('rejects malformed chunks in Web TransformStream', async () => {
    await assert.rejects(
      collectStream(
        toReadableStream(['"unclosed']).pipeThrough(createCsvParseStream())
      ),
      (err) => err instanceof CsvError && err.code === 'ERR_CSV_UNCLOSED_QUOTE'
    )
  })

  it('streams rows and objects lazily per-row without eagerly parsing the rest of a huge chunk', async () => {
    const bigChunk = `a,b\n${'1,2\n'.repeat(20_000)}`

    let syncRowCasts = 0
    for (const row of streamRowsSync(bigChunk, {
      cast: (v) => {
        syncRowCasts++
        return v
      },
    })) {
      assert.deepEqual(row, ['a', 'b'])
      break
    }
    assert.equal(syncRowCasts, 2)

    let asyncObjCasts = 0
    for await (const rec of streamObjects([bigChunk], {
      cast: (v) => {
        asyncObjCasts++
        return v
      },
    })) {
      assert.deepEqual(rec, { a: '1', b: '2' })
      break
    }
    assert.equal(asyncObjCasts, 2)

    let scannerIterCasts = 0
    const scanner = new CsvScanner({
      cast: (v) => {
        scannerIterCasts++
        return v
      },
    })
    for (const row of scanner.updateIter(bigChunk)) {
      assert.deepEqual(row, ['a', 'b'])
      break
    }
    assert.equal(scannerIterCasts, 2)

    // createCsvParseStream honors downstream backpressure (array mode & object mode)
    let streamArrCasts = 0
    const arrReader = toReadableStream([bigChunk])
      .pipeThrough(
        createCsvParseStream({
          cast: (v) => {
            streamArrCasts++
            return v
          },
        })
      )
      .getReader()
    const firstArr = await arrReader.read()
    assert.deepEqual(firstArr, { done: false, value: ['a', 'b'] })
    await arrReader.cancel()
    assert.equal(streamArrCasts, 2)

    let streamObjCasts = 0
    const objReader = toReadableStream([bigChunk])
      .pipeThrough(
        createCsvParseStream({
          objects: true,
          cast: (v) => {
            streamObjCasts++
            return v
          },
        })
      )
      .getReader()
    const firstObj = await objReader.read()
    assert.deepEqual(firstObj, { done: false, value: { a: '1', b: '2' } })
    await objReader.cancel()
    assert.equal(streamObjCasts, 2)
  })

  it('preserves chunk-boundary invariance for split UTF-16 surrogates, interior BOM, and trim maxFieldLength', () => {
    // Split UTF-16 surrogate pair for 🚀 (\uD83D\uDE80): 'a,🚀' is 6 UTF-8 bytes
    assert.deepEqual(
      [...streamRowsSync(['a,\uD83D', '\uDE80'], { maxBytes: 6 })],
      [['a', '🚀']]
    )
    assert.throws(
      () => [...streamRowsSync(['a,\uD83D', '\uDE80'], { maxBytes: 5 })],
      (err) => err instanceof CsvError && err.code === 'ERR_CSV_MAX_BYTES'
    )
    // Unpaired trailing high surrogate at EOF counts as 3 UTF-8 bytes ('a,' + 3 = 5)
    assert.deepEqual(
      [...streamRowsSync(['a,\uD83D'], { maxBytes: 5 })],
      [['a', '\uD83D']]
    )
    assert.throws(
      () => [...streamRowsSync(['a,\uD83D'], { maxBytes: 4 })],
      (err) => err instanceof CsvError && err.code === 'ERR_CSV_MAX_BYTES'
    )

    // Interior UTF-8 BOM in a Uint8Array chunk after an earlier string chunk must NOT be stripped
    const interiorBomChunk = new Uint8Array([
      0xef, 0xbb, 0xbf, 0x31, 0x2c, 0x32, 0x0a,
    ])
    assert.deepEqual(
      [...streamRowsSync(['a,b\n', interiorBomChunk])],
      [
        ['a', 'b'],
        ['\uFEFF1', '2'],
      ]
    )

    // Deferred trim: true maxFieldLength invariance across chunk boundaries
    assert.deepEqual(parse('a \n', { trim: true, maxFieldLength: 1 }), [['a']])
    assert.deepEqual(
      [...streamRowsSync(['a ', '\n'], { trim: true, maxFieldLength: 1 })],
      [['a']]
    )
    assert.deepEqual(
      [
        ...streamRowsSync(['a', '     ', '\n'], {
          trim: true,
          maxFieldLength: 1,
        }),
      ],
      [['a']]
    )
    // Interior whitespace followed by non-ws still enforces maxFieldLength
    assert.throws(
      () => [
        ...streamRowsSync(['a ', 'b\n'], {
          trim: true,
          maxFieldLength: 2,
        }),
      ],
      (err) =>
        err instanceof CsvError && err.code === 'ERR_CSV_MAX_FIELD_LENGTH'
    )
    assert.deepEqual(
      [...streamRowsSync(['a ', 'b\n'], { trim: true, maxFieldLength: 3 })],
      [['a b']]
    )
  })

  it('honors trailingNewline: false and singleton empty row round-trips in createCsvStringifyStream', async () => {
    const noTrailingArr = (
      await collectStream(
        toReadableStream([
          ['a', 'b'],
          ['1', '2'],
        ]).pipeThrough(createCsvStringifyStream({ trailingNewline: false }))
      )
    ).join('')
    assert.equal(noTrailingArr, 'a,b\r\n1,2')

    const noTrailingObj = (
      await collectStream(
        toReadableStream([
          { a: '1', b: '2' },
          { a: '3', b: '4' },
        ]).pipeThrough(
          createCsvStringifyStream({ newline: '\n', trailingNewline: false })
        )
      )
    ).join('')
    assert.equal(noTrailingObj, 'a,b\n1,2\n3,4')

    const singletonRoundTrip = await collectStream(
      toReadableStream([['a'], ['']])
        .pipeThrough(createCsvStringifyStream({ trailingNewline: false }))
        .pipeThrough(createCsvParseStream())
    )
    assert.deepEqual(singletonRoundTrip, [['a'], ['']])

    const bomCellRoundTrip = await collectStream(
      toReadableStream([['\uFEFFabc', 'x']])
        .pipeThrough(createCsvStringifyStream())
        .pipeThrough(createCsvParseStream())
    )
    assert.deepEqual(bomCellRoundTrip, [['\uFEFFabc', 'x']])
  })

  it('cancels idle upstream sources immediately, cancels getReader fallback on early break, and allows MAX_SAFE_INTEGER maxRows', async () => {
    // 1. Cancelling createCsvParseStream reaches an idle upstream immediately
    let upstreamCancelled = false
    const idleSource = new ReadableStream({
      cancel() {
        upstreamCancelled = true
      },
    })
    const reader = idleSource.pipeThrough(createCsvParseStream()).getReader()
    await reader.cancel('stop')
    assert.equal(upstreamCancelled, true)

    // 2. Early break cancels a reader-only ReadableStream fallback (without Symbol.asyncIterator)
    let readerCancelled = false
    let reads = 0
    const readerOnlySource = {
      getReader() {
        return {
          read() {
            reads++
            if (reads === 1) {
              return Promise.resolve({ done: false, value: 'a,b\n1,2\n' })
            }
            return Promise.resolve({ done: false, value: '3,4\n' })
          },
          cancel() {
            readerCancelled = true
            return Promise.resolve()
          },
          releaseLock() {
            // noop
          },
        }
      },
    }
    for await (const row of streamRows(/** @type {any} */ (readerOnlySource))) {
      assert.deepEqual(row, ['a', 'b'])
      break
    }
    assert.equal(readerCancelled, true)

    // 3. streamObjects accepts maxRows: Number.MAX_SAFE_INTEGER
    const recs = []
    for await (const rec of streamObjects(['a,b\n1,2\n'], {
      maxRows: Number.MAX_SAFE_INTEGER,
    })) {
      recs.push(rec)
    }
    assert.deepEqual(recs, [{ a: '1', b: '2' }])
  })
})
