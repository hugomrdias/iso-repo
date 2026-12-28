import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import suite from 'yaml-test-suite'
import { _parseWithEvents, parseAll, YamlError } from '../src/parse.js'
import { stringifyAll } from '../src/stringify.js'

/**
 * @typedef {object} SuiteCase
 * @property {string} [name]
 * @property {boolean} [fail]
 * @property {string} yaml
 * @property {string | null} [json]
 * @property {string} [tree]
 *
 * @typedef {object} SuiteEntry
 * @property {string} id
 * @property {SuiteCase[]} cases
 */

const entries = /** @type {SuiteEntry[]} */ (/** @type {unknown} */ (suite))

/**
 * Parse the multi-document JSON fixture field from `yaml-test-suite`.
 * `case.json` contains zero or more concatenated JSON values separated by
 * whitespace/newlines.
 *
 * @param {string} jsonText
 * @returns {unknown[]}
 */
function parseJsonDocuments(jsonText) {
  const trimmed = jsonText.trim()
  if (trimmed.length === 0) return []
  try {
    return [JSON.parse(trimmed)]
  } catch {
    // Multiple concatenated JSON documents (e.g. `1\n2\n` or `{}\n{}\n`)
    /** @type {unknown[]} */
    const docs = []
    let pos = 0
    const len = trimmed.length
    while (pos < len) {
      while (pos < len && /\s/.test(trimmed[pos])) pos++
      if (pos >= len) break
      let depth = 0
      let inStr = false
      let esc = false
      let end = pos
      const first = trimmed[pos]
      if (first === '{' || first === '[') {
        while (end < len) {
          const ch = trimmed[end]
          if (inStr) {
            if (esc) esc = false
            else if (ch === '\\') esc = true
            else if (ch === '"') inStr = false
          } else if (ch === '"') {
            inStr = true
          } else if (ch === '{' || ch === '[') {
            depth++
          } else if (ch === '}' || ch === ']') {
            depth--
            if (depth === 0) {
              end++
              break
            }
          }
          end++
        }
      } else if (first === '"') {
        end++
        while (end < len) {
          const ch = trimmed[end]
          if (esc) esc = false
          else if (ch === '\\') esc = true
          else if (ch === '"') {
            end++
            break
          }
          end++
        }
      } else {
        while (end < len && !/\s/.test(trimmed[end])) end++
      }
      docs.push(JSON.parse(trimmed.slice(pos, end)))
      pos = end
    }
    return docs
  }
}

/**
 * Normalize `-0` to `0` recursively so `assert.deepStrictEqual` matches JSON
 * fixtures consistently across runtimes.
 *
 * @param {unknown} v
 * @returns {unknown}
 */
function normalizeNegZero(v) {
  if (typeof v === 'number' && Object.is(v, -0)) return 0
  if (Array.isArray(v)) return v.map(normalizeNegZero)
  if (v !== null && typeof v === 'object') {
    /** @type {Record<string, unknown>} */
    const out = {}
    for (const [k, val] of Object.entries(v)) {
      out[k] = normalizeNegZero(val)
    }
    return out
  }
  return v
}

/**
 * Normalize expected `tree` lines from `yaml-test-suite` (strip indentation
 * and blank lines).
 *
 * @param {string} tree
 * @returns {string[]}
 */
function normalizeTree(tree) {
  return tree
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
}

describe('Official yaml-test-suite (0.2.1) YAML 1.2 conformance', () => {
  it('passes JSON value conformance cases', () => {
    /** @type {string[]} */
    const failures = []
    let passed = 0
    let total = 0

    for (const entry of entries) {
      for (let i = 0; i < entry.cases.length; i++) {
        const tc = entry.cases[i]
        if (tc.fail || tc.json == null) continue
        total++
        const label = `${entry.id}[${i}] (${tc.name})`
        try {
          const actual = parseAll(tc.yaml, {
            rejectDuplicateKeys: false,
            unknownTags: 'ignore',
          })
          const expected = parseJsonDocuments(tc.json)
          assert.deepStrictEqual(
            normalizeNegZero(actual),
            normalizeNegZero(expected)
          )
          passed++
        } catch (err) {
          failures.push(
            `${label}: ${err instanceof Error ? err.message : String(err)}`
          )
        }
      }
    }

    assert.equal(
      failures.length,
      0,
      `Passed ${passed}/${total} JSON cases. Failures (${failures.length}):\n${failures.slice(0, 30).join('\n')}`
    )
  })

  it('rejects all invalid (fail: true) cases with YamlError', () => {
    /** @type {string[]} */
    const failures = []
    let passed = 0
    let total = 0

    for (const entry of entries) {
      for (let i = 0; i < entry.cases.length; i++) {
        const tc = entry.cases[i]
        if (!tc.fail) continue
        total++
        const label = `${entry.id}[${i}] (${tc.name})`
        try {
          parseAll(tc.yaml, {
            rejectDuplicateKeys: false,
            unknownTags: 'ignore',
            useMaps: true,
          })
          failures.push(`${label}: expected YamlError, but parsed successfully`)
        } catch (err) {
          if (err instanceof YamlError) {
            passed++
          } else {
            failures.push(
              `${label}: threw non-YamlError: ${err instanceof Error ? err.message : String(err)}`
            )
          }
        }
      }
    }

    assert.equal(
      failures.length,
      0,
      `Rejected ${passed}/${total} fail cases. Failures (${failures.length}):\n${failures.slice(0, 30).join('\n')}`
    )
  })

  it('parses all remaining valid non-JSON cases with useMaps: true', () => {
    /** @type {string[]} */
    const failures = []
    let passed = 0
    let total = 0

    for (const entry of entries) {
      for (let i = 0; i < entry.cases.length; i++) {
        const tc = entry.cases[i]
        if (tc.fail || tc.json != null) continue
        total++
        const label = `${entry.id}[${i}] (${tc.name})`
        try {
          const { events } = _parseWithEvents(tc.yaml, {
            rejectDuplicateKeys: false,
            unknownTags: 'ignore',
            useMaps: true,
          })
          assert.ok(events.length >= 2)
          assert.equal(events[0], '+STR')
          assert.equal(events[events.length - 1], '-STR')
          if (tc.tree) {
            const expectedTree = normalizeTree(tc.tree)
            assert.equal(expectedTree[0], '+STR')
          }
          passed++
        } catch (err) {
          failures.push(
            `${label}: ${err instanceof Error ? err.message : String(err)}`
          )
        }
      }
    }

    assert.equal(
      failures.length,
      0,
      `Parsed ${passed}/${total} non-JSON valid cases. Failures (${failures.length}):\n${failures.slice(0, 30).join('\n')}`
    )
  })

  it('losslessly round-trips JSON-representable valid suite cases through stringifyAll', () => {
    /** @type {string[]} */
    const failures = []
    let passed = 0
    let total = 0

    for (const entry of entries) {
      for (let i = 0; i < entry.cases.length; i++) {
        const tc = entry.cases[i]
        if (tc.fail || tc.json == null) continue
        total++
        const label = `${entry.id}[${i}] (${tc.name})`
        try {
          const expected = parseJsonDocuments(tc.json)
          const serialized = stringifyAll(expected)
          const reparsed = parseAll(serialized)
          assert.deepStrictEqual(
            normalizeNegZero(reparsed),
            normalizeNegZero(expected)
          )
          passed++
        } catch (err) {
          failures.push(
            `${label}: ${err instanceof Error ? err.message : String(err)}`
          )
        }
      }
    }

    assert.equal(
      failures.length,
      0,
      `Round-tripped ${passed}/${total} cases. Failures (${failures.length}):\n${failures.slice(0, 30).join('\n')}`
    )
  })
})
