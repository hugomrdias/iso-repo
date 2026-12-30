# iso-csv-codec

Fast, strict, zero-dependency isomorphic RFC 4180 CSV & TSV parser, serializer, and Web Streams / async-iterable streaming codec for Node.js, browsers, Deno, Bun, and Cloudflare Workers.

## Features

- **`indexOf`-accelerated bulk scanning** — monotonic newline and quote lookahead skips unquoted rows without char-by-char state machines, zero regexes on hot paths, and direct-to-object row creation in `parseObjects` without intermediate arrays.
- **Strict & safe by default** — upfront `maxBytes`, `maxRows`, `maxColumns`, `maxCells`, and `maxFieldLength` bounds; strict UTF-8 decoding with UTF-8 BOM handling; strict RFC 4180 quote validation (rejects unclosed quotes, stray quotes, and trailing garbage); `__proto__`/`constructor`/`prototype`-safe header keys; optional duplicate-header and column-count enforcement; privacy-safe `CsvError` (`code`, `row`, `column`, `offset`) that never leaks cell values.
- **Exact string preservation** — no silent number, date, or boolean guessing (`"00123"` stays `"00123"`); opt-in `cast(value, context)` callback when custom coercion is wanted.
- **Opt-in delimiter detection & Excel `sep=<char>` support** — bounded, quote-aware `detectDelimiter(sample, options?)` heuristic (default candidates `[';', '\t', '|', ',']`, keeping `parse()` strict by default) plus opt-in `sepDirective: true` across one-shot and streaming parsers.
- **`O(row)`-memory streaming (`iso-csv-codec/scanner`)** — `CsvScanner`, `streamRows` / `streamRowsSync`, `streamObjects` / `streamObjectsSync`, plus Web `TransformStream` helpers (`createCsvParseStream`, `createCsvStringifyStream`) across arbitrary `string` or `Uint8Array` chunk boundaries.
- **RFC 4180 serializer & formula-injection defense (`iso-csv-codec/stringify`)** — `stringify`, `stringifyObjects`, and chainable `CsvWriter` with minimal quoting, customizable delimiter/newline/BOM, and optional `escapeFormulas` neutralization (`=`, `+`, `-`, `@`, `\t`, `\n`, `\r`, skipping leading `\uFEFF` and leaving native `number`/`bigint` values numeric).

## Install

```sh
pnpm add iso-csv-codec
```

## Subpath Exports

| Subpath                   | Contents                                                                                                                                                   |
| :------------------------ | :--------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `iso-csv-codec`           | `parse`, `parseObjects`, `detectDelimiter`, `stringify`, `stringifyObjects`, `CsvError`, presets (`strictCsvOptions`, `tsvOptions`, `semicolonCsvOptions`) |
| `iso-csv-codec/scanner`   | `CsvScanner`, `streamRows`, `streamRowsSync`, `streamObjects`, `streamObjectsSync`, `createCsvParseStream`, `createCsvStringifyStream`                     |
| `iso-csv-codec/stringify` | `stringify`, `stringifyObjects`, `CsvWriter`                                                                                                               |
| `iso-csv-codec/types`     | TypeScript type definitions                                                                                                                                |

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

### Opt-In Delimiter Detection & Excel `sep=<char>` Directives

`parse()` and `parseObjects()` never guess delimiters or strip metadata rows by default. For European/bank exports or Excel CSVs with a leading `sep=<char>` header line, combine `detectDelimiter()` with `sepDirective: true`:

```js
import { detectDelimiter, parseObjects } from 'iso-csv-codec'

// Bounded, quote-aware heuristic (samples at most 32 KiB / 20 rows by default;
// evaluates [';', '\t', '|', ','] so decimal commas like 1,50 don't win ties)
const delimiter = detectDelimiter(csvBytes)

// Recognizes and strips a leading sep=<char> / "sep=<char>" directive (after
// optional UTF-8 BOM), applying its delimiter and disabling quoting for sep="
const records = parseObjects(csvBytes, {
  delimiter,
  sepDirective: true,
})
```

`sepDirective: true` also works across `CsvScanner`, `streamRows`, `streamObjects`, and `createCsvParseStream`, handling directives split across arbitrary chunk or UTF-8 BOM boundaries. Because `detectDelimiter()` is a heuristic that breaks consistent-width ties by `candidates` order (placing `','` last so European decimal commas like `1,50` do not beat `';'`), pass custom `candidates` (e.g. `candidates: [',', ';', '\t', '|']`) for comma files that may contain unquoted semicolons in every row, or pass an explicit delimiter (such as `semicolonCsvOptions` or `tsvOptions`) whenever the format is known ahead of time.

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

Measured on Node.js `v26.15.1` (Apple Silicon) via [`bench/bench.js`](./bench/bench.js) with all default security guards enabled; sizes are `esbuild --minify` + `gzip -9`.

### Overview — Bank Ledger Medium (147 KiB, 1,000 rows)

| Library                               |    Throughput |      Memory | Size (gzip) |  Deps |
| :------------------------------------ | ------------: | ----------: | ----------: | ----: |
| **`iso-csv-codec`** (`parseObjects`)  | **241 MiB/s** | **868 KiB** |  **3.8 KB** | **0** |
| **`iso-csv-codec`** (`streamObjects`) |     109 MiB/s |        O(1) |      6.7 KB | **0** |
| `papaparse` (`header: true`)          |     122 MiB/s |     995 KiB |      7.2 KB |     0 |
| `csv-parse/sync` (`columns: true`)    |      32 MiB/s |    1.28 MiB |      7.7 KB |     0 |
| `fast-csv` (`headers: true`)          |      21 MiB/s |    2.28 MiB |      8.0 KB |     2 |

### Workloads (MiB/s)

| Workload                                  | `iso-csv-codec` | `papaparse` | `csv-parse` | `fast-csv` |
| :---------------------------------------- | --------------: | ----------: | ----------: | ---------: |
| Bank Ledger Small (7.4 KiB, 50 rows)      |         **244** |         103 |          30 |         21 |
| Bank Ledger Medium (147 KiB, 1,000 rows)  |         **241** |         122 |          32 |         21 |
| Bank Ledger Large (3.59 MiB, 25,000 rows) |         **206** |         116 |          32 |         21 |
| Tabular Unquoted (180 KiB, 2,500 rows)    |         **277** |          71 |          24 |         18 |
| Quoted & Multiline (147 KiB, 1,000 rows)  |         **428** |         120 |          51 |         30 |
| TSV Medium (113 KiB, 2,000 rows)          |         **263** |          75 |          22 |         15 |
| Stringify Objects (147 KiB, 1,000 rows)   |         **205** |         135 |        93\* |         88 |

- **Bundle sizes**: tree-shaken subpaths range from `1.9 KB` (`iso-csv-codec/stringify`) and `3.8 KB` (`parseObjects`) to `5.4 KB` (full root) and `6.7 KB` (`iso-csv-codec/scanner`) gzipped (`0` deps; `csv-parse`, `csv-stringify`\*, and `fast-csv` are Node-stream based and exclude Node builtins from the sizes above).
- **Large-file memory**: on Bank Ledger Large (`3.59 MiB`, 25,000 rows), `parseObjects` retains `12.0 MiB` vs `papaparse`'s `14.2 MiB`, while `streamObjectsSync` retains `80 B` across the stream (`O(row)` bounded memory).

Run locally:

```sh
cd packages/iso-csv-codec/bench && npm install && npm run bench
```

## License

MIT © [Hugo Dias](http://hugodias.me)
