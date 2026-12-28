// @ts-nocheck
/** biome-ignore-all lint/suspicious/noConsole: benchmark */

/**
 * `iso-dns` benchmark suite (`tinybench` + V8 alloc/op + minified gzip bundle size).
 *
 * Compares `iso-dns` against `dns-packet` across DNS query encoding,
 * A/AAAA/TXT/MX/SRV/HTTPS/DNSSEC response decoding, and compressed multi-record
 * packets.
 *
 * Run with:
 *   cd packages/iso-dns/bench && npm install && npm run bench
 */

import { gzipSync } from 'node:zlib'
import dnsPacket from 'dns-packet'
import { build } from 'esbuild'
import { Bench } from 'tinybench'
import { decode, encode } from '../src/index.js'

// 1. Standard DNS query (RFC 8484 DoH / UDP A query)
const queryIso = {
  id: 0x1a2b,
  type: 'query',
  rd: true,
  questions: [{ name: 'www.example.com', type: 'A', class: 'IN' }],
}
const queryDp = {
  id: 0x1a2b,
  type: 'query',
  flags: dnsPacket.RECURSION_DESIRED,
  questions: [{ name: 'www.example.com', type: 'A', class: 'IN' }],
}

// 2. A + AAAA response (typical dual-stack web lookup)
const aAaaaIso = {
  id: 0x1a2b,
  type: 'response',
  rd: true,
  ra: true,
  questions: [{ name: 'www.example.com', type: 'A', class: 'IN' }],
  answers: [
    { name: 'www.example.com', type: 'A', ttl: 300, data: '93.184.216.34' },
    { name: 'www.example.com', type: 'A', ttl: 300, data: '93.184.216.35' },
    {
      name: 'www.example.com',
      type: 'AAAA',
      ttl: 300,
      data: '2606:2800:220:1:248:1893:25c8:1946',
    },
    {
      name: 'www.example.com',
      type: 'AAAA',
      ttl: 300,
      data: '2606:2800:220:1:248:1893:25c8:1947',
    },
  ],
}
const aAaaaWire = encode(aAaaaIso, { compress: true })
const aAaaaBuf = Buffer.from(aAaaaWire)

// 3. TXT + MX + SRV response (email / service discovery)
const txtMxSrvIso = {
  id: 0x2c3d,
  type: 'response',
  rd: true,
  ra: true,
  questions: [{ name: 'example.com', type: 'TXT', class: 'IN' }],
  answers: [
    {
      name: 'example.com',
      type: 'TXT',
      ttl: 300,
      data: 'v=spf1 include:_spf.example.com include:spf.messaging.example.net -all',
    },
    {
      name: '_dnslink.example.com',
      type: 'TXT',
      ttl: 120,
      data: 'dnslink=/ipfs/bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi',
    },
    {
      name: 'example.com',
      type: 'MX',
      ttl: 3600,
      data: { preference: 10, exchange: 'aspmx.l.example.com' },
    },
    {
      name: 'example.com',
      type: 'MX',
      ttl: 3600,
      data: { preference: 20, exchange: 'alt1.aspmx.l.example.com' },
    },
    {
      name: '_imaps._tcp.example.com',
      type: 'SRV',
      ttl: 3600,
      data: {
        priority: 0,
        weight: 5,
        port: 993,
        target: 'imap.example.com',
      },
    },
  ],
}
const txtMxSrvWire = encode(txtMxSrvIso, { compress: true })
const txtMxSrvBuf = Buffer.from(txtMxSrvWire)

// 4. HTTPS (RFC 9460) response (not supported by dns-packet)
const httpsWire = encode(
  {
    id: 0x3e4f,
    type: 'response',
    rd: true,
    ra: true,
    questions: [{ name: 'cloudflare.com', type: 'HTTPS', class: 'IN' }],
    answers: [
      {
        name: 'cloudflare.com',
        type: 'HTTPS',
        ttl: 300,
        data: {
          priority: 1,
          target: '.',
          params: [
            { key: 'alpn', value: ['h3', 'h2'] },
            { key: 'ipv4hint', value: ['104.16.132.229', '104.16.133.229'] },
            { key: 'ech', value: new Uint8Array(64).fill(0xfe) },
            {
              key: 'ipv6hint',
              value: ['2606:4700::6810:84e5', '2606:4700::6810:85e5'],
            },
          ],
        },
      },
    ],
    additionals: [{ type: 'OPT', udpPayloadSize: 1232, flagDo: true }],
  },
  { compress: true }
)

// 5. DNSSEC signed response (A + RRSIG + NSEC + DNSKEY + DS + OPT DO=1)
const dnssecWire = encode(
  {
    id: 0x5566,
    type: 'response',
    rd: true,
    ra: true,
    ad: true,
    questions: [{ name: 'example.com', type: 'A', class: 'IN' }],
    answers: [
      { name: 'example.com', type: 'A', ttl: 300, data: '93.184.216.34' },
      {
        name: 'example.com',
        type: 'RRSIG',
        ttl: 300,
        data: {
          typeCovered: 'A',
          algorithm: 13,
          labels: 2,
          originalTtl: 300,
          expiration: 1767225600,
          inception: 1764633600,
          keyTag: 2371,
          signerName: 'example.com',
          signature: new Uint8Array(64).fill(0xab),
        },
      },
    ],
    authorities: [
      {
        name: 'example.com',
        type: 'NSEC',
        ttl: 3600,
        data: {
          nextDomain: 'www.example.com',
          rrTypes: [
            'A',
            'NS',
            'SOA',
            'MX',
            'TXT',
            'AAAA',
            'RRSIG',
            'NSEC',
            'DNSKEY',
          ],
        },
      },
      {
        name: 'example.com',
        type: 'DNSKEY',
        ttl: 3600,
        data: {
          flags: 257,
          protocol: 3,
          algorithm: 13,
          key: new Uint8Array(64).fill(0xcd),
        },
      },
      {
        name: 'example.com',
        type: 'DS',
        ttl: 3600,
        data: {
          keyTag: 2371,
          algorithm: 13,
          digestType: 2,
          digest: new Uint8Array(32).fill(0xef),
        },
      },
    ],
    additionals: [{ type: 'OPT', udpPayloadSize: 1232, flagDo: true }],
  },
  { compress: true }
)
const dnssecBuf = Buffer.from(dnssecWire)

// 6. Compressed multi-record response (20 records sharing domain suffixes)
const multiAnswersIso = []
const multiAnswersDp = []
for (let i = 0; i < 10; i++) {
  multiAnswersIso.push(
    {
      name: `edge-${i}.cdn.example.com`,
      type: 'A',
      ttl: 60,
      data: `198.51.100.${i + 1}`,
    },
    {
      name: `edge-${i}.cdn.example.com`,
      type: 'AAAA',
      ttl: 60,
      data: `2001:db8:cdn::${i + 1}`.replace('cdn', '1234'),
    }
  )
  multiAnswersDp.push(
    {
      name: `edge-${i}.cdn.example.com`,
      type: 'A',
      class: 'IN',
      ttl: 60,
      data: `198.51.100.${i + 1}`,
    },
    {
      name: `edge-${i}.cdn.example.com`,
      type: 'AAAA',
      class: 'IN',
      ttl: 60,
      data: `2001:db8:1234::${i + 1}`,
    }
  )
}
const multiIso = {
  id: 0x7788,
  type: 'response',
  rd: true,
  ra: true,
  questions: [{ name: 'cdn.example.com', type: 'A', class: 'IN' }],
  answers: multiAnswersIso,
  authorities: [
    {
      name: 'cdn.example.com',
      type: 'NS',
      ttl: 86400,
      data: 'ns1.example.com',
    },
    {
      name: 'cdn.example.com',
      type: 'NS',
      ttl: 86400,
      data: 'ns2.example.com',
    },
  ],
  additionals: [{ type: 'OPT', udpPayloadSize: 1232, flagDo: true }],
}
const multiDp = {
  id: 0x7788,
  type: 'response',
  flags: dnsPacket.RECURSION_DESIRED | dnsPacket.RECURSION_AVAILABLE,
  questions: [{ name: 'cdn.example.com', type: 'A', class: 'IN' }],
  answers: multiAnswersDp,
  authorities: [
    {
      name: 'cdn.example.com',
      type: 'NS',
      class: 'IN',
      ttl: 86400,
      data: 'ns1.example.com',
    },
    {
      name: 'cdn.example.com',
      type: 'NS',
      class: 'IN',
      ttl: 86400,
      data: 'ns2.example.com',
    },
  ],
  additionals: [
    {
      type: 'OPT',
      name: '.',
      udpPayloadSize: 1232,
      flags: 0x8000,
      options: [],
    },
  ],
}
const multiWireCompressed = encode(multiIso, { compress: true })
const multiWireUncompressed = encode(multiIso, { compress: false })
const multiBufCompressed = Buffer.from(multiWireCompressed)

console.log(
  `Multi-record wire size: compressed=${multiWireCompressed.byteLength} B vs uncompressed=${multiWireUncompressed.byteLength} B (${Math.round((1 - multiWireCompressed.byteLength / multiWireUncompressed.byteLength) * 100)}% smaller)`
)

/**
 * Measure V8 heap bytes allocated per call (best-effort with `--expose-gc`).
 *
 * @param {() => unknown} fn
 * @param {number} iterations
 */
function measureAllocPerOp(fn, iterations = 2000) {
  if (typeof globalThis.gc !== 'function') {
    return Number.NaN
  }
  // Warm up JIT
  for (let i = 0; i < 2000; i++) {
    fn()
  }
  // Retain results briefly so minor GC doesn't reclaim them mid-loop
  const keep = new Array(iterations)
  globalThis.gc()
  const before = process.memoryUsage().heapUsed
  for (let i = 0; i < iterations; i++) {
    keep[i] = fn()
  }
  const after = process.memoryUsage().heapUsed
  if (keep[0] === Symbol.for('never')) console.log(keep[0])
  return Math.max(0, Math.round((after - before) / iterations))
}

async function runSuite(title, tasks, time = 400) {
  const bench = new Bench({ time, warmupTime: 100 })
  for (const [name, fn] of tasks) {
    bench.add(name, fn)
  }
  await bench.run()

  console.log(`\n=== ${title} ===`)
  const rows = bench.tasks.map((t, idx) => {
    const hz = t.result.throughput.mean
    const ns = t.result.latency.mean * 1e6
    const alloc = measureAllocPerOp(tasks[idx][1])
    return {
      Library: t.name,
      'ops/sec': Math.round(hz).toLocaleString('en-US'),
      'ns/op':
        ns < 1000 ? ns.toFixed(0) : Math.round(ns).toLocaleString('en-US'),
      'Alloc (B/op)': Number.isNaN(alloc) ? 'n/a' : alloc,
    }
  })
  console.table(rows)
}

await runSuite('Encode: DNS Query (33 B)', [
  ['iso-dns', () => encode(queryIso)],
  ['dns-packet', () => dnsPacket.encode(queryDp)],
])

await runSuite(`Decode: A + AAAA Response (${aAaaaWire.byteLength} B)`, [
  ['iso-dns', () => decode(aAaaaWire)],
  ['dns-packet', () => dnsPacket.decode(aAaaaBuf)],
])

await runSuite(
  `Decode: TXT + MX + SRV Response (${txtMxSrvWire.byteLength} B)`,
  [
    ['iso-dns', () => decode(txtMxSrvWire)],
    ['dns-packet', () => dnsPacket.decode(txtMxSrvBuf)],
  ]
)

await runSuite(`Decode: HTTPS / SVCB Response (${httpsWire.byteLength} B)`, [
  ['iso-dns', () => decode(httpsWire)],
])

await runSuite(`Decode: DNSSEC Response (${dnssecWire.byteLength} B)`, [
  ['iso-dns', () => decode(dnssecWire)],
  ['dns-packet', () => dnsPacket.decode(dnssecBuf)],
])

await runSuite(
  `Decode: Compressed 22-RR Response (${multiWireCompressed.byteLength} B)`,
  [
    ['iso-dns', () => decode(multiWireCompressed)],
    ['dns-packet', () => dnsPacket.decode(multiBufCompressed)],
  ]
)

await runSuite(
  `Encode: 22-RR Response (iso-dns compressed=${multiWireCompressed.byteLength} B vs dns-packet=${multiWireUncompressed.byteLength} B)`,
  [
    ['iso-dns (compress: true)', () => encode(multiIso, { compress: true })],
    ['iso-dns (compress: false)', () => encode(multiIso, { compress: false })],
    ['dns-packet', () => dnsPacket.encode(multiDp)],
  ]
)

// Bundle size measurement (esbuild minify + gzip -9)
async function bundleGzipBytes(entry, platform = 'browser') {
  const res = await build({
    stdin: {
      contents: entry,
      resolveDir: process.cwd(),
      loader: 'js',
    },
    bundle: true,
    minify: true,
    format: 'esm',
    platform,
    write: false,
  })
  const raw = res.outputFiles[0].contents
  const gz = gzipSync(raw, { level: 9 })
  return { raw: raw.byteLength, gzip: gz.byteLength }
}

const isoFullSize = await bundleGzipBytes(`export * from '../src/index.js'`)
const isoNameSize = await bundleGzipBytes(`export * from '../src/name.js'`)
const dpSize = await bundleGzipBytes(`export * from 'dns-packet'`, 'node')

console.log('\n=== Minified + Gzipped Bundle Size ===')
console.table([
  {
    Entry: 'iso-dns (full, browser/ESM)',
    'Minified (B)': isoFullSize.raw,
    'Gzip (KB)': (isoFullSize.gzip / 1024).toFixed(2),
    Deps: 1,
  },
  {
    Entry: 'iso-dns/name (subpath, browser/ESM)',
    'Minified (B)': isoNameSize.raw,
    'Gzip (KB)': (isoNameSize.gzip / 1024).toFixed(2),
    Deps: 0,
  },
  {
    Entry: 'dns-packet (Node CJS, excl. Buffer polyfill)',
    'Minified (B)': dpSize.raw,
    'Gzip (KB)': (dpSize.gzip / 1024).toFixed(2),
    Deps: 1,
  },
])
