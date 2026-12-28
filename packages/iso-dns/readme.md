# iso-dns

Fast, strict, isomorphic DNS wire packet codec (RFC 1035, EDNS0 RFC 6891, DoH RFC 8484, DNSSEC RFC 4034/5155, SVCB/HTTPS RFC 9460) for Node.js, browsers, Deno, Bun, and Cloudflare Workers.

## Features

- **Pure `Uint8Array`, browser & runtime native** — no Node `Buffer`, no `eval`/`new Function`, tree-shakeable ESM with `sideEffects: false`, strict TypeScript discriminated unions for every RR type, and zero-allocation IPv4/IPv6 wire encoding via [`iso-ip-codec`](../iso-ip-codec).
- **22 typed RR codecs + opaque fallback** — `A`, `AAAA` (RFC 5952 canonical), `CNAME`, `NS`, `PTR`, `MX`, `TXT`, `SOA`, `SRV`, `CAA`, `NAPTR`, `TLSA`, `SSHFP`, `SVCB`, `HTTPS` (RFC 9460/9461 SvcParams), `OPT` (EDNS0 + 12-bit extended RCODEs), `DNSKEY`, `DS`, `RRSIG`, `NSEC`, `NSEC3`, `NSEC3PARAM`, plus lossless `Uint8Array` fallback for unknown numeric RR types.
- **RFC 1035 name compression & TCP/DoH framing** — single-pass encoder with optional suffix compression (respecting RFC 3597 §4 so post-RFC 1035 RDATA names are never compressed), raw DoH RFC 8484 framing (`encode` / `decode`), and 2-byte TCP framing (`streamEncode` / `streamDecode`).
- **Hardened by default** — zero-allocation backward compression-pointer loop & amplification guards (`maxPointers`, `maxNameLength = 255`, `maxLabelLength = 63`), upfront `maxBytes` and `maxRecords` checks before allocating section arrays, strict RDLENGTH bounds checks, and privacy-safe `DnsError` (`code`, `offset`) that never interpolates untrusted domain names or RDATA bytes.

## Install

```sh
pnpm add iso-dns
```

## Subpath Exports

| Subpath         | Contents                                                                                                                                   |
| :-------------- | :----------------------------------------------------------------------------------------------------------------------------------------- |
| `iso-dns`       | `encode`, `decode`, `streamEncode`, `streamDecode`, `DnsError`, `encodeName`, `decodeName`, `nameLength`, RFC constants (`RECORD_TYPE`, …) |
| `iso-dns/name`  | Standalone zero-dep DNS label & compression-pointer codec (`encodeName`, `decodeName`, `nameLength`)                                       |
| `iso-dns/types` | TypeScript definitions and discriminated union types (`DnsPacket`, `DnsRecord`, `SvcParam`, `OptRecord`, …)                                |

## Usage

### DNS-over-HTTPS (RFC 8484) Query & Response

```js
import { decode, encode } from 'iso-dns'

const query = encode({
  id: 0, // RFC 8484 §4.1 recommends id=0 for HTTP cacheability
  rd: true,
  questions: [{ name: 'example.com', type: 'HTTPS' }],
  additionals: [{ type: 'OPT', udpPayloadSize: 1232, flagDo: true }],
})

const res = await fetch('https://cloudflare-dns.com/dns-query', {
  method: 'POST',
  headers: {
    'content-type': 'application/dns-message',
    accept: 'application/dns-message',
  },
  body: query,
})

const packet = decode(new Uint8Array(await res.arrayBuffer()))
for (const rr of packet.answers) {
  if (rr.type === 'HTTPS') {
    console.log(rr.data.priority, rr.data.target, rr.data.params)
  }
}
```

### TCP Framing (RFC 1035 §4.2.2) & Standalone Name Codec

```js
import { streamDecode, streamEncode } from 'iso-dns'
import { decodeName, encodeName, nameLength } from 'iso-dns/name'

const tcpFrame = streamEncode({
  id: 0x1234,
  rd: true,
  questions: [{ name: 'example.com', type: 'A' }],
})
const decoded = streamDecode(tcpFrame)

const wireName = encodeName('www.example.com') // 17 bytes
nameLength('www.example.com') // 17
decodeName(wireName) // { name: 'www.example.com', bytesRead: 17 }
```

## Benchmarks

Measured on Node.js `v26.15.1` (Apple Silicon) via [`bench/bench.js`](./bench/bench.js); sizes are `esbuild --minify` + `gzip -9`.

### Overview — Compressed 22-RR Response (590 B)

| Library       |     Throughput |     Memory | Size (gzip) | Deps |
| :------------ | -------------: | ---------: | ----------: | ---: |
| **`iso-dns`** | **192k ops/s** | **9.4 KB** |     11.3 KB |    1 |
| `dns-packet`  |      66k ops/s |    11.3 KB |  **8.4 KB** |    1 |

### Workloads (ops/sec)

| Workload                     |  `iso-dns` | `dns-packet` |
| :--------------------------- | ---------: | -----------: |
| Encode: DNS Query (33 B)     | **5,466k** |       2,922k |
| Decode: A + AAAA (121 B)     | **1,012k** |         421k |
| Decode: TXT + MX + SRV       |   **701k** |         323k |
| Decode: HTTPS / SVCB (184 B) | **1,415k** |            — |
| Decode: DNSSEC (329 B)       |   **867k** |         408k |
| Decode: Compressed 22-RR     |   **192k** |          66k |
| Encode: 22-RR Response       |   **197k** |          95k |

- **Compression & memory**: `iso-dns` emits `590 B` compressed vs `1,012 B` uncompressed (`42%` smaller) while encoding `2.1×` faster and allocating `5.1×` less V8 heap (`1.6 KB` vs `8.2 KB`).
- **Bundle size & deps**: `iso-dns` (`11.3 KB` gzip) depends only on `iso-ip-codec` (`iso-dns/name` tree-shakes to `2.4 KB` gzip with `0` deps); `dns-packet` (`8.4 KB` gzip) is Node CJS only (excludes browser `Buffer` polyfill, SVCB/HTTPS, and name compression).

Run locally:

```sh
cd packages/iso-dns/bench && npm install && npm run bench
```

## License

MIT © [Hugo Dias](http://hugodias.me)
