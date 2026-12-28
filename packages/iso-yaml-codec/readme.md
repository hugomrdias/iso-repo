# iso-yaml-codec

Fast, strict, zero-dependency isomorphic YAML 1.2.2 codec and streaming multi-document scanner for Node.js, browsers, Deno, Bun, and Cloudflare Workers.

## Features

- **Fast single-pass direct-to-JS parser** — avoids intermediate CST/AST object allocations on `parse()` / `parseAll()`, zero regexes on scalar hot paths, zero runtime dependencies.
- **Iterative & safe by default** — explicit heap frame stack (immune to JS call-stack overflow), `maxDepth`, `maxBytes`, `maxDocuments`, O(1) transitive alias-expansion defense against Billion Laughs (`maxAliasCount`, `maxAliasDepth`), strict duplicate-key rejection, `__proto__` safety, and privacy-safe `YamlError` (never leaks document keys/values into error messages).
- **YAML 1.2.2 schemas** — Core Schema (default, no YAML 1.1 `yes`/`no`/`010` traps), JSON Schema, Failsafe Schema, plus opt-in custom `tags` and `<<` merge keys.
- **Isomorphic binary & streaming support** — native `string | Uint8Array` input with upfront `maxBytes` & strict UTF-8 decoding, plus incremental `YamlScanner` (`iso-yaml-codec/scanner`) for splitting multi-document YAML streams.
- **Tree-shakeable subpath exports** — import only the parser, stringifier, or scanner.

## Install

```sh
pnpm add iso-yaml-codec
```

## Subpath Exports

| Subpath                    | Contents                                                                                                                                                                                                    |
| :------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `iso-yaml-codec`           | `parse`, `parseAll`, `stringify`, `stringifyAll`, `YamlError`, `YamlTag`, presets (`strictParseOptions`, `jsonParseOptions`, `failsafeParseOptions`, `permissiveParseOptions`, `canonicalStringifyOptions`) |
| `iso-yaml-codec/parse`     | Parser-only entry (`parse`, `parseAll`, `YamlError`, `YamlTag`)                                                                                                                                             |
| `iso-yaml-codec/stringify` | Stringifier-only entry (`stringify`, `stringifyAll`, `YamlError`, `YamlTag`)                                                                                                                                |
| `iso-yaml-codec/scanner`   | Incremental multi-document stream scanner (`YamlScanner`, `scanDocumentEnd`)                                                                                                                                |
| `iso-yaml-codec/types`     | TypeScript type definitions                                                                                                                                                                                 |

## Usage

```js
import { parse, parseAll, stringify, stringifyAll } from 'iso-yaml-codec'

const config = parse('port: 8080\nenabled: true\n')
const yaml = stringify(config, { sortKeys: true })

// Multi-document streams (e.g. Kubernetes manifests)
const docs = parseAll('---\na: 1\n---\nb: 2\n')
const stream = stringifyAll(docs)
```

### Streaming Multi-Document Scanner

```js
import { parse } from 'iso-yaml-codec/parse'
import { YamlScanner } from 'iso-yaml-codec/scanner'

const scanner = new YamlScanner({ maxBytes: 1024 * 1024 })
for await (const chunk of byteStream) {
  for (const docText of scanner.update(chunk)) {
    handleManifest(parse(docText))
  }
}
for (const docText of scanner.finish()) {
  handleManifest(parse(docText))
}
```

## Benchmarks

Node.js v26.13.1 on Apple Silicon ([bench.js](./bench.js)); sizes are minified + gzipped (`bun build --minify --target=browser`), and `iso-yaml-codec` keeps all default security guards enabled.

### Overview — Parse Medium CI (9.7 KB)

| Library            |     Throughput |         Memory | Size (gzip) | Deps |
| :----------------- | -------------: | -------------: | ----------: | ---: |
| **iso-yaml-codec** | **154.6 MB/s** |     47.9 KB/op |     17.4 KB |    0 |
| lightning-yaml     |     143.7 MB/s |     50.3 KB/op |     12.4 KB |    0 |
| wasm-yaml\*        |     102.9 MB/s |     52.3 KB/op |     35.5 KB |    0 |
| tinyaml            |      98.8 MB/s | **39.5 KB/op** |  **7.9 KB** |    0 |

_\*`wasm-yaml` also allocates parser state in WASM linear memory outside the V8 JS heap._

### Workloads (Throughput)

| Workload                              | iso-yaml-codec | lightning-yaml |   tinyaml |      wasm-yaml |
| :------------------------------------ | -------------: | -------------: | --------: | -------------: |
| Parse: Small config (316 B)           | **100.0 MB/s** |      83.7 MB/s | 59.0 MB/s |      10.8 MB/s |
| Parse: Medium CI (9.7 KB)             | **154.6 MB/s** |     143.7 MB/s | 98.8 MB/s |     102.9 MB/s |
| Parse: Large OpenAPI (195 KB)         |     138.4 MB/s |     110.5 MB/s | 89.3 MB/s | **140.3 MB/s** |
| ParseAll: K8s stream (50 docs, 41 KB) | **124.1 MB/s** |     103.7 MB/s |         — |      97.2 MB/s |
| Stringify: Medium CI (9.7 KB)         |     140.3 MB/s | **150.4 MB/s** |         — |      71.5 MB/s |
| Stringify: Large OpenAPI (195 KB)     | **116.0 MB/s** |     113.6 MB/s |         — |      53.2 MB/s |

- **Bun 1.5.0**: `113.5–221.9 MB/s` across workloads — `1.5–3.3×` faster than native Zig `Bun.YAML` on Medium CI, Large OpenAPI, K8s multi-doc, Flow JSON, and Stringify.
- **Tree-shaken subpaths**: `iso-yaml-codec/parse` (`14.5 KB`), `iso-yaml-codec/stringify` (`4.6 KB`), and `iso-yaml-codec/scanner` (`2.4 KB`) gzipped.

Run locally:

```sh
node packages/iso-yaml-codec/bench.js
```

## License

MIT © [Hugo Dias](http://hugodias.me)
