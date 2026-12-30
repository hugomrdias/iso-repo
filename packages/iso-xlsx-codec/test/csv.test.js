import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { openZip, zip } from 'iso-zip-codec'
import {
  createCsvToXlsxStream,
  createXlsxToCsvStream,
  csvToXlsx,
  streamCsvToXlsx,
  streamXlsxToCsv,
  xlsxToCsv,
} from '../src/csv.js'
import { readXlsx, streamXlsx, writeXlsx, XlsxError } from '../src/index.js'

const enc = new TextEncoder()
const dec = new TextDecoder()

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

describe('iso-xlsx-codec/csv transforms', () => {
  it('converts CSV -> XLSX preserving leading zeros and treating formula-looking strings as literal strings', async () => {
    const csv =
      'zip,account,memo,amount\r\n' +
      '00123,9007199254740993,"=SUM(A1:A2)",-42.50\r\n' +
      '07030,00001,"+cmd|\' /C calc\'!A0",100\r\n'

    const xlsxBytes = await csvToXlsx(csv, { sheetName: 'Imported' })

    // Verify no <f> formula elements exist in the worksheet XML
    const archive = await openZip(xlsxBytes)
    const sheetXml = await archive.get('xl/worksheets/sheet1.xml')?.text()
    assert.ok(sheetXml)
    assert.equal(sheetXml.includes('<f>'), false)
    assert.equal(sheetXml.includes('t="inlineStr"'), true)

    const wb = await readXlsx(xlsxBytes)
    assert.equal(wb.sheets[0].name, 'Imported')
    assert.deepEqual(wb.sheets[0].rows, [
      ['zip', 'account', 'memo', 'amount'],
      ['00123', '9007199254740993', '=SUM(A1:A2)', '-42.50'],
      ['07030', '00001', "+cmd|' /C calc'!A0", '100'],
    ])
  })

  it('supports opt-in coerceTypes (keeping leading zeros & long IDs as strings) and custom cast', async () => {
    const csv =
      'zip,bigId,count,active,date,formula\n' +
      '00123,9007199254740993,42.5,true,2025-03-15,=1+1\n'

    const coerced = await csvToXlsx(csv, { coerceTypes: true })
    const wb = await readXlsx(coerced)
    assert.deepEqual(wb.sheets[0].rows[0], [
      'zip',
      'bigId',
      'count',
      'active',
      'date',
      'formula',
    ])
    const row1 = wb.sheets[0].rows[1]
    assert.equal(row1[0], '00123')
    assert.equal(row1[1], '9007199254740993')
    assert.equal(row1[2], 42.5)
    assert.equal(row1[3], true)
    assert.ok(row1[4] instanceof Date)
    assert.equal(row1[4].toISOString(), '2025-03-15T00:00:00.000Z')
    assert.equal(row1[5], '=1+1')

    // Custom cast callback
    const custom = await csvToXlsx('a,b\n10,20\n', {
      cast: (val, ctx) => (ctx.row === 0 ? val : Number(val) * 2),
    })
    const wb2 = await readXlsx(custom)
    assert.deepEqual(wb2.sheets[0].rows, [
      ['a', 'b'],
      [20, 40],
    ])
  })

  it('converts XLSX -> CSV with escapeFormulas: true by default and exports cached formula results', async () => {
    const xlsxBytes = await writeXlsx({
      sheets: [
        {
          name: 'Ledger',
          rows: [
            ['desc', 'amount', 'total', 'date', 'err'],
            [
              '=HYPERLINK("http://evil")',
              -42.5,
              { formula: 'B2*2', value: -85 },
              new Date('2025-03-15T00:00:00.000Z'),
              { error: '#DIV/0!' },
            ],
            [
              '+1+1',
              10,
              { formula: 'CONCAT("=DANGER")', value: '=DANGER' },
              new Date('2025-03-15T08:30:00.000Z'),
              null,
            ],
          ],
        },
      ],
    })

    // Default escapeFormulas: true neutralizes dangerous strings while leaving native negative numbers unescaped
    const safeCsv = await xlsxToCsv(xlsxBytes)
    assert.equal(
      safeCsv,
      'desc,amount,total,date,err\r\n' +
        '\'=HYPERLINK(""http://evil""),-42.5,-85,2025-03-15,#DIV/0!\r\n'.replace(
          '\'=HYPERLINK(""http://evil"")',
          '"\'=HYPERLINK(""http://evil"")"'
        ) +
        "'+1+1,10,'=DANGER,2025-03-15T08:30:00.000Z\r\n"
    )

    // Configurable escapeFormulas: false
    const rawCsv = await xlsxToCsv(xlsxBytes, {
      escapeFormulas: false,
      newline: '\n',
    })
    assert.ok(rawCsv.includes('"=HYPERLINK(""http://evil"")",-42.5,-85'))
    assert.ok(rawCsv.includes('+1+1,10,=DANGER'))

    // Output as bytes
    const csvBytes = await xlsxToCsv(xlsxBytes, { output: 'bytes' })
    assert.equal(Object.getPrototypeOf(csvBytes), Uint8Array.prototype)
    assert.equal(dec.decode(csvBytes), safeCsv)
  })

  it('pipes Web Streams via createCsvToXlsxStream and createXlsxToCsvStream with explicit strict vs buffered modes', async () => {
    // 1. Streaming CSV -> XLSX via pipeThrough across arbitrary split chunks
    const csvText = 'id,city\r\n001,"São Paulo"\r\n002,"New York"\r\n'
    const csvBytes = enc.encode(csvText)
    const splitCsvStream = new ReadableStream({
      start(controller) {
        // Split every 5 bytes to cut across multi-byte UTF-8 and quotes
        for (let i = 0; i < csvBytes.byteLength; i += 5) {
          controller.enqueue(csvBytes.subarray(i, i + 5))
        }
        controller.close()
      },
    })

    const pipedXlsx = await collectBytes(
      splitCsvStream.pipeThrough(createCsvToXlsxStream({ sheetName: 'Cities' }))
    )
    const wb = await readXlsx(pipedXlsx)
    assert.equal(wb.sheets[0].name, 'Cities')
    assert.deepEqual(wb.sheets[0].rows, [
      ['id', 'city'],
      ['001', 'São Paulo'],
      ['002', 'New York'],
    ])

    // 2. Forward-only strict streaming XLSX -> CSV succeeds on metadata-first known-size writeXlsx output
    const knownSizeXlsx = await writeXlsx(
      {
        sheets: [
          { name: 'Skip', rows: [['ignored']] },
          {
            name: 'Export',
            rows: [
              ['k', 'v'],
              ['a', 1],
              ['b', 2],
            ],
          },
        ],
      },
      { sharedStrings: true }
    )
    const forwardStream = new ReadableStream({
      start(controller) {
        for (let i = 0; i < knownSizeXlsx.byteLength; i += 64) {
          controller.enqueue(knownSizeXlsx.subarray(i, i + 64))
        }
        controller.close()
      },
    })
    const strictCsvBytes = await collectBytes(
      forwardStream.pipeThrough(
        createXlsxToCsvStream({ sheet: 'Export', mode: 'strict' })
      )
    )
    assert.equal(dec.decode(strictCsvBytes), 'k,v\r\na,1\r\nb,2\r\n')

    // 3. Forward-only strict mode FAILS FAST on bit-3 streaming XLSX (never silently buffers!)
    await assert.rejects(
      () =>
        collectBytes(
          streamXlsx([{ name: 'S1', rows: [['a', 1]] }]).pipeThrough(
            createXlsxToCsvStream({ mode: 'strict' })
          )
        ),
      (err) => XlsxError.is(err) && err.code === 'ERR_XLSX_UNSUPPORTED'
    )

    // 4. Explicit mode: 'buffered' succeeds on bit-3 streaming XLSX
    const bufferedCsvBytes = await collectBytes(
      streamXlsx([
        {
          name: 'S1',
          rows: [
            ['a', 1],
            ['b', 2],
          ],
        },
      ]).pipeThrough(createXlsxToCsvStream({ mode: 'buffered' }))
    )
    assert.equal(dec.decode(bufferedCsvBytes), 'a,1\r\nb,2\r\n')

    // 5. mode: 'buffered' enforces limits.maxArchiveBytes
    await assert.rejects(
      () =>
        collectBytes(
          streamXlsx([{ name: 'S1', rows: [['a', 1]] }]).pipeThrough(
            createXlsxToCsvStream({
              mode: 'buffered',
              limits: { maxArchiveBytes: 64 },
            })
          )
        ),
      (err) =>
        XlsxError.is(err) &&
        err.code === 'ERR_XLSX_LIMIT_EXCEEDED' &&
        err.limit === 'maxArchiveBytes'
    )

    // 6. Forward-only strict mode FAILS FAST on out-of-order ZIP (worksheet before workbook.xml)
    const outOfOrder = await zip([
      {
        name: 'xl/worksheets/sheet1.xml',
        data: enc.encode(
          '<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData></worksheet>'
        ),
      },
      {
        name: '_rels/.rels',
        data: enc.encode(
          '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'
        ),
      },
      {
        name: 'xl/workbook.xml',
        data: enc.encode(
          '<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="S1" sheetId="1" r:id="rId1"/></sheets></workbook>'
        ),
      },
      {
        name: 'xl/_rels/workbook.xml.rels',
        data: enc.encode(
          '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'
        ),
      },
    ])
    const oooStream = new ReadableStream({
      start(c) {
        c.enqueue(outOfOrder)
        c.close()
      },
    })
    await assert.rejects(
      () => collectBytes(streamXlsxToCsv(oooStream, { mode: 'strict' })),
      (err) =>
        XlsxError.is(err) &&
        err.code === 'ERR_XLSX_UNSUPPORTED' &&
        err.message.includes('buffered')
    )
    // Same archive as random-access Uint8Array works seamlessly!
    assert.equal(await xlsxToCsv(outOfOrder), '1\r\n')
  })

  it('handles slow consumer cancellation cleanly on streamCsvToXlsx and streamXlsxToCsv', async () => {
    let csvChunks = 0
    async function* endlessCsv() {
      yield 'a,b\n'
      while (true) {
        csvChunks++
        await Promise.resolve()
        yield `row-${csvChunks},${csvChunks}\n`
      }
    }
    const xlsxStream = streamCsvToXlsx(endlessCsv(), { chunkSize: 512 })
    const r1 = xlsxStream.getReader()
    const first = await r1.read()
    assert.equal(first.done, false)
    await r1.cancel('done-early')
    r1.releaseLock()
    assert.ok(csvChunks < 5000)

    const bigXlsx = await writeXlsx({
      sheets: [
        {
          name: 'S1',
          rows: Array.from({ length: 500 }, (_, i) => [`label-${i}`, i]),
        },
      ],
    })
    const csvStream = streamXlsxToCsv(bigXlsx, {
      limits: { maxXmlChunkBytes: 512 },
    })
    const r2 = csvStream.getReader()
    const firstCsv = await r2.read()
    assert.equal(firstCsv.done, false)
    await r2.cancel('stop-csv')
    r2.releaseLock()
  })

  it('rejects late styles.xml in strict mode, resolves pipeTo cleanly on early sheet completion, and releases upstream locks on abort or formatValue errors', async () => {
    // 1. Late styles.xml after target worksheet rejected in strict mode (no silent serial numbers!)
    const lateStyles = await zip([
      {
        name: '_rels/.rels',
        data: enc.encode(
          '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'
        ),
      },
      {
        name: 'xl/workbook.xml',
        data: enc.encode(
          '<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="S1" sheetId="1" r:id="rId1"/></sheets></workbook>'
        ),
      },
      {
        name: 'xl/_rels/workbook.xml.rels',
        data: enc.encode(
          '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>'
        ),
      },
      {
        name: 'xl/worksheets/sheet1.xml',
        data: enc.encode(
          '<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" s="1"><v>45658</v></c></row></sheetData></worksheet>'
        ),
      },
      {
        name: 'xl/styles.xml',
        data: enc.encode(
          '<?xml version="1.0"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>'
        ),
      },
    ])
    /** @param {Uint8Array} bytes */
    const makeStream = (bytes) =>
      new ReadableStream({
        start(c) {
          c.enqueue(bytes)
          c.close()
        },
      })

    await assert.rejects(
      () =>
        collectBytes(
          streamXlsxToCsv(makeStream(lateStyles), { mode: 'strict' })
        ),
      (err) => XlsxError.is(err) && err.code === 'ERR_XLSX_UNSUPPORTED'
    )
    // mode: 'buffered' parses styles.xml first and formats date properly
    assert.equal(
      dec.decode(
        await collectBytes(
          streamXlsxToCsv(makeStream(lateStyles), { mode: 'buffered' })
        )
      ),
      '2025-01-01\r\n'
    )

    // 2. source.pipeTo(pair.writable) resolves cleanly when strict mode finishes an early sheet before trailing ZIP bytes
    const multiSheet = await writeXlsx({
      sheets: [
        {
          name: 'First',
          rows: [
            ['a', 1],
            ['b', 2],
          ],
        },
        {
          name: 'Trailing',
          rows: Array.from({ length: 100 }, (_, i) => [`x-${i}`, i]),
        },
      ],
    })
    const chunkedSource = new ReadableStream({
      start(c) {
        for (let i = 0; i < multiSheet.byteLength; i += 64) {
          c.enqueue(multiSheet.subarray(i, i + 64))
        }
        c.close()
      },
    })
    const pair = createXlsxToCsvStream({ sheet: 'First', mode: 'strict' })
    const [csvOut] = await Promise.all([
      collectBytes(pair.readable),
      chunkedSource.pipeTo(pair.writable),
    ])
    assert.equal(dec.decode(csvOut), 'a,1\r\nb,2\r\n')

    // 3. Aborting streamCsvToXlsx with an in-flight upstream ReadableStream unlocks it
    let csvCancelled = false
    const { promise: csvCancelDone, resolve: resolveCsvCancel } =
      Promise.withResolvers()
    const pendingCsv = new ReadableStream({
      start() {
        // never emits
      },
      cancel() {
        csvCancelled = true
        resolveCsvCancel(undefined)
      },
    })
    const ac1 = new AbortController()
    const s1 = streamCsvToXlsx(pendingCsv, { signal: ac1.signal })
    const r1 = s1.getReader()
    // Deterministically drain metadata chunks until iterateCsvSource locks pendingCsv
    while (!pendingCsv.locked) {
      const { done } = await r1.read()
      if (done) break
    }
    assert.equal(pendingCsv.locked, true)
    const p1 = r1.read()
    ac1.abort(new Error('abort-csv'))
    await assert.rejects(() => p1)
    r1.releaseLock()
    await csvCancelDone
    await waitForUnlock(pendingCsv)
    assert.equal(csvCancelled, true)
    assert.equal(pendingCsv.locked, false)

    // 4. Aborting streamXlsxToCsv (buffered & strict) with an in-flight upstream ReadableStream unlocks it
    for (const mode of /** @type {const} */ (['buffered', 'strict'])) {
      let cancelled = false
      const { promise: cancelDone, resolve: resolveCancel } =
        Promise.withResolvers()
      const pendingXlsx = new ReadableStream({
        start() {
          // never emits
        },
        cancel() {
          cancelled = true
          resolveCancel(undefined)
        },
      })
      const ac = new AbortController()
      const s = streamXlsxToCsv(pendingXlsx, { mode, signal: ac.signal })
      const r = s.getReader()
      const p = r.read()
      while (!pendingXlsx.locked) {
        await new Promise((res) => setTimeout(res, 2))
      }
      ac.abort(new Error(`abort-${mode}`))
      await assert.rejects(() => p)
      r.releaseLock()
      await cancelDone
      await waitForUnlock(pendingXlsx)
      assert.equal(cancelled, true)
      assert.equal(pendingXlsx.locked, false)
    }

    // 5. Throwing inside formatValue cancels and unlocks an open upstream ReadableStream
    let fmtCancelled = false
    let fmtOffset = 0
    const fmtSource = new ReadableStream({
      pull(c) {
        if (fmtOffset >= multiSheet.byteLength) {
          c.close()
          return
        }
        const next = Math.min(fmtOffset + 64, multiSheet.byteLength)
        c.enqueue(multiSheet.subarray(fmtOffset, next))
        fmtOffset = next
      },
      cancel() {
        fmtCancelled = true
      },
    })
    await assert.rejects(
      () =>
        collectBytes(
          streamXlsxToCsv(fmtSource, {
            mode: 'strict',
            formatValue() {
              throw new Error('formatter-boom')
            },
          })
        ),
      (err) => XlsxError.is(err)
    )
    assert.equal(fmtCancelled, true)
    assert.equal(fmtSource.locked, false)

    // 6. Downstream reader.cancel() (without AbortSignal) immediately interrupts in-flight upstream streams in streamCsvToXlsx & streamXlsxToCsv
    let csvDownstreamCancelled = false
    const { promise: csvDownstreamDone, resolve: resolveCsvDownstream } =
      Promise.withResolvers()
    const pendingCsv2 = new ReadableStream({
      start() {
        // never emits
      },
      cancel() {
        csvDownstreamCancelled = true
        resolveCsvDownstream(undefined)
      },
    })
    const csvToXlsxOut = streamCsvToXlsx(pendingCsv2)
    const rCsv = csvToXlsxOut.getReader()
    // Drain metadata chunks until iterateCsvSource locks pendingCsv2
    while (!pendingCsv2.locked) {
      const { done } = await rCsv.read()
      if (done) break
    }
    assert.equal(pendingCsv2.locked, true)
    const pendingCsvRead = rCsv.read()
    await rCsv.cancel('stop-downstream')
    await pendingCsvRead.catch(() => {
      // cancelled
    })
    rCsv.releaseLock()
    await csvDownstreamDone
    await waitForUnlock(pendingCsv2)
    assert.equal(csvDownstreamCancelled, true)
    assert.equal(pendingCsv2.locked, false)

    for (const mode of /** @type {const} */ (['buffered', 'strict'])) {
      let xlsxDownstreamCancelled = false
      const pendingXlsx2 = new ReadableStream({
        start() {
          // never emits
        },
        cancel() {
          xlsxDownstreamCancelled = true
        },
      })
      const xlsxToCsvOut = streamXlsxToCsv(pendingXlsx2, { mode })
      const rXlsx = xlsxToCsvOut.getReader()
      const readPromise = rXlsx.read()
      while (!pendingXlsx2.locked) {
        await new Promise((res) => setTimeout(res, 2))
      }
      await rXlsx.cancel('stop-downstream')
      await readPromise.catch(() => {
        // resolved as done or cancelled
      })
      rXlsx.releaseLock()
      assert.equal(xlsxDownstreamCancelled, true)
      assert.equal(pendingXlsx2.locked, false)
    }

    // 7. Malformed CSV errors surface as XlsxError('ERR_XLSX_INVALID_VALUE') on both csvToXlsx and createCsvToXlsxStream
    await assert.rejects(
      () => csvToXlsx('"unclosed quote'),
      (err) => XlsxError.is(err) && err.code === 'ERR_XLSX_INVALID_VALUE'
    )
    const csvPair = createCsvToXlsxStream()
    const csvReadErr = collectBytes(csvPair.readable)
    const csvWriter = csvPair.writable.getWriter()
    await csvWriter.write('"unclosed')
    await assert.rejects(
      () => csvWriter.close(),
      (err) => XlsxError.is(err) && err.code === 'ERR_XLSX_INVALID_VALUE'
    )
    csvWriter.releaseLock()
    await assert.rejects(
      () => csvReadErr,
      (err) => XlsxError.is(err) && err.code === 'ERR_XLSX_INVALID_VALUE'
    )
  })
})
