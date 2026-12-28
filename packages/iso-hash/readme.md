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

Measured on Node.js v26.13.1 (Apple Silicon) via [`bench/run.js`](./bench/run.js). Throughput and V8 heap memory are measured per call on 16 KiB inputs (`--expose-gc`); sizes are tree-shaken minified + gzipped with `0` runtime dependencies across all subpaths.

| Algorithm                 |  Throughput |                          vs Baseline | Memory | Size (gzip) |
| :------------------------ | ----------: | -----------------------------------: | -----: | ----------: |
| `murmur3X8632(str)`       | 1,804 MiB/s |            **2.1×** vs `imurmurhash` |  218 B |     1.35 KB |
| `murmur3X6464Be(u8, out)` |   862 MiB/s | **10.6×** vs `@multiformats/murmur3` |    0 B |     1.95 KB |
| `crc32(u8)`               | 2,105 MiB/s |                 **1.2×** vs `crc-32` |  120 B |     1.16 KB |
| `adler32(u8)`             | 1,421 MiB/s |               **1.7×** vs `adler-32` |   17 B |     1.07 KB |
| `xxh32(u8)`               | 2,690 MiB/s |               **4.3×** vs `xxhashjs` |    0 B |     1.09 KB |
| `xxh64(u8)`               |   683 MiB/s |              **17.4×** vs `xxhashjs` |  113 B |     1.86 KB |
| `xxh364(u8)`              |   820 MiB/s |                **9.0×** vs `xxh3-ts` |  134 B |     2.95 KB |
| `fnv1a32(u8)`             |   741 MiB/s |   **22.1×** vs `@sindresorhus/fnv1a` |   16 B |     1.50 KB |
| `fnv1a64(u8)`             |   249 MiB/s |   **14.2×** vs `@sindresorhus/fnv1a` |   96 B |     1.50 KB |
| `siphash24(u8)`           |   647 MiB/s |                **6.6×** vs `siphash` |   97 B |     2.43 KB |

- **Short keys (`8 B`)**: `11–35M ops/s`, beating both `xxhash-wasm` (`1.1–1.6×`) and `@node-rs/*` (`2.1–2.9×`) due to zero FFI/WASM boundary overhead.
- **Bundle size & memory**: Full package is `11.9 KB` gzip (`0` deps; subpaths `1.07–2.95 KB` gzip). Passing a reusable `out` buffer to `murmur3X6464Be` or streaming `.digestBytes(out)` allocates `0 B/op`.
- **Native/WASM 1 MiB ceilings**: `node:zlib` `crc32` 25.3 GiB/s, `@node-rs/crc32c` 23.9 GiB/s, `@node-rs/xxhash` `xxh64` 14.0 GiB/s, `xxhash-wasm` `h64Raw` 11.5 GiB/s.

Run locally:

```sh
cd packages/iso-hash/bench && npm install && npm run bench
```

## License

MIT © [Hugo Dias](http://hugodias.me)
