/**
 * XML 1.0 and HTML5 entity encoding/decoding utilities (`iso-xml-codec/entities`).
 *
 * XML functions (`escapeXml`, `escapeXmlAttr`, `unescapeXml`, `decodeXmlEntity`)
 * have zero dependency on the HTML5 entity table and tree-shake independently.
 *
 * @module
 */

export {
  decodeHtmlEntity,
  escapeHtml,
  unescapeHtml,
} from './entities-html.js'
export {
  decodeXmlEntity,
  escapeXml,
  escapeXmlAttr,
  unescapeXml,
} from './entities-xml.js'
