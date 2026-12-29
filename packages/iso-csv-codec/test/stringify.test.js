import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  CsvError,
  parse,
  parseObjects,
  semicolonCsvOptions,
  tsvOptions,
} from '../src/index.js'
import { CsvWriter, stringify, stringifyObjects } from '../src/stringify.js'

describe('RFC 4180 CSV & TSV serializer and CsvWriter', () => {
  it('serializes rows with minimal RFC 4180 quoting and custom delimiters/newlines', () => {
    assert.equal(stringify([]), '')
    assert.equal(
      stringify([
        ['a', 'b', 'c'],
        ['1', '2,3', '4"5'],
        ['line1\nline2', 'line1\rline2', ''],
      ]),
      'a,b,c\r\n1,"2,3","4""5"\r\n"line1\nline2","line1\rline2",\r\n'
    )

    assert.equal(
      stringify(
        [
          ['a', 'b'],
          ['1', '2'],
        ],
        { newline: '\n', trailingNewline: false }
      ),
      'a,b\n1,2'
    )

    assert.equal(
      stringify([['a', 'b']], { quoteAll: true, newline: '\n' }),
      '"a","b"\n'
    )

    assert.equal(
      stringify([['a', 'b']], { bom: true, newline: '\n' }),
      '\uFEFFa,b\n'
    )

    assert.equal(
      stringify(
        [
          ['1', '2'],
          ['3', '4'],
        ],
        { columns: ['x', 'y'], header: true, newline: '\n' }
      ),
      'x,y\n1,2\n3,4\n'
    )
  })

  it('serializes objects with inferred or explicit columns and coerces standard JS types', () => {
    const dt = new Date('2026-07-20T12:00:00.000Z')
    const out = stringifyObjects(
      [
        { id: 1, big: 9007199254740993n, ok: true, at: dt, miss: null },
        { id: 2, big: undefined, ok: false, at: 'raw', extra: 'ignored' },
      ],
      { newline: '\n' }
    )
    assert.equal(
      out,
      'id,big,ok,at,miss\n1,9007199254740993,true,2026-07-20T12:00:00.000Z,\n2,,false,raw,\n'
    )

    // Explicit column subset / reorder & header-only empty list
    assert.equal(
      stringifyObjects([{ a: '1', b: '2', c: '3' }], {
        columns: ['c', 'a'],
        newline: '\n',
      }),
      'c,a\n3,1\n'
    )
    assert.equal(
      stringifyObjects([], { columns: ['a', 'b'], newline: '\n' }),
      'a,b\n'
    )
    assert.equal(stringifyObjects([]), '')

    // Custom formatValue
    assert.equal(
      stringifyObjects([{ price: 12.5 }], {
        newline: '\n',
        formatValue: (v, ctx) =>
          ctx.header === 'price' ? Number(v).toFixed(2) : String(v ?? ''),
      }),
      'price\n12.50\n'
    )
  })

  it('neutralizes CSV formula injection for =, +, -, @, \\t, and \\r when escapeFormulas is enabled', () => {
    const rows = [
      [
        "=CMD|' /C calc'!A0",
        '+1+1',
        '-2+3',
        '@SUM(1+1)',
        '\t=1+1',
        '\r=1+1',
        'safe',
        '',
      ],
    ]

    const escaped = stringify(rows, { escapeFormulas: true, newline: '\n' })
    const parsed = parse(escaped)
    assert.deepEqual(parsed, [
      [
        "'=CMD|' /C calc'!A0",
        "'+1+1",
        "'-2+3",
        "'@SUM(1+1)",
        "'\t=1+1",
        "'\r=1+1",
        'safe',
        '',
      ],
    ])

    // Formula containing delimiter still gets RFC 4180 quoted after prefixing
    assert.equal(
      stringify([['=SUM(A1,B1)']], { escapeFormulas: true, newline: '\n' }),
      '"\'=SUM(A1,B1)"\n'
    )

    // Leading BOM (\uFEFF) cannot bypass formula-injection neutralization
    const bomBypass = [
      [
        '\uFEFF=1+1',
        '\uFEFF\uFEFF+CMD',
        '\uFEFF-2+3',
        '\uFEFF@SUM(1,2)',
        '\uFEFF\tcmd',
        '\uFEFF\rcmd',
        '\uFEFFsafe',
      ],
    ]
    assert.deepEqual(
      parse(stringify(bomBypass, { escapeFormulas: true, newline: '\n' })),
      [
        [
          "'\uFEFF=1+1",
          "'\uFEFF\uFEFF+CMD",
          "'\uFEFF-2+3",
          "'\uFEFF@SUM(1,2)",
          "'\uFEFF\tcmd",
          "'\uFEFF\rcmd",
          '\uFEFFsafe',
        ],
      ]
    )

    // Leading \n formula bypass is escaped, while native JS numbers/bigints stay numeric
    assert.deepEqual(
      parse(
        stringify([['\n=1+1', -5, -42n, '-5']], {
          escapeFormulas: true,
          newline: '\n',
        })
      ),
      [["'\n=1+1", '-5', '-42', "'-5"]]
    )
    assert.deepEqual(
      parseObjects(
        stringifyObjects([{ n: -12.5, s: '-12.5', b: -99n }], {
          escapeFormulas: true,
          newline: '\n',
        })
      ),
      [{ n: '-12.5', s: "'-12.5", b: '-99' }]
    )
  })

  it('preserves singleton empty rows on round-trip with trailingNewline true and false', () => {
    assert.equal(
      stringify([['a'], ['']], { trailingNewline: false }),
      'a\r\n""'
    )
    assert.deepEqual(
      parse(stringify([['a'], ['']], { trailingNewline: false })),
      [['a'], ['']]
    )
    assert.deepEqual(
      parse(stringify([['a'], ['']], { trailingNewline: true })),
      [['a'], ['']]
    )
    assert.equal(stringify([['']], { trailingNewline: false }), '""')
    assert.deepEqual(parse(stringify([['']], { trailingNewline: false })), [
      [''],
    ])
    assert.deepEqual(
      parseObjects(stringifyObjects([{ a: '' }], { trailingNewline: false })),
      [{ a: '' }]
    )
  })

  it('quotes leading U+FEFF in cell (0, 0) when bom is false so parse() preserves it', () => {
    assert.equal(stringify([['\uFEFFabc']]), '"\uFEFFabc"\r\n')
    assert.deepEqual(parse(stringify([['\uFEFFabc']])), [['\uFEFFabc']])
    assert.deepEqual(parseObjects(stringifyObjects([{ '\uFEFFid': '1' }])), [
      { '\uFEFFid': '1' },
    ])
    assert.equal(
      stringifyObjects([{ a: '\uFEFFabc' }], { header: false }),
      '"\uFEFFabc"\r\n'
    )

    const writer = new CsvWriter()
    writer.writeRow(['\uFEFFabc', 'x'])
    assert.equal(writer.toString(), '"\uFEFFabc",x\r\n')
    assert.deepEqual(parse(writer.toString()), [['\uFEFFabc', 'x']])

    // When bom: true, document BOM precedes cell value so round-trip still preserves it
    assert.deepEqual(parse(stringify([['\uFEFFabc']], { bom: true })), [
      ['\uFEFFabc'],
    ])
  })

  it('supports TSV, semicolon CSV, unquoted mode, and CsvWriter', () => {
    const records = [{ a: 'hello\tworld', b: '12;34' }]
    const tsv = stringifyObjects(records, tsvOptions)
    assert.deepEqual(parseObjects(tsv, tsvOptions), records)

    const semi = stringifyObjects(records, semicolonCsvOptions)
    assert.deepEqual(parseObjects(semi, semicolonCsvOptions), records)

    // Unquoted mode succeeds for clean data and throws on delimiter/newline
    assert.equal(
      stringify([['a', '5" pipe']], {
        delimiter: '\t',
        quote: false,
        newline: '\n',
      }),
      'a\t5" pipe\n'
    )
    assert.throws(
      () => stringify([['a\tb']], { delimiter: '\t', quote: false }),
      (err) =>
        err instanceof CsvError && err.code === 'ERR_CSV_SERIALIZATION_ERROR'
    )

    // CsvWriter chainable API + toBytes + reset
    const writer = new CsvWriter({ bom: true, newline: '\n' })
    writer
      .writeHeader(['id', 'name'])
      .writeRow(['1', 'Ada'])
      .writeRows([['2', 'Grace']])
      .writeObject({ id: '3', name: 'Linus' })
      .writeObjects([{ id: '4', name: 'Alan' }])

    const text = writer.toString()
    assert.equal(text, '\uFEFFid,name\n1,Ada\n2,Grace\n3,Linus\n4,Alan\n')
    const bytes = writer.toBytes()
    assert.equal(bytes[0], 0xef)
    assert.equal(bytes[1], 0xbb)
    assert.equal(bytes[2], 0xbf)
    assert.deepEqual(parseObjects(bytes), [
      { id: '1', name: 'Ada' },
      { id: '2', name: 'Grace' },
      { id: '3', name: 'Linus' },
      { id: '4', name: 'Alan' },
    ])

    writer.reset()
    assert.equal(writer.toString(), '')
  })

  it('rejects non-serializable values and malformed inputs', () => {
    assert.throws(
      () => stringify([[new Date('invalid')]]),
      (err) =>
        err instanceof CsvError && err.code === 'ERR_CSV_SERIALIZATION_ERROR'
    )
    assert.throws(
      () => stringify([[Symbol('x')]]),
      (err) =>
        err instanceof CsvError && err.code === 'ERR_CSV_SERIALIZATION_ERROR'
    )
    assert.throws(
      () => stringify(/** @type {any} */ (['not-a-row'])),
      (err) =>
        err instanceof CsvError && err.code === 'ERR_CSV_SERIALIZATION_ERROR'
    )
    assert.throws(
      () => stringifyObjects(/** @type {any} */ ([null])),
      (err) =>
        err instanceof CsvError && err.code === 'ERR_CSV_SERIALIZATION_ERROR'
    )
  })
})
