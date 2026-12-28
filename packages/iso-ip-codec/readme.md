# iso-ip-codec

Fast, strict, zero-dependency, SSRF-hardened isomorphic IPv4/IPv6 wire codec, CIDR utility, and O(32)/O(128) prefix-trie matcher for Node.js, browsers, Deno, Bun, and Cloudflare Workers.

## Features

- **Zero-regex single-pass engine** — pure `charCodeAt` parsing into packed `uint32` (IPv4) and `bigint` / 32-bit words / `Uint8Array(16)` (IPv6), with zero `eval`/`new Function`, zero Node `net`/`Buffer` dependencies, and zero runtime dependencies.
- **Zero-allocation wire codecs (`iso-ip-codec/wire`)** — `writeIpv4`, `readIpv4`, `writeIpv6`, `readIpv6`, `writeIp`, `readIp` encode and decode directly into/from caller-owned `Uint8Array` packet buffers with `0 B/op` overhead, built for protocol codecs such as `iso-dns`.
- **SSRF-hardened & strict by default** — rejects octal/leading-zero IPv4 (`0177.0.0.1`), hex (`0x7f000001`), shorthand (`127.1`), integer form (`2130706433`), whitespace, and zone IDs by default (opt-in `{ allowZoneId: true }`); classifies all IANA RFC 6890/9637 special-use ranges, CGNAT (`100.64.0.0/10`), cloud metadata (`169.254.169.254`, `fd00:ec2::254`), and unwraps IPv4-mapped (`::ffff:0:0/96`), IPv4-translated, IPv4-compatible, NAT64 (`64:ff9b::/96`), 6to4 (`2002::/16`), and Teredo (`2001::/32`); privacy-safe `IpError` never leaks untrusted inputs into error messages.
- **Strict RFC 5952 canonical IPv6 output** — lowercase hex, no leading zeros in hextets, longest run of `>= 2` zero hextets compressed with leftmost tie-break, and embedded IPv4 dotted-quad for `::ffff:0:0/96` per RFC 5952 §5 (configurable via `{ ipv4Mapped: false }` for pure hex).
- **CIDR & reverse-DNS utilities (`iso-ip-codec/cidr`)** — `parseCidr`, `formatCidr`, `normalizeCidr`, `cidrContains`, `cidrOverlaps`, `mergeCidrs`, `ipToReverseDns` (`.in-addr.arpa` / `.ip6.arpa`), and `reverseDnsToIp`.
- **Flat typed-array radix trie (`iso-ip-codec/trie`)** — O(32)/O(128) prefix-compressed binary radix trie (`IpTrie`, `createIpMatcher`) with zero `BigInt` or per-node object allocations during longest-prefix matching, failing closed on malformed inputs.

## Install

```sh
pnpm add iso-ip-codec
```

## Subpath Exports

| Subpath              | Contents                                                                                                                                                                                                                                   |
| :------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `iso-ip-codec`       | `parseIpv4`, `parseIpv6`, `parseIp`, `isIpv4`, `isIpv6`, `isIp`, `formatIpv4`, `formatIpv6`, `formatIp`, wire codecs, `classifyIpv4`, `classifyIpv6`, `classifyIp`, `isPublic`, `isPrivate`, `isSpecialUse`, `unwrapIpv4Mapped`, `IpError` |
| `iso-ip-codec/wire`  | `writeIpv4`, `readIpv4`, `encodeIpv4`, `decodeIpv4`, `writeIpv6`, `readIpv6`, `encodeIpv6`, `decodeIpv6`, `writeIp`, `readIp`, `encodeIp`, `decodeIp`, `IpError`                                                                           |
| `iso-ip-codec/cidr`  | `parseCidr`, `formatCidr`, `normalizeCidr`, `cidrContains`, `cidrOverlaps`, `mergeCidrs`, `ipToReverseDns`, `reverseDnsToIp`                                                                                                               |
| `iso-ip-codec/trie`  | `IpTrie`, `createIpMatcher`                                                                                                                                                                                                                |
| `iso-ip-codec/types` | TypeScript type definitions                                                                                                                                                                                                                |

## Usage

### Strict Parsing, Canonical Formatting & SSRF Guard

```js
import {
  classifyIp,
  formatIpv6,
  isPublic,
  parseIpv4,
  unwrapIpv4Mapped,
} from 'iso-ip-codec'

parseIpv4('192.0.2.1') // 3221225985 (uint32)
formatIpv6('2001:0DB8:0000:0000:0000:0000:0000:0001') // '2001:db8::1'
formatIpv6('::ffff:c000:0280') // '::ffff:192.0.2.128' (RFC 5952 §5)
formatIpv6('::ffff:192.0.2.128', { ipv4Mapped: false }) // '::ffff:c000:280'

isPublic('8.8.8.8') // true
isPublic('0177.0.0.1') // false (octal SSRF bypass rejected)
isPublic('169.254.169.254') // false (cloud metadata)
isPublic('fd00:ec2::254') // false (AWS IPv6 IMDS)
isPublic('::ffff:127.0.0.1') // false (IPv4-mapped loopback)

classifyIp('64:ff9b::169.254.169.254')
// { version: 6, range: 'nat64', isPublic: false, isPrivate: false,
//   isSpecialUse: true, embeddedIpv4: '169.254.169.254', embeddedRange: 'cloud-metadata' }

unwrapIpv4Mapped('::ffff:192.0.2.1') // '192.0.2.1'
```

### Zero-Allocation Wire Codecs (`iso-ip-codec/wire`)

```js
import { readIpv4, readIpv6, writeIpv4, writeIpv6 } from 'iso-ip-codec/wire'

const packet = new Uint8Array(64)
writeIpv4('192.0.2.1', packet, 12) // 4 (bytes written, 0 B allocated)
readIpv4(packet, 12) // '192.0.2.1'

writeIpv6('2001:db8::1', packet, 16) // 16 (bytes written, 0 B allocated)
readIpv6(packet, 16) // '2001:db8::1'
```

### CIDR Utilities & Reverse DNS (`iso-ip-codec/cidr`)

```js
import {
  cidrContains,
  ipToReverseDns,
  mergeCidrs,
  parseCidr,
} from 'iso-ip-codec/cidr'

parseCidr('192.168.1.42/24')
// { version: 4, ip: 0xc0a8012a, prefix: 24, network: 0xc0a80100,
//   broadcast: 0xc0a801ff, first: 0xc0a80100, last: 0xc0a801ff, mask: 0xffffff00, size: 256 }

cidrContains('10.0.0.0/8', '10.42.0.1') // true
mergeCidrs(['10.0.0.0/24', '10.0.1.0/24']) // ['10.0.0.0/23']
ipToReverseDns('192.0.2.1') // '1.2.0.192.in-addr.arpa'
```

### O(32)/O(128) Prefix-Trie Matcher (`iso-ip-codec/trie`)

```js
import { createIpMatcher, IpTrie } from 'iso-ip-codec/trie'

const routes = new IpTrie([
  ['10.0.0.0/8', 'internal'],
  ['10.20.0.0/16', 'production'],
  ['2001:db8::/32', 'docs'],
])

routes.match('10.20.30.40') // 'production' (longest-prefix match)
routes.lookup('10.20.30.40') // { value: 'production', prefix: 16 }

const isDenied = createIpMatcher(['127.0.0.0/8', '169.254.169.254', 'fc00::/7'])
isDenied('169.254.169.254') // true
isDenied('::ffff:169.254.169.254') // true (IPv4-mapped unwrapped by default)
```

## Benchmarks

Measured on Node.js `v26.15.1` (Apple Silicon) via [`bench/bench.js`](./bench/bench.js); sizes are `esbuild --minify` + `gzip -9`.

### Overview — 1,000-CIDR Lookup

| Library                            |      Throughput |     Memory | Size (gzip) |  Deps |
| :--------------------------------- | --------------: | ---------: | ----------: | ----: |
| **`iso-ip-codec/trie`** (`IpTrie`) | **15.7M ops/s** | **0 B/op** |     3.05 KB | **0** |
| `ipaddr.js` (linear scan)          |     0.33M ops/s | 1,236 B/op |     4.09 KB |     0 |
| `ip-address` (linear scan)         |     0.09M ops/s |   752 B/op |     9.50 KB |     2 |
| `netmask` (linear scan)            |     0.01M ops/s | 5,814 B/op | **2.52 KB** |     0 |

### Workloads (M ops/s)

| Workload                      | `iso-ip-codec` | `@leichtgewicht/ip-codec` | `ipaddr.js` | `ip-address` | `netmask` |
| :---------------------------- | -------------: | ------------------------: | ----------: | -----------: | --------: |
| IPv4 Wire Encode (zero-alloc) |      **32.93** |                     30.18 |        2.25 |            — |         — |
| IPv4 Wire Decode              |      **32.91** |                     28.29 |       13.74 |            — |         — |
| IPv6 Wire Encode (zero-alloc) |           9.29 |                  **9.86** |        0.66 |            — |         — |
| IPv6 Wire Decode (RFC 5952)   |       **7.71** |                      2.19 |        2.68 |            — |         — |
| SSRF `isPublic` (IPv4)        |      **27.70** |                         — |        1.64 |            — |         — |
| Classify IPv4-mapped IPv6     |       **8.61** |                         — |        0.55 |            — |         — |
| CIDR Containment (pre-parsed) |      **18.06** |                         — |        1.95 |         2.60 |      6.28 |
| 1,000-CIDR Lookup             |      **15.73** |                         — |        0.33 |         0.09 |      0.01 |

- **Zero-allocation hot paths**: `writeIpv4`, `readIpv4`, `writeIpv6`, `isPublic`, `cidrContains` (string), and `IpTrie.match` allocate `0 B/op` on the V8 heap.
- **Tree-shaken subpaths**: `iso-ip-codec/wire` (`2.04 KB`), `iso-ip-codec/trie` (`3.05 KB`), `iso-ip-codec/cidr` (`3.31 KB`), and `iso-ip-codec` root (`4.03 KB`) gzipped (`0` runtime dependencies; `@leichtgewicht/ip-codec` is `0.93 KB` wire-only without strict SSRF validation).

Run locally:

```sh
cd packages/iso-ip-codec/bench && npm install && npm run bench
```

## License

MIT © [Hugo Dias](http://hugodias.me)
