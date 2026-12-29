import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { parse, XmlError } from '../src/index.js'
import {
  pullXml,
  scanXml,
  streamElements,
  streamElementsSync,
  XmlScanner,
} from '../src/scanner.js'

/**
 * Normalize contiguous text/cdata events for comparing single-chunk vs split-chunk streams.
 *
 * @param {any[]} events
 */
function coalesceEvents(events) {
  /** @type {any[]} */
  const out = []
  for (const ev of events) {
    const prev = out[out.length - 1]
    if (
      prev !== undefined &&
      (ev.type === 'text' || ev.type === 'cdata') &&
      prev.type === ev.type
    ) {
      prev.value += ev.value
    } else {
      out.push({ ...ev })
    }
  }
  return out
}

/**
 * Split a string or Uint8Array into fixed-size chunks.
 *
 * @template {string | Uint8Array} T
 * @param {T} input
 * @param {number} size
 * @returns {T[]}
 */
function chunkBy(input, size) {
  /** @type {T[]} */
  const out = []
  for (let i = 0; i < input.length; i += size) {
    out.push(/** @type {T} */ (input.slice(i, i + size)))
  }
  return out
}

describe('Streaming scanner, pull iterator, and streamElements', () => {
  const richXml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!-- leading\r\ncomment -->',
    '<?app-pi key="val"?>',
    '<ns:Root xmlns:ns="urn:test" attr="a\r\nb&#10;c &amp; &#x20AC; Caf\u00e9">',
    '  <ns:Item id="1">Hello &lt;world&gt; \u{1F680} <![CDATA[raw & ] ]> text\r\nline2]]></ns:Item>',
    '  <ns:Empty/>',
    '  <!-- mid comment -->',
    '  <ns:Item id="2">Line1\r\nLine2\rLine3</ns:Item>',
    '</ns:Root>',
  ].join('\n')

  it('produces identical events across 1-char, 2-char, 3-char, and 7-char string chunk splits', () => {
    const baseline = coalesceEvents([...pullXml(richXml)])
    assert.ok(baseline.length > 10)
    assert.equal(baseline[0].type, 'xmldecl')

    for (const size of [1, 2, 3, 5, 7, 13, 64]) {
      const chunked = coalesceEvents([...pullXml(chunkBy(richXml, size))])
      assert.deepEqual(
        chunked,
        baseline,
        `String chunk size ${size} diverged from single-chunk baseline`
      )
    }
  })

  it('produces identical events across 1-byte, 2-byte, 3-byte, and 7-byte Uint8Array chunk splits (with BOM)', () => {
    const utf8WithBom = new Uint8Array([
      0xef,
      0xbb,
      0xbf,
      ...new TextEncoder().encode(richXml),
    ])
    const baseline = coalesceEvents([...pullXml(utf8WithBom)])

    for (const size of [1, 2, 3, 4, 7, 19]) {
      const chunked = coalesceEvents([...pullXml(chunkBy(utf8WithBom, size))])
      assert.deepEqual(
        chunked,
        baseline,
        `Byte chunk size ${size} diverged from single-chunk baseline`
      )
    }
  })

  it('supports scanXml callback API and XmlScanner.reset()', () => {
    /** @type {string[]} */
    const tags = []
    scanXml('<a x="1"><b/></a>', {
      onOpenTag(name) {
        tags.push(`+${name}`)
      },
      onCloseTag(name) {
        tags.push(`-${name}`)
      },
    })
    assert.deepEqual(tags, ['+a', '+b', '-b', '-a'])

    /** @type {string[]} */
    const seen = []
    const scanner = new XmlScanner({
      onOpenTag(name) {
        seen.push(name)
      },
    })
    scanner.write('<first/>')
    scanner.end()
    scanner.reset()
    scanner.write('<second/>')
    scanner.end()
    assert.deepEqual(seen, ['first', 'second'])
  })

  it('detects errors across split chunk boundaries with accurate line/column', () => {
    // ']]>' split across chunks inside text
    const s1 = new XmlScanner({})
    s1.write('<a>\n  hello]')
    assert.throws(
      () => s1.write(']></a>'),
      (e) =>
        e instanceof XmlError &&
        e.code === 'ERR_XML_INVALID_CDATA' &&
        e.line === 2
    )

    // '--' split across chunks inside comment
    const s2 = new XmlScanner({})
    s2.write('<a><!-- ok -')
    assert.throws(
      () => s2.write('- bad --></a>'),
      (e) => e instanceof XmlError && e.code === 'ERR_XML_INVALID_COMMENT'
    )

    // Truncated UTF-8 multi-byte sequence at EOF
    const s3 = new XmlScanner({})
    s3.write(new Uint8Array([0x3c, 0x61, 0x3e, 0xe2, 0x82])) // incomplete €
    assert.throws(
      () => s3.end(),
      (e) => e instanceof XmlError && e.code === 'ERR_XML_INVALID_UTF8'
    )

    // Exact global offset, line, and column across many consumed chunks
    const manyLines = `<root>\n${'<item/>\n'.repeat(1000)}  <bad></mismatch>\n</root>`
    /** @type {XmlError | undefined} */
    let expectedErr
    try {
      parse(manyLines)
    } catch (e) {
      expectedErr = /** @type {XmlError} */ (e)
    }
    assert.ok(expectedErr instanceof XmlError)
    assert.equal(expectedErr.code, 'ERR_XML_MISMATCHED_TAG')
    assert.equal(expectedErr.line, 1002)

    for (const chunkSize of [17, 100, 1000]) {
      const scanner = new XmlScanner({})
      /** @type {XmlError | undefined} */
      let streamErr
      try {
        for (const chunk of chunkBy(manyLines, chunkSize)) {
          scanner.write(chunk)
        }
        scanner.end()
      } catch (e) {
        streamErr = /** @type {XmlError} */ (e)
      }
      assert.ok(streamErr instanceof XmlError)
      assert.equal(streamErr.code, expectedErr.code)
      assert.equal(
        streamErr.offset,
        expectedErr.offset,
        `chunkSize=${chunkSize} offset`
      )
      assert.equal(
        streamErr.line,
        expectedErr.line,
        `chunkSize=${chunkSize} line`
      )
      assert.equal(
        streamErr.column,
        expectedErr.column,
        `chunkSize=${chunkSize} column`
      )
    }
  })

  it('streams matched elements incrementally via streamElementsSync and async streamElements', async () => {
    const camt = `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.14">
  <BkToCstmrStmt>
    <Stmt>
      <Id>STMT-1</Id>
      <Ntry>
        <NtryRef>E-1</NtryRef>
        <Amt Ccy="EUR">100.00</Amt>
        <Ustrd>Payment 1</Ustrd>
      </Ntry>
      <Ntry>
        <NtryRef>E-2</NtryRef>
        <Amt Ccy="EUR">250.50</Amt>
        <Ustrd>Payment 2a</Ustrd>
        <Ustrd>Payment 2b</Ustrd>
      </Ntry>
    </Stmt>
  </BkToCstmrStmt>
</Document>`

    let rootNs = ''
    const syncItems = [
      ...streamElementsSync(chunkBy(new TextEncoder().encode(camt), 17), {
        match: ['Document', 'BkToCstmrStmt', 'Stmt', 'Ntry'],
        stripNamespacePrefix: true,
        ignoreNamespaceDeclarations: true,
        repeatingTags: ['Ustrd'],
        onRoot(root) {
          rootNs = root.namespaces['']
        },
      }),
    ]
    assert.equal(rootNs, 'urn:iso:std:iso:20022:tech:xsd:camt.053.001.14')
    assert.equal(syncItems.length, 2)
    assert.deepEqual(syncItems[0], {
      name: 'Ntry',
      path: ['Document', 'BkToCstmrStmt', 'Stmt', 'Ntry'],
      value: {
        NtryRef: 'E-1',
        Amt: { '@_Ccy': 'EUR', '#text': '100.00' },
        Ustrd: ['Payment 1'],
      },
    })
    assert.deepEqual(syncItems[1].value, {
      NtryRef: 'E-2',
      Amt: { '@_Ccy': 'EUR', '#text': '250.50' },
      Ustrd: ['Payment 2a', 'Payment 2b'],
    })

    // Async Web ReadableStream with predicate matcher
    const bytes = new TextEncoder().encode(camt)
    const webStream = new ReadableStream({
      start(controller) {
        for (const chunk of chunkBy(bytes, 11)) {
          controller.enqueue(chunk)
        }
        controller.close()
      },
    })

    const asyncItems = []
    for await (const item of streamElements(webStream, {
      match: (_path, name) => name === 'Ntry',
      repeatingTags: ['Ustrd'],
    })) {
      asyncItems.push(item)
    }
    assert.deepEqual(asyncItems, syncItems)
  })

  it('handles chunk-split DOCTYPE with subset comments and PIs when allowDoctype: true', () => {
    const withDoctype =
      "<!DOCTYPE a [<!-- don't ] > --> <?pi ] > ?> <!ELEMENT a EMPTY>]><a/>"
    const baseline = coalesceEvents([
      ...pullXml(withDoctype, { allowDoctype: true }),
    ])
    assert.deepEqual(baseline, [
      { type: 'open', name: 'a', attributes: {}, selfClosing: true },
      { type: 'close', name: 'a' },
    ])

    // Explicit split right after '<!DOCTYPE '
    const explicitSplit = [
      ...pullXml(['<!DOCTYPE ', "a [<!-- don't ] > --> <?pi ] > ?>]><a/>"], {
        allowDoctype: true,
      }),
    ]
    assert.deepEqual(explicitSplit, baseline)

    for (const size of [1, 2, 3, 5, 7]) {
      const chunked = coalesceEvents([
        ...pullXml(chunkBy(withDoctype, size), { allowDoctype: true }),
      ])
      assert.deepEqual(chunked, baseline, `DOCTYPE chunk size ${size} failed`)
    }
  })

  it('scans very long split tags in O(n) linear time without quadratic slowdown', () => {
    const bigAttr = 'x'.repeat(512 * 1024)
    const xml = `<root data="${bigAttr}"/>`
    const chunks = chunkBy(xml, 4096)
    let capturedLen = 0
    const t0 = performance.now()
    const scanner = new XmlScanner({
      onOpenTag(_name, attrs) {
        capturedLen = attrs.data.length
      },
    })
    for (const c of chunks) scanner.write(c)
    scanner.end()
    const elapsed = performance.now() - t0
    assert.equal(capturedLen, bigAttr.length)
    assert.ok(
      elapsed < 2000,
      `Long split tag took too long (${elapsed.toFixed(1)}ms)`
    )
  })

  it('preserves colliding prefixed attributes in streamElements', () => {
    const items = [
      ...streamElementsSync(
        '<r><a type="x" xmlns:xsi="urn:u" xsi:type="y"/></r>',
        {
          match: 'a',
          stripNamespacePrefix: true,
          ignoreNamespaceDeclarations: true,
        }
      ),
    ]
    assert.deepEqual(items[0].value, { '@_type': 'x', '@_xsi:type': 'y' })
  })

  it('cancels a non-async-iterable ReadableStream fallback when stopping early', async () => {
    let cancelled = false
    const chunks = ['<r><item>1</item>', '<item>2</item>', '<item>3</item></r>']
    let idx = 0
    const fakeStream = {
      getReader() {
        return {
          read() {
            if (idx < chunks.length) {
              return Promise.resolve({ done: false, value: chunks[idx++] })
            }
            return Promise.resolve({ done: true, value: undefined })
          },
          cancel() {
            cancelled = true
            return Promise.resolve()
          },
          releaseLock() {
            // noop
          },
        }
      },
    }

    const got = []
    for await (const el of streamElements(/** @type {any} */ (fakeStream), {
      match: 'item',
    })) {
      got.push(el.value)
      break
    }
    assert.deepEqual(got, ['1'])
    assert.equal(cancelled, true)
  })
})
