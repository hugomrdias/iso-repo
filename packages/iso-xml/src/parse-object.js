/**
 * Single-pass direct-to-object XML 1.0 parser (`parseObject`).
 *
 * Builds plain JS objects directly from the XML stream with ZERO intermediate
 * DOM nodes, zero per-element `Map` allocations, lazy object creation (leaf
 * text elements allocate zero objects), exact string preservation, and
 * prototype-pollution safety.
 *
 * @module
 */

import {
  ASCII_FLAGS,
  FLAG_WS,
  isXmlWhitespace,
  trimXmlWhitespace,
} from './chars.js'
import {
  createRecord,
  isAllXmlWhitespace,
  readAttributeValue,
  readElementText,
  resolveInputConfig,
  scanCdata,
  scanComment,
  scanName,
  scanPI,
  scanXmlDecl,
  setSafeProp,
  skipDoctype,
  skipWs,
  stripPrefix,
  validateAndPushNamespaceScope,
} from './core.js'
import { xmlErrorAt } from './errors.js'
import { decodeXmlInput } from './utf8.js'

/**
 * @import {
 *   ParseObjectOptions,
 *   RepeatingTagMatcher,
 *   XmlRootInfo,
 * } from './types.js'
 * @import { EntityBudget, ResolvedInputConfig } from './core.js'
 */

/**
 * @typedef {ResolvedInputConfig & {
 *   stripNamespacePrefix: boolean,
 *   ignoreNamespaceDeclarations: boolean,
 *   attributePrefix: string,
 *   textKey: string,
 *   trimText: boolean,
 *   trimAttributes: boolean,
 *   repeatingSet: ReadonlySet<string> | undefined,
 *   repeatingFn: ((name: string, path: readonly string[]) => boolean) | undefined,
 *   nullPrototype: boolean,
 *   onRoot: ((root: XmlRootInfo) => void) | undefined,
 * }} ResolvedObjectConfig
 */

/** @type {ResolvedObjectConfig} */
const DEFAULT_OBJECT_CONFIG = {
  ...resolveInputConfig(undefined),
  stripNamespacePrefix: false,
  ignoreNamespaceDeclarations: false,
  attributePrefix: '@_',
  textKey: '#text',
  trimText: true,
  trimAttributes: false,
  repeatingSet: undefined,
  repeatingFn: undefined,
  nullPrototype: false,
  onRoot: undefined,
}

/** @type {WeakMap<ParseObjectOptions, ResolvedObjectConfig>} */
const objectConfigCache = new WeakMap()

/**
 * Resolve and cache {@link ParseObjectOptions}.
 *
 * @param {ParseObjectOptions | undefined} options
 * @returns {ResolvedObjectConfig}
 */
export function resolveObjectConfig(options) {
  if (options === undefined) return DEFAULT_OBJECT_CONFIG
  const isFrozen = Object.isFrozen(options)
  if (isFrozen) {
    const cached = objectConfigCache.get(options)
    if (cached !== undefined) return cached
  }
  const base = resolveInputConfig(options)

  /** @type {ReadonlySet<string> | undefined} */
  let repeatingSet
  /** @type {((name: string, path: readonly string[]) => boolean) | undefined} */
  let repeatingFn
  /** @type {RepeatingTagMatcher | undefined} */
  const rep = options.repeatingTags
  if (rep !== undefined) {
    if (typeof rep === 'function') {
      repeatingFn = rep
    } else if (rep instanceof Set) {
      repeatingSet = rep
    } else {
      repeatingSet = new Set(rep)
    }
  }

  /** @type {ResolvedObjectConfig} */
  const cfg = {
    ...base,
    stripNamespacePrefix: options.stripNamespacePrefix ?? false,
    ignoreNamespaceDeclarations: options.ignoreNamespaceDeclarations ?? false,
    attributePrefix: options.attributePrefix ?? '@_',
    textKey: options.textKey ?? '#text',
    trimText: options.trimText ?? true,
    trimAttributes: options.trimAttributes ?? false,
    repeatingSet,
    repeatingFn,
    nullPrototype: options.nullPrototype ?? false,
    onRoot: options.onRoot,
  }
  if (isFrozen) {
    objectConfigCache.set(options, cfg)
  }
  return cfg
}

/**
 * Assign an attribute onto an object-mode element record without silently
 * dropping colliding attributes when `stripNamespacePrefix` is enabled.
 *
 * Unprefixed attributes keep the bare key (`@_type`), while colliding prefixed
 * attributes preserve their prefix (`@_xsi:type`).
 *
 * @param {Record<string, any>} elemObj
 * @param {string} attrName
 * @param {string} outVal
 * @param {string} attrPrefix
 * @param {boolean} stripNs
 * @param {Map<string, string> | undefined} strippedSources
 * @returns {Map<string, string> | undefined}
 */
export function setObjectAttribute(
  elemObj,
  attrName,
  outVal,
  attrPrefix,
  stripNs,
  strippedSources
) {
  if (!stripNs) {
    setSafeProp(elemObj, attrPrefix + attrName, outVal)
    return strippedSources
  }
  const local = stripPrefix(attrName)
  const targetKey = attrPrefix + local
  const isPrefixed = local !== attrName
  if (Object.hasOwn(elemObj, targetKey)) {
    if (isPrefixed) {
      setSafeProp(elemObj, attrPrefix + attrName, outVal)
      return strippedSources
    }
    const prevRaw = strippedSources?.get(targetKey)
    if (prevRaw !== undefined) {
      setSafeProp(elemObj, attrPrefix + prevRaw, elemObj[targetKey])
      strippedSources?.delete(targetKey)
    }
    setSafeProp(elemObj, targetKey, outVal)
    return strippedSources
  }
  setSafeProp(elemObj, targetKey, outVal)
  if (isPrefixed) {
    const map = strippedSources ?? new Map()
    map.set(targetKey, attrName)
    return map
  }
  return strippedSources
}

/**
 * Attach a completed child element value onto its parent object.
 * Promotes scalar -> array only when a 2nd sibling arrives (or immediately if
 * matched by `repeatingTags`).
 *
 * @param {Record<string, any>} parentObj
 * @param {string} key
 * @param {unknown} value
 * @param {boolean} isRepeating
 */
export function attachChildValue(parentObj, key, value, isRepeating) {
  if (Object.hasOwn(parentObj, key)) {
    const existing = parentObj[key]
    if (Array.isArray(existing)) {
      existing.push(value)
    } else {
      setSafeProp(parentObj, key, [existing, value])
    }
  } else {
    setSafeProp(parentObj, key, isRepeating ? [value] : value)
  }
}

/**
 * Parse an XML 1.0 document (`string` or UTF-8/UTF-16 `Uint8Array`) directly
 * into a plain JavaScript object in a single pass with zero intermediate DOM.
 *
 * @param {string | Uint8Array} input
 * @param {ParseObjectOptions} [options]
 * @returns {Record<string, unknown>}
 */
export function parseObject(input, options) {
  const cfg = resolveObjectConfig(options)
  const { xml } = decodeXmlInput(input, cfg.maxBytes)
  const len = xml.length

  /** @type {EntityBudget} */
  const budget = { expansions: 0, expandedChars: 0 }

  // Parallel flat stacks for open elements (zero frame-object allocations).
  /** @type {string[]} */
  const rawNameStack = []
  /** @type {string[]} */
  const outNameStack = []
  /** @type {(Record<string, any> | undefined)[]} */
  const objStack = []
  /** @type {string[]} */
  const textStack = []
  /** @type {Map<string, string>[]} */
  const nsStack = []

  const stripNs = cfg.stripNamespacePrefix
  const ignoreNsDecls = cfg.ignoreNamespaceDeclarations
  const attrPrefix = cfg.attributePrefix
  const textKey = cfg.textKey
  const trimText = cfg.trimText
  const trimAttrs = cfg.trimAttributes
  const repeatingSet = cfg.repeatingSet
  const repeatingFn = cfg.repeatingFn
  const nullProto = cfg.nullPrototype

  /** @type {Record<string, unknown> | undefined} */
  let rootResult
  let seenDoctype = false
  let seenRoot = false
  let nodeCount = 0
  let pos = 0

  // Optional XML declaration at offset 0.
  if (
    len >= 6 &&
    xml.charCodeAt(0) === 60 &&
    xml.charCodeAt(1) === 63 &&
    xml.charCodeAt(2) === 120 &&
    xml.charCodeAt(3) === 109 &&
    xml.charCodeAt(4) === 108 &&
    (isXmlWhitespace(xml.charCodeAt(5)) || xml.charCodeAt(5) === 63)
  ) {
    const res = scanXmlDecl(xml, len)
    pos = res.nextPos
  }

  while (pos < len) {
    const lt = xml.indexOf('<', pos)
    if (lt === -1) {
      if (rawNameStack.length > 0) {
        throw xmlErrorAt('unclosed-tag', 'Unclosed XML element', xml, pos)
      }
      if (!isAllXmlWhitespace(xml, pos, len)) {
        throw xmlErrorAt(
          'unexpected-content',
          'Unexpected character data outside root element',
          xml,
          pos
        )
      }
      break
    }

    // Handle text between pos and lt.
    if (lt > pos) {
      const depth = rawNameStack.length
      if (depth === 0) {
        if (!isAllXmlWhitespace(xml, pos, lt)) {
          throw xmlErrorAt(
            'unexpected-content',
            'Unexpected character data outside root element',
            xml,
            pos
          )
        }
      } else {
        const top = depth - 1
        // Fast skip leading/inter-element whitespace-only runs when trimText is true.
        if (
          trimText &&
          textStack[top].length === 0 &&
          isAllXmlWhitespace(xml, pos, lt)
        ) {
          // Skipped with zero slice allocation!
        } else {
          const textVal = readElementText(xml, pos, lt, cfg, budget)
          if (textStack[top].length === 0) {
            textStack[top] = textVal
          } else {
            textStack[top] += textVal
          }
        }
      }
    }

    const nextIdx = lt + 1
    if (nextIdx >= len) {
      throw xmlErrorAt('unexpected-eof', 'Unexpected end of XML input', xml, lt)
    }
    const c1 = xml.charCodeAt(nextIdx)

    // 1. Closing tag: </name>
    if (c1 === 47) {
      const depth = rawNameStack.length
      if (depth === 0) {
        throw xmlErrorAt(
          'unexpected-close-tag',
          'Unexpected closing tag',
          xml,
          lt
        )
      }
      const top = depth - 1
      const expected = rawNameStack[top]
      const nameStart = lt + 2
      const expectedEnd = nameStart + expected.length

      if (
        expectedEnd <= len &&
        xml.startsWith(expected, nameStart) &&
        (expectedEnd === len ||
          xml.charCodeAt(expectedEnd) === 62 ||
          isXmlWhitespace(xml.charCodeAt(expectedEnd)))
      ) {
        // Matched expected tag name without slicing.
      } else {
        const nameEnd = scanName(xml, nameStart, len)
        if (nameEnd === nameStart) {
          throw xmlErrorAt(
            'invalid-name',
            'Invalid closing tag name',
            xml,
            nameStart
          )
        }
        throw xmlErrorAt('mismatched-tag', 'Mismatched closing tag', xml, lt)
      }

      const afterName = skipWs(xml, expectedEnd, len)
      if (afterName >= len || xml.charCodeAt(afterName) !== 62) {
        throw xmlErrorAt(
          'unclosed-tag',
          'Expected ">" at end of closing tag',
          xml,
          afterName
        )
      }

      // Finalize popped element value.
      const elemKey = outNameStack[top]
      const elemObj = objStack[top]
      const rawText = textStack[top]
      const finalText = trimText ? trimXmlWhitespace(rawText) : rawText

      /** @type {Record<string, any> | string} */
      let elemValue
      if (elemObj === undefined) {
        elemValue = finalText
      } else {
        if (finalText.length > 0) {
          setSafeProp(elemObj, textKey, finalText)
        }
        elemValue = elemObj
      }

      const isRepeating =
        depth > 1 &&
        Boolean(
          repeatingSet?.has(elemKey) || repeatingFn?.(elemKey, outNameStack)
        )

      rawNameStack.pop()
      outNameStack.pop()
      objStack.pop()
      textStack.pop()
      if (cfg.namespaces) nsStack.pop()

      if (depth === 1) {
        rootResult = createRecord(nullProto)
        setSafeProp(rootResult, elemKey, elemValue)
      } else {
        const parentIdx = depth - 2
        let parentObj = objStack[parentIdx]
        if (parentObj === undefined) {
          parentObj = createRecord(nullProto)
          objStack[parentIdx] = parentObj
        }
        attachChildValue(parentObj, elemKey, elemValue, isRepeating)
      }

      pos = afterName + 1
      continue
    }

    // 2. Markup declaration / comment / CDATA: <! ...
    if (c1 === 33) {
      if (xml.startsWith('<!--', lt)) {
        const res = scanComment(xml, lt + 4, cfg.strictChars, false)
        pos = res.nextPos
        continue
      }

      if (xml.startsWith('<![CDATA[', lt)) {
        const depth = rawNameStack.length
        if (depth === 0) {
          throw xmlErrorAt(
            'invalid-cdata',
            'CDATA section is not permitted outside root element',
            xml,
            lt
          )
        }
        const res = scanCdata(xml, lt + 9, cfg.strictChars)
        const top = depth - 1
        if (textStack[top].length === 0) {
          textStack[top] = res.value
        } else {
          textStack[top] += res.value
        }
        pos = res.nextPos
        continue
      }

      if (xml.startsWith('<!DOCTYPE', lt)) {
        if (rawNameStack.length > 0) {
          throw xmlErrorAt(
            cfg.allowDoctype ? 'unexpected-content' : 'doctype-disallowed',
            cfg.allowDoctype
              ? 'DOCTYPE declaration is not permitted inside an element'
              : 'DOCTYPE declarations are not allowed',
            xml,
            lt
          )
        }
        pos = skipDoctype(
          xml,
          lt,
          len,
          cfg.allowDoctype,
          seenDoctype,
          seenRoot,
          cfg.strictChars
        )
        seenDoctype = true
        continue
      }

      if (xml.startsWith('<!ENTITY', lt)) {
        throw xmlErrorAt(
          'doctype-disallowed',
          'ENTITY declarations are not allowed',
          xml,
          lt
        )
      }

      throw xmlErrorAt(
        'unexpected-content',
        'Invalid markup declaration',
        xml,
        lt
      )
    }

    // 3. Processing instruction: <?target ...?>
    if (c1 === 63) {
      const res = scanPI(xml, lt + 2, len, cfg.strictChars, false)
      pos = res.nextPos
      continue
    }

    // 4. Opening or self-closing element tag: <name ...>
    const depth = rawNameStack.length
    if (depth === 0 && seenRoot) {
      throw xmlErrorAt(
        'multiple-roots',
        'XML document must not contain multiple root elements',
        xml,
        lt
      )
    }

    const nameEnd = scanName(xml, nextIdx, len)
    if (nameEnd === nextIdx) {
      throw xmlErrorAt('invalid-name', 'Invalid element tag name', xml, nextIdx)
    }
    const rawName = xml.slice(nextIdx, nameEnd)
    const outName = stripNs ? stripPrefix(rawName) : rawName

    nodeCount++
    if (nodeCount > cfg.maxNodes) {
      throw xmlErrorAt(
        'max-nodes',
        'XML document exceeds maximum node count',
        xml,
        lt
      )
    }

    const isRoot = depth === 0
    const collectRoot = isRoot && cfg.onRoot !== undefined
    const needRawAttrs = cfg.namespaces || collectRoot

    /** @type {Record<string, string> | undefined} */
    let rawAttrs
    /** @type {Record<string, string> | undefined} */
    let rootNamespaces
    /** @type {Record<string, string> | undefined} */
    let rootNonNsAttrs
    /** @type {Record<string, any> | undefined} */
    let elemObj
    /** @type {Set<string> | undefined} */
    let seenAttrNames
    /** @type {Map<string, string> | undefined} */
    let strippedAttrSources

    let attrCount = 0
    let firstAttrName = ''
    let cur = nameEnd
    let selfClosing = false
    let tagClosed = false

    // Fast path: `<Tag>` with no attributes (most common case in data XML!).
    if (cur < len && xml.charCodeAt(cur) === 62) {
      cur++
      tagClosed = true
    } else if (
      cur + 1 < len &&
      xml.charCodeAt(cur) === 47 &&
      xml.charCodeAt(cur + 1) === 62
    ) {
      selfClosing = true
      tagClosed = true
      cur += 2
    } else {
      while (cur < len) {
        const ch = xml.charCodeAt(cur)
        if (ch === 62) {
          cur++
          tagClosed = true
          break
        }
        if (ch === 47) {
          if (cur + 1 >= len || xml.charCodeAt(cur + 1) !== 62) {
            throw xmlErrorAt(
              'unclosed-tag',
              'Expected ">" after "/" in self-closing tag',
              xml,
              cur
            )
          }
          selfClosing = true
          tagClosed = true
          cur += 2
          break
        }
        if (ch >= 128 || (ASCII_FLAGS[ch] & FLAG_WS) === 0) {
          throw xmlErrorAt(
            'invalid-attribute',
            'Expected whitespace before attribute name',
            xml,
            cur
          )
        }

        cur = skipWs(xml, cur + 1, len)
        if (cur >= len) {
          throw xmlErrorAt('unclosed-tag', 'Unterminated start tag', xml, lt)
        }
        const next = xml.charCodeAt(cur)
        if (next === 62) {
          cur++
          tagClosed = true
          break
        }
        if (next === 47) {
          if (cur + 1 >= len || xml.charCodeAt(cur + 1) !== 62) {
            throw xmlErrorAt(
              'unclosed-tag',
              'Expected ">" after "/" in self-closing tag',
              xml,
              cur
            )
          }
          selfClosing = true
          tagClosed = true
          cur += 2
          break
        }

        const attrNameEnd = scanName(xml, cur, len)
        if (attrNameEnd === cur) {
          throw xmlErrorAt('invalid-name', 'Invalid attribute name', xml, cur)
        }
        const attrName = xml.slice(cur, attrNameEnd)

        // Duplicate raw attribute check (zero Set allocation for 1-attribute tags like <Amt Ccy="EUR">!).
        if (attrCount === 0) {
          firstAttrName = attrName
        } else if (attrCount === 1) {
          if (attrName === firstAttrName) {
            throw xmlErrorAt(
              'duplicate-attribute',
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
              'duplicate-attribute',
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
            'max-attributes',
            'Element exceeds maximum attribute count',
            xml,
            cur
          )
        }

        cur = skipWs(xml, attrNameEnd, len)
        if (cur >= len || xml.charCodeAt(cur) !== 61) {
          throw xmlErrorAt(
            'invalid-attribute',
            'Expected "=" after attribute name',
            xml,
            cur
          )
        }
        cur = skipWs(xml, cur + 1, len)
        if (cur >= len) {
          throw xmlErrorAt(
            'invalid-attribute',
            'Missing attribute value',
            xml,
            cur
          )
        }
        const quote = xml.charCodeAt(cur)
        if (quote !== 34 && quote !== 39) {
          throw xmlErrorAt(
            'invalid-attribute',
            'Attribute value must be quoted',
            xml,
            cur
          )
        }

        const attrRes = readAttributeValue(
          xml,
          cur + 1,
          len,
          quote,
          cfg,
          budget
        )
        cur = attrRes.nextPos

        const rawVal = attrRes.value
        const outVal = trimAttrs ? trimXmlWhitespace(rawVal) : rawVal
        const isNsDecl = attrName === 'xmlns' || attrName.startsWith('xmlns:')

        if (needRawAttrs) {
          if (rawAttrs === undefined) rawAttrs = createRecord(true)
          setSafeProp(rawAttrs, attrName, rawVal)
        }

        if (collectRoot) {
          if (isNsDecl) {
            if (rootNamespaces === undefined)
              rootNamespaces = createRecord(false)
            const nsPrefix = attrName === 'xmlns' ? '' : attrName.slice(6)
            setSafeProp(rootNamespaces, nsPrefix, rawVal)
          } else {
            if (rootNonNsAttrs === undefined)
              rootNonNsAttrs = createRecord(false)
            setSafeProp(rootNonNsAttrs, attrName, outVal)
          }
        }

        if (!(ignoreNsDecls && isNsDecl)) {
          if (elemObj === undefined) elemObj = createRecord(nullProto)
          strippedAttrSources = setObjectAttribute(
            elemObj,
            attrName,
            outVal,
            attrPrefix,
            stripNs,
            strippedAttrSources
          )
        }
      }
    }

    if (!tagClosed) {
      throw xmlErrorAt('unclosed-tag', 'Unterminated start tag', xml, lt)
    }

    if (cfg.namespaces) {
      validateAndPushNamespaceScope(rawName, rawAttrs ?? {}, nsStack, xml, lt)
      if (selfClosing) nsStack.pop()
    }

    if (isRoot) {
      seenRoot = true
      if (cfg.onRoot !== undefined) {
        cfg.onRoot({
          name: rawName,
          localName: stripPrefix(rawName),
          attributes: rootNonNsAttrs ?? {},
          namespaces: rootNamespaces ?? {},
        })
      }
    }

    if (depth + 1 > cfg.maxDepth) {
      throw xmlErrorAt(
        'max-depth',
        'XML nesting exceeds maximum depth',
        xml,
        lt
      )
    }

    if (selfClosing) {
      const elemValue = elemObj === undefined ? '' : elemObj
      if (isRoot) {
        rootResult = createRecord(nullProto)
        setSafeProp(rootResult, outName, elemValue)
      } else {
        const parentIdx = depth - 1
        let parentObj = objStack[parentIdx]
        if (parentObj === undefined) {
          parentObj = createRecord(nullProto)
          objStack[parentIdx] = parentObj
        }
        let isRepeating = Boolean(repeatingSet?.has(outName))
        if (!isRepeating && repeatingFn !== undefined) {
          outNameStack.push(outName)
          isRepeating = repeatingFn(outName, outNameStack)
          outNameStack.pop()
        }
        attachChildValue(parentObj, outName, elemValue, isRepeating)
      }
    } else {
      rawNameStack.push(rawName)
      outNameStack.push(outName)
      objStack.push(elemObj)
      textStack.push('')
    }

    pos = cur
  }

  if (rawNameStack.length > 0) {
    throw xmlErrorAt('unclosed-tag', 'Unclosed XML element', xml, len)
  }
  if (rootResult === undefined) {
    throw xmlErrorAt('missing-root', 'XML document has no root element', xml, 0)
  }

  return rootResult
}
