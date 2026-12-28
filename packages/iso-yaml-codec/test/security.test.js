import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { parse, parseAll, YamlError } from '../src/index.js'

/**
 * @param {() => unknown} fn
 * @param {string} code
 * @returns {YamlError}
 */
function assertYamlError(fn, code) {
  /** @type {YamlError | undefined} */
  let caught
  assert.throws(fn, (err) => {
    assert.ok(err instanceof YamlError, `Expected YamlError, got ${err}`)
    assert.equal(err.code, code)
    caught = err
    return true
  })
  return /** @type {YamlError} */ (caught)
}

describe('YAML security invariants', () => {
  it('defeats Billion Laughs exponential alias bombs in O(1)', () => {
    const bomb = [
      'a: &a [x, x]',
      'b: &b [*a, *a]',
      'c: &c [*b, *b]',
      'd: &d [*c, *c]',
      'e: &e [*d, *d]',
      'f: &f [*e, *e]',
      'g: &g [*f, *f]',
      'h: &h [*g, *g]',
      'i: &i [*h, *h]',
      'j: &j [*i, *i]',
      'k: [*j, *j]',
    ].join('\n')

    const start = performance.now()
    assertYamlError(() => parse(bomb), 'max-aliases')
    assert.ok(performance.now() - start < 50, 'Should reject bomb immediately')
  })

  it('defeats flat alias flood and deep alias chains', () => {
    const flatFlood = `a: &a "hello"\nb: [${Array(105).fill('*a').join(', ')}]\n`
    assertYamlError(() => parse(flatFlood), 'max-aliases')

    // Deep non-branching alias chain exceeding maxAliasDepth (16)
    const lines = ['a0: &a0 [1]']
    for (let i = 1; i <= 20; i++) {
      lines.push(`a${i}: &a${i} [*a${i - 1}]`)
    }
    assertYamlError(
      () => parse(lines.join('\n'), { maxAliasCount: 100_000 }),
      'max-aliases'
    )
  })

  it('defeats merge-key (<<) Billion Laughs bombs when mergeKeys is enabled', () => {
    const mergeBomb = [
      'a: &a { k1: 1, k2: 2 }',
      'b: &b { <<: *a, x: [*a, *a] }',
      'c: &c { <<: *b, x: [*b, *b] }',
      'd: &d { <<: *c, x: [*c, *c] }',
      'e: &e { <<: *d, x: [*d, *d] }',
      'f: &f { <<: *e, x: [*e, *e] }',
      'g: { <<: *f, x: [*f, *f] }',
    ].join('\n')
    assertYamlError(() => parse(mergeBomb, { mergeKeys: true }), 'max-aliases')
  })

  it('rejects circular self-referential aliases', () => {
    assertYamlError(() => parse('&a [*a]'), 'circular-alias')
    assertYamlError(() => parse('&a { self: *a }'), 'circular-alias')
    assertYamlError(() => parse('*missing'), 'undefined-alias')
  })

  it('enforces maxDepth and parses deep nesting iteratively without stack overflow', () => {
    const deep200 = '['.repeat(200) + ']'.repeat(200)
    assertYamlError(() => parse(deep200), 'max-depth')

    // Raising maxDepth to 3000 must succeed without JS RangeError!
    const deep2500 = '['.repeat(2500) + ']'.repeat(2500)
    const parsed = parse(deep2500, { maxDepth: 3000 })
    assert.ok(Array.isArray(parsed))
  })

  it('enforces maxBytes upfront for both string and Uint8Array', () => {
    assertYamlError(() => parse('a: 1234567890', { maxBytes: 5 }), 'max-bytes')
    const bytes = new TextEncoder().encode('a: 1234567890')
    assertYamlError(() => parse(bytes, { maxBytes: 5 }), 'max-bytes')
    // Multi-byte UTF-8: 4 chars = 12 bytes
    assertYamlError(() => parse('🎉🎉🎉🎉', { maxBytes: 10 }), 'max-bytes')
  })

  it('enforces maxDocuments in parseAll', () => {
    const stream = Array.from({ length: 10 }, (_, i) => `---\n${i}\n`).join('')
    assertYamlError(
      () => parseAll(stream, { maxDocuments: 5 }),
      'max-documents'
    )
  })

  it('rejects duplicate keys strictly by default', () => {
    assertYamlError(() => parse('a: 1\na: 2\n'), 'duplicate-key')
    assertYamlError(() => parse('{ a: 1, a: 2 }'), 'duplicate-key')
    // Coerced string key collision in plain object mode: 1 and "1"
    assertYamlError(() => parse('1: a\n"1": b\n'), 'duplicate-key')
    // Allowed with useMaps: true (distinct typed keys 1 vs "1")
    const map = /** @type {Map<unknown, unknown>} */ (
      parse('1: a\n"1": b\n', { useMaps: true })
    )
    assert.equal(map.get(1), 'a')
    assert.equal(map.get('1'), 'b')
    // Still rejects exact duplicate in Map mode
    assertYamlError(
      () => parse('1: a\n1: b\n', { useMaps: true }),
      'duplicate-key'
    )
  })

  it('prevents prototype pollution via __proto__, constructor, and prototype', () => {
    const obj = /** @type {any} */ (
      parse('__proto__: { polluted: true }\nconstructor: 1\nprototype: 2\n')
    )
    assert.equal(Object.hasOwn(obj, '__proto__'), true)
    assert.equal(Object.getPrototypeOf(obj), Object.prototype)
    assert.equal(/** @type {any} */ ({}).polluted, undefined)
    assert.deepEqual(Object.getOwnPropertyDescriptor(obj, '__proto__')?.value, {
      polluted: true,
    })
    assert.equal(obj.constructor, 1)
    assert.equal(obj.prototype, 2)

    const nullProto = /** @type {any} */ (
      parse('a: 1\n__proto__: 2\n', { nullPrototype: true })
    )
    assert.equal(Object.getPrototypeOf(nullProto), null)
    assert.equal(nullProto.a, 1)
    assert.equal(
      Object.getOwnPropertyDescriptor(nullProto, '__proto__')?.value,
      2
    )
  })

  it('rejects complex keys in plain object mode to prevent [object Object] collisions', () => {
    assertYamlError(() => parse('? [1, 2]\n: val\n'), 'complex-key')
  })

  it('never leaks untrusted document values or keys in YamlError messages', () => {
    const secret = 'SUPER_SECRET_TOKEN_9f8a7b6c'
    const dupErr = assertYamlError(
      () => parse(`${secret}: 1\n${secret}: 2\n`),
      'duplicate-key'
    )
    assert.equal(dupErr.message.includes(secret), false)
    assert.equal(dupErr.line, 2)
    assert.equal(dupErr.column, 1)
    assert.ok(dupErr.offset > 0)

    const escErr = assertYamlError(
      () => parse(`key: "${secret}\\z"`),
      'invalid-escape'
    )
    assert.equal(escErr.message.includes(secret), false)
    assert.equal(escErr.line, 1)

    const tagErr = assertYamlError(
      () => parse(`!${secret} value`),
      'invalid-tag'
    )
    assert.equal(tagErr.message.includes(secret), false)

    const aliasErr = assertYamlError(
      () => parse(`*${secret}`),
      'undefined-alias'
    )
    assert.equal(aliasErr.message.includes(secret), false)
  })

  it('rejects duplicate keys and prevents __proto__ mutation across fast-path key prediction misses', () => {
    // First-key miss on record 2 must never mutate keysByDepth in place
    assertYamlError(
      () => parse('- a: 1\n- b: 1\n  a: 2\n- a: 1\n  b: 2\n  a: 3\n'),
      'duplicate-key'
    )
    assertYamlError(
      () => parse('[{a: 1}, {b: 1, a: 2}, {a: 1, b: 2, a: 3}]'),
      'duplicate-key'
    )

    // First-key __proto__ on record 2 must never poison predicted keys for record 3
    const blockRes = /** @type {any[]} */ (
      parse(
        '- a: 1\n- __proto__: {x: 1}\n- a: 1\n  __proto__: {isAdmin: true}\n'
      )
    )
    assert.equal(Object.getPrototypeOf(blockRes[2]), Object.prototype)
    assert.equal(blockRes[2].isAdmin, undefined)
    assert.equal(Object.hasOwn(blockRes[2], '__proto__'), true)
    assert.deepEqual(
      Object.getOwnPropertyDescriptor(blockRes[2], '__proto__')?.value,
      { isAdmin: true }
    )

    const flowRes = /** @type {any[]} */ (
      parse(
        '[{"a": 1}, {"__proto__": {"x": 1}}, {"a": 1, "__proto__": {"isAdmin": true}}]'
      )
    )
    assert.equal(Object.getPrototypeOf(flowRes[2]), Object.prototype)
    assert.equal(flowRes[2].isAdmin, undefined)
    assert.equal(Object.hasOwn(flowRes[2], '__proto__'), true)

    // Permissive parse with duplicates must never poison subsequent strict parse
    const perm = parse('- a: 1\n  a: 2\n- a: 1\n  a: 3\n', {
      rejectDuplicateKeys: false,
    })
    assert.deepEqual(perm, [{ a: 2 }, { a: 3 }])
    assertYamlError(() => parse('- a: 1\n  a: 2\n'), 'duplicate-key')
  })

  it('rejects invalid UTF-8 and disallowed control characters', () => {
    const badUtf8 = new Uint8Array([0x61, 0x3a, 0x20, 0xff, 0xfe])
    assertYamlError(() => parse(badUtf8), 'invalid-utf8')
    assertYamlError(() => parse('a: "bad\x00nul"'), 'invalid-character')
    assertYamlError(() => parse('a: \x07bell'), 'invalid-character')
  })
})
