import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  failsafeParseOptions,
  jsonParseOptions,
  parse,
  parseAll,
  permissiveParseOptions,
  strictParseOptions,
  YamlError,
  YamlTag,
} from '../src/index.js'

/**
 * @param {() => unknown} fn
 * @param {string} code
 */
function assertYamlError(fn, code) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof YamlError, `Expected YamlError, got ${err}`)
    assert.equal(err.code, code)
    return true
  })
}

describe('YAML 1.2 schemas, inputs, and tags', () => {
  it('implements YAML 1.2 Core Schema without YAML 1.1 quirks', () => {
    const doc = /** @type {any} */ (
      parse(`
null1: ~
null2: null
null3: Null
null4: NULL
null5:
boolTrue: [true, True, TRUE]
boolFalse: [false, False, FALSE]
notBool: [yes, no, on, off, y, n, YES, NO]
decInt: [0, -0, +42, -42, 010]
octInt: 0o10
hexInt: 0x1aF
notHex: +0x10
floats: [0.0, -0.0, .5, 1., 1.5e-2, +.inf, .Inf, -.INF, .nan, .NaN, .NAN]
dateAsString: 2026-12-28
sexagesimalAsString: 1:20:30
`)
    )
    assert.equal(doc.null1, null)
    assert.equal(doc.null2, null)
    assert.equal(doc.null3, null)
    assert.equal(doc.null4, null)
    assert.equal(doc.null5, null)
    assert.deepEqual(doc.boolTrue, [true, true, true])
    assert.deepEqual(doc.boolFalse, [false, false, false])
    assert.deepEqual(doc.notBool, [
      'yes',
      'no',
      'on',
      'off',
      'y',
      'n',
      'YES',
      'NO',
    ])
    assert.deepEqual(doc.decInt, [0, 0, 42, -42, 10])
    assert.equal(Object.is(doc.decInt[1], 0), true)
    assert.equal(doc.octInt, 8)
    assert.equal(doc.hexInt, 0x1af)
    assert.equal(doc.notHex, '+0x10')
    assert.equal(doc.floats[0], 0)
    assert.equal(Object.is(doc.floats[1], -0), true)
    assert.equal(doc.floats[2], 0.5)
    assert.equal(doc.floats[3], 1)
    assert.equal(doc.floats[4], 0.015)
    assert.equal(doc.floats[5], Number.POSITIVE_INFINITY)
    assert.equal(doc.floats[6], Number.POSITIVE_INFINITY)
    assert.equal(doc.floats[7], Number.NEGATIVE_INFINITY)
    assert.ok(Number.isNaN(doc.floats[8]))
    assert.ok(Number.isNaN(doc.floats[9]))
    assert.ok(Number.isNaN(doc.floats[10]))
    assert.equal(doc.dateAsString, '2026-12-28')
    assert.equal(doc.sexagesimalAsString, '1:20:30')
  })

  it('supports JSON Schema (YAML 1.2.2 §10.2)', () => {
    const doc = parse(
      '{"a": null, "b": true, "c": false, "d": -42, "e": 3.14}',
      jsonParseOptions
    )
    assert.deepEqual(doc, { a: null, b: true, c: false, d: -42, e: 3.14 })

    // Non-JSON plain scalars are rejected under JSON schema
    assertYamlError(
      () => parse('~', jsonParseOptions),
      'ERR_YAML_INVALID_SCALAR'
    )
    assertYamlError(
      () => parse('True', jsonParseOptions),
      'ERR_YAML_INVALID_SCALAR'
    )
    assertYamlError(
      () => parse('hello', jsonParseOptions),
      'ERR_YAML_INVALID_SCALAR'
    )
    assertYamlError(
      () => parse('010', jsonParseOptions),
      'ERR_YAML_INVALID_SCALAR'
    )
    assertYamlError(
      () => parse('.inf', jsonParseOptions),
      'ERR_YAML_INVALID_SCALAR'
    )
  })

  it('supports Failsafe Schema (YAML 1.2.2 §10.1)', () => {
    const doc = parse('a: true\nb: 42\nc: null\nd: ~', failsafeParseOptions)
    assert.deepEqual(doc, { a: 'true', b: '42', c: 'null', d: '~' })
  })

  it('supports intAsBigInt modes (false, overflow, true)', () => {
    const yaml = 'small: 42\nhuge: 9007199254740993\nhex: 0x20000000000001\n'
    const asNum = /** @type {any} */ (parse(yaml))
    assert.equal(typeof asNum.small, 'number')
    assert.equal(typeof asNum.huge, 'number')

    const onOverflow = /** @type {any} */ (
      parse(yaml, { intAsBigInt: 'overflow' })
    )
    assert.equal(onOverflow.small, 42)
    assert.equal(onOverflow.huge, 9007199254740993n)
    assert.equal(onOverflow.hex, 0x20000000000001n)

    const always = /** @type {any} */ (parse(yaml, { intAsBigInt: true }))
    assert.equal(always.small, 42n)
    assert.equal(always.huge, 9007199254740993n)
  })

  it('handles explicit standard tags, unknownTags modes, and custom tags', () => {
    assert.equal(parse('!!str 123'), '123')
    assert.equal(parse('! 123'), '123')
    assert.equal(parse('!!int "42"'), 42)
    assert.equal(parse('!!float "3.5"'), 3.5)
    assert.equal(parse('!!bool "true"'), true)
    assert.equal(parse('!!null ""'), null)

    // Strict default rejects unknown tags
    assertYamlError(
      () => parse('!custom foo', strictParseOptions),
      'ERR_YAML_INVALID_TAG'
    )

    // Preserve mode wraps in YamlTag
    const preserved = parse('!custom foo', { unknownTags: 'preserve' })
    assert.ok(preserved instanceof YamlTag)
    assert.equal(preserved.tag, '!custom')
    assert.equal(preserved.value, 'foo')

    // Ignore mode unwraps value
    assert.equal(parse('!custom 42', { unknownTags: 'ignore' }), 42)

    // Registered custom tag resolver
    const decoded = parse('secret: !upper hello', {
      tags: {
        '!upper': (val) => String(val).toUpperCase(),
      },
    })
    assert.deepEqual(decoded, { secret: 'HELLO' })
  })

  it('supports useMaps for non-string and complex keys', () => {
    const map = /** @type {Map<unknown, unknown>} */ (
      parse('1: one\ntrue: yes\n? [1, 2]\n: pair\n', {
        useMaps: true,
      })
    )
    assert.ok(map instanceof Map)
    assert.equal(map.get(1), 'one')
    assert.equal(map.get(true), 'yes')
    const keys = [...map.keys()]
    assert.deepEqual(keys[2], [1, 2])
    assert.equal(map.get(keys[2]), 'pair')
  })

  it('supports opt-in YAML 1.1 merge keys (<<) only when enabled', () => {
    const yaml = `
base: &base
  a: 1
  b: 2
child:
  <<: *base
  b: 99
  c: 3
`
    // Default: `<<` is treated as an ordinary string key in YAML 1.2
    const strict = /** @type {any} */ (parse(yaml))
    assert.equal(strict.child['<<'].a, 1)
    assert.equal(strict.child.a, undefined)

    // Opt-in mergeKeys: true
    const merged = /** @type {any} */ (parse(yaml, { mergeKeys: true }))
    assert.deepEqual(merged.child, { a: 1, b: 99, c: 3 })
    assert.deepEqual(
      /** @type {any} */ (parse(yaml, permissiveParseOptions)).child,
      {
        a: 1,
        b: 99,
        c: 3,
      }
    )
  })

  it('handles multi-document streams cleanly', () => {
    assert.equal(parse(''), null)
    assert.equal(parse('# just a comment\n'), null)
    assert.deepEqual(parseAll(''), [])
    assert.deepEqual(parseAll('---\na: 1\n...\n---\nb: 2\n'), [
      { a: 1 },
      { b: 2 },
    ])
    assertYamlError(
      () => parse('---\na: 1\n---\nb: 2\n'),
      'ERR_YAML_MULTIPLE_DOCUMENTS'
    )
  })

  it('accepts Uint8Array with UTF-8, UTF-8 BOM, UTF-16LE/BE BOM, and UTF-32 BOM', () => {
    const enc = new TextEncoder()
    assert.deepEqual(parse(enc.encode('a: 1\nb: café\n')), { a: 1, b: 'café' })

    // UTF-8 BOM
    const utf8Bom = new Uint8Array([
      0xef,
      0xbb,
      0xbf,
      ...enc.encode('ok: true'),
    ])
    assert.deepEqual(parse(utf8Bom), { ok: true })

    // UTF-16LE BOM for "a: 1"
    const utf16le = new Uint8Array([
      0xff, 0xfe, 0x61, 0x00, 0x3a, 0x00, 0x20, 0x00, 0x31, 0x00,
    ])
    assert.deepEqual(parse(utf16le), { a: 1 })

    // UTF-16BE BOM for "a: 1"
    const utf16be = new Uint8Array([
      0xfe, 0xff, 0x00, 0x61, 0x00, 0x3a, 0x00, 0x20, 0x00, 0x31,
    ])
    assert.deepEqual(parse(utf16be), { a: 1 })

    // UTF-32BE BOM for "a: 1"
    const utf32be = new Uint8Array([
      0x00, 0x00, 0xfe, 0xff, 0x00, 0x00, 0x00, 0x61, 0x00, 0x00, 0x00, 0x3a,
      0x00, 0x00, 0x00, 0x20, 0x00, 0x00, 0x00, 0x31,
    ])
    assert.deepEqual(parse(utf32be), { a: 1 })
  })
})
