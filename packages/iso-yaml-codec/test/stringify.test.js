import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  canonicalStringifyOptions,
  parse,
  parseAll,
  stringify,
  stringifyAll,
  YamlError,
  YamlTag,
} from '../src/index.js'

describe('YAML 1.2 stringify & stringifyAll', () => {
  it('round-trips ambiguous scalar strings safely under Core Schema', () => {
    const tricky = {
      empty: '',
      nullStr: 'null',
      tilde: '~',
      boolTrue: 'true',
      boolFalse: 'False',
      intStr: '42',
      hexStr: '0x10',
      octStr: '0o7',
      floatStr: '3.14',
      infStr: '.inf',
      nanStr: '.nan',
      colonSpace: 'a: b',
      hashComment: 'a # b',
      leadingDash: '- item',
      leadingSpace: ' padded',
      trailingSpace: 'padded ',
      docStart: '---',
      docEnd: '...',
      quotes: 'it\'s "quoted"',
      controls: 'line\twith\x00nul\r\nend',
    }

    const yaml = stringify(tricky)
    const roundTripped = parse(yaml)
    assert.deepEqual(roundTripped, tricky)
  })

  it('round-trips multiline strings including leading-space block literals', () => {
    const data = {
      clip: 'line 1\nline 2\n',
      strip: 'line 1\nline 2',
      keep: 'line 1\nline 2\n\n',
      leadingSpaces: '  indented first\nregular second\n',
      onlyNewline: '\n',
    }
    const yaml = stringify(data)
    assert.ok(
      yaml.includes('|2'),
      'Should emit explicit indent indicator for leading spaces'
    )
    assert.deepEqual(parse(yaml), data)
  })

  it('supports sortKeys, flowLevel, forceQuotes, and canonicalStringifyOptions', () => {
    const obj = { z: 1, a: [3, 2], m: { b: true, a: null } }
    const canonical = stringify(obj, canonicalStringifyOptions)
    assert.ok(canonical.indexOf('a:') < canonical.indexOf('m:'))
    assert.ok(canonical.indexOf('m:') < canonical.indexOf('z:'))
    assert.deepEqual(parse(canonical), obj)

    const flow = stringify(obj, { flowLevel: 0, trailingNewline: false })
    assert.equal(flow, '{z: 1, a: [3, 2], m: {b: true, a: null}}')
    assert.deepEqual(parse(flow), obj)

    const quoted = stringify(
      { a: 'hello' },
      { forceQuotes: true, defaultQuote: 'double' }
    )
    assert.equal(quoted, '"a": "hello"\n')
  })

  it('handles special numbers, BigInt, Map, YamlTag, and encodeTag', () => {
    const specials = stringify({
      nan: Number.NaN,
      posInf: Number.POSITIVE_INFINITY,
      negInf: Number.NEGATIVE_INFINITY,
      negZero: -0,
      big: 9007199254740993n,
    })
    const parsed = /** @type {any} */ (
      parse(specials, { intAsBigInt: 'overflow' })
    )
    assert.ok(Number.isNaN(parsed.nan))
    assert.equal(parsed.posInf, Number.POSITIVE_INFINITY)
    assert.equal(parsed.negInf, Number.NEGATIVE_INFINITY)
    assert.equal(Object.is(parsed.negZero, -0), true)
    assert.equal(parsed.big, 9007199254740993n)

    // Reject NaN/Infinity under canonicalStringifyOptions
    assert.throws(
      () => stringify(Number.NaN, canonicalStringifyOptions),
      (err) =>
        err instanceof YamlError && err.code === 'ERR_YAML_UNSUPPORTED_TYPE'
    )

    // Map with complex keys
    /** @type {Map<unknown, unknown>} */
    const map = new Map()
    map.set([1, 2], 'pair')
    map.set('k', 'v')
    const mapYaml = stringify(map)
    const parsedMap = /** @type {Map<unknown, unknown>} */ (
      parse(mapYaml, { useMaps: true })
    )
    assert.equal(parsedMap.get('k'), 'v')
    assert.deepEqual([...parsedMap.keys()][0], [1, 2])

    // YamlTag & encodeTag
    const tagged = stringify(new YamlTag('!custom', { x: 1 }))
    assert.ok(tagged.startsWith('!custom'))
    const withHook = stringify(
      { at: new Date('2026-12-28T00:00:00.000Z') },
      {
        encodeTag: (v) =>
          v instanceof Date
            ? { tag: '!date', value: v.toISOString() }
            : undefined,
      }
    )
    assert.ok(withHook.includes('!date'))
  })

  it('detects circular references and enforces maxDepth', () => {
    /** @type {any} */
    const cyclic = { a: 1 }
    cyclic.self = cyclic
    assert.throws(
      () => stringify(cyclic),
      (err) =>
        err instanceof YamlError && err.code === 'ERR_YAML_CIRCULAR_REFERENCE'
    )

    /** @type {any} */
    let deep = {}
    for (let i = 0; i < 20; i++) deep = { next: deep }
    assert.throws(
      () => stringify(deep, { maxDepth: 10 }),
      (err) => err instanceof YamlError && err.code === 'ERR_YAML_MAX_DEPTH'
    )
  })

  it('round-trips multi-document streams with stringifyAll', () => {
    const docs = [
      { kind: 'ConfigMap', data: { a: '1' } },
      [1, 2, 3],
      'scalar',
      null,
    ]
    const stream = stringifyAll(docs)
    assert.deepEqual(parseAll(stream), docs)
    assert.equal(stringifyAll([]), '')
  })
})
