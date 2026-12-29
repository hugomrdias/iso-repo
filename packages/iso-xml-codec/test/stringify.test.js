import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { parse, parseObject, XmlError } from '../src/index.js'
import { stringify, stringifyObject, XmlWriter } from '../src/stringify.js'

describe('XML 1.0 serializer & XmlWriter', () => {
  it('round-trips AST through stringify -> parse losslessly', () => {
    const xml =
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<!--header-->' +
      '<?pi-target data="1"?>' +
      '<Doc a="1 &amp; &quot;2&quot;&#xA;line" b="plain">' +
      '<Text>5 &lt; 6 &amp; 7 &gt; 4</Text>' +
      '<Raw><![CDATA[a < b & c]]></Raw>' +
      '<Empty/>' +
      '<!--inside-->' +
      '</Doc>'

    const ast1 = parse(xml)
    const serialized = stringify(ast1)
    const ast2 = parse(serialized)
    assert.deepEqual(ast2, ast1)

    // Carriage returns from &#13; round-trip losslessly via &#xD;
    const crAst1 = parse('<a>x&#13;y</a>')
    const crXml = stringify(crAst1)
    assert.equal(crXml, '<a>x&#xD;y</a>')
    assert.deepEqual(parse(crXml), crAst1)
  })

  it('splits embedded "]]>" inside CDATA safely', () => {
    const xml = stringify({
      type: 'element',
      name: 'Code',
      attributes: {},
      children: [{ type: 'cdata', value: 'before]]>after' }],
    })
    assert.equal(xml, '<Code><![CDATA[before]]]]><![CDATA[>after]]></Code>')
    const parsed = parse(xml, { preserveCdata: false })
    assert.deepEqual(parsed.root.children, [
      { type: 'text', value: 'before]]>after' },
    ])
  })

  it('supports pretty-printing while preserving mixed inline text', () => {
    const doc = parse(
      '<root><p>Hello <b>world</b>!</p><item><a/><b/></item></root>'
    )
    const pretty = stringify(doc, { indent: 2 })
    assert.equal(
      pretty,
      [
        '<root>',
        '  <p>Hello <b>world</b>!</p>',
        '  <item>',
        '    <a/>',
        '    <b/>',
        '  </item>',
        '</root>',
      ].join('\n')
    )
  })

  it('supports deterministic sortAttributes and selfCloseEmpty: false', () => {
    const out = stringify(
      {
        type: 'element',
        name: 'Tag',
        attributes: { z: '1', a: '2', m: '3' },
        children: [],
      },
      { sortAttributes: true, selfCloseEmpty: false }
    )
    assert.equal(out, '<Tag a="2" m="3" z="1"></Tag>')
  })

  it('round-trips plain objects via stringifyObject -> parseObject', () => {
    const input = {
      Document: {
        '@_xmlns': 'urn:camt',
        Stmt: {
          Id: 'S-1',
          Ntry: [
            { Amt: { '@_Ccy': 'EUR', '#text': '12.34' }, Note: 'A & B' },
            { Amt: { '@_Ccy': 'USD', '#text': '56.78' }, Empty: '' },
          ],
        },
      },
    }
    const xml = stringifyObject(input, {
      declaration: true,
      indent: 2,
      sortAttributes: true,
    })
    assert.ok(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n'))
    const back = parseObject(xml, { repeatingTags: ['Ntry'] })
    assert.deepEqual(back, input)
  })

  it('streams chunks and encodes UTF-8 bytes with XmlWriter', () => {
    /** @type {string[]} */
    const chunks = []
    const streamed = new XmlWriter({
      indent: '  ',
      sortAttributes: true,
      onChunk(chunk) {
        chunks.push(chunk)
      },
    })
    streamed
      .declaration()
      .open('Feed', { b: '2', a: '1' })
      .comment('entries')
      .open('Entry')
      .text('Caf\u00e9 & Tea')
      .close()
      .empty('Marker', { id: 'x' })
      .flush()

    const expected = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<Feed a="1" b="2">',
      '  <!--entries-->',
      '  <Entry>Caf\u00e9 &amp; Tea</Entry>',
      '  <Marker id="x"/>',
      '</Feed>',
    ].join('\n')
    assert.equal(chunks.join(''), expected)

    const buffered = new XmlWriter()
    buffered.open('Root').text('\u20AC').close()
    assert.equal(buffered.toString(), '<Root>\u20AC</Root>')
    assert.deepEqual(
      buffered.toBytes(),
      new TextEncoder().encode('<Root>\u20AC</Root>')
    )
  })

  it('rejects unserializable XML 1.0 constructs in strict mode', () => {
    assert.throws(
      () =>
        stringify({
          type: 'element',
          name: '1invalid',
          attributes: {},
          children: [],
        }),
      (e) => e instanceof XmlError && e.code === 'ERR_XML_SERIALIZATION_ERROR'
    )
    assert.throws(
      () =>
        stringify({
          type: 'element',
          name: 'a',
          attributes: {},
          children: [{ type: 'text', value: 'bad\u0000char' }],
        }),
      (e) => e instanceof XmlError && e.code === 'ERR_XML_SERIALIZATION_ERROR'
    )
    assert.throws(
      () =>
        stringify({
          type: 'element',
          name: 'a',
          attributes: {},
          children: [{ type: 'comment', value: 'bad--dash' }],
        }),
      (e) => e instanceof XmlError && e.code === 'ERR_XML_SERIALIZATION_ERROR'
    )
    assert.throws(
      () =>
        stringify({
          type: 'element',
          name: 'a',
          attributes: {},
          children: [{ type: 'comment', value: 'trailing-' }],
        }),
      (e) => e instanceof XmlError && e.code === 'ERR_XML_SERIALIZATION_ERROR'
    )
    assert.throws(
      () =>
        stringify({
          type: 'element',
          name: 'a',
          attributes: {},
          children: [{ type: 'pi', target: 'xml', value: 'bad' }],
        }),
      (e) => e instanceof XmlError && e.code === 'ERR_XML_SERIALIZATION_ERROR'
    )
    assert.throws(
      () =>
        stringify({
          type: 'element',
          name: 'a',
          attributes: {},
          children: [{ type: 'pi', target: 'ok', value: 'bad?>end' }],
        }),
      (e) => e instanceof XmlError && e.code === 'ERR_XML_SERIALIZATION_ERROR'
    )
    assert.throws(
      () => stringifyObject({ a: '1', b: '2' }),
      (e) => e instanceof XmlError && e.code === 'ERR_XML_SERIALIZATION_ERROR'
    )
  })
})
