# iso-hash

Fast, zero-dependency, isomorphic non-cryptographic hashing and checksum toolkit for Node.js, browsers, Deno, Bun, and Cloudflare Workers.

## Features

- **Zero runtime dependencies, pure ESM, synchronous** — no native addons, no async WASM bootstrap, tree-shakeable subpath exports (`sideEffects: false`).
- **`Uint8Array` and `string` native** — direct inline ASCII fast-paths for short keys (`8–512 B`) avoiding `TextEncoder` allocations, with `TextEncoder`-exact UTF-8 parity (including astral emoji and unpaired surrogates).
- **Zero `BigInt` in hot loops** — 64-bit algorithms (`murmur3-x64`, `xxh64`, `xxh3-64`, `fnv1a64`, `siphash-2-4`) use branchless split 32-bit `(hi, lo)` `Math.imul` arithmetic.
- **Explicit MurmurHash3 byte order** — supports both SMHasher little-endian (`'le'`, default) and Go `spaolacci/murmur3` / `@multiformats/murmur3` / UnixFS HAMT big-endian (`'be'`), via both options presets and zero-options `Be` helpers.
- **Slicing-by-16 CRC-32 & CRC-32C** — lazy-initialized `Int32Array` lookup tables, aligned `Int32Array` fast-paths, streaming hashers, and O(log n) GF(2) `combine`.
- **Non-destructive streaming** — every streaming hasher supports `.update()`, non-destructive `.digest()`, `.digestHex()`, and `.reset()`.

## Install

```sh
pnpm add iso-hash
```

## Subpath Exports

| Subpath            | Contents                                                                                                                                                                                                                                           |
| :----------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `iso-hash`         | Barrel re-export of all algorithms (tree-shakeable)                                                                                                                                                                                                |
| `iso-hash/murmur3` | `murmur3X8632`, `Murmur3X8632`, `murmur3X86128`, `murmur3X86128Be`, `Murmur3X86128`, `murmur3X64128`, `murmur3X64128Be`, `Murmur3X64128`, `murmur3X6464`, `murmur3X6464Be`, `Murmur3X6464`, `murmur3SmhasherOptions`, `murmur3MultiformatsOptions` |
| `iso-hash/crc32`   | `crc32`, `Crc32`, `crc32Combine`, `crc32c`, `Crc32c`, `crc32cCombine`                                                                                                                                                                              |
| `iso-hash/xxhash`  | `xxh32`, `Xxh32`, `xxh64`, `Xxh64`, `xxh364`, `Xxh364`                                                                                                                                                                                             |
| `iso-hash/adler32` | `adler32`, `Adler32`, `adler32Combine`                                                                                                                                                                                                             |
| `iso-hash/fnv1a`   | `fnv1a32`, `Fnv1a32`, `fnv1a64`, `Fnv1a64`                                                                                                                                                                                                         |
| `iso-hash/siphash` | `siphash24`, `SipHash24`, `siphash24128`, `SipHash24128`                                                                                                                                                                                           |
| `iso-hash/types`   | TypeScript interfaces (`HashInput`, `ByteOrder`, `Murmur3Options`, `Hash32`, `Hash64`, `HashBytes`)                                                                                                                                                |

## Usage

### MurmurHash3 (SMHasher LE & Multiformats / UnixFS HAMT BE)

```js
import {
  Murmur3X8632,
  murmur3MultiformatsOptions,
  murmur3X6464,
  murmur3X6464Be,
  murmur3X64128,
  murmur3X8632,
} from 'iso-hash/murmur3'

// 32-bit one-shot & streaming (replaces imurmurhash)
const h32 = murmur3X8632('hello world', 0)
const stream32 = new Murmur3X8632().update('hello ').update('world').digest()

// 128-bit SMHasher little-endian default (C++, Python mmh3, Rust murmur3)
const smhasher = murmur3X64128('hello.txt')

// 64-bit Multiformats 0x22 / Go spaolacci / UnixFS HAMT big-endian
const hamtA = murmur3X6464('hello.txt', murmur3MultiformatsOptions)
const hamtB = murmur3X6464Be('hello.txt') // zero-options convenience helper

// Zero-allocation output buffer reuse in hot loops
const out = new Uint8Array(8)
murmur3X6464Be('hello.txt', 0, out)
```

### CRC-32 / CRC-32C & Combine

```js
import { Crc32, crc32, crc32Combine, crc32c } from 'iso-hash/crc32'

const sum = crc32('123456789') // 0xcbf43926
const castagnoli = crc32c('123456789') // 0xe3069283

// Functional chaining or GF(2) parallel combine
const combined = crc32Combine(crc32('1234'), crc32('56789'), 5) // 0xcbf43926
const streamed = new Crc32().update('1234').update('56789').digest()
```

### xxHash (`xxh32`, `xxh64`, `xxh364`)

```js
import { Xxh364, xxh32, xxh64, xxh364 } from 'iso-hash/xxhash'

const h32 = xxh32('hello world', 0)
const h64 = xxh64('hello world', 0n)
const h3 = xxh364('hello world', 0n)

const streamed = new Xxh364().update('hello ').update('world').digestHex()
```

### Adler-32, FNV-1a, and SipHash-2-4

```js
import { adler32, adler32Combine } from 'iso-hash/adler32'
import { fnv1a32, fnv1a64 } from 'iso-hash/fnv1a'
import { siphash24, siphash24128 } from 'iso-hash/siphash'

const a = adler32('Wikipedia') // 0x11e60398
const f32 = fnv1a32('foobar') // 0xbf9cf968
const f64 = fnv1a64('foobar') // 0x85944171f73967e8n

const key = new Uint8Array(16)
const mac64 = siphash24('message', key)
const mac128 = siphash24128('message', key)
```

## Benchmarks

Run the isolated `tinybench` suite in `packages/iso-hash/bench`:

```sh
cd packages/iso-hash/bench && npm install && npm run bench
```

Measured on Node.js v26.13.1 (Apple Silicon, `tinybench` v6):

### MurmurHash3 (`x86-32`, `x64-128`, `x64-64`)

| Implementation                           |                       8 B |                      64 B |          16 KiB |           1 MiB |
| :--------------------------------------- | ------------------------: | ------------------------: | --------------: | --------------: |
| `iso-hash` `murmur3X8632(str)`           | **31.4M ops/s** (24.2 ns) | **11.2M ops/s** (92.0 ns) | **1,893 MiB/s** | **1,908 MiB/s** |
| `iso-hash` `Murmur3X8632` stream (`str`) |     27.4M ops/s (28.8 ns) |     7.4M ops/s (137.7 ns) |     1,846 MiB/s |     1,803 MiB/s |
| `imurmurhash` (`str`)                    |     19.9M ops/s (57.4 ns) |     8.8M ops/s (116.8 ns) |       874 MiB/s |       876 MiB/s |
| `murmurhash-js` v3 (`str`)               |     24.7M ops/s (35.1 ns) |     9.6M ops/s (108.3 ns) |       758 MiB/s |       395 MiB/s |
| `murmurhash3js` `x86.hash32` (`str`)     |     16.4M ops/s (68.4 ns) |     5.5M ops/s (183.4 ns) |       444 MiB/s |       448 MiB/s |
| `murmurhash` v3 (`str`)                  |     5.0M ops/s (212.9 ns) |     3.7M ops/s (279.2 ns) |       783 MiB/s |       379 MiB/s |
| `iso-hash` `murmur3X6464Be(u8, out)`     | **22.0M ops/s** (48.8 ns) | **9.0M ops/s** (115.2 ns) |   **864 MiB/s** |   **862 MiB/s** |
| `iso-hash` `murmur3X64128Be(u8, out)`    | **21.4M ops/s** (51.0 ns) | **8.9M ops/s** (116.1 ns) |   **864 MiB/s** |   **863 MiB/s** |
| `filoz/unixfs` BigInt `x64-64` (`u8`)    |     4.7M ops/s (218.7 ns) |     1.5M ops/s (701.8 ns) |       109 MiB/s |       108 MiB/s |
| `@multiformats/murmur3` (`u8`)           |     3.4M ops/s (307.9 ns) |     1.1M ops/s (899.9 ns) |        80 MiB/s |        80 MiB/s |

### CRC-32, CRC-32C & Adler-32

| Implementation                             |                       8 B |                      64 B |          16 KiB |           1 MiB |
| :----------------------------------------- | ------------------------: | ------------------------: | --------------: | --------------: |
| `iso-hash` `crc32(u8)`                     |     26.8M ops/s (29.7 ns) |     18.3M ops/s (61.6 ns) | **2,124 MiB/s** | **2,131 MiB/s** |
| `iso-hash` `crc32(str)`                    | **35.1M ops/s** (21.4 ns) | **9.9M ops/s** (106.2 ns) | **1,927 MiB/s** | **1,944 MiB/s** |
| `crc-32` `buf(u8)`                         |     28.1M ops/s (27.7 ns) |     21.0M ops/s (52.5 ns) |     1,708 MiB/s |     1,716 MiB/s |
| `crc-32` `str(str)`                        |     25.9M ops/s (31.6 ns) |     5.7M ops/s (177.0 ns) |       383 MiB/s |       382 MiB/s |
| `crc` `crc32(u8)`                          |     19.4M ops/s (58.3 ns) |     4.9M ops/s (204.8 ns) |       295 MiB/s |       298 MiB/s |
| `node:zlib` `crc32(u8)` _(native ceiling)_ |     29.4M ops/s (26.0 ns) |     24.1M ops/s (38.8 ns) |    24,037 MiB/s |    25,313 MiB/s |
| `@node-rs/crc32` _(native N-API)_          |     10.6M ops/s (98.4 ns) |    10.0M ops/s (105.0 ns) |     7,863 MiB/s |     8,165 MiB/s |
| `iso-hash` `crc32c(u8)`                    | **27.1M ops/s** (29.2 ns) | **18.5M ops/s** (61.1 ns) | **2,121 MiB/s** | **2,129 MiB/s** |
| `@node-rs/crc32` `crc32c` _(native N-API)_ |     9.9M ops/s (105.6 ns) |    10.2M ops/s (103.0 ns) |    17,719 MiB/s |    23,891 MiB/s |
| `iso-hash` `adler32(u8)`                   |     27.1M ops/s (29.2 ns) | **18.3M ops/s** (61.6 ns) | **1,419 MiB/s** | **1,416 MiB/s** |
| `iso-hash` `adler32(str)`                  | **31.0M ops/s** (24.4 ns) | **10.6M ops/s** (98.0 ns) | **1,324 MiB/s** | **1,328 MiB/s** |
| `adler-32` `buf(u8)`                       |     28.9M ops/s (26.7 ns) |     12.0M ops/s (84.4 ns) |       862 MiB/s |       860 MiB/s |

### xxHash (`xxh32`, `xxh64`, `xxh364`)

| Implementation                                  |                       8 B |                      64 B |          16 KiB |           1 MiB |
| :---------------------------------------------- | ------------------------: | ------------------------: | --------------: | --------------: |
| `iso-hash` `xxh32(u8)`                          | **27.0M ops/s** (29.5 ns) | **23.1M ops/s** (45.1 ns) | **2,700 MiB/s** | **2,680 MiB/s** |
| `iso-hash` `xxh32(str)`                         | **29.0M ops/s** (26.6 ns) | **11.7M ops/s** (87.4 ns) | **2,367 MiB/s** | **2,412 MiB/s** |
| `js-xxhash` `xxHash32(str)`                     |     5.3M ops/s (197.3 ns) |     4.3M ops/s (250.9 ns) |     1,470 MiB/s |     1,494 MiB/s |
| `xxhashjs` `h32(buf)`                           |     2.7M ops/s (375.5 ns) |     3.0M ops/s (358.4 ns) |       634 MiB/s |       650 MiB/s |
| `xxhash-wasm` `h32Raw(u8)` _(async WASM)_       |     23.6M ops/s (42.8 ns) |     21.1M ops/s (51.8 ns) |     6,307 MiB/s |     6,303 MiB/s |
| `iso-hash` `xxh64(u8)`                          |     16.2M ops/s (69.2 ns) |     4.8M ops/s (209.5 ns) |   **705 MiB/s** |   **701 MiB/s** |
| `iso-hash` `xxh364(u8)`                         | **21.4M ops/s** (52.0 ns) | **5.9M ops/s** (171.5 ns) |   **826 MiB/s** |   **826 MiB/s** |
| `xxh3-ts` `XXH64(buf)`                          |     4.5M ops/s (229.9 ns) |    0.69M ops/s (1,489 ns) |        93 MiB/s |               — |
| `xxhash-wasm` `h64Raw(u8)` _(async WASM)_       |     21.9M ops/s (49.4 ns) |     20.1M ops/s (56.7 ns) |    11,369 MiB/s |    11,453 MiB/s |
| `@node-rs/xxhash` `xxh64` _(native N-API)_      |     7.7M ops/s (132.8 ns) |     7.2M ops/s (141.7 ns) |    12,603 MiB/s |    13,982 MiB/s |
| `@node-rs/xxhash` `xxh3.xxh64` _(native N-API)_ |     7.3M ops/s (140.4 ns) |     5.9M ops/s (172.0 ns) |     2,686 MiB/s |     2,751 MiB/s |

### FNV-1a & SipHash-2-4

| Implementation                  |                       8 B |                      64 B |        16 KiB |         1 MiB |
| :------------------------------ | ------------------------: | ------------------------: | ------------: | ------------: |
| `iso-hash` `fnv1a32(u8)`        | **28.3M ops/s** (27.4 ns) | **11.3M ops/s** (91.0 ns) | **754 MiB/s** | **765 MiB/s** |
| `iso-hash` `fnv1a64(u8)`        | **21.2M ops/s** (51.9 ns) | **3.9M ops/s** (259.5 ns) | **257 MiB/s** | **257 MiB/s** |
| `@sindresorhus/fnv1a` 64 (`u8`) |     3.3M ops/s (314.7 ns) |    0.50M ops/s (2,043 ns) |      31 MiB/s |             — |
| `iso-hash` `siphash24(u8)`      | **12.9M ops/s** (80.6 ns) | **6.2M ops/s** (163.7 ns) | **662 MiB/s** | **657 MiB/s** |
| `siphash` (`u8`)                |     2.1M ops/s (474.7 ns) |    0.99M ops/s (1,016 ns) |     100 MiB/s |     100 MiB/s |

## License

MIT © [Hugo Dias](http://hugodias.me)
