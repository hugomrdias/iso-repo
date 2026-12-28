import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { parse, parseObject, XmlError } from '../src/index.js'
import { scanXml, streamElementsSync, XmlScanner } from '../src/scanner.js'

/**
 * @param {() => unknown} fn
 * @param {string} code
 */
function assertErrorCode(fn, code) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof XmlError, `Expected XmlError, got ${err}`)
    assert.equal(err.code, code)
    return true
  })
}

describe('XML security invariants & DoS bounds', () => {
  it('rejects XXE / DOCTYPE / ENTITY across all parsers without false positives in comments/CDATA', () => {
    const xxe =
      '<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><r>&xxe;</r>'
    assertErrorCode(() => parse(xxe), 'doctype-disallowed')
    assertErrorCode(() => parseObject(xxe), 'doctype-disallowed')
    assertErrorCode(() => scanXml(xxe, {}), 'doctype-disallowed')
    assertErrorCode(
      () => [...streamElementsSync(xxe, { match: 'r' })],
      'doctype-disallowed'
    )

    // Standalone <!ENTITY> rejected too
    assertErrorCode(() => parse('<!ENTITY a "b"><r/>'), 'doctype-disallowed')

    // NOT a false positive when '<!DOCTYPE' or '<!ENTITY' appears in comments, CDATA, or text attributes!
    const benign =
      '<!-- <!DOCTYPE benign> --><r note="&lt;!DOCTYPE ok&gt;"><![CDATA[<!DOCTYPE x><!ENTITY y>]]></r>'
    assert.equal(parse(benign).root.name, 'r')
    assert.equal(
      /** @type {any} */ (parseObject(benign).r)['#text'],
      '<!DOCTYPE x><!ENTITY y>'
    )
  })

  it('skips DOCTYPE safely when allowDoctype: true without expanding DTD entities', () => {
    const withDtd =
      '<!DOCTYPE root [ <!ENTITY lol "lololol"> <!-- ] > --> ]><root>ok</root>'
    assert.deepEqual(parseObject(withDtd, { allowDoctype: true }), {
      root: 'ok',
    })
    // DTD entity is NOT defined or expanded
    const withRef = '<!DOCTYPE root [ <!ENTITY lol "lol"> ]><root>&lol;</root>'
    assertErrorCode(
      () => parseObject(withRef, { allowDoctype: true }),
      'unknown-entity'
    )
  })

  it('never leaks private document content or unknown entity names in XmlError messages', () => {
    assert.throws(
      () => parseObject('<a>\n<Iban>PT50-SECRET-IBAN</Ibam></a>'),
      (err) => {
        assert.ok(err instanceof XmlError)
        assert.equal(err.code, 'mismatched-tag')
        assert.equal(err.line, 2)
        assert.ok(err.column >= 1)
        assert.ok(!err.message.includes('PT50'))
        assert.ok(!err.message.includes('Iban'))
        assert.ok(!err.message.includes('Ibam'))
        return true
      }
    )

    assert.throws(
      () => parseObject('<a>Secret&PrivatePartner;</a>'),
      (err) => {
        assert.ok(err instanceof XmlError)
        assert.equal(err.code, 'unknown-entity')
        assert.ok(!err.message.includes('Secret'))
        assert.ok(!err.message.includes('PrivatePartner'))
        return true
      }
    )

    assert.throws(
      () => parse('<SecretTag SecretAttr="top-secret" SecretAttr="dup"/>'),
      (err) => {
        assert.ok(err instanceof XmlError)
        assert.equal(err.code, 'duplicate-attribute')
        assert.ok(!err.message.includes('Secret'))
        assert.ok(!err.message.includes('top-secret'))
        return true
      }
    )
  })

  it('enforces maxBytes on Uint8Array and string (including multi-byte UTF-8 boundary)', () => {
    const ascii = '<a>12345</a>' // 12 bytes
    assert.deepEqual(parseObject(ascii, { maxBytes: 12 }), { a: '12345' })
    assertErrorCode(() => parseObject(ascii, { maxBytes: 11 }), 'max-bytes')

    // Multi-byte UTF-8: '<a>€</a>' = 8 chars, 10 UTF-8 bytes (3 bytes for €)
    const euro = '<a>\u20AC</a>'
    assert.deepEqual(parseObject(euro, { maxBytes: 10 }), { a: '\u20AC' })
    assertErrorCode(() => parseObject(euro, { maxBytes: 9 }), 'max-bytes')

    const bytes = new TextEncoder().encode(euro)
    assert.deepEqual(parseObject(bytes, { maxBytes: 10 }), { a: '\u20AC' })
    assertErrorCode(() => parseObject(bytes, { maxBytes: 9 }), 'max-bytes')

    // Streaming scanner maxBytes
    const scanner = new XmlScanner({}, { maxBytes: 9 })
    scanner.write(bytes.subarray(0, 5))
    assertErrorCode(() => scanner.write(bytes.subarray(5)), 'max-bytes')
  })

  it('enforces maxDepth iteratively without JS call-stack overflow', () => {
    const deep = `${'<a>'.repeat(2000)}ok${'</a>'.repeat(2000)}`
    assertErrorCode(() => parse(deep), 'max-depth')
    assertErrorCode(() => parseObject(deep), 'max-depth')
    assertErrorCode(() => scanXml(deep, {}), 'max-depth')

    // Succeeds cleanly at depth 2000 when maxDepth allows it (proves iterative!)
    const doc = parse(deep, { maxDepth: 2500 })
    assert.equal(doc.root.name, 'a')
    const obj = parseObject(deep, { maxDepth: 2500 })
    assert.ok(obj.a !== undefined)
  })

  it('enforces maxNodes, maxAttributes, and custom entity expansion limits', () => {
    assertErrorCode(
      () => parse('<r><a/><b/><c/></r>', { maxNodes: 3 }),
      'max-nodes'
    )
    assertErrorCode(
      () => parseObject('<r><a/><b/><c/></r>', { maxNodes: 3 }),
      'max-nodes'
    )

    assertErrorCode(
      () => parse('<r a="1" b="2" c="3"/>', { maxAttributes: 2 }),
      'max-attributes'
    )
    assertErrorCode(
      () => parseObject('<r a="1" b="2" c="3"/>', { maxAttributes: 2 }),
      'max-attributes'
    )

    // Quadratic entity blowup guard (and custom entities never recursively re-expand)
    const payload = 'X'.repeat(1000)
    assertErrorCode(
      () =>
        parseObject(`<r>${'&big;'.repeat(20)}</r>`, {
          entities: { big: payload },
          maxExpandedChars: 10_000,
        }),
      'entity-expansion-limit'
    )
    assertErrorCode(
      () =>
        parseObject(`<r>${'&a;'.repeat(6)}</r>`, {
          entities: { a: '1' },
          maxEntityExpansions: 5,
        }),
      'entity-expansion-limit'
    )
    // Replacement text containing '&other;' is NOT recursively expanded
    assert.deepEqual(
      parseObject('<r>&a;</r>', {
        entities: { a: '&b;', b: 'BOOM' },
      }),
      { r: '&b;' }
    )
  })

  it('rejects invalid UTF-8 sequences strictly on Uint8Array', () => {
    const badUtf8Vectors = [
      new Uint8Array([0x3c, 0x61, 0x3e, 0xff, 0x3c, 0x2f, 0x61, 0x3e]), // 0xFF
      new Uint8Array([0x3c, 0x61, 0x3e, 0xc0, 0xaf, 0x3c, 0x2f, 0x61, 0x3e]), // overlong '/'
      new Uint8Array([
        0x3c, 0x61, 0x3e, 0xed, 0xa0, 0x80, 0x3c, 0x2f, 0x61, 0x3e,
      ]), // UTF-8 surrogate
      new Uint8Array([
        0x3c, 0x61, 0x3e, 0xf4, 0x90, 0x80, 0x80, 0x3c, 0x2f, 0x61, 0x3e,
      ]), // > U+10FFFF
    ]
    for (const vec of badUtf8Vectors) {
      assertErrorCode(() => parse(vec), 'invalid-utf8')
      assertErrorCode(() => parseObject(vec), 'invalid-utf8')
      assertErrorCode(() => scanXml(vec, {}), 'invalid-utf8')
    }
  })

  it('is immune to prototype pollution (__proto__, constructor, toString, hasOwnProperty)', () => {
    const malicious =
      '<S __proto__="attr"><__proto__><polluted>yes</polluted></__proto__><constructor>c</constructor><toString>t</toString><hasOwnProperty>h</hasOwnProperty></S>'

    const obj = /** @type {any} */ (parseObject(malicious))
    assert.equal(/** @type {any} */ ({}).polluted, undefined)
    assert.equal(Object.getPrototypeOf(obj.S), Object.prototype)
    assert.ok(Object.hasOwn(obj.S, '__proto__'))
    const protoKey = '__proto__'
    assert.deepEqual(Object.getOwnPropertyDescriptor(obj.S, protoKey)?.value, {
      polluted: 'yes',
    })
    assert.equal(obj.S['@___proto__'], 'attr')
    assert.equal(obj.S.constructor, 'c')
    assert.equal(obj.S.toString, 't')
    assert.equal(obj.S.hasOwnProperty, 'h')

    // Repeated __proto__ and constructor tags also stay safe
    const repeated =
      '<S><__proto__>1</__proto__><__proto__>2</__proto__><toString>a</toString><toString>b</toString></S>'
    const repObj = /** @type {any} */ (parseObject(repeated))
    assert.deepEqual(
      Object.getOwnPropertyDescriptor(repObj.S, protoKey)?.value,
      ['1', '2']
    )
    assert.deepEqual(repObj.S.toString, ['a', 'b'])

    // AST attributes __proto__ safety
    const ast = parse('<S __proto__="safe"/>')
    assert.equal(Object.getPrototypeOf(ast.root.attributes), Object.prototype)
    assert.equal(
      Object.getOwnPropertyDescriptor(ast.root.attributes, protoKey)?.value,
      'safe'
    )
  })

  it('rejects invalid numeric limit options', () => {
    assertErrorCode(() => parse('<a/>', { maxBytes: 0 }), 'invalid-options')
    assertErrorCode(() => parse('<a/>', { maxBytes: -1 }), 'invalid-options')
    assertErrorCode(() => parse('<a/>', { maxBytes: 1.5 }), 'invalid-options')
    assertErrorCode(
      () => parse('<a/>', { maxDepth: Number.NaN }),
      'invalid-options'
    )
  })
})
