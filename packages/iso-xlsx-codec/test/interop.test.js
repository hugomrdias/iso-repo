import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  readXlsx as hucreReadXlsx,
  writeXlsx as hucreWriteXlsx,
} from 'hucre/xlsx'
import { xlsxToCsv } from '../src/csv.js'
import { readXlsx, streamXlsx, writeXlsx } from '../src/index.js'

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

describe('iso-xlsx-codec <-> hucre interoperability', () => {
  it('hucre reads buffered (inlineStr & sharedStrings) and streaming XLSX files written by iso-xlsx-codec', async () => {
    const dt = new Date('2025-06-01T00:00:00.000Z')
    const sampleRows = [
      ['Name', 'Amount', 'Active', 'Date', 'Literal'],
      ['Alice', 123.45, true, dt, '=NOT_A_FORMULA'],
      ['Bob', -50, false, dt, '00123'],
    ]

    // 1. Buffered inlineStr
    const bufferedInline = await writeXlsx({
      sheets: [
        { name: 'Orders', rows: sampleRows },
        { name: 'Meta', rows: [['version', 1]] },
      ],
    })
    const hInline = await hucreReadXlsx(bufferedInline)
    assert.equal(hInline.sheets.length, 2)
    assert.equal(hInline.sheets[0].name, 'Orders')
    assert.equal(hInline.sheets[0].rows[0][0], 'Name')
    assert.equal(hInline.sheets[0].rows[1][0], 'Alice')
    assert.equal(hInline.sheets[0].rows[1][1], 123.45)
    assert.equal(hInline.sheets[0].rows[1][2], true)
    assert.equal(hInline.sheets[0].rows[1][4], '=NOT_A_FORMULA')
    assert.equal(hInline.sheets[1].name, 'Meta')
    assert.deepEqual(hInline.sheets[1].rows[0], ['version', 1])

    // 2. Buffered sharedStrings + styles + merges + freeze
    const bufferedSs = await writeXlsx(
      {
        sheets: [
          {
            name: 'Styled',
            freeze: { rows: 1 },
            columns: [{ width: 20 }],
            merges: ['A1:B1'],
            rows: [
              [{ value: 'Header', style: { font: { bold: true } } }],
              ['Alice', 100],
              ['Alice', 200],
            ],
          },
        ],
      },
      { sharedStrings: true }
    )
    const hSs = await hucreReadXlsx(bufferedSs)
    assert.equal(hSs.sheets[0].name, 'Styled')
    assert.equal(hSs.sheets[0].rows[0][0], 'Header')
    assert.equal(hSs.sheets[0].rows[1][0], 'Alice')
    assert.equal(hSs.sheets[0].rows[2][1], 200)

    // 3. Streaming streamXlsx (bit-3 data descriptors + inlineStr)
    const streamed = await collectBytes(
      streamXlsx([
        { name: 'Streamed', rows: sampleRows },
        { name: 'Second', rows: [['ok', true]] },
      ])
    )
    const hStreamed = await hucreReadXlsx(streamed)
    assert.equal(hStreamed.sheets.length, 2)
    assert.equal(hStreamed.sheets[0].name, 'Streamed')
    assert.equal(hStreamed.sheets[0].rows[1][0], 'Alice')
    assert.equal(hStreamed.sheets[0].rows[1][1], 123.45)
    assert.equal(hStreamed.sheets[0].rows[2][4], '00123')
    assert.deepEqual(hStreamed.sheets[1].rows[0], ['ok', true])
  })

  it('iso-xlsx-codec cleanly reads XLSX files written by hucre', async () => {
    const dt = new Date('2025-07-20T00:00:00.000Z')
    const hucreBytes = await hucreWriteXlsx({
      sheets: [
        {
          name: 'FromHucre',
          rows: [
            ['Product', 'Price', 'InStock', 'LaunchDate'],
            ['Widget', 19.99, true, dt],
            ['Gadget', 49.5, false, dt],
          ],
        },
        {
          name: 'Summary',
          rows: [['Total', 69.49]],
        },
      ],
    })

    const wb = await readXlsx(hucreBytes)
    assert.equal(wb.sheets.length, 2)
    assert.equal(wb.sheets[0].name, 'FromHucre')
    assert.deepEqual(wb.sheets[0].rows[0], [
      'Product',
      'Price',
      'InStock',
      'LaunchDate',
    ])
    assert.equal(wb.sheets[0].rows[1][0], 'Widget')
    assert.equal(wb.sheets[0].rows[1][1], 19.99)
    assert.equal(wb.sheets[0].rows[1][2], true)
    assert.ok(wb.sheets[0].rows[1][3] instanceof Date)
    assert.equal(
      wb.sheets[0].rows[1][3].toISOString(),
      '2025-07-20T00:00:00.000Z'
    )
    assert.deepEqual(wb.sheets[1].rows[0], ['Total', 69.49])

    const csv = await xlsxToCsv(hucreBytes, { sheet: 'Summary' })
    assert.equal(csv, 'Total,69.49\r\n')
  })
})
