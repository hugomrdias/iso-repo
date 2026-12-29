import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  decodeHtmlEntity,
  decodeXmlEntity,
  escapeHtml,
  escapeXml,
  escapeXmlAttr,
  unescapeHtml,
  unescapeXml,
} from '../src/entities.js'
import { XmlError } from '../src/index.js'

describe('XML 1.0 and HTML5 entities (iso-xml-codec/entities)', () => {
  it('escapes and unescapes XML text and attributes', () => {
    assert.equal(escapeXml('plain text'), 'plain text')
    assert.equal(escapeXml('a < b & c > d\re'), 'a &lt; b &amp; c &gt; d&#xD;e')

    assert.equal(
      escapeXmlAttr('a "b" \'c\' &\t\n\r'),
      "a &quot;b&quot; 'c' &amp;&#x9;&#xA;&#xD;"
    )
    assert.equal(escapeXmlAttr("a 'b'", "'"), 'a &apos;b&apos;')

    assert.equal(unescapeXml('no entities'), 'no entities')
    assert.equal(
      unescapeXml('&lt;&gt;&amp;&quot;&apos;&#233;&#x20AC;&#x1F680;'),
      '<>&"\'\u00e9\u20ac\u{1F680}'
    )
    assert.equal(decodeXmlEntity('&amp;'), '&')
    assert.equal(decodeXmlEntity('apos'), "'")
    assert.equal(decodeXmlEntity('#x20AC'), '\u20ac')
    assert.equal(decodeXmlEntity('unknown'), undefined)
  })

  it('enforces strict mode and expansion limits on unescapeXml', () => {
    assert.throws(
      () => unescapeXml('A & B'),
      (e) => e instanceof XmlError && e.code === 'ERR_XML_INVALID_ENTITY'
    )
    assert.throws(
      () => unescapeXml('A & B &amp;'),
      (e) => e instanceof XmlError && e.code === 'ERR_XML_INVALID_ENTITY'
    )
    assert.throws(
      () => unescapeXml('&secret;'),
      (e) =>
        e instanceof XmlError &&
        e.code === 'ERR_XML_UNKNOWN_ENTITY' &&
        !e.message.includes('secret')
    )
    assert.throws(
      () => unescapeXml('&#0;'),
      (e) => e instanceof XmlError && e.code === 'ERR_XML_INVALID_ENTITY'
    )

    // Non-strict leaves unknown/unterminated references literal
    assert.equal(
      unescapeXml('A & B &unknown; &amp;', { strict: false }),
      'A & B &unknown; &'
    )

    // Custom entity limits
    assert.equal(unescapeXml('&a;&a;', { entities: { a: 'XY' } }), 'XYXY')
    assert.throws(
      () =>
        unescapeXml('&a;&a;&a;', {
          entities: { a: 'XY' },
          maxEntityExpansions: 2,
        }),
      (e) =>
        e instanceof XmlError && e.code === 'ERR_XML_ENTITY_EXPANSION_LIMIT'
    )
  })

  it('encodes and decodes WHATWG HTML5 named and numeric entities', () => {
    assert.equal(
      escapeHtml(`<a href="x">'&'</a>`),
      '&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;'
    )

    assert.equal(
      unescapeHtml(
        '&nbsp;&copy;&euro;&mdash;&AElig;&aelig;&CounterClockwiseContourIntegral;'
      ),
      '\u00a0\u00a9\u20ac\u2014\u00c6\u00e6\u2233'
    )
    // Multi-codepoint HTML5 entities
    assert.equal(decodeHtmlEntity('&fjlig;'), 'fj')
    assert.equal(decodeHtmlEntity('&acE;'), '\u223e\u0333')
    assert.equal(decodeHtmlEntity('NotEqualTilde'), '\u2242\u0338')

    // Legacy semicolon-less entities vs strict mode
    assert.equal(unescapeHtml('&copy 2026 &notit;'), '\u00a9 2026 \u00acit;')
    assert.equal(
      unescapeHtml('&copy 2026 &copy;', { strict: true }),
      '&copy 2026 \u00a9'
    )

    // HTML5 numeric character reference rules (Windows-1252 C1 + replacement char)
    assert.equal(
      unescapeHtml('&#x80;&#128;&#x99;&#0;&#xD800;&#x110000;'),
      '\u20ac\u20ac\u2122\ufffd\ufffd\ufffd'
    )
    assert.equal(unescapeHtml('&#X41;&#66;'), 'AB')
  })
})
