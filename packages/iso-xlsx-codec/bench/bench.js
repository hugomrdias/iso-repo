// @ts-nocheck
/** biome-ignore-all lint/suspicious/noConsole: benchmark */

/**
 * `iso-xlsx-codec` benchmark suite (`tinybench` + V8 heap retention + minified gzip bundle size).
 *
 * Compares `iso-xlsx-codec` against `hucre`, `exceljs`, and `read-excel-file` + `write-excel-file`
 * across realistic spreadsheet workloads:
 *   1. Read 10,000 mixed rows (strings, numbers, booleans, dates)
 *   2. Write 10,000 mixed rows
 *   3. Selective 1-of-5 sheet read (5 sheets x 5,000 rows)
 *   4. Streaming Write 100,000 rows (throughput & peak/retained heap via `--expose-gc`)
 *   5. Streaming CSV -> XLSX 100,000 rows (single-pass O(row) transform)
 *   6. Minified + gzipped browser ESM bundle sizes per subpath
 *
 * Run with:
 *   cd packages/iso-xlsx-codec/bench && npm install && npm run bench
 */

import { Writable } from 'node:stream'
import { gzipSync } from 'node:zlib'
import { build } from 'esbuild'
import ExcelJS from 'exceljs'
import {
  readXlsx as hucreReadXlsx,
  writeXlsx as hucreWriteXlsx,
  writeXlsxStream as hucreWriteXlsxStream,
} from 'hucre/xlsx'
import readXlsxFile from 'read-excel-file/node'
import { Bench } from 'tinybench'
import writeXlsxFile from 'write-excel-file/node'
import { streamCsvToXlsx } from '../src/csv.js'
import { openXlsx, readXlsx, streamXlsx, writeXlsx } from '../src/index.js'

const enc = new TextEncoder()

/** @param {ReadableStream<Uint8Array>} stream */
async function drainStream(stream) {
  const reader = stream.getReader()
  let bytes = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (value) bytes += value.byteLength
    }
  } finally {
    reader.releaseLock()
  }
  return bytes
}

/** @param {AsyncIterable<Uint8Array>} iter */
async function drainAsyncIter(iter) {
  let bytes = 0
  for await (const chunk of iter) {
    bytes += chunk.byteLength
  }
  return bytes
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------
const BASE_DATE = Date.UTC(2025, 0, 1)
const REGIONS = ['North', 'South', 'East', 'West', 'EMEA', 'APAC']

function makeMixedRows(count) {
  const rows = new Array(count + 1)
  rows[0] = ['id', 'account', 'region', 'amount', 'active', 'posted']
  for (let i = 0; i < count; i++) {
    rows[i + 1] = [
      i + 1,
      `ACCT-${String(i).padStart(6, '0')}`,
      REGIONS[i % REGIONS.length],
      Math.round((i * 17.35 + 10) * 100) / 100,
      i % 2 === 0,
      new Date(BASE_DATE + (i % 365) * 86_400_000),
    ]
  }
  return rows
}

function makeWriteExcelFileRows(rows) {
  return rows.map((r, rowIdx) =>
    rowIdx === 0
      ? r.map((v) => ({ type: String, value: v }))
      : [
          { type: Number, value: r[0] },
          { type: String, value: r[1] },
          { type: String, value: r[2] },
          { type: Number, value: r[3] },
          { type: Boolean, value: r[4] },
          { type: Date, value: r[5], format: 'yyyy-mm-dd' },
        ]
  )
}

const rows10k = makeMixedRows(10_000)
const writeExcelRows10k = makeWriteExcelFileRows(rows10k)
const xlsx10kBytes = await writeXlsx({
  sheets: [{ name: 'Ledger', rows: rows10k }],
})
const xlsx10kBuf = Buffer.from(xlsx10kBytes)

// 5-sheet workbook (5 x 5,000 rows = 25,000 rows total)
const rows5k = makeMixedRows(5_000)
const multiSheetBytes = await writeXlsx({
  sheets: [
    { name: 'Sheet1', rows: rows5k },
    { name: 'Sheet2', rows: rows5k },
    { name: 'Target', rows: rows5k },
    { name: 'Sheet4', rows: rows5k },
    { name: 'Sheet5', rows: rows5k },
  ],
})
const multiSheetBuf = Buffer.from(multiSheetBytes)

// 100k streaming generator
function* genRows100k() {
  yield ['id', 'account', 'region', 'amount', 'active', 'posted']
  const d = new Date(BASE_DATE)
  for (let i = 0; i < 100_000; i++) {
    yield [
      i + 1,
      `ACCT-${i}`,
      REGIONS[i % REGIONS.length],
      i * 1.25,
      i % 2 === 0,
      d,
    ]
  }
}

// 100k CSV chunk generator (~5.5 MiB CSV)
function* genCsvChunks100k() {
  yield enc.encode('id,account,region,amount,active,posted\n')
  const batch = []
  for (let i = 0; i < 100_000; i++) {
    batch.push(
      `${i + 1},ACCT-${i},${REGIONS[i % REGIONS.length]},${(i * 1.25).toFixed(2)},${i % 2 === 0},2025-01-01\n`
    )
    if (batch.length === 1000) {
      yield enc.encode(batch.join(''))
      batch.length = 0
    }
  }
  if (batch.length > 0) yield enc.encode(batch.join(''))
}

console.log(
  `Fixtures: 10k-xlsx=${(xlsx10kBytes.byteLength / 1024).toFixed(1)} KiB | 5x5k-xlsx=${(multiSheetBytes.byteLength / 1024).toFixed(1)} KiB`
)

/**
 * Measure retained heap delta per op (`--expose-gc`).
 */
async function measureRetainedMem(fn, iterations = 3) {
  if (typeof globalThis.gc !== 'function') return Number.NaN
  await fn()
  const keep = new Array(iterations)
  globalThis.gc()
  const before = process.memoryUsage().heapUsed
  for (let i = 0; i < iterations; i++) {
    keep[i] = await fn()
  }
  const after = process.memoryUsage().heapUsed
  if (keep[0] === Symbol.for('never')) console.log(keep[0])
  return Math.max(0, Math.round((after - before) / iterations))
}

/**
 * Measure streaming heap delta during a single large run (`--expose-gc`).
 */
async function measureStreamPeakHeap(fn) {
  if (typeof globalThis.gc !== 'function')
    return { ms: 0, heapDeltaMiB: Number.NaN, bytes: 0 }
  await fn() // warmup
  globalThis.gc()
  const before = process.memoryUsage().heapUsed
  let peak = before
  const timer = setInterval(() => {
    const h = process.memoryUsage().heapUsed
    if (h > peak) peak = h
  }, 5)
  const t0 = performance.now()
  const bytes = await fn()
  const ms = performance.now() - t0
  clearInterval(timer)
  const endHeap = process.memoryUsage().heapUsed
  if (endHeap > peak) peak = endHeap
  return {
    ms,
    peakDeltaMiB: Math.max(0, (peak - before) / (1024 * 1024)),
    bytes,
  }
}

async function runSuite(title, rowCount, tasks, time = 1500) {
  const bench = new Bench({ time, warmupTime: 300, warmupIterations: 1 })
  for (const [name, fn] of tasks) {
    bench.add(name, fn)
  }
  await bench.run()

  console.log(`\n=== ${title} ===`)
  const table = []
  for (let i = 0; i < bench.tasks.length; i++) {
    const t = bench.tasks[i]
    const hz = t.result.throughput.mean
    const ms = t.result.latency.mean
    const rowsPerSec = Math.round(hz * rowCount)
    const memBytes = await measureRetainedMem(tasks[i][1])
    table.push({
      Library: t.name,
      'rows/s': rowsPerSec.toLocaleString('en-US'),
      'ms/op': ms.toFixed(1),
      'Mem (MiB)': Number.isNaN(memBytes)
        ? 'n/a'
        : (memBytes / (1024 * 1024)).toFixed(2),
    })
  }
  console.table(table)
}

// 1. Read 10k mixed rows
await runSuite('Read 10,000 Mixed Rows', 10_000, [
  ['iso-xlsx-codec (readXlsx)', () => readXlsx(xlsx10kBytes)],
  ['hucre (readXlsx)', () => hucreReadXlsx(xlsx10kBytes)],
  [
    'exceljs (load)',
    async () => {
      const wb = new ExcelJS.Workbook()
      await wb.xlsx.load(xlsx10kBuf)
      return wb
    },
  ],
  ['read-excel-file', () => readXlsxFile(xlsx10kBuf)],
])

// 2. Write 10k mixed rows
await runSuite('Write 10,000 Mixed Rows', 10_000, [
  [
    'iso-xlsx-codec (writeXlsx)',
    () => writeXlsx({ sheets: [{ name: 'Ledger', rows: rows10k }] }),
  ],
  [
    'hucre (writeXlsx)',
    () => hucreWriteXlsx({ sheets: [{ name: 'Ledger', rows: rows10k }] }),
  ],
  [
    'exceljs (writeBuffer)',
    () => {
      const wb = new ExcelJS.Workbook()
      const ws = wb.addWorksheet('Ledger')
      for (let i = 0; i < rows10k.length; i++) ws.addRow(rows10k[i])
      return wb.xlsx.writeBuffer()
    },
  ],
  [
    'write-excel-file',
    () => writeXlsxFile(writeExcelRows10k, { buffer: true }),
  ],
])

// 3. Selective 1-of-5 sheet read (5 sheets x 5k rows)
await runSuite('Selective Read: 1 of 5 Sheets (5,000 rows)', 5_000, [
  [
    'iso-xlsx-codec (openXlsx -> readSheet)',
    async () => {
      const wb = await openXlsx(multiSheetBytes)
      return wb.readSheet('Target')
    },
  ],
  [
    'hucre (readXlsx sheets filter)',
    () => hucreReadXlsx(multiSheetBytes, { sheets: ['Target'] }),
  ],
  [
    'exceljs (load + getWorksheet)',
    async () => {
      const wb = new ExcelJS.Workbook()
      await wb.xlsx.load(multiSheetBuf)
      return wb.getWorksheet('Target')
    },
  ],
  [
    'read-excel-file (sheet: Target)',
    () => readXlsxFile(multiSheetBuf, { sheet: 'Target' }),
  ],
])

// 4. Streaming Write 100k rows (throughput & peak heap)
console.log('\n=== Streaming Write: 100,000 Mixed Rows ===')
const streamResults = []

const isoStreamRes = await measureStreamPeakHeap(() =>
  drainStream(streamXlsx([{ name: 'Data', rows: genRows100k() }]))
)
streamResults.push({
  Library: 'iso-xlsx-codec (streamXlsx)',
  'rows/s': Math.round(100_000 / (isoStreamRes.ms / 1000)).toLocaleString(
    'en-US'
  ),
  'ms/op': isoStreamRes.ms.toFixed(1),
  'Peak Heap Δ (MiB)': isoStreamRes.peakDeltaMiB.toFixed(2),
  'Output (KiB)': (isoStreamRes.bytes / 1024).toFixed(0),
})

const hucreStreamRes = await measureStreamPeakHeap(() =>
  drainAsyncIter(hucreWriteXlsxStream(genRows100k(), { name: 'Data' }))
)
streamResults.push({
  Library: 'hucre (writeXlsxStream)',
  'rows/s': Math.round(100_000 / (hucreStreamRes.ms / 1000)).toLocaleString(
    'en-US'
  ),
  'ms/op': hucreStreamRes.ms.toFixed(1),
  'Peak Heap Δ (MiB)': hucreStreamRes.peakDeltaMiB.toFixed(2),
  'Output (KiB)': (hucreStreamRes.bytes / 1024).toFixed(0),
})

const exceljsStreamRes = await measureStreamPeakHeap(async () => {
  let bytes = 0
  const sink = new Writable({
    write(chunk, _enc, cb) {
      bytes += chunk.length
      cb()
    },
  })
  const wb = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: sink })
  const ws = wb.addWorksheet('Data')
  for (const row of genRows100k()) {
    ws.addRow(row).commit()
  }
  ws.commit()
  await wb.commit()
  return bytes
})
streamResults.push({
  Library: 'exceljs (WorkbookWriter)',
  'rows/s': Math.round(100_000 / (exceljsStreamRes.ms / 1000)).toLocaleString(
    'en-US'
  ),
  'ms/op': exceljsStreamRes.ms.toFixed(1),
  'Peak Heap Δ (MiB)': exceljsStreamRes.peakDeltaMiB.toFixed(2),
  'Output (KiB)': (exceljsStreamRes.bytes / 1024).toFixed(0),
})
console.table(streamResults)

// 5. Streaming CSV -> XLSX 100k rows
console.log('\n=== Streaming CSV -> XLSX: 100,000 Rows ===')
const csvToXlsxRes = await measureStreamPeakHeap(() =>
  drainStream(streamCsvToXlsx(genCsvChunks100k(), { sheetName: 'Export' }))
)
console.table([
  {
    Library: 'iso-xlsx-codec/csv (streamCsvToXlsx)',
    'rows/s': Math.round(100_000 / (csvToXlsxRes.ms / 1000)).toLocaleString(
      'en-US'
    ),
    'ms/op': csvToXlsxRes.ms.toFixed(1),
    'Peak Heap Δ (MiB)': csvToXlsxRes.peakDeltaMiB.toFixed(2),
    'Output (KiB)': (csvToXlsxRes.bytes / 1024).toFixed(0),
  },
])

// 6. Minified + Gzipped Bundle Sizes (Browser ESM)
async function bundleGzipBytes(entry, opts = {}) {
  const res = await build({
    stdin: {
      contents: entry,
      resolveDir: process.cwd(),
      loader: 'js',
    },
    bundle: true,
    minify: true,
    format: 'esm',
    platform: opts.platform ?? 'browser',
    external: opts.external ?? [],
    write: false,
  })
  const raw = res.outputFiles[0].contents
  const gz = gzipSync(raw, { level: 9 })
  return { raw: raw.byteLength, gzip: gz.byteLength }
}

const isoFull = await bundleGzipBytes(`export * from '../src/index.js'`)
const isoRead = await bundleGzipBytes(`export * from '../src/read.js'`)
const isoWrite = await bundleGzipBytes(`export * from '../src/write.js'`)
const isoCsv = await bundleGzipBytes(`export * from '../src/csv.js'`)
const hucreXlsx = await bundleGzipBytes(`export * from 'hucre/xlsx'`)
const readExcelSize = await bundleGzipBytes(
  `export { default } from 'read-excel-file/browser'`
)
const writeExcelSize = await bundleGzipBytes(
  `export { default } from 'write-excel-file/browser'`
)
const exceljsSize = await bundleGzipBytes(`export { default } from 'exceljs'`, {
  platform: 'node',
  external: [
    'fs',
    'path',
    'stream',
    'zlib',
    'crypto',
    'buffer',
    'util',
    'events',
    'string_decoder',
    'os',
    'url',
  ],
})

console.log('\n=== Minified + Gzipped Bundle Size ===')
console.table([
  {
    Entry: 'iso-xlsx-codec/write',
    'Minified (B)': isoWrite.raw,
    'Gzip (KB)': (isoWrite.gzip / 1024).toFixed(1),
    Deps: 2,
  },
  {
    Entry: 'iso-xlsx-codec/read',
    'Minified (B)': isoRead.raw,
    'Gzip (KB)': (isoRead.gzip / 1024).toFixed(1),
    Deps: 2,
  },
  {
    Entry: 'iso-xlsx-codec (full)',
    'Minified (B)': isoFull.raw,
    'Gzip (KB)': (isoFull.gzip / 1024).toFixed(1),
    Deps: 2,
  },
  {
    Entry: 'iso-xlsx-codec/csv',
    'Minified (B)': isoCsv.raw,
    'Gzip (KB)': (isoCsv.gzip / 1024).toFixed(1),
    Deps: 3,
  },
  {
    Entry: 'hucre/xlsx',
    'Minified (B)': hucreXlsx.raw,
    'Gzip (KB)': (hucreXlsx.gzip / 1024).toFixed(1),
    Deps: 0,
  },
  {
    Entry: 'read-excel-file + write-excel-file',
    'Minified (B)': readExcelSize.raw + writeExcelSize.raw,
    'Gzip (KB)': ((readExcelSize.gzip + writeExcelSize.gzip) / 1024).toFixed(1),
    Deps: 2,
  },
  {
    Entry: 'exceljs (node bundle)',
    'Minified (B)': exceljsSize.raw,
    'Gzip (KB)': (exceljsSize.gzip / 1024).toFixed(1),
    Deps: 10,
  },
])
