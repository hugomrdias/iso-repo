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
| `iso-xml` `parseObject` (`Uint8Array` + `maxBytes` + UTF-8 + XXE) |  **82.0** |          **150.8** |     **29.2** |
| `iso-xml` `parseObject` (`string`)                                |  **92.2** |          **134.2** |     **29.2** |
| `iso-xml` `parse` (DOM)                                           |     123.6 |              100.1 |        149.8 |
| `iso-xml` `streamElementsSync` (64 KiB chunks)                    |     172.4 |               71.7 |         29.0 |
| `saxes` (SAX only)                                                |     112.2 |              110.2 |         21.6 |
| `@rgrove/parse-xml` (DOM only)                                    |     278.1 |               44.5 |        207.6 |
| `@rgrove/parse-xml` + toObject                                    |     414.4 |               29.8 |        244.8 |
| `fast-xml-parser`                                                 |     610.5 |               20.3 |        121.5 |

### Medium Payloads (Throughput in MiB/s)

| Implementation                 | CAMT.053 (1k entries, 1.24 MiB) | IBKR Flex (1k rows, 289 KiB) | Entity-heavy (2k items, 309 KiB) |
| :----------------------------- | ------------------------------: | ---------------------------: | -------------------------------: |
| `iso-xml` `parse` (DOM)        |                       **177.8** |                    **164.3** |                        **130.6** |
| `iso-xml` `parseObject`        |                       **146.4** |                    **103.8** |                         **93.5** |
| `iso-xml` `scanXml` (SAX)      |                           124.9 |                         81.7 |                             86.7 |
| `saxes` (SAX only)             |                           134.6 |                        110.3 |                             88.6 |
| `@rgrove/parse-xml` (DOM only) |                            59.1 |                         57.3 |                             44.0 |
| `@rgrove/parse-xml` + toObject |                            32.0 |                         36.2 |                             35.0 |
| `xml2js`                       |                            37.3 |                         53.4 |                             54.9 |
| `fast-xml-parser`              |                            22.0 |                         31.6 |                             31.8 |

### Serialization (1,000 CAMT.053 entries, 1.24 MiB)

| Implementation                 | Mean (ms) | Throughput (MiB/s) |
| :----------------------------- | --------: | -----------------: |
| `iso-xml` `stringify` (AST)    | **11.54** |          **107.2** |
| `fast-xml-parser` `XMLBuilder` |     16.46 |               75.1 |
| `iso-xml` `stringifyObject`    |     19.79 |               62.5 |
| `xml2js` `Builder`             |     32.45 |               38.1 |

Run locally:

```sh
node --expose-gc packages/iso-xml/bench/bench.js
```

## License

MIT © [Hugo Dias](http://hugodias.me)
