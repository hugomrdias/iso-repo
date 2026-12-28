import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  CsvError,
  parse,
  parseObjects,
  stringifyObjects,
} from '../src/index.js'
import {
  CsvScanner,
  createCsvParseStream,
  streamObjects,
  streamObjectsSync,
  streamRows,
  streamRowsSync,
} from '../src/scanner.js'

const enc = new TextEncoder()

/**
 * @param {() => unknown} fn
 * @param {string} code
 */
function assertErrorCode(fn, code) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof CsvError, `Expected CsvError, got ${err}`)
    assert.equal(err.code, code)
    return true
  })
}

describe('CSV security invariants, DoS bounds, and privacy-safe errors', () => {
  it('enforces maxBytes on Uint8Array, ASCII string, multi-byte UTF-8 string, and streaming', async () => {
    const ascii = 'a,b\n1,2\n' // 8 bytes
    assert.deepEqual(parse(ascii, { maxBytes: 8 }), [
      ['a', 'b'],
      ['1', '2'],
    ])
    assertErrorCode(() => parse(ascii, { maxBytes: 7 }), 'max-bytes')
    assertErrorCode(
      () => parse(enc.encode(ascii), { maxBytes: 7 }),
      'max-bytes'
    )
    assertErrorCode(() => parseObjects(ascii, { maxBytes: 7 }), 'max-bytes')

    // Multi-byte UTF-8: '€' is 1 char, 3 UTF-8 bytes -> 'a,€' is 3 chars, 5 bytes
    assert.deepEqual(parse('a,€', { maxBytes: 5 }), [['a', '€']])
    assertErrorCode(() => parse('a,€', { maxBytes: 4 }), 'max-bytes')

    // Streaming maxBytes enforced mid-stream
    assertErrorCode(
      () => [...streamRowsSync(['a,b\n', '1,2\n', '3,4\n'], { maxBytes: 10 })],
      'max-bytes'
    )
    await assert.rejects(
      async () => {
        for await (const _ of streamRows(
          [enc.encode('a,b\n'), enc.encode('1,2\n'), enc.encode('3,4\n')],
          { maxBytes: 10 }
        )) {
          // consume
        }
      },
      (err) => err instanceof CsvError && err.code === 'max-bytes'
    )
  })

  it('enforces maxRows, maxColumns, and maxFieldLength across one-shot and streaming APIs', () => {
    // maxRows
    assert.equal(parse('a\nb\nc\n', { maxRows: 3 }).length, 3)
    assertErrorCode(() => parse('a\nb\nc\nd\n', { maxRows: 3 }), 'max-rows')
    assert.equal(parseObjects('h\n1\n2\n', { maxRows: 2 }).length, 2)
    assertErrorCode(
      () => parseObjects('h\n1\n2\n3\n', { maxRows: 2 }),
      'max-rows'
    )
    assertErrorCode(
      () => [...streamRowsSync(['a\nb\nc\nd\n'], { maxRows: 3 })],
      'max-rows'
    )
    assertErrorCode(
      () => [...streamObjectsSync(['h\n1\n2\n3\n'], { maxRows: 2 })],
      'max-rows'
    )

    // maxColumns
    assert.deepEqual(parse('a,b,c', { maxColumns: 3 }), [['a', 'b', 'c']])
    assertErrorCode(() => parse('a,b,c,d', { maxColumns: 3 }), 'max-columns')
    assertErrorCode(
      () => parse('"a","b","c","d"', { maxColumns: 3 }),
      'max-columns'
    )
    assertErrorCode(
      () => parseObjects('h1,h2\n1,2,3,4\n', { maxColumns: 3 }),
      'max-columns'
    )
    assertErrorCode(
      () => parseObjects('h1,h2,h3,h4\n1,2,3,4\n', { maxColumns: 3 }),
      'max-columns'
    )
    assertErrorCode(
      () => [...streamRowsSync(['a,b,c,d\n'], { maxColumns: 3 })],
      'max-columns'
    )

    // maxFieldLength (unquoted, quoted, doubled quotes, and streaming without newlines)
    assert.deepEqual(parse('12345,abcde', { maxFieldLength: 5 }), [
      ['12345', 'abcde'],
    ])
    assertErrorCode(
      () => parse('123456,a', { maxFieldLength: 5 }),
      'max-field-length'
    )
    assertErrorCode(
      () => parse('"123456"', { maxFieldLength: 5 }),
      'max-field-length'
    )
    // "a""b""c" unescapes to a"b"c (length 5) -> passes at 5, fails at 4
    assert.deepEqual(parse('"a""b""c"', { maxFieldLength: 5 }), [['a"b"c']])
    assertErrorCode(
      () => parse('"a""b""c"', { maxFieldLength: 4 }),
      'max-field-length'
    )
    assertErrorCode(
      () => parseObjects('h\n123456\n', { maxFieldLength: 5 }),
      'max-field-length'
    )
    assertErrorCode(
      () => [...streamRowsSync(['123', '456'], { maxFieldLength: 5 })],
      'max-field-length'
    )
  })

  it('strictly validates RFC 4180 quotes across one-shot and streaming parsers', () => {
    // Unclosed quote
    assertErrorCode(() => parse('"unclosed'), 'unclosed-quote')
    assertErrorCode(() => parse('a,"unclosed\nline2'), 'unclosed-quote')
    assertErrorCode(() => parseObjects('h\n"unclosed'), 'unclosed-quote')
    assertErrorCode(
      () => [...streamRowsSync(['"un', 'closed'])],
      'unclosed-quote'
    )

    // Stray quote inside unquoted field
    assertErrorCode(() => parse('a"b,c'), 'unexpected-quote')
    assertErrorCode(() => parse(' "leadingSpace",b'), 'unexpected-quote')
    assertErrorCode(() => parseObjects('h1,h2\na"b,c\n'), 'unexpected-quote')
    assertErrorCode(
      () => [...streamRowsSync(['a', '"b,c\n'])],
      'unexpected-quote'
    )

    // Non-delimiter character after closing quote
    assertErrorCode(() => parse('"abc"x,d'), 'invalid-closing-quote')
    assertErrorCode(() => parse('"abc" ,d'), 'invalid-closing-quote')
    assertErrorCode(
      () => parseObjects('h1,h2\n"abc"x,d\n'),
      'invalid-closing-quote'
    )
    assertErrorCode(
      () => [...streamRowsSync(['"abc"', 'x,d\n'])],
      'invalid-closing-quote'
    )
  })

  it('rejects invalid UTF-8 byte sequences in one-shot and streaming modes', () => {
    const badVectors = [
      new Uint8Array([0x61, 0x2c, 0xff]), // invalid byte
      new Uint8Array([0xc0, 0xaf]), // overlong slash
      new Uint8Array([0xed, 0xa0, 0x80]), // UTF-8 surrogate
      new Uint8Array([0xf4, 0x90, 0x80, 0x80]), // > U+10FFFF
      new Uint8Array([0xe2, 0x82]), // truncated multi-byte at EOF
    ]

    for (const vec of badVectors) {
      assertErrorCode(() => parse(vec), 'invalid-utf8')
      assertErrorCode(() => parseObjects(vec), 'invalid-utf8')
      assertErrorCode(() => [...streamRowsSync([vec])], 'invalid-utf8')
    }
  })

  it('is immune to prototype pollution (__proto__, constructor, prototype, toString)', async () => {
    const csv =
      '__proto__,constructor,prototype,toString,hasOwnProperty\npolluted,ctor,proto,str,own\n'

    const checkRecord = (
      /** @type {any} */ rec,
      /** @type {boolean} */ isNullProto
    ) => {
      assert.equal(/** @type {any} */ ({}).polluted, undefined)
      assert.equal(
        Object.getPrototypeOf(rec),
        isNullProto ? null : Object.prototype
      )
      assert.ok(Object.hasOwn(rec, '__proto__'))
      assert.equal(
        Object.getOwnPropertyDescriptor(rec, '__proto__')?.value,
        'polluted'
      )
      assert.equal(
        Object.getOwnPropertyDescriptor(rec, 'constructor')?.value,
        'ctor'
      )
      assert.equal(
        Object.getOwnPropertyDescriptor(rec, 'prototype')?.value,
        'proto'
      )
      assert.equal(rec.toString, 'str')
      assert.equal(rec.hasOwnProperty, 'own')
    }

    checkRecord(parseObjects(csv)[0], false)
    checkRecord(parseObjects(csv, { nullPrototype: true })[0], true)
    checkRecord([...streamObjectsSync(csv)][0], false)

    const streamed = []
    for await (const rec of streamObjects([csv])) streamed.push(rec)
    checkRecord(streamed[0], false)

    // Also via Web TransformStream
    const rs = new ReadableStream({
      start(c) {
        c.enqueue(csv)
        c.close()
      },
    }).pipeThrough(createCsvParseStream({ objects: true }))
    const reader = rs.getReader()
    const first = await reader.read()
    checkRecord(first.value, false)
    reader.releaseLock()

    // Quoted row with unsafe headers also stays safe
    const quotedCsv = '__proto__,constructor\n"p1","c1"\n'
    const qRec = parseObjects(quotedCsv)[0]
    assert.equal(Object.getPrototypeOf(qRec), Object.prototype)
    assert.equal(
      Object.getOwnPropertyDescriptor(qRec, '__proto__')?.value,
      'p1'
    )

    // stringifyObjects must never leak inherited Object.prototype properties
    assert.equal(
      stringifyObjects([{ a: '1' }], {
        columns: ['a', 'toString', 'constructor'],
        newline: '\n',
      }),
      'a,toString,constructor\n1,,\n'
    )
  })

  it('never leaks private cell values or header names in CsvError messages', () => {
    const secret = 'PT50-SECRET-IBAN-9999'

    assert.throws(
      () => parse(`ok,ok\n1,"${secret}`),
      (err) => {
        assert.ok(err instanceof CsvError)
        assert.equal(err.code, 'unclosed-quote')
        assert.equal(err.row, 2)
        assert.equal(err.column, 2)
        assert.ok(err.offset > 0)
        assert.equal(err.message.includes(secret), false)
        return true
      }
    )

    assert.throws(
      () => parse(`ok\n${secret}"bad`),
      (err) => {
        assert.ok(err instanceof CsvError)
        assert.equal(err.code, 'unexpected-quote')
        assert.equal(err.row, 2)
        assert.equal(err.column, 1)
        assert.equal(err.message.includes(secret), false)
        return true
      }
    )

    assert.throws(
      () =>
        parseObjects(`${secret},${secret}\n1,2\n`, {
          rejectDuplicateHeaders: true,
        }),
      (err) => {
        assert.ok(err instanceof CsvError)
        assert.equal(err.code, 'duplicate-header')
        assert.equal(err.row, 1)
        assert.equal(err.column, 2)
        assert.equal(err.message.includes(secret), false)
        return true
      }
    )
  })

  it('validates invalid options and post-finish scanner misuse', () => {
    assertErrorCode(() => parse('a', { delimiter: ',,' }), 'invalid-options')
    assertErrorCode(() => parse('a', { delimiter: '\n' }), 'invalid-options')
    assertErrorCode(
      () => parse('a', { delimiter: ',', quote: ',' }),
      'invalid-options'
    )
    assertErrorCode(() => parse('a', { comment: ',' }), 'invalid-options')
    assertErrorCode(() => parse('a', { maxBytes: 0 }), 'invalid-options')
    assertErrorCode(() => parse('a', { maxRows: -5 }), 'invalid-options')
    assertErrorCode(() => parse('a', { maxColumns: 1.5 }), 'invalid-options')
    assertErrorCode(
      () => parse('a', { maxFieldLength: Number.NaN }),
      'invalid-options'
    )
    assertErrorCode(() => parse('a', { maxCells: 0 }), 'invalid-options')
    assertErrorCode(() => parse('a', { maxCells: -1 }), 'invalid-options')
    assertErrorCode(() => parse('a', { maxCells: 1.5 }), 'invalid-options')
    assertErrorCode(() => parse(/** @type {any} */ (123)), 'invalid-options')

    const scanner = new CsvScanner()
    scanner.finish()
    assertErrorCode(() => scanner.update('a,b\n'), 'invalid-options')
  })

  it('enforces maxCells against wide-header ragged-row amplification across all parsers', async () => {
    const header = Array.from({ length: 1000 }, (_, i) => `c${i}`).join(',')
    const body = 'x\n'.repeat(10) // 10 rows x 1000 header cells = 10,000 materialized properties
    const amplified = `${header}\n${body}`

    assert.equal(parseObjects(amplified, { maxCells: 10_000 }).length, 10)
    assertErrorCode(
      () => parseObjects(amplified, { maxCells: 5_000 }),
      'max-cells'
    )
    assertErrorCode(
      () => [...streamObjectsSync(amplified, { maxCells: 5_000 })],
      'max-cells'
    )
    await assert.rejects(
      async () => {
        for await (const _ of streamObjects([amplified], { maxCells: 5_000 })) {
          // consume
        }
      },
      (err) => err instanceof CsvError && err.code === 'max-cells'
    )
    await assert.rejects(
      async () => {
        const rs = new ReadableStream({
          start(c) {
            c.enqueue(amplified)
            c.close()
          },
        }).pipeThrough(createCsvParseStream({ objects: true, maxCells: 5_000 }))
        const reader = rs.getReader()
        try {
          while (!(await reader.read()).done) {
            // consume
          }
        } finally {
          reader.releaseLock()
        }
      },
      (err) => err instanceof CsvError && err.code === 'max-cells'
    )

    // Array parsers also enforce maxCells before parsing/casting excess columns in a row
    let unquotedCasts = 0
    assertErrorCode(
      () =>
        parse('a,b,c,d,e\n', {
          maxCells: 3,
          cast: (v) => {
            unquotedCasts++
            return v
          },
        }),
      'max-cells'
    )
    assert.equal(unquotedCasts, 3)

    let quotedCasts = 0
    assertErrorCode(
      () =>
        parse('"a","b","c","d","e"\n', {
          maxCells: 3,
          cast: (v) => {
            quotedCasts++
            return v
          },
        }),
      'max-cells'
    )
    assert.equal(quotedCasts, 3)

    let streamCasts = 0
    assertErrorCode(
      () => [
        ...streamRowsSync('a,b,c,d,e\n', {
          maxCells: 3,
          cast: (v) => {
            streamCasts++
            return v
          },
        }),
      ],
      'max-cells'
    )
    assert.equal(streamCasts, 3)
  })

  it('parses delimiter-free 1-column CSVs in linear O(N) time', () => {
    const rows = 100_000
    const singleCol = `h\n${'a\n'.repeat(rows)}`
    const t0 = performance.now()
    const parsedRows = parse(singleCol)
    const parsedObjs = parseObjects(singleCol)
    let streamed = 0
    for (const _ of streamRowsSync(singleCol)) streamed++
    const elapsedMs = performance.now() - t0

    assert.equal(parsedRows.length, rows + 1)
    assert.equal(parsedObjs.length, rows)
    assert.equal(streamed, rows + 1)
    assert.ok(
      elapsedMs < 3000,
      `Expected linear O(N) parsing under 3000ms, took ${elapsedMs.toFixed(1)}ms`
    )
  })
})
