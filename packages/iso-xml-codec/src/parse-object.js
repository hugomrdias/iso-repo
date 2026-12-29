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

import { trimXmlWhitespace } from './chars.js'
import {
  createRecord,
  forEachTagAttribute,
  isAllXmlWhitespace,
  isXmlDeclStart,
  readElementText,
  resolveInputConfig,
  scanCdata,
  scanCloseTag,
  scanComment,
  scanName,
  scanPI,
  scanXmlDecl,
  setSafeProp,
  skipDoctype,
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
 * Resolve and cache (when frozen) {@link ParseObjectOptions}.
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
  /** @type {ReadonlySet<string> | undefined} */
  let repeatingSet
  /** @type {((name: string, path: readonly string[]) => boolean) | undefined} */
  let repeatingFn
  /** @type {RepeatingTagMatcher | undefined} */
  const rep = options.repeatingTags
  if (rep !== undefined) {
    if (typeof rep === 'function') repeatingFn = rep
    else if (rep instanceof Set) repeatingSet = rep
    else repeatingSet = new Set(rep)
  }

  /** @type {ResolvedObjectConfig} */
  const cfg = {
    ...resolveInputConfig(options),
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
  if (isFrozen) objectConfigCache.set(options, cfg)
  return cfg
}

/**
 * Assign an attribute onto an object-mode element record without silently
 * dropping colliding attributes when `stripNamespacePrefix` is enabled.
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
 *
 * @param {Record<string, any>} parentObj
 * @param {string} key
 * @param {unknown} value
 * @param {boolean} isRepeating
 */
export function attachChildValue(parentObj, key, value, isRepeating) {
  if (Object.hasOwn(parentObj, key)) {
    const existing = parentObj[key]
    if (Array.isArray(existing)) existing.push(value)
    else setSafeProp(parentObj, key, [existing, value])
  } else {
    setSafeProp(parentObj, key, isRepeating ? [value] : value)
  }
}

/**
 * Reusable per-tag scratch state passed to `onObjectAttribute` so
 * `forEachTagAttribute` allocates zero closures per element.
 *
 * @typedef {object} ObjectAttrCtx
 * @property {boolean} trimAttrs
 * @property {boolean} needRawAttrs
 * @property {boolean} collectRoot
 * @property {boolean} ignoreNsDecls
 * @property {boolean} stripNs
 * @property {boolean} nullProto
 * @property {string} attrPrefix
 * @property {Record<string, string> | undefined} rawAttrs
 * @property {Record<string, string> | undefined} rootNamespaces
 * @property {Record<string, string> | undefined} rootNonNsAttrs
 * @property {Record<string, any> | undefined} elemObj
 * @property {Map<string, string> | undefined} strippedAttrSources
 */

/**
 * @param {string} attrName
 * @param {string} rawVal
 * @param {ObjectAttrCtx} ctx
 */
function onObjectAttribute(attrName, rawVal, ctx) {
  const outVal = ctx.trimAttrs ? trimXmlWhitespace(rawVal) : rawVal
  const isNsDecl = attrName === 'xmlns' || attrName.startsWith('xmlns:')

  if (ctx.needRawAttrs) {
    if (ctx.rawAttrs === undefined) ctx.rawAttrs = createRecord(true)
    setSafeProp(ctx.rawAttrs, attrName, rawVal)
  }
  if (ctx.collectRoot) {
    if (isNsDecl) {
      if (ctx.rootNamespaces === undefined) {
        ctx.rootNamespaces = createRecord(false)
      }
      setSafeProp(
        ctx.rootNamespaces,
        attrName === 'xmlns' ? '' : attrName.slice(6),
        rawVal
      )
    } else {
      if (ctx.rootNonNsAttrs === undefined) {
        ctx.rootNonNsAttrs = createRecord(false)
      }
      setSafeProp(ctx.rootNonNsAttrs, attrName, outVal)
    }
  }
  if (!(ctx.ignoreNsDecls && isNsDecl)) {
    if (ctx.elemObj === undefined) ctx.elemObj = createRecord(ctx.nullProto)
    ctx.strippedAttrSources = setObjectAttribute(
      ctx.elemObj,
      attrName,
      outVal,
      ctx.attrPrefix,
      ctx.stripNs,
      ctx.strippedAttrSources
    )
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

  const {
    stripNamespacePrefix: stripNs,
    ignoreNamespaceDeclarations: ignoreNsDecls,
    attributePrefix: attrPrefix,
    textKey,
    trimText,
    trimAttributes: trimAttrs,
    repeatingSet,
    repeatingFn,
    nullPrototype: nullProto,
  } = cfg

  /** @type {ObjectAttrCtx} */
  const attrCtx = {
    trimAttrs,
    needRawAttrs: false,
    collectRoot: false,
    ignoreNsDecls,
    stripNs,
    nullProto,
    attrPrefix,
    rawAttrs: undefined,
    rootNamespaces: undefined,
    rootNonNsAttrs: undefined,
    elemObj: undefined,
    strippedAttrSources: undefined,
  }

  /** @type {Record<string, unknown> | undefined} */
  let rootResult
  let seenDoctype = false
  let seenRoot = false
  let nodeCount = 0
  let pos = 0

  if (isXmlDeclStart(xml, len)) {
    pos = scanXmlDecl(xml, len).nextPos
  }

  while (pos < len) {
    const lt = xml.indexOf('<', pos)
    if (lt === -1) {
      if (rawNameStack.length > 0) {
        throw xmlErrorAt(
          'ERR_XML_UNCLOSED_TAG',
          'Unclosed XML element',
          xml,
          pos
        )
      }
      if (!isAllXmlWhitespace(xml, pos, len)) {
        throw xmlErrorAt(
          'ERR_XML_UNEXPECTED_CONTENT',
          'Unexpected character data outside root element',
          xml,
          pos
        )
      }
      break
    }

    if (lt > pos) {
      const depth = rawNameStack.length
      if (depth === 0) {
        if (!isAllXmlWhitespace(xml, pos, lt)) {
          throw xmlErrorAt(
            'ERR_XML_UNEXPECTED_CONTENT',
            'Unexpected character data outside root element',
            xml,
            pos
          )
        }
      } else {
        const top = depth - 1
        if (
          !(
            trimText &&
            textStack[top].length === 0 &&
            isAllXmlWhitespace(xml, pos, lt)
          )
        ) {
          const textVal = readElementText(xml, pos, lt, cfg, budget)
          textStack[top] =
            textStack[top].length === 0 ? textVal : textStack[top] + textVal
        }
      }
    }

    const nextIdx = lt + 1
    if (nextIdx >= len) {
      throw xmlErrorAt(
        'ERR_XML_UNEXPECTED_EOF',
        'Unexpected end of XML input',
        xml,
        lt
      )
    }
    const c1 = xml.charCodeAt(nextIdx)

    // 1. Closing tag
    if (c1 === 47) {
      const depth = rawNameStack.length
      if (depth === 0) {
        throw xmlErrorAt(
          'ERR_XML_UNEXPECTED_CLOSE_TAG',
          'Unexpected closing tag',
          xml,
          lt
        )
      }
      const top = depth - 1
      pos = scanCloseTag(xml, lt, len, rawNameStack[top])

      const elemKey = outNameStack[top]
      const elemObj = objStack[top]
      const rawText = textStack[top]
      const finalText = trimText ? trimXmlWhitespace(rawText) : rawText

      /** @type {Record<string, any> | string} */
      let elemValue
      if (elemObj === undefined) {
        elemValue = finalText
      } else {
        if (finalText.length > 0) setSafeProp(elemObj, textKey, finalText)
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
      continue
    }

    // 2. Comment / CDATA / DOCTYPE / ENTITY
    if (c1 === 33) {
      if (xml.startsWith('<!--', lt)) {
        pos = scanComment(xml, lt + 4, cfg.strictChars, false).nextPos
        continue
      }
      if (xml.startsWith('<![CDATA[', lt)) {
        const depth = rawNameStack.length
        if (depth === 0) {
          throw xmlErrorAt(
            'ERR_XML_INVALID_CDATA',
            'CDATA section is not permitted outside root element',
            xml,
            lt
          )
        }
        const res = scanCdata(xml, lt + 9, cfg.strictChars)
        const top = depth - 1
        textStack[top] =
          textStack[top].length === 0 ? res.value : textStack[top] + res.value
        pos = res.nextPos
        continue
      }
      if (xml.startsWith('<!DOCTYPE', lt)) {
        if (rawNameStack.length > 0) {
          throw xmlErrorAt(
            cfg.allowDoctype
              ? 'ERR_XML_UNEXPECTED_CONTENT'
              : 'ERR_XML_DOCTYPE_DISALLOWED',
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
          'ERR_XML_DOCTYPE_DISALLOWED',
          'ENTITY declarations are not allowed',
          xml,
          lt
        )
      }
      throw xmlErrorAt(
        'ERR_XML_UNEXPECTED_CONTENT',
        'Invalid markup declaration',
        xml,
        lt
      )
    }

    // 3. Processing instruction
    if (c1 === 63) {
      pos = scanPI(xml, lt + 2, len, cfg.strictChars, false).nextPos
      continue
    }

    // 4. Opening or self-closing tag
    const depth = rawNameStack.length
    if (depth === 0 && seenRoot) {
      throw xmlErrorAt(
        'ERR_XML_MULTIPLE_ROOTS',
        'XML document must not contain multiple root elements',
        xml,
        lt
      )
    }
    const nameEnd = scanName(xml, nextIdx, len)
    if (nameEnd === nextIdx) {
      throw xmlErrorAt(
        'ERR_XML_INVALID_NAME',
        'Invalid element tag name',
        xml,
        nextIdx
      )
    }
    const rawName = xml.slice(nextIdx, nameEnd)
    const outName = stripNs ? stripPrefix(rawName) : rawName

    nodeCount++
    if (nodeCount > cfg.maxNodes) {
      throw xmlErrorAt(
        'ERR_XML_MAX_NODES',
        'XML document exceeds maximum node count',
        xml,
        lt
      )
    }

    const isRoot = depth === 0
    const collectRoot = isRoot && cfg.onRoot !== undefined

    /** @type {Record<string, any> | undefined} */
    let elemObj
    /** @type {Record<string, string> | undefined} */
    let rawAttrs
    /** @type {Record<string, string> | undefined} */
    let rootNamespaces
    /** @type {Record<string, string> | undefined} */
    let rootNonNsAttrs

    let cur = nameEnd
    let selfClosing = false

    // Fast path for `<Tag>` and `<Tag/>` (no attributes).
    if (cur < len && xml.charCodeAt(cur) === 62) {
      cur++
    } else if (
      cur + 1 < len &&
      xml.charCodeAt(cur) === 47 &&
      xml.charCodeAt(cur + 1) === 62
    ) {
      selfClosing = true
      cur += 2
    } else {
      attrCtx.needRawAttrs = cfg.namespaces || collectRoot
      attrCtx.collectRoot = collectRoot
      attrCtx.rawAttrs = undefined
      attrCtx.rootNamespaces = undefined
      attrCtx.rootNonNsAttrs = undefined
      attrCtx.elemObj = undefined
      attrCtx.strippedAttrSources = undefined
      const attrRes = forEachTagAttribute(
        xml,
        lt,
        nameEnd,
        len,
        cfg,
        budget,
        onObjectAttribute,
        attrCtx
      )
      selfClosing = attrRes.selfClosing
      cur = attrRes.nextPos
      elemObj = attrCtx.elemObj
      rawAttrs = attrCtx.rawAttrs
      rootNamespaces = attrCtx.rootNamespaces
      rootNonNsAttrs = attrCtx.rootNonNsAttrs
    }

    if (cfg.namespaces) {
      validateAndPushNamespaceScope(rawName, rawAttrs ?? {}, nsStack, xml, lt)
      if (selfClosing) nsStack.pop()
    }
    if (isRoot) {
      seenRoot = true
      cfg.onRoot?.({
        name: rawName,
        localName: stripPrefix(rawName),
        attributes: rootNonNsAttrs ?? {},
        namespaces: rootNamespaces ?? {},
      })
    }
    if (depth + 1 > cfg.maxDepth) {
      throw xmlErrorAt(
        'ERR_XML_MAX_DEPTH',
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
    throw xmlErrorAt('ERR_XML_UNCLOSED_TAG', 'Unclosed XML element', xml, len)
  }
  if (rootResult === undefined) {
    throw xmlErrorAt(
      'ERR_XML_MISSING_ROOT',
      'XML document has no root element',
      xml,
      0
    )
  }
  return rootResult
}
