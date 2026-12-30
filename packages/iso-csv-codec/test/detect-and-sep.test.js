import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  CsvError,
  detectDelimiter,
  parse,
  parseObjects,
  strictCsvOptions,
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
    assert.ok(CsvError.is(err), `Expected CsvError, got ${err}`)
    assert.equal(err.code, code)
    return true
  })
}

/**
 * Split a `Uint8Array` into fixed-size chunks.
 *
 * @param {Uint8Array} bytes
 * @param {number} size
 * @returns {Uint8Array[]}
 */
function chunkBytes(bytes, size) {
  /** @type {Uint8Array[]} */
  const chunks = []
  for (let i = 0; i < bytes.byteLength; i += size) {
    chunks.push(bytes.subarray(i, Math.min(bytes.byteLength, i + size)))
  }
  return chunks
}

/**
 * Split a `string` into fixed-size chunks.
 *
 * @param {string} str
 * @param {number} size
 * @returns {string[]}
 */
function chunkString(str, size) {
  /** @type {string[]} */
  const chunks = []
  for (let i = 0; i < str.length; i += size) {
    chunks.push(str.slice(i, i + size))
  }
  return chunks
}

/**
 * Collect all items from a Web `ReadableStream`.
 *
 * @template T
 * @param {ReadableStream<T>} stream
 * @returns {Promise<T[]>}
 */
async function collectStream(stream) {
  const reader = stream.getReader()
  /** @type {T[]} */
  const out = []
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      out.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return out
}

describe('detectDelimiter()', () => {
  it('detects European semicolon CSV with decimal commas, TSV, pipe, and comma CSV', () => {
    const euBank = [
      'Date;Description;Amount',
      '2025-01-01;Coffee Shop;4,50',
      '2025-01-02;Supermarket;123,45',
      '2025-01-03;Salary;2500,00',
    ].join('\r\n')
    assert.equal(detectDelimiter(euBank), ';')
    assert.equal(detectDelimiter(enc.encode(euBank)), ';')

    // Headerless rows where comma count per line exceeds semicolon count:
    // both produce 2 consistent multi-column rows, and ';' wins ties over ','.
    const decimalOnly = '1,50;2,75\n3,10;4,25\n'
    assert.equal(detectDelimiter(decimalOnly), ';')

    // TSV with commas in text fields
    const tsv = [
      'id\tname\tnotes',
      '1\tAda\tHello, world',
      '2\tGrace\tFoo, bar',
    ].join('\n')
    assert.equal(detectDelimiter(tsv), '\t')
    assert.equal(detectDelimiter(enc.encode(tsv)), '\t')

    // Pipe-delimited with commas and semicolons in values
    const pipe = ['id|title|price', '1|A, B|10,00', '2|C, D|20,00'].join('\n')
    assert.equal(detectDelimiter(pipe), '|')

    // Standard RFC 4180 comma CSV
    const comma = ['id,name,amount', '1,Ada,12.50', '2,Grace,99.00'].join(
      '\r\n'
    )
    assert.equal(detectDelimiter(comma), ',')
  })

  it('masks quoted delimiters, escaped quotes, and multiline quoted fields', () => {
    const quotedSemiInComma = [
      'id,label,amount',
      '1,"a;b;c",10',
      '2,"d;e;f",20',
    ].join('\n')
    assert.equal(detectDelimiter(quotedSemiInComma), ',')

    // No header: quoted semicolons must not tie or beat commas
    const headerlessQuoted = '"a;b",1,2\n"c;d",3,4\n'
    assert.equal(detectDelimiter(headerlessQuoted), ',')

    // Escaped quotes ("") and multiline quoted fields containing other delimiters
    const multilineQuoted = [
      'name,notes,amount',
      '"Smith; John","Line 1; ""quoted; text""\r\nLine 2; still quoted",100',
      '"Doe; Jane","A;B;C",200',
    ].join('\r\n')
    assert.equal(detectDelimiter(multilineQuoted), ',')

    // Leading spaces before opening quote after delimiter
    assert.equal(detectDelimiter('a, "b;c" ,d\n1, "e;f" ,2\n'), ',')

    // Inch mark inside an unquoted TSV field must not open a quote span
    const strayQuoteTsv = 'sku\tname\n1\t10" pipe\n2\t20" pipe\n'
    assert.equal(detectDelimiter(strayQuoteTsv), '\t')

    // Disabling quote handling treats quotes as ordinary characters
    assert.equal(
      detectDelimiter('"a;b;c",1\n"d;e;f",2\n', { quote: false }),
      ';'
    )
  })

  it('handles UTF-8 BOM, bounded prefix sampling, and split multi-byte UTF-8 / UTF-16 boundaries', () => {
    const withBomStr = '\uFEFFa;b;c\n1;2;3\n'
    const withBomBytes = new Uint8Array([
      0xef,
      0xbb,
      0xbf,
      ...enc.encode('a;b;c\n1;2;3\n'),
    ])
    assert.equal(detectDelimiter(withBomStr), ';')
    assert.equal(detectDelimiter(withBomBytes), ';')

    // Truncated right in the middle of a 3-byte '€' (0xE2 0x82 0xAC) and 4-byte '🚀'
    const multiByteBytes = enc.encode('a;b;c\n1;2;3\n€€€;🚀🚀🚀\n')
    // Cut inside '€' on line 3 (byte 13 is 0xE2, byte 14 is 0x82)
    assert.equal(detectDelimiter(multiByteBytes, { maxBytes: 14 }), ';')
    // Cut inside '🚀' later on line 3
    assert.equal(detectDelimiter(multiByteBytes, { maxBytes: 23 }), ';')
    // Cut inside a BOM (only 2 bytes of 0xEF 0xBB 0xBF)
    assert.equal(detectDelimiter(withBomBytes, { maxBytes: 2 }), ',')

    // Truncated string right between a UTF-16 surrogate pair
    const surrogateSample = 'a;b;c\n1;2;🚀\n'
    assert.equal(detectDelimiter(surrogateSample, { maxBytes: 11 }), ';')

    // Truncated incomplete last row is excluded from scoring (including mid-quote)
    const truncatedMidQuote = 'a;b;c\n1;2;"x,y,z,w'
    assert.equal(detectDelimiter(truncatedMidQuote, { maxBytes: 15 }), ';')

    // Bounded Uint8Array prefix never decodes trailing invalid UTF-8 beyond maxBytes
    const validPrefix = enc.encode('a;b;c\n1;2;3\n')
    const hugeTailWithBadBytes = new Uint8Array(validPrefix.byteLength + 1024)
    hugeTailWithBadBytes.set(validPrefix, 0)
    hugeTailWithBadBytes.fill(0xff, validPrefix.byteLength)
    assert.equal(
      detectDelimiter(hugeTailWithBadBytes, {
        maxBytes: validPrefix.byteLength,
      }),
      ';'
    )

    // Genuine invalid UTF-8 within the inspected prefix still throws ERR_CSV_INVALID_UTF8
    assertErrorCode(
      () => detectDelimiter(new Uint8Array([0x61, 0x3b, 0xff])),
      'ERR_CSV_INVALID_UTF8'
    )
    // Untruncated buffer ending in incomplete UTF-8 throws ERR_CSV_INVALID_UTF8
    assertErrorCode(
      () => detectDelimiter(new Uint8Array([0x61, 0x3b, 0xe2, 0x82])),
      'ERR_CSV_INVALID_UTF8'
    )
  })

  it('respects sep= directive by default, allows disabling it, and supports custom candidates/fallback/maxLines', () => {
    assert.equal(detectDelimiter('sep=;\na,b,c\n1,2,3\n'), ';')
    assert.equal(detectDelimiter('SEP=|\na,b,c\n1,2,3\n'), '|')
    assert.equal(detectDelimiter('\uFEFF"sep=\t"\r\na\tb\r\n'), '\t')
    assert.equal(detectDelimiter('sep="\na"b\n'), '"')
    assert.equal(detectDelimiter('"sep="""\na"b\n'), '"')
    assert.equal(detectDelimiter('sep=;'), ';')

    // Truncated at 'sep=x' without line ending must NOT assume directive
    assert.equal(detectDelimiter('sep=x,a,b\n', { maxBytes: 5 }), ',')
    // Wide first row longer than maxBytes still detects its delimiter via partial-row fallback
    const wideHeader = `${Array.from({ length: 5000 }, (_, i) => `col_${i}`).join(';')}\n`
    assert.equal(detectDelimiter(wideHeader), ';')
    assert.equal(detectDelimiter(enc.encode(wideHeader)), ';')
    // String maxBytes bounds the raw input before stripping BOM (matching Uint8Array)
    assert.equal(detectDelimiter('\uFEFFsep=;', { maxBytes: 5 }), ',')
    assert.equal(detectDelimiter('\uFEFFsep=;', { maxBytes: 6 }), ';')

    // Disabling sepDirective falls back to heuristic scoring
    assert.equal(
      detectDelimiter('sep=;\na,b,c\n1,2,3\n', { sepDirective: false }),
      ','
    )

    // Empty and single-column inputs return fallback
    assert.equal(detectDelimiter(''), ',')
    assert.equal(detectDelimiter(new Uint8Array(0)), ',')
    assert.equal(detectDelimiter('name\nAlice\nBob\n'), ',')
    assert.equal(detectDelimiter('name\nAlice\nBob\n', { fallback: ';' }), ';')

    // Single-line input without trailing newline
    assert.equal(detectDelimiter('a;b;c'), ';')

    // Custom candidates & ordering
    assert.equal(
      detectDelimiter('a:b:c\n1:2:3\n', { candidates: [':', ','] }),
      ':'
    )
    assert.equal(
      detectDelimiter('1,50;2,75\n3,10;4,25\n', { candidates: [',', ';'] }),
      ','
    )

    // maxLines bounds inspected rows
    const manyLines = `${'a;b\n'.repeat(3)}${'x,y,z\n'.repeat(50)}`
    assert.equal(detectDelimiter(manyLines, { maxLines: 3 }), ';')
    assert.equal(detectDelimiter(manyLines, { maxLines: 20 }), ',')

    // Tie-break by total multi-column rows before candidate order
    const raggedCommaWithSemi = 'a,b,c\n1,2;3,4\n5,6;7\n8,9,10,11\n'
    assert.equal(detectDelimiter(raggedCommaWithSemi), ',')
  })

  it('validates invalid options with ERR_CSV_INVALID_OPTIONS', () => {
    assertErrorCode(
      () => detectDelimiter(/** @type {any} */ (123)),
      'ERR_CSV_INVALID_OPTIONS'
    )
    assertErrorCode(
      () => detectDelimiter('a,b', { candidates: [] }),
      'ERR_CSV_INVALID_OPTIONS'
    )
    assertErrorCode(
      () => detectDelimiter('a,b', { candidates: [',,'] }),
      'ERR_CSV_INVALID_OPTIONS'
    )
    assertErrorCode(
      () => detectDelimiter('a,b', { candidates: ['\n'] }),
      'ERR_CSV_INVALID_OPTIONS'
    )
    assertErrorCode(
      () => detectDelimiter('a,b', { candidates: ['"'] }),
      'ERR_CSV_INVALID_OPTIONS'
    )
    assertErrorCode(
      () => detectDelimiter('a,b', { fallback: '\r' }),
      'ERR_CSV_INVALID_OPTIONS'
    )
    assertErrorCode(
      () => detectDelimiter('a,b', { maxBytes: 0 }),
      'ERR_CSV_INVALID_OPTIONS'
    )
    assertErrorCode(
      () => detectDelimiter('a,b', { maxLines: -1 }),
      'ERR_CSV_INVALID_OPTIONS'
    )
    // Lone UTF-16 surrogates are rejected for candidates, fallback, and quote
    assertErrorCode(
      () => detectDelimiter('a,b', { candidates: ['\uD83D'] }),
      'ERR_CSV_INVALID_OPTIONS'
    )
    assertErrorCode(
      () => detectDelimiter('a,b', { fallback: '\uDE80' }),
      'ERR_CSV_INVALID_OPTIONS'
    )
    assertErrorCode(
      () => detectDelimiter('a,b', { quote: '\uD800' }),
      'ERR_CSV_INVALID_OPTIONS'
    )
  })
})

describe('Opt-in Excel sep=<char> directive support', () => {
  it('preserves strict default behavior when sepDirective is false or omitted', () => {
    const csv = 'sep=;\na;b\n1;2\n'
    assert.deepEqual(parse(csv), [['sep=;'], ['a;b'], ['1;2']])
    assert.deepEqual(parse(csv, { delimiter: ';' }), [
      ['sep=', ''],
      ['a', 'b'],
      ['1', '2'],
    ])
    assert.deepEqual(parse(csv, { ...strictCsvOptions }), [
      ['sep=;'],
      ['a;b'],
      ['1;2'],
    ])
    assert.deepEqual(parseObjects(csv), [
      { 'sep=;': 'a;b' },
      { 'sep=;': '1;2' },
    ])
    assert.deepEqual([...streamRowsSync(csv)], [['sep=;'], ['a;b'], ['1;2']])
  })

  it('strips sep=<char> and applies declared delimiter across parse() and parseObjects()', () => {
    const cases = [
      {
        name: 'unquoted CRLF',
        input: 'sep=;\r\nid;name;amount\r\n1;"Smith; John";4,50\r\n',
        rows: [
          ['id', 'name', 'amount'],
          ['1', 'Smith; John', '4,50'],
        ],
        objects: [{ id: '1', name: 'Smith; John', amount: '4,50' }],
      },
      {
        name: 'with UTF-8 BOM and LF',
        input: '\uFEFFsep=;\nid;amount\n1;12,50\n',
        rows: [
          ['id', 'amount'],
          ['1', '12,50'],
        ],
        objects: [{ id: '1', amount: '12,50' }],
      },
      {
        name: 'with UTF-8 BOM bytes',
        input: new Uint8Array([
          0xef,
          0xbb,
          0xbf,
          ...enc.encode('SEP=\t\r\nid\tname\r\n1\tAda\r\n'),
        ]),
        rows: [
          ['id', 'name'],
          ['1', 'Ada'],
        ],
        objects: [{ id: '1', name: 'Ada' }],
      },
      {
        name: 'quoted "sep=;" and CR-only ending',
        input: '"sep=;"\ra;b\r1;2\r',
        rows: [
          ['a', 'b'],
          ['1', '2'],
        ],
        objects: [{ a: '1', b: '2' }],
      },
      {
        name: 'case-insensitive Sep=|',
        input: 'Sep=|\nk|v\nx|y\n',
        rows: [
          ['k', 'v'],
          ['x', 'y'],
        ],
        objects: [{ k: 'x', v: 'y' }],
      },
      {
        name: 'sep=" disables quoting',
        input: 'sep="\na"b"c\n1"2"3\n',
        rows: [
          ['a', 'b', 'c'],
          ['1', '2', '3'],
        ],
        objects: [{ a: '1', b: '2', c: '3' }],
      },
      {
        name: 'RFC 4180 quoted "sep=""" disables quoting',
        input: '"sep="""\r\na"b\r\n1"2\r\n',
        rows: [
          ['a', 'b'],
          ['1', '2'],
        ],
        objects: [{ a: '1', b: '2' }],
      },
      {
        name: 'directive-only input returns empty',
        input: 'sep=;',
        rows: [],
        objects: [],
      },
      {
        name: 'directive-only input with newline returns empty',
        input: '"sep=;"\r\n',
        rows: [],
        objects: [],
      },
    ]

    for (const tc of cases) {
      assert.deepEqual(
        parse(tc.input, { sepDirective: true }),
        tc.rows,
        `parse failed: ${tc.name}`
      )
      assert.deepEqual(
        parseObjects(tc.input, { sepDirective: true }),
        tc.objects,
        `parseObjects failed: ${tc.name}`
      )
    }

    // Recomputes trimTab when sep=\t overrides comma default with trim: true
    assert.deepEqual(
      parse('sep=\t\n a \t b \n\t\n', { trim: true, sepDirective: true }),
      [
        ['a', 'b'],
        ['', ''],
      ]
    )

    // Recomputes trimSpace when sep=<space> is combined with trim: true and skipEmptyLines: 'greedy'
    const spaceCsv = 'sep= \na  b\n\t1\t  \t2\t\n"c" "d"\n  \n'
    const spaceOpts = {
      trim: true,
      skipEmptyLines: /** @type {const} */ ('greedy'),
      sepDirective: true,
    }
    const expectedSpaceRows = [
      ['a', '', 'b'],
      ['1', '', '2'],
      ['c', 'd'],
      ['', '', ''],
    ]
    assert.deepEqual(parse(spaceCsv, spaceOpts), expectedSpaceRows)
    assert.deepEqual(
      [...streamRowsSync(chunkString(spaceCsv, 1), spaceOpts)],
      expectedSpaceRows
    )
    assert.deepEqual(
      [...streamRowsSync(chunkBytes(enc.encode(spaceCsv), 1), spaceOpts)],
      expectedSpaceRows
    )

    // Composes seamlessly with detectDelimiter(), including sep="
    for (const sample of [
      '\uFEFFsep=;\nid;amount\n1;4,50\n',
      'sep="\na"b\n1"2\n',
      'id;amount\n1;4,50\n',
    ]) {
      const delimiter = detectDelimiter(sample)
      assert.equal(
        parseObjects(sample, { delimiter, sepDirective: true }).length,
        1
      )
    }
  })

  it('treats malformed sep= lines as ordinary data and rejects comment conflicts', () => {
    // Missing delimiter char
    assert.deepEqual(parse('sep=\na,b\n', { sepDirective: true }), [
      ['sep='],
      ['a', 'b'],
    ])
    // Multi-char delimiter
    assert.deepEqual(parse('sep=;;\na,b\n', { sepDirective: true }), [
      ['sep=;;'],
      ['a', 'b'],
    ])
    // Trailing quote without leading quote is ordinary CSV (stray quote under strictQuotes)
    assertErrorCode(
      () => parse('sep=;"\na,b\n', { sepDirective: true }),
      'ERR_CSV_UNEXPECTED_QUOTE'
    )
    assert.deepEqual(
      parse('sep=;"\na,b\n', { sepDirective: true, strictQuotes: false }),
      [['sep=;"'], ['a', 'b']]
    )
    // Leading quote without closing quote is ordinary CSV (fails strict quotes)
    assertErrorCode(
      () => parse('"sep=;\na,b\n', { sepDirective: true }),
      'ERR_CSV_UNCLOSED_QUOTE'
    )
    // Astral emoji (2 UTF-16 code units) is not a single-char delimiter
    assert.deepEqual(parse('sep=🚀\na,b\n', { sepDirective: true }), [
      ['sep=🚀'],
      ['a', 'b'],
    ])
    // BOM kept when bom: false -> line starts with U+FEFF, not sep=
    assert.deepEqual(
      parse('\uFEFFsep=;\na,b\n', { bom: false, sepDirective: true }),
      [['\uFEFFsep=;'], ['a', 'b']]
    )
    // Conflict between declared delimiter and configured comment char
    assertErrorCode(
      () => parse('sep=#\na#b\n', { comment: '#', sepDirective: true }),
      'ERR_CSV_INVALID_OPTIONS'
    )
    assertErrorCode(
      () => [
        ...streamRowsSync('sep=#\na#b\n', { comment: '#', sepDirective: true }),
      ],
      'ERR_CSV_INVALID_OPTIONS'
    )
  })

  it('matches parse() / parseObjects() across arbitrary chunk splits in CsvScanner and streaming APIs', async () => {
    const samples = [
      '\uFEFFsep=;\r\nid;name;amount\r\n1;"Smith; John";4,50\r\n2;Ada;12,00\r\n',
      '\uFEFF"sep=;"\r\na;b\r\n1;2\r\n',
      'sep="\na"b"c\n1"2"3\n',
      '"sep="""\r\na"b\r\n1"2\r\n',
      'sep=;\ra;b\r1;2',
      'sep=;',
      'sep=;\r\n',
      'sep=',
      'sep=;;\na,b\n',
      'sep=🚀\na,b\n',
      'sku,name\n1,Widget\n',
    ]

    for (const sample of samples) {
      const expectedRows = parse(sample, { sepDirective: true })
      const expectedObjects = parseObjects(sample, { sepDirective: true })
      const bytes = enc.encode(sample)

      for (const size of [1, 2, 3, 5, 7, 11, 64]) {
        const byteChunks = chunkBytes(bytes, size)
        const strChunks = chunkString(sample, size)

        // CsvScanner sync bytes
        const scanner = new CsvScanner({ sepDirective: true })
        /** @type {string[][]} */
        const scannedRows = []
        for (const chunk of byteChunks)
          scannedRows.push(...scanner.update(chunk))
        scannedRows.push(...scanner.finish())
        assert.deepEqual(scannedRows, expectedRows)

        // streamRowsSync strings
        assert.deepEqual(
          [...streamRowsSync(strChunks, { sepDirective: true })],
          expectedRows
        )

        // streamObjectsSync bytes
        assert.deepEqual(
          [...streamObjectsSync(byteChunks, { sepDirective: true })],
          expectedObjects
        )

        // streamRows / streamObjects async
        /** @type {string[][]} */
        const asyncRows = []
        for await (const r of streamRows(byteChunks, { sepDirective: true })) {
          asyncRows.push(r)
        }
        assert.deepEqual(asyncRows, expectedRows)

        /** @type {Record<string, string>[]} */
        const asyncObjs = []
        for await (const o of streamObjects(strChunks, {
          sepDirective: true,
        })) {
          asyncObjs.push(o)
        }
        assert.deepEqual(asyncObjs, expectedObjects)
      }
    }

    // Web TransformStream with objects: true and byte-by-byte chunks
    const webBytes = enc.encode(
      '\uFEFFsep=;\r\nid;amount\r\n1;4,50\r\n2;9,99\r\n'
    )
    const rs = new ReadableStream({
      start(controller) {
        for (const chunk of chunkBytes(webBytes, 1)) controller.enqueue(chunk)
        controller.close()
      },
    }).pipeThrough(createCsvParseStream({ objects: true, sepDirective: true }))
    assert.deepEqual(await collectStream(rs), [
      { id: '1', amount: '4,50' },
      { id: '2', amount: '9,99' },
    ])
  })

  it('restores original config on CsvScanner.reset() and keeps consistent error row/offset', () => {
    const scanner = new CsvScanner({ delimiter: ',', sepDirective: true })

    // Stream 1: sep=;
    const s1 = [...scanner.update('sep=;\na;b\n'), ...scanner.finish()]
    assert.deepEqual(s1, [['a', 'b']])

    // Stream 2 after reset: sep=" (quoting disabled)
    scanner.reset()
    const s2 = [...scanner.update('sep="\nx"y\n'), ...scanner.finish()]
    assert.deepEqual(s2, [['x', 'y']])

    // Stream 3 after reset: plain comma CSV with quotes re-enabled
    scanner.reset()
    const s3 = [...scanner.update('"a,1","b,2"\n'), ...scanner.finish()]
    assert.deepEqual(s3, [['a,1', 'b,2']])

    // Error row does not count sep= line, and offset matches between parse() and CsvScanner
    const broken = 'sep=;\r\na;"unclosed\r\n'
    /** @type {CsvError | undefined} */
    let parseErr
    try {
      parse(broken, { sepDirective: true })
    } catch (err) {
      parseErr = /** @type {CsvError} */ (err)
    }
    /** @type {CsvError | undefined} */
    let streamErr
    try {
      ;[...streamRowsSync(chunkString(broken, 1), { sepDirective: true })]
    } catch (err) {
      streamErr = /** @type {CsvError} */ (err)
    }
    assert.ok(CsvError.is(parseErr))
    assert.ok(CsvError.is(streamErr))
    assert.equal(parseErr.code, 'ERR_CSV_UNCLOSED_QUOTE')
    assert.equal(parseErr.row, 1)
    assert.equal(parseErr.column, 2)
    assert.equal(parseErr.offset, 9)
    assert.equal(streamErr.code, parseErr.code)
    assert.equal(streamErr.row, parseErr.row)
    assert.equal(streamErr.column, parseErr.column)
    assert.equal(streamErr.offset, parseErr.offset)
  })
})
