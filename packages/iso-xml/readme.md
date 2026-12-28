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

Measured with [`bench/bench.js`](./bench/bench.js) (`tinybench` + `--expose-gc` heap delta) on Node.js `v26.13.1` (Apple Silicon).

### Large Document — CAMT.053 (10,000 entries, 12.37 MiB)

| Implementation                                                  |      Time |    Throughput |     Heap Δ | vs `iso-xml parseObject`              |
| :-------------------------------------------------------------- | --------: | ------------: | ---------: | :------------------------------------ |
| **`iso-xml` `parseObject`** (`Uint8Array` + `maxBytes` + UTF-8) | **79 ms** | **156 MiB/s** | **29 MiB** | **baseline**                          |
| `iso-xml` `parse` (DOM)                                         |    120 ms |     104 MiB/s |    150 MiB | 1.5× (2.2× faster than `@rgrove` DOM) |
| `saxes` (SAX only, no tree)                                     |    106 ms |     117 MiB/s |     22 MiB | 1.3× slower                           |
| `@rgrove/parse-xml` (DOM only)                                  |    263 ms |      47 MiB/s |    211 MiB | **3.3× slower · 7.2× heap**           |
| `@rgrove/parse-xml` + toObject                                  |    391 ms |      32 MiB/s |    239 MiB | **4.9× slower · 8.2× heap**           |
| `fast-xml-parser`                                               |    574 ms |      22 MiB/s |    122 MiB | **7.3× slower · 4.2× heap**           |

### Common XML Formats — Parsing Throughput (MiB/s)

| Format                     | `iso-xml` `parseObject` | `iso-xml` `parse` (DOM) | `@rgrove` + toObject | `xml2js` | `fast-xml-parser` | Speedup (`parseObject`) |
| :------------------------- | ----------------------: | ----------------------: | -------------------: | -------: | ----------------: | ----------------------: |
| **CAMT.053** (1.24 MiB)    |               **150.9** |                   178.7 |                 33.6 |     38.4 |              22.7 |         **3.9× – 6.6×** |
| **RSS 2.0** (322 KiB)      |               **178.5** |                   208.9 |                 61.1 |     67.5 |              40.0 |         **2.6× – 4.5×** |
| **Maven POM** (230 KiB)    |               **162.2** |                   184.6 |                 47.0 |     49.3 |              29.6 |         **3.3× – 5.5×** |
| **Sitemap** (541 KiB)      |               **134.5** |                   186.4 |                 42.9 |     45.1 |              27.7 |         **3.0× – 4.9×** |
| **SOAP 1.2** (261 KiB)     |               **124.2** |                   175.2 |                 40.4 |     45.5 |              25.6 |         **2.7× – 4.9×** |
| **GPX 1.1** (299 KiB)      |               **109.9** |                   164.8 |                 33.6 |     35.8 |              19.8 |         **3.1× – 5.6×** |
| **IBKR Flex** (289 KiB)    |               **102.0** |                   163.3 |                 38.1 |     55.5 |              32.7 |         **1.8× – 3.1×** |
| **Entity-heavy** (309 KiB) |                **98.2** |                   139.4 |                 37.6 |     58.7 |              33.3 |         **1.7× – 2.9×** |
| **SVG** (337 KiB)          |                **87.9** |                   145.6 |                 29.1 |     35.2 |              21.7 |         **2.5× – 4.1×** |

### Serialization — CAMT.053 (1,000 entries, 1.24 MiB)

| Implementation                  |        Mean |    Throughput | vs `iso-xml stringify` |
| :------------------------------ | ----------: | ------------: | :--------------------- |
| **`iso-xml` `stringify` (AST)** | **11.7 ms** | **105 MiB/s** | **baseline**           |
| `fast-xml-parser` `XMLBuilder`  |     14.6 ms |      85 MiB/s | 1.2× slower            |
| `iso-xml` `stringifyObject`     |     15.5 ms |      80 MiB/s | 1.3×                   |
| `xml2js` `Builder`              |     31.2 ms |      40 MiB/s | **2.7× slower**        |

Run locally:

```sh
node --expose-gc packages/iso-xml/bench/bench.js
```

## License

MIT © [Hugo Dias](http://hugodias.me)
