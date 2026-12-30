import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { openZip, zip } from 'iso-zip-codec'
import {
  dateToExcelSerial,
  decodeCellRef,
  encodeCellRef,
  excelSerialToDate,
  openXlsx,
  readXlsx,
  readXlsxObjects,
  writeXlsx,
  XlsxError,
} from '../src/index.js'

const enc = new TextEncoder()

/**
 * Helper to create a minimal raw OOXML archive from custom entries.
 *
 * @param {Record<string, string>} files
 */
function makeRawXlsx(files) {
  return zip(
    Object.entries(files).map(([name, text]) => ({
      name,
      data: enc.encode(text),
      method: 'deflate',
    }))
  )
}

describe('iso-xlsx-codec coordinates, dates, and roundtrip', () => {
  it('encodes and decodes A1 cell references including Excel boundary XFD1048576', () => {
    assert.equal(encodeCellRef(0, 0), 'A1')
    assert.equal(encodeCellRef(0, 25), 'Z1')
    assert.equal(encodeCellRef(9, 26), 'AA10')
    assert.equal(encodeCellRef(1_048_575, 16_383), 'XFD1048576')

    assert.deepEqual(decodeCellRef('A1'), { row: 0, col: 0 })
    assert.deepEqual(decodeCellRef('aa10'), { row: 9, col: 26 })
    assert.deepEqual(decodeCellRef('$B$2'), { row: 1, col: 1 })
    assert.deepEqual(decodeCellRef('XFD1048576'), {
      row: 1_048_575,
      col: 16_383,
    })

    for (const bad of ['', 'A', '1', 'A0', 'A01', 'XFE1', 'A1048577', '1A']) {
      assert.throws(
        () => decodeCellRef(bad),
        (err) => XlsxError.is(err) && err.code === 'ERR_XLSX_INVALID_CELL_REF'
      )
    }
    assert.throws(
      () => encodeCellRef(-1, 0),
      (err) => XlsxError.is(err) && err.code === 'ERR_XLSX_INVALID_CELL_REF'
    )
    assert.throws(
      () => encodeCellRef(0, 16_384),
      (err) => XlsxError.is(err) && err.code === 'ERR_XLSX_INVALID_CELL_REF'
    )
  })

  it('converts 1900 and 1904 Excel serial dates with fractional precision and explicit serial 60 policy', () => {
    // 1900 system
    assert.equal(dateToExcelSerial(new Date('1900-01-01T00:00:00.000Z')), 1)
    assert.equal(dateToExcelSerial(new Date('1900-02-28T00:00:00.000Z')), 59)
    assert.equal(dateToExcelSerial(new Date('1900-03-01T00:00:00.000Z')), 61)
    assert.equal(dateToExcelSerial(new Date('1970-01-01T00:00:00.000Z')), 25569)
    assert.equal(
      dateToExcelSerial(new Date('2024-06-15T12:00:00.000Z')),
      45458.5
    )

    assert.equal(excelSerialToDate(1).toISOString(), '1900-01-01T00:00:00.000Z')
    assert.equal(
      excelSerialToDate(59.5).toISOString(),
      '1900-02-28T12:00:00.000Z'
    )
    assert.equal(
      excelSerialToDate(61).toISOString(),
      '1900-03-01T00:00:00.000Z'
    )
    assert.equal(
      excelSerialToDate(45458.5).toISOString(),
      '2024-06-15T12:00:00.000Z'
    )
    // Fractional second accuracy (no 1ms IEEE-754 drift)
    const secDate = new Date('2024-01-01T00:00:01.000Z')
    assert.equal(
      excelSerialToDate(dateToExcelSerial(secDate)).toISOString(),
      '2024-01-01T00:00:01.000Z'
    )

    // Fictitious serial 60 (1900-02-29)
    assert.throws(
      () => excelSerialToDate(60),
      (err) => XlsxError.is(err) && err.code === 'ERR_XLSX_INVALID_VALUE'
    )
    assert.throws(
      () => excelSerialToDate(60.5),
      (err) => XlsxError.is(err) && err.code === 'ERR_XLSX_INVALID_VALUE'
    )
    assert.equal(excelSerialToDate(60, { serial60: 'null' }), null)
    assert.equal(
      excelSerialToDate(60.5, { serial60: 'feb28' }).toISOString(),
      '1900-02-28T12:00:00.000Z'
    )
    assert.equal(
      excelSerialToDate(60.5, { serial60: 'mar1' }).toISOString(),
      '1900-03-01T12:00:00.000Z'
    )

    // 1904 system
    assert.equal(
      dateToExcelSerial(new Date('1904-01-01T00:00:00.000Z'), {
        date1904: true,
      }),
      0
    )
    assert.equal(
      excelSerialToDate(60, { date1904: true }).toISOString(),
      '1904-03-01T00:00:00.000Z'
    )

    // Time-only serials [0, 1) round-trip cleanly; negative serials (< 1899-12-31) reject
    const timeOnly = excelSerialToDate(0.5)
    assert.equal(timeOnly.toISOString(), '1899-12-31T12:00:00.000Z')
    assert.equal(dateToExcelSerial(timeOnly), 0.5)

    // Pre-epoch dates reject with ERR_XLSX_INVALID_VALUE (no negative serials)
    assert.throws(
      () => dateToExcelSerial(new Date('1850-01-01T00:00:00.000Z')),
      (err) => XlsxError.is(err) && err.code === 'ERR_XLSX_INVALID_VALUE'
    )
    assert.throws(
      () =>
        dateToExcelSerial(new Date('1903-12-31T00:00:00.000Z'), {
          date1904: true,
        }),
      (err) => XlsxError.is(err) && err.code === 'ERR_XLSX_INVALID_VALUE'
    )

    // Out-of-range serials reject with ERR_XLSX_INVALID_VALUE (never Invalid Date)
    for (const badSerial of [1e12, -1e12]) {
      assert.throws(
        () => excelSerialToDate(badSerial),
        (err) => XlsxError.is(err) && err.code === 'ERR_XLSX_INVALID_VALUE'
      )
      assert.throws(
        () => excelSerialToDate(badSerial, { date1904: true }),
        (err) => XlsxError.is(err) && err.code === 'ERR_XLSX_INVALID_VALUE'
      )
    }
  })

  it('round-trips all value types, formulas (without evaluation), errors, dates, and styles', async () => {
    const dt = new Date('2025-03-15T14:30:45.000Z')
    const day = new Date('2025-03-15T00:00:00.000Z')

    const bytes = await writeXlsx({
      sheets: [
        {
          name: 'Summary',
          columns: [{ width: 20 }, { width: 15 }, { width: 12, hidden: true }],
          freeze: { rows: 1, columns: 1 },
          merges: ['A1:B1', { startRow: 5, startCol: 0, endRow: 5, endCol: 2 }],
          autoFilter: 'A2:D4',
          rows: [
            [
              {
                value: 'Report Title',
                style: {
                  font: {
                    name: 'Arial',
                    size: 14,
                    bold: true,
                    italic: true,
                    underline: true,
                    color: '#1F4E79',
                  },
                  fill: { color: '#D9E1F2' },
                  alignment: {
                    horizontal: 'center',
                    vertical: 'center',
                    wrapText: true,
                  },
                },
              },
            ],
            [
              '  leading & trailing  ',
              42.5,
              -0,
              true,
              false,
              day,
              dt,
              null,
              'after-null',
            ],
            [
              { formula: '=SUM(B2:B2)', value: 42.5 },
              { formula: 'UPPER("hi")', value: 'HI' },
              { formula: '1=1', value: true },
              { formula: '1/0', value: { error: '#DIV/0!' } },
              { formula: 'NOW()', value: null },
              { error: '#N/A' },
              {
                value: 1234.5,
                style: { numFmt: '#,##0.00 "days"' },
              },
            ],
            [
              'control:\u0007\u001F literal:_x000A_ xml:<>&"\r\n',
              'emoji: 🚀🎉',
            ],
          ],
        },
      ],
    })

    // Unaliased plain Uint8Array
    assert.equal(Object.getPrototypeOf(bytes), Uint8Array.prototype)

    const wb = await readXlsx(bytes)
    assert.equal(wb.date1904, false)
    assert.equal(wb.sheets.length, 1)

    const s = wb.sheets[0]
    assert.equal(s.name, 'Summary')
    assert.deepEqual(s.merges, ['A1:B1', 'A6:C6'])
    assert.equal(s.rows[0][0], 'Report Title')
    assert.equal(s.rows[1][0], '  leading & trailing  ')
    assert.equal(s.rows[1][1], 42.5)
    assert.equal(s.rows[1][2], 0)
    assert.equal(s.rows[1][3], true)
    assert.equal(s.rows[1][4], false)
    assert.ok(s.rows[1][5] instanceof Date)
    assert.equal(s.rows[1][5].toISOString(), '2025-03-15T00:00:00.000Z')
    assert.ok(s.rows[1][6] instanceof Date)
    assert.equal(s.rows[1][6].toISOString(), '2025-03-15T14:30:45.000Z')
    assert.equal(s.rows[1][7], null)
    assert.equal(s.rows[1][8], 'after-null')

    // Formulas preserved without evaluation
    assert.deepEqual(s.rows[2][0], { formula: 'SUM(B2:B2)', value: 42.5 })
    assert.deepEqual(s.rows[2][1], { formula: 'UPPER("hi")', value: 'HI' })
    assert.deepEqual(s.rows[2][2], { formula: '1=1', value: true })
    assert.deepEqual(s.rows[2][3], {
      formula: '1/0',
      value: { error: '#DIV/0!' },
    })
    assert.deepEqual(s.rows[2][4], { formula: 'NOW()', value: null })
    assert.deepEqual(s.rows[2][5], { error: '#N/A' })
    // Custom format `#,##0.00 "days"` must NOT be mistaken for a date!
    assert.equal(s.rows[2][6], 1234.5)

    // Control chars, literal _x000A_, XML entities, CR/LF, emoji
    assert.equal(
      s.rows[3][0],
      'control:\u0007\u001F literal:_x000A_ xml:<>&"\r\n'
    )
    assert.equal(s.rows[3][1], 'emoji: 🚀🎉')
  })

  it('guarantees formula-injection safety: ordinary JS strings never serialize as <f>', async () => {
    const dangerous = [
      '=SUM(A1:A10)',
      "+cmd|' /C calc'!A0",
      "-2+3+cmd|' /C calc'!A0",
      "@SUM(1+1)*cmd|' /C calc'!A0",
    ]

    for (const sharedStrings of [false, true]) {
      const bytes = await writeXlsx(
        { sheets: [{ name: 'Safe', rows: [dangerous] }] },
        { sharedStrings }
      )
      const archive = await openZip(bytes)
      const sheetXml = await archive.get('xl/worksheets/sheet1.xml')?.text()
      assert.ok(sheetXml)
      assert.equal(sheetXml.includes('<f>'), false)
      assert.equal(sheetXml.includes('<f '), false)

      const wb = await readXlsx(bytes)
      assert.deepEqual(wb.sheets[0].rows[0], dangerous)
    }
  })

  it('round-trips sharedStrings deduplication and reads rich-text <r><t> + <rPh> + 1904 dates + ISO t="d"', async () => {
    const bytes = await writeXlsx(
      {
        date1904: true,
        sheets: [
          {
            name: 'Dedup',
            rows: [
              ['repeated', 'unique', new Date('2020-05-01T00:00:00.000Z')],
              ['repeated', 'repeated', '  spaced  '],
            ],
          },
        ],
      },
      { sharedStrings: true }
    )

    const archive = await openZip(bytes)
    const ssXml = await archive.get('xl/sharedStrings.xml')?.text()
    assert.ok(ssXml)
    assert.ok(ssXml.includes('count="5"'))
    assert.ok(ssXml.includes('uniqueCount="3"'))

    const wb = await readXlsx(bytes)
    assert.equal(wb.date1904, true)
    assert.equal(wb.sheets[0].rows[0][0], 'repeated')
    assert.equal(wb.sheets[0].rows[1][1], 'repeated')
    assert.equal(wb.sheets[0].rows[1][2], '  spaced  ')
    assert.ok(wb.sheets[0].rows[0][2] instanceof Date)
    assert.equal(
      wb.sheets[0].rows[0][2].toISOString(),
      '2020-05-01T00:00:00.000Z'
    )

    // Hand-crafted workbook with non-standard paths, rich-text sharedStrings,
    // phonetic <rPh>, built-in numFmtId 14 & 45, ISO date t="d", serial 60,
    // and untrusted huge <dimension>
    const raw = await makeRawXlsx({
      '_rels/.rels': `<?xml version="1.0" encoding="UTF-8"?>
        <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
          <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="custom/book.xml"/>
        </Relationships>`,
      'custom/book.xml': `<?xml version="1.0" encoding="UTF-8"?>
        <x:workbook xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
          <x:sheets><x:sheet name="CustomTab" sheetId="1" r:id="rId9"/></x:sheets>
        </x:workbook>`,
      'custom/_rels/book.xml.rels': `<?xml version="1.0" encoding="UTF-8"?>
        <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
          <Relationship Id="rId9" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="tabs/tab9.xml"/>
          <Relationship Id="rId10" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="/custom/s.xml"/>
          <Relationship Id="rId11" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="ss.xml"/>
        </Relationships>`,
      'custom/s.xml': `<?xml version="1.0" encoding="UTF-8"?>
        <styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
          <cellStyleXfs count="1"><xf numFmtId="14"/></cellStyleXfs>
          <cellXfs count="3">
            <xf numFmtId="0"/>
            <xf numFmtId="14"/>
            <xf numFmtId="45"/>
          </cellXfs>
        </styleSheet>`,
      'custom/ss.xml': `<?xml version="1.0" encoding="UTF-8"?>
        <sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="1" uniqueCount="1">
          <si>
            <r><rPr><b/></rPr><t xml:space="preserve">Hello </t></r>
            <r><t>World_x0021_</t></r>
            <rPh sb="0" eb="5"><t>PHONETIC_SKIP</t></rPh>
          </si>
        </sst>`,
      'custom/tabs/tab9.xml': `<?xml version="1.0" encoding="UTF-8"?>
        <x:worksheet xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
          <x:dimension ref="A1:XFD1048576"/>
          <x:sheetData>
            <x:row r="1">
              <x:c r="A1" t="s"><x:v>0</x:v></x:c>
              <x:c r="C1" s="1"><x:v>45292</x:v></x:c>
              <x:c r="D1" t="d"><x:v>2024-07-04T00:00:00.000Z</x:v></x:c>
            </x:row>
            <x:row r="3">
              <x:c r="AA3" s="1"><x:v>60</x:v></x:c>
            </x:row>
          </x:sheetData>
        </x:worksheet>`,
    })

    // Default serial60: 'error' rejects cell AA3
    await assert.rejects(
      () => readXlsx(raw),
      (err) => XlsxError.is(err) && err.code === 'ERR_XLSX_INVALID_VALUE'
    )

    // With serial60: 'raw', AA3 stays 60 and untrusted <dimension> is ignored
    const parsed = await readXlsx(raw, { serial60: 'raw' })
    assert.equal(parsed.sheets[0].name, 'CustomTab')
    assert.equal(parsed.sheets[0].rows.length, 3)
    assert.equal(parsed.sheets[0].rows[0][0], 'Hello World!')
    assert.equal(parsed.sheets[0].rows[0][1], null)
    assert.ok(parsed.sheets[0].rows[0][2] instanceof Date)
    assert.equal(
      parsed.sheets[0].rows[0][2].toISOString(),
      '2024-01-01T00:00:00.000Z'
    )
    assert.ok(parsed.sheets[0].rows[0][3] instanceof Date)
    assert.equal(
      parsed.sheets[0].rows[0][3].toISOString(),
      '2024-07-04T00:00:00.000Z'
    )
    assert.deepEqual(parsed.sheets[0].rows[1], [])
    assert.equal(parsed.sheets[0].rows[2].length, 27)
    assert.equal(parsed.sheets[0].rows[2][26], 60)
  })

  it('selectively reads only the requested sheet via ZipRandomAccessSource without touching other sheets', async () => {
    const bigRow = Array.from(
      { length: 10 },
      (_, i) => `sheet-payload-data-${i}-xxxxxxxxxxxx`
    )
    // Use STORE so untouched sheets exceed the 64 KiB ZIP EOCD tail scan window
    const bytes = await writeXlsx(
      {
        sheets: [
          { name: 'Alpha', rows: Array.from({ length: 120 }, () => bigRow) },
          { name: 'Beta', rows: Array.from({ length: 120 }, () => bigRow) },
          { name: 'Target', rows: [['found', 999]] },
          { name: 'Delta', rows: Array.from({ length: 120 }, () => bigRow) },
        ],
      },
      { method: 'store' }
    )

    // Locate byte ranges of Alpha & Beta (well ahead of the 64 KiB EOCD tail window)
    const zipArchive = await openZip(bytes)
    const earlyUntouched = [
      'xl/worksheets/sheet1.xml',
      'xl/worksheets/sheet2.xml',
    ].map((name) => {
      const entry = zipArchive.get(name)
      assert.ok(entry)
      return {
        name: entry.name,
        start: entry.localHeaderOffset,
        end: entry.localHeaderOffset + 30 + entry.compressedSize,
      }
    })

    /** @type {Array<{ start: number, end: number }>} */
    const readRanges = []
    const spySource = {
      size: bytes.byteLength,
      /** @param {number} offset @param {number} length */
      read(offset, length) {
        readRanges.push({ start: offset, end: offset + length })
        return bytes.subarray(offset, offset + length)
      },
    }

    const wb = await openXlsx(spySource)
    assert.deepEqual(wb.sheetNames, ['Alpha', 'Beta', 'Target', 'Delta'])

    const sheet = await wb.readSheet('Target')
    assert.deepEqual(sheet.rows, [['found', 999]])

    // Verify no byte range read overlaps untouched Alpha/Beta worksheet bodies
    for (const u of earlyUntouched) {
      for (const r of readRanges) {
        const overlapsBody =
          r.start < u.end && r.end > u.start + 30 + u.name.length
        assert.equal(
          overlapsBody,
          false,
          `Unexpected read overlapping untouched ${u.name}`
        )
      }
    }

    // Also verify DEFLATE decompression is only invoked for metadata + selected sheet
    const deflated = await writeXlsx({
      sheets: [
        { name: 'S1', rows: [['a']] },
        { name: 'S2', rows: [['b']] },
        { name: 'S3', rows: [['c']] },
        { name: 'S4', rows: [['d']] },
        { name: 'S5', rows: [['e']] },
      ],
    })
    let inflateCount = 0
    const countingCodec = {
      createInflateStream() {
        inflateCount++
        return /** @type {TransformStream<Uint8Array, Uint8Array>} */ (
          /** @type {unknown} */ (new DecompressionStream('deflate-raw'))
        )
      },
    }
    const partial = await readXlsx(deflated, {
      sheets: [2],
      codec: countingCodec,
    })
    assert.equal(partial.sheets.length, 1)
    assert.equal(partial.sheets[0].name, 'S3')
    assert.deepEqual(partial.sheets[0].rows, [['c']])
    // 4 metadata parts (_rels/.rels, workbook.xml, workbook.xml.rels, styles.xml) + 1 sheet = 5
    assert.equal(inflateCount, 5)
  })

  it('maps header rows to objects safely without __proto__ / constructor / prototype pollution', async () => {
    const bytes = await writeXlsx({
      sheets: [
        {
          name: 'Users',
          rows: [
            ['name', '__proto__', 'constructor', 'prototype'],
            ['Alice', 'safe-proto', 'safe-ctor', 'safe-prototype'],
          ],
        },
      ],
    })

    const objs = await readXlsxObjects(bytes)
    assert.equal(objs.length, 1)
    assert.equal(
      /** @type {Record<string, unknown>} */ ({}).polluted,
      undefined
    )
    assert.equal(Object.getPrototypeOf(objs[0]), Object.prototype)
    assert.equal(objs[0].name, 'Alice')
    assert.equal(
      Object.getOwnPropertyDescriptor(objs[0], '__proto__')?.value,
      'safe-proto'
    )
    assert.equal(
      Object.getOwnPropertyDescriptor(objs[0], 'constructor')?.value,
      'safe-ctor'
    )
    assert.equal(
      Object.getOwnPropertyDescriptor(objs[0], 'prototype')?.value,
      'safe-prototype'
    )

    const nullProtoObjs = await readXlsxObjects(bytes, { nullPrototype: true })
    assert.equal(Object.getPrototypeOf(nullProtoObjs[0]), null)
    assert.equal(
      Object.getOwnPropertyDescriptor(nullProtoObjs[0], '__proto__')?.value,
      'safe-proto'
    )
  })

  it('prevents OOXML _xHHHH_ adjacent escape collisions, handles empty shared-formula followers, validates UTC ISO t="d" dates, and honors skipEmptyRows: false in object mode', async () => {
    // 1. OOXML _xHHHH_ escape collision with adjacent encoded characters
    const trickyStrings = [
      '_x0041\u0001',
      '_x0041_x0042\u0001',
      '_x0041\uFFFE',
      '_x005F_x0041\u0007',
    ]
    for (const sharedStrings of [false, true]) {
      const bytes = await writeXlsx(
        { sheets: [{ name: 'Esc', rows: [trickyStrings] }] },
        { sharedStrings }
      )
      const wb = await readXlsx(bytes)
      assert.deepEqual(wb.sheets[0].rows[0], trickyStrings)
    }

    // 2. Empty <f/> shared-formula follower returns cached value & round-trips cleanly
    const sharedFormulaXlsx = await makeRawXlsx({
      '_rels/.rels': `<?xml version="1.0" encoding="UTF-8"?>
        <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
          <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
        </Relationships>`,
      'xl/workbook.xml': `<?xml version="1.0" encoding="UTF-8"?>
        <workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
          <sheets><sheet name="S1" sheetId="1" r:id="rId1"/></sheets>
        </workbook>`,
      'xl/_rels/workbook.xml.rels': `<?xml version="1.0" encoding="UTF-8"?>
        <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
          <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
        </Relationships>`,
      'xl/worksheets/sheet1.xml': `<?xml version="1.0" encoding="UTF-8"?>
        <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
          <sheetData>
            <row r="1"><c r="A1"><f t="shared" si="0" ref="A1:A2">1+2</f><v>3</v></c></row>
            <row r="2"><c r="A2"><f t="shared" si="0"/><v>3</v></c></row>
            <row r="3"><c r="A3"><f t="shared" si="0"/></c></row>
          </sheetData>
        </worksheet>`,
    })
    const sfWb = await readXlsx(sharedFormulaXlsx)
    assert.deepEqual(sfWb.sheets[0].rows[0], [{ formula: '1+2', value: 3 }])
    assert.deepEqual(sfWb.sheets[0].rows[1], [3])
    // Re-writing decoded workbook must succeed without rejecting empty formula
    const rewritten = await writeXlsx({
      sheets: [{ name: 'S1', rows: sfWb.sheets[0].rows }],
    })
    const reread = await readXlsx(rewritten)
    assert.deepEqual(reread.sheets[0].rows[1], [3])

    // 3. Timezone-independent UTC ISO t="d" parsing & calendar date validation
    const isoDateXlsx = await makeRawXlsx({
      '_rels/.rels': `<?xml version="1.0" encoding="UTF-8"?>
        <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
          <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
        </Relationships>`,
      'xl/workbook.xml': `<?xml version="1.0" encoding="UTF-8"?>
        <workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
          <sheets><sheet name="S1" sheetId="1" r:id="rId1"/></sheets>
        </workbook>`,
      'xl/_rels/workbook.xml.rels': `<?xml version="1.0" encoding="UTF-8"?>
        <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
          <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
        </Relationships>`,
      'xl/worksheets/sheet1.xml': `<?xml version="1.0" encoding="UTF-8"?>
        <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
          <sheetData>
            <row r="1">
              <c r="A1" t="d"><v>2025-03-15</v></c>
              <c r="B1" t="d"><v>2025-03-15T10:20:30</v></c>
              <c r="C1" t="d"><v>2025-03-15T12:20:30+02:00</v></c>
            </row>
          </sheetData>
        </worksheet>`,
    })
    const isoWb = await readXlsx(isoDateXlsx)
    assert.ok(isoWb.sheets[0].rows[0][0] instanceof Date)
    assert.equal(
      isoWb.sheets[0].rows[0][0].toISOString(),
      '2025-03-15T00:00:00.000Z'
    )
    assert.ok(isoWb.sheets[0].rows[0][1] instanceof Date)
    assert.equal(
      isoWb.sheets[0].rows[0][1].toISOString(),
      '2025-03-15T10:20:30.000Z'
    )
    assert.ok(isoWb.sheets[0].rows[0][2] instanceof Date)
    assert.equal(
      isoWb.sheets[0].rows[0][2].toISOString(),
      '2025-03-15T10:20:30.000Z'
    )

    const badIsoDateXlsx = await makeRawXlsx({
      '_rels/.rels': `<?xml version="1.0" encoding="UTF-8"?>
        <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
          <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
        </Relationships>`,
      'xl/workbook.xml': `<?xml version="1.0" encoding="UTF-8"?>
        <workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
          <sheets><sheet name="S1" sheetId="1" r:id="rId1"/></sheets>
        </workbook>`,
      'xl/_rels/workbook.xml.rels': `<?xml version="1.0" encoding="UTF-8"?>
        <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
          <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
        </Relationships>`,
      'xl/worksheets/sheet1.xml': `<?xml version="1.0" encoding="UTF-8"?>
        <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
          <sheetData><row r="1"><c r="A1" t="d"><v>2025-02-29</v></c></row></sheetData>
        </worksheet>`,
    })
    await assert.rejects(
      () => readXlsx(badIsoDateXlsx),
      (err) => XlsxError.is(err) && err.code === 'ERR_XLSX_INVALID_VALUE'
    )

    // 4. skipEmptyRows: false preserves sparse empty gaps in readXlsxObjects
    const sparseBytes = await writeXlsx({
      sheets: [
        {
          name: 'Sparse',
          rows: [['a', 'b'], [1, 2], [], [3, 4]],
        },
      ],
    })
    const withEmpty = await readXlsxObjects(sparseBytes, {
      skipEmptyRows: false,
    })
    assert.deepEqual(withEmpty, [
      { a: 1, b: 2 },
      { a: null, b: null },
      { a: 3, b: 4 },
    ])

    // 5. Out-of-order and duplicate <row r> rejected strictly
    const outOfOrderRows = await makeRawXlsx({
      '_rels/.rels': `<?xml version="1.0" encoding="UTF-8"?>
        <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
          <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
        </Relationships>`,
      'xl/workbook.xml': `<?xml version="1.0" encoding="UTF-8"?>
        <workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
          <sheets><sheet name="S1" sheetId="1" r:id="rId1"/></sheets>
        </workbook>`,
      'xl/_rels/workbook.xml.rels': `<?xml version="1.0" encoding="UTF-8"?>
        <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
          <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
        </Relationships>`,
      'xl/worksheets/sheet1.xml': `<?xml version="1.0" encoding="UTF-8"?>
        <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
          <sheetData>
            <row r="3"><c r="A3"><v>3</v></c></row>
            <row r="1"><c r="A1"><v>1</v></c></row>
          </sheetData>
        </worksheet>`,
    })
    await assert.rejects(
      () => readXlsx(outOfOrderRows),
      (err) => XlsxError.is(err) && err.code === 'ERR_XLSX_INVALID_CELL_REF'
    )

    // 6. Duplicate headers: last column wins by default, or rejected when rejectDuplicateHeaders: true
    const dupHeaderBytes = await writeXlsx({
      sheets: [
        {
          name: 'Dup',
          rows: [
            ['a', 'a'],
            [1, 2],
          ],
        },
      ],
    })
    assert.deepEqual(await readXlsxObjects(dupHeaderBytes), [{ a: 2 }])
    await assert.rejects(
      () => readXlsxObjects(dupHeaderBytes, { rejectDuplicateHeaders: true }),
      (err) => XlsxError.is(err) && err.code === 'ERR_XLSX_INVALID_VALUE'
    )
  })
})
