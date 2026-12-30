import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { openZip } from 'iso-zip-codec'
import {
  createXlsxWriteStream,
  openXlsx,
  readXlsx,
  streamXlsx,
  streamXlsxRows,
  writeXlsx,
  XlsxError,
  XlsxStreamWriter,
} from '../src/index.js'

/** @param {ReadableStream<unknown>} stream */
async function waitForUnlock(stream) {
  const deadline = performance.now() + 2000
  while (stream.locked && performance.now() < deadline) {
    await new Promise((res) => setTimeout(res, 1))
  }
}

/** @param {ReadableStream<Uint8Array>} stream */
async function collectBytes(stream) {
  const reader = stream.getReader()
  /** @type {Uint8Array[]} */
  const chunks = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
      total += value.byteLength
    }
  } finally {
    reader.releaseLock()
  }
  const out = new Uint8Array(total)
  let off = 0
  for (const c of chunks) {
    out.set(c, off)
    off += c.byteLength
  }
  return out
}

describe('iso-xlsx-codec streaming reader & writer', () => {
  it('emits metadata entries strictly BEFORE worksheet XML in both buffered and streaming modes', async () => {
    const buffered = await writeXlsx(
      {
        sheets: [
          { name: 'S1', rows: [['a', 1]] },
          { name: 'S2', rows: [['b', 2]] },
        ],
      },
      { sharedStrings: true }
    )
    const bufferedZip = await openZip(buffered)
    const bufferedNames = bufferedZip.entries.map((e) => e.name)
    assert.deepEqual(bufferedNames, [
      '[Content_Types].xml',
      '_rels/.rels',
      'xl/workbook.xml',
      'xl/_rels/workbook.xml.rels',
      'xl/styles.xml',
      'xl/sharedStrings.xml',
      'xl/worksheets/sheet1.xml',
      'xl/worksheets/sheet2.xml',
    ])

    const streamed = await collectBytes(
      streamXlsx([
        { name: 'S1', rows: [['a', 1]] },
        { name: 'S2', rows: [['b', 2]] },
      ])
    )
    const streamedZip = await openZip(streamed)
    const streamedNames = streamedZip.entries.map((e) => e.name)
    assert.deepEqual(streamedNames, [
      '[Content_Types].xml',
      '_rels/.rels',
      'xl/workbook.xml',
      'xl/_rels/workbook.xml.rels',
      'xl/styles.xml',
      'xl/worksheets/sheet1.xml',
      'xl/worksheets/sheet2.xml',
    ])

    // Streaming mode omits <dimension> and sharedStrings.xml, and uses inlineStr
    const s1Xml = await streamedZip.get('xl/worksheets/sheet1.xml')?.text()
    assert.ok(s1Xml)
    assert.equal(s1Xml.includes('<dimension'), false)
    assert.equal(s1Xml.includes('t="inlineStr"'), true)
  })

  it('streams multi-sheet async iterables via streamXlsx and reads back with streamXlsxRows under small chunk bounds', async () => {
    const d = new Date('2025-01-15T00:00:00.000Z')
    /** @param {number} count */
    async function* genRows(count) {
      for (let i = 0; i < count; i++) {
        if (i % 50 === 0) await Promise.resolve()
        yield [`row-${i}`, i, i % 2 === 0, d, `=NOT_A_FORMULA_${i}`]
      }
    }

    const bytes = await collectBytes(
      streamXlsx(
        [
          {
            name: 'First',
            columns: [{ width: 18 }],
            freeze: { rows: 1 },
            rows: genRows(250),
          },
          {
            name: 'Second',
            rows: [['only', 1]],
          },
        ],
        { chunkSize: 1024 }
      )
    )

    // Stream back with tiny maxXmlChunkBytes (256B) to exercise split XML/UTF-8 chunks
    let seen = 0
    for await (const { row, cells } of streamXlsxRows(bytes, {
      sheet: 'First',
      limits: { maxXmlChunkBytes: 256 },
    })) {
      assert.equal(row, seen)
      assert.equal(cells[0], `row-${seen}`)
      assert.equal(cells[1], seen)
      assert.equal(cells[2], seen % 2 === 0)
      assert.ok(cells[3] instanceof Date)
      assert.equal(cells[3].toISOString(), '2025-01-15T00:00:00.000Z')
      assert.equal(cells[4], `=NOT_A_FORMULA_${seen}`)
      seen++
    }
    assert.equal(seen, 250)

    const wb = await readXlsx(bytes, { sheets: ['Second'] })
    assert.deepEqual(wb.sheets[0].rows, [['only', 1]])
  })

  it('supports incremental multi-sheet XlsxStreamWriter and pipeThrough createXlsxWriteStream', async () => {
    const writer = new XlsxStreamWriter({
      sheets: [{ name: 'Data' }, { name: 'Notes' }, { name: 'EmptyTrailing' }],
      chunkSize: 512,
    })

    const doneReading = collectBytes(writer.readable)
    await writer.writeRow(['id', 'label'])
    await writer.writeRows([
      [1, 'alpha'],
      [2, 'beta'],
    ])
    await writer.nextSheet()
    await writer.writeRow(['note', 'ok'])
    await writer.close()

    const bytes = await doneReading
    const wb = await readXlsx(bytes)
    assert.deepEqual(
      wb.sheets.map((s) => s.name),
      ['Data', 'Notes', 'EmptyTrailing']
    )
    assert.deepEqual(wb.sheets[0].rows, [
      ['id', 'label'],
      [1, 'alpha'],
      [2, 'beta'],
    ])
    assert.deepEqual(wb.sheets[1].rows, [['note', 'ok']])
    assert.deepEqual(wb.sheets[2].rows, [])

    // pipeThrough createXlsxWriteStream
    const sourceRows = new ReadableStream({
      start(controller) {
        controller.enqueue(['k', 'v'])
        controller.enqueue(['x', 10])
        controller.enqueue(['y', 20])
        controller.close()
      },
    })
    const pipedBytes = await collectBytes(
      sourceRows.pipeThrough(createXlsxWriteStream({ sheetName: 'Piped' }))
    )
    const pipedWb = await readXlsx(pipedBytes)
    assert.equal(pipedWb.sheets[0].name, 'Piped')
    assert.deepEqual(pipedWb.sheets[0].rows, [
      ['k', 'v'],
      ['x', 10],
      ['y', 20],
    ])
  })

  it('propagates early consumer break and AbortSignal cancellation cleanly', async () => {
    const rows = Array.from({ length: 500 }, (_, i) => [`item-${i}`, i])
    const bytes = await writeXlsx({ sheets: [{ name: 'Big', rows }] })

    // Early break after 5 rows
    let count = 0
    for await (const r of streamXlsxRows(bytes, {
      limits: { maxXmlChunkBytes: 512 },
    })) {
      assert.equal(r.row, count)
      count++
      if (count === 5) break
    }
    assert.equal(count, 5)

    // Pre-aborted AbortSignal on openXlsx / writeXlsx / streamXlsx
    const ac = new AbortController()
    ac.abort(new Error('user-cancel'))

    await assert.rejects(
      () => openXlsx(bytes, { signal: ac.signal }),
      (err) => XlsxError.is(err) && err.code === 'ERR_XLSX_ABORTED'
    )
    await assert.rejects(
      () =>
        writeXlsx(
          { sheets: [{ name: 'A', rows: [[1]] }] },
          { signal: ac.signal }
        ),
      (err) => XlsxError.is(err) && err.code === 'ERR_XLSX_ABORTED'
    )
    assert.throws(
      () => streamXlsx([{ name: 'A', rows: [[1]] }], { signal: ac.signal }),
      (err) => XlsxError.is(err) && err.code === 'ERR_XLSX_ABORTED'
    )

    // Cancelling downstream reader stops upstream streamXlsx producer
    let produced = 0
    async function* infiniteRows() {
      while (true) {
        produced++
        await Promise.resolve()
        yield [`row-${produced}`, produced]
      }
    }
    const stream = streamXlsx([{ name: 'Inf', rows: infiniteRows() }], {
      chunkSize: 512,
    })
    const reader = stream.getReader()
    const first = await reader.read()
    assert.equal(first.done, false)
    await reader.cancel('stop')
    reader.releaseLock()
    assert.ok(produced < 5000, 'Upstream generator stopped promptly on cancel')
  })

  it('guards XlsxStreamWriter against concurrent calls, validates setup eagerly, and unlocks upstream ReadableStream on abort', async () => {
    // 1. Eager validation of invalid freeze/column metadata in createXlsxWriteStream and streamXlsx
    assert.throws(
      () => createXlsxWriteStream({ freeze: { rows: -1 } }),
      (err) => XlsxError.is(err) && err.code === 'ERR_XLSX_INVALID_VALUE'
    )
    assert.throws(
      () => streamXlsx([{ name: 'Bad', freeze: { columns: -2 }, rows: [[1]] }]),
      (err) => XlsxError.is(err) && err.code === 'ERR_XLSX_INVALID_VALUE'
    )

    // 2. Concurrent writeRow calls rejected with ERR_XLSX_INVALID_STATE instead of dropping rows
    const writer = new XlsxStreamWriter({ sheets: [{ name: 'Concurrent' }] })
    const drain = collectBytes(writer.readable)
    const p1 = writer.writeRow(['first'])
    const p2 = writer.writeRow(['second'])
    await assert.rejects(
      () => p2,
      (err) => XlsxError.is(err) && err.code === 'ERR_XLSX_INVALID_STATE'
    )
    await p1
    await writer.writeRow(['third'])
    await writer.close()
    const bytes = await drain
    const wb = await readXlsx(bytes)
    assert.deepEqual(wb.sheets[0].rows, [['first'], ['third']])

    // 3. Aborting streamXlsx with an in-flight upstream ReadableStream unlocks it cleanly
    let upstreamCancelled = false
    const { promise: upstreamCancelDone, resolve: resolveUpstreamCancel } =
      Promise.withResolvers()
    const pendingRows = new ReadableStream({
      start() {
        // Intentionally never emits or closes
      },
      cancel() {
        upstreamCancelled = true
        resolveUpstreamCancel(undefined)
      },
    })
    const ac = new AbortController()
    const outStream = streamXlsx([{ name: 'Pending', rows: pendingRows }], {
      signal: ac.signal,
    })
    const reader = outStream.getReader()
    // Deterministically drain metadata chunks until streamSheetXmlChunks locks pendingRows
    while (!pendingRows.locked) {
      const { done } = await reader.read()
      if (done) break
    }
    assert.equal(pendingRows.locked, true)
    const pendingRead = reader.read()
    ac.abort(new Error('abort-pending'))
    await assert.rejects(() => pendingRead)
    reader.releaseLock()
    await upstreamCancelDone
    await waitForUnlock(pendingRows)
    assert.equal(upstreamCancelled, true)
    assert.equal(pendingRows.locked, false)

    // 4. Downstream reader.cancel() (without AbortSignal) on streamXlsx immediately unlocks an in-flight upstream ReadableStream
    let cancelOnlyTriggered = false
    const { promise: cancelOnlyDone, resolve: resolveCancelOnly } =
      Promise.withResolvers()
    const pendingRows2 = new ReadableStream({
      start() {
        // Intentionally never emits
      },
      cancel() {
        cancelOnlyTriggered = true
        resolveCancelOnly(undefined)
      },
    })
    const outStream2 = streamXlsx([{ name: 'Pending2', rows: pendingRows2 }])
    const reader2 = outStream2.getReader()
    // Drain metadata chunks until streamSheetXmlChunks locks pendingRows2
    while (!pendingRows2.locked) {
      const { done } = await reader2.read()
      if (done) break
    }
    assert.equal(pendingRows2.locked, true)
    const pendingRead2 = reader2.read()
    await reader2.cancel('downstream-stop')
    await pendingRead2.catch(() => {
      // cancelled
    })
    reader2.releaseLock()
    await cancelOnlyDone
    await waitForUnlock(pendingRows2)
    assert.equal(cancelOnlyTriggered, true)
    assert.equal(pendingRows2.locked, false)

    // 5. Mid-batch abort during streamXlsxRows stops yielding gap/buffered rows immediately
    const sparseBytes = await writeXlsx({
      sheets: [
        {
          name: 'Gaps',
          rows: [['r0'], ...Array.from({ length: 500 }, () => []), ['r501']],
        },
      ],
    })
    const acGap = new AbortController()
    let yielded = 0
    await assert.rejects(
      async () => {
        for await (const _r of streamXlsxRows(sparseBytes, {
          includeEmptyRows: true,
          signal: acGap.signal,
        })) {
          yielded++
          if (yielded === 3) acGap.abort(new Error('stop-gap'))
        }
      },
      (err) => XlsxError.is(err) && err.code === 'ERR_XLSX_ABORTED'
    )
    assert.equal(yielded, 3)

    // 6. Streaming writers preserve exact XlsxError codes on both readable and writable sides
    await assert.rejects(
      () => collectBytes(streamXlsx([{ name: 'NaN', rows: [[Number.NaN]] }])),
      (err) =>
        XlsxError.is(err) &&
        err.code === 'ERR_XLSX_INVALID_VALUE' &&
        err.row === 0 &&
        err.column === 0
    )
    await assert.rejects(
      () =>
        collectBytes(
          streamXlsx([{ name: 'Cap', rows: [[1, 2, 3]] }], {
            limits: { maxCells: 2 },
          })
        ),
      (err) =>
        XlsxError.is(err) &&
        err.code === 'ERR_XLSX_LIMIT_EXCEEDED' &&
        err.limit === 'maxCells'
    )

    const wsPair = createXlsxWriteStream()
    const readableErrPromise = collectBytes(wsPair.readable)
    const wWriter = wsPair.writable.getWriter()
    await assert.rejects(
      () => wWriter.write([Number.NaN]),
      (err) => XlsxError.is(err) && err.code === 'ERR_XLSX_INVALID_VALUE'
    )
    wWriter.releaseLock()
    await assert.rejects(
      () => readableErrPromise,
      (err) => XlsxError.is(err) && err.code === 'ERR_XLSX_INVALID_VALUE'
    )

    // 7. Aborting inside a multi-chunk streamRows loop never leaks unhandled rejections
    const multiChunkBytes = await writeXlsx({
      sheets: [
        {
          name: 'MultiChunk',
          rows: Array.from({ length: 400 }, (_, i) => [`row-${i}`, i]),
        },
      ],
    })
    /** @type {unknown[]} */
    const unhandled = []
    /** @param {unknown} reason */
    const onUnhandled = (reason) => unhandled.push(reason)
    const hasProcess =
      typeof process !== 'undefined' && typeof process.on === 'function'
    if (hasProcess) process.on('unhandledRejection', onUnhandled)
    try {
      for (const stopAt of [1, 5, 10, 25, 50, 100]) {
        const acChunk = new AbortController()
        let seen = 0
        await assert.rejects(
          async () => {
            for await (const _row of streamXlsxRows(multiChunkBytes, {
              limits: { maxXmlChunkBytes: 512 },
              signal: acChunk.signal,
            })) {
              if (++seen === stopAt) acChunk.abort(new Error('mid-chunk'))
            }
          },
          (err) => XlsxError.is(err) && err.code === 'ERR_XLSX_ABORTED'
        )
      }
      await new Promise((r) => setTimeout(r, 10))
    } finally {
      if (hasProcess) process.off('unhandledRejection', onUnhandled)
    }
    assert.deepEqual(unhandled, [])
  })
})
