# iso-asn1

Fast, strict, zero-dependency isomorphic ASN.1 DER/BER TLV codec, RFC 7468 PEM framing codec, and SPKI / PKCS#8 / ECDSA / X.509 certificate & CSR primitives for Node.js, browsers, Deno, Bun, and Cloudflare Workers.

## Features

- **Iterative, zero-copy DER/BER TLV engine** — explicit heap stack (`maxDepth`, `maxNodes`, `maxBytes`) immune to JS call-stack overflow, upfront length-bomb bounds checks, zero-copy `Uint8Array` content views, and single-allocation two-pass canonical DER encoding.
- **Strict canonical DER by default (Bleichenbacher / malleability safe)** — rejects non-minimal lengths and tags, indefinite lengths (opt-in BER via `berDecodeOptions`), redundant INTEGER sign octets, non-zero BIT STRING padding bits, non-`0x00`/`0xff` BOOLEANs, constructed DER strings, invalid UTF-8, unsorted `SET` elements, and trailing bytes. Privacy-safe `Asn1Error` (`code`, `offset`) never interpolates private key material or untrusted values.
- **Zero-dep RFC 7468 PEM framing (`iso-asn1/pem`)** — fast LUT-based `decodePem`, `decodePemAll`, and `encodePem` with strict label validation, canonical base64 padding checks, and CRLF/LF support.
- **WebCrypto-ready PKI primitives (`iso-asn1/pki`)** — typed `decodeSpki` / `encodeSpki`, `decodePkcs8` / `encodePkcs8` (RFC 5208 & RFC 5958 v2), wire-level `ecdsaDerToRaw` / `ecdsaRawToDer` (IEEE P1363 `(r || s)`), and read-only `parseCertificate` / `parseCsr` exposing zero-copy `tbsBytes`, `signature`, and `subjectPublicKeyInfo.raw` for `crypto.subtle.verify()`.
- **Tree-shakeable subpath exports** — zero runtime dependencies, no `eval`/`new Function`, no Node `Buffer` dependency (`sideEffects: false`).

## Install

```sh
pnpm add iso-asn1
```

## Subpath Exports

| Subpath               | Contents                                                                                                                                                                  |
| :-------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `iso-asn1`            | `decode`, `decodeFirst`, `encode`, `Asn1Error`, `Tag`, `TagClass`, `derDecodeOptions`, `berDecodeOptions`, OID & universal value decoders/builders (`asn1Sequence`, etc.) |
| `iso-asn1/pem`        | `decodePem`, `decodePemAll`, `encodePem`                                                                                                                                  |
| `iso-asn1/pki`        | `Oid`, `decodeSpki`, `encodeSpki`, `decodePkcs8`, `encodePkcs8`, `ecdsaDerToRaw`, `ecdsaRawToDer`, `parseCertificate`, `parseCsr`                                         |
| `iso-asn1/primitives` | `readTag`, `readLength`, `writeTag`, `writeLength`, `tagLength`, `lengthByteLength`, `tlvLength`, `encodeOid`, `decodeOid`, `Tag`, `TagClass`, `CONSTRUCTED_BIT`          |
| `iso-asn1/types`      | TypeScript type definitions                                                                                                                                               |

## Usage

### DER TLV Codec

```js
import {
  asn1Integer,
  asn1Oid,
  asn1Sequence,
  asn1Utf8String,
  decode,
  decodeInteger,
  decodeOid,
  decodeUtf8String,
  encode,
} from 'iso-asn1'

const der = encode(
  asn1Sequence([
    asn1Integer(42),
    asn1Oid('1.2.840.10045.2.1'),
    asn1Utf8String('hello'),
  ])
)

const node = decode(der)
decodeInteger(node.children[0]) // 42n
decodeOid(node.children[1]) // '1.2.840.10045.2.1'
decodeUtf8String(node.children[2]) // 'hello'
```

### X.509 Certificate Parsing & WebCrypto Verification

```js
import { decodePem } from 'iso-asn1/pem'
import { ecdsaDerToRaw, parseCertificate } from 'iso-asn1/pki'

const { bytes } = decodePem(certPem, { expectedLabel: 'CERTIFICATE' })
const cert = parseCertificate(bytes)

const pubKey = await crypto.subtle.importKey(
  'spki',
  cert.subjectPublicKeyInfo.raw,
  { name: 'ECDSA', namedCurve: 'P-256' },
  false,
  ['verify']
)
const valid = await crypto.subtle.verify(
  { name: 'ECDSA', hash: 'SHA-256' },
  pubKey,
  ecdsaDerToRaw(cert.signature, 32),
  cert.tbsBytes
)
```

### SPKI, PKCS#8, and ECDSA Signatures

```js
import {
  decodePkcs8,
  decodeSpki,
  ecdsaDerToRaw,
  ecdsaRawToDer,
  encodeSpki,
  Oid,
} from 'iso-asn1/pki'

const spki = decodeSpki(spkiDer) // { algorithm, publicKey, namedCurve, raw }
const reEncoded = encodeSpki({
  algorithm: Oid.EC_PUBLIC_KEY,
  namedCurve: Oid.P256,
  publicKey: spki.publicKey,
})

const pkcs8 = decodePkcs8(pkcs8Der) // { version, algorithm, privateKey, raw }
const derSig = ecdsaRawToDer(rawP1363Sig, 32)
const rawSig = ecdsaDerToRaw(derSig, 32)
```

## Benchmarks

Measured on Node.js `v26.15.1` (Apple Silicon) via [`bench/bench.js`](./bench/bench.js) with all default strict DER security guards enabled; sizes are `esbuild --minify` + `gzip -9`.

### Overview — X.509v3 Certificate (RSA-2048, 973 B DER)

| Library                                 |    Throughput |     Memory | Size (gzip) |  Deps |
| :-------------------------------------- | ------------: | ---------: | ----------: | ----: |
| **`iso-asn1`** (`decode` TLV)           | **246 MiB/s** | **1.2 KB** |  **7.8 KB** | **0** |
| **`iso-asn1/pki`** (`parseCertificate`) |    94.8 MiB/s |     2.8 KB |     11.3 KB | **0** |
| `node-forge` (`asn1.fromDer`)           |     199 MiB/s |     1.2 KB |     81.0 KB |     0 |
| `node-forge` (`certificateFromAsn1`)    |    29.8 MiB/s |    30.7 KB |     81.0 KB |     0 |
| `asn1js` (`fromBER`)                    |     9.2 MiB/s |     2.1 KB |     17.7 KB |     3 |
| `@peculiar/x509` (`X509Certificate`)    |     5.2 MiB/s |     8.2 KB |     59.5 KB |    11 |

### Workloads (MiB/s)

| Workload                            | `iso-asn1` | `node-forge` | `asn1.js` | `asn1js` | `@peculiar/x509` |
| :---------------------------------- | ---------: | -----------: | --------: | -------: | ---------------: |
| DER Decode — X.509v3 Cert (973 B)   |    **246** |          199 |         — |      9.2 |                — |
| Full X.509v3 Cert Parse (973 B)     |   **94.8** |         29.8 |         — |        — |              5.2 |
| DER Encode — X.509v3 Cert (973 B)   |    **410** |          258 |         — |     15.3 |                — |
| PEM Decode — X.509v3 Cert (1,375 B) |  **1,243** |         34.3 |         — |        — |              6.8 |
| SPKI Decode — EC P-256 (91 B)       |        158 |      **209** |       109 |     10.0 |                — |
| ECDSA DER → Raw P1363 (71 B)        |    **651** |            — |       135 |     28.8 |                — |

- **Tree-shaken subpaths**: `iso-asn1/pem` (`2.1 KB`), `iso-asn1/primitives` (`2.4 KB`), `iso-asn1` root (`7.8 KB`), `iso-asn1/pki` (`11.3 KB`), and all subpaths combined (`14.3 KB` gzip, vs `19.6 KB` for Node-only `asn1.js`).
- **ECDSA & PEM throughput**: `9.61M ops/s` (`ecdsaDerToRaw`), `4.71M ops/s` (`ecdsaRawToDer`), and `948k ops/s` (`decodePem` via native `Uint8Array.fromBase64` fast-path with zero-dep JS fallback).

Run locally:

```sh
cd packages/iso-asn1/bench && npm install && npm run bench
```

## License

MIT © [Hugo Dias](http://hugodias.me)
