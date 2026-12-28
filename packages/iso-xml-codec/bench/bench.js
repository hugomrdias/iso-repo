// @ts-nocheck
/** biome-ignore-all lint/suspicious/noConsole: benchmark */

/**
 * `iso-xml-codec` benchmark suite (`tinybench` + forced-GC heap delta).
 *
 * Compares `iso-xml-codec` (`parseObject`, `parse`, `scanXml`, `streamElementsSync`,
 * `stringify`, `stringifyObject`) against `@rgrove/parse-xml`, `fast-xml-parser`,
 * `saxes`, and `xml2js` (any missing competitor is skipped gracefully).
 *
 * Run with:
 *   node --expose-gc packages/iso-xml-codec/bench/bench.js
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

function buildRss(itemCount) {
  const items = Array.from(
    { length: itemCount },
    (_, i) => `    <item>
      <title>Release Notes v${i}.0 &amp; Migration Guide</title>
      <link>https://example.org/blog/release-${i}</link>
      <guid isPermaLink="true">https://example.org/blog/release-${i}</guid>
      <pubDate>Mon, 28 Dec 2026 03:00:00 GMT</pubDate>
      <dc:creator>Engineering Team</dc:creator>
      <category domain="https://example.org/tags">xml</category>
      <category domain="https://example.org/tags">performance</category>
      <description><![CDATA[<p>Benchmarks for <strong>release ${i}</strong> covering streaming &amp; zero-copy parsing.</p><ul><li>Item A &lt;1ms</li><li>Item B &gt;100 MiB/s</li></ul>]]></description>
    </item>`
  ).join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>Example Engineering Feed</title>
    <link>https://example.org/blog</link>
    <atom:link href="https://example.org/rss.xml" rel="self" type="application/rss+xml"/>
    <description>Updates &amp; announcements</description>
    <language>en-us</language>
${items}
  </channel>
</rss>`
}

function buildSoap(recordCount) {
  const records = Array.from(
    { length: recordCount },
    (
      _,
      i
    ) => `      <ord:Order ord:id="ORD-${i}" ord:status="CONFIRMED" ord:currency="EUR">
        <ord:Customer cust:tier="enterprise">
          <cust:Id>CUST-${i}</cust:Id>
          <cust:Name>Acme &amp; Sons #${i}</cust:Name>
          <cust:Email>ops+${i}@example.com</cust:Email>
        </ord:Customer>
        <ord:LineItems>
          <ord:Item sku="SKU-${i}-A" qty="2" unitPrice="49.95">Widget Alpha</ord:Item>
          <ord:Item sku="SKU-${i}-B" qty="1" unitPrice="129.00">Widget Beta</ord:Item>
        </ord:LineItems>
      </ord:Order>`
  ).join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>
<soap:Envelope xmlns:soap="http://www.w3.org/2003/05/soap-envelope" xmlns:wsse="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd" xmlns:ord="urn:example:orders:v2" xmlns:cust="urn:example:customers:v1">
  <soap:Header>
    <wsse:Security soap:mustUnderstand="true">
      <wsse:UsernameToken>
        <wsse:Username>service-account</wsse:Username>
        <wsse:Nonce>a1b2c3d4e5f6</wsse:Nonce>
      </wsse:UsernameToken>
    </wsse:Security>
  </soap:Header>
  <soap:Body>
    <ord:BatchResponse ord:requestId="REQ-2026-001">
${records}
    </ord:BatchResponse>
  </soap:Body>
</soap:Envelope>`
}

function buildSvg(shapeCount) {
  const shapes = Array.from(
    { length: shapeCount },
    (_, i) =>
      `    <g id="layer-${i}" transform="translate(${i % 100},${Math.floor(i / 100) * 12})" opacity="0.92">` +
      `<path d="M10 10 H ${90 + (i % 40)} V ${80 + (i % 30)} H 10 Z" fill="#2563eb" stroke="#1e293b" stroke-width="1.5" stroke-linecap="round"/>` +
      `<circle cx="${12 + (i % 20)}" cy="${14 + (i % 20)}" r="4.5" fill="#f59e0b"/></g>`
  ).join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 800" width="1200" height="800">
  <title>Synthetic Vector Map</title>
  <defs>
    <linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#0f172a"/>
      <stop offset="100%" stop-color="#1e293b"/>
    </linearGradient>
  </defs>
  <rect width="1200" height="800" fill="url(#bg)"/>
  <g id="root-canvas">
${shapes}
  </g>
</svg>`
}

function buildSitemap(urlCount) {
  const urls = Array.from(
    { length: urlCount },
    (_, i) => `  <url>
    <loc>https://example.org/docs/section-${Math.floor(i / 50)}/article-${i}</loc>
    <lastmod>2026-12-28T00:00:00Z</lastmod>
    <changefreq>weekly</changefreq>
    <priority>0.8</priority>
    <xhtml:link rel="alternate" hreflang="en" href="https://example.org/en/article-${i}"/>
    <xhtml:link rel="alternate" hreflang="pt" href="https://example.org/pt/article-${i}"/>
  </url>`
  ).join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">
${urls}
</urlset>`
}

function buildGpx(pointCount) {
  const points = Array.from(
    { length: pointCount },
    (_, i) =>
      `      <trkpt lat="${(38.7223 + i * 0.0001).toFixed(6)}" lon="${(-9.1393 + i * 0.00012).toFixed(6)}"><ele>${(42.5 + (i % 120) * 0.3).toFixed(1)}</ele><time>2026-07-23T08:${String(Math.floor(i / 60) % 60).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}Z</time></trkpt>`
  ).join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="iso-xml-codec-bench" xmlns="http://www.topografix.com/GPX/1/1">
  <metadata>
    <name>Lisbon Coastal Loop</name>
    <time>2026-07-23T08:00:00Z</time>
  </metadata>
  <trk>
    <name>Segment 1</name>
    <trkseg>
${points}
    </trkseg>
  </trk>
</gpx>`
}

function buildMavenPom(depCount) {
  const deps = Array.from(
    { length: depCount },
    (_, i) => `    <!-- dependency ${i} -->
    <dependency>
      <groupId>org.example.module${i % 12}</groupId>
      <artifactId>service-core-${i}</artifactId>
      <version>2.${i % 10}.${i % 7}</version>
      <scope>${i % 5 === 0 ? 'test' : 'compile'}</scope>
      <exclusions>
        <exclusion>
          <groupId>commons-logging</groupId>
          <artifactId>commons-logging</artifactId>
        </exclusion>
      </exclusions>
    </dependency>`
  ).join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <groupId>org.example</groupId>
  <artifactId>platform-monolith</artifactId>
  <version>1.0.0-SNAPSHOT</version>
  <properties>
    <java.version>21</java.version>
    <project.build.sourceEncoding>UTF-8</project.build.sourceEncoding>
  </properties>
  <dependencies>
${deps}
  </dependencies>
</project>`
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

async function runSuite(
  title,
  xml,
  { time = 400, repeating = CAMT_REPEATING, streamTag } = {}
) {
  const byteSize = new TextEncoder().encode(xml).byteLength
  const sizeMiB = byteSize / (1024 * 1024)
  console.log(`\n=== ${title} (${(byteSize / 1024).toFixed(1)} KiB) ===`)

  const isoOpts = { ...objectParseOptions, repeatingTags: repeating }
  const localFxp = fxp
    ? new fxp.XMLParser({
        ignoreAttributes: false,
        attributeNamePrefix: '@_',
        parseTagValue: false,
        parseAttributeValue: false,
        removeNSPrefix: true,
        isArray: (name) => repeating.has(name),
      })
    : undefined

  const bench = new Bench({ time, warmupTime: 120 })

  bench.add('iso-xml-codec parseObject', () => {
    parseObject(xml, isoOpts)
  })
  bench.add('iso-xml-codec parse (DOM)', () => {
    parse(xml)
  })
  bench.add('iso-xml-codec scanXml (SAX)', () => {
    let n = 0
    scanXml(xml, {
      onOpenTag() {
        n++
      },
    })
    return n
  })
  if (streamTag) {
    bench.add(`iso-xml-codec streamElementsSync (<${streamTag}>)`, () => {
      let n = 0
      for (const _item of streamElementsSync(xml, {
        ...isoOpts,
        match: streamTag,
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
    bench.add('@rgrove/parse-xml + toObject', () => {
      const { root } = rgrove.parseXml(xml)
      return { [root.name]: rgroveToObject(root, repeating) }
    })
  }
  if (localFxp) {
    bench.add('fast-xml-parser', () => {
      localFxp.parse(xml)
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
const rssFeed = buildRss(500)
const soapEnvelope = buildSoap(500)
const svgGraphic = buildSvg(1_500)
const sitemapXml = buildSitemap(1_500)
const gpxTrack = buildGpx(3_000)
const mavenPom = buildMavenPom(600)
const entityHeavy = buildEntityHeavy(2_000)

await runSuite('Small CAMT.053 (10 entries)', camtSmall, {
  time: 300,
  streamTag: 'Ntry',
})
await runSuite('Medium CAMT.053 (1,000 entries)', camtMedium, {
  time: 400,
  streamTag: 'Ntry',
})
await runSuite('IBKR Flex Query (1,000 attr-heavy rows)', ibkrMedium, {
  time: 400,
  repeating: new Set(['FlexStatement', 'CashTransaction']),
  streamTag: 'CashTransaction',
})
await runSuite('RSS 2.0 Feed (500 CDATA items)', rssFeed, {
  time: 400,
  repeating: new Set(['item', 'category']),
  streamTag: 'item',
})
await runSuite('SOAP 1.2 Envelope (500 namespaced orders)', soapEnvelope, {
  time: 400,
  repeating: new Set(['Order', 'Item']),
  streamTag: 'Order',
})
await runSuite('SVG Vector Graphics (1,500 shape groups)', svgGraphic, {
  time: 400,
  repeating: new Set(['g']),
})
await runSuite('XML Sitemap (1,500 URLs + hreflang)', sitemapXml, {
  time: 400,
  repeating: new Set(['url', 'link']),
  streamTag: 'url',
})
await runSuite('GPX 1.1 GPS Track (3,000 trackpoints)', gpxTrack, {
  time: 400,
  repeating: new Set(['trkpt']),
  streamTag: 'trkpt',
})
await runSuite('Maven pom.xml (600 dependencies + comments)', mavenPom, {
  time: 400,
  repeating: new Set(['dependency', 'exclusion']),
})
await runSuite('Entity-heavy XML (2,000 items)', entityHeavy, {
  time: 400,
  repeating: new Set(['Item']),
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

measureHeapAndTime('iso-xml-codec parseObject (string)', largeMiB, () =>
  parseObject(camtLarge, isoCamtOpts)
)
measureHeapAndTime(
  'iso-xml-codec parseObject (Uint8Array+maxB)',
  largeMiB,
  () => parseObject(largeBytes, { ...isoCamtOpts, maxBytes: 50 * 1024 * 1024 })
)
measureHeapAndTime('iso-xml-codec parse (DOM)', largeMiB, () =>
  parse(camtLarge)
)
function* chunkBytes(bytes, size = 64 * 1024) {
  for (let i = 0; i < bytes.byteLength; i += size) {
    yield bytes.subarray(i, Math.min(i + size, bytes.byteLength))
  }
}

measureHeapAndTime(
  'iso-xml-codec streamElementsSync (64KiB chunks)',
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
serBench.add('iso-xml-codec stringify (AST)', () => stringify(mediumAst))
serBench.add('iso-xml-codec stringifyObject', () => stringifyObject(mediumObj))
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
