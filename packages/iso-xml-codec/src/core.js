/**
 * Shared synchronous XML 1.0 (Fifth Edition) single-pass scanning primitives.
 *
 * Single source of truth for XML 1.0 well-formedness rules, tag/attribute
 * scanning, namespace validation, entity expansion budgeting, and safe
 * property assignment shared by `parse`, `parseObject`, and `XmlScanner`.
 *
 * @module
 */

import {
  ASCII_FLAGS,
  FLAG_NAME_START,
  FLAG_PLAIN_TEXT,
  FLAG_WS,
  findInvalidXmlChar,
  isNameStartChar,
  isValidEncodingName,
  isXmlWhitespace,
  normalizeLineEndings,
  scanName,
} from './chars.js'
import { resolveXmlEntityBody } from './entities-xml.js'
import { XmlError, xmlErrorAt } from './errors.js'

/**
 * @import { XmlDeclaration, XmlInputOptions } from './types.js'
 */

export { scanName }

export const XML_NS_URI = 'http://www.w3.org/XML/1998/namespace'
export const XMLNS_NS_URI = 'http://www.w3.org/2000/xmlns/'

export const DEFAULT_MAX_DEPTH = 128
export const DEFAULT_MAX_ATTRIBUTES = 1024
export const DEFAULT_MAX_ENTITY_EXPANSIONS = 10_000
export const DEFAULT_MAX_EXPANDED_CHARS = 1_048_576

/**
 * @typedef {object} ResolvedInputConfig
 * @property {number} maxBytes
 * @property {number} maxDepth
 * @property {number} maxNodes
 * @property {number} maxAttributes
 * @property {boolean} allowDoctype
 * @property {boolean} strictChars
 * @property {boolean} namespaces
 * @property {Readonly<Record<string, string>> | undefined} entities
 * @property {number} maxEntityExpansions
 * @property {number} maxExpandedChars
 */

/** @typedef {{ expansions: number, expandedChars: number }} EntityBudget */

/**
 * Validate a positive numeric limit (integer or `Infinity`).
 *
 * @param {number | undefined} value
 * @param {number} fallback
 * @param {string} name
 * @returns {number}
 */
export function validateLimit(value, fallback, name) {
  if (value === undefined) return fallback
  if (
    typeof value !== 'number' ||
    Number.isNaN(value) ||
    value <= 0 ||
    (value !== Number.POSITIVE_INFINITY && !Number.isSafeInteger(value))
  ) {
    throw new XmlError(
      'ERR_XML_INVALID_OPTIONS',
      `${name} must be a positive safe integer or Infinity`
    )
  }
  return value
}

/**
 * Resolve and validate shared {@link XmlInputOptions}.
 *
 * @param {XmlInputOptions | undefined} options
 * @returns {ResolvedInputConfig}
 */
export function resolveInputConfig(options) {
  return {
    maxBytes: validateLimit(
      options?.maxBytes,
      Number.POSITIVE_INFINITY,
      'maxBytes'
    ),
    maxDepth: validateLimit(options?.maxDepth, DEFAULT_MAX_DEPTH, 'maxDepth'),
    maxNodes: validateLimit(
      options?.maxNodes,
      Number.POSITIVE_INFINITY,
      'maxNodes'
    ),
    maxAttributes: validateLimit(
      options?.maxAttributes,
      DEFAULT_MAX_ATTRIBUTES,
      'maxAttributes'
    ),
    allowDoctype: options?.allowDoctype ?? false,
    strictChars: options?.strictChars ?? true,
    namespaces: options?.namespaces ?? false,
    entities: options?.entities,
    maxEntityExpansions: validateLimit(
      options?.maxEntityExpansions,
      DEFAULT_MAX_ENTITY_EXPANSIONS,
      'maxEntityExpansions'
    ),
    maxExpandedChars: validateLimit(
      options?.maxExpandedChars,
      DEFAULT_MAX_EXPANDED_CHARS,
      'maxExpandedChars'
    ),
  }
}

/**
 * Assign an own enumerable data property safely without triggering
 * `Object.prototype.__proto__`.
 *
 * @param {Record<string, any>} obj
 * @param {string} key
 * @param {unknown} value
 */
export function setSafeProp(obj, key, value) {
  if (key === '__proto__') {
    Object.defineProperty(obj, '__proto__', {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    })
  } else {
    obj[key] = value
  }
}

/**
 * Create a new attribute/record object (plain `{}` or `Object.create(null)`).
 *
 * @param {boolean} nullPrototype
 * @returns {Record<string, any>}
 */
export function createRecord(nullPrototype) {
  return nullPrototype ? Object.create(null) : {}
}

/**
 * Drop namespace prefix from a QName (`ns:local` -> `local`).
 *
 * @param {string} name
 * @returns {string}
 */
export function stripPrefix(name) {
  const colon = name.indexOf(':')
  return colon === -1 ? name : name.slice(colon + 1)
}

/**
 * Skip XML 1.0 whitespace (`S`) starting at `pos`.
 *
 * @param {string} xml
 * @param {number} pos
 * @param {number} len
 * @returns {number}
 */
export function skipWs(xml, pos, len) {
  while (pos < len) {
    const c = xml.charCodeAt(pos)
    if (c < 128 && (ASCII_FLAGS[c] & FLAG_WS) !== 0) pos++
    else break
  }
  return pos
}

/**
 * Check if every character in `xml[start..end)` is XML 1.0 whitespace (`S`).
 *
 * @param {string} xml
 * @param {number} start
 * @param {number} end
 * @returns {boolean}
 */
export function isAllXmlWhitespace(xml, start, end) {
  for (let i = start; i < end; i++) {
    const c = xml.charCodeAt(i)
    if (c >= 128 || (ASCII_FLAGS[c] & FLAG_WS) === 0) return false
  }
  return true
}

/**
 * Check if `xml` begins with an XML declaration (`<?xml` followed by WS or `?`).
 *
 * @param {string} xml
 * @param {number} len
 * @returns {boolean}
 */
export function isXmlDeclStart(xml, len) {
  return (
    len >= 6 &&
    xml.charCodeAt(0) === 60 &&
    xml.charCodeAt(1) === 63 &&
    xml.charCodeAt(2) === 120 &&
    xml.charCodeAt(3) === 109 &&
    xml.charCodeAt(4) === 108 &&
    (isXmlWhitespace(xml.charCodeAt(5)) || xml.charCodeAt(5) === 63)
  )
}

/**
 * Throw `XmlError('ERR_XML_INVALID_CHAR')` if `xml[start..end)` contains any illegal
 * XML 1.0 `Char`.
 *
 * @param {string} xml
 * @param {number} start
 * @param {number} end
 */
export function validateXmlChars(xml, start, end) {
  const bad = findInvalidXmlChar(xml, start, end)
  if (bad !== -1) {
    throw xmlErrorAt(
      'ERR_XML_INVALID_CHAR',
      'Invalid XML 1.0 character',
      xml,
      bad
    )
  }
}

/**
 * Read one pseudo-attribute (`name Eq quotedValue`) inside an XML declaration.
 *
 * @param {string} xml
 * @param {number} pos
 * @param {number} len
 * @param {string} name
 * @returns {{ value: string, valStart: number, nextPos: number }}
 */
function readDeclPseudoAttr(xml, pos, len, name) {
  pos = skipWs(xml, pos + name.length, len)
  if (pos >= len || xml.charCodeAt(pos) !== 61) {
    throw xmlErrorAt(
      'ERR_XML_INVALID_XML_DECL',
      'Expected "=" in XML declaration',
      xml,
      pos
    )
  }
  pos = skipWs(xml, pos + 1, len)
  const quote = pos < len ? xml.charCodeAt(pos) : 0
  if (quote !== 34 && quote !== 39) {
    throw xmlErrorAt(
      'ERR_XML_INVALID_XML_DECL',
      'Expected quoted value in XML declaration',
      xml,
      pos
    )
  }
  const valStart = pos + 1
  const valEnd = xml.indexOf(quote === 34 ? '"' : "'", valStart)
  if (valEnd === -1) {
    throw xmlErrorAt(
      'ERR_XML_INVALID_XML_DECL',
      'Unterminated XML declaration',
      xml,
      pos
    )
  }
  return { value: xml.slice(valStart, valEnd), valStart, nextPos: valEnd + 1 }
}

/**
 * Scan and validate an XML declaration starting at offset 0 (`<?xml...?>`).
 *
 * @param {string} xml
 * @param {number} len
 * @returns {{ decl: XmlDeclaration, nextPos: number }}
 */
export function scanXmlDecl(xml, len) {
  let pos = skipWs(xml, 5, len)
  if (pos === 5) {
    throw xmlErrorAt(
      'ERR_XML_INVALID_XML_DECL',
      'Missing whitespace in XML declaration',
      xml,
      pos
    )
  }
  if (!xml.startsWith('version', pos)) {
    throw xmlErrorAt(
      'ERR_XML_INVALID_XML_DECL',
      'XML declaration must start with version attribute',
      xml,
      pos
    )
  }
  const ver = readDeclPseudoAttr(xml, pos, len, 'version')
  if (ver.value !== '1.0') {
    throw xmlErrorAt(
      'ERR_XML_INVALID_XML_DECL',
      'Unsupported or invalid XML version',
      xml,
      ver.valStart
    )
  }
  /** @type {XmlDeclaration} */
  const decl = { version: ver.value }
  pos = ver.nextPos

  let wsStart = pos
  pos = skipWs(xml, pos, len)
  if (pos > wsStart && xml.startsWith('encoding', pos)) {
    const enc = readDeclPseudoAttr(xml, pos, len, 'encoding')
    if (!isValidEncodingName(enc.value)) {
      throw xmlErrorAt(
        'ERR_XML_INVALID_ENCODING',
        'Invalid encoding name in XML declaration',
        xml,
        enc.valStart
      )
    }
    decl.encoding = enc.value
    wsStart = enc.nextPos
    pos = skipWs(xml, wsStart, len)
  }

  if (pos > wsStart && xml.startsWith('standalone', pos)) {
    const sd = readDeclPseudoAttr(xml, pos, len, 'standalone')
    if (sd.value !== 'yes' && sd.value !== 'no') {
      throw xmlErrorAt(
        'ERR_XML_INVALID_XML_DECL',
        'Invalid standalone value in XML declaration',
        xml,
        sd.valStart
      )
    }
    decl.standalone = sd.value
    pos = skipWs(xml, sd.nextPos, len)
  }

  if (
    pos + 1 >= len ||
    xml.charCodeAt(pos) !== 63 ||
    xml.charCodeAt(pos + 1) !== 62
  ) {
    throw xmlErrorAt(
      'ERR_XML_INVALID_XML_DECL',
      'Malformed XML declaration',
      xml,
      pos
    )
  }
  return { decl, nextPos: pos + 2 }
}

/**
 * Match and advance past a closing tag `</expected>` starting at `lt`.
 * Zero-slice fast path when the tag name matches `expected`.
 *
 * @param {string} xml
 * @param {number} lt - Index of `<`
 * @param {number} limit - Exclusive upper bound
 * @param {string} expected
 * @returns {number} Index immediately after `>`
 */
export function scanCloseTag(xml, lt, limit, expected) {
  const nameStart = lt + 2
  const expectedEnd = nameStart + expected.length
  if (
    expectedEnd > limit ||
    !xml.startsWith(expected, nameStart) ||
    (expectedEnd < limit &&
      xml.charCodeAt(expectedEnd) !== 62 &&
      !isXmlWhitespace(xml.charCodeAt(expectedEnd)))
  ) {
    const nameEnd = scanName(xml, nameStart, limit)
    if (nameEnd === nameStart) {
      throw xmlErrorAt(
        'ERR_XML_INVALID_NAME',
        'Invalid closing tag name',
        xml,
        nameStart
      )
    }
    throw xmlErrorAt(
      'ERR_XML_MISMATCHED_TAG',
      'Mismatched closing tag',
      xml,
      lt
    )
  }
  const afterName = skipWs(xml, expectedEnd, limit)
  if (afterName >= limit || xml.charCodeAt(afterName) !== 62) {
    throw xmlErrorAt(
      'ERR_XML_UNCLOSED_TAG',
      'Expected ">" at end of closing tag',
      xml,
      afterName
    )
  }
  return afterName + 1
}

/**
 * Iterate over all attributes in an opening tag starting at `nameEnd`,
 * invoking `onAttr(name, value, ctx)` for each attribute with zero intermediate
 * object allocation and zero `Set` allocation for single-attribute tags.
 *
 * @template T
 * @param {string} xml
 * @param {number} lt - Index of `<` (for error reporting)
 * @param {number} nameEnd
 * @param {number} limit - Exclusive upper bound
 * @param {ResolvedInputConfig} cfg
 * @param {EntityBudget} budget
 * @param {(attrName: string, attrVal: string, ctx: T) => void} onAttr
 * @param {T} ctx
 * @returns {{ selfClosing: boolean, nextPos: number }}
 */
export function forEachTagAttribute(
  xml,
  lt,
  nameEnd,
  limit,
  cfg,
  budget,
  onAttr,
  ctx
) {
  let cur = nameEnd
  let attrCount = 0
  let firstAttrName = ''
  /** @type {Set<string> | undefined} */
  let seenAttrNames

  while (cur < limit) {
    const ch = xml.charCodeAt(cur)
    if (ch === 62) return { selfClosing: false, nextPos: cur + 1 }
    if (ch === 47) {
      if (cur + 1 >= limit || xml.charCodeAt(cur + 1) !== 62) {
        throw xmlErrorAt(
          'ERR_XML_UNCLOSED_TAG',
          'Expected ">" after "/" in self-closing tag',
          xml,
          cur
        )
      }
      return { selfClosing: true, nextPos: cur + 2 }
    }
    if (ch >= 128 || (ASCII_FLAGS[ch] & FLAG_WS) === 0) {
      throw xmlErrorAt(
        'ERR_XML_INVALID_ATTRIBUTE',
        'Expected whitespace before attribute name',
        xml,
        cur
      )
    }

    cur = skipWs(xml, cur + 1, limit)
    if (cur >= limit) break
    const next = xml.charCodeAt(cur)
    if (next === 62) return { selfClosing: false, nextPos: cur + 1 }
    if (next === 47) {
      if (cur + 1 >= limit || xml.charCodeAt(cur + 1) !== 62) {
        throw xmlErrorAt(
          'ERR_XML_UNCLOSED_TAG',
          'Expected ">" after "/" in self-closing tag',
          xml,
          cur
        )
      }
      return { selfClosing: true, nextPos: cur + 2 }
    }

    const attrNameEnd = scanName(xml, cur, limit)
    if (attrNameEnd === cur) {
      throw xmlErrorAt(
        'ERR_XML_INVALID_NAME',
        'Invalid attribute name',
        xml,
        cur
      )
    }
    const attrName = xml.slice(cur, attrNameEnd)
    if (attrCount === 0) {
      firstAttrName = attrName
    } else if (attrCount === 1) {
      if (attrName === firstAttrName) {
        throw xmlErrorAt(
          'ERR_XML_DUPLICATE_ATTRIBUTE',
          'Duplicate attribute name',
          xml,
          cur
        )
      }
      seenAttrNames = new Set([firstAttrName, attrName])
    } else {
      const seen = /** @type {Set<string>} */ (seenAttrNames)
      if (seen.has(attrName)) {
        throw xmlErrorAt(
          'ERR_XML_DUPLICATE_ATTRIBUTE',
          'Duplicate attribute name',
          xml,
          cur
        )
      }
      seen.add(attrName)
    }

    attrCount++
    if (attrCount > cfg.maxAttributes) {
      throw xmlErrorAt(
        'ERR_XML_MAX_ATTRIBUTES',
        'Element exceeds maximum attribute count',
        xml,
        cur
      )
    }

    cur = skipWs(xml, attrNameEnd, limit)
    if (cur >= limit || xml.charCodeAt(cur) !== 61) {
      throw xmlErrorAt(
        'ERR_XML_INVALID_ATTRIBUTE',
        'Expected "=" after attribute name',
        xml,
        cur
      )
    }
    cur = skipWs(xml, cur + 1, limit)
    if (cur >= limit) {
      throw xmlErrorAt(
        'ERR_XML_INVALID_ATTRIBUTE',
        'Missing attribute value',
        xml,
        cur
      )
    }
    const quote = xml.charCodeAt(cur)
    if (quote !== 34 && quote !== 39) {
      throw xmlErrorAt(
        'ERR_XML_INVALID_ATTRIBUTE',
        'Attribute value must be quoted',
        xml,
        cur
      )
    }
    const valRes = readAttributeValue(xml, cur + 1, limit, quote, cfg, budget)
    onAttr(attrName, valRes.value, ctx)
    cur = valRes.nextPos
  }

  throw xmlErrorAt('ERR_XML_UNCLOSED_TAG', 'Unterminated start tag', xml, lt)
}

/**
 * @param {string} k
 * @param {string} v
 * @param {Record<string, string>} map
 */
function assignAttrToMap(k, v, map) {
  setSafeProp(map, k, v)
}

/**
 * Scan the attribute list and closing `>` / `/>` of an opening tag into a map.
 *
 * @param {string} xml
 * @param {number} lt - Index of `<` (for error reporting)
 * @param {number} nameEnd
 * @param {number} limit - Exclusive upper bound
 * @param {ResolvedInputConfig} cfg
 * @param {EntityBudget} budget
 * @param {boolean} nullPrototype
 * @returns {{ attributes: Record<string, string>, selfClosing: boolean, nextPos: number }}
 */
export function scanTagAttributes(
  xml,
  lt,
  nameEnd,
  limit,
  cfg,
  budget,
  nullPrototype
) {
  /** @type {Record<string, string>} */
  const attributes = createRecord(nullPrototype)
  // Fast path: `<Tag>` or `<Tag/>` with zero attributes.
  if (nameEnd < limit) {
    const c0 = xml.charCodeAt(nameEnd)
    if (c0 === 62) {
      return { attributes, selfClosing: false, nextPos: nameEnd + 1 }
    }
    if (
      c0 === 47 &&
      nameEnd + 1 < limit &&
      xml.charCodeAt(nameEnd + 1) === 62
    ) {
      return { attributes, selfClosing: true, nextPos: nameEnd + 2 }
    }
  }
  const res = forEachTagAttribute(
    xml,
    lt,
    nameEnd,
    limit,
    cfg,
    budget,
    assignAttrToMap,
    attributes
  )
  return { attributes, selfClosing: res.selfClosing, nextPos: res.nextPos }
}

/**
 * Scan an XML comment starting at the character right after `<!--`.
 *
 * @param {string} xml
 * @param {number} pos
 * @param {boolean} strictChars
 * @param {boolean} captureValue
 * @returns {{ value: string, nextPos: number }}
 */
export function scanComment(xml, pos, strictChars, captureValue) {
  const end = xml.indexOf('-->', pos)
  if (end === -1) {
    throw xmlErrorAt(
      'ERR_XML_INVALID_COMMENT',
      'Unterminated XML comment',
      xml,
      pos - 4
    )
  }
  const doubleDash = xml.indexOf('--', pos)
  if (doubleDash !== -1 && doubleDash < end) {
    throw xmlErrorAt(
      'ERR_XML_INVALID_COMMENT',
      'Double hyphen "--" is not permitted inside an XML comment',
      xml,
      doubleDash
    )
  }
  if (strictChars) validateXmlChars(xml, pos, end)
  return {
    value: captureValue ? normalizeLineEndings(xml.slice(pos, end)) : '',
    nextPos: end + 3,
  }
}

/**
 * Scan a CDATA section starting at the character right after `<![CDATA[`.
 *
 * @param {string} xml
 * @param {number} pos
 * @param {boolean} strictChars
 * @returns {{ value: string, nextPos: number }}
 */
export function scanCdata(xml, pos, strictChars) {
  const end = xml.indexOf(']]>', pos)
  if (end === -1) {
    throw xmlErrorAt(
      'ERR_XML_INVALID_CDATA',
      'Unterminated CDATA section',
      xml,
      pos - 9
    )
  }
  if (strictChars) validateXmlChars(xml, pos, end)
  return { value: normalizeLineEndings(xml.slice(pos, end)), nextPos: end + 3 }
}

/**
 * Scan a Processing Instruction starting at the character right after `<?`.
 *
 * @param {string} xml
 * @param {number} pos
 * @param {number} len
 * @param {boolean} strictChars
 * @param {boolean} captureValue
 * @returns {{ target: string, value: string, nextPos: number }}
 */
export function scanPI(xml, pos, len, strictChars, captureValue) {
  const nameEnd = scanName(xml, pos, len)
  if (nameEnd === pos) {
    throw xmlErrorAt(
      'ERR_XML_INVALID_PI',
      'Missing processing instruction target name',
      xml,
      pos
    )
  }
  const target = xml.slice(pos, nameEnd)
  if (target.length === 3 && target.toLowerCase() === 'xml') {
    throw xmlErrorAt(
      'ERR_XML_INVALID_PI',
      'Processing instruction target "xml" is reserved',
      xml,
      pos
    )
  }

  let cur = nameEnd
  if (
    cur + 1 < len &&
    xml.charCodeAt(cur) === 63 &&
    xml.charCodeAt(cur + 1) === 62
  ) {
    return { target, value: '', nextPos: cur + 2 }
  }
  if (cur >= len || !isXmlWhitespace(xml.charCodeAt(cur))) {
    throw xmlErrorAt(
      'ERR_XML_INVALID_PI',
      'Expected whitespace after processing instruction target',
      xml,
      cur
    )
  }
  cur = skipWs(xml, cur, len)
  const end = xml.indexOf('?>', cur)
  if (end === -1) {
    throw xmlErrorAt(
      'ERR_XML_INVALID_PI',
      'Unterminated processing instruction',
      xml,
      pos - 2
    )
  }
  if (strictChars) validateXmlChars(xml, cur, end)
  return {
    target,
    value: captureValue ? normalizeLineEndings(xml.slice(cur, end)) : '',
    nextPos: end + 2,
  }
}

/**
 * Skip a `<!DOCTYPE ...>` declaration when `allowDoctype` is enabled.
 * Rejects immediately with `ERR_XML_DOCTYPE_DISALLOWED` when `allowDoctype` is false.
 *
 * @param {string} xml
 * @param {number} pos - Index of `<` starting `<!DOCTYPE`
 * @param {number} len
 * @param {boolean} allowDoctype
 * @param {boolean} seenDoctype
 * @param {boolean} seenRoot
 * @param {boolean} strictChars
 * @returns {number} Index immediately after the closing `>`
 */
export function skipDoctype(
  xml,
  pos,
  len,
  allowDoctype,
  seenDoctype,
  seenRoot,
  strictChars
) {
  if (!allowDoctype) {
    throw xmlErrorAt(
      'ERR_XML_DOCTYPE_DISALLOWED',
      'DOCTYPE declarations are not allowed',
      xml,
      pos
    )
  }
  if (seenDoctype || seenRoot) {
    throw xmlErrorAt(
      'ERR_XML_UNEXPECTED_CONTENT',
      'Unexpected DOCTYPE declaration',
      xml,
      pos
    )
  }
  let i = pos + 9
  if (i >= len || !isXmlWhitespace(xml.charCodeAt(i))) {
    throw xmlErrorAt(
      'ERR_XML_UNEXPECTED_CONTENT',
      'Expected whitespace after DOCTYPE',
      xml,
      i
    )
  }
  i = skipWs(xml, i, len)
  const nameEnd = scanName(xml, i, len)
  if (nameEnd === i) {
    throw xmlErrorAt(
      'ERR_XML_INVALID_NAME',
      'Missing root name in DOCTYPE declaration',
      xml,
      i
    )
  }
  i = nameEnd

  let inSubset = false
  let quote = 0
  while (i < len) {
    const c = xml.charCodeAt(i)
    if (quote !== 0) {
      if (c === quote) quote = 0
      i++
      continue
    }
    if (c === 34 || c === 39) {
      quote = c
      i++
      continue
    }
    if (inSubset) {
      if (c === 93) {
        inSubset = false
        i++
        continue
      }
      if (c === 60 && xml.startsWith('<!--', i)) {
        const end = xml.indexOf('-->', i + 4)
        if (end === -1) {
          throw xmlErrorAt(
            'ERR_XML_INVALID_COMMENT',
            'Unterminated comment in DOCTYPE',
            xml,
            i
          )
        }
        i = end + 3
        continue
      }
      if (c === 60 && xml.startsWith('<?', i)) {
        const end = xml.indexOf('?>', i + 2)
        if (end === -1) {
          throw xmlErrorAt(
            'ERR_XML_INVALID_PI',
            'Unterminated processing instruction in DOCTYPE',
            xml,
            i
          )
        }
        i = end + 2
        continue
      }
    } else if (c === 91) {
      inSubset = true
      i++
      continue
    } else if (c === 62) {
      if (strictChars) validateXmlChars(xml, pos, i + 1)
      return i + 1
    }
    i++
  }

  throw xmlErrorAt(
    'ERR_XML_UNEXPECTED_EOF',
    'Unterminated DOCTYPE declaration',
    xml,
    pos
  )
}

/**
 * Resolve one `&...;` entity starting at `ampPos` inside `xml`.
 *
 * @param {string} xml
 * @param {number} ampPos
 * @param {number} limitEnd
 * @param {ResolvedInputConfig} cfg
 * @param {EntityBudget} budget
 * @returns {{ value: string, isCharRef: boolean, nextPos: number }}
 */
export function readEntityRef(xml, ampPos, limitEnd, cfg, budget) {
  const semi = xml.indexOf(';', ampPos + 1)
  if (semi === -1 || semi >= limitEnd) {
    throw xmlErrorAt(
      'ERR_XML_INVALID_ENTITY',
      'Unterminated entity reference',
      xml,
      ampPos
    )
  }
  const body = xml.slice(ampPos + 1, semi)
  const isCharRef = body.length > 0 && body.charCodeAt(0) === 35
  const resolved = resolveXmlEntityBody(body, cfg.strictChars, cfg.entities)
  if (resolved === undefined) {
    throw xmlErrorAt(
      isCharRef ? 'ERR_XML_INVALID_ENTITY' : 'ERR_XML_UNKNOWN_ENTITY',
      isCharRef
        ? 'Invalid numeric character reference'
        : 'Unknown named entity',
      xml,
      ampPos
    )
  }
  if (resolved.isCustom) {
    budget.expansions++
    budget.expandedChars += resolved.value.length
    if (
      budget.expansions > cfg.maxEntityExpansions ||
      budget.expandedChars > cfg.maxExpandedChars
    ) {
      throw xmlErrorAt(
        'ERR_XML_ENTITY_EXPANSION_LIMIT',
        'Entity expansion limit exceeded',
        xml,
        ampPos
      )
    }
  }
  return { value: resolved.value, isCharRef, nextPos: semi + 1 }
}

/**
 * Validate a non-ASCII (or control) UTF-16 code unit at `xml[i]` and return the
 * index step (`2` for a valid surrogate pair, `1` otherwise).
 *
 * @param {string} xml
 * @param {number} i
 * @param {number} end
 * @param {boolean} strictChars
 * @returns {number}
 */
function stepNonPlainChar(xml, i, end, strictChars) {
  const c = xml.charCodeAt(i)
  if (c >= 0xd800 && c <= 0xdfff) {
    if (c <= 0xdbff && i + 1 < end) {
      const lo = xml.charCodeAt(i + 1)
      if (lo >= 0xdc00 && lo <= 0xdfff) return 2
    }
    if (strictChars) {
      throw xmlErrorAt(
        'ERR_XML_INVALID_CHAR',
        'Invalid XML 1.0 character',
        xml,
        i
      )
    }
    return 1
  }
  if (strictChars && (c < 0x20 || c === 0xfffe || c === 0xffff)) {
    throw xmlErrorAt(
      'ERR_XML_INVALID_CHAR',
      'Invalid XML 1.0 character',
      xml,
      i
    )
  }
  return 1
}

/**
 * Read and normalize an XML 1.0 §3.3.3 attribute value starting right after
 * the opening quote (`"` or `'`).
 *
 * @param {string} xml
 * @param {number} start
 * @param {number} len
 * @param {number} quote - 34 (`"`) or 39 (`'`)
 * @param {ResolvedInputConfig} cfg
 * @param {EntityBudget} budget
 * @returns {{ value: string, nextPos: number }}
 */
export function readAttributeValue(xml, start, len, quote, cfg, budget) {
  let i = start
  while (i < len) {
    const c = xml.charCodeAt(i)
    if (c >= 0x20 && c < 0x80 && c !== quote && c !== 38 && c !== 60) {
      i++
      continue
    }
    if (c === quote) return { value: xml.slice(start, i), nextPos: i + 1 }
    break
  }

  let out = i > start ? xml.slice(start, i) : ''
  let chunkStart = i

  while (i < len) {
    const c = xml.charCodeAt(i)
    if (c === quote) {
      if (i > chunkStart) out += xml.slice(chunkStart, i)
      return { value: out, nextPos: i + 1 }
    }
    if (c === 60) {
      throw xmlErrorAt(
        'ERR_XML_INVALID_ATTRIBUTE',
        'Character "<" is not permitted in attribute value',
        xml,
        i
      )
    }
    if (c === 38) {
      if (i > chunkStart) out += xml.slice(chunkStart, i)
      const ent = readEntityRef(xml, i, len, cfg, budget)
      out +=
        !ent.isCharRef && cfg.entities !== undefined
          ? normalizeAttrEntityWhitespace(ent.value)
          : ent.value
      i = ent.nextPos
      chunkStart = i
      continue
    }
    if (c === 9 || c === 10 || c === 13) {
      if (i > chunkStart) out += xml.slice(chunkStart, i)
      out += ' '
      i += c === 13 && i + 1 < len && xml.charCodeAt(i + 1) === 10 ? 2 : 1
      chunkStart = i
      continue
    }
    i += stepNonPlainChar(xml, i, len, cfg.strictChars)
  }

  throw xmlErrorAt(
    'ERR_XML_INVALID_ATTRIBUTE',
    'Unterminated attribute value',
    xml,
    start - 1
  )
}

/**
 * @param {string} str
 * @returns {string}
 */
function normalizeAttrEntityWhitespace(str) {
  let out = ''
  let last = 0
  const len = str.length
  for (let i = 0; i < len; i++) {
    const c = str.charCodeAt(i)
    if (c === 9 || c === 10 || c === 13) {
      if (i > last) out += str.slice(last, i)
      out += ' '
      if (c === 13 && i + 1 < len && str.charCodeAt(i + 1) === 10) i++
      last = i + 1
    }
  }
  if (last === 0) return str
  if (last < len) out += str.slice(last)
  return out
}

/**
 * Read, validate, EOL-normalize, and unescape element text in `xml[start..end)`.
 *
 * @param {string} xml
 * @param {number} start
 * @param {number} end
 * @param {ResolvedInputConfig} cfg
 * @param {EntityBudget} budget
 * @returns {string}
 */
export function readElementText(xml, start, end, cfg, budget) {
  let i = start
  while (i < end) {
    const c = xml.charCodeAt(i)
    if (c < 128 && (ASCII_FLAGS[c] & FLAG_PLAIN_TEXT) !== 0) {
      i++
      continue
    }
    break
  }
  if (i === end) return xml.slice(start, end)

  let out = i > start ? xml.slice(start, i) : ''
  let chunkStart = i

  while (i < end) {
    const c = xml.charCodeAt(i)
    if (c < 128) {
      if ((ASCII_FLAGS[c] & FLAG_PLAIN_TEXT) !== 0) {
        i++
        continue
      }
      if (c === 38) {
        if (i > chunkStart) out += xml.slice(chunkStart, i)
        const ent = readEntityRef(xml, i, end, cfg, budget)
        out += ent.value
        i = ent.nextPos
        chunkStart = i
        continue
      }
      if (c === 13) {
        if (i > chunkStart) out += xml.slice(chunkStart, i)
        out += '\n'
        i += i + 1 < end && xml.charCodeAt(i + 1) === 10 ? 2 : 1
        chunkStart = i
        continue
      }
      if (c === 93) {
        if (
          i + 2 < end &&
          xml.charCodeAt(i + 1) === 93 &&
          xml.charCodeAt(i + 2) === 62
        ) {
          throw xmlErrorAt(
            'ERR_XML_INVALID_CDATA',
            'Sequence "]]>" is not permitted in element text',
            xml,
            i
          )
        }
        i++
        continue
      }
      i += stepNonPlainChar(xml, i, end, cfg.strictChars)
      continue
    }

    i += stepNonPlainChar(xml, i, end, cfg.strictChars)
  }

  if (end > chunkStart) out += xml.slice(chunkStart, end)
  return out
}

/**
 * Validate a Namespaces in XML 1.0 `QName` and split into `{ prefix, localName }`.
 *
 * @param {string} name
 * @param {string} xml
 * @param {number} offset
 * @returns {{ prefix: string, localName: string }}
 */
export function splitQNameStrict(name, xml, offset) {
  const colon = name.indexOf(':')
  if (colon === -1) return { prefix: '', localName: name }
  if (
    colon === 0 ||
    colon === name.length - 1 ||
    name.indexOf(':', colon + 1) !== -1
  ) {
    throw xmlErrorAt(
      'ERR_XML_INVALID_NAMESPACE',
      'Invalid namespace-qualified name (QName)',
      xml,
      offset
    )
  }
  const c = name.charCodeAt(colon + 1)
  let validLocalStart = false
  if (c < 128) {
    validLocalStart = (ASCII_FLAGS[c] & FLAG_NAME_START) !== 0
  } else if (c >= 0xd800 && c <= 0xdbff && colon + 2 < name.length) {
    const lo = name.charCodeAt(colon + 2)
    validLocalStart = isNameStartChar(
      ((c - 0xd800) << 10) + (lo - 0xdc00) + 0x10000
    )
  } else {
    validLocalStart = isNameStartChar(c)
  }
  if (!validLocalStart) {
    throw xmlErrorAt(
      'ERR_XML_INVALID_NAMESPACE',
      'Invalid local name in QName',
      xml,
      offset + colon + 1
    )
  }
  return { prefix: name.slice(0, colon), localName: name.slice(colon + 1) }
}

/** Shared immutable root namespace scope (used when no `xmlns*` is declared). */
const ROOT_NS_SCOPE = new Map([['xml', XML_NS_URI]])

/**
 * Push a copy-on-write namespace scope and validate Namespaces in XML 1.0.
 *
 * @param {string} elemName
 * @param {Record<string, string>} attrs
 * @param {Map<string, string>[]} nsStack
 * @param {string} xml
 * @param {number} elemOffset
 * @returns {{ prefix: string, localName: string, namespaceUri: string | undefined, scope: Map<string, string> }}
 */
export function validateAndPushNamespaceScope(
  elemName,
  attrs,
  nsStack,
  xml,
  elemOffset
) {
  const parentScope =
    nsStack.length > 0 ? nsStack[nsStack.length - 1] : ROOT_NS_SCOPE
  /** @type {Map<string, string>} */
  let scope = parentScope
  let cloned = false

  const attrKeys = Object.keys(attrs)
  for (let i = 0; i < attrKeys.length; i++) {
    const k = attrKeys[i]
    const v = attrs[k]
    if (k === 'xmlns') {
      if (v === XML_NS_URI || v === XMLNS_NS_URI) {
        throw xmlErrorAt(
          'ERR_XML_INVALID_NAMESPACE',
          'Reserved namespace URI cannot be bound as default namespace',
          xml,
          elemOffset
        )
      }
      if (!cloned) {
        scope = new Map(parentScope)
        cloned = true
      }
      scope.set('', v)
    } else if (k.startsWith('xmlns:')) {
      const { localName: prefix } = splitQNameStrict(k, xml, elemOffset)
      if (prefix === 'xmlns') {
        throw xmlErrorAt(
          'ERR_XML_INVALID_NAMESPACE',
          'Prefix "xmlns" cannot be declared',
          xml,
          elemOffset
        )
      }
      if (prefix === 'xml') {
        if (v !== XML_NS_URI) {
          throw xmlErrorAt(
            'ERR_XML_INVALID_NAMESPACE',
            'Prefix "xml" must only bind to its reserved URI',
            xml,
            elemOffset
          )
        }
      } else if (v === '') {
        throw xmlErrorAt(
          'ERR_XML_INVALID_NAMESPACE',
          'Namespace prefix cannot be unbound in Namespaces in XML 1.0',
          xml,
          elemOffset
        )
      } else if (v === XML_NS_URI || v === XMLNS_NS_URI) {
        throw xmlErrorAt(
          'ERR_XML_INVALID_NAMESPACE',
          'Reserved namespace URI cannot be bound to another prefix',
          xml,
          elemOffset
        )
      }
      if (!cloned) {
        scope = new Map(parentScope)
        cloned = true
      }
      scope.set(prefix, v)
    }
  }

  const { prefix: elemPrefix, localName: elemLocal } = splitQNameStrict(
    elemName,
    xml,
    elemOffset
  )
  if (elemPrefix === 'xmlns') {
    throw xmlErrorAt(
      'ERR_XML_INVALID_NAMESPACE',
      'Element name cannot use reserved prefix "xmlns"',
      xml,
      elemOffset
    )
  }
  let namespaceUri
  if (elemPrefix === '') {
    const defUri = scope.get('')
    namespaceUri = defUri !== undefined && defUri !== '' ? defUri : undefined
  } else {
    namespaceUri = scope.get(elemPrefix)
    if (namespaceUri === undefined) {
      throw xmlErrorAt(
        'ERR_XML_INVALID_NAMESPACE',
        'Undeclared namespace prefix on element',
        xml,
        elemOffset
      )
    }
  }

  if (attrKeys.length > 0) {
    /** @type {Set<string> | undefined} */
    let expandedNames
    for (let i = 0; i < attrKeys.length; i++) {
      const k = attrKeys[i]
      if (k === 'xmlns' || k.startsWith('xmlns:')) continue
      const { prefix: aPrefix, localName: aLocal } = splitQNameStrict(
        k,
        xml,
        elemOffset
      )
      if (aPrefix !== '') {
        const uri = scope.get(aPrefix)
        if (uri === undefined) {
          throw xmlErrorAt(
            'ERR_XML_INVALID_NAMESPACE',
            'Undeclared namespace prefix on attribute',
            xml,
            elemOffset
          )
        }
        if (expandedNames === undefined) expandedNames = new Set()
        const expanded = `${uri}\0${aLocal}`
        if (expandedNames.has(expanded)) {
          throw xmlErrorAt(
            'ERR_XML_DUPLICATE_ATTRIBUTE',
            'Duplicate expanded attribute name',
            xml,
            elemOffset
          )
        }
        expandedNames.add(expanded)
      }
    }
  }

  nsStack.push(scope)
  return { prefix: elemPrefix, localName: elemLocal, namespaceUri, scope }
}
