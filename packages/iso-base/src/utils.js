/**
 * Utilities to work with TypedArrays, BufferSource, and other bytes sources.
 *
 * @module
 */

const typedArrayTypeNames = /** @type {const} */ ([
  'Int8Array',
  'Uint8Array',
  'Uint8ClampedArray',
  'Int16Array',
  'Uint16Array',
  'Int32Array',
  'Uint32Array',
  'Float32Array',
  'Float64Array',
  'BigInt64Array',
  'BigUint64Array',
])

const objectTypeNames = /** @type {const} */ ([
  'Function',
  'Generator',
  'AsyncGenerator',
  'GeneratorFunction',
  'AsyncGeneratorFunction',
  'AsyncFunction',
  'Observable',
  'Array',
  'Buffer',
  'Blob',
  'Object',
  'RegExp',
  'Date',
  'Error',
  'Map',
  'Set',
  'WeakMap',
  'WeakSet',
  'WeakRef',
  'ArrayBuffer',
  'SharedArrayBuffer',
  'DataView',
  'Promise',
  'URL',
  'FormData',
  'URLSearchParams',
  'HTMLElement',
  'NaN',
  ...typedArrayTypeNames,
])

const objectTypeNameSet = new Set(
  /** @type {readonly string[]} */ (objectTypeNames)
)

const objectToString = Object.prototype.toString

/**
 * @typedef {typeof typedArrayTypeNames[number]} TypedArrayTypeName
 * @typedef {typeof objectTypeNames[number]} ObjectTypeName
 */

/**
 * @param {unknown} name
 * @returns {name is ObjectTypeName}
 */
function isObjectTypeName(name) {
  return typeof name === 'string' && objectTypeNameSet.has(name)
}

/**
 * @param {unknown} value
 * @returns {ObjectTypeName | undefined}
 */
export function getObjectType(value) {
  const objectTypeName = objectToString.call(value).slice(8, -1)

  if (isObjectTypeName(objectTypeName)) {
    return objectTypeName
  }
}

/**
 * @template T
 * @param {ObjectTypeName} type
 */
export function isObjectOfType(type) {
  const expectedTag = `[object ${type}]`
  /**
   * @param {unknown} value
   * @returns {value is T}
   */
  function is(value) {
    return objectToString.call(value) === expectedTag
  }
  return is
}

/**
 * Check if value is TypeArray
 *
 * @param {unknown} value
 * @returns {value is import("./types").TypedArray}
 */
export function isTypedArray(value) {
  return ArrayBuffer.isView(value) && 'BYTES_PER_ELEMENT' in value
}

/**
 * @param {unknown} value
 * @returns {value is ArrayBuffer}
 */
export function isArrayBuffer(value) {
  if (value instanceof ArrayBuffer) {
    return true
  }
  return (
    typeof value === 'object' &&
    value !== null &&
    objectToString.call(value) === '[object ArrayBuffer]'
  )
}

/**
 * Check if value is BufferSource
 *
 * @param {unknown} value
 * @returns {value is BufferSource}
 */
export function isBufferSource(value) {
  return isTypedArray(value) || isArrayBuffer(value)
}

/**
 * Check if value is Uint8Array
 *
 * @param {unknown} value
 * @returns {value is Uint8Array}
 */
export function isUint8Array(value) {
  return (
    value instanceof Uint8Array ||
    (ArrayBuffer.isView(value) &&
      objectToString.call(value) === '[object Uint8Array]')
  )
}

/**
 * Assert that the input is a Uint8Array.
 *
 * @param {unknown} value The value to check.
 * @throws {TypeError} If value is not a Uint8Array.
 * @returns {void}
 */
export function assertUint8Array(value) {
  if (!isUint8Array(value)) {
    throw new TypeError('Value is not a Uint8Array')
  }
}

/**
 * Cast typedarray to Uint8Array
 *
 * @param {ArrayBuffer | Int8Array | Uint8ClampedArray | Uint8Array | Uint16Array | Int16Array | Uint32Array | Int32Array } arr
 */
export function u8(arr) {
  if (arr.constructor === Uint8Array) {
    return /** @type {Uint8Array} */ (arr)
  }
  return ArrayBuffer.isView(arr)
    ? new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength)
    : new Uint8Array(arr)
}

/**
 * Cast TypedArray to Buffer
 *
 * @param {BufferSource | string} arr
 * @param {BufferEncoding} [encoding]
 */
export function buf(arr, encoding = 'utf8') {
  if (ArrayBuffer.isView(arr)) {
    return globalThis.Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength)
  }

  if (typeof arr === 'string') {
    return globalThis.Buffer.from(arr, encoding)
  }

  return globalThis.Buffer.from(arr)
}

/**
 * Returns a new Uint8Array created by concatenating the passed ArrayLikes
 *
 * @param {Array<ArrayLike<number>>} arrays
 * @param {number} [length]
 */
export function concat(arrays, length) {
  const count = arrays.length
  if (!length) {
    length = 0
    for (let i = 0; i < count; i++) {
      length += arrays[i].length
    }
  }

  const output = new Uint8Array(length)
  let offset = 0

  for (let i = 0; i < count; i++) {
    const arr = arrays[i]
    output.set(arr, offset)
    offset += arr.length
  }

  return output
}

/**
 * Checks if two Uint8Arrays are equal
 *
 * @param {Uint8Array} aa
 * @param {Uint8Array} bb
 */
export function equals(aa, bb) {
  if (aa === bb) {
    return true
  }
  const len = aa.byteLength
  if (len !== bb.byteLength) {
    return false
  }

  if (len >= 128) {
    if ((aa.byteOffset & 3) === 0 && (bb.byteOffset & 3) === 0) {
      const words = len >>> 2
      const wa = new Uint32Array(aa.buffer, aa.byteOffset, words)
      const wb = new Uint32Array(bb.buffer, bb.byteOffset, words)
      for (let i = 0; i < words; i++) {
        if (wa[i] !== wb[i]) {
          return false
        }
      }
      for (let i = words << 2; i < len; i++) {
        if (aa[i] !== bb[i]) {
          return false
        }
      }
      return true
    }

    const end4 = len & ~3
    let i = 0
    for (; i < end4; i += 4) {
      if (
        aa[i] !== bb[i] ||
        aa[i + 1] !== bb[i + 1] ||
        aa[i + 2] !== bb[i + 2] ||
        aa[i + 3] !== bb[i + 3]
      ) {
        return false
      }
    }
    for (; i < len; i++) {
      if (aa[i] !== bb[i]) {
        return false
      }
    }
    return true
  }

  for (let ii = 0; ii < len; ii++) {
    if (aa[ii] !== bb[ii]) {
      return false
    }
  }

  return true
}

/**
 * Assert that the input is a string.
 *
 * @param {string} label The label to use in the error message.
 * @param {unknown} input The value to check.
 * @throws {TypeError} If input is not a string.
 * @returns {input is string}
 */
export function assertString(label, input) {
  if (typeof input !== 'string') {
    throw new TypeError(`${label}: string expected, got ${typeof input}`)
  }
  return true
}
