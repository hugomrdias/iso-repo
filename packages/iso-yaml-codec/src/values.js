/**
 * YAML tagged value wrapper for opt-in preserved or custom tags.
 *
 * @module
 */

/**
 * Represents a YAML value annotated with an explicit tag when
 * `unknownTags: 'preserve'` is enabled or when serializing custom tags.
 *
 * @template [T=unknown]
 */
export class YamlTag {
  /** @type {string} */
  tag
  /** @type {T} */
  value

  /**
   * @param {string} tag - Tag URI or local tag (e.g. `'!custom'`, `'tag:yaml.org,2002:binary'`).
   * @param {T} value - Tagged content.
   */
  constructor(tag, value) {
    if (typeof tag !== 'string' || tag.length === 0) {
      throw new RangeError('YAML tag must be a non-empty string')
    }
    this.tag = tag
    this.value = value
  }
}
