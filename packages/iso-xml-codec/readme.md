# iso-xml-codec

Fast, strict, zero-dependency isomorphic XML 1.0 (Fifth Edition) codec, streaming pull/SAX scanner, direct-to-object parser, serializer, and XML/HTML5 entities utility for Node.js, browsers, Deno, Bun, and Cloudflare Workers.

## Features

- **Single-pass `indexOf('<')` bulk-skip engine** — iterative (non-recursive) heap-stack parser and serializer, zero `eval`/`new Function`, zero native addons, zero regex in parser hot paths.
- **Direct-to-object parsing (`parseObject`)** — builds plain JS objects in one pass without intermediate DOM nodes or per-element `Map` allocations, with `stripNamespacePrefix`, `ignoreNamespaceDeclarations`, `repeatingTags`, exact string preservation (no silent numeric/boolean coercion), `onRoot` fail-fast inspection, and `__proto__` safety.
- **Safe & strict by default** — rejects `<!DOCTYPE` / `<!ENTITY` (XXE/DTD) in a single pass with zero regex pre-scans and no false positives inside comments or CDATA; structured, redacted `XmlError` (`code`, `offset`, `line`, `column`) that never quotes private document content or unknown entity names; strict UTF-8 / UTF-16 BOM decoding on `Uint8Array`; O(1)/zero-allocation `maxBytes`, `maxDepth`, `maxNodes`, `maxAttributes`, and bounded entity expansion.
- **Streaming pull/SAX scanner (`iso-xml-codec/scanner`)** — O(depth)-memory `XmlScanner`, `scanXml`, `pullXml`, and `streamElements` / `streamElementsSync` for streaming repeating records (e.g. CAMT.053 `<Ntry>`, IBKR Flex `<CashTransaction>`) across arbitrary `string` or `Uint8Array` chunk boundaries.
- **Lossless AST & strict serializer (`iso-xml-codec/stringify`)** — `parse`, `stringify`, `stringifyObject`, and streaming `XmlWriter` with pretty-printing, deterministic attribute sorting, safe CDATA `]]>` splitting, and strict XML 1.0 character/name validation.
- **Compact zero-dep entities (`iso-xml-codec/entities`)** — XML 1.0 predefined entities + numeric character references (`escapeXml`, `escapeXmlAttr`, `unescapeXml`, `decodeXmlEntity`) tree-shakeable independently of the full WHATWG HTML5 named entity table (`escapeHtml`, `unescapeHtml`, `decodeHtmlEntity`).

## Install

```sh
pnpm add iso-xml-codec
```

## Subpath Exports

| Subpath                   | Contents                                                                                                                                                  |
| :------------------------ | :-------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `iso-xml-codec`           | `parse`, `parseObject`, `stringify`, `stringifyObject`, `XmlError`, option presets (`strictParseOptions`, `objectParseOptions`, `permissiveParseOptions`) |
| `iso-xml-codec/scanner`   | `XmlScanner`, `scanXml`, `pullXml`, `streamElements`, `streamElementsSync`                                                                                |
| `iso-xml-codec/stringify` | `stringify`, `stringifyObject`, `XmlWriter`                                                                                                               |
| `iso-xml-codec/entities`  | `escapeXml`, `escapeXmlAttr`, `unescapeXml`, `decodeXmlEntity`, `escapeHtml`, `unescapeHtml`, `decodeHtmlEntity`                                          |
| `iso-xml-codec/types`     | TypeScript type definitions                                                                                                                               |

## Usage

### Direct-to-Object Parsing (`parseObject`)

```js
import { objectParseOptions, parseObject } from 'iso-xml-codec'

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
import { streamElements } from 'iso-xml-codec/scanner'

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
import { parse, stringify, strictParseOptions } from 'iso-xml-codec'
import { XmlWriter } from 'iso-xml-codec/stringify'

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
import { escapeXml, unescapeXml, unescapeHtml } from 'iso-xml-codec/entities'

escapeXml('A & B < C') // 'A &amp; B &lt; C'
unescapeXml('Caf&#233; &#x20AC;') // 'Café €'
unescapeHtml('&copy; 2026 &mdash; &fjlig;') // '© 2026 — fj'
```

## Benchmarks

Measured on Node.js `v26.13.1` (Apple Silicon) via [`bench/bench.js`](./bench/bench.js); sizes are `esbuild --minify` + `gzip -9`.

### Large Document (CAMT.053, 12.4 MiB)

| Library                                |    Throughput |     Memory | Size (gzip) |  Deps |
| :------------------------------------- | ------------: | ---------: | ----------: | ----: |
| **`iso-xml-codec`** (`parseObject`)    | **154 MiB/s** |     30 MiB |      7.2 KB | **0** |
| **`iso-xml-codec`** (`streamElements`) |      94 MiB/s | **17 MiB** |      8.9 KB | **0** |
| `saxes` (SAX only)                     |     110 MiB/s |     22 MiB |      8.0 KB |     1 |
| `@rgrove/parse-xml` (+ toObject)       |      30 MiB/s |    227 MiB |  **4.7 KB** |     0 |
| `fast-xml-parser`                      |      20 MiB/s |    111 MiB |     21.3 KB |     6 |

### Formats & Serialization (MiB/s)

| Workload             | `iso-xml-codec` | `@rgrove` | `fast-xml-parser` | `xml2js` |
| :------------------- | --------------: | --------: | ----------------: | -------: |
| CAMT.053 (1.24 MiB)  |         **144** |        30 |                22 |       37 |
| RSS 2.0 (322 KiB)    |         **172** |        57 |                38 |       67 |
| Sitemap (541 KiB)    |         **127** |        39 |                27 |       44 |
| IBKR Flex (289 KiB)  |          **98** |        34 |                30 |       48 |
| SVG (337 KiB)        |          **83** |        28 |                21 |       33 |
| Stringify (CAMT.053) |         **104** |         — |                78 |       38 |

Tree-shaken subpaths range from `1.2 KB` (`iso-xml-codec/entities` XML-only) and `3.8 KB` (`iso-xml-codec/stringify`) to `10.0 KB` gzip (all root exports; the optional HTML5 table tree-shakes away unless imported).

Run locally:

```sh
node --expose-gc packages/iso-xml-codec/bench/bench.js
```

## License

MIT © [Hugo Dias](http://hugodias.me)
