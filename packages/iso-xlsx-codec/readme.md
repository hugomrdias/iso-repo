# iso-xlsx-codec

Fast, strict, streaming, isomorphic OOXML `.xlsx` spreadsheet codec and optional streaming CSV ↔ XLSX transform composing [`iso-zip-codec`](../iso-zip-codec), [`iso-xml-codec`](../iso-xml-codec), and optional peer [`iso-csv-codec`](../iso-csv-codec) for Node.js, browsers, Deno, Bun, and Cloudflare Workers.

## Features

- **Selective ZIP reads & streaming XML (`iso-xlsx-codec/read`)** — opens archives via `openZip` central-directory random access (`Uint8Array`, `ArrayBuffer`, `Blob`, or custom `{ size, read }` sources) and resolves all parts strictly through `_rels/.rels` and `xl/_rels/workbook.xml.rels`. Untouched sheets are never decompressed, sparse rows/cells reconstruct from A1 refs without trusting `<dimension>`, and `XmlScanner` streams worksheet XML in bounded chunks.
- **Metadata-first buffered & `O(row)` streaming writer (`iso-xlsx-codec/write`)** — emits `[Content_Types].xml`, `_rels/.rels`, `xl/workbook.xml`, `xl/_rels/workbook.xml.rels`, and `xl/styles.xml` strictly before `xl/worksheets/sheetN.xml`. `streamXlsx`, `createXlsxWriteStream`, and `XlsxStreamWriter` write inline strings (`inlineStr`) with bit-3 ZIP data descriptors in `O(row)` memory; `writeXlsx` adds optional `sharedStrings` deduplication, number formats, fonts, fills, alignment, column widths, freeze panes, merges, and AutoFilter.
- **Single-pass `O(row)` CSV ↔ XLSX (`iso-xlsx-codec/csv`)** — optional subpath composing `iso-csv-codec/scanner`. CSV → XLSX preserves exact strings (including leading zeros) by default with opt-in `coerceTypes` / `cast`; XLSX → CSV defaults to `escapeFormulas: true`, exports cached formula values without evaluation, and enforces an explicit `mode: 'strict' | 'buffered'` contract on forward-only byte streams.
- **Strict safety & Excel fidelity** — ordinary JS strings (including `=`, `+`, `-`, `@`) never serialize as `<f>` formulas; explicit `{ formula, value }` cells are never evaluated; 1900 & 1904 date systems separating calendar dates/datetimes from time-only and elapsed-duration (`[h]`/`[m]`/`[s]`) formats, with explicit `serial60` (`'error'` default) and `dateOutOfRange` (`'raw'` default) policies plus `wb.styles` / `formatNumber` metadata hooks; `__proto__`/`constructor`/`prototype`-safe object row mapping; external/path-escape relationship rejection; configurable `XlsxLimits` plus full `iso-zip-codec` and `iso-xml-codec` defenses; privacy-safe `XlsxError` (`ERR_XLSX_*`).

## Install

```sh
pnpm add iso-xlsx-codec
# Optional: enable iso-xlsx-codec/csv transforms
pnpm add iso-csv-codec
```

## Subpath Exports

| Subpath                | Contents                                                                                                                                                                                                                             |
| :--------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `iso-xlsx-codec`       | `readXlsx`, `writeXlsx`, `openXlsx`, `streamXlsxRows`, `streamXlsx`, `createXlsxWriteStream`, `XlsxError`, `dateToExcelSerial`, `excelSerialToDate`, `classifyNumFmtId`, `classifyFormatCode`, `encodeCellRef`, `decodeCellRef`      |
| `iso-xlsx-codec/read`  | `readXlsx`, `openXlsx`, `streamXlsxRows`, `readXlsxObjects`, `XlsxWorkbookHandle`, `XlsxSheetHandle`, `classifyNumFmtId`, `classifyFormatCode`, `XlsxError`                                                                          |
| `iso-xlsx-codec/write` | `writeXlsx`, `streamXlsx`, `createXlsxWriteStream`, `XlsxStreamWriter`, `XlsxError`                                                                                                                                                  |
| `iso-xlsx-codec/csv`   | `csvToXlsx`, `xlsxToCsv`, `streamCsvToXlsx`, `streamXlsxToCsv`, `createCsvToXlsxStream`, `createXlsxToCsvStream`, `XlsxError`                                                                                                        |
| `iso-xlsx-codec/types` | TypeScript definitions (`XlsxWorkbook`, `XlsxSheet`, `XlsxCellValue`, `XlsxNumberFormat`, `XlsxFormatKind`, `XlsxFormatNumber`, `XlsxDateOutOfRangePolicy`, `XlsxFormulaCell`, `XlsxCellStyle`, `XlsxLimits`, `CsvToXlsxOptions`, …) |

## Usage

### Selective Read, Streaming Rows & Buffered Write

```js
import { openXlsx, readXlsx, writeXlsx } from 'iso-xlsx-codec'

const bytes = await writeXlsx({
  sheets: [
    {
      name: 'Ledger',
      freeze: { rows: 1 },
      columns: [{ width: 20 }, { width: 14 }],
      rows: [
        [{ value: 'Account', style: { font: { bold: true } } }, 'Amount'],
        ['00123', 42.5],
        ['=literal-not-formula', { formula: 'SUM(B2:B2)', value: 42.5 }],
      ],
    },
  ],
})

// Selective random-access read: untouched sheets are never decompressed
const wb = await openXlsx(bytes)
for await (const { row, cells } of wb.streamRows('Ledger')) {
  console.log(row, cells)
}
```

### `O(row)` Streaming Write & CSV ↔ XLSX Transforms

```js
import {
  createCsvToXlsxStream,
  streamCsvToXlsx,
  xlsxToCsv,
} from 'iso-xlsx-codec/csv'
import { streamXlsx } from 'iso-xlsx-codec/write'

// Stream 100k+ rows in O(row) memory (inline strings, metadata-first ZIP)
const xlsxStream = streamXlsx([{ name: 'Export', rows: asyncRowGenerator() }])

// Single-pass CSV -> XLSX (leading zeros preserved, formula strings kept literal)
const convertedStream = streamCsvToXlsx(response.body, { sheetName: 'Import' })

// Selective XLSX -> CSV (escapeFormulas: true by default, cached formula values)
const csvText = await xlsxToCsv(xlsxBytes, { sheet: 'Ledger' })
```

### Dates, Times, Elapsed Durations, Style Metadata & ZIP Limit Notes

Number formats in `xl/styles.xml` are classified into five distinct kinds (`'none' | 'date' | 'datetime' | 'time' | 'duration'`) via `classifyNumFmtId` / `classifyFormatCode`:

- **Calendar dates & datetimes (`'date'`, `'datetime'`)** convert to UTC `Date` instances unless `rawDates: true`.
- **Time-only (`'time'`, e.g. `h:mm`, `mm:ss`, `numFmtId` 18–21, 32–33, 45, 47) and elapsed durations (`'duration'`, e.g. `[h]:mm`, `numFmtId` 46)** stay as exact numeric day fractions in reader APIs (unaffected by `date1904` or `serial60`), and format cleanly as `HH:mm:ss` / `[-]HH:mm:ss` in `iso-xlsx-codec/csv` unless `rawDates: true`.
- **Excel 1900 serial `60` (`1900-02-29`)**: by default (`serial60: 'error'`), `excelSerialToDate` and readers throw `XlsxError('ERR_XLSX_INVALID_VALUE')` for calendar date cells in `[60, 61)`. Pass `serial60: 'raw' | 'null' | 'feb28' | 'mar1'` to handle it explicitly.
- **Out-of-range calendar serials (`< 0`, or `>= 2_958_466` in 1900 mode / `>= 2_957_004` in 1904 mode, past `9999-12-31`, rendered as `###` in Excel)**: default to `dateOutOfRange: 'raw'` so a single `###` cell does not abort a sheet read; pass `dateOutOfRange: 'null' | 'error'` to override.
- **Resolved style metadata**: inspect `wb.styles` / `wb.getStyle(xfIndex)` on `XlsxWorkbookHandle`, or pass `formatNumber(value, format, context)` to `openXlsx` / `readXlsx` / `streamXlsxRows` / `readXlsxObjects` / `xlsxToCsv` to customize numeric formatting with `{ kind, numFmtId, formatCode }` without re-parsing `xl/styles.xml`.

`openXlsx` / `readXlsx` inherit `iso-zip-codec`'s default ZIP-bomb limits (`100 MiB` per entry / `256 MiB` total). Pass `zipLimits: { maxEntryBytes, maxDecompressedBytes }` when reading trusted workbooks with very large worksheets (> 100 MiB uncompressed XML).

## Benchmarks

Measured on Node.js `v26.15.1` (Apple Silicon) via [`bench/bench.js`](./bench/bench.js) with all default security guards enabled; sizes are `esbuild --minify` + `gzip -9`.

### Overview — Write 10,000 Mixed Rows

| Library                           |      Throughput |      Memory | Size (gzip) |  Deps |
| :-------------------------------- | --------------: | ----------: | ----------: | ----: |
| **`iso-xlsx-codec`**              | **435k rows/s** | **4.3 MiB** | **33.1 KB** |     2 |
| `hucre/xlsx`                      |     222k rows/s |     6.5 MiB |    113.5 KB | **0** |
| `read-excel-file` + `write-excel` |     145k rows/s |    17.4 MiB |     39.1 KB |     2 |
| `exceljs`                         |      58k rows/s |     7.8 MiB |    297.8 KB |    10 |

### Workloads (rows/s)

| Workload                                | `iso-xlsx-codec` | `hucre` | `read/write-excel` | `exceljs` |
| :-------------------------------------- | ---------------: | ------: | -----------------: | --------: |
| Read: 10,000 Mixed Rows                 |          216,497 | 196,195 |        **219,248** |   103,487 |
| Write: 10,000 Mixed Rows                |      **434,999** | 221,969 |            145,431 |    57,805 |
| Selective Read: 1 of 5 Sheets (5k rows) |      **205,823** | 165,498 |             43,203 |    20,633 |
| Stream Write: 100,000 Mixed Rows        |      **478,794** | 234,480 |                  — |   232,797 |
| Stream CSV → XLSX: 100,000 Rows         |      **293,895** |       — |                  — |         — |

- **Subpath sizes & deps**: `iso-xlsx-codec/write` is `15.0 KB`, `iso-xlsx-codec/read` is `23.6 KB`, full `iso-xlsx-codec` is `33.1 KB` (`2` workspace deps: `iso-zip-codec`, `iso-xml-codec`), and `iso-xlsx-codec/csv` is `39.4 KB` gzipped (optional peer `iso-csv-codec`).
- **Selective read & streaming**: `openXlsx` reads 1-of-5 sheets in `24.4 ms` (`8.9 MiB` heap) vs `hucre` `30.8 ms`, `read-excel-file` `116.5 ms`, and `exceljs` `243.6 ms` (`75.9 MiB`); `streamXlsx` writes 100k rows in `209 ms` (`26.3 MiB` peak heap delta, `2.0×` faster than `hucre` and `exceljs`).

Run locally:

```sh
cd packages/iso-xlsx-codec/bench && npm install && npm run bench
```

## License

MIT © [Hugo Dias](http://hugodias.me)
