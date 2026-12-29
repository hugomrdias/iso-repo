/**
 * XML 1.0 predefined entities, numeric character references, and fast escaping.
 *
 * Completely independent of HTML5 named entities so XML-only consumers pay
 * zero bundle size for HTML entity tables.
 *
 * @module
 */

import { isXmlChar } from './chars.js'
import { XmlError } from './errors.js'

/**
 * @import { UnescapeXmlOptions } from './types.js'
 */

const DEFAULT_MAX_ENTITY_EXPANSIONS = 10_000
const DEFAULT_MAX_EXPANDED_CHARS = 1_048_576

/**
 * Escape XML text content (`&`, `<`, `>`, and `\r`).
 *
 * Escapes `\r` as `&#xD;` so XML 1.0 §2.11 end-of-line normalization does not
 * convert literal carriage returns into `\n` on round-trip.
 * Fast-paths when no escapable character is present (returns `text` untouched).
 *
 * @param {string} text
 * @returns {string}
 */
export function escapeXml(text) {
  const len = text.length
  let out = ''
  let last = 0
  for (let i = 0; i < len; i++) {
    const c = text.charCodeAt(i)
    let rep = ''
    if (c === 38) {
      rep = '&amp;'
    } else if (c === 60) {
      rep = '&lt;'
    } else if (c === 62) {
      rep = '&gt;'
    } else if (c === 13) {
      rep = '&#xD;'
    } else {
      continue
    }
    if (i > last) out += text.slice(last, i)
    out += rep
    last = i + 1
  }
  if (last === 0) return text
  if (last < len) out += text.slice(last)
  return out
}

/**
 * Escape an XML attribute value.
 *
 * Escapes `&`, `<`, `>`, the active quote character (`"` or `'`), and control
 * whitespace (`\t`, `\n`, `\r`) as numeric character references so XML 1.0
 * §3.3.3 attribute-value normalization preserves them losslessly on round-trip.
 *
 * @param {string} value
 * @param {'"' | "'"} [quote='"']
 * @returns {string}
 */
export function escapeXmlAttr(value, quote = '"') {
  const quoteCode = quote === "'" ? 39 : 34
  const len = value.length
  let out = ''
  let last = 0
  for (let i = 0; i < len; i++) {
    const c = value.charCodeAt(i)
    let rep = ''
    if (c === 38) {
      rep = '&amp;'
    } else if (c === 60) {
      rep = '&lt;'
    } else if (c === 62) {
      rep = '&gt;'
    } else if (c === quoteCode) {
      rep = quoteCode === 34 ? '&quot;' : '&apos;'
    } else if (c === 9) {
      rep = '&#x9;'
    } else if (c === 10) {
      rep = '&#xA;'
    } else if (c === 13) {
      rep = '&#xD;'
    } else {
      continue
    }
    if (i > last) out += value.slice(last, i)
    out += rep
    last = i + 1
  }
  if (last === 0) return value
  if (last < len) out += value.slice(last)
  return out
}

/**
 * Decode a single XML entity or numeric character reference body (the text
 * strictly between `&` and `;`, e.g. `'amp'`, `'#233'`, `'#x20AC'`).
 *
 * Returns `undefined` if unknown/invalid (does not throw).
 *
 * @param {string} body
 * @param {boolean} strictChars
 * @param {Readonly<Record<string, string>>} [customEntities]
 * @returns {{ value: string, isCustom: boolean } | undefined}
 */
export function resolveXmlEntityBody(body, strictChars, customEntities) {
  const len = body.length
  if (len === 0) return undefined

  // Numeric character reference: &#digits; or &#xhex;
  if (body.charCodeAt(0) === 35) {
    if (len < 2) return undefined
    let cp = 0
    if (body.charCodeAt(1) === 120) {
      // Lowercase 'x' only per XML 1.0 §4.1 ('&#X' is NOT valid XML 1.0!)
      if (len < 3) return undefined
      for (let i = 2; i < len; i++) {
        const c = body.charCodeAt(i)
        let digit = -1
        if (c >= 48 && c <= 57) digit = c - 48
        else if (c >= 65 && c <= 70) digit = c - 55
        else if (c >= 97 && c <= 102) digit = c - 87
        else return undefined
        cp = cp * 16 + digit
        if (cp > 0x10ffff) return undefined
      }
    } else {
      for (let i = 1; i < len; i++) {
        const c = body.charCodeAt(i)
        if (c < 48 || c > 57) return undefined
        cp = cp * 10 + (c - 48)
        if (cp > 0x10ffff) return undefined
      }
    }
    if (strictChars && !isXmlChar(cp)) return undefined
    if (!strictChars && (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff))) {
      return undefined
    }
    return { value: String.fromCodePoint(cp), isCustom: false }
  }

  // XML 1.0 §4.6 predefined entities
  if (len === 2) {
    if (body === 'lt') return { value: '<', isCustom: false }
    if (body === 'gt') return { value: '>', isCustom: false }
  } else if (len === 3) {
    if (body === 'amp') return { value: '&', isCustom: false }
  } else if (len === 4) {
    if (body === 'quot') return { value: '"', isCustom: false }
    if (body === 'apos') return { value: "'", isCustom: false }
  }

  if (customEntities !== undefined && Object.hasOwn(customEntities, body)) {
    return { value: customEntities[body], isCustom: true }
  }

  return undefined
}

/**
 * Decode a single XML entity reference (with or without leading `&` and trailing `;`).
 * Returns `undefined` if unknown or invalid.
 *
 * @param {string} ref
 * @param {UnescapeXmlOptions} [options]
 * @returns {string | undefined}
 */
export function decodeXmlEntity(ref, options) {
  let body = ref
  if (body.startsWith('&') && body.endsWith(';')) {
    body = body.slice(1, -1)
  }
  const res = resolveXmlEntityBody(
    body,
    options?.strictChars ?? true,
    options?.entities
  )
  return res?.value
}

/**
 * Unescape XML predefined entities and numeric character references in `text`.
 *
 * Fast-paths when no `&` is present (returns `text` untouched, zero allocation).
 * In strict mode (default), throws redacted `XmlError` on unterminated, invalid,
 * or unknown entities and enforces custom-entity expansion limits.
 *
 * @param {string} text
 * @param {UnescapeXmlOptions} [options]
 * @returns {string}
 */
export function unescapeXml(text, options) {
  const firstAmp = text.indexOf('&')
  if (firstAmp === -1) return text

  const strict = options?.strict ?? true
  const strictChars = options?.strictChars ?? true
  const customEntities = options?.entities
  const maxExpansions =
    options?.maxEntityExpansions ?? DEFAULT_MAX_ENTITY_EXPANSIONS
  const maxExpandedChars =
    options?.maxExpandedChars ?? DEFAULT_MAX_EXPANDED_CHARS

  let out = text.slice(0, firstAmp)
  let pos = firstAmp
  const len = text.length
  let expansions = 0
  let expandedChars = 0

  while (pos < len) {
    const semi = text.indexOf(';', pos + 1)
    if (semi === -1) {
      if (strict) {
        throw new XmlError(
          'ERR_XML_INVALID_ENTITY',
          'Unterminated entity reference',
          {
            offset: pos,
          }
        )
      }
      out += text.slice(pos)
      break
    }

    const body = text.slice(pos + 1, semi)
    // Reject nested '&' inside an unterminated entity (e.g. "a & b &amp;")
    if (body.indexOf('&') !== -1) {
      if (strict) {
        throw new XmlError(
          'ERR_XML_INVALID_ENTITY',
          'Unterminated entity reference',
          {
            offset: pos,
          }
        )
      }
      const nextAmp = text.indexOf('&', pos + 1)
      out += text.slice(pos, nextAmp)
      pos = nextAmp
      continue
    }

    const resolved = resolveXmlEntityBody(body, strictChars, customEntities)
    if (resolved === undefined) {
      if (strict) {
        const isNumeric = body.length > 0 && body.charCodeAt(0) === 35
        throw new XmlError(
          isNumeric ? 'ERR_XML_INVALID_ENTITY' : 'ERR_XML_UNKNOWN_ENTITY',
          isNumeric
            ? 'Invalid numeric character reference'
            : 'Unknown named entity',
          { offset: pos }
        )
      }
      out += text.slice(pos, semi + 1)
    } else {
      if (resolved.isCustom) {
        expansions++
        expandedChars += resolved.value.length
        if (expansions > maxExpansions || expandedChars > maxExpandedChars) {
          throw new XmlError(
            'ERR_XML_ENTITY_EXPANSION_LIMIT',
            'Entity expansion limit exceeded',
            { offset: pos }
          )
        }
      }
      out += resolved.value
    }

    const nextAmp = text.indexOf('&', semi + 1)
    if (nextAmp === -1) {
      out += text.slice(semi + 1)
      break
    }
    if (nextAmp > semi + 1) {
      out += text.slice(semi + 1, nextAmp)
    }
    pos = nextAmp
  }

  return out
}
