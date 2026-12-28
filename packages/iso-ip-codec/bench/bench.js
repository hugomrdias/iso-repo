// @ts-nocheck
/** biome-ignore-all lint/suspicious/noConsole: benchmark */

import { gzipSync } from 'node:zlib'
import * as ipCodec from '@leichtgewicht/ip-codec'
import * as esbuild from 'esbuild'
import { Address4, Address6 } from 'ip-address'
import ipaddr from 'ipaddr.js'
import { Netmask } from 'netmask'
import { Bench } from 'tinybench'
import { cidrContains, parseCidr } from '../src/cidr.js'
import { classifyIp, isPublic, parseIpv4, parseIpv6 } from '../src/index.js'
import { IpTrie } from '../src/trie.js'
import {
  encodeIpv4,
  encodeIpv6,
  readIpv4,
  readIpv6,
  writeIpv4,
  writeIpv6,
} from '../src/wire.js'

const IPV4_STR = '192.0.2.128'
const IPV6_STR = '2001:db8:85a3::8a2e:370:7334'
const IPV4_WIRE = encodeIpv4(IPV4_STR)
const IPV6_WIRE = encodeIpv6(IPV6_STR)
const OUT4 = new Uint8Array(4)
const OUT16 = new Uint8Array(16)
const OUT_CODEC4 = new Uint8Array(4)
const OUT_CODEC16 = new Uint8Array(16)

// Deterministic 1,000-CIDR table (800 IPv4 + 200 IPv6)
let seed = 0x9e3779b9
function nextU32() {
  seed ^= seed << 13
  seed ^= seed >>> 17
  seed ^= seed << 5
  return seed >>> 0
}

const cidrsV4 = []
for (let i = 0; i < 1000; i++) {
  const a = 1 + (nextU32() % 220)
  const b = nextU32() & 0xff
  const c = nextU32() & 0xff
  const prefix = 16 + (i % 13) // /16../28
  cidrsV4.push(`${a}.${b}.${c}.0/${prefix}`)
}

const trie = new IpTrie()
const ipaddrCidrs = []
const ipAddressCidrs = []
const netmaskCidrs = []
for (let i = 0; i < cidrsV4.length; i++) {
  const cidr = cidrsV4[i]
  trie.add(cidr, i)
  ipaddrCidrs.push(ipaddr.parseCIDR(cidr))
  ipAddressCidrs.push(new Address4(cidr))
  netmaskCidrs.push(new Netmask(cidr))
}

const QUERY_IPS = [
  cidrsV4[777].split('/')[0],
  cidrsV4[999].split('/')[0],
  '8.8.8.8',
  cidrsV4[123].split('/')[0],
]
const CIDR_SINGLE = '192.168.0.0/16'
const CIDR_PARSED_ISO = parseCidr(CIDR_SINGLE)
const CIDR_PARSED_IPADDR = ipaddr.parseCIDR(CIDR_SINGLE)
const CIDR_PARSED_IPADDRESS = new Address4(CIDR_SINGLE)
const CIDR_PARSED_NETMASK = new Netmask(CIDR_SINGLE)
const CIDR_TARGET_V4 = '192.168.42.99'

function measureAlloc(fn, iters = 50_000) {
  if (typeof globalThis.gc !== 'function') {
    return null
  }
  for (let i = 0; i < 5_000; i++) {
    fn()
  }
  globalThis.gc()
  const before = process.memoryUsage().heapUsed
  for (let i = 0; i < iters; i++) {
    fn()
  }
  const after = process.memoryUsage().heapUsed
  return Math.max(0, Math.round((after - before) / iters))
}

async function runSuite(title, tasks, time = 300) {
  const bench = new Bench({ time, warmupTime: 100 })
  for (const [name, fn] of tasks) {
    bench.add(name, fn)
  }
  await bench.run()

  console.log(`\n=== ${title} ===`)
  const rows = bench.tasks.map((t, idx) => {
    const res = t.result
    if (res.state === 'errored' || !res.throughput) {
      throw new Error(
        `Task "${t.name}" failed: ${res.error?.stack ?? res.error}`
      )
    }
    const hz = res.throughput.mean
    const nsPerOp = res.latency.mean * 1e6
    const allocB = measureAlloc(tasks[idx][1], hz > 1_000_000 ? 100_000 : 5_000)
    return {
      Library: t.name,
      'ops/sec': Math.round(hz).toLocaleString('en-US'),
      'M ops/s': (hz / 1e6).toFixed(2),
      'ns/op':
        nsPerOp < 1000
          ? nsPerOp.toFixed(1)
          : Math.round(nsPerOp).toLocaleString('en-US'),
      'alloc B/op': allocB === null ? 'n/a' : `${allocB} B`,
    }
  })
  console.table(rows)
  return rows
}

async function measureBundleSize(entryCode, resolveDir) {
  const res = await esbuild.build({
    stdin: { contents: entryCode, resolveDir, loader: 'js' },
    bundle: true,
    minify: true,
    format: 'esm',
    platform: 'browser',
    write: false,
  })
  const raw = res.outputFiles[0].contents
  const gz = gzipSync(raw, { level: 9 })
  return {
    rawKB: (raw.length / 1024).toFixed(2),
    gzipKB: (gz.length / 1024).toFixed(2),
  }
}

console.log(`Node.js ${process.version} (${process.arch} ${process.platform})`)

let sink = 0

await runSuite('IPv4 Parse', [
  [
    'iso-ip-codec (parseIpv4)',
    () => {
      sink ^= parseIpv4(IPV4_STR)
    },
  ],
  [
    '@leichtgewicht/ip-codec',
    () => {
      sink ^= ipCodec.v4.encode(IPV4_STR, OUT_CODEC4, 0)[0]
    },
  ],
  [
    'ipaddr.js',
    () => {
      sink ^= ipaddr.parse(IPV4_STR).octets[0]
    },
  ],
  [
    'ip-address',
    () => {
      sink ^= new Address4(IPV4_STR).parsedAddress[0].length
    },
  ],
  [
    'netmask',
    () => {
      sink ^= new Netmask(`${IPV4_STR}/32`).netLong
    },
  ],
])

await runSuite('IPv6 Parse', [
  [
    'iso-ip-codec (parseIpv6)',
    () => {
      sink ^= Number(parseIpv6(IPV6_STR) & 0xffn)
    },
  ],
  [
    '@leichtgewicht/ip-codec',
    () => {
      sink ^= ipCodec.v6.encode(IPV6_STR, OUT_CODEC16, 0)[0]
    },
  ],
  [
    'ipaddr.js',
    () => {
      sink ^= ipaddr.parse(IPV6_STR).parts[0]
    },
  ],
  [
    'ip-address',
    () => {
      sink ^= new Address6(IPV6_STR).parsedAddress.length
    },
  ],
])

await runSuite('IPv4 Wire Encode (zero-alloc write vs alloc)', [
  [
    'iso-ip-codec/wire (writeIpv4)',
    () => {
      sink ^= writeIpv4(IPV4_STR, OUT4, 0)
    },
  ],
  [
    'iso-ip-codec/wire (encodeIpv4)',
    () => {
      sink ^= encodeIpv4(IPV4_STR)[0]
    },
  ],
  [
    '@leichtgewicht/ip-codec (v4.encode)',
    () => {
      sink ^= ipCodec.v4.encode(IPV4_STR, OUT_CODEC4, 0)[0]
    },
  ],
  [
    'ipaddr.js (parse+toByteArray)',
    () => {
      sink ^= ipaddr.parse(IPV4_STR).toByteArray()[0]
    },
  ],
])

await runSuite('IPv4 Wire Decode', [
  [
    'iso-ip-codec/wire (readIpv4)',
    () => {
      sink ^= readIpv4(IPV4_WIRE, 0).length
    },
  ],
  [
    '@leichtgewicht/ip-codec (v4.decode)',
    () => {
      sink ^= ipCodec.v4.decode(IPV4_WIRE, 0).length
    },
  ],
  [
    'ipaddr.js (fromByteArray+toString)',
    () => {
      sink ^= ipaddr.fromByteArray(IPV4_WIRE).toString().length
    },
  ],
])

await runSuite('IPv6 Wire Encode (zero-alloc write vs alloc)', [
  [
    'iso-ip-codec/wire (writeIpv6)',
    () => {
      sink ^= writeIpv6(IPV6_STR, OUT16, 0)
    },
  ],
  [
    'iso-ip-codec/wire (encodeIpv6)',
    () => {
      sink ^= encodeIpv6(IPV6_STR)[0]
    },
  ],
  [
    '@leichtgewicht/ip-codec (v6.encode)',
    () => {
      sink ^= ipCodec.v6.encode(IPV6_STR, OUT_CODEC16, 0)[0]
    },
  ],
  [
    'ipaddr.js (parse+toByteArray)',
    () => {
      sink ^= ipaddr.parse(IPV6_STR).toByteArray()[0]
    },
  ],
])

await runSuite('IPv6 Wire Decode (RFC 5952)', [
  [
    'iso-ip-codec/wire (readIpv6)',
    () => {
      sink ^= readIpv6(IPV6_WIRE, 0).length
    },
  ],
  [
    '@leichtgewicht/ip-codec (v6.decode)',
    () => {
      sink ^= ipCodec.v6.decode(IPV6_WIRE, 0).length
    },
  ],
  [
    'ipaddr.js (fromByteArray+toString)',
    () => {
      sink ^= ipaddr.fromByteArray(IPV6_WIRE).toString().length
    },
  ],
])

await runSuite('Classification (SSRF isPublic / range)', [
  [
    'iso-ip-codec (isPublic v4)',
    () => {
      sink ^= isPublic('169.254.169.254') ? 1 : 0
    },
  ],
  [
    'iso-ip-codec (classifyIp v6 mapped)',
    () => {
      sink ^= classifyIp('::ffff:127.0.0.1').isPublic ? 1 : 0
    },
  ],
  [
    'ipaddr.js (parse+range v4)',
    () => {
      sink ^= ipaddr.parse('169.254.169.254').range() === 'unicast' ? 1 : 0
    },
  ],
  [
    'ipaddr.js (process+range v6 mapped)',
    () => {
      sink ^= ipaddr.process('::ffff:127.0.0.1').range() === 'unicast' ? 1 : 0
    },
  ],
])

await runSuite('CIDR Containment (single CIDR)', [
  [
    'iso-ip-codec/cidr (string)',
    () => {
      sink ^= cidrContains(CIDR_SINGLE, CIDR_TARGET_V4) ? 1 : 0
    },
  ],
  [
    'iso-ip-codec/cidr (pre-parsed)',
    () => {
      sink ^= cidrContains(CIDR_PARSED_ISO, CIDR_TARGET_V4) ? 1 : 0
    },
  ],
  [
    'ipaddr.js (pre-parsed)',
    () => {
      sink ^= ipaddr.parse(CIDR_TARGET_V4).match(CIDR_PARSED_IPADDR) ? 1 : 0
    },
  ],
  [
    'ip-address (pre-parsed)',
    () => {
      sink ^= new Address4(CIDR_TARGET_V4).isInSubnet(CIDR_PARSED_IPADDRESS)
        ? 1
        : 0
    },
  ],
  [
    'netmask (pre-parsed)',
    () => {
      sink ^= CIDR_PARSED_NETMASK.contains(CIDR_TARGET_V4) ? 1 : 0
    },
  ],
])

let qIdx = 0
await runSuite(
  '1,000-CIDR Lookup (IpTrie vs Linear Scan)',
  [
    [
      'iso-ip-codec/trie (IpTrie.match)',
      () => {
        const ip = QUERY_IPS[qIdx++ & 3]
        sink ^= trie.match(ip) ?? 0
      },
    ],
    [
      'ipaddr.js (1000 linear match)',
      () => {
        const parsed = ipaddr.parse(QUERY_IPS[qIdx++ & 3])
        for (let i = 0; i < ipaddrCidrs.length; i++) {
          if (parsed.match(ipaddrCidrs[i])) {
            sink ^= i
            break
          }
        }
      },
    ],
    [
      'netmask (1000 linear contains)',
      () => {
        const ip = QUERY_IPS[qIdx++ & 3]
        for (let i = 0; i < netmaskCidrs.length; i++) {
          if (netmaskCidrs[i].contains(ip)) {
            sink ^= i
            break
          }
        }
      },
    ],
    [
      'ip-address (1000 linear isInSubnet)',
      () => {
        const addr = new Address4(QUERY_IPS[qIdx++ & 3])
        for (let i = 0; i < ipAddressCidrs.length; i++) {
          if (addr.isInSubnet(ipAddressCidrs[i])) {
            sink ^= i
            break
          }
        }
      },
    ],
  ],
  300
)

console.log('\n=== Bundle Sizes (esbuild --minify + gzip -9) ===')
const resolveDir = new URL('.', import.meta.url).pathname
const bundles = [
  ['iso-ip-codec/wire', `export * from '../src/wire.js'`],
  ['iso-ip-codec (root)', `export * from '../src/index.js'`],
  ['iso-ip-codec/cidr', `export * from '../src/cidr.js'`],
  ['iso-ip-codec/trie', `export * from '../src/trie.js'`],
  [
    'iso-ip-codec (all subpaths)',
    `export * from '../src/index.js'; export * from '../src/cidr.js'; export * from '../src/trie.js'`,
  ],
  ['@leichtgewicht/ip-codec', `export * from '@leichtgewicht/ip-codec'`],
  ['ipaddr.js', `export { default } from 'ipaddr.js'`],
  ['ip-address', `export * from 'ip-address'`],
  ['netmask', `export * from 'netmask'`],
]
const sizeRows = []
for (const [name, code] of bundles) {
  const s = await measureBundleSize(code, resolveDir)
  sizeRows.push({
    Bundle: name,
    'Minified (KB)': s.rawKB,
    'Gzip (KB)': s.gzipKB,
  })
}
console.table(sizeRows)

if (sink === 0xdeadbeef) {
  console.log(sink)
}
