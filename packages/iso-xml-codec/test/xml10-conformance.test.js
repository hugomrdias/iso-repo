import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  parse,
  permissiveParseOptions,
  strictParseOptions,
  XmlError,
} from '../src/index.js'

/**
 * @param {() => unknown} fn
 * @param {string} code
 */
function assertXmlError(fn, code) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof XmlError, `Expected XmlError, got ${err}`)
    assert.equal(err.code, code, `Expected code ${code}, got ${err.code}`)
    return true
  })
}

describe('XML 1.0 (5th Edition) conformance & AST parser', () => {
  it('parses minimal and self-closing documents', () => {
    const doc = parse('<root/>')
    assert.equal(doc.type, 'document')
    assert.equal(doc.declaration, undefined)
    assert.equal(doc.root.name, 'root')
    assert.deepEqual(doc.root.attributes, {})
    assert.deepEqual(doc.root.children, [])

    const doc2 = parse('  <root></root>  ')
    assert.equal(doc2.root.name, 'root')
    assert.deepEqual(doc2.root.children, [])
  })

  it('parses XML declarations with version, encoding, standalone', () => {
    const doc = parse(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><a/>'
    )
    assert.deepEqual(doc.declaration, {
      version: '1.0',
      encoding: 'UTF-8',
      standalone: 'yes',
    })

    const doc2 = parse("<?xml version = '1.0' standalone = 'no' ?><a/>")
    assert.deepEqual(doc2.declaration, { version: '1.0', standalone: 'no' })

    // UTF-8 BOM + UTF-16LE/BE BOM
    const utf8Bom = new Uint8Array([
      0xef,
      0xbb,
      0xbf,
      ...new TextEncoder().encode('<?xml version="1.0"?><ok/>'),
    ])
    assert.equal(parse(utf8Bom).root.name, 'ok')
    assert.equal(parse('\uFEFF<?xml version="1.0"?><ok/>').root.name, 'ok')

    // UTF-16LE BOM for "<a/>"
    const utf16le = new Uint8Array([
      0xff, 0xfe, 0x3c, 0x00, 0x61, 0x00, 0x2f, 0x00, 0x3e, 0x00,
    ])
    assert.equal(parse(utf16le).root.name, 'a')

    // UTF-16BE BOM for "<a/>"
    const utf16be = new Uint8Array([
      0xfe, 0xff, 0x00, 0x3c, 0x00, 0x61, 0x00, 0x2f, 0x00, 0x3e,
    ])
    assert.equal(parse(utf16be).root.name, 'a')
  })

  it('rejects malformed XML declarations and reserved xml PI targets', () => {
    assertXmlError(
      () => parse(' <?xml version="1.0"?><a/>'),
      'ERR_XML_INVALID_PI'
    )
    assertXmlError(
      () => parse('<?XML version="1.0"?><a/>'),
      'ERR_XML_INVALID_PI'
    )
    assertXmlError(() => parse('<?xml?><a/>'), 'ERR_XML_INVALID_XML_DECL')
    assertXmlError(
      () => parse('<?xml version="1.1"?><a/>'),
      'ERR_XML_INVALID_XML_DECL'
    )
    assertXmlError(
      () => parse('<?xml version="2.0"?><a/>'),
      'ERR_XML_INVALID_XML_DECL'
    )
    assertXmlError(
      () => parse('<?xml encoding="UTF-8" version="1.0"?><a/>'),
      'ERR_XML_INVALID_XML_DECL'
    )
    assertXmlError(
      () => parse('<?xml version="1.0"encoding="UTF-8"?><a/>'),
      'ERR_XML_INVALID_XML_DECL'
    )
    assertXmlError(
      () => parse('<?xml version="1.0" standalone="maybe"?><a/>'),
      'ERR_XML_INVALID_XML_DECL'
    )
    assertXmlError(
      () => parse('<?xml version="1.0" encoding="123-bad"?><a/>'),
      'ERR_XML_INVALID_ENCODING'
    )
    assertXmlError(() => parse('<a><?xml foo?></a>'), 'ERR_XML_INVALID_PI')
  })

  it('allows xml-* processing instruction targets (not exact "xml")', () => {
    const doc = parse('<?xml-stylesheet type="text/xsl" href="a.xsl"?><a/>')
    assert.equal(doc.children.length, 2)
    assert.deepEqual(doc.children[0], {
      type: 'pi',
      target: 'xml-stylesheet',
      value: 'type="text/xsl" href="a.xsl"',
    })
  })

  it('normalizes CRLF and standalone CR line endings (XML 1.0 §2.11)', () => {
    const doc = parse(
      '<r a="x\r\ny\rz\tw">line1\r\nline2\rline3\r\r\n<!--c\r\nd--><![CDATA[e\r\nf\rg]]><?p g\r\nh?></r>'
    )
    assert.equal(doc.root.attributes.a, 'x y z w')
    assert.deepEqual(doc.root.children, [
      { type: 'text', value: 'line1\nline2\nline3\n\n' },
      { type: 'comment', value: 'c\nd' },
      { type: 'cdata', value: 'e\nf\ng' },
      { type: 'pi', target: 'p', value: 'g\nh' },
    ])
  })

  it('preserves character references in attribute value normalization (XML 1.0 §3.3.3)', () => {
    const doc = parse('<a x="a\tb\nc\r\nd&#9;e&#10;f&#13;g&#x20;h"/>')
    assert.equal(doc.root.attributes.x, 'a b c d\te\nf\rg h')
  })

  it('validates XML 1.0 §2.2 Char boundaries (literal and numeric refs)', () => {
    // Valid boundary chars: \t, \n, \r, space, U+D7FF, U+E000, U+FFFD, U+10000, U+10FFFF
    const valid = parse(
      '<a>\t\n\r \uD7FF\uE000\uFFFD\u{10000}\u{10FFFF}&#x9;&#xA;&#xD;&#x20;&#xD7FF;&#xE000;&#xFFFD;&#x10000;&#x10FFFF;</a>'
    )
    assert.equal(valid.root.children.length, 1)

    // Forbidden literal chars
    for (const ch of [
      '\u0000',
      '\u0001',
      '\u0008',
      '\u000B',
      '\u000C',
      '\u000E',
      '\u001F',
      '\uFFFE',
      '\uFFFF',
      '\uD800', // lone high surrogate
      '\uDC00', // lone low surrogate
    ]) {
      assertXmlError(() => parse(`<a>${ch}</a>`), 'ERR_XML_INVALID_CHAR')
      assertXmlError(() => parse(`<a x="${ch}"/>`), 'ERR_XML_INVALID_CHAR')
      assertXmlError(() => parse(`<a><!--${ch}--></a>`), 'ERR_XML_INVALID_CHAR')
      assertXmlError(
        () => parse(`<a><![CDATA[${ch}]]></a>`),
        'ERR_XML_INVALID_CHAR'
      )
    }

    // Forbidden numeric character references
    for (const ref of [
      '&#0;',
      '&#1;',
      '&#x0B;',
      '&#x0C;',
      '&#x1F;',
      '&#xD800;',
      '&#xDFFF;',
      '&#xFFFE;',
      '&#xFFFF;',
      '&#x110000;',
      '&#X41;', // uppercase X disallowed in XML 1.0 §4.1
      '&#;',
      '&#x;',
    ]) {
      assertXmlError(() => parse(`<a>${ref}</a>`), 'ERR_XML_INVALID_ENTITY')
    }
  })

  it('validates XML 1.0 5th Edition NameStartChar / NameChar including Unicode & astral', () => {
    const doc = parse('<_a:b-1.2 \u00C0\u0300="ok"><\u{10000}/></_a:b-1.2>')
    assert.equal(doc.root.name, '_a:b-1.2')
    assert.equal(doc.root.attributes['\u00C0\u0300'], 'ok')
    assert.equal(
      doc.root.children[0].type === 'element' ? doc.root.children[0].name : '',
      '\u{10000}'
    )

    assertXmlError(() => parse('<1a/>'), 'ERR_XML_INVALID_NAME')
    assertXmlError(() => parse('<-a/>'), 'ERR_XML_INVALID_NAME')
    assertXmlError(() => parse('<.a/>'), 'ERR_XML_INVALID_NAME')
    assertXmlError(() => parse('<a 1b="x"/>'), 'ERR_XML_INVALID_NAME')
    assertXmlError(() => parse('<>'), 'ERR_XML_INVALID_NAME')
  })

  it('enforces comment, CDATA, PI, and structural well-formedness rules', () => {
    // Comments
    assertXmlError(
      () => parse('<a><!-- bad -- comment --></a>'),
      'ERR_XML_INVALID_COMMENT'
    )
    assertXmlError(
      () => parse('<a><!-- bad ---></a>'),
      'ERR_XML_INVALID_COMMENT'
    )
    assertXmlError(
      () => parse('<a><!-- unterminated</a>'),
      'ERR_XML_INVALID_COMMENT'
    )

    // CDATA
    assertXmlError(() => parse('<a>foo]]>bar</a>'), 'ERR_XML_INVALID_CDATA')
    assertXmlError(
      () => parse('<![CDATA[outside]]><a/>'),
      'ERR_XML_INVALID_CDATA'
    )
    assertXmlError(
      () => parse('<a><![CDATA[unterminated</a>'),
      'ERR_XML_INVALID_CDATA'
    )
    // Valid nested '<![CDATA[' inside CDATA
    const cd = parse('<a><![CDATA[<![CDATA[inner]]></a>')
    assert.deepEqual(cd.root.children, [
      { type: 'cdata', value: '<![CDATA[inner' },
    ])

    // Processing instructions
    assertXmlError(() => parse('<a><?target"noWs"?></a>'), 'ERR_XML_INVALID_PI')
    assertXmlError(
      () => parse('<a><?target unterminated</a>'),
      'ERR_XML_INVALID_PI'
    )
    const pi = parse('<a><?empty?></a>')
    assert.deepEqual(pi.root.children, [
      { type: 'pi', target: 'empty', value: '' },
    ])

    // Attributes
    assertXmlError(
      () => parse('<a x="1" x="2"/>'),
      'ERR_XML_DUPLICATE_ATTRIBUTE'
    )
    assertXmlError(() => parse('<a x="1"y="2"/>'), 'ERR_XML_INVALID_ATTRIBUTE')
    assertXmlError(() => parse('<a x="a<b"/>'), 'ERR_XML_INVALID_ATTRIBUTE')
    assertXmlError(() => parse('<a x=1/>'), 'ERR_XML_INVALID_ATTRIBUTE')
    assertXmlError(() => parse('<a x="1'), 'ERR_XML_INVALID_ATTRIBUTE')

    // Structure
    assertXmlError(() => parse(''), 'ERR_XML_MISSING_ROOT')
    assertXmlError(() => parse('   '), 'ERR_XML_MISSING_ROOT')
    assertXmlError(() => parse('text'), 'ERR_XML_UNEXPECTED_CONTENT')
    assertXmlError(() => parse('<a/><b/>'), 'ERR_XML_MULTIPLE_ROOTS')
    assertXmlError(() => parse('<a/>trailing'), 'ERR_XML_UNEXPECTED_CONTENT')
    assertXmlError(() => parse('<a>'), 'ERR_XML_UNCLOSED_TAG')
    assertXmlError(() => parse('<a><b></a>'), 'ERR_XML_MISMATCHED_TAG')
    assertXmlError(() => parse('</a>'), 'ERR_XML_UNEXPECTED_CLOSE_TAG')
    assertXmlError(() => parse('<a/ >'), 'ERR_XML_UNCLOSED_TAG')
  })

  it('validates Namespaces in XML 1.0 when namespaces: true', () => {
    const doc = parse(
      '<p:root xmlns="urn:def" xmlns:p="urn:p" p:a="1" xml:lang="en"><child/><p:sub/></p:root>',
      strictParseOptions
    )
    assert.equal(doc.root.prefix, 'p')
    assert.equal(doc.root.localName, 'root')
    assert.equal(doc.root.namespaceUri, 'urn:p')
    const child0 = doc.root.children[0]
    assert.equal(child0.type, 'element')
    if (child0.type === 'element') {
      assert.equal(child0.namespaceUri, 'urn:def')
      assert.equal(child0.localName, 'child')
    }

    // Undeclaring default namespace
    const undef = parse(
      '<r xmlns="urn:def"><c xmlns=""/></r>',
      strictParseOptions
    )
    const c = undef.root.children[0]
    assert.equal(c.type, 'element')
    if (c.type === 'element') {
      assert.equal(c.namespaceUri, undefined)
    }

    // Unbound prefix on element or attribute
    assertXmlError(
      () => parse('<u:a/>', strictParseOptions),
      'ERR_XML_INVALID_NAMESPACE'
    )
    assertXmlError(
      () => parse('<a u:x="1"/>', strictParseOptions),
      'ERR_XML_INVALID_NAMESPACE'
    )
    // Duplicate expanded attribute name
    assertXmlError(
      () =>
        parse(
          '<a xmlns:p="urn:same" xmlns:q="urn:same" p:x="1" q:x="2"/>',
          strictParseOptions
        ),
      'ERR_XML_DUPLICATE_ATTRIBUTE'
    )
    // Invalid QNames
    assertXmlError(
      () => parse('<a:b:c/>', strictParseOptions),
      'ERR_XML_INVALID_NAMESPACE'
    )
    assertXmlError(
      () => parse('<:a/>', strictParseOptions),
      'ERR_XML_INVALID_NAMESPACE'
    )
    assertXmlError(
      () => parse('<a:/>', strictParseOptions),
      'ERR_XML_INVALID_NAMESPACE'
    )
    // Prefix unbinding forbidden in Namespaces in XML 1.0
    assertXmlError(
      () => parse('<a xmlns:p=""/>', strictParseOptions),
      'ERR_XML_INVALID_NAMESPACE'
    )
    // Reserved xml/xmlns misuse
    assertXmlError(
      () => parse('<a xmlns:xml="urn:wrong"/>', strictParseOptions),
      'ERR_XML_INVALID_NAMESPACE'
    )
    assertXmlError(
      () => parse('<a xmlns:xmlns="urn:bad"/>', strictParseOptions),
      'ERR_XML_INVALID_NAMESPACE'
    )
  })

  it('supports AST options (preserve*, ignoreWhitespaceText, includeLocations, nullPrototype)', () => {
    const xml =
      '<!--top--><r>\n  <a><![CDATA[hi]]> there</a>\n  <!--mid--><?pi x?>\n</r>'
    const stripped = parse(xml, {
      preserveComments: false,
      preserveProcessingInstructions: false,
      preserveCdata: false,
      ignoreWhitespaceText: true,
      nullPrototype: true,
    })
    assert.equal(stripped.children.length, 1)
    assert.equal(Object.getPrototypeOf(stripped.root.attributes), null)
    assert.equal(stripped.root.children.length, 1)
    const a = stripped.root.children[0]
    assert.equal(a.type, 'element')
    if (a.type === 'element') {
      assert.deepEqual(a.children, [{ type: 'text', value: 'hi there' }])
    }

    const withLoc = parse('<a>\n  <b>hi</b>\n</a>', { includeLocations: true })
    assert.deepEqual(withLoc.root.loc, { offset: 0, line: 1, column: 1 })
    const b = withLoc.root.children[1]
    assert.equal(b.type, 'element')
    if (b.type === 'element') {
      assert.deepEqual(b.loc, { offset: 6, line: 2, column: 3 })
    }

    // Permissive preset skips DOCTYPE
    const perm = parse('<!DOCTYPE html><html/>', permissiveParseOptions)
    assert.equal(perm.root.name, 'html')
  })

  it('tracks includeLocations in O(n) and reuses parent namespace scopes without quadratic blowup', () => {
    const many = `<r>${'<item>val</item>\n'.repeat(3000)}</r>`
    const t0 = performance.now()
    const doc = parse(many, { includeLocations: true })
    const elapsedLoc = performance.now() - t0
    assert.equal(doc.root.children.length, 6000)
    const lastElem = doc.root.children[5998]
    assert.equal(lastElem.type, 'element')
    if (lastElem.type === 'element') {
      assert.equal(lastElem.loc?.line, 3000)
      assert.equal(lastElem.loc?.column, 1)
    }
    assert.ok(
      elapsedLoc < 2000,
      `includeLocations took too long (${elapsedLoc.toFixed(1)}ms)`
    )

    // Copy-on-write namespace scopes: many declarations + thousands of empty children
    const nsDecls = Array.from(
      { length: 200 },
      (_, i) => `xmlns:p${i}="urn:ns:${i}"`
    ).join(' ')
    const nsDoc = `<r ${nsDecls}>${'<b/>'.repeat(2000)}</r>`
    const t1 = performance.now()
    const parsedNs = parse(nsDoc, strictParseOptions)
    const elapsedNs = performance.now() - t1
    assert.equal(parsedNs.root.children.length, 2000)
    assert.ok(
      elapsedNs < 2000,
      `namespace parsing took too long (${elapsedNs.toFixed(1)}ms)`
    )
  })

  it('respects mutated options when reusing a mutable options object', () => {
    /** @type {{ maxDepth: number }} */
    const opts = { maxDepth: 10 }
    assert.equal(parse('<a><b><c/></b></a>', opts).root.name, 'a')
    opts.maxDepth = 2
    assertXmlError(() => parse('<a><b><c/></b></a>', opts), 'ERR_XML_MAX_DEPTH')
  })
})
