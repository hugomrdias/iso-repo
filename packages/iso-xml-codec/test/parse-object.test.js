import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { objectParseOptions, parseObject, XmlError } from '../src/index.js'

describe('Direct-to-object parser (parseObject)', () => {
  it('matches osorik xml.ts semantics with objectParseOptions', () => {
    /** @param {string} xml */
    const parse = (xml) =>
      parseObject(xml, {
        ...objectParseOptions,
        repeatingTags: new Set(['Ntry']),
      })

    assert.deepEqual(
      parse(
        '<c:Stmt xmlns:c="urn:c" xmlns="urn:d" c:v=" 01 "><c:Id> 007 </c:Id></c:Stmt>'
      ),
      { Stmt: { '@_v': '01', Id: '007' } }
    )

    assert.deepEqual(parse('<Amt Ccy="EUR">10.50</Amt>'), {
      Amt: { '@_Ccy': 'EUR', '#text': '10.50' },
    })

    assert.deepEqual(parse('<S><Ntry>1</Ntry></S>'), { S: { Ntry: ['1'] } })
    assert.deepEqual(parse('<S><Id>1</Id><x/><Id>2</Id></S>'), {
      S: { Id: ['1', '2'], x: '' },
    })

    assert.deepEqual(
      parse('<Nm t="A &amp; B">Caf&#233; &#x20AC; &lt;<![CDATA[ & co]]></Nm>'),
      { Nm: { '@_t': 'A & B', '#text': 'Caf\u00e9 \u20ac < & co' } }
    )
  })

  it('preserves exact strings without implicit number or boolean coercion', () => {
    const res = parseObject(
      '<Doc><Amt Ccy="EUR">1234.5600</Amt><Zip>00123</Zip><Flag>true</Flag><Empty/></Doc>'
    )
    assert.deepEqual(res, {
      Doc: {
        Amt: { '@_Ccy': 'EUR', '#text': '1234.5600' },
        Zip: '00123',
        Flag: 'true',
        Empty: '',
      },
    })
  })

  it('defaults to trimText: true, trimAttributes: false, ignoreNamespaceDeclarations: false', () => {
    const res = parseObject(
      '<Document xmlns="urn:iso:camt" sep=" ">\n  <Id> 007 </Id>\n</Document>'
    )
    assert.deepEqual(res, {
      Document: {
        '@_xmlns': 'urn:iso:camt',
        '@_sep': ' ',
        Id: '007',
      },
    })

    const untrimmed = parseObject('<A>  keep  </A>', { trimText: false })
    assert.deepEqual(untrimmed, { A: '  keep  ' })
  })

  it('preserves internal whitespace across comments when trimText: true', () => {
    const res = parseObject('<A>  foo<!--c-->   <!--c-->bar  </A>')
    assert.deepEqual(res, { A: 'foo   bar' })
  })

  it('supports repeatingTags as array, Set, and predicate function', () => {
    const xml = '<Root><Item>1</Item><Sub><Item>2</Item></Sub></Root>'
    assert.deepEqual(parseObject(xml, { repeatingTags: ['Item'] }), {
      Root: { Item: ['1'], Sub: { Item: ['2'] } },
    })
    assert.deepEqual(
      parseObject(xml, {
        repeatingTags: (name, path) => name === 'Item' && path.length === 2,
      }),
      {
        Root: { Item: ['1'], Sub: { Item: '2' } },
      }
    )
  })

  it('supports onRoot hook for namespace inspection and fail-fast abort', () => {
    /** @type {string | undefined} */
    let detectedNs
    const camtXml =
      '<?xml version="1.0" encoding="UTF-8"?><Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.14"><BkToCstmrStmt><Stmt><Id>S1</Id></Stmt></BkToCstmrStmt></Document>'

    const parsed = parseObject(camtXml, {
      ...objectParseOptions,
      repeatingTags: ['Stmt'],
      onRoot(root) {
        detectedNs = root.namespaces['']
      },
    })
    assert.equal(detectedNs, 'urn:iso:std:iso:20022:tech:xsd:camt.053.001.14')
    assert.deepEqual(parsed, {
      Document: { BkToCstmrStmt: { Stmt: [{ Id: 'S1' }] } },
    })

    // Fail-fast: onRoot throws BEFORE malformed child content is ever scanned!
    class UnsupportedVersionError extends Error {}
    assert.throws(
      () =>
        parseObject('<Document xmlns="urn:unsupported"><BROKEN_UNCLOSED', {
          onRoot(root) {
            if (root.namespaces[''] !== 'urn:expected') {
              throw new UnsupportedVersionError('bad version')
            }
          },
        }),
      UnsupportedVersionError
    )
  })

  it('parses realistic CAMT.053 and IBKR Flex payloads from Uint8Array', () => {
    const ibkr =
      new TextEncoder().encode(`<?xml version="1.0" encoding="UTF-8"?>
<FlexQueryResponse queryName="Activity" type="AF">
  <FlexStatements count="1">
    <FlexStatement accountId="U1234567" fromDate="2026-07-01" toDate="2026-07-31">
      <CashTransactions>
        <CashTransaction currency="EUR" amount="-42.50" description="Fee &amp; Tax" />
      </CashTransactions>
    </FlexStatement>
  </FlexStatements>
</FlexQueryResponse>`)

    let queryType = ''
    const tree = parseObject(ibkr, {
      ...objectParseOptions,
      repeatingTags: ['FlexStatement', 'CashTransaction'],
      maxBytes: 1024 * 1024,
      onRoot(root) {
        queryType = root.attributes.type
      },
    })
    assert.equal(queryType, 'AF')
    const resp = /** @type {any} */ (tree.FlexQueryResponse)
    assert.equal(resp['@_type'], 'AF')
    assert.equal(
      resp.FlexStatements.FlexStatement[0].CashTransactions.CashTransaction[0][
        '@_description'
      ],
      'Fee & Tax'
    )
  })

  it('supports custom attributePrefix, textKey, and nullPrototype', () => {
    const res = parseObject('<Amt Ccy="USD">99.00</Amt>', {
      attributePrefix: '$',
      textKey: '_value',
      nullPrototype: true,
    })
    assert.equal(Object.getPrototypeOf(res), null)
    const amt = /** @type {any} */ (res.Amt)
    assert.equal(Object.getPrototypeOf(amt), null)
    assert.equal(amt.$Ccy, 'USD')
    assert.equal(amt._value, '99.00')
  })

  it('rejects duplicate attributes even with 1, 2, or 3+ attributes', () => {
    assert.throws(
      () => parseObject('<a x="1" x="2"/>'),
      (e) => e instanceof XmlError && e.code === 'ERR_XML_DUPLICATE_ATTRIBUTE'
    )
    assert.throws(
      () => parseObject('<a x="1" y="2" x="3"/>'),
      (e) => e instanceof XmlError && e.code === 'ERR_XML_DUPLICATE_ATTRIBUTE'
    )
  })

  it('preserves colliding prefixed attributes instead of overwriting when stripNamespacePrefix is true', () => {
    assert.deepEqual(
      parseObject(
        '<a type="x" xmlns:xsi="urn:u" xsi:type="y"/>',
        objectParseOptions
      ),
      { a: { '@_type': 'x', '@_xsi:type': 'y' } }
    )
    assert.deepEqual(
      parseObject(
        '<a xmlns:xsi="urn:u" xsi:type="y" type="x"/>',
        objectParseOptions
      ),
      { a: { '@_type': 'x', '@_xsi:type': 'y' } }
    )
    assert.deepEqual(
      parseObject(
        '<a xmlns:p1="urn:1" xmlns:p2="urn:2" p1:type="x" p2:type="y"/>',
        objectParseOptions
      ),
      { a: { '@_type': 'x', '@_p2:type': 'y' } }
    )
  })

  it('respects mutated options when reusing a mutable options object', () => {
    /** @type {{ maxDepth: number }} */
    const opts = { maxDepth: 10 }
    assert.deepEqual(parseObject('<a><b><c>1</c></b></a>', opts), {
      a: { b: { c: '1' } },
    })
    opts.maxDepth = 2
    assert.throws(
      () => parseObject('<a><b><c>1</c></b></a>', opts),
      (e) => e instanceof XmlError && e.code === 'ERR_XML_MAX_DEPTH'
    )
  })
})
