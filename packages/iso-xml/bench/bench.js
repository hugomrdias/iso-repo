// @ts-nocheck
/** biome-ignore-all lint/suspicious/noConsole: benchmark */

/**
 * `iso-xml` benchmark suite (`tinybench` + forced-GC heap delta).
 *
 * Compares `iso-xml` (`parseObject`, `parse`, `scanXml`, `streamElementsSync`,
 * `stringify`, `stringifyObject`) against `@rgrove/parse-xml`, `fast-xml-parser`,
 * `saxes`, and `xml2js` (any missing competitor is skipped gracefully).
 *
 * Run with:
 *   node --expose-gc packages/iso-xml/bench/bench.js
 */

import { createRequire } from 'node:module'
import { performance } from 'node:perf_hooks'
import {
  objectParseOptions,
  parse,
  parseObject,
  stringify,
  stringifyObject,
} from '../src/index.js'
import { scanXml, streamElementsSync } from '../src/scanner.js'

const externalRequire = process.env.BENCH_DEPS_DIR
  ? createRequire(`${process.env.BENCH_DEPS_DIR}/package.json`)
  : undefined

/**
 * Try importing an optional package (falling back to `BENCH_DEPS_DIR`).
 *
 * @param {string} name
 */
async function tryImport(name) {
  try {
    const mod = await import(name)
    return mod.default && typeof mod.default === 'object'
      ? { ...mod, ...mod.default }
      : mod
  } catch {
    if (externalRequire) {
      try {
        const mod = await import(externalRequire.resolve(name))
        return mod.default && typeof mod.default === 'object'
          ? { ...mod, ...mod.default }
          : mod
      } catch {
        return undefined
      }
    }
    return undefined
  }
}

const tinybench = await tryImport('tinybench')
if (!tinybench) {
  throw new Error(
    'tinybench is required to run bench.js (install it or set BENCH_DEPS_DIR)'
  )
}
const { Bench } = tinybench

const rgrove = await tryImport('@rgrove/parse-xml')
const fxp = await tryImport('fast-xml-parser')
const saxes = await tryImport('saxes')
const xml2js = await tryImport('xml2js')

const CAMT_ENTRY = `      <Ntry>
        <NtryRef>ENTRY-1</NtryRef>
        <Amt Ccy="EUR">1234.5600</Amt>
        <CdtDbtInd>DBIT</CdtDbtInd>
        <Sts>
          <Cd>BOOK</Cd>
        </Sts>
        <BookgDt>
          <Dt>2026-07-20</Dt>
        </BookgDt>
        <ValDt>
          <Dt>2026-07-20</Dt>
        </ValDt>
        <AcctSvcrRef>BANK-2026-0001042</AcctSvcrRef>
        <BkTxCd>
          <Domn>
            <Cd>PMNT</Cd>
            <Fmly>
              <Cd>ICDT</Cd>
              <SubFmlyCd>ESCT</SubFmlyCd>
            </Fmly>
          </Domn>
        </BkTxCd>
        <NtryDtls>
          <TxDtls>
            <Refs>
              <TxId>TX-1042</TxId>
              <EndToEndId>E2E-1042</EndToEndId>
            </Refs>
            <AmtDtls>
              <TxAmt>
                <Amt Ccy="EUR">1234.5600</Amt>
              </TxAmt>
            </AmtDtls>
            <RltdPties>
              <Cdtr>
                <Nm>Example Supplies Ltd</Nm>
              </Cdtr>
              <CdtrAcct>
                <Id>
                  <IBAN>PT50000000000000000000000</IBAN>
                </Id>
              </CdtrAcct>
            </RltdPties>
            <RmtInf>
              <Ustrd>Invoice 1042 &amp; Services</Ustrd>
            </RmtInf>
          </TxDtls>
        </NtryDtls>
      </Ntry>`

function buildCamt(entryCount) {
  const entries = Array.from({ length: entryCount }, (_, i) =>
    CAMT_ENTRY.replaceAll('BANK-2026-0001042', `BENCH-${i}`)
  ).join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.14">
  <BkToCstmrStmt>
    <GrpHdr>
      <MsgId>MSG-2026-07-23</MsgId>
      <CreDtTm>2026-07-23T12:00:00Z</CreDtTm>
    </GrpHdr>
    <Stmt>
      <Id>STMT-2026-07</Id>
      <ElctrncSeqNb>7</ElctrncSeqNb>
      <Acct>
        <Id><IBAN>PT50000000000000000000000</IBAN></Id>
        <Ccy>EUR</Ccy>
      </Acct>
${entries}
    </Stmt>
  </BkToCstmrStmt>
</Document>`
}

function buildIbkr(rowCount) {
  const rows = Array.from(
    { length: rowCount },
    (_, i) =>
      `        <CashTransaction accountId="U1234567" currency="EUR" fxRateToBase="1" assetCategory="CASH" symbol="EUR" description="Transfer #${i} &amp; Fee" dateTime="2026-07-20;120000" settleDate="2026-07-20" amount="-${(10 + i * 0.01).toFixed(2)}" type="Deposits/Withdrawals" transactionID="TX${i}" reportDate="2026-07-23" />`
  ).join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>
<FlexQueryResponse queryName="Activity" type="AF">
  <FlexStatements count="1">
    <FlexStatement accountId="U1234567" fromDate="2026-07-01" toDate="2026-07-31">
      <CashTransactions>
${rows}
      </CashTransactions>
    </FlexStatement>
  </FlexStatements>
</FlexQueryResponse>`
}

function buildEntityHeavy(count) {
  const items = Array.from(
    { length: count },
    (_, i) =>
      `  <Item id="${i}" note="A &amp; B &lt;C&gt; &quot;Q&quot; &#x20AC;">Caf&#233; &amp; Croissant &#x20AC;${i} &lt;special&gt; <![CDATA[raw & <data> ${i}]]></Item>`
  ).join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>\n<Catalog>\n${items}\n</Catalog>`
}

// Osorik-equivalent DOM -> plain-object conversion for apples-to-apples baseline
const CAMT_REPEATING = new Set([
  'Stmt',
  'Bal',
  'Ntry',
  'NtryDtls',
  'TxDtls',
  'CdtLine',
  'Ustrd',
  'Strd',
  'AddtlRmtInf',
])

function rgroveToObject(el, repeating) {
  const fields = new Map()
  for (const [name, value] of Object.entries(el.attributes)) {
    if (name === 'xmlns' || name.startsWith('xmlns:')) continue
    const local = name.slice(name.indexOf(':') + 1)
    fields.set(`@_${local}`, value.trim())
  }
  const lists = new Map()
  let text = ''
  for (const child of el.children) {
    if (child.type === 'text') text += child.text
    else if (child.type === 'element') {
      const local = child.name.slice(child.name.indexOf(':') + 1)
      const val = rgroveToObject(child, repeating)
      const list = lists.get(local)
      if (list) list.push(val)
      else lists.set(local, [val])
    }
  }
  for (const [name, list] of lists) {
    fields.set(name, list.length === 1 && !repeating.has(name) ? list[0] : list)
  }
  text = text.trim()
  if (fields.size === 0) return text
  if (text) fields.set('#text', text)
  return Object.fromEntries(fields)
}

const isoCamtOpts = {
  ...objectParseOptions,
  repeatingTags: CAMT_REPEATING,
}

const fxpParser = fxp
  ? new fxp.XMLParser({
      ignoreAttributes: false,
      attributeNamePrefix: '@_',
      parseTagValue: false,
      parseAttributeValue: false,
      removeNSPrefix: true,
      isArray: (name) => CAMT_REPEATING.has(name),
    })
  : undefined

const xml2jsParser = xml2js
  ? new xml2js.Parser({ explicitArray: false, attrkey: '$', charkey: '#text' })
  : undefined

async function runSuite(title, xml, { time = 500, isCamt = true } = {}) {
  const byteSize = new TextEncoder().encode(xml).byteLength
  const sizeMiB = byteSize / (1024 * 1024)
  console.log(`\n=== ${title} (${(byteSize / 1024).toFixed(1)} KiB) ===`)

  const bench = new Bench({ time, warmupTime: 150 })

  bench.add('iso-xml parseObject', () => {
    parseObject(xml, isoCamtOpts)
  })
  bench.add('iso-xml parse (DOM)', () => {
    parse(xml)
  })
  bench.add('iso-xml scanXml (SAX)', () => {
    let n = 0
    scanXml(xml, {
      onOpenTag() {
        n++
      },
    })
    return n
  })
  if (isCamt) {
    bench.add('iso-xml streamElementsSync (<Ntry>)', () => {
      let n = 0
      for (const _item of streamElementsSync(xml, {
        ...isoCamtOpts,
        match: 'Ntry',
      })) {
        n++
      }
      return n
    })
  }

  if (rgrove) {
    bench.add('@rgrove/parse-xml (DOM only)', () => {
      rgrove.parseXml(xml)
    })
    bench.add('@rgrove/parse-xml + toObject (osorik)', () => {
      const { root } = rgrove.parseXml(xml)
      return { [root.name]: rgroveToObject(root, CAMT_REPEATING) }
    })
  }
  if (fxpParser) {
    bench.add('fast-xml-parser', () => {
      fxpParser.parse(xml)
    })
  }
  if (saxes) {
    bench.add('saxes (SAX)', () => {
      let n = 0
      const p = new saxes.SaxesParser()
      p.on('opentag', () => {
        n++
      })
      p.write(xml).close()
      return n
    })
  }
  if (xml2jsParser && byteSize < 2 * 1024 * 1024) {
    bench.add('xml2js', async () => {
      await xml2jsParser.parseStringPromise(xml)
    })
  }

  await bench.run()

  const rows = bench.tasks.map((t) => {
    const meanMs = t.result.latency.mean
    const throughput = sizeMiB / (meanMs / 1000)
    return {
      Task: t.name,
      'Mean (ms)': Number(meanMs.toFixed(2)),
      'Throughput (MiB/s)': Number(throughput.toFixed(1)),
      'ops/sec': Number(t.result.throughput.mean.toFixed(1)),
    }
  })
  console.table(rows)
}

function measureHeapAndTime(label, sizeMiB, fn) {
  if (typeof globalThis.gc === 'function') globalThis.gc()
  const before = process.memoryUsage().heapUsed
  const t0 = performance.now()
  const result = fn()
  const ms = performance.now() - t0
  const after = process.memoryUsage().heapUsed
  const deltaMiB = Math.max(0, after - before) / (1024 * 1024)
  // Keep result alive until after measurement
  const keep = result === undefined ? 0 : 1
  console.log(
    `  ${label.padEnd(40)} ${ms.toFixed(1).padStart(7)} ms | ${(sizeMiB / (ms / 1000)).toFixed(1).padStart(6)} MiB/s | heapΔ ${deltaMiB.toFixed(1).padStart(6)} MiB` +
      (keep ? '' : '')
  )
}

const camtSmall = buildCamt(10)
const camtMedium = buildCamt(1_000)
const camtLarge = buildCamt(10_000)
const ibkrMedium = buildIbkr(1_000)
const entityHeavy = buildEntityHeavy(2_000)

await runSuite('Small CAMT.053 (10 entries)', camtSmall, { time: 400 })
await runSuite('Medium CAMT.053 (1,000 entries)', camtMedium, { time: 600 })
await runSuite('Medium IBKR Flex (1,000 attr-heavy rows)', ibkrMedium, {
  time: 600,
  isCamt: false,
})
await runSuite('Entity-heavy XML (2,000 items)', entityHeavy, {
  time: 500,
  isCamt: false,
})

// Large 10,000-entry CAMT.053 (~12 MiB): latency + heap amplification comparison
const largeBytes = new TextEncoder().encode(camtLarge)
const largeMiB = largeBytes.byteLength / (1024 * 1024)
console.log(
  `\n=== Large CAMT.053 (10,000 entries, ${largeMiB.toFixed(2)} MiB) — Single-Run Time & Heap Delta ===`
)
// Warm up JIT once on medium
parseObject(camtMedium, isoCamtOpts)
parse(camtMedium)
if (rgrove) rgrove.parseXml(camtMedium)
if (fxpParser) fxpParser.parse(camtMedium)

measureHeapAndTime('iso-xml parseObject (string)', largeMiB, () =>
  parseObject(camtLarge, isoCamtOpts)
)
measureHeapAndTime('iso-xml parseObject (Uint8Array+maxB)', largeMiB, () =>
  parseObject(largeBytes, { ...isoCamtOpts, maxBytes: 50 * 1024 * 1024 })
)
measureHeapAndTime('iso-xml parse (DOM)', largeMiB, () => parse(camtLarge))
function* chunkBytes(bytes, size = 64 * 1024) {
  for (let i = 0; i < bytes.byteLength; i += size) {
    yield bytes.subarray(i, Math.min(i + size, bytes.byteLength))
  }
}

measureHeapAndTime(
  'iso-xml streamElementsSync (64KiB chunks)',
  largeMiB,
  () => {
    let count = 0
    for (const _item of streamElementsSync(chunkBytes(largeBytes), {
      ...isoCamtOpts,
      match: 'Ntry',
      maxBytes: 50 * 1024 * 1024,
    })) {
      count++
    }
    return count
  }
)
if (rgrove) {
  measureHeapAndTime('@rgrove/parse-xml (DOM only)', largeMiB, () =>
    rgrove.parseXml(camtLarge)
  )
  measureHeapAndTime('@rgrove/parse-xml + toObject (osorik)', largeMiB, () => {
    const { root } = rgrove.parseXml(camtLarge)
    return { [root.name]: rgroveToObject(root, CAMT_REPEATING) }
  })
}
if (fxpParser) {
  measureHeapAndTime('fast-xml-parser', largeMiB, () =>
    fxpParser.parse(camtLarge)
  )
}
if (saxes) {
  measureHeapAndTime('saxes (SAX)', largeMiB, () => {
    let n = 0
    const p = new saxes.SaxesParser()
    p.on('opentag', () => {
      n++
    })
    p.write(camtLarge).close()
    return n
  })
}

// Serialization benchmark on medium CAMT
const mediumAst = parse(camtMedium)
const mediumObj = parseObject(camtMedium, isoCamtOpts)
const mediumMiB =
  new TextEncoder().encode(camtMedium).byteLength / (1024 * 1024)
console.log(
  `\n=== Serialization (1,000 CAMT entries, ${(mediumMiB * 1024).toFixed(0)} KiB) ===`
)
const serBench = new Bench({ time: 500, warmupTime: 150 })
serBench.add('iso-xml stringify (AST)', () => stringify(mediumAst))
serBench.add('iso-xml stringifyObject', () => stringifyObject(mediumObj))
if (fxp) {
  const builder = new fxp.XMLBuilder({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
  })
  serBench.add('fast-xml-parser XMLBuilder', () => builder.build(mediumObj))
}
if (xml2js) {
  const builder = new xml2js.Builder({ attrkey: '$', charkey: '#text' })
  const xml2jsObj = await xml2jsParser.parseStringPromise(camtMedium)
  serBench.add('xml2js Builder', () => builder.buildObject(xml2jsObj))
}
await serBench.run()
console.table(
  serBench.tasks.map((t) => ({
    Task: t.name,
    'Mean (ms)': t.result.latency
      ? Number(t.result.latency.mean.toFixed(2))
      : 'ERR',
    'Throughput (MiB/s)': t.result.latency
      ? Number((mediumMiB / (t.result.latency.mean / 1000)).toFixed(1))
      : 'ERR',
  }))
)
