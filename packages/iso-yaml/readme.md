# iso-yaml

Fast, strict, zero-dependency isomorphic YAML 1.2.2 codec and streaming multi-document scanner for Node.js, browsers, Deno, Bun, and Cloudflare Workers.

## Features

- **Fast single-pass direct-to-JS parser** — avoids intermediate CST/AST object allocations on `parse()` / `parseAll()`, zero regexes on scalar hot paths, zero runtime dependencies.
- **Iterative & safe by default** — explicit heap frame stack (immune to JS call-stack overflow), `maxDepth`, `maxBytes`, `maxDocuments`, O(1) transitive alias-expansion defense against Billion Laughs (`maxAliasCount`, `maxAliasDepth`), strict duplicate-key rejection, `__proto__` safety, and privacy-safe `YamlError` (never leaks document keys/values into error messages).
- **YAML 1.2.2 schemas** — Core Schema (default, no YAML 1.1 `yes`/`no`/`010` traps), JSON Schema, Failsafe Schema, plus opt-in custom `tags` and `<<` merge keys.
- **Isomorphic binary & streaming support** — native `string | Uint8Array` input with upfront `maxBytes` & strict UTF-8 decoding, plus incremental `YamlScanner` (`iso-yaml/scanner`) for splitting multi-document YAML streams.
- **Tree-shakeable subpath exports** — import only the parser, stringifier, or scanner.

## Install

```sh
pnpm add iso-yaml
```

## Subpath Exports

| Subpath              | Contents                                                                                                                                                                                                    |
| :------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `iso-yaml`           | `parse`, `parseAll`, `stringify`, `stringifyAll`, `YamlError`, `YamlTag`, presets (`strictParseOptions`, `jsonParseOptions`, `failsafeParseOptions`, `permissiveParseOptions`, `canonicalStringifyOptions`) |
| `iso-yaml/parse`     | Parser-only entry (`parse`, `parseAll`, `YamlError`, `YamlTag`)                                                                                                                                             |
| `iso-yaml/stringify` | Stringifier-only entry (`stringify`, `stringifyAll`, `YamlError`, `YamlTag`)                                                                                                                                |
| `iso-yaml/scanner`   | Incremental multi-document stream scanner (`YamlScanner`, `scanDocumentEnd`)                                                                                                                                |
| `iso-yaml/types`     | TypeScript type definitions                                                                                                                                                                                 |

## Usage

```js
import { parse, parseAll, stringify, stringifyAll } from 'iso-yaml'

const config = parse('port: 8080\nenabled: true\n')
const yaml = stringify(config, { sortKeys: true })

// Multi-document streams (e.g. Kubernetes manifests)
const docs = parseAll('---\na: 1\n---\nb: 2\n')
const stream = stringifyAll(docs)
```

### Streaming Multi-Document Scanner

```js
import { parse } from 'iso-yaml/parse'
import { YamlScanner } from 'iso-yaml/scanner'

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

## License

MIT © [Hugo Dias](http://hugodias.me)
