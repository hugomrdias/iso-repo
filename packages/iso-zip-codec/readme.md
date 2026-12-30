# iso-zip-codec

Fast, strict, streaming, ZIP64-capable isomorphic ZIP archive codec built on Web standard `CompressionStream('deflate-raw')` / `DecompressionStream('deflate-raw')` and [`iso-hash/crc32`](../iso-hash) for Node.js, browsers, Deno, Bun, and Cloudflare Workers.

## Features

- **Native Web DEFLATE + pluggable `ZipCodec`** — zero pure-JS zlib bloat by default via `CompressionStream('deflate-raw')` / `DecompressionStream('deflate-raw')`, with a clean pluggable `{ compress, decompress }` / `{ createDeflateStream, createInflateStream }` interface and `iso-hash/crc32` slicing-by-16 checksums.
- **Single-disk ZIP64 & random-access reading (`iso-zip-codec/reader`)** — central-directory indexed `openZip` over `Uint8Array`, `ArrayBuffer`, `Blob`, or custom `{ size, read(offset, length) }` sources for selective single-entry `.bytes()`, `.text()`, and `.stream()` reads without unpacking the whole archive, plus forward-only `O(chunk)` `readZipStream`.
- **Backpressured streaming writer (`iso-zip-codec/writer`)** — `zip`, `streamZip`, `createZipStream`, and incremental `ZipWriter` supporting STORE and DEFLATE, upfront sizes for known-length payloads, general-purpose bit-3 data descriptors (32-bit by default for unknown-length streams unless `localHeaderOffset >= 4 GiB`; pass `zip64: true` or `forceZip64: true` when a streamed entry may exceed 4 GiB), and true pull-driven cancellation.
- **Security enforced by default** — upfront and live decompression ZIP bomb guards (`maxEntries`, `maxEntryBytes`, `maxDecompressedBytes`, `maxCompressionRatio`, `maxCentralDirectoryBytes`, `maxCommentBytes`, `maxNameBytes`), strict Zip Slip and Windows path hygiene (`..`, absolute paths, colons / NTFS ADS, backslashes, trailing dots/spaces, reserved device names, unpaired surrogates, control chars), O(path-bytes) trie duplicate/canonical collision rejection, central-vs-local header & data-descriptor cross-checks, overlapping byte-range detection, mandatory length + IEEE CRC-32 verification, unaliased plain `Uint8Array` outputs, and privacy-safe `ZipError` (`ERR_ZIP_*`) that never interpolates untrusted names or content.

## Install

```sh
pnpm add iso-zip-codec
```

## Subpath Exports

| Subpath                | Contents                                                                                                                               |
| :--------------------- | :------------------------------------------------------------------------------------------------------------------------------------- |
| `iso-zip-codec`        | `zip`, `unzip`, `openZip`, `streamZip`, `createZipStream`, `readZipStream`, `ZipArchive`, `ZipEntry`, `ZipWriter`, `ZipError`, helpers |
| `iso-zip-codec/reader` | `openZip`, `unzip`, `readZipStream`, `ZipArchive`, `ZipEntry`, `ZipError`, `normalizeEntryName`                                        |
| `iso-zip-codec/writer` | `zip`, `streamZip`, `createZipStream`, `ZipWriter`, `ZipError`, `normalizeEntryName`                                                   |
| `iso-zip-codec/types`  | TypeScript type definitions (`ZipArchive`, `ZipEntry`, `ZipInputEntry`, `ZipLimits`, `ZipCodec`, `ZipRandomAccessSource`, …)           |

## Usage

### Create & Selective Random-Access Read

```js
import { openZip, unzip, zip } from 'iso-zip-codec'

const archiveBytes = await zip([
  { name: 'xl/workbook.xml', data: '<workbook/>', method: 'deflate' },
  { name: 'xl/styles.xml', data: '<styleSheet/>', method: 'deflate' },
  { name: 'media/', isDirectory: true },
])

// Selective single-entry read over Uint8Array, Blob, or HTTP Range source
const archive = await openZip(archiveBytes)
const xml = await archive.get('xl/workbook.xml')?.text()

// Or unpack every entry with default ZIP bomb, Zip Slip, and CRC-32 guards
const files = await unzip(archiveBytes, {
  limits: { maxDecompressedBytes: 64 * 1024 * 1024 },
})
```

### Backpressured Streaming Write & Forward-Only Read

```js
import { readZipStream } from 'iso-zip-codec/reader'
import { createZipStream, streamZip, ZipWriter } from 'iso-zip-codec/writer'

// Stream unknown-length inputs with bit-3 data descriptors and O(chunk) memory
const zipStream = streamZip([
  { name: 'report.csv', data: response.body, method: 'deflate' },
  { name: 'meta.json', data: '{"ok":true}', method: 'store' },
])

// Or pipe entries through createZipStream()
const piped = entryReadable.pipeThrough(createZipStream({ method: 'deflate' }))

// Forward-only O(chunk) reader for known-size local-header archives
for await (const entry of readZipStream(archiveStream)) {
  if (entry.name.endsWith('.xml')) {
    console.log(await entry.text())
  }
}
```

## Benchmarks

Measured on Node.js `v26.15.1` (Apple Silicon) via [`bench/bench.js`](./bench/bench.js) with all default security guards enabled; sizes are `esbuild --minify` + `gzip -9`.

### Overview — Write XLSX XML Workbook (215 KiB, 7 files, DEFLATE)

| Library              |    Throughput |     Memory | Size (gzip) |  Deps |
| :------------------- | ------------: | ---------: | ----------: | ----: |
| **`iso-zip-codec`**  | **120 MiB/s** |    147 KiB |     12.4 KB |     1 |
| `fflate` (`zipSync`) |      45 MiB/s |    165 KiB |     12.6 KB | **0** |
| `jszip`              |      43 MiB/s | **29 KiB** |     29.7 KB |     4 |
| `client-zip`\*       |     334 MiB/s |    106 KiB |  **3.2 KB** | **0** |

### Workloads (MiB/s)

| Workload                                  | `iso-zip-codec` |   `fflate` | `jszip` | `client-zip`\* |
| :---------------------------------------- | --------------: | ---------: | ------: | -------------: |
| Write: XLSX XML (215 KiB, DEFLATE)        |         **120** |         45 |      43 |            334 |
| Read: XLSX XML (215 KiB, DEFLATE)         |         **247** |        237 |     192 |              — |
| Write: 100 Small Files (69 KiB, STORE)    |         **382** |        284 |      19 |            121 |
| Read: 100 Small Files (69 KiB, STORE)     |             372 |  **1,205** |      12 |              — |
| Selective Read: 1 of 100 (DEFLATE, ops/s) |           8,091 | **29,185** |   3,493 |              — |
| Stream Write: 1.9 MiB (10 files, STORE)   |       **1,799** |          — |       — |            376 |
| Stream Write: 1.9 MiB (10 files, DEFLATE) |         **387** |          — |       — |              — |

- **Subpath sizes & deps**: `iso-zip-codec/writer` is `6.9 KB`, `iso-zip-codec/reader` is `9.4 KB`, and full `iso-zip-codec` is `12.4 KB` gzipped (`1` dep: `iso-hash/crc32`); `client-zip`\* is write-only and uncompressed (STORE only).
- **DEFLATE & streaming**: native `CompressionStream('deflate-raw')` makes DEFLATE writes `2.6×` faster than `fflate` and `2.8×` faster than `jszip`, while `streamZip` sustains `1.8 GiB/s` STORE (`74 KiB` heap) and `387 MiB/s` DEFLATE with full ZIP64 and backpressure.

Run locally:

```sh
cd packages/iso-zip-codec/bench && npm install && npm run bench
```

## License

MIT © [Hugo Dias](http://hugodias.me)
