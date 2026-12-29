import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { parse, parseAll } from '../src/parse.js'
import { scanDocumentEnd, YamlError, YamlScanner } from '../src/scanner.js'

describe('YamlScanner and scanDocumentEnd', () => {
  it('splits multi-document streams across arbitrary byte boundaries', () => {
    const stream = [
      '---',
      'kind: Namespace',
      'metadata:',
      '  name: demo',
      '---',
      'kind: ConfigMap',
      'data:',
      '  readme: |',
      '    # Header',
      '    ---',
      '    not a document split',
      '...',
      '%YAML 1.2',
      '---',
      'final: true',
    ].join('\n')

    const bytes = new TextEncoder().encode(stream)
    // Feed 1 byte at a time to stress chunk boundaries and CRLF/UTF-8 handling
    const scanner = new YamlScanner()
    /** @type {string[]} */
    const docs = []
    for (let i = 0; i < bytes.length; i++) {
      docs.push(...scanner.update(bytes.subarray(i, i + 1)))
    }
    docs.push(...scanner.finish())

    assert.equal(docs.length, 3)
    assert.equal(scanner.documentCount, 3)
    const parsed = docs.map((d) => parse(d))
    assert.deepEqual(parsed, [
      { kind: 'Namespace', metadata: { name: 'demo' } },
      {
        kind: 'ConfigMap',
        data: { readme: '# Header\n---\nnot a document split\n' },
      },
      { final: true },
    ])
  })

  it('handles CRLF split across chunk boundaries and multi-byte UTF-8', () => {
    const scanner = new YamlScanner()
    const chunks = ['a: 1\r', '\n---\r', '\nb: "🎉"\r\n']
    /** @type {string[]} */
    const docs = []
    for (const c of chunks) docs.push(...scanner.update(c))
    docs.push(...scanner.finish())
    assert.deepEqual(
      docs.map((d) => parse(d)),
      [{ a: 1 }, { b: '🎉' }]
    )
  })

  it('enforces maxBytes, maxDocuments, and maxDepth incrementally', () => {
    const byteScanner = new YamlScanner({ maxBytes: 16 })
    assert.throws(
      () => byteScanner.update('a: this document is definitely too large\n'),
      (err) => err instanceof YamlError && err.code === 'ERR_YAML_MAX_BYTES'
    )

    const docScanner = new YamlScanner({ maxDocuments: 2 })
    assert.throws(
      () => {
        docScanner.update('---\n1\n---\n2\n---\n3\n')
        docScanner.finish()
      },
      (err) => err instanceof YamlError && err.code === 'ERR_YAML_MAX_DOCUMENTS'
    )

    const depthScanner = new YamlScanner({ maxDepth: 4 })
    assert.throws(
      () => depthScanner.update('[[[[[1]]]]]\n'),
      (err) => err instanceof YamlError && err.code === 'ERR_YAML_MAX_DEPTH'
    )
  })

  it('scans document boundaries synchronously with scanDocumentEnd', () => {
    const text = '---\na: 1\n---\nb: 2\n...\nc: 3\n'
    const end1 = scanDocumentEnd(text, 0)
    assert.deepEqual(parse(text.slice(0, end1)), { a: 1 })
    const end2 = scanDocumentEnd(text, end1)
    assert.deepEqual(parse(text.slice(end1, end2)), { b: 2 })
    const end3 = scanDocumentEnd(text, end2)
    assert.deepEqual(parse(text.slice(end2, end3)), { c: 3 })
    assert.equal(end3, text.length)

    // Same on Uint8Array
    const bytes = new TextEncoder().encode(text)
    const bEnd1 = scanDocumentEnd(bytes, 0)
    assert.deepEqual(parse(bytes.subarray(0, bEnd1)), { a: 1 })
    const bEnd2 = scanDocumentEnd(bytes, bEnd1)
    assert.deepEqual(parse(bytes.subarray(bEnd1, bEnd2)), { b: 2 })
  })

  it('matches parseAll boundaries for apostrophes, brackets, multiline quotes, and block scalars', () => {
    const streams = [
      "a: don't\n---\nb: 1\n",
      "a: |\n  it's [\n---\nb: 1\n",
      "a: rock 'n roll\n---\nb: 1\n",
      'a: foo [bar\n---\nb: 1\n',
      'a: "x\n  # y"\n---\nb: 1\n',
    ]

    for (const stream of streams) {
      const expected = parseAll(stream)
      assert.equal(expected.length, 2)

      // YamlScanner (string & Uint8Array)
      const s1 = new YamlScanner()
      const docs1 = [...s1.update(stream), ...s1.finish()].map((d) => parse(d))
      assert.deepEqual(docs1, expected)

      const s2 = new YamlScanner()
      const bytes = new TextEncoder().encode(stream)
      const docs2 = [...s2.update(bytes), ...s2.finish()].map((d) => parse(d))
      assert.deepEqual(docs2, expected)

      // scanDocumentEnd (string & Uint8Array)
      const end1 = scanDocumentEnd(stream, 0)
      assert.ok(
        end1 < stream.length,
        `Expected split before EOF for: ${stream}`
      )
      assert.deepEqual(parse(stream.slice(0, end1)), expected[0])
      assert.deepEqual(parse(stream.slice(end1)), expected[1])

      const bEnd1 = scanDocumentEnd(bytes, 0)
      assert.ok(bEnd1 < bytes.byteLength)
      assert.deepEqual(parse(bytes.subarray(0, bEnd1)), expected[0])
      assert.deepEqual(parse(bytes.subarray(bEnd1)), expected[1])
    }
  })
})
