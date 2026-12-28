// @ts-nocheck
/** biome-ignore-all lint/suspicious/noConsole: benchmark */

/**
 * `iso-csv-codec` benchmark suite (`tinybench` + forced-GC V8 heap delta +
 * minified gzip bundle size).
 *
 * Compares `iso-csv-codec` (`parse`, `parseObjects`, `streamObjectsSync`,
 * `stringify`, `stringifyObjects`) against `papaparse`, `csv-parse`, `fast-csv`,
 * and `csv-stringify`.
 *
 * Run with:
 *   cd packages/iso-csv-codec/bench && npm install && npm run bench
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { parse as csvParseSync } from 'csv-parse/sync'
import { stringify as csvStringifySync } from 'csv-stringify/sync'
import { build } from 'esbuild'
import * as fastCsv from 'fast-csv'
import Papa from 'papaparse'
import { Bench } from 'tinybench'
import {
  parse,
  parseObjects,
  stringify,
  stringifyObjects,
  tsvOptions,
} from '../src/index.js'
import { streamObjectsSync, streamRowsSync } from '../src/scanner.js'

const benchDir = fileURLToPath(new URL('.', import.meta.url))

function buildBankLedger(rowCount) {
  const lines = [
    'date,value_date,iban,counterparty,description,currency,amount,balance,reference,category',
  ]
  const merchants = [
    '"Acme Supplies, Ltd."',
    'Cloud Hosting Inc',
    '"Café & Bistro, Lisbon"',
    'Payroll Services',
    '"Tech Hardware ""Pro"" Store"',
  ]
  const categories = ['OPERATIONS', 'INFRA', 'TRAVEL', 'PAYROLL', 'EQUIPMENT']
  for (let i = 0; i < rowCount; i++) {
    const day = String((i % 28) + 1).padStart(2, '0')
    const month = String((((i / 28) | 0) % 12) + 1).padStart(2, '0')
    const m = merchants[i % merchants.length]
    const cat = categories[i % categories.length]
    const amt = ((i % 2 === 0 ? -1 : 1) * (12.5 + (i % 973) * 1.13)).toFixed(2)
    const bal = (50000 + i * 3.17).toFixed(2)
    lines.push(
      `2026-${month}-${day},2026-${month}-${day},PT50000201231234567890154,${m},Invoice #${10000 + i} monthly settlement,EUR,${amt},${bal},REF-2026-${String(i).padStart(6, '0')},${cat}`
    )
  }
  return `${lines.join('\r\n')}\r\n`
}

function buildTabularUnquoted(rowCount) {
  const lines = [
    'timestamp,region,service,status,latency_ms,bytes_in,bytes_out,req_id',
  ]
  const regions = ['us-east-1', 'eu-west-1', 'ap-south-1', 'sa-east-1']
  const services = ['edge-proxy', 'auth-api', 'ledger-core', 'webhook-worker']
  for (let i = 0; i < rowCount; i++) {
    lines.push(
      `2026-07-20T12:${String(((i / 60) % 60) | 0).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}Z,${regions[i % 4]},${services[i % 4]},200,${(4.2 + (i % 120) * 0.5).toFixed(1)},${512 + (i % 4096)},${1024 + (i % 8192)},req_${1000000 + i}`
    )
  }
  return `${lines.join('\n')}\n`
}

function buildQuotedMultiline(rowCount) {
  const lines = ['id,author,subject,body,tags']
  for (let i = 0; i < rowCount; i++) {
    lines.push(
      `${i + 1},"Doe, Jane ""Lead""","Re: Ticket #${i + 1}, urgent review","Hello team,\r\nPlease check ""section ${(i % 5) + 1}"" before Friday.\r\nBest,\r\nJane","support,priority,q${(i % 4) + 1}"`
    )
  }
  return `${lines.join('\r\n')}\r\n`
}

function buildTsv(rowCount) {
  const lines = ['id\tsku\ttitle\twarehouse\tqty\tunit_price\tcurrency']
  for (let i = 0; i < rowCount; i++) {
    lines.push(
      `${i + 1}\tSKU-${String(i).padStart(5, '0')}\tWidget Model ${(i % 50) + 1} Standard\tWH-${(i % 6) + 1}\t${(i % 500) + 1}\t${(9.99 + (i % 80)).toFixed(2)}\tUSD`
    )
  }
  return `${lines.join('\n')}\n`
}

function parseFastCsv(input, opts = {}) {
  return new Promise((resolve, reject) => {
    const out = []
    fastCsv
      .parseString(input, opts)
      .on('error', reject)
      .on('data', (row) => out.push(row))
      .on('end', () => resolve(out))
  })
}

function measureMemoryPerOp(fn, warmup = 5, iters = 20) {
  if (typeof globalThis.gc !== 'function') return Number.NaN
  for (let i = 0; i < warmup; i++) fn()
  globalThis.gc()
  const before = process.memoryUsage().heapUsed
  const retained = []
  for (let i = 0; i < iters; i++) {
    retained.push(fn())
  }
  const after = process.memoryUsage().heapUsed
  retained.length = 0
  return Math.max(0, (after - before) / iters)
}

async function measureMemoryPerOpAsync(fn, warmup = 3, iters = 10) {
  if (typeof globalThis.gc !== 'function') return Number.NaN
  for (let i = 0; i < warmup; i++) await fn()
  globalThis.gc()
  const before = process.memoryUsage().heapUsed
  const retained = []
  for (let i = 0; i < iters; i++) {
    retained.push(await fn())
  }
  const after = process.memoryUsage().heapUsed
  retained.length = 0
  return Math.max(0, (after - before) / iters)
}

async function measureGzipSize(stdinContents, platform = 'browser') {
  const res = await build({
    stdin: {
      contents: stdinContents,
      resolveDir: benchDir,
      loader: 'js',
    },
    bundle: true,
    minify: true,
    format: 'esm',
    platform,
    write: false,
    logLevel: 'silent',
    external:
      platform === 'node'
        ? [
            'node:*',
            'stream',
            'buffer',
            'util',
            'events',
            'string_decoder',
            'fs',
            'os',
            'path',
          ]
        : [],
  })
  const bytes = res.outputFiles[0].contents
  return {
    raw: bytes.byteLength,
    gzip: gzipSync(bytes, { level: 9 }).byteLength,
  }
}

function countDeps(pkgName) {
  try {
    const pkgPath = `${benchDir}node_modules/${pkgName}/package.json`
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
    return Object.keys(pkg.dependencies ?? {}).length
  } catch {
    return -1
  }
}

function fmtMiBps(hz, byteLen) {
  return `${((hz * byteLen) / (1024 * 1024)).toFixed(1)} MiB/s`
}

function fmtBytes(n) {
  if (!Number.isFinite(n)) return 'n/a'
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MiB`
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KiB`
  return `${n.toFixed(0)} B`
}

async function runSuite(title, byteLen, tasks, time = 400) {
  const bench = new Bench({ time, warmupTime: 150 })
  for (const [name, fn] of tasks) {
    bench.add(name, fn)
  }
  await bench.run()
  console.log(`\n=== ${title} (${fmtBytes(byteLen)}) ===`)
  for (const task of bench.tasks) {
    const hz = task.result?.throughput?.mean ?? 0
    console.log(
      `  ${task.name.padEnd(36)} ${fmtMiBps(hz, byteLen).padStart(14)}  (${hz.toFixed(1)} ops/s)`
    )
  }
}

const bankSmall = buildBankLedger(50)
const bankMedium = buildBankLedger(1000)
const bankLarge = buildBankLedger(25000)
const tabularMedium = buildTabularUnquoted(2500)
const quotedMedium = buildQuotedMultiline(1000)
const tsvMedium = buildTsv(2000)

const bankMediumRows = parse(bankMedium)
const bankMediumObjects = parseObjects(bankMedium)

console.log(`Node ${process.version} (${process.arch})`)

await runSuite(
  'Bank Ledger Small — Objects (50 rows)',
  Buffer.byteLength(bankSmall),
  [
    ['iso-csv-codec (parseObjects)', () => parseObjects(bankSmall)],
    ['iso-csv-codec (parse arrays)', () => parse(bankSmall)],
    ['papaparse (header: true)', () => Papa.parse(bankSmall, { header: true })],
    [
      'csv-parse/sync (columns: true)',
      () => csvParseSync(bankSmall, { columns: true }),
    ],
    [
      'fast-csv (headers: true)',
      () => parseFastCsv(bankSmall, { headers: true }),
    ],
  ]
)

await runSuite(
  'Bank Ledger Medium — Objects (1,000 rows)',
  Buffer.byteLength(bankMedium),
  [
    ['iso-csv-codec (parseObjects)', () => parseObjects(bankMedium)],
    ['iso-csv-codec (parse arrays)', () => parse(bankMedium)],
    [
      'iso-csv-codec (streamObjectsSync)',
      () => {
        let n = 0
        for (const _ of streamObjectsSync(bankMedium)) n++
        return n
      },
    ],
    [
      'papaparse (header: true)',
      () => Papa.parse(bankMedium, { header: true }),
    ],
    [
      'csv-parse/sync (columns: true)',
      () => csvParseSync(bankMedium, { columns: true }),
    ],
    [
      'fast-csv (headers: true)',
      () => parseFastCsv(bankMedium, { headers: true }),
    ],
  ]
)

await runSuite(
  'Bank Ledger Large — Objects (25,000 rows)',
  Buffer.byteLength(bankLarge),
  [
    ['iso-csv-codec (parseObjects)', () => parseObjects(bankLarge)],
    ['iso-csv-codec (parse arrays)', () => parse(bankLarge)],
    [
      'iso-csv-codec (streamObjectsSync)',
      () => {
        let n = 0
        for (const _ of streamObjectsSync(bankLarge)) n++
        return n
      },
    ],
    ['papaparse (header: true)', () => Papa.parse(bankLarge, { header: true })],
    [
      'csv-parse/sync (columns: true)',
      () => csvParseSync(bankLarge, { columns: true }),
    ],
    [
      'fast-csv (headers: true)',
      () => parseFastCsv(bankLarge, { headers: true }),
    ],
  ],
  600
)

await runSuite(
  'Tabular Unquoted Medium — Objects (2,500 rows)',
  Buffer.byteLength(tabularMedium),
  [
    ['iso-csv-codec (parseObjects)', () => parseObjects(tabularMedium)],
    ['iso-csv-codec (parse arrays)', () => parse(tabularMedium)],
    [
      'papaparse (header: true)',
      () => Papa.parse(tabularMedium, { header: true }),
    ],
    [
      'csv-parse/sync (columns: true)',
      () => csvParseSync(tabularMedium, { columns: true }),
    ],
    [
      'fast-csv (headers: true)',
      () => parseFastCsv(tabularMedium, { headers: true }),
    ],
  ]
)

await runSuite(
  'Quoted & Multiline Medium — Objects (1,000 rows)',
  Buffer.byteLength(quotedMedium),
  [
    ['iso-csv-codec (parseObjects)', () => parseObjects(quotedMedium)],
    ['iso-csv-codec (parse arrays)', () => parse(quotedMedium)],
    [
      'papaparse (header: true)',
      () => Papa.parse(quotedMedium, { header: true }),
    ],
    [
      'csv-parse/sync (columns: true)',
      () => csvParseSync(quotedMedium, { columns: true }),
    ],
    [
      'fast-csv (headers: true)',
      () => parseFastCsv(quotedMedium, { headers: true }),
    ],
  ]
)

await runSuite(
  'TSV Medium — Objects (2,000 rows)',
  Buffer.byteLength(tsvMedium),
  [
    [
      'iso-csv-codec (parseObjects TSV)',
      () => parseObjects(tsvMedium, tsvOptions),
    ],
    [
      'iso-csv-codec (streamRowsSync TSV)',
      () => {
        let n = 0
        for (const _ of streamRowsSync(tsvMedium, tsvOptions)) n++
        return n
      },
    ],
    [
      'papaparse (TSV header: true)',
      () => Papa.parse(tsvMedium, { delimiter: '\t', header: true }),
    ],
    [
      'csv-parse/sync (TSV columns: true)',
      () => csvParseSync(tsvMedium, { delimiter: '\t', columns: true }),
    ],
    [
      'fast-csv (TSV headers: true)',
      () => parseFastCsv(tsvMedium, { delimiter: '\t', headers: true }),
    ],
  ]
)

await runSuite(
  'Stringify — Bank Ledger Medium (1,000 rows)',
  Buffer.byteLength(bankMedium),
  [
    [
      'iso-csv-codec (stringifyObjects)',
      () => stringifyObjects(bankMediumObjects),
    ],
    ['iso-csv-codec (stringify arrays)', () => stringify(bankMediumRows)],
    ['papaparse (unparse objects)', () => Papa.unparse(bankMediumObjects)],
    [
      'csv-stringify/sync (objects)',
      () => csvStringifySync(bankMediumObjects, { header: true }),
    ],
    [
      'fast-csv (writeToString objects)',
      () => fastCsv.writeToString(bankMediumObjects, { headers: true }),
    ],
  ]
)

function measureStreamRetainedHeap(fn) {
  if (typeof globalThis.gc !== 'function') return Number.NaN
  fn()
  globalThis.gc()
  const before = process.memoryUsage().heapUsed
  fn()
  globalThis.gc()
  const after = process.memoryUsage().heapUsed
  return Math.max(0, after - before)
}

console.log('\n=== V8 Heap Memory / op (Bank Ledger Medium, 1,000 rows) ===')
const memResults = [
  [
    'iso-csv-codec (parseObjects)',
    measureMemoryPerOp(() => parseObjects(bankMedium)),
  ],
  [
    'iso-csv-codec (streamObjectsSync)',
    measureMemoryPerOp(() => {
      let n = 0
      for (const _ of streamObjectsSync(bankMedium)) n++
      return n
    }),
  ],
  [
    'papaparse (header: true)',
    measureMemoryPerOp(() => Papa.parse(bankMedium, { header: true })),
  ],
  [
    'csv-parse/sync (columns: true)',
    measureMemoryPerOp(() => csvParseSync(bankMedium, { columns: true })),
  ],
  [
    'fast-csv (headers: true)',
    await measureMemoryPerOpAsync(() =>
      parseFastCsv(bankMedium, { headers: true })
    ),
  ],
]
for (const [name, bytes] of memResults) {
  console.log(`  ${name.padEnd(36)} ${fmtBytes(bytes).padStart(12)}`)
}

console.log(
  '\n=== V8 Heap Memory (Bank Ledger Large, 25,000 rows, 3.59 MiB) ==='
)
const largeMemResults = [
  [
    'iso-csv-codec (parseObjects)',
    measureMemoryPerOp(() => parseObjects(bankLarge), 2, 5),
  ],
  [
    'iso-csv-codec (streamObjectsSync)',
    measureStreamRetainedHeap(() => {
      let n = 0
      for (const _ of streamObjectsSync(bankLarge)) n++
      return n
    }),
  ],
  [
    'papaparse (header: true)',
    measureMemoryPerOp(() => Papa.parse(bankLarge, { header: true }), 2, 5),
  ],
  [
    'csv-parse/sync (columns: true)',
    measureMemoryPerOp(() => csvParseSync(bankLarge, { columns: true }), 2, 5),
  ],
  [
    'fast-csv (headers: true)',
    await measureMemoryPerOpAsync(
      () => parseFastCsv(bankLarge, { headers: true }),
      1,
      3
    ),
  ],
]
for (const [name, bytes] of largeMemResults) {
  console.log(`  ${name.padEnd(36)} ${fmtBytes(bytes).padStart(12)}`)
}

console.log('\n=== Bundle Size (esbuild --minify + gzip -9) & Direct Deps ===')
const sizes = [
  [
    'iso-csv-codec (full root)',
    await measureGzipSize(`export * from '../src/index.js'`),
    0,
  ],
  [
    'iso-csv-codec (parseObjects only)',
    await measureGzipSize(`export { parseObjects } from '../src/index.js'`),
    0,
  ],
  [
    'iso-csv-codec/scanner',
    await measureGzipSize(`export * from '../src/scanner.js'`),
    0,
  ],
  [
    'iso-csv-codec/stringify',
    await measureGzipSize(`export * from '../src/stringify.js'`),
    0,
  ],
  [
    'papaparse',
    await measureGzipSize(`export { default } from 'papaparse'`),
    countDeps('papaparse'),
  ],
  [
    'csv-parse/sync (node)',
    await measureGzipSize(`export { parse } from 'csv-parse/sync'`, 'node'),
    countDeps('csv-parse'),
  ],
  [
    'csv-stringify/sync (node)',
    await measureGzipSize(
      `export { stringify } from 'csv-stringify/sync'`,
      'node'
    ),
    countDeps('csv-stringify'),
  ],
  [
    'fast-csv (node)',
    await measureGzipSize(`export * from 'fast-csv'`, 'node'),
    countDeps('fast-csv'),
  ],
]
for (const [name, sz, deps] of sizes) {
  console.log(
    `  ${name.padEnd(36)} ${(sz.gzip / 1024).toFixed(2).padStart(6)} KB gzip  (${(sz.raw / 1024).toFixed(1)} KB min, deps: ${deps})`
  )
}
