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

Measured with [`bench/bench.js`](./bench/bench.js) (`tinybench` + `--expose-gc` heap delta) on Node.js `v26.13.1` (Apple Silicon) and bundled with `esbuild --minify` + `gzip -9`.

### Throughput, Memory & Size — Large CAMT.053 (10,000 entries, 12.37 MiB)

| Implementation                                                  |      Time |    Throughput |     Heap Δ | Bundle (min / gz) |  Deps | vs `iso-xml parseObject`                  |
| :-------------------------------------------------------------- | --------: | ------------: | ---------: | ----------------: | ----: | :---------------------------------------- |
| **`iso-xml` `parseObject`** (`Uint8Array` + `maxBytes` + UTF-8) | **80 ms** | **154 MiB/s** | **30 MiB** | 21.9 / **7.2 KB** | **0** | **baseline**                              |
| `iso-xml` `streamElementsSync` (64 KiB chunks)                  |    132 ms |      94 MiB/s | **17 MiB** | 28.1 / **8.9 KB** | **0** | 1.6× slower · **1.8× less heap**          |
| `iso-xml` `parse` (DOM)                                         |    122 ms |     102 MiB/s |    152 MiB | 20.8 / **6.6 KB** | **0** | 1.5× (**2.3× faster** than `@rgrove` DOM) |
| `saxes` (SAX only, no tree)                                     |    113 ms |     110 MiB/s |     22 MiB |     28.1 / 8.0 KB |     1 | 1.4× slower                               |
| `@rgrove/parse-xml` (DOM only)                                  |    280 ms |      44 MiB/s |    210 MiB |     12.7 / 4.7 KB |     0 | **3.5× slower · 7.0× heap**               |
| `@rgrove/parse-xml` + toObject                                  |    417 ms |      30 MiB/s |    227 MiB |     12.7 / 4.7 KB |     0 | **5.2× slower · 7.5× heap**               |
| `fast-xml-parser` (`XMLParser`)                                 |    613 ms |      20 MiB/s |    111 MiB |    63.3 / 21.3 KB |     6 | **7.6× slower · 3.7× heap · 3.0× size**   |

### Common XML Formats — Parsing Throughput (MiB/s)

| Format                     | `iso-xml` `parseObject` | `iso-xml` `parse` (DOM) | `@rgrove` + toObject | `xml2js` | `fast-xml-parser` | Speedup (`parseObject`) |
| :------------------------- | ----------------------: | ----------------------: | -------------------: | -------: | ----------------: | ----------------------: |
| **CAMT.053** (1.24 MiB)    |               **143.7** |                   147.9 |                 30.0 |     36.7 |              21.6 |         **3.9× – 6.7×** |
| **RSS 2.0** (322 KiB)      |               **172.2** |                   202.9 |                 56.5 |     67.1 |              37.7 |         **2.6× – 4.6×** |
| **Maven POM** (230 KiB)    |               **158.7** |                   178.2 |                 43.9 |     47.6 |              28.4 |         **3.3× – 5.6×** |
| **Sitemap** (541 KiB)      |               **126.9** |                   166.2 |                 39.1 |     44.2 |              26.5 |         **2.9× – 4.8×** |
| **SOAP 1.2** (261 KiB)     |               **117.7** |                   155.4 |                 37.9 |     44.4 |              24.2 |         **2.7× – 4.9×** |
| **GPX 1.1** (299 KiB)      |               **101.3** |                   139.8 |                 31.3 |     34.3 |              18.5 |         **3.0× – 5.5×** |
| **IBKR Flex** (289 KiB)    |                **97.8** |                   136.2 |                 34.2 |     48.4 |              30.4 |         **2.0× – 3.2×** |
| **Entity-heavy** (309 KiB) |                **91.3** |                   121.9 |                 35.2 |     55.3 |              31.3 |         **1.7× – 2.9×** |
| **SVG** (337 KiB)          |                **82.5** |                   121.6 |                 27.6 |     33.2 |              20.6 |         **2.5× – 4.0×** |

### Bundle Size & Tree-Shaking (`esbuild --minify` + `gzip -9`)

| Package / Subpath                | Minified |    Gzip | Deps | Scope                                              |
| :------------------------------- | -------: | ------: | ---: | :------------------------------------------------- |
| `iso-xml/entities` (XML only)    |   2.8 KB |  1.2 KB |    0 | XML 1.0 escape/unescape (HTML5 table tree-shaken)  |
| `iso-xml/stringify`              |  10.8 KB |  3.8 KB |    0 | `stringify`, `stringifyObject`, `XmlWriter`        |
| `iso-xml` (`parse` only)         |  20.8 KB |  6.6 KB |    0 | Lossless XML 1.0 AST + Namespaces                  |
| `iso-xml` (`parseObject` only)   |  21.9 KB |  7.2 KB |    0 | Direct-to-object parser + `onRoot`                 |
| `iso-xml/scanner`                |  28.1 KB |  8.9 KB |    0 | Streaming SAX, pull iterator, `streamElements`     |
| `iso-xml` (all root exports)     |  33.0 KB | 10.0 KB |    0 | `parse` + `parseObject` + `stringify` + presets    |
| `iso-xml/entities` (XML + HTML5) |  26.5 KB | 12.2 KB |    0 | XML 1.0 + all 2,231 WHATWG HTML5 named entities    |
| `@rgrove/parse-xml`              |  12.7 KB |  4.7 KB |    0 | DOM parser only                                    |
| `saxes`                          |  28.1 KB |  8.0 KB |    1 | SAX parser only                                    |
| `fast-xml-parser` (all)          |  77.5 KB | 24.9 KB |    6 | Parser + builder + validator                       |
| `xml2js` (Node only)             | 106.9 KB | 27.0 KB |    2 | Parser + builder (requires Node `events`/`timers`) |

### Serialization — CAMT.053 (1,000 entries, 1.24 MiB)

| Implementation                  |        Mean |    Throughput | vs `iso-xml stringify` |
| :------------------------------ | ----------: | ------------: | :--------------------- |
| **`iso-xml` `stringify` (AST)** | **11.9 ms** | **104 MiB/s** | **baseline**           |
| `fast-xml-parser` `XMLBuilder`  |     15.9 ms |      78 MiB/s | 1.3× slower            |
| `iso-xml` `stringifyObject`     |     19.0 ms |      65 MiB/s | 1.6×                   |
| `xml2js` `Builder`              |     32.3 ms |      38 MiB/s | **2.7× slower**        |

Run locally:

```sh
node --expose-gc packages/iso-xml/bench/bench.js
```

## License

MIT © [Hugo Dias](http://hugodias.me)
