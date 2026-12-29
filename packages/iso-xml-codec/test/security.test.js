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
    assertErrorCode(() => parse(xxe), 'ERR_XML_DOCTYPE_DISALLOWED')
    assertErrorCode(() => parseObject(xxe), 'ERR_XML_DOCTYPE_DISALLOWED')
    assertErrorCode(() => scanXml(xxe, {}), 'ERR_XML_DOCTYPE_DISALLOWED')
    assertErrorCode(
      () => [...streamElementsSync(xxe, { match: 'r' })],
      'ERR_XML_DOCTYPE_DISALLOWED'
    )

    // Standalone <!ENTITY> rejected too
    assertErrorCode(
      () => parse('<!ENTITY a "b"><r/>'),
      'ERR_XML_DOCTYPE_DISALLOWED'
    )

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
      'ERR_XML_UNKNOWN_ENTITY'
    )
  })

  it('never leaks private document content or unknown entity names in XmlError messages', () => {
    assert.throws(
      () => parseObject('<a>\n<Iban>PT50-SECRET-IBAN</Ibam></a>'),
      (err) => {
        assert.ok(err instanceof XmlError)
        assert.equal(err.code, 'ERR_XML_MISMATCHED_TAG')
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
        assert.equal(err.code, 'ERR_XML_UNKNOWN_ENTITY')
        assert.ok(!err.message.includes('Secret'))
        assert.ok(!err.message.includes('PrivatePartner'))
        return true
      }
    )

    assert.throws(
      () => parse('<SecretTag SecretAttr="top-secret" SecretAttr="dup"/>'),
      (err) => {
        assert.ok(err instanceof XmlError)
        assert.equal(err.code, 'ERR_XML_DUPLICATE_ATTRIBUTE')
        assert.ok(!err.message.includes('Secret'))
        assert.ok(!err.message.includes('top-secret'))
        return true
      }
    )
  })

  it('enforces maxBytes on Uint8Array and string (including multi-byte UTF-8 boundary)', () => {
    const ascii = '<a>12345</a>' // 12 bytes
    assert.deepEqual(parseObject(ascii, { maxBytes: 12 }), { a: '12345' })
    assertErrorCode(
      () => parseObject(ascii, { maxBytes: 11 }),
      'ERR_XML_MAX_BYTES'
    )

    // Multi-byte UTF-8: '<a>€</a>' = 8 chars, 10 UTF-8 bytes (3 bytes for €)
    const euro = '<a>\u20AC</a>'
    assert.deepEqual(parseObject(euro, { maxBytes: 10 }), { a: '\u20AC' })
    assertErrorCode(
      () => parseObject(euro, { maxBytes: 9 }),
      'ERR_XML_MAX_BYTES'
    )

    const bytes = new TextEncoder().encode(euro)
    assert.deepEqual(parseObject(bytes, { maxBytes: 10 }), { a: '\u20AC' })
    assertErrorCode(
      () => parseObject(bytes, { maxBytes: 9 }),
      'ERR_XML_MAX_BYTES'
    )

    // Streaming scanner maxBytes
    const scanner = new XmlScanner({}, { maxBytes: 9 })
    scanner.write(bytes.subarray(0, 5))
    assertErrorCode(() => scanner.write(bytes.subarray(5)), 'ERR_XML_MAX_BYTES')
  })

  it('enforces maxDepth iteratively without JS call-stack overflow', () => {
    const deep = `${'<a>'.repeat(2000)}ok${'</a>'.repeat(2000)}`
    assertErrorCode(() => parse(deep), 'ERR_XML_MAX_DEPTH')
    assertErrorCode(() => parseObject(deep), 'ERR_XML_MAX_DEPTH')
    assertErrorCode(() => scanXml(deep, {}), 'ERR_XML_MAX_DEPTH')

    // Succeeds cleanly at depth 2000 when maxDepth allows it (proves iterative!)
    const doc = parse(deep, { maxDepth: 2500 })
    assert.equal(doc.root.name, 'a')
    const obj = parseObject(deep, { maxDepth: 2500 })
    assert.ok(obj.a !== undefined)
  })

  it('enforces maxNodes, maxAttributes, and custom entity expansion limits', () => {
    assertErrorCode(
      () => parse('<r><a/><b/><c/></r>', { maxNodes: 3 }),
      'ERR_XML_MAX_NODES'
    )
    assertErrorCode(
      () => parseObject('<r><a/><b/><c/></r>', { maxNodes: 3 }),
      'ERR_XML_MAX_NODES'
    )

    assertErrorCode(
      () => parse('<r a="1" b="2" c="3"/>', { maxAttributes: 2 }),
      'ERR_XML_MAX_ATTRIBUTES'
    )
    assertErrorCode(
      () => parseObject('<r a="1" b="2" c="3"/>', { maxAttributes: 2 }),
      'ERR_XML_MAX_ATTRIBUTES'
    )

    // Quadratic entity blowup guard (and custom entities never recursively re-expand)
    const payload = 'X'.repeat(1000)
    assertErrorCode(
      () =>
        parseObject(`<r>${'&big;'.repeat(20)}</r>`, {
          entities: { big: payload },
          maxExpandedChars: 10_000,
        }),
      'ERR_XML_ENTITY_EXPANSION_LIMIT'
    )
    assertErrorCode(
      () =>
        parseObject(`<r>${'&a;'.repeat(6)}</r>`, {
          entities: { a: '1' },
          maxEntityExpansions: 5,
        }),
      'ERR_XML_ENTITY_EXPANSION_LIMIT'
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
      assertErrorCode(() => parse(vec), 'ERR_XML_INVALID_UTF8')
      assertErrorCode(() => parseObject(vec), 'ERR_XML_INVALID_UTF8')
      assertErrorCode(() => scanXml(vec, {}), 'ERR_XML_INVALID_UTF8')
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
    assertErrorCode(
      () => parse('<a/>', { maxBytes: 0 }),
      'ERR_XML_INVALID_OPTIONS'
    )
    assertErrorCode(
      () => parse('<a/>', { maxBytes: -1 }),
      'ERR_XML_INVALID_OPTIONS'
    )
    assertErrorCode(
      () => parse('<a/>', { maxBytes: 1.5 }),
      'ERR_XML_INVALID_OPTIONS'
    )
    assertErrorCode(
      () => parse('<a/>', { maxDepth: Number.NaN }),
      'ERR_XML_INVALID_OPTIONS'
    )
  })

  it('supports XmlError.is() across instances, symbol-marked objects, and non-errors', () => {
    const err = new XmlError('ERR_XML_INVALID_CHAR', 'Invalid char', {
      offset: 4,
      line: 1,
      column: 5,
    })
    assert.equal(XmlError.is(err), true)
    assert.equal(err.name, 'XmlError')
    assert.equal(err.code, 'ERR_XML_INVALID_CHAR')
    assert.equal(err.offset, 4)
    assert.equal(err.line, 1)
    assert.equal(err.column, 5)
    assert.equal(Object.hasOwn(err, 'cause'), false)

    // Cross-realm / dual-package symbol marker
    const crossRealm = Object.assign(new Error('cross-realm'), {
      [Symbol.for('iso-repo/xml-error')]: true,
      code: 'ERR_XML_UNEXPECTED_EOF',
    })
    assert.equal(XmlError.is(crossRealm), true)
    assert.equal(
      Object.getOwnPropertyDescriptor(
        XmlError.prototype,
        Symbol.for('iso-repo/xml-error')
      )?.enumerable,
      false
    )

    // Non-XmlError values
    assert.equal(XmlError.is(new Error('plain')), false)
    assert.equal(XmlError.is({ code: 'ERR_XML_INVALID_CHAR' }), false)
    assert.equal(XmlError.is(null), false)
    assert.equal(XmlError.is(undefined), false)
    assert.equal(XmlError.is('ERR_XML_INVALID_CHAR'), false)
    assert.equal(XmlError.is(42), false)
  })

  it('forwards cause on XmlError only when provided', () => {
    const rootCause = new TypeError('decode failed')
    const withCause = new XmlError('ERR_XML_INVALID_UTF8', 'Bad UTF-8', {
      cause: rootCause,
    })
    assert.equal(withCause.cause, rootCause)

    const withoutCause = new XmlError('ERR_XML_INVALID_UTF8', 'Bad UTF-8', {
      offset: 0,
    })
    assert.equal(Object.hasOwn(withoutCause, 'cause'), false)
    assert.equal(withoutCause.cause, undefined)

    // Real UTF-8 decode failure forwards the underlying TypeError cause
    assert.throws(
      () =>
        parse(new Uint8Array([0x3c, 0x61, 0x3e, 0xff, 0x3c, 0x2f, 0x61, 0x3e])),
      (err) => {
        assert.ok(XmlError.is(err))
        assert.equal(err.code, 'ERR_XML_INVALID_UTF8')
        assert.ok(err.cause instanceof Error)
        return true
      }
    )
  })
})
