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
    assertYamlError(() => parse(bomb), 'ERR_YAML_MAX_ALIASES')
    assert.ok(performance.now() - start < 50, 'Should reject bomb immediately')
  })

  it('defeats flat alias flood and deep alias chains', () => {
    const flatFlood = `a: &a "hello"\nb: [${Array(105).fill('*a').join(', ')}]\n`
    assertYamlError(() => parse(flatFlood), 'ERR_YAML_MAX_ALIASES')

    // Deep non-branching alias chain exceeding maxAliasDepth (16)
    const lines = ['a0: &a0 [1]']
    for (let i = 1; i <= 20; i++) {
      lines.push(`a${i}: &a${i} [*a${i - 1}]`)
    }
    assertYamlError(
      () => parse(lines.join('\n'), { maxAliasCount: 100_000 }),
      'ERR_YAML_MAX_ALIASES'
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
    assertYamlError(
      () => parse(mergeBomb, { mergeKeys: true }),
      'ERR_YAML_MAX_ALIASES'
    )
  })

  it('rejects circular self-referential aliases', () => {
    assertYamlError(() => parse('&a [*a]'), 'ERR_YAML_CIRCULAR_ALIAS')
    assertYamlError(() => parse('&a { self: *a }'), 'ERR_YAML_CIRCULAR_ALIAS')
    assertYamlError(() => parse('*missing'), 'ERR_YAML_UNDEFINED_ALIAS')
  })

  it('enforces maxDepth and parses deep nesting iteratively without stack overflow', () => {
    const deep200 = '['.repeat(200) + ']'.repeat(200)
    assertYamlError(() => parse(deep200), 'ERR_YAML_MAX_DEPTH')

    // Raising maxDepth to 3000 must succeed without JS RangeError!
    const deep2500 = '['.repeat(2500) + ']'.repeat(2500)
    const parsed = parse(deep2500, { maxDepth: 3000 })
    assert.ok(Array.isArray(parsed))
  })

  it('enforces maxBytes upfront for both string and Uint8Array', () => {
    assertYamlError(
      () => parse('a: 1234567890', { maxBytes: 5 }),
      'ERR_YAML_MAX_BYTES'
    )
    const bytes = new TextEncoder().encode('a: 1234567890')
    assertYamlError(() => parse(bytes, { maxBytes: 5 }), 'ERR_YAML_MAX_BYTES')
    // Multi-byte UTF-8: 4 chars = 12 bytes
    assertYamlError(
      () => parse('🎉🎉🎉🎉', { maxBytes: 10 }),
      'ERR_YAML_MAX_BYTES'
    )
  })

  it('enforces maxDocuments in parseAll', () => {
    const stream = Array.from({ length: 10 }, (_, i) => `---\n${i}\n`).join('')
    assertYamlError(
      () => parseAll(stream, { maxDocuments: 5 }),
      'ERR_YAML_MAX_DOCUMENTS'
    )
  })

  it('rejects duplicate keys strictly by default', () => {
    assertYamlError(() => parse('a: 1\na: 2\n'), 'ERR_YAML_DUPLICATE_KEY')
    assertYamlError(() => parse('{ a: 1, a: 2 }'), 'ERR_YAML_DUPLICATE_KEY')
    // Coerced string key collision in plain object mode: 1 and "1"
    assertYamlError(() => parse('1: a\n"1": b\n'), 'ERR_YAML_DUPLICATE_KEY')
    // Allowed with useMaps: true (distinct typed keys 1 vs "1")
    const map = /** @type {Map<unknown, unknown>} */ (
      parse('1: a\n"1": b\n', { useMaps: true })
    )
    assert.equal(map.get(1), 'a')
    assert.equal(map.get('1'), 'b')
    // Still rejects exact duplicate in Map mode
    assertYamlError(
      () => parse('1: a\n1: b\n', { useMaps: true }),
      'ERR_YAML_DUPLICATE_KEY'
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
    assertYamlError(() => parse('? [1, 2]\n: val\n'), 'ERR_YAML_COMPLEX_KEY')
  })

  it('never leaks untrusted document values or keys in YamlError messages', () => {
    const secret = 'SUPER_SECRET_TOKEN_9f8a7b6c'
    const dupErr = assertYamlError(
      () => parse(`${secret}: 1\n${secret}: 2\n`),
      'ERR_YAML_DUPLICATE_KEY'
    )
    assert.equal(dupErr.message.includes(secret), false)
    assert.equal(dupErr.line, 2)
    assert.equal(dupErr.column, 1)
    assert.ok(dupErr.offset > 0)

    const escErr = assertYamlError(
      () => parse(`key: "${secret}\\z"`),
      'ERR_YAML_INVALID_ESCAPE'
    )
    assert.equal(escErr.message.includes(secret), false)
    assert.equal(escErr.line, 1)

    const tagErr = assertYamlError(
      () => parse(`!${secret} value`),
      'ERR_YAML_INVALID_TAG'
    )
    assert.equal(tagErr.message.includes(secret), false)

    const aliasErr = assertYamlError(
      () => parse(`*${secret}`),
      'ERR_YAML_UNDEFINED_ALIAS'
    )
    assert.equal(aliasErr.message.includes(secret), false)
  })

  it('rejects duplicate keys and prevents __proto__ mutation across fast-path key prediction misses', () => {
    // First-key miss on record 2 must never mutate keysByDepth in place
    assertYamlError(
      () => parse('- a: 1\n- b: 1\n  a: 2\n- a: 1\n  b: 2\n  a: 3\n'),
      'ERR_YAML_DUPLICATE_KEY'
    )
    assertYamlError(
      () => parse('[{a: 1}, {b: 1, a: 2}, {a: 1, b: 2, a: 3}]'),
      'ERR_YAML_DUPLICATE_KEY'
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
    assertYamlError(() => parse('- a: 1\n  a: 2\n'), 'ERR_YAML_DUPLICATE_KEY')
  })

  it('rejects invalid UTF-8 and disallowed control characters', () => {
    const badUtf8 = new Uint8Array([0x61, 0x3a, 0x20, 0xff, 0xfe])
    assertYamlError(() => parse(badUtf8), 'ERR_YAML_INVALID_UTF8')
    assertYamlError(
      () => parse('a: "bad\x00nul"'),
      'ERR_YAML_INVALID_CHARACTER'
    )
    assertYamlError(() => parse('a: \x07bell'), 'ERR_YAML_INVALID_CHARACTER')
  })

  it('supports YamlError.is() across instances, symbol-marked objects, and non-errors', () => {
    const err = new YamlError('ERR_YAML_SYNTAX', 'Unexpected token', {
      line: 2,
      column: 4,
      offset: 12,
    })
    assert.equal(YamlError.is(err), true)
    assert.equal(err.name, 'YamlError')
    assert.equal(err.code, 'ERR_YAML_SYNTAX')
    assert.equal(err.line, 2)
    assert.equal(err.column, 4)
    assert.equal(err.offset, 12)
    assert.equal(err.message, 'Unexpected token (line 2, column 4)')
    assert.equal(Object.hasOwn(err, 'cause'), false)

    const noLoc = new YamlError('ERR_YAML_UNSUPPORTED_TYPE', 'Bad value')
    assert.equal(noLoc.line, 0)
    assert.equal(noLoc.column, 0)
    assert.equal(noLoc.offset, -1)
    assert.equal(noLoc.message, 'Bad value')

    // Cross-realm / dual-package symbol marker
    const crossRealm = Object.assign(new Error('cross-realm'), {
      [Symbol.for('iso-repo/yaml-error')]: true,
      code: 'ERR_YAML_SYNTAX',
    })
    assert.equal(YamlError.is(crossRealm), true)
    assert.equal(
      Object.getOwnPropertyDescriptor(
        YamlError.prototype,
        Symbol.for('iso-repo/yaml-error')
      )?.enumerable,
      false
    )

    // Non-YamlError values
    assert.equal(YamlError.is(new Error('plain')), false)
    assert.equal(YamlError.is({ code: 'ERR_YAML_SYNTAX' }), false)
    assert.equal(YamlError.is(null), false)
    assert.equal(YamlError.is(undefined), false)
    assert.equal(YamlError.is('ERR_YAML_SYNTAX'), false)
    assert.equal(YamlError.is(42), false)
  })

  it('forwards cause on YamlError only when provided', () => {
    const rootCause = new TypeError('decode failed')
    const withCause = new YamlError('ERR_YAML_INVALID_UTF8', 'Bad UTF-8', {
      line: 1,
      column: 1,
      offset: 0,
      cause: rootCause,
    })
    assert.equal(withCause.cause, rootCause)

    const withoutCause = new YamlError('ERR_YAML_INVALID_UTF8', 'Bad UTF-8', {
      line: 1,
      column: 1,
      offset: 0,
    })
    assert.equal(Object.hasOwn(withoutCause, 'cause'), false)
    assert.equal(withoutCause.cause, undefined)

    // Real UTF-8 decode failure forwards the underlying TypeError cause
    assert.throws(
      () => parse(new Uint8Array([0x61, 0x3a, 0x20, 0xff, 0xfe])),
      (err) => {
        assert.ok(YamlError.is(err))
        assert.equal(err.code, 'ERR_YAML_INVALID_UTF8')
        assert.ok(err.cause instanceof Error)
        return true
      }
    )
  })
})
