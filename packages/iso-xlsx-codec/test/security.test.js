import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { zip } from 'iso-zip-codec'
import {
  openXlsx,
  readXlsx,
  readXlsxObjects,
  writeXlsx,
  XlsxError,
} from '../src/index.js'

const enc = new TextEncoder()

/** @param {Record<string, string>} files */
function makeRawZip(files) {
  return zip(
    Object.entries(files).map(([name, text]) => ({
      name,
      data: enc.encode(text),
      method: 'deflate',
    }))
  )
}

describe('iso-xlsx-codec security & resource limits', () => {
  it('enforces Excel sheet name validation and case-insensitive uniqueness', async () => {
    const invalidNames = [
      '',
      'a'.repeat(32),
      'Bad:Name',
      'Bad/Name',
      'Bad\\Name',
      'Bad?Name',
      'Bad*Name',
      'Bad[Name]',
      "'LeadingQuote",
      "TrailingQuote'",
    ]
    for (const name of invalidNames) {
      await assert.rejects(
        () => writeXlsx({ sheets: [{ name, rows: [[1]] }] }),
        (err) => {
          assert.ok(XlsxError.is(err))
          assert.equal(err.code, 'ERR_XLSX_INVALID_SHEET_NAME')
          // Privacy-safe: never interpolate untrusted sheet name into message
          if (name.length > 3) {
            assert.equal(err.message.includes(name), false)
          }
          return true
        }
      )
    }

    // Case-insensitive duplicate sheet names rejected
    await assert.rejects(
      () =>
        writeXlsx({
          sheets: [
            { name: 'Budget', rows: [[1]] },
            { name: 'budget', rows: [[2]] },
          ],
        }),
      (err) => XlsxError.is(err) && err.code === 'ERR_XLSX_INVALID_SHEET_NAME'
    )
  })

  it('rejects external OOXML relationships and path-escape targets', async () => {
    const externalRelZip = await makeRawZip({
      '_rels/.rels': `<?xml version="1.0" encoding="UTF-8"?>
        <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
          <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="https://evil.example/wb.xml" TargetMode="External"/>
        </Relationships>`,
    })
    await assert.rejects(
      () => openXlsx(externalRelZip),
      (err) => XlsxError.is(err) && err.code === 'ERR_XLSX_INVALID_RELATIONSHIP'
    )

    const escapeRelZip = await makeRawZip({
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
          <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="../../etc/passwd"/>
        </Relationships>`,
    })
    await assert.rejects(
      () => openXlsx(escapeRelZip),
      (err) => XlsxError.is(err) && err.code === 'ERR_XLSX_INVALID_RELATIONSHIP'
    )
  })

  it('rejects XML DOCTYPE / XXE / entity expansion and ZIP bomb ratios via iso-xml-codec & iso-zip-codec', async () => {
    const xxeZip = await makeRawZip({
      '_rels/.rels': `<?xml version="1.0" encoding="UTF-8"?>
        <!DOCTYPE foo [ <!ENTITY xxe SYSTEM "file:///etc/passwd"> ]>
        <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
          <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
        </Relationships>`,
    })
    await assert.rejects(
      () => openXlsx(xxeZip),
      (err) => {
        assert.ok(XlsxError.is(err))
        assert.equal(err.code, 'ERR_XLSX_INVALID_XML')
        assert.ok(err.cause !== undefined)
        return true
      }
    )

    // ZIP bomb ratio guard forwarded via zipLimits
    const compressible = await writeXlsx({
      sheets: [
        {
          name: 'Bomb',
          rows: Array.from({ length: 500 }, () => ['A'.repeat(1000)]),
        },
      ],
    })
    await assert.rejects(
      () =>
        readXlsx(compressible, {
          zipLimits: { maxCompressionRatio: 5 },
        }),
      (err) => XlsxError.is(err) && err.code === 'ERR_XLSX_LIMIT_EXCEEDED'
    )
  })

  it('enforces maxSheets, maxRows, maxColumns, maxCells (including sparse column bombs), maxSharedStrings, maxCellChars, maxStyles', async () => {
    // maxSheets
    const twoSheets = await writeXlsx({
      sheets: [
        { name: 'S1', rows: [[1]] },
        { name: 'S2', rows: [[2]] },
      ],
    })
    await assert.rejects(
      () => openXlsx(twoSheets, { limits: { maxSheets: 1 } }),
      (err) =>
        XlsxError.is(err) &&
        err.code === 'ERR_XLSX_LIMIT_EXCEEDED' &&
        err.limit === 'maxSheets'
    )

    // maxRows
    const tenRows = await writeXlsx({
      sheets: [{ name: 'S1', rows: Array.from({ length: 10 }, (_, i) => [i]) }],
    })
    await assert.rejects(
      () => readXlsx(tenRows, { limits: { maxRows: 5 } }),
      (err) =>
        XlsxError.is(err) &&
        err.code === 'ERR_XLSX_LIMIT_EXCEEDED' &&
        err.limit === 'maxRows'
    )

    // maxColumns
    const wide = await writeXlsx({
      sheets: [{ name: 'S1', rows: [[1, 2, 3, 4, 5]] }],
    })
    await assert.rejects(
      () => readXlsx(wide, { limits: { maxColumns: 3 } }),
      (err) =>
        XlsxError.is(err) &&
        err.code === 'ERR_XLSX_LIMIT_EXCEEDED' &&
        err.limit === 'maxColumns'
    )

    // maxCells sparse-column amplification bomb (single cell at XFD1 = 16,384 materialized slots)
    const sparseBomb = await makeRawZip({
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
          <sheetData><row r="1"><c r="XFD1"><v>1</v></c></row></sheetData>
        </worksheet>`,
    })
    await assert.rejects(
      () => readXlsx(sparseBomb, { limits: { maxCells: 1000 } }),
      (err) =>
        XlsxError.is(err) &&
        err.code === 'ERR_XLSX_LIMIT_EXCEEDED' &&
        err.limit === 'maxCells'
    )

    // maxSharedStrings
    const ssBytes = await writeXlsx(
      { sheets: [{ name: 'S1', rows: [['a', 'b', 'c', 'd']] }] },
      { sharedStrings: true }
    )
    await assert.rejects(
      () => readXlsx(ssBytes, { limits: { maxSharedStrings: 2 } }),
      (err) =>
        XlsxError.is(err) &&
        err.code === 'ERR_XLSX_LIMIT_EXCEEDED' &&
        err.limit === 'maxSharedStrings'
    )

    // maxCellChars (write & read)
    await assert.rejects(
      () =>
        writeXlsx(
          { sheets: [{ name: 'S1', rows: [['SECRET_LONG_PAYLOAD_12345']] }] },
          { limits: { maxCellChars: 10 } }
        ),
      (err) => {
        assert.ok(XlsxError.is(err))
        assert.equal(err.code, 'ERR_XLSX_LIMIT_EXCEEDED')
        assert.equal(err.limit, 'maxCellChars')
        assert.equal(err.message.includes('SECRET_LONG_PAYLOAD'), false)
        return true
      }
    )

    // maxStyles
    const styled = await writeXlsx({
      sheets: [
        {
          name: 'S1',
          rows: [
            [
              { value: 1, style: { font: { bold: true } } },
              { value: 2, style: { font: { italic: true } } },
              { value: 3, style: { font: { underline: true } } },
            ],
          ],
        },
      ],
    })
    await assert.rejects(
      () => openXlsx(styled, { limits: { maxStyles: 2 } }),
      (err) =>
        XlsxError.is(err) &&
        err.code === 'ERR_XLSX_LIMIT_EXCEEDED' &&
        err.limit === 'maxStyles'
    )
  })

  it('rejects non-finite numbers, invalid Dates, and invalid colors without leaking secrets', async () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, new Date('bad')]) {
      await assert.rejects(
        () => writeXlsx({ sheets: [{ name: 'S1', rows: [[bad]] }] }),
        (err) => XlsxError.is(err) && err.code === 'ERR_XLSX_INVALID_VALUE'
      )
    }
    await assert.rejects(
      () =>
        writeXlsx({
          sheets: [
            {
              name: 'S1',
              rows: [[{ value: 'x', style: { fill: { color: 'not-hex' } } }]],
            },
          ],
        }),
      (err) =>
        XlsxError.is(err) &&
        err.code === 'ERR_XLSX_INVALID_VALUE' &&
        !err.message.includes('not-hex')
    )

    // Duplicate column specification indices rejected cleanly
    await assert.rejects(
      () =>
        writeXlsx({
          sheets: [
            {
              name: 'Cols',
              columns: [{ index: 2, width: 10 }, { width: 5 }, { width: 6 }],
              rows: [[1, 2, 3]],
            },
          ],
        }),
      (err) => XlsxError.is(err) && err.code === 'ERR_XLSX_INVALID_VALUE'
    )
  })

  it('handles adversarial long zero runs in styles.xml in linear O(n) time without quadratic blowup', async () => {
    const manyZeros = '0'.repeat(40_000)
    // Use STORE so iso-zip-codec's compression-ratio bomb guard does not reject
    // the 40k repeated zeros before parseStylesXml / isDateFormatCode runs
    const raw = await zip(
      Object.entries({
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
          <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
        </Relationships>`,
        'xl/styles.xml': `<?xml version="1.0" encoding="UTF-8"?>
        <styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
          <numFmts count="3">
            <numFmt numFmtId="164" formatCode="${manyZeros}"/>
            <numFmt numFmtId="165" formatCode="mm:ss.000"/>
            <numFmt numFmtId="166" formatCode="yyyy-mm-dd hh:mm:ss.000"/>
          </numFmts>
          <cellXfs count="4">
            <xf numFmtId="0"/>
            <xf numFmtId="164"/>
            <xf numFmtId="165"/>
            <xf numFmtId="166"/>
          </cellXfs>
        </styleSheet>`,
        'xl/worksheets/sheet1.xml': `<?xml version="1.0" encoding="UTF-8"?>
        <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
          <sheetData><row r="1"><c r="A1" s="1"><v>45292</v></c><c r="B1" s="2"><v>0.5</v></c><c r="C1" s="3"><v>45292.5</v></c></row></sheetData>
        </worksheet>`,
      }).map(([name, text]) => ({
        name,
        data: enc.encode(text),
        method: 'store',
      }))
    )

    const t0 = performance.now()
    const handle = await openXlsx(raw)
    const sheet = await handle.readSheet(0)
    const elapsed = performance.now() - t0
    assert.ok(
      elapsed < 500,
      `Expected linear-time styles parse, took ${elapsed}ms`
    )
    assert.equal(handle.getStyle(1)?.kind, 'none')
    assert.equal(handle.getStyle(2)?.kind, 'time')
    assert.equal(handle.getStyle(3)?.kind, 'datetime')
    assert.equal(sheet.rows[0][0], 45292)
    assert.equal(sheet.rows[0][1], 0.5)
    assert.ok(sheet.rows[0][2] instanceof Date)
  })

  it('enforces cumulative maxCells across multiple sheets, object-mode header expansion, cached sharedStrings overrides, and CDATA/formula lengths', async () => {
    // Cumulative maxCells across multiple sheets (2 sheets x 2 cells = 4 > 2)
    const multi = await writeXlsx({
      sheets: [
        { name: 'S1', rows: [[1, 2]] },
        { name: 'S2', rows: [[3, 4]] },
      ],
    })
    await assert.rejects(
      () => readXlsx(multi, { limits: { maxCells: 2 } }),
      (err) =>
        XlsxError.is(err) &&
        err.code === 'ERR_XLSX_LIMIT_EXCEEDED' &&
        err.limit === 'maxCells'
    )

    // Object-mode wide header expansion charged against maxCells
    const wideHeaders = Array.from({ length: 50 }, (_, i) => `h${i}`)
    const narrowRows = [wideHeaders, ['a'], ['b'], ['c'], ['d']]
    const wideObjBytes = await writeXlsx({
      sheets: [{ name: 'Wide', rows: narrowRows }],
    })
    await assert.rejects(
      () => readXlsxObjects(wideObjBytes, { limits: { maxCells: 100 } }),
      (err) =>
        XlsxError.is(err) &&
        err.code === 'ERR_XLSX_LIMIT_EXCEEDED' &&
        err.limit === 'maxCells'
    )

    // Cached sharedStrings validated against stricter per-sheet limits
    const ssBytes = await writeXlsx(
      {
        sheets: [{ name: 'S1', rows: [['short', 'longer-string', 'third']] }],
      },
      { sharedStrings: true }
    )
    const handle = await openXlsx(ssBytes)
    await handle.readSheet(0) // populates cache
    await assert.rejects(
      () => handle.readSheet(0, { limits: { maxSharedStrings: 2 } }),
      (err) =>
        XlsxError.is(err) &&
        err.code === 'ERR_XLSX_LIMIT_EXCEEDED' &&
        err.limit === 'maxSharedStrings'
    )
    await assert.rejects(
      () => handle.readSheet(0, { limits: { maxCellChars: 6 } }),
      (err) =>
        XlsxError.is(err) &&
        err.code === 'ERR_XLSX_LIMIT_EXCEEDED' &&
        err.limit === 'maxCellChars'
    )

    // CDATA and decoded formula lengths bounded by maxCellChars
    const cdataSheet = await makeRawZip({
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
          <sheetData><row r="1"><c r="A1" t="inlineStr"><is><t><![CDATA[${'X'.repeat(100)}]]></t></is></c></row></sheetData>
        </worksheet>`,
    })
    await assert.rejects(
      () => readXlsx(cdataSheet, { limits: { maxCellChars: 10 } }),
      (err) =>
        XlsxError.is(err) &&
        err.code === 'ERR_XLSX_LIMIT_EXCEEDED' &&
        err.limit === 'maxCellChars'
    )

    const longFormulaSheet = await makeRawZip({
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
          <sheetData><row r="1"><c r="A1"><f>SUM(A1:A999999)</f><v>1</v></c></row></sheetData>
        </worksheet>`,
    })
    await assert.rejects(
      () => readXlsx(longFormulaSheet, { limits: { maxCellChars: 10 } }),
      (err) =>
        XlsxError.is(err) &&
        err.code === 'ERR_XLSX_LIMIT_EXCEEDED' &&
        err.limit === 'maxCellChars'
    )

    // Decoupled sharedStrings cache: strict or aborted first caller does not break sibling caller
    const handle2 = await openXlsx(ssBytes)
    const acFirst = new AbortController()
    acFirst.abort(new Error('first-cancelled'))
    const [strictRes, abortedRes, normalRes] = await Promise.allSettled([
      handle2.readSheet(0, { limits: { maxSharedStrings: 1 } }),
      handle2.readSheet(0, { signal: acFirst.signal }),
      handle2.readSheet(0),
    ])
    assert.equal(strictRes.status, 'rejected')
    assert.ok(
      XlsxError.is(strictRes.reason) &&
        strictRes.reason.code === 'ERR_XLSX_LIMIT_EXCEEDED'
    )
    assert.equal(abortedRes.status, 'rejected')
    assert.ok(
      XlsxError.is(abortedRes.reason) &&
        abortedRes.reason.code === 'ERR_XLSX_ABORTED'
    )
    assert.equal(normalRes.status, 'fulfilled')
    assert.deepEqual(normalRes.value.rows[0], [
      'short',
      'longer-string',
      'third',
    ])

    // Sparse single header at column XFD (col 16383) x 200 rows runs via precomputed activeHeaders
    const xfdRows = Array.from(
      { length: 200 },
      (_, i) => `<row r="${i + 2}"><c r="XFD${i + 2}"><v>${i}</v></c></row>`
    ).join('')
    const sparseHeaderXlsx = await makeRawZip({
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
            <row r="1"><c r="XFD1" t="inlineStr"><is><t>col</t></is></c></row>
            ${xfdRows}
          </sheetData>
        </worksheet>`,
    })
    const sparseObjs = await readXlsxObjects(sparseHeaderXlsx)
    assert.equal(sparseObjs.length, 200)
    assert.deepEqual(sparseObjs[0], { col: 0 })
    assert.deepEqual(sparseObjs[199], { col: 199 })
  })
})
