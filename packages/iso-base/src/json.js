// JSON.stringify and JSON.parse with URL, Map and Uint8Array type support.

/**
 * Convert Uint8Array to a plain number array without iterator overhead.
 *
 * @param {Uint8Array} bytes
 * @returns {number[]}
 */
function bytesToArray(bytes) {
  const len = bytes.length
  const arr = new Array(len)
  for (let i = 0; i < len; i++) {
    arr[i] = bytes[i]
  }
  return arr
}

/**
 * JSON replacer with URL, Map, Set, bigint, RegExp and Uint8Array support.
 *
 * @this {any}
 * @param {string} k - Property key.
 * @param {any} v - Property value.
 */
export function replacer(k, v) {
  if (typeof v !== 'object' || v === null) {
    if (typeof v === 'bigint') {
      return { $bigint: v.toString() }
    }
    if (typeof v === 'string' && this != null) {
      const raw = this[k]
      if (raw !== v && raw instanceof URL) {
        return { $url: v }
      }
    }
    return v
  }

  if (Array.isArray(v)) {
    return v
  }

  const ctor = v.constructor
  if (ctor === Object || ctor === undefined) {
    if (v.type === 'Buffer' && Array.isArray(v.data)) {
      return { $bytes: v.data }
    }
    return v
  }

  if (v instanceof URL) {
    return { $url: v.toString() }
  }
  if (v instanceof Map) {
    const entries = new Array(v.size)
    let i = 0
    for (const entry of v.entries()) {
      entries[i++] = entry
    }
    return { $map: entries }
  }
  if (v instanceof Uint8Array) {
    return { $bytes: bytesToArray(v) }
  }
  if (v instanceof ArrayBuffer) {
    return { $bytes: bytesToArray(new Uint8Array(v)) }
  }
  if (v instanceof Set) {
    const values = new Array(v.size)
    let i = 0
    for (const item of v.values()) {
      values[i++] = item
    }
    return { $set: values }
  }
  if (v instanceof RegExp) {
    return { $regex: [v.source, v.flags] }
  }
  return v
}

/**
 * JSON reviver with URL, Map, Set, bigint, RegExp and Uint8Array support.
 *
 * @param {string} _k - Property key.
 * @param {any} v - Property value.
 */
export const reviver = (_k, v) => {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) {
    return v
  }
  if (v.$url) return new URL(v.$url)
  if (v.$map) return new Map(v.$map)
  if (v.$bytes) return new Uint8Array(v.$bytes)
  if (v.$bigint) return BigInt(v.$bigint)
  if (v.$set) return new Set(v.$set)
  if (v.$regex) return new RegExp(v.$regex[0], v.$regex[1])
  return v
}

/**
 * Serialize a value to extended JSON.
 *
 * @param {any} value - Value to serialize.
 * @param {number|string} [space] - Indentation passed to `JSON.stringify`.
 */
export const stringify = (value, space) =>
  JSON.stringify(value, replacer, space)

/**
 * Parse extended JSON into native JavaScript values.
 *
 * @param {string} value - JSON string to parse.
 */
export const parse = (value) => JSON.parse(value, reviver)
