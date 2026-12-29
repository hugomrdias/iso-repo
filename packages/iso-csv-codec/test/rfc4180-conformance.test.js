import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  CsvError,
  parse,
  parseObjects,
  semicolonCsvOptions,
  strictCsvOptions,
  stringify,
  tsvOptions,
} from '../src/index.js'

const enc = new TextEncoder()

describe('RFC 4180 CSV & TSV conformance', () => {
  it('handles empty input, single fields, and CRLF / LF / CR / mixed line endings', () => {
    assert.deepEqual(parse(''), [])
    assert.deepEqual(parse(new Uint8Array(0)), [])
    assert.deepEqual(parseObjects(''), [])
    assert.deepEqual(parseObjects('a,b\r\n'), [])

    assert.deepEqual(parse('a,b,c\r\n1,2,3\r\n'), [
      ['a', 'b', 'c'],
      ['1', '2', '3'],
    ])
    assert.deepEqual(parse('a,b,c\n1,2,3\n'), [
      ['a', 'b', 'c'],
      ['1', '2', '3'],
    ])
    assert.deepEqual(parse('a,b,c\r1,2,3\r'), [
      ['a', 'b', 'c'],
      ['1', '2', '3'],
    ])
    assert.deepEqual(parse('a,b,c\n1,2,3'), [
      ['a', 'b', 'c'],
      ['1', '2', '3'],
    ])
    assert.deepEqual(parse('a\nb\r\nc\rd'), [['a'], ['b'], ['c'], ['d']])
  })

  it('preserves trailing delimiters, empty fields, and handles skipEmptyLines modes', () => {
    assert.deepEqual(parse('a,b,\n'), [['a', 'b', '']])
    assert.deepEqual(parse('a,b,'), [['a', 'b', '']])
    assert.deepEqual(parse(','), [['', '']])
    assert.deepEqual(parse(',,\n'), [['', '', '']])
    assert.deepEqual(parse('"a","b",'), [['a', 'b', '']])
    assert.deepEqual(parse('"a","b",\n'), [['a', 'b', '']])

    assert.deepEqual(parse('\n'), [['']])
    assert.deepEqual(parse('\n', { skipEmptyLines: true }), [])
    assert.deepEqual(parse('a,b\n\nc,d\n'), [['a', 'b'], [''], ['c', 'd']])
    assert.deepEqual(parse('a,b\n\nc,d\n', { skipEmptyLines: true }), [
      ['a', 'b'],
      ['c', 'd'],
    ])
    assert.deepEqual(parse('a,b\n   \n\t\nc,d\n', { skipEmptyLines: true }), [
      ['a', 'b'],
      ['   '],
      ['\t'],
      ['c', 'd'],
    ])
    assert.deepEqual(
      parse('a,b\n   \n\t \nc,d\n', { skipEmptyLines: 'greedy' }),
      [
        ['a', 'b'],
        ['c', 'd'],
      ]
    )
    // Quoted empty field is NOT an empty line even with skipEmptyLines
    assert.deepEqual(parse('""\n', { skipEmptyLines: true }), [['']])
    assert.deepEqual(parse('""\n', { skipEmptyLines: 'greedy' }), [['']])
    // In TSV, a tab-only line has 2 empty fields, not blank whitespace
    assert.deepEqual(
      parse('a\tb\n\t\nc\td\n', { ...tsvOptions, skipEmptyLines: 'greedy' }),
      [
        ['a', 'b'],
        ['', ''],
        ['c', 'd'],
      ]
    )
  })

  it('parses quoted fields with delimiters, escaped quotes, and multiline newlines', () => {
    const csv = [
      'id,name,notes',
      '1,"Smith, John","Line 1\r\nLine 2"',
      '2,"He said ""Hello""","Multi\nLine\rField"',
      '3,"""""",""""',
      '4,"",plain',
    ].join('\r\n')

    assert.deepEqual(parse(csv), [
      ['id', 'name', 'notes'],
      ['1', 'Smith, John', 'Line 1\r\nLine 2'],
      ['2', 'He said "Hello"', 'Multi\nLine\rField'],
      ['3', '""', '"'],
      ['4', '', 'plain'],
    ])

    assert.deepEqual(parseObjects(csv), [
      { id: '1', name: 'Smith, John', notes: 'Line 1\r\nLine 2' },
      { id: '2', name: 'He said "Hello"', notes: 'Multi\nLine\rField' },
      { id: '3', name: '""', notes: '"' },
      { id: '4', name: '', notes: 'plain' },
    ])
  })

  it('handles UTF-8 BOM on string and Uint8Array inputs', () => {
    const withBomStr = '\uFEFFid,amount\n1,12.50\n'
    const withBomBytes = new Uint8Array([
      0xef,
      0xbb,
      0xbf,
      ...enc.encode('id,amount\n1,12.50\n'),
    ])

    assert.deepEqual(parse(withBomStr), [
      ['id', 'amount'],
      ['1', '12.50'],
    ])
    assert.deepEqual(parse(withBomBytes), [
      ['id', 'amount'],
      ['1', '12.50'],
    ])
    assert.deepEqual(parseObjects(withBomBytes), [{ id: '1', amount: '12.50' }])

    // Opt-out of BOM stripping
    assert.deepEqual(parse(withBomStr, { bom: false }), [
      ['\uFEFFid', 'amount'],
      ['1', '12.50'],
    ])
    assert.deepEqual(parse(withBomBytes, { bom: false }), [
      ['\uFEFFid', 'amount'],
      ['1', '12.50'],
    ])
  })

  it('handles Unicode, CJK, and astral emoji in both quoted and unquoted fields', () => {
    const csv = 'city,note\nSão Paulo,"Café € 12,50 🚀"\n東京,こんにちは\n'
    const bytes = enc.encode(csv)
    assert.deepEqual(parseObjects(bytes), [
      { city: 'São Paulo', note: 'Café € 12,50 🚀' },
      { city: '東京', note: 'こんにちは' },
    ])
  })

  it('preserves exact strings by default and supports opt-in cast', () => {
    const csv = 'id,amount,active,empty,quotedNum\n00123,1234.5600,true,,"42"\n'
    assert.deepEqual(parseObjects(csv), [
      {
        id: '00123',
        amount: '1234.5600',
        active: 'true',
        empty: '',
        quotedNum: '42',
      },
    ])

    /** @type {Array<{ row: number, column: number, header?: string, quoted: boolean }>} */
    const contexts = []
    const casted = parseObjects(csv, {
      cast(value, ctx) {
        contexts.push(ctx)
        if (!ctx.quoted && ctx.header === 'amount') return Number(value)
        if (!ctx.quoted && value === 'true') return true
        return value
      },
    })
    assert.deepEqual(casted, [
      {
        id: '00123',
        amount: 1234.56,
        active: true,
        empty: '',
        quotedNum: '42',
      },
    ])
    assert.deepEqual(contexts, [
      { row: 1, column: 0, header: 'id', quoted: false },
      { row: 1, column: 1, header: 'amount', quoted: false },
      { row: 1, column: 2, header: 'active', quoted: false },
      { row: 1, column: 3, header: 'empty', quoted: false },
      { row: 1, column: 4, header: 'quotedNum', quoted: true },
    ])
  })

  it('supports trim, comments, TSV, semicolon CSV, and relaxed quote mode', () => {
    assert.deepEqual(parse(' a , " b " , c \n', { trim: true }), [
      ['a', ' b ', 'c'],
    ])
    assert.deepEqual(
      parse('# header comment\na,b\n# middle comment\n1,2\n', { comment: '#' }),
      [
        ['a', 'b'],
        ['1', '2'],
      ]
    )
    assert.deepEqual(
      parseObjects('# meta\na,b\n# skip\n1,#not-comment\n', { comment: '#' }),
      [{ a: '1', b: '#not-comment' }]
    )

    // TSV preset
    const tsv = 'date\tdesc\tamount\n2026-07-20\t"Tab\there"\t100.00\n'
    assert.deepEqual(parseObjects(tsv, tsvOptions), [
      { date: '2026-07-20', desc: 'Tab\there', amount: '100.00' },
    ])

    // Unquoted raw TSV (`quote: false`) treats " as literal
    assert.deepEqual(parse('a\t5" pipe\n', { delimiter: '\t', quote: false }), [
      ['a', '5" pipe'],
    ])

    // Semicolon European CSV preset
    const euro = 'Date;Merchant;Amount\n2026-07-20;"Café; Central";12,50\n'
    assert.deepEqual(parseObjects(euro, semicolonCsvOptions), [
      { Date: '2026-07-20', Merchant: 'Café; Central', Amount: '12,50' },
    ])

    // Relaxed quote mode
    assert.deepEqual(parse('a"b,"c"d,"unclosed', { strictQuotes: false }), [
      ['a"b', 'cd', 'unclosed'],
    ])
  })

  it('supports explicit headers, transformHeader, ragged rows, and strictCsvOptions', () => {
    assert.deepEqual(parseObjects('1,2\n3,4\n', { headers: ['x', 'y'] }), [
      { x: '1', y: '2' },
      { x: '3', y: '4' },
    ])

    assert.deepEqual(
      parseObjects(' First Name , Last Name \nAda,Lovelace\n', {
        transformHeader: (h) => h.trim().toLowerCase().replaceAll(' ', '_'),
      }),
      [{ first_name: 'Ada', last_name: 'Lovelace' }]
    )

    // Ragged rows in default mode
    assert.deepEqual(parseObjects('a,b,c\n1,2\n1,2,3,4\n'), [
      { a: '1', b: '2', c: '' },
      { a: '1', b: '2', c: '3' },
    ])

    // strictCsvOptions rejects ragged rows and duplicate headers
    assert.throws(
      () => parseObjects('a,b,c\n1,2\n', strictCsvOptions),
      (err) => err instanceof CsvError && err.code === 'ERR_CSV_COLUMN_MISMATCH'
    )
    assert.throws(
      () => parseObjects('a,b\n1,2,3\n', strictCsvOptions),
      (err) => err instanceof CsvError && err.code === 'ERR_CSV_COLUMN_MISMATCH'
    )
    assert.throws(
      () => parseObjects('a,a\n1,2\n', strictCsvOptions),
      (err) =>
        err instanceof CsvError && err.code === 'ERR_CSV_DUPLICATE_HEADER'
    )

    // Round-trip complex rows through stringify -> parse
    const rows = [
      ['h1', 'h2', 'h3'],
      ['simple', 'with,comma', 'with "quotes"'],
      ['line1\nline2', 'line1\r\nline2', ''],
    ]
    assert.deepEqual(parse(stringify(rows)), rows)
  })
})
