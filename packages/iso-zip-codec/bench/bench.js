// @ts-nocheck
/** biome-ignore-all lint/suspicious/noConsole: benchmark */

/**
 * `iso-zip-codec` benchmark suite (`tinybench` + V8 heap retention + minified gzip bundle size).
 *
 * Compares `iso-zip-codec` against `fflate`, `jszip`, and `client-zip` (write-only)
 * across realistic workloads:
 *   1. Compressible XML/XLSX workbook archive (write + full read)
 *   2. Many small files (100 entries, STORE & DEFLATE)
 *   3. Selective single-entry read from a 100-entry archive (random-access CD index)
 *   4. Streaming write throughput & memory (2 MiB payload via Web Streams)
 *
 * Run with:
 *   cd packages/iso-zip-codec/bench && npm install && npm run bench
 */

import { gzipSync } from 'node:zlib'
import { downloadZip } from 'client-zip'
import { build } from 'esbuild'
import { unzipSync, zipSync } from 'fflate'
import JSZip from 'jszip'
import { Bench } from 'tinybench'
import { openZip, streamZip, unzip, zip } from '../src/index.js'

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

// ---------------------------------------------------------------------------
// Fixture 1: Realistic XLSX-like XML workbook (~220 KiB uncompressed, 7 entries)
// ---------------------------------------------------------------------------
function makeSheetXml(rows) {
  const parts = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>',
  ]
  for (let r = 1; r <= rows; r++) {
    parts.push(
      `<row r="${r}"><c r="A${r}" t="s"><v>${r % 50}</v></c><c r="B${r}"><v>${(r * 13.37).toFixed(2)}</v></c><c r="C${r}"><v>${r * 100}</v></c><c r="D${r}" t="inlineStr"><is><t>Account #${r} — Ledger Entry</t></is></c></row>`
    )
  }
  parts.push('</sheetData></worksheet>')
  return enc.encode(parts.join(''))
}

const xlsxEntries = [
  {
    name: '[Content_Types].xml',
    data: enc.encode(
      '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/></Types>'
    ),
  },
  {
    name: '_rels/.rels',
    data: enc.encode(
      '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'
    ),
  },
  {
    name: 'xl/workbook.xml',
    data: enc.encode(
      '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheets><sheet name="Ledger" sheetId="1" r:id="rId1"/></sheets></workbook>'
    ),
  },
  {
    name: 'xl/styles.xml',
    data: enc.encode(
      '<?xml version="1.0" encoding="UTF-8"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts></styleSheet>'
    ),
  },
  {
    name: 'xl/sharedStrings.xml',
    data: enc.encode(
      `<?xml version="1.0" encoding="UTF-8"?><sst count="50" uniqueCount="50">${Array.from({ length: 50 }, (_, i) => `<si><t>Category ${i}</t></si>`).join('')}</sst>`
    ),
  },
  { name: 'xl/worksheets/sheet1.xml', data: makeSheetXml(1000) },
  { name: 'xl/worksheets/sheet2.xml', data: makeSheetXml(200) },
]

const xlsxUncompressedBytes = xlsxEntries.reduce(
  (sum, e) => sum + e.data.byteLength,
  0
)
const xlsxFflateMap = Object.fromEntries(
  xlsxEntries.map((e) => [e.name, e.data])
)
const xlsxZipBytes = await zip(xlsxEntries, { method: 'deflate' })

// ---------------------------------------------------------------------------
// Fixture 2: Many small files (100 entries, ~150 KiB total uncompressed)
// ---------------------------------------------------------------------------
const smallEntries = Array.from({ length: 100 }, (_, i) => ({
  name: `files/dir-${i % 10}/item-${i}.json`,
  data: enc.encode(
    JSON.stringify({
      id: i,
      name: `Item ${i}`,
      tags: ['alpha', 'beta', 'gamma'],
      payload: `record-value-${i}-`.repeat(40),
    })
  ),
}))
const smallUncompressedBytes = smallEntries.reduce(
  (sum, e) => sum + e.data.byteLength,
  0
)
const smallFflateStoreMap = Object.fromEntries(
  smallEntries.map((e) => [e.name, [e.data, { level: 0 }]])
)
const smallZipDeflate = await zip(smallEntries, { method: 'deflate' })
const smallZipStore = await zip(smallEntries, { method: 'store' })

// ---------------------------------------------------------------------------
// Fixture 3: Streaming write (10 entries x 200 KiB = 2 MiB)
// ---------------------------------------------------------------------------
const streamChunk = enc.encode(
  '0123456789abcdef-streaming-zip-payload-block-'.repeat(4500)
) // ~202.5 KiB
const streamEntries = Array.from({ length: 10 }, (_, i) => ({
  name: `part-${i}.txt`,
  data: streamChunk,
}))
const streamTotalBytes = streamEntries.reduce(
  (sum, e) => sum + e.data.byteLength,
  0
)

console.log(
  `Fixtures: XLSX=${(xlsxUncompressedBytes / 1024).toFixed(1)} KiB -> ${(xlsxZipBytes.byteLength / 1024).toFixed(1)} KiB zip | 100-files=${(smallUncompressedBytes / 1024).toFixed(1)} KiB | Stream=${(streamTotalBytes / (1024 * 1024)).toFixed(2)} MiB`
)

/**
 * Measure approximate V8 heap bytes allocated per async op (`--expose-gc`).
 *
 * @param {() => Promise<unknown> | unknown} fn
 * @param {number} iterations
 */
async function measureMem(fn, iterations = 15) {
  if (typeof globalThis.gc !== 'function') return Number.NaN
  for (let i = 0; i < 3; i++) await fn()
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

async function runSuite(title, totalBytes, tasks, time = 600) {
  const bench = new Bench({ time, warmupTime: 150 })
  for (const [name, fn] of tasks) {
    bench.add(name, fn)
  }
  await bench.run()

  console.log(`\n=== ${title} ===`)
  const rows = []
  for (let i = 0; i < bench.tasks.length; i++) {
    const t = bench.tasks[i]
    const hz = t.result.throughput.mean
    const ms = t.result.latency.mean
    const mibPerSec = (hz * totalBytes) / (1024 * 1024)
    const memBytes = await measureMem(tasks[i][1])
    rows.push({
      Library: t.name,
      'ops/sec': Math.round(hz).toLocaleString('en-US'),
      'MiB/s': mibPerSec.toFixed(1),
      'ms/op': ms.toFixed(2),
      'Mem (KiB)': Number.isNaN(memBytes)
        ? 'n/a'
        : (memBytes / 1024).toFixed(0),
    })
  }
  console.table(rows)
}

// 1. XLSX XML Read (full unzip)
await runSuite(
  `Read XLSX XML Workbook (${(xlsxUncompressedBytes / 1024).toFixed(0)} KiB, 7 files, DEFLATE)`,
  xlsxUncompressedBytes,
  [
    ['iso-zip-codec (unzip)', () => unzip(xlsxZipBytes)],
    ['fflate (unzipSync)', () => unzipSync(xlsxZipBytes)],
    [
      'jszip (loadAsync + async)',
      async () => {
        const z = await JSZip.loadAsync(xlsxZipBytes)
        const out = {}
        for (const [k, f] of Object.entries(z.files)) {
          out[k] = await f.async('uint8array')
        }
        return out
      },
    ],
  ]
)

// 2. XLSX XML Write (DEFLATE)
await runSuite(
  `Write XLSX XML Workbook (${(xlsxUncompressedBytes / 1024).toFixed(0)} KiB, 7 files, DEFLATE)`,
  xlsxUncompressedBytes,
  [
    ['iso-zip-codec (zip)', () => zip(xlsxEntries, { method: 'deflate' })],
    ['fflate (zipSync)', () => zipSync(xlsxFflateMap)],
    [
      'jszip (generateAsync)',
      () => {
        const z = new JSZip()
        for (const e of xlsxEntries) z.file(e.name, e.data)
        return z.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
      },
    ],
    [
      'client-zip (STORE only)',
      async () =>
        new Uint8Array(
          await downloadZip(
            xlsxEntries.map((e) => ({ name: e.name, input: e.data }))
          ).arrayBuffer()
        ),
    ],
  ]
)

// 3. Many small files — STORE write & read
await runSuite(
  `Write 100 Small Files (${(smallUncompressedBytes / 1024).toFixed(0)} KiB, STORE)`,
  smallUncompressedBytes,
  [
    ['iso-zip-codec (zip STORE)', () => zip(smallEntries, { method: 'store' })],
    ['fflate (zipSync level 0)', () => zipSync(smallFflateStoreMap)],
    [
      'jszip (STORE)',
      () => {
        const z = new JSZip()
        for (const e of smallEntries) z.file(e.name, e.data)
        return z.generateAsync({ type: 'uint8array', compression: 'STORE' })
      },
    ],
    [
      'client-zip (STORE)',
      async () =>
        new Uint8Array(
          await downloadZip(
            smallEntries.map((e) => ({ name: e.name, input: e.data }))
          ).arrayBuffer()
        ),
    ],
  ]
)

await runSuite(
  `Read 100 Small Files (${(smallUncompressedBytes / 1024).toFixed(0)} KiB, STORE)`,
  smallUncompressedBytes,
  [
    ['iso-zip-codec (unzip STORE)', () => unzip(smallZipStore)],
    ['fflate (unzipSync STORE)', () => unzipSync(smallZipStore)],
    [
      'jszip (STORE)',
      async () => {
        const z = await JSZip.loadAsync(smallZipStore)
        const out = {}
        for (const [k, f] of Object.entries(z.files)) {
          out[k] = await f.async('uint8array')
        }
        return out
      },
    ],
  ]
)

// 4. Selective single-entry read from 100-entry archive (DEFLATE)
const targetName = 'files/dir-7/item-77.json'
await runSuite(
  `Selective Single-Entry Read from 100-Entry Archive (DEFLATE)`,
  smallEntries[77].data.byteLength,
  [
    [
      'iso-zip-codec (openZip + get)',
      async () => {
        const arch = await openZip(smallZipDeflate)
        return arch.get(targetName).bytes()
      },
    ],
    [
      'fflate (unzipSync w/ filter)',
      () =>
        unzipSync(smallZipDeflate, {
          filter: (f) => f.name === targetName,
        })[targetName],
    ],
    [
      'jszip (loadAsync + file)',
      async () => {
        const z = await JSZip.loadAsync(smallZipDeflate)
        return z.file(targetName).async('uint8array')
      },
    ],
  ]
)

// 5. Streaming Write (2 MiB)
await runSuite(
  `Streaming Write (${(streamTotalBytes / (1024 * 1024)).toFixed(1)} MiB, 10 files)`,
  streamTotalBytes,
  [
    [
      'iso-zip-codec (streamZip DEFLATE)',
      () => drainStream(streamZip(streamEntries, { method: 'deflate' })),
    ],
    [
      'iso-zip-codec (streamZip STORE)',
      () => drainStream(streamZip(streamEntries, { method: 'store' })),
    ],
    [
      'client-zip (stream STORE)',
      () =>
        drainStream(
          downloadZip(
            streamEntries.map((e) => ({ name: e.name, input: e.data }))
          ).body
        ),
    ],
  ]
)

// 6. Bundle sizes (esbuild --minify + gzip -9)
async function bundleGzipBytes(entry) {
  const res = await build({
    stdin: {
      contents: entry,
      resolveDir: process.cwd(),
      loader: 'js',
    },
    bundle: true,
    minify: true,
    format: 'esm',
    platform: 'browser',
    write: false,
  })
  const raw = res.outputFiles[0].contents
  const gz = gzipSync(raw, { level: 9 })
  return { raw: raw.byteLength, gzip: gz.byteLength }
}

const isoFull = await bundleGzipBytes(`export * from '../src/index.js'`)
const isoReader = await bundleGzipBytes(`export * from '../src/reader.js'`)
const isoWriter = await bundleGzipBytes(`export * from '../src/writer.js'`)
const fflateSize = await bundleGzipBytes(`export * from 'fflate'`)
const jszipSize = await bundleGzipBytes(`export { default } from 'jszip'`)
const clientZipSize = await bundleGzipBytes(`export * from 'client-zip'`)

console.log('\n=== Minified + Gzipped Bundle Size (Browser ESM) ===')
console.table([
  {
    Entry: 'iso-zip-codec (full)',
    'Minified (B)': isoFull.raw,
    'Gzip (KB)': (isoFull.gzip / 1024).toFixed(2),
    Deps: 1,
  },
  {
    Entry: 'iso-zip-codec/reader',
    'Minified (B)': isoReader.raw,
    'Gzip (KB)': (isoReader.gzip / 1024).toFixed(2),
    Deps: 1,
  },
  {
    Entry: 'iso-zip-codec/writer',
    'Minified (B)': isoWriter.raw,
    'Gzip (KB)': (isoWriter.gzip / 1024).toFixed(2),
    Deps: 1,
  },
  {
    Entry: 'fflate (full)',
    'Minified (B)': fflateSize.raw,
    'Gzip (KB)': (fflateSize.gzip / 1024).toFixed(2),
    Deps: 0,
  },
  {
    Entry: 'jszip (full)',
    'Minified (B)': jszipSize.raw,
    'Gzip (KB)': (jszipSize.gzip / 1024).toFixed(2),
    Deps: 4,
  },
  {
    Entry: 'client-zip (write-only, STORE)',
    'Minified (B)': clientZipSize.raw,
    'Gzip (KB)': (clientZipSize.gzip / 1024).toFixed(2),
    Deps: 0,
  },
])
