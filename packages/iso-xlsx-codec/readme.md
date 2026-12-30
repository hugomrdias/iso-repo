# iso-xlsx-codec

Fast, strict, streaming, isomorphic OOXML `.xlsx` spreadsheet codec and optional streaming CSV ↔ XLSX transform composing [`iso-zip-codec`](../iso-zip-codec), [`iso-xml-codec`](../iso-xml-codec), and optional peer [`iso-csv-codec`](../iso-csv-codec) for Node.js, browsers, Deno, Bun, and Cloudflare Workers.

## Features

- **Selective ZIP reads & streaming XML (`iso-xlsx-codec/read`)** — opens archives via `openZip` central-directory random access (`Uint8Array`, `ArrayBuffer`, `Blob`, or custom `{ size, read }` sources) and resolves all parts strictly through `_rels/.rels` and `xl/_rels/workbook.xml.rels`. Untouched sheets are never decompressed, sparse rows/cells reconstruct from A1 refs without trusting `<dimension>`, and `XmlScanner` streams worksheet XML in bounded chunks.
- **Metadata-first buffered & `O(row)` streaming writer (`iso-xlsx-codec/write`)** — emits `[Content_Types].xml`, `_rels/.rels`, `xl/workbook.xml`, `xl/_rels/workbook.xml.rels`, and `xl/styles.xml` strictly before `xl/worksheets/sheetN.xml`. `streamXlsx`, `createXlsxWriteStream`, and `XlsxStreamWriter` write inline strings (`inlineStr`) with bit-3 ZIP data descriptors in `O(row)` memory; `writeXlsx` adds optional `sharedStrings` deduplication, number formats, fonts, fills, alignment, column widths, freeze panes, merges, and AutoFilter.
- **Single-pass `O(row)` CSV ↔ XLSX (`iso-xlsx-codec/csv`)** — optional subpath composing `iso-csv-codec/scanner`. CSV → XLSX preserves exact strings (including leading zeros) by default with opt-in `coerceTypes` / `cast`; XLSX → CSV defaults to `escapeFormulas: true`, exports cached formula values without evaluation, and enforces an explicit `mode: 'strict' | 'buffered'` contract on forward-only byte streams.
- **Strict safety & Excel fidelity** — ordinary JS strings (including `=`, `+`, `-`, `@`) never serialize as `<f>` formulas; explicit `{ formula, value }` cells are never evaluated; 1900 & 1904 date systems with built-in/custom date formats and explicit `serial60` policy (`'error'` by default for Excel's fictitious `1900-02-29`); `__proto__`/`constructor`/`prototype`-safe object row mapping; external/path-escape relationship rejection; configurable `XlsxLimits` plus full `iso-zip-codec` and `iso-xml-codec` defenses; privacy-safe `XlsxError` (`ERR_XLSX_*`).

## Install

```sh
pnpm add iso-xlsx-codec
# Optional: enable iso-xlsx-codec/csv transforms
pnpm add iso-csv-codec
```

## Subpath Exports

| Subpath                | Contents                                                                                                                                                                              |
| :--------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `iso-xlsx-codec`       | `readXlsx`, `writeXlsx`, `openXlsx`, `streamXlsxRows`, `streamXlsx`, `createXlsxWriteStream`, `XlsxError`, `dateToExcelSerial`, `excelSerialToDate`, `encodeCellRef`, `decodeCellRef` |
| `iso-xlsx-codec/read`  | `readXlsx`, `openXlsx`, `streamXlsxRows`, `readXlsxObjects`, `XlsxWorkbookHandle`, `XlsxSheetHandle`, `XlsxError`                                                                     |
| `iso-xlsx-codec/write` | `writeXlsx`, `streamXlsx`, `createXlsxWriteStream`, `XlsxStreamWriter`, `XlsxError`                                                                                                   |
| `iso-xlsx-codec/csv`   | `csvToXlsx`, `xlsxToCsv`, `streamCsvToXlsx`, `streamXlsxToCsv`, `createCsvToXlsxStream`, `createXlsxToCsvStream`, `XlsxError`                                                         |
| `iso-xlsx-codec/types` | TypeScript definitions (`XlsxWorkbook`, `XlsxSheet`, `XlsxCellValue`, `XlsxFormulaCell`, `XlsxCellStyle`, `XlsxLimits`, `CsvToXlsxOptions`, …)                                        |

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

### Excel 1900 Serial `60` & ZIP Limit Notes

Excel's 1900 date system inherits Lotus 1-2-3's fictitious `1900-02-29` as serial `60`. By default (`serial60: 'error'`), `excelSerialToDate` and readers throw `XlsxError('ERR_XLSX_INVALID_VALUE')` instead of silently corrupting dates. Pass `serial60: 'raw' | 'null' | 'feb28' | 'mar1'` to handle it explicitly.

`openXlsx` / `readXlsx` inherit `iso-zip-codec`'s default ZIP-bomb limits (`100 MiB` per entry / `256 MiB` total). Pass `zipLimits: { maxEntryBytes, maxDecompressedBytes }` when reading trusted workbooks with very large worksheets (> 100 MiB uncompressed XML).

## Benchmarks

Measured on Node.js `v26.15.1` (Apple Silicon) via [`bench/bench.js`](./bench/bench.js) with all default security guards enabled; sizes are `esbuild --minify` + `gzip -9`.

### Overview — Write 10,000 Mixed Rows

| Library                           |      Throughput |      Memory | Size (gzip) |  Deps |
| :-------------------------------- | --------------: | ----------: | ----------: | ----: |
| **`iso-xlsx-codec`**              | **441k rows/s** |     4.0 MiB | **33.4 KB** |     2 |
| `hucre/xlsx`                      |     223k rows/s | **1.0 MiB** |    113.5 KB | **0** |
| `read-excel-file` + `write-excel` |     145k rows/s |    17.4 MiB |     39.1 KB |     2 |
| `exceljs`                         |      58k rows/s |    36.5 MiB |    297.8 KB |    10 |

### Workloads (rows/s)

| Workload                                | `iso-xlsx-codec` | `hucre` | `read/write-excel` | `exceljs` |
| :-------------------------------------- | ---------------: | ------: | -----------------: | --------: |
| Read: 10,000 Mixed Rows                 |      **219,384** | 197,107 |            196,946 |   102,718 |
| Write: 10,000 Mixed Rows                |      **441,235** | 223,207 |            145,220 |    58,107 |
| Selective Read: 1 of 5 Sheets (5k rows) |      **216,538** | 163,757 |             38,465 |    20,895 |
| Stream Write: 100,000 Mixed Rows        |      **482,773** | 233,675 |                  — |   234,110 |
| Stream CSV → XLSX: 100,000 Rows         |      **310,741** |       — |                  — |         — |

- **Subpath sizes & deps**: `iso-xlsx-codec/write` is `15.2 KB`, `iso-xlsx-codec/read` is `23.3 KB`, full `iso-xlsx-codec` is `33.4 KB` (`2` workspace deps: `iso-zip-codec`, `iso-xml-codec`), and `iso-xlsx-codec/csv` is `39.8 KB` gzipped (optional peer `iso-csv-codec`).
- **Selective read & streaming**: `openXlsx` reads 1-of-5 sheets in `23.1 ms` (`8.9 MiB` heap) vs `hucre` `31.1 ms`, `read-excel-file` `130.7 ms`, and `exceljs` `240.4 ms` (`75.9 MiB`); `streamXlsx` writes 100k rows in `207 ms` (`27.4 MiB` peak heap delta, `2.1×` faster than `hucre` and `exceljs`).

Run locally:

```sh
cd packages/iso-xlsx-codec/bench && npm install && npm run bench
```

## License

MIT © [Hugo Dias](http://hugodias.me)
