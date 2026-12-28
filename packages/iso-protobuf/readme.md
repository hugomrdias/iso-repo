# iso-protobuf

Fast, strict, zero-dependency, zero-codegen Protocol Buffers wire codec, declarative typed schema runtime, and length-delimited streaming scanner for Node.js, browsers, Deno, Bun, and Cloudflare Workers.

## Features

- **Single-pass direct-`Uint8Array` engine** — zero `eval`/`new Function` (100% CSP & Cloudflare Workers safe), zero `long` dependency (native `BigInt` for 64-bit `int64`/`uint64`/`sint64`/`fixed64`/`sfixed64` with split 32-bit math in byte loops), in-place length-delimited backpatching, and unrolled ASCII fast-paths.
- **Declarative zero-codegen schemas (`message` / `defineMessage`)** — pre-compiles O(1) field lookup tables and tags once at definition time with full TypeScript type inference, supporting proto3 & proto2 defaults, explicit `optional`/`required` presence, packed & unpacked repeated fields, nested & self-recursive messages, `oneof`, `map<K, V>`, and configurable unknown-field handling (`'skip' | 'preserve' | 'error'`).
- **Safe & strict by default** — bounded `maxDepth`, `maxBytes`, `maxFields`, and `maxRepeatedLength`, upfront length-bomb checks before slicing/allocating, strict <=10-byte varint validation, field `0` and wire types `6`/`7` rejection, strict UTF-8 decoding (no BOM stripping), `__proto__` safety for `map` fields, and privacy-safe `ProtobufError` (`code`, `offset`).
- **Streaming length-delimited scanner (`iso-protobuf/scanner`)** — incremental `DelimitedScanner`, `readDelimited`, `readDelimitedSync`, `writeDelimited`, `scanFrameBoundary`, and iterative `O(depth)` `validateWire` over `Uint8Array`, `Iterable`, `AsyncIterable`, and `ReadableStream` without upfront allocation for spoofed frame lengths.
- **Ultra-thin wire primitives (`iso-protobuf/wire`)** — tree-shakeable varint32/64, ZigZag 32/64, tag/field/wire helpers, and bounded iterative `skipField`.

## Install

```sh
pnpm add iso-protobuf
```

## Subpath Exports

| Subpath                | Contents                                                                                                                                                                                                  |
| :--------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `iso-protobuf`         | `ProtoReader`, `ProtoWriter`, `message`, `defineMessage`, `f` / `field`, `UNKNOWN_FIELDS`, `ProtobufError`, `WireType`, and wire helpers                                                                  |
| `iso-protobuf/wire`    | `WireType`, `MAX_FIELD_NUMBER`, `tag`, `wireType`, `fieldNumber`, `varintLength`, `readVarint32`, `readVarint64`, `writeVarint32`, `writeVarint64`, `zigzagEncode32/64`, `zigzagDecode32/64`, `skipField` |
| `iso-protobuf/scanner` | `DelimitedScanner`, `readDelimited`, `readDelimitedSync`, `writeDelimited`, `scanFrameBoundary`, `validateWire`                                                                                           |
| `iso-protobuf/types`   | TypeScript type definitions                                                                                                                                                                               |

## Usage

### Declarative Typed Schemas (`message`)

```js
import { f, message } from 'iso-protobuf'

const Item = message({
  sku: f.string(1),
  quantity: f.uint32(2),
  priceCents: f.int64(3),
})

const Order = message({
  id: f.uint64(1),
  items: f.repeated(2, Item),
  note: f.string(3, { optional: true }),
  metadata: f.map(4, 'string', 'string'),
})

const bytes = Order.encode({
  id: 42n,
  items: [{ sku: 'SKU-0001', quantity: 2, priceCents: 1999n }],
  metadata: { region: 'eu-west-1' },
})
const order = Order.decode(bytes)
```

### Low-Level `ProtoReader` / `ProtoWriter`

```js
import { fieldNumber, ProtoReader, ProtoWriter, WireType } from 'iso-protobuf'

const writer = new ProtoWriter()
writer.tag(1, WireType.Varint).uint64(42n)
writer.tag(2, WireType.Bytes).string('hello')
const bytes = writer.finish()

const reader = new ProtoReader(bytes)
while (!reader.done) {
  const t = reader.readTag()
  const fn = fieldNumber(t)
  if (fn === 1) console.log(reader.uint64())
  else if (fn === 2) console.log(reader.string())
  else reader.skip(t & 7, fn)
}
```

### Length-Delimited Stream Scanner (`iso-protobuf/scanner`)

```js
import { readDelimited, writeDelimited } from 'iso-protobuf/scanner'

const framed = writeDelimited(bytes)
for await (const frame of readDelimited(byteStream, {
  maxFrameBytes: 4 * 1024 * 1024,
  validateWire: true,
})) {
  handleOrder(Order.decode(frame))
}
```

## Benchmarks

Measured on Node.js `v26.13.1` (Apple Silicon) via [`bench/bench.js`](./bench/bench.js); sizes are `esbuild --minify` + `gzip -9`, and `iso-protobuf` keeps all default security guards enabled.

### Overview — Decode Medium Nested Order (539 B)

| Library                     |    Throughput |         Memory | Size (gzip) |  Deps |
| :-------------------------- | ------------: | -------------: | ----------: | ----: |
| **`iso-protobuf`** (wire)   | **238 MiB/s** |     3.35 KB/op |      5.1 KB | **0** |
| **`iso-protobuf`** (schema) |     139 MiB/s |     3.84 KB/op |     10.8 KB | **0** |
| `protobufjs`                |     114 MiB/s | **1.58 KB/op** |     29.8 KB |    11 |
| `@bufbuild/protobuf`        |     105 MiB/s |    15.09 KB/op |     28.6 KB | **0** |
| `pbf`                       |     102 MiB/s |     7.99 KB/op |  **2.3 KB** |     1 |

### Workloads (MiB/s)

| Workload                         | `iso-protobuf` (wire) | `iso-protobuf` (schema) | `pbf` | `protobufjs` | `@bufbuild/protobuf` |
| :------------------------------- | --------------------: | ----------------------: | ----: | -----------: | -------------------: |
| Decode: Small RPC (154 B)        |               **529** |                     370 |   399 |          290 |                  272 |
| Encode: Small RPC (154 B)        |                   261 |                     290 |   155 |      **394** |                  209 |
| Decode: Medium Order (539 B)     |               **238** |                     139 |   102 |          114 |                  105 |
| Encode: Medium Order (539 B)     |               **222** |                     157 |   147 |         96.9 |                  133 |
| Decode: DAG-PB 32 links (1.9 KB) |               **543** |                     324 |   311 |          308 |                  226 |
| Encode: DAG-PB 32 links (1.9 KB) |               **491** |                     344 |   310 |          285 |                  311 |
| Decode: Large Batch (24.6 KB)    |               **479** |                     271 |   266 |          207 |                  188 |
| Encode: Large Batch (24.6 KB)    |               **448** |                     327 |   375 |          188 |                  310 |

- **Zero `eval` / `new Function`**: Unlike `protobufjs` (which uses `@protobufjs/codegen` `new Function` JIT and `long`), `iso-protobuf` runs natively under strict CSP and Cloudflare Workers with full 64-bit `BigInt` precision.
- **Tree-shaken subpaths**: `iso-protobuf/wire` is `2.1 KB` gzip, `iso-protobuf/scanner` is `2.6 KB` gzip, tree-shaken `ProtoReader`/`ProtoWriter` is `5.1 KB` gzip, and full `iso-protobuf` root (including declarative `message()`) is `10.8 KB` gzip (`0` runtime dependencies).

Run locally:

```sh
cd packages/iso-protobuf/bench && npm install && npm run bench
```

## License

MIT © [Hugo Dias](http://hugodias.me)
