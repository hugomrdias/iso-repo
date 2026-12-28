# iso-csv-codec

Fast, strict, zero-dependency isomorphic RFC 4180 CSV & TSV parser, serializer, and Web Streams / async-iterable streaming codec for Node.js, browsers, Deno, Bun, and Cloudflare Workers.

## Features

- **`indexOf`-accelerated bulk scanning** — monotonic newline and quote lookahead skips unquoted rows without char-by-char state machines, zero regexes on hot paths, and direct-to-object row creation in `parseObjects` without intermediate arrays.
- **Strict & safe by default** — upfront `maxBytes`, `maxRows`, `maxColumns`, `maxCells`, and `maxFieldLength` bounds; strict UTF-8 decoding with UTF-8 BOM handling; strict RFC 4180 quote validation (rejects unclosed quotes, stray quotes, and trailing garbage); `__proto__`/`constructor`/`prototype`-safe header keys; optional duplicate-header and column-count enforcement; privacy-safe `CsvError` (`code`, `row`, `column`, `offset`) that never leaks cell values.
- **Exact string preservation** — no silent number, date, or boolean guessing (`"00123"` stays `"00123"`); opt-in `cast(value, context)` callback when custom coercion is wanted.
- **`O(row)`-memory streaming (`iso-csv-codec/scanner`)** — `CsvScanner`, `streamRows` / `streamRowsSync`, `streamObjects` / `streamObjectsSync`, plus Web `TransformStream` helpers (`createCsvParseStream`, `createCsvStringifyStream`) across arbitrary `string` or `Uint8Array` chunk boundaries.
- **RFC 4180 serializer & formula-injection defense (`iso-csv-codec/stringify`)** — `stringify`, `stringifyObjects`, and chainable `CsvWriter` with minimal quoting, customizable delimiter/newline/BOM, and optional `escapeFormulas` neutralization (`=`, `+`, `-`, `@`, `\t`, `\n`, `\r`, skipping leading `\uFEFF` and leaving native `number`/`bigint` values numeric).

## Install

```sh
pnpm add iso-csv-codec
```

## Subpath Exports

| Subpath                   | Contents                                                                                                                                |
| :------------------------ | :-------------------------------------------------------------------------------------------------------------------------------------- |
| `iso-csv-codec`           | `parse`, `parseObjects`, `stringify`, `stringifyObjects`, `CsvError`, presets (`strictCsvOptions`, `tsvOptions`, `semicolonCsvOptions`) |
| `iso-csv-codec/scanner`   | `CsvScanner`, `streamRows`, `streamRowsSync`, `streamObjects`, `streamObjectsSync`, `createCsvParseStream`, `createCsvStringifyStream`  |
| `iso-csv-codec/stringify` | `stringify`, `stringifyObjects`, `CsvWriter`                                                                                            |
| `iso-csv-codec/types`     | TypeScript type definitions                                                                                                             |

## Usage

### Parsing Rows & Objects

```js
import {
  parse,
  parseObjects,
  strictCsvOptions,
  tsvOptions,
} from 'iso-csv-codec'

// Exact string preservation, UTF-8 BOM stripped, strict RFC 4180 quoting
const rows = parse('id,name,amount\r\n001,"Smith, John",1234.56\r\n')

// Direct-to-object parsing without intermediate row arrays
const records = parseObjects(csvBytes, {
  ...strictCsvOptions,
  maxBytes: 10 * 1024 * 1024,
})

// TSV or semicolon CSV presets
const tsvRecords = parseObjects('sku\tprice\nA-1\t9.99\n', tsvOptions)
```

### Streaming (`O(row)` Memory) & Web `TransformStream`

```js
import {
  createCsvParseStream,
  createCsvStringifyStream,
  streamObjects,
} from 'iso-csv-codec/scanner'

for await (const record of streamObjects(response.body, {
  maxBytes: 50 * 1024 * 1024,
})) {
  processRecord(record)
}

const csvByteStream = recordStream
  .pipeThrough(
    createCsvStringifyStream({ output: 'bytes', escapeFormulas: true })
  )
  .pipeThrough(createCsvParseStream({ objects: true }))
```

### Serialization & Formula-Injection Defense

```js
import { CsvWriter, stringifyObjects } from 'iso-csv-codec/stringify'

const safeCsv = stringifyObjects(
  [{ memo: "=CMD|' /C calc'!A0", amount: '12.50' }],
  { escapeFormulas: true, bom: true }
)

const writer = new CsvWriter({ newline: '\n' })
writer.writeHeader(['id', 'name']).writeRow(['1', 'Ada'])
const bytes = writer.toBytes()
```

## Benchmarks

Measured on Node.js `v26.13.1` (Apple Silicon) via [`bench/bench.js`](./bench/bench.js) with all default security guards enabled; sizes are `esbuild --minify` + `gzip -9`.

### Overview — Bank Ledger Medium (147 KiB, 1,000 rows)

| Library                               |    Throughput |      Memory | Size (gzip) |  Deps |
| :------------------------------------ | ------------: | ----------: | ----------: | ----: |
| **`iso-csv-codec`** (`parseObjects`)  | **239 MiB/s** | **808 KiB** |  **4.2 KB** | **0** |
| **`iso-csv-codec`** (`streamObjects`) |     114 MiB/s |        O(1) |      6.3 KB | **0** |
| `papaparse` (`header: true`)          |     121 MiB/s |     995 KiB |      7.2 KB |     0 |
| `csv-parse/sync` (`columns: true`)    |      31 MiB/s |    1.34 MiB |      7.7 KB |     0 |
| `fast-csv` (`headers: true`)          |      20 MiB/s |    2.28 MiB |      8.0 KB |     2 |

### Workloads (MiB/s)

| Workload                                  | `iso-csv-codec` | `papaparse` | `csv-parse` | `fast-csv` |
| :---------------------------------------- | --------------: | ----------: | ----------: | ---------: |
| Bank Ledger Small (7.4 KiB, 50 rows)      |         **240** |         107 |          30 |         20 |
| Bank Ledger Medium (147 KiB, 1,000 rows)  |         **239** |         121 |          31 |         20 |
| Bank Ledger Large (3.59 MiB, 25,000 rows) |         **212** |         117 |          32 |         21 |
| Tabular Unquoted (180 KiB, 2,500 rows)    |         **276** |          72 |          24 |         17 |
| Quoted & Multiline (147 KiB, 1,000 rows)  |         **422** |         119 |          49 |         30 |
| TSV Medium (113 KiB, 2,000 rows)          |         **262** |          74 |          21 |         16 |
| Stringify Objects (147 KiB, 1,000 rows)   |         **199** |         129 |        91\* |         90 |

- **Bundle sizes**: tree-shaken subpaths range from `2.2 KB` (`iso-csv-codec/stringify`) and `4.2 KB` (`parseObjects`) to `5.7 KB` (full root) and `6.3 KB` (`iso-csv-codec/scanner`) gzipped (`0` deps; `csv-parse`, `csv-stringify`\*, and `fast-csv` are Node-stream based and exclude Node builtins from the sizes above).
- **Large-file memory**: on Bank Ledger Large (`3.59 MiB`, 25,000 rows), `parseObjects` retains `11.6 MiB` vs `papaparse`'s `14.2 MiB`, while `streamObjectsSync` retains `80 B` across the stream (`O(row)` bounded memory).

Run locally:

```sh
cd packages/iso-csv-codec/bench && npm install && npm run bench
```

## License

MIT © [Hugo Dias](http://hugodias.me)
