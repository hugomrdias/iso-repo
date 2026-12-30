import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { zip } from 'iso-zip-codec'
import { streamXlsxToCsv, xlsxToCsv } from '../src/csv.js'
import {
  formatDateIso,
  isDateFormatCode,
  isDateNumFmtId,
} from '../src/dates.js'
import {
  classifyFormatCode,
  classifyNumFmtId,
  excelSerialToDate,
  openXlsx,
  readXlsx,
  readXlsxObjects,
  streamXlsxRows,
  writeXlsx,
  XlsxError,
} from '../src/index.js'

const enc = new TextEncoder()
const dec = new TextDecoder()

/** @param {Record<string, string>} files */
function makeRawXlsx(files) {
  return zip(
    Object.entries(files).map(([name, text]) => ({
      name,
      data: enc.encode(text),
      method: 'deflate',
    }))
  )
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

/**
 * Build a minimal single-sheet workbook with custom `styles.xml` and `<sheetData>`.
 *
 * @param {{ stylesXml?: string, sheetDataXml: string, date1904?: boolean, lateStyles?: boolean }} opts
 */
function makeStyledWorkbook({
  stylesXml,
  sheetDataXml,
  date1904 = false,
  lateStyles = false,
}) {
  /** @type {Record<string, string>} */
  const files = {
    '_rels/.rels': `<?xml version="1.0" encoding="UTF-8"?>
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
      </Relationships>`,
    'xl/workbook.xml': `<?xml version="1.0" encoding="UTF-8"?>
      <workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
        ${date1904 ? '<workbookPr date1904="1"/>' : ''}
        <sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets>
      </workbook>`,
    'xl/_rels/workbook.xml.rels': `<?xml version="1.0" encoding="UTF-8"?>
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
        ${stylesXml === undefined ? '' : '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'}
      </Relationships>`,
  }
  const sheetXml = `<?xml version="1.0" encoding="UTF-8"?>
    <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
      <sheetData>${sheetDataXml}</sheetData>
    </worksheet>`

  if (stylesXml !== undefined && !lateStyles) {
    files['xl/styles.xml'] = stylesXml
  }
  files['xl/worksheets/sheet1.xml'] = sheetXml
  if (stylesXml !== undefined && lateStyles) {
    files['xl/styles.xml'] = stylesXml
  }
  return makeRawXlsx(files)
}

describe('iso-xlsx-codec date, time, duration classification and style metadata', () => {
  it('classifies built-in numFmtId values into none, date, datetime, time, and duration', () => {
    for (const id of [0, 1, 2, 10, 13, 23, 26, 37, 44, 48, 49, 59, 164, -1]) {
      assert.equal(classifyNumFmtId(id), 'none', `numFmtId ${id}`)
      assert.equal(isDateNumFmtId(id), false, `isDateNumFmtId ${id}`)
    }
    assert.equal(classifyNumFmtId(14.5), 'none')
    assert.equal(classifyNumFmtId(Number.NaN), 'none')

    for (const id of [
      14, 15, 16, 17, 27, 28, 29, 30, 31, 34, 35, 36, 50, 51, 55, 56, 58,
    ]) {
      assert.equal(classifyNumFmtId(id), 'date', `numFmtId ${id}`)
      assert.equal(isDateNumFmtId(id), true, `isDateNumFmtId ${id}`)
    }

    assert.equal(classifyNumFmtId(22), 'datetime')
    assert.equal(isDateNumFmtId(22), true)

    for (const id of [18, 19, 20, 21, 32, 33, 45, 47]) {
      assert.equal(classifyNumFmtId(id), 'time', `numFmtId ${id}`)
      assert.equal(isDateNumFmtId(id), false, `isDateNumFmtId ${id}`)
    }

    assert.equal(classifyNumFmtId(46), 'duration')
    assert.equal(isDateNumFmtId(46), false)
  })

  it('classifies custom format codes accurately including m ambiguity, AM/PM, escapes, and elapsed brackets', () => {
    const cases = /** @type {const} */ ([
      // Calendar dates
      ['yyyy-mm-dd', 'date'],
      ['d-mmm-yy', 'date'],
      ['mmm-yy', 'date'],
      ['mmmm d, yyyy', 'date'],
      ['m/d/yyyy', 'date'],
      ['yyyy.mm.dd', 'date'],
      ['m', 'date'],
      ['mm', 'date'],
      ['mmm', 'date'],
      ['mm/yy', 'date'],
      ['yyyy"年"m"月"d"日"', 'date'],
      ['[$-F800]dddd, mmmm dd, yyyy', 'date'],
      ['[Red]yyyy-mm-dd', 'date'],

      // Calendar datetimes
      ['yyyy-mm-dd hh:mm:ss', 'datetime'],
      ['yyyy-mm-dd hh:mm:ss.000', 'datetime'],
      ['yyyy-mm-dd h:mm AM/PM', 'datetime'],
      ['m/d/yy h:mm', 'datetime'],
      ['hh:mm dd/mm/yyyy', 'datetime'],
      ['mm-hh', 'datetime'],
      ['d "days" h:mm', 'datetime'],
      ['mmm h:mm', 'datetime'],

      // Time-only (no calendar date)
      ['h:mm', 'time'],
      ['hh:mm', 'time'],
      ['h:mm:ss', 'time'],
      ['h:mm AM/PM', 'time'],
      ['h:mm:ss am/pm', 'time'],
      ['h:mm A/P', 'time'],
      ['h:mm\\ AM/PM', 'time'],
      ['[$-F400]h:mm:ss\\ AM/PM', 'time'],
      ['mm:ss', 'time'],
      ['mm:ss.0', 'time'],
      ['mm:ss.000', 'time'],
      ['mmss.0', 'time'],
      ['h"時"mm"分"ss"秒"', 'time'],
      ['m "min" s "sec"', 'time'],
      ['h "hrs" m "mins"', 'time'],
      ['h:mm:ss;@', 'time'],

      // Elapsed durations
      ['[h]:mm', 'duration'],
      ['[h]:mm:ss', 'duration'],
      ['[hh]:mm:ss.000', 'duration'],
      ['[m]:ss', 'duration'],
      ['[mm]:ss', 'duration'],
      ['[s]', 'duration'],
      ['[s].00', 'duration'],
      ['[H]:MM:SS', 'duration'],
      ['[h]:mm;-[h]:mm', 'duration'],
      ['[Red][h]:mm:ss', 'duration'],
      ['[<0]"-"[h]:mm;[h]:mm', 'duration'],

      // Non-date/time formats
      ['', 'none'],
      ['General', 'none'],
      ['@', 'none'],
      ['0', 'none'],
      ['0.00', 'none'],
      ['#,##0.00', 'none'],
      ['#,##0.00 "days"', 'none'],
      ['#,##0.00 "h:mm"', 'none'],
      ['0.00%', 'none'],
      ['0.00E+00', 'none'],
      ['"yyyy-mm-dd"', 'none'],
      ['0\\m', 'none'],
      ['0_m', 'none'],
      ['*h0', 'none'],
      ['.00m', 'none'],
      ['0;yyyy-mm-dd', 'none'],
    ])

    for (const [code, expected] of cases) {
      assert.equal(classifyFormatCode(code), expected, `formatCode: ${code}`)
      assert.equal(
        isDateFormatCode(code),
        expected === 'date' || expected === 'datetime',
        `isDateFormatCode: ${code}`
      )
    }
  })

  it('keeps elapsed durations numeric without 1900 Date corruption or serial60 errors in 1900 and 1904 workbooks', async () => {
    for (const date1904 of [false, true]) {
      const bytes = await writeXlsx(
        {
          date1904,
          sheets: [
            {
              name: 'Durations',
              rows: [
                [
                  { value: 1.5, style: { numFmt: '[h]:mm' } },
                  { value: -0.25, style: { numFmt: '[h]:mm' } },
                  { value: 60, style: { numFmt: '[h]:mm' } },
                  { value: 1.5, style: { numFmt: 46 } },
                  { value: -0.25, style: { numFmt: 46 } },
                  { value: 60, style: { numFmt: 46 } },
                  {
                    formula: 'A1+C1',
                    value: 60,
                    style: { numFmt: '[h]:mm:ss' },
                  },
                ],
              ],
            },
          ],
        },
        { date1904 }
      )

      // Default serial60: 'error' must NOT throw on 1440-hour duration (60)
      const wb = await readXlsx(bytes)
      assert.equal(wb.date1904, date1904)
      assert.deepEqual(wb.sheets[0].rows[0], [
        1.5,
        -0.25,
        60,
        1.5,
        -0.25,
        60,
        { formula: 'A1+C1', value: 60 },
      ])
    }
  })

  it('keeps time-only formats numeric and immune to date1904 and serial60', async () => {
    for (const date1904 of [false, true]) {
      const bytes = await writeXlsx(
        {
          date1904,
          sheets: [
            {
              name: 'Times',
              rows: [
                [
                  { value: 0.5, style: { numFmt: 'h:mm' } },
                  { value: 1.5, style: { numFmt: 'h:mm AM/PM' } },
                  { value: 0.002372685185185185, style: { numFmt: 'mm:ss' } },
                  { value: 60, style: { numFmt: 18 } },
                  { value: 0.75, style: { numFmt: 19 } },
                  { value: 0.25, style: { numFmt: 20 } },
                  { value: 0.5, style: { numFmt: 21 } },
                  { value: 0.125, style: { numFmt: 45 } },
                  { value: 0.0625, style: { numFmt: 47 } },
                ],
              ],
            },
          ],
        },
        { date1904 }
      )

      const wb = await readXlsx(bytes)
      assert.deepEqual(
        wb.sheets[0].rows[0],
        [0.5, 1.5, 0.002372685185185185, 60, 0.75, 0.25, 0.5, 0.125, 0.0625]
      )
    }
  })

  it('handles out-of-range calendar date serials cleanly under raw, null, and error policies in both 1900 and 1904 systems', async () => {
    // 1900 date system: valid [0, 2_958_466), out-of-range < 0 or >= 2_958_466
    const bytes1900 = await makeStyledWorkbook({
      stylesXml: `<?xml version="1.0" encoding="UTF-8"?>
        <styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
          <cellXfs count="2">
            <xf numFmtId="0"/>
            <xf numFmtId="14"/>
          </cellXfs>
        </styleSheet>`,
      sheetDataXml: `
        <row r="1">
          <c r="A1" s="1"><v>-1</v></c>
          <c r="B1" s="1"><v>0</v></c>
          <c r="C1" s="1"><v>2958465</v></c>
          <c r="D1" s="1"><v>2958465.5</v></c>
          <c r="E1" s="1"><v>2958466</v></c>
          <c r="F1" s="1"><v>1e12</v></c>
        </row>`,
    })

    // Default dateOutOfRange: 'raw' keeps invalid serials numeric without failing valid dates
    const wbRaw = await readXlsx(bytes1900)
    const r0 = wbRaw.sheets[0].rows[0]
    assert.equal(r0[0], -1)
    assert.ok(r0[1] instanceof Date)
    assert.equal(r0[1].toISOString(), '1899-12-31T00:00:00.000Z')
    assert.ok(r0[2] instanceof Date)
    assert.equal(r0[2].toISOString(), '9999-12-31T00:00:00.000Z')
    assert.ok(r0[3] instanceof Date)
    assert.equal(r0[3].toISOString(), '9999-12-31T12:00:00.000Z')
    assert.equal(r0[4], 2958466)
    assert.equal(r0[5], 1e12)

    // dateOutOfRange: 'null' maps out-of-range serials to null
    const wbNull = await readXlsx(bytes1900, { dateOutOfRange: 'null' })
    assert.equal(wbNull.sheets[0].rows[0][0], null)
    assert.ok(wbNull.sheets[0].rows[0][2] instanceof Date)
    assert.equal(wbNull.sheets[0].rows[0][4], null)
    assert.equal(wbNull.sheets[0].rows[0][5], null)

    // dateOutOfRange: 'error' throws ERR_XLSX_INVALID_VALUE with cell location
    await assert.rejects(
      () => readXlsx(bytes1900, { dateOutOfRange: 'error' }),
      (err) =>
        XlsxError.is(err) &&
        err.code === 'ERR_XLSX_INVALID_VALUE' &&
        err.sheetIndex === 0 &&
        err.row === 0 &&
        err.column === 0
    )

    // 1904 date system: valid [0, 2_957_004), out-of-range < 0 or >= 2_957_004
    const bytes1904 = await makeStyledWorkbook({
      date1904: true,
      stylesXml: `<?xml version="1.0" encoding="UTF-8"?>
        <styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
          <cellXfs count="2">
            <xf numFmtId="0"/>
            <xf numFmtId="14"/>
          </cellXfs>
        </styleSheet>`,
      sheetDataXml: `
        <row r="1">
          <c r="A1" s="1"><v>-0.5</v></c>
          <c r="B1" s="1"><v>0</v></c>
          <c r="C1" s="1"><v>2957003</v></c>
          <c r="D1" s="1"><v>2957004</v></c>
        </row>`,
    })
    const wb1904 = await readXlsx(bytes1904)
    assert.equal(wb1904.sheets[0].rows[0][0], -0.5)
    assert.ok(wb1904.sheets[0].rows[0][1] instanceof Date)
    assert.equal(
      wb1904.sheets[0].rows[0][1].toISOString(),
      '1904-01-01T00:00:00.000Z'
    )
    assert.ok(wb1904.sheets[0].rows[0][2] instanceof Date)
    assert.equal(
      wb1904.sheets[0].rows[0][2].toISOString(),
      '9999-12-31T00:00:00.000Z'
    )
    assert.equal(wb1904.sheets[0].rows[0][3], 2957004)

    // Invalid option rejected cleanly
    await assert.rejects(
      () =>
        readXlsx(bytes1900, {
          dateOutOfRange: /** @type {any} */ ('ignore'),
        }),
      (err) => XlsxError.is(err) && err.code === 'ERR_XLSX_INVALID_OPTIONS'
    )
  })

  it('exposes resolved style metadata on XlsxWorkbookHandle and supports formatNumber with rawDates', async () => {
    const bytes = await makeStyledWorkbook({
      stylesXml: `<?xml version="1.0" encoding="UTF-8"?>
        <styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
          <numFmts count="3">
            <numFmt numFmtId="34" formatCode="h:mm"/>
            <numFmt numFmtId="164" formatCode="[h]:mm"/>
            <numFmt numFmtId="165" formatCode="$#,##0.00"/>
          </numFmts>
          <cellXfs count="6">
            <xf numFmtId="0"/>
            <xf numFmtId="14"/>
            <xf numFmtId="22"/>
            <xf numFmtId="34"/>
            <xf numFmtId="164"/>
            <xf numFmtId="165"/>
          </cellXfs>
        </styleSheet>`,
      sheetDataXml: `
        <row r="1">
          <c r="A1" t="inlineStr"><is><t>k</t></is></c>
          <c r="B1" t="inlineStr"><is><t>v</t></is></c>
        </row>
        <row r="2">
          <c r="A2"><v>7</v></c>
          <c r="B2" s="1"><v>45731</v></c>
          <c r="C2" s="2"><v>45731.5</v></c>
          <c r="D2" s="3"><v>0.25</v></c>
          <c r="E2" s="4"><v>1.5</v></c>
          <c r="F2" s="5"><v>99.5</v></c>
          <c r="G2" s="4"><f>E2*2</f><v>3</v></c>
        </row>`,
    })

    const wb = await openXlsx(bytes)
    assert.equal(Object.isFrozen(wb.styles), true)
    assert.deepEqual(wb.styles, [
      { kind: 'none', numFmtId: 0 },
      { kind: 'date', numFmtId: 14 },
      { kind: 'datetime', numFmtId: 22 },
      // Explicit custom numFmtId 34 overrides built-in locale date -> time
      { kind: 'time', numFmtId: 34, formatCode: 'h:mm' },
      { kind: 'duration', numFmtId: 164, formatCode: '[h]:mm' },
      { kind: 'none', numFmtId: 165, formatCode: '$#,##0.00' },
    ])
    assert.equal(wb.getStyle(4), wb.styles[4])
    assert.equal(Object.isFrozen(wb.getStyle(4)), true)
    assert.equal(wb.getStyle(-1), undefined)
    assert.equal(wb.getStyle(99), undefined)
    assert.equal(wb.getStyle(1.5), undefined)

    // Custom numFmtId 34 override behaves as time (numeric) on default read
    const defaultSheet = await wb.readSheet(0)
    assert.equal(defaultSheet.rows[1][3], 0.25)

    // Workbook without styles.xml exposes empty styles array
    const noStyles = await makeStyledWorkbook({
      sheetDataXml: '<row r="1"><c r="A1"><v>123</v></c></row>',
    })
    const noStylesWb = await openXlsx(noStyles)
    assert.deepEqual(noStylesWb.styles, [])
    assert.equal(noStylesWb.getStyle(0), undefined)

    // formatNumber works alongside rawDates: true and exposes kind, numFmtId, formatCode, styleIndex, date1904
    /** @type {Array<{ value: number, kind: string, numFmtId: number, formatCode?: string, styleIndex: number, row: number, col: number, date1904: boolean }>} */
    const seen = []
    const formattedSheet = await wb.readSheet(0, {
      rawDates: true,
      formatNumber(value, format, ctx) {
        seen.push({
          value,
          kind: format.kind,
          numFmtId: format.numFmtId,
          formatCode: format.formatCode,
          styleIndex: ctx.styleIndex,
          row: ctx.row,
          col: ctx.column,
          date1904: ctx.date1904,
        })
        if (format.kind === 'date') {
          return excelSerialToDate(value, { date1904: ctx.date1904 })
        }
        if (format.kind === 'duration') return `${value * 24}h`
        if (format.formatCode === '$#,##0.00') return `$${value.toFixed(2)}`
        return value
      },
    })

    assert.equal(formattedSheet.rows[1][0], 7)
    assert.ok(formattedSheet.rows[1][1] instanceof Date)
    assert.equal(
      formattedSheet.rows[1][1].toISOString(),
      '2025-03-15T00:00:00.000Z'
    )
    assert.equal(formattedSheet.rows[1][2], 45731.5)
    assert.equal(formattedSheet.rows[1][3], 0.25)
    assert.equal(formattedSheet.rows[1][4], '36h')
    assert.equal(formattedSheet.rows[1][5], '$99.50')
    assert.deepEqual(formattedSheet.rows[1][6], {
      formula: 'E2*2',
      value: '72h',
    })

    assert.equal(seen[0].styleIndex, -1)
    assert.equal(seen[0].kind, 'none')
    assert.equal(seen[0].numFmtId, 0)
    assert.equal(seen[4].styleIndex, 4)
    assert.equal(seen[4].formatCode, '[h]:mm')
    assert.equal(seen[4].date1904, false)

    // streamXlsxRows & readXlsxObjects also forward formatNumber
    const streamed = []
    for await (const row of streamXlsxRows(bytes, {
      formatNumber: (v, f) => `${f.kind}:${v}`,
    })) {
      streamed.push(row)
    }
    assert.equal(streamed[1].cells[4], 'duration:1.5')

    const objs = await readXlsxObjects(bytes, {
      formatNumber: (v, f) => `${f.kind}:${v}`,
    })
    assert.deepEqual(objs, [{ k: 'none:7', v: 'date:45731' }])

    // Non-function formatNumber rejected
    await assert.rejects(
      () => openXlsx(bytes, { formatNumber: /** @type {any} */ ('bad') }),
      (err) => XlsxError.is(err) && err.code === 'ERR_XLSX_INVALID_OPTIONS'
    )
  })

  it('formats date, datetime, time, duration, and out-of-range cells cleanly in xlsxToCsv and strict forward streams', async () => {
    const bytes = await makeStyledWorkbook({
      stylesXml: `<?xml version="1.0" encoding="UTF-8"?>
        <styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
          <numFmts count="4">
            <numFmt numFmtId="164" formatCode="yyyy-mm-dd"/>
            <numFmt numFmtId="165" formatCode="yyyy-mm-dd hh:mm:ss"/>
            <numFmt numFmtId="166" formatCode="h:mm"/>
            <numFmt numFmtId="167" formatCode="[h]:mm"/>
          </numFmts>
          <cellXfs count="6">
            <xf numFmtId="0"/>
            <xf numFmtId="164"/>
            <xf numFmtId="165"/>
            <xf numFmtId="166"/>
            <xf numFmtId="167"/>
            <xf numFmtId="46"/>
          </cellXfs>
        </styleSheet>`,
      sheetDataXml: `
        <row r="1">
          <c r="A1" s="1"><v>45731</v></c>
          <c r="B1" s="2"><v>45731.354166666664</v></c>
          <c r="C1" s="3"><v>0.5</v></c>
          <c r="D1" s="3"><v>1.5</v></c>
          <c r="E1" s="3"><v>0.002372685185185185</v></c>
          <c r="F1" s="4"><v>1.5</v></c>
          <c r="G1" s="4"><v>-0.25</v></c>
          <c r="H1" s="5"><v>60</v></c>
          <c r="I1" s="1"><v>-5</v></c>
          <c r="J1" s="4"><f>F1*2</f><v>3</v></c>
        </row>`,
    })

    // Default escapeFormulas: true neutralizes leading '-' on formatted negative duration '-06:00:00'
    // while keeping native out-of-range numeric '-5' unescaped
    const csvDefault = await xlsxToCsv(bytes)
    assert.equal(
      csvDefault,
      "2025-03-15,2025-03-15T08:30:00.000Z,12:00:00,12:00:00,00:03:25,36:00:00,'-06:00:00,1440:00:00,-5,72:00:00\r\n"
    )

    // escapeFormulas: false outputs unescaped '-06:00:00'
    const csvUnescaped = await xlsxToCsv(bytes, { escapeFormulas: false })
    assert.equal(
      csvUnescaped,
      '2025-03-15,2025-03-15T08:30:00.000Z,12:00:00,12:00:00,00:03:25,36:00:00,-06:00:00,1440:00:00,-5,72:00:00\r\n'
    )

    // Strict forward-only stream matches random-access output identically
    const forward = new ReadableStream({
      start(c) {
        c.enqueue(bytes)
        c.close()
      },
    })
    assert.equal(
      dec.decode(
        await collectBytes(streamXlsxToCsv(forward, { mode: 'strict' }))
      ),
      csvDefault
    )

    // rawDates: true emits raw serials for date, datetime, time, and duration
    const csvRaw = await xlsxToCsv(bytes, { rawDates: true })
    assert.equal(
      csvRaw,
      '45731,45731.354166666664,0.5,1.5,0.002372685185185185,1.5,-0.25,60,-5,3\r\n'
    )

    // dateOutOfRange: 'null' emits empty field for '-5' date cell
    const csvNullOutOfRange = await xlsxToCsv(bytes, {
      dateOutOfRange: 'null',
      escapeFormulas: false,
    })
    assert.equal(
      csvNullOutOfRange,
      '2025-03-15,2025-03-15T08:30:00.000Z,12:00:00,12:00:00,00:03:25,36:00:00,-06:00:00,1440:00:00,,72:00:00\r\n'
    )

    // formatDate still applies to Date values alongside default time/duration formatting
    const csvCustomDate = await xlsxToCsv(bytes, {
      escapeFormulas: false,
      formatDate: (d) => `D:${d.toISOString().slice(0, 10)}`,
    })
    assert.ok(csvCustomDate.startsWith('D:2025-03-15,D:2025-03-15,12:00:00,'))

    // formatValue receives reader-decoded values (Date for date/datetime, number for time/duration)
    /** @type {string[]} */
    const seenTypes = []
    await xlsxToCsv(bytes, {
      formatValue(val) {
        const inner =
          typeof val === 'object' && val !== null && 'formula' in val
            ? val.value
            : val
        seenTypes.push(inner instanceof Date ? 'Date' : typeof inner)
        return String(inner)
      },
    })
    assert.deepEqual(seenTypes, [
      'Date',
      'Date',
      'number',
      'number',
      'number',
      'number',
      'number',
      'number',
      'number',
      'number',
    ])

    // Late styles.xml in strict mode:
    // - allowed when rawDates: true and no formatNumber
    // - REJECTED when formatNumber is supplied (even with rawDates: true!)
    const lateStylesBytes = await makeStyledWorkbook({
      lateStyles: true,
      stylesXml: `<?xml version="1.0" encoding="UTF-8"?>
        <styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
          <cellXfs count="2">
            <xf numFmtId="0"/>
            <xf numFmtId="46"/>
          </cellXfs>
        </styleSheet>`,
      sheetDataXml: '<row r="1"><c r="A1" s="1"><v>1.5</v></c></row>',
    })
    /** @param {Uint8Array} b */
    const toStream = (b) =>
      new ReadableStream({
        start(c) {
          c.enqueue(b)
          c.close()
        },
      })

    assert.equal(
      dec.decode(
        await collectBytes(
          streamXlsxToCsv(toStream(lateStylesBytes), {
            mode: 'strict',
            rawDates: true,
          })
        )
      ),
      '1.5\r\n'
    )

    await assert.rejects(
      () =>
        collectBytes(
          streamXlsxToCsv(toStream(lateStylesBytes), {
            mode: 'strict',
            rawDates: true,
            formatNumber: (v, f) => `${f.kind}:${v}`,
          })
        ),
      (err) => XlsxError.is(err) && err.code === 'ERR_XLSX_UNSUPPORTED'
    )

    // mode: 'buffered' resolves late styles before invoking formatNumber
    assert.equal(
      dec.decode(
        await collectBytes(
          streamXlsxToCsv(toStream(lateStylesBytes), {
            mode: 'buffered',
            rawDates: true,
            formatNumber: (v, f) => `${f.kind}:${v}`,
          })
        )
      ),
      'duration:1.5\r\n'
    )
  })

  it('resolves heterogeneous multi-section and conditional formats per cell value', async () => {
    const bytes = await writeXlsx({
      sheets: [
        {
          name: 'MultiSection',
          rows: [
            [
              { value: 0.5, style: { numFmt: '[<1]yyyy-mm-dd;[h]:mm' } },
              { value: 60, style: { numFmt: '[<1]yyyy-mm-dd;[h]:mm' } },
              { value: 45731, style: { numFmt: 'yyyy-mm-dd;[h]:mm' } },
              { value: -0.25, style: { numFmt: 'yyyy-mm-dd;[h]:mm' } },
              { value: 45731, style: { numFmt: 'yyyy-mm-dd;0;General' } },
              { value: 0, style: { numFmt: 'yyyy-mm-dd;0;General' } },
              { value: -1, style: { numFmt: 'yyyy-mm-dd;0;General' } },
              { value: 45731, style: { numFmt: '[>0]yyyy-mm-dd' } },
              { value: 0, style: { numFmt: '[>0]yyyy-mm-dd' } },
              { value: -5, style: { numFmt: '[>0]yyyy-mm-dd' } },
              {
                value: 0.5,
                style: { numFmt: '[Red][<1]yyyy-mm-dd;[>=10]h:mm;[h]:mm' },
              },
              {
                value: 12.25,
                style: { numFmt: '[Red][<1]yyyy-mm-dd;[>=10]h:mm;[h]:mm' },
              },
              {
                value: 2,
                style: { numFmt: '[Red][<1]yyyy-mm-dd;[>=10]h:mm;[h]:mm' },
              },
            ],
          ],
        },
      ],
    })

    // Default serial60: 'error' and strict dateOutOfRange: 'error' must NOT fail on
    // cells whose active section is duration or General (none)
    const wb = await readXlsx(bytes, { dateOutOfRange: 'error' })
    const r = wb.sheets[0].rows[0]
    assert.ok(r[0] instanceof Date)
    assert.equal(r[0].toISOString(), '1899-12-31T12:00:00.000Z')
    assert.equal(r[1], 60)
    assert.ok(r[2] instanceof Date)
    assert.equal(r[2].toISOString(), '2025-03-15T00:00:00.000Z')
    assert.equal(r[3], -0.25)
    assert.ok(r[4] instanceof Date)
    assert.equal(r[5], 0)
    assert.equal(r[6], -1)
    assert.ok(r[7] instanceof Date)
    assert.equal(r[8], 0)
    assert.equal(r[9], -5)
    assert.ok(r[10] instanceof Date)
    assert.equal(r[11], 12.25)
    assert.equal(r[12], 2)

    // formatNumber receives per-value resolved kind for heterogeneous styles
    const resolvedKinds = /** @type {string[]} */ ([])
    await readXlsx(bytes, {
      formatNumber(v, f) {
        resolvedKinds.push(f.kind)
        return v
      },
    })
    assert.deepEqual(resolvedKinds, [
      'date',
      'duration',
      'date',
      'duration',
      'date',
      'none',
      'none',
      'date',
      'none',
      'none',
      'date',
      'time',
      'duration',
    ])

    // CSV formats each cell using its active section kind
    const csv = await xlsxToCsv(bytes, { escapeFormulas: false })
    assert.equal(
      csv,
      '1899-12-31T12:00:00.000Z,1440:00:00,2025-03-15,-06:00:00,2025-03-15,0,-1,2025-03-15,0,-5,1899-12-31T12:00:00.000Z,06:00:00,48:00:00\r\n'
    )

    // Trailing `@` text sections (Excel default suffix) never swallow numeric values,
    // and conditions on a non-first section (`yyyy-mm-dd;[=0]"-";General`) still match.
    const trailingAtAndCondBytes = await writeXlsx({
      sheets: [
        {
          name: 'EdgeSections',
          rows: [
            [
              { value: -0.25, style: { numFmt: '[h]:mm:ss;@' } },
              { value: 0, style: { numFmt: '[h]:mm;-[h]:mm;@' } },
              { value: -1, style: { numFmt: 'yyyy-mm-dd;@' } },
              { value: 0, style: { numFmt: 'yyyy-mm-dd;[=0]"-";General' } },
              { value: 45731, style: { numFmt: 'yyyy-mm-dd;[=0]"-";General' } },
            ],
          ],
        },
      ],
    })

    // `-1` with `yyyy-mm-dd;@` still obeys dateOutOfRange: 'null'
    // `0` with `yyyy-mm-dd;[=0]"-";General` matches `[=0]` (not Date 1899-12-31)
    const edgeNull = await readXlsx(trailingAtAndCondBytes, {
      dateOutOfRange: 'null',
    })
    assert.equal(edgeNull.sheets[0].rows[0][0], -0.25)
    assert.equal(edgeNull.sheets[0].rows[0][1], 0)
    assert.equal(edgeNull.sheets[0].rows[0][2], null)
    assert.equal(edgeNull.sheets[0].rows[0][3], 0)
    assert.ok(edgeNull.sheets[0].rows[0][4] instanceof Date)
    assert.equal(
      edgeNull.sheets[0].rows[0][4].toISOString(),
      '2025-03-15T00:00:00.000Z'
    )

    // CSV formats `-0.25` with `[h]:mm:ss;@` as `-06:00:00` and `0` with `[h]:mm;-[h]:mm;@` as `00:00:00`
    const edgeCsv = await xlsxToCsv(trailingAtAndCondBytes, {
      escapeFormulas: false,
      dateOutOfRange: 'null',
    })
    assert.equal(edgeCsv, '-06:00:00,00:00:00,,0,2025-03-15\r\n')
  })

  it('defaults omitted cell s attribute to style index 0 per OOXML spec', async () => {
    const bytes = await makeStyledWorkbook({
      stylesXml: `<?xml version="1.0" encoding="UTF-8"?>
        <styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
          <cellXfs count="1">
            <xf numFmtId="14"/>
          </cellXfs>
        </styleSheet>`,
      sheetDataXml: `
        <row r="1">
          <c r="A1"><v>45731</v></c>
          <c r="B1" s="0"><v>45731</v></c>
        </row>`,
    })

    const wb = await readXlsx(bytes)
    assert.ok(wb.sheets[0].rows[0][0] instanceof Date)
    assert.ok(wb.sheets[0].rows[0][1] instanceof Date)
    assert.equal(
      wb.sheets[0].rows[0][0].toISOString(),
      wb.sheets[0].rows[0][1].toISOString()
    )

    /** @type {Array<{ kind: string, numFmtId: number, styleIndex: number }>} */
    const metas = []
    await readXlsx(bytes, {
      formatNumber(v, f, ctx) {
        metas.push({
          kind: f.kind,
          numFmtId: f.numFmtId,
          styleIndex: ctx.styleIndex,
        })
        return v
      },
    })
    assert.deepEqual(metas, [
      { kind: 'date', numFmtId: 14, styleIndex: -1 },
      { kind: 'date', numFmtId: 14, styleIndex: 0 },
    ])

    assert.equal(await xlsxToCsv(bytes), '2025-03-15,2025-03-15\r\n')
  })

  it('handles millisecond rounding past year 9999 via dateOutOfRange and formats extended ISO years cleanly', async () => {
    assert.equal(
      formatDateIso(new Date('+010000-01-01T00:00:00.000Z')),
      '+010000-01-01'
    )
    assert.equal(
      formatDateIso(new Date('2025-03-15T00:00:00.000Z')),
      '2025-03-15'
    )

    for (const [
      date1904,
      roundingPastMax,
      lastValidSecond,
    ] of /** @type {const} */ ([
      [false, 2_958_465.999999999, 2_958_465.999988426],
      [true, 2_957_003.999999999, 2_957_003.999988426],
    ])) {
      const bytes = await makeStyledWorkbook({
        date1904,
        stylesXml: `<?xml version="1.0" encoding="UTF-8"?>
          <styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
            <cellXfs count="2">
              <xf numFmtId="0"/>
              <xf numFmtId="22"/>
            </cellXfs>
          </styleSheet>`,
        sheetDataXml: `
          <row r="1">
            <c r="A1" s="1"><v>${roundingPastMax}</v></c>
            <c r="B1" s="1"><v>${lastValidSecond}</v></c>
          </row>`,
      })

      const wbRaw = await readXlsx(bytes)
      assert.equal(wbRaw.sheets[0].rows[0][0], roundingPastMax)
      assert.ok(wbRaw.sheets[0].rows[0][1] instanceof Date)
      assert.equal(
        wbRaw.sheets[0].rows[0][1].toISOString(),
        '9999-12-31T23:59:59.000Z'
      )

      const wbNull = await readXlsx(bytes, { dateOutOfRange: 'null' })
      assert.equal(wbNull.sheets[0].rows[0][0], null)

      await assert.rejects(
        () => readXlsx(bytes, { dateOutOfRange: 'error' }),
        (err) =>
          XlsxError.is(err) &&
          err.code === 'ERR_XLSX_INVALID_VALUE' &&
          err.sheetIndex === 0 &&
          err.row === 0 &&
          err.column === 0
      )
    }
  })

  it('wraps formatNumber callback errors with ERR_XLSX_INVALID_VALUE and cell coordinates', async () => {
    const bytes = await writeXlsx({
      sheets: [
        {
          name: 'S1',
          rows: [
            ['header', 1],
            ['ok', 42],
          ],
        },
      ],
    })

    const boom = new Error('custom-formatter-boom')
    await assert.rejects(
      () =>
        readXlsx(bytes, {
          formatNumber(v) {
            if (v === 42) throw boom
            return v
          },
        }),
      (err) =>
        XlsxError.is(err) &&
        err.code === 'ERR_XLSX_INVALID_VALUE' &&
        err.sheetIndex === 0 &&
        err.row === 1 &&
        err.column === 1 &&
        err.cause === boom
    )

    // XlsxError thrown by formatNumber passes through untouched
    const customXlsxErr = new XlsxError('ERR_XLSX_ABORTED')
    await assert.rejects(
      async () => {
        for await (const _row of streamXlsxRows(bytes, {
          formatNumber(v) {
            if (v === 42) throw customXlsxErr
            return v
          },
        })) {
          // drain
        }
      },
      (err) => err === customXlsxErr
    )
  })
})
