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

Measured on Node.js v26.13.1 (Apple Silicon, `tinybench` v6). Bundle sizes are tree-shaken `esbuild --bundle --minify` + gzip; memory is steady-state V8 heap allocated per call on a 16 KiB input (`--expose-gc`). Speedups are shown inline relative to each baseline:

| `iso-hash`                | Baseline                       |                    8 B Throughput |   1 MiB Throughput (`*` = 16 KiB) |        Alloc / op (16 KiB) |                   Size (gzip) |
| :------------------------ | :----------------------------- | --------------------------------: | --------------------------------: | -------------------------: | ----------------------------: |
| `murmur3X8632(str)`       | `imurmurhash`                  |            31.4M ops/s (**1.6×**) |            1,908 MiB/s (**2.2×**) |              ~18 B vs 19 B |            1.35 KB vs 1.16 KB |
| `murmur3X6464Be(u8, out)` | `@multiformats/murmur3`        |            15.5M ops/s (**4.6×**) |             858 MiB/s (**10.7×**) |        **~0 B** vs 18.9 KB |        **1.95 KB** vs 2.16 KB |
| `murmur3X6464Be(u8, out)` | `filoz/unixfs` BigInt          |            15.5M ops/s (**3.3×**) |              858 MiB/s (**7.9×**) |        **~0 B** vs 15.2 KB |                       1.95 KB |
| `crc32(u8)`               | `crc-32` / `crc`               | 26.8M ops/s (**1.0×** / **1.4×**) | 2,131 MiB/s (**1.2×** / **7.2×**) |       111 B vs 7 B / 175 B | **1.16 KB** vs 1.18 / 8.05 KB |
| `crc32(str)`              | `crc-32`                       |            35.1M ops/s (**1.4×**) |            1,944 MiB/s (**5.1×**) |              16 B _(64 B)_ |        **1.16 KB** vs 1.18 KB |
| `crc32c(u8)`              | `@node-rs/crc32` _(native)_    |            27.1M ops/s (**2.7×**) |             2,129 MiB/s _(0.09×)_ |                      111 B |           1.66 KB _(all CRC)_ |
| `adler32(u8)`             | `adler-32`                     |            27.1M ops/s (**0.9×**) |            1,416 MiB/s (**1.6×**) |           **~0 B** vs ~0 B |            1.07 KB vs 0.82 KB |
| `xxh32(u8)`               | `xxhashjs` / `xxhash-wasm`     | 27.0M ops/s (**9.9×** / **1.1×**) |  2,680 MiB/s (**4.1×** / _0.43×_) |   **17 B** vs 1.7 KB / 0 B | **1.09 KB** vs 4.22 / 2.09 KB |
| `xxh32(str)`              | `js-xxhash` / `xxhash-wasm`    | 29.0M ops/s (**5.5×** / **1.6×**) |  2,412 MiB/s (**1.6×** / _0.41×_) | **16 B** vs 296 B _(64 B)_ |     1.09 KB vs 0.54 / 2.09 KB |
| `xxh64(u8)`               | `xxhashjs` / `@node-rs/xxhash` | 16.2M ops/s (**630×** / **2.1×**) |  705 MiB/s* (**18.0×** / _0.06×_) |         **96 B** vs 2.5 KB |        **1.86 KB** vs 4.22 KB |
| `xxh364(u8)`              | `xxh3-ts` / `@node-rs/xxhash`  | 21.4M ops/s (**4.8×** / **2.9×**) |   826 MiB/s* (**8.9×** / _0.31×_) |        **133 B** vs 4.9 KB |        **2.95 KB** vs 3.27 KB |
| `fnv1a32(u8)`             | `@sindresorhus/fnv1a`          |            28.3M ops/s (**8.9×**) |            754 MiB/s* (**25.7×**) |         **0 B** vs 16.1 KB |            1.50 KB vs 0.99 KB |
| `fnv1a64(u8)`             | `@sindresorhus/fnv1a`          |            21.2M ops/s (**6.4×**) |             257 MiB/s* (**8.4×**) |       **112 B** vs 16.1 KB |  1.50 KB _(32+64)_ vs 0.99 KB |
| `siphash24(u8)`           | `siphash`                      |            11.5M ops/s (**5.5×**) |              659 MiB/s (**6.6×**) |         **112 B** vs 491 B | 2.43 KB _(64+128)_ vs 1.24 KB |

- **Static memory**: 2 KiB shared UTF-8 scratch buffer; lazy 16 KiB `Int32Array` lookup table per CRC polynomial (allocated on first call); 0 B lookup tables for MurmurHash3, xxHash, Adler-32, FNV-1a, and SipHash. Per-call 64-bit `bigint` allocations (`96–133 B`) are constant O(1) at finalization, independent of input length (`0 B/op` with streaming `.digestBytes(out)` or `murmur3X6464Be(u8, 0, out)`).
- **Full bundle size**: Importing all 12 algorithms + streaming classes from `iso-hash` is **36.2 KB min / 11.9 KB gzip**; subpath imports tree-shake down to **1.07–2.95 KB gzip**.
- **Native/WASM 1 MiB ceilings**: `node:zlib` `crc32` 25.3 GiB/s, `@node-rs/crc32c` 23.9 GiB/s, `@node-rs/xxhash` `xxh64` 14.0 GiB/s, `xxhash-wasm` `h64Raw` 11.5 GiB/s. On short keys (`8–64 B`), `iso-hash` beats both WASM and native N-API due to zero boundary-crossing overhead.

## License

MIT © [Hugo Dias](http://hugodias.me)
