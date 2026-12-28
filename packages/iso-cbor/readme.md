# iso-cbor

Fast, strict, zero-dependency isomorphic CBOR ([RFC 8949](https://www.rfc-editor.org/rfc/rfc8949.html)) codec for Node.js, browsers, Deno, Bun, and Cloudflare Workers.

## Features

- **Fast single-pass direct-buffer codec** — no intermediate `Token` objects, no `eval`/`new Function`, no native addons, always bare `Uint8Array`.
- **Safe & strict by default** — iterative heap-stack decoder (immune to JS call-stack overflow) with `maxDepth`, upfront length-bomb checks, duplicate map key rejection (never leaking untrusted keys into error messages), strict UTF-8, and `__proto__` safety.
- **Deterministic encoding & verification** — RFC 8949 §4.2.1 Core Deterministic Encoding (CDE), COSE / WebAuthn strict profiles, and IPLD DAG-CBOR (`0x71`) with single-pass canonical order verification.
- **Streaming boundary scanner** — incremental O(depth)-memory `CborScanner` / `scanCborEnd` for framing `CBOR_header || payload` streams.
- **Zero-allocation wire primitives** — low-level `headLength`, `writeHead`, `readHead`, and IEEE 754 float16 helpers for fixed-schema codecs.

## Install

```sh
pnpm add iso-cbor
```

## Subpath Exports

| Subpath               | Contents                                                                                                                                                                                                         |
| :-------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `iso-cbor`            | `encode`, `decode`, `decodeFirst`, `decodeSequence`, `Tag`, `Simple`, `CborError`, profile presets (`cdeEncodeOptions`, `cdeDecodeOptions`, `coseEncodeOptions`, `coseDecodeOptions`, `permissiveDecodeOptions`) |
| `iso-cbor/dag`        | Strict IPLD DAG-CBOR (`name`, `code = 0x71`, `encode`, `decode`, `decodeFirst`, `CidLink`, `isCidLink`)                                                                                                          |
| `iso-cbor/scanner`    | Incremental streaming boundary scanner (`CborScanner`, `scanCborEnd`, `peekMajorType`)                                                                                                                           |
| `iso-cbor/primitives` | Low-level wire primitives (`headLength`, `writeHead`, `readHead`, `float16ToNumber`, `numberToFloat16`, `numberToFloat32`, `encodeBigIntBytes`, `decodeBigIntBytes`)                                             |
| `iso-cbor/types`      | TypeScript type definitions                                                                                                                                                                                      |

## Usage

### Core RFC 8949 / CDE

```js
import { encode, decode, decodeFirst, cdeDecodeOptions } from 'iso-cbor'

const bytes = encode({ b: 1, a: 2, data: new Uint8Array([1, 2, 3]) })
const value = decode(bytes, cdeDecodeOptions)

// Prefix decoding (e.g. WebAuthn authenticatorData or COSE header || ciphertext)
const [item, bytesRead] = decodeFirst(bytes)
```

### Strict COSE / Integer-Keyed Maps

```js
import { encode, decode, coseEncodeOptions, coseDecodeOptions } from 'iso-cbor'

const header = new Map([
  [1, -65793],
  [3, 'application/vnd.ipld.car'],
])
const bytes = encode(header, coseEncodeOptions)
const decoded = decode(bytes, coseDecodeOptions) // Map
```

### IPLD DAG-CBOR (`0x71`)

```js
import * as dagCbor from 'iso-cbor/dag'

const bytes = dagCbor.encode({
  roots: [new dagCbor.CidLink(cidBytes)],
  version: 1,
})
const decoded = dagCbor.decode(bytes)
```

### Incremental Stream Boundary Scanner

```js
import { CborScanner } from 'iso-cbor/scanner'

const scanner = new CborScanner({ maxDepth: 8, maxBytes: 64 * 1024 })
for await (const chunk of stream) {
  const step = scanner.update(chunk)
  if (step.done) {
    const trailingPayload = chunk.subarray(step.bytesConsumed)
    break
  }
}
```

## License

MIT © [Hugo Dias](http://hugodias.me)
