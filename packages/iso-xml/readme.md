# iso-xml

Fast, strict, zero-dependency isomorphic XML 1.0 (Fifth Edition) codec, streaming pull/SAX scanner, direct-to-object parser, serializer, and XML/HTML5 entities utility for Node.js, browsers, Deno, Bun, and Cloudflare Workers.

## Features

- **Single-pass `indexOf('<')` bulk-skip engine** — iterative (non-recursive) heap-stack parser and serializer, zero `eval`/`new Function`, zero native addons, zero regex in parser hot paths.
- **Direct-to-object parsing (`parseObject`)** — builds plain JS objects in one pass without intermediate DOM nodes or per-element `Map` allocations, with `stripNamespacePrefix`, `ignoreNamespaceDeclarations`, `repeatingTags`, exact string preservation (no silent numeric/boolean coercion), `onRoot` fail-fast inspection, and `__proto__` safety.
- **Safe & strict by default** — rejects `<!DOCTYPE` / `<!ENTITY` (XXE/DTD) in a single pass with zero regex pre-scans and no false positives inside comments or CDATA; structured, redacted `XmlError` (`code`, `offset`, `line`, `column`) that never quotes private document content or unknown entity names; strict UTF-8 / UTF-16 BOM decoding on `Uint8Array`; O(1)/zero-allocation `maxBytes`, `maxDepth`, `maxNodes`, `maxAttributes`, and bounded entity expansion.
- **Streaming pull/SAX scanner (`iso-xml/scanner`)** — O(depth)-memory `XmlScanner`, `scanXml`, `pullXml`, and `streamElements` / `streamElementsSync` for streaming repeating records (e.g. CAMT.053 `<Ntry>`, IBKR Flex `<CashTransaction>`) across arbitrary `string` or `Uint8Array` chunk boundaries.
- **Lossless AST & strict serializer (`iso-xml/stringify`)** — `parse`, `stringify`, `stringifyObject`, and streaming `XmlWriter` with pretty-printing, deterministic attribute sorting, safe CDATA `]]>` splitting, and strict XML 1.0 character/name validation.
- **Compact zero-dep entities (`iso-xml/entities`)** — XML 1.0 predefined entities + numeric character references (`escapeXml`, `escapeXmlAttr`, `unescapeXml`, `decodeXmlEntity`) tree-shakeable independently of the full WHATWG HTML5 named entity table (`escapeHtml`, `unescapeHtml`, `decodeHtmlEntity`).

## Install

```sh
pnpm add iso-xml
```

## Subpath Exports

| Subpath             | Contents                                                                                                                                                  |
| :------------------ | :-------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `iso-xml`           | `parse`, `parseObject`, `stringify`, `stringifyObject`, `XmlError`, option presets (`strictParseOptions`, `objectParseOptions`, `permissiveParseOptions`) |
| `iso-xml/scanner`   | `XmlScanner`, `scanXml`, `pullXml`, `streamElements`, `streamElementsSync`                                                                                |
| `iso-xml/stringify` | `stringify`, `stringifyObject`, `XmlWriter`                                                                                                               |
| `iso-xml/entities`  | `escapeXml`, `escapeXmlAttr`, `unescapeXml`, `decodeXmlEntity`, `escapeHtml`, `unescapeHtml`, `decodeHtmlEntity`                                          |
| `iso-xml/types`     | TypeScript type definitions                                                                                                                               |

## Usage

### Direct-to-Object Parsing (`parseObject`)

```js
import { objectParseOptions, parseObject } from 'iso-xml'

let namespace = ''
const doc = parseObject(xmlBytes, {
  ...objectParseOptions,
  maxBytes: 50 * 1024 * 1024,
  repeatingTags: new Set(['Stmt', 'Bal', 'Ntry']),
  onRoot(root) {
    namespace = root.namespaces[''] ?? ''
    if (!namespace.startsWith('urn:iso:std:iso:20022:tech:xsd:camt.053.')) {
      throw new Error('Unsupported document namespace')
    }
  },
})
```

### Streaming Repeating Records (`streamElements`)

```js
import { streamElements } from 'iso-xml/scanner'

for await (const { value: entry } of streamElements(byteStream, {
  match: ['Document', 'BkToCstmrStmt', 'Stmt', 'Ntry'],
  stripNamespacePrefix: true,
  ignoreNamespaceDeclarations: true,
  repeatingTags: ['NtryDtls', 'TxDtls', 'Ustrd'],
  maxBytes: 50 * 1024 * 1024,
})) {
  // O(depth + single <Ntry>) memory regardless of file size
  processEntry(entry)
}
```

### Lossless AST & Serialization

```js
import { parse, stringify, strictParseOptions } from 'iso-xml'
import { XmlWriter } from 'iso-xml/stringify'

const ast = parse(
  '<root xmlns="urn:example"><item id="1">Hello</item></root>',
  strictParseOptions
)
const pretty = stringify(ast, {
  declaration: true,
  indent: 2,
  sortAttributes: true,
})

const writer = new XmlWriter({ indent: 2 })
writer
  .declaration()
  .open('Doc')
  .open('Amt', { Ccy: 'EUR' })
  .text('12.50')
  .close()
  .flush()
const bytes = writer.toBytes()
```

### XML & HTML5 Entities

```js
import { escapeXml, unescapeXml, unescapeHtml } from 'iso-xml/entities'

escapeXml('A & B < C') // 'A &amp; B &lt; C'
unescapeXml('Caf&#233; &#x20AC;') // 'Café €'
unescapeHtml('&copy; 2026 &mdash; &fjlig;') // '© 2026 — fj'
```

## Benchmarks

Measured with [`bench/bench.js`](./bench/bench.js) (`tinybench` + forced-GC `--expose-gc` heap delta) on Node.js `v26.13.1` (Apple Silicon).

### Large CAMT.053 (10,000 entries, 12.37 MiB)

| Implementation                                                    | Time (ms) | Throughput (MiB/s) | Heap Δ (MiB) |
| :---------------------------------------------------------------- | --------: | -----------------: | -----------: |
| `iso-xml` `parseObject` (`Uint8Array` + `maxBytes` + UTF-8 + XXE) |  **79.1** |          **156.5** |     **29.2** |
| `iso-xml` `parseObject` (`string`)                                |  **84.0** |          **147.2** |     **29.3** |
| `iso-xml` `parse` (DOM)                                           |     119.5 |              103.5 |        150.0 |
| `iso-xml` `streamElementsSync` (64 KiB chunks)                    |     168.0 |               73.6 |         40.7 |
| `saxes` (SAX only)                                                |     106.2 |              116.5 |         21.6 |
| `@rgrove/parse-xml` (DOM only)                                    |     262.6 |               47.1 |        210.7 |
| `@rgrove/parse-xml` + toObject                                    |     391.4 |               31.6 |        239.1 |
| `fast-xml-parser`                                                 |     573.5 |               21.6 |        122.1 |

### Common XML Formats — Throughput (MiB/s)

| Implementation                 | CAMT.053 (1.24 MiB) | RSS 2.0 (322 KiB) | Sitemap (541 KiB) | Maven POM (230 KiB) | SOAP 1.2 (261 KiB) |
| :----------------------------- | ------------------: | ----------------: | ----------------: | ------------------: | -----------------: |
| `iso-xml` `parse` (DOM)        |           **178.7** |         **208.9** |         **186.4** |           **184.6** |          **175.2** |
| `iso-xml` `parseObject`        |           **150.9** |         **178.5** |         **134.5** |           **162.2** |          **124.2** |
| `iso-xml` `scanXml` (SAX)      |               125.6 |             124.1 |             106.6 |               128.5 |              101.8 |
| `saxes` (SAX only)             |               137.1 |             173.1 |             141.7 |               149.6 |              134.2 |
| `@rgrove/parse-xml` (DOM only) |                63.8 |              90.1 |              68.8 |                67.8 |               62.2 |
| `@rgrove/parse-xml` + toObject |                33.6 |              61.1 |              42.9 |                47.0 |               40.4 |
| `xml2js`                       |                38.4 |              67.5 |              45.1 |                49.3 |               45.5 |
| `fast-xml-parser`              |                22.7 |              40.0 |              27.7 |                29.6 |               25.6 |

| Implementation                 | GPX 1.1 (299 KiB) | SVG (337 KiB) | IBKR Flex (289 KiB) | Entity-heavy (309 KiB) |
| :----------------------------- | ----------------: | ------------: | ------------------: | ---------------------: |
| `iso-xml` `parse` (DOM)        |         **164.8** |     **145.6** |           **163.3** |              **139.4** |
| `iso-xml` `parseObject`        |         **109.9** |      **87.9** |           **102.0** |               **98.2** |
| `iso-xml` `scanXml` (SAX)      |              99.6 |          78.5 |                82.6 |                   90.0 |
| `saxes` (SAX only)             |             118.9 |         100.5 |               110.8 |                   92.3 |
| `@rgrove/parse-xml` (DOM only) |              52.1 |          52.0 |                60.5 |                   47.8 |
| `@rgrove/parse-xml` + toObject |              33.6 |          29.1 |                38.1 |                   37.6 |
| `xml2js`                       |              35.8 |          35.2 |                55.5 |                   58.7 |
| `fast-xml-parser`              |              19.8 |          21.7 |                32.7 |                   33.3 |

### Serialization (1,000 CAMT.053 entries, 1.24 MiB)

| Implementation                 | Mean (ms) | Throughput (MiB/s) |
| :----------------------------- | --------: | -----------------: |
| `iso-xml` `stringify` (AST)    | **11.73** |          **105.4** |
| `fast-xml-parser` `XMLBuilder` |     14.64 |               84.5 |
| `iso-xml` `stringifyObject`    |     15.48 |               79.9 |
| `xml2js` `Builder`             |     31.16 |               39.7 |

Run locally:

```sh
node --expose-gc packages/iso-xml/bench/bench.js
```

## License

MIT © [Hugo Dias](http://hugodias.me)
