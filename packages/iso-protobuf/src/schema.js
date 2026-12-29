/**
 * Zero-codegen, CSP/Workers-safe declarative Protocol Buffers schema runtime.
 *
 * Compiles field lookup tables once at `message()` / `defineMessage()` time
 * with zero `eval`/`new Function`. Supports proto3 & proto2 defaults, explicit
 * `optional` / `required` presence, packed & unpacked repeated fields, nested
 * & recursive messages, `oneof`, `map<K, V>` with `__proto__` safety, and
 * configurable unknown-field handling (`'skip' | 'preserve' | 'error'`).
 *
 * @module
 */

import { fail } from './errors.js'
import { ProtoReader } from './reader.js'
import {
  tag as encodeTag,
  MAX_FIELD_NUMBER,
  varintLengthUint32,
  WireType,
  writeVarint32,
} from './wire.js'
import { ProtoWriter } from './writer.js'

/**
 * @import {
 *   CompiledFieldInfo,
 *   DelimitedDecodeResult,
 *   FieldBuilders,
 *   FieldDescriptor,
 *   FieldsDefinition,
 *   InferMessage,
 *   InferMessageInput,
 *   MapFieldOptions,
 *   MapKeyTypeName,
 *   MessageCodec,
 *   MessageDecodeFromOptions,
 *   MessageDecodeOptions,
 *   MessageEncodeOptions,
 *   MessageEncodeToOptions,
 *   MessageRef,
 *   MessageSchemaOptions,
 *   ProtoReaderLike,
 *   ProtoSyntax,
 *   ProtoWriterLike,
 *   RepeatedFieldOptions,
 *   ScalarTypeName,
 *   UnknownField,
 *   WireTypeValue,
 * } from './types.js'
 */

/**
 * Non-enumerable symbol property where preserved unknown fields are stored
 * when decoding with `unknownFields: 'preserve'`.
 */
export const UNKNOWN_FIELDS = Symbol('iso-protobuf.unknownFields')

const EMPTY_BYTES = new Uint8Array(0)
const DENSE_TABLE_LIMIT = 128

const T_DOUBLE = 0
const T_FLOAT = 1
const T_INT32 = 2
const T_INT64 = 3
const T_UINT32 = 4
const T_UINT64 = 5
const T_SINT32 = 6
const T_SINT64 = 7
const T_FIXED32 = 8
const T_FIXED64 = 9
const T_SFIXED32 = 10
const T_SFIXED64 = 11
const T_BOOL = 12
const T_STRING = 13
const T_BYTES = 14
const T_ENUM = 15
const T_MESSAGE = 16
const T_MAP = 17

const SCALAR_NAMES = /** @type {const} */ ([
  'double',
  'float',
  'int32',
  'int64',
  'uint32',
  'uint64',
  'sint32',
  'sint64',
  'fixed32',
  'fixed64',
  'sfixed32',
  'sfixed64',
  'bool',
  'string',
  'bytes',
  'enum',
])

/** @type {Record<string, number>} */
const SCALAR_TYPE_IDS = Object.fromEntries(SCALAR_NAMES.map((n, i) => [n, i]))

/** @type {Set<string>} */
const VALID_MAP_KEYS = new Set([
  'int32',
  'int64',
  'uint32',
  'uint64',
  'sint32',
  'sint64',
  'fixed32',
  'fixed64',
  'sfixed32',
  'sfixed64',
  'bool',
  'string',
])

// Wire type indexed by T_* typeId.
/** @type {readonly WireTypeValue[]} */
const WIRE_TYPES = [
  WireType.Fixed64, // double
  WireType.Fixed32, // float
  WireType.Varint, // int32
  WireType.Varint, // int64
  WireType.Varint, // uint32
  WireType.Varint, // uint64
  WireType.Varint, // sint32
  WireType.Varint, // sint64
  WireType.Fixed32, // fixed32
  WireType.Fixed64, // fixed64
  WireType.Fixed32, // sfixed32
  WireType.Fixed64, // sfixed64
  WireType.Varint, // bool
  WireType.Bytes, // string
  WireType.Bytes, // bytes
  WireType.Varint, // enum
  WireType.Bytes, // message
  WireType.Bytes, // map
]

// Re-entrancy-safe pooled scratch writer for `codec.encode()`.
const SCRATCH_INITIAL_CAPACITY = 4096
const SCRATCH_MAX_RETAIN_CAPACITY = 64 * 1024
let scratchWriter = new ProtoWriter({
  initialCapacity: SCRATCH_INITIAL_CAPACITY,
})
let scratchInUse = false

const UNKNOWN_SKIP = 0
const UNKNOWN_PRESERVE = 1
const UNKNOWN_ERROR = 2

/** @param {number} typeId */
function isPackable(typeId) {
  return typeId !== T_STRING && typeId !== T_BYTES && typeId !== T_MESSAGE
}

/** @param {number} typeId @returns {unknown} */
function scalarZero(typeId) {
  if (
    typeId === T_INT64 ||
    typeId === T_UINT64 ||
    typeId === T_SINT64 ||
    typeId === T_FIXED64 ||
    typeId === T_SFIXED64
  ) {
    return 0n
  }
  if (typeId === T_BOOL) return false
  if (typeId === T_STRING) return ''
  if (typeId === T_BYTES) return EMPTY_BYTES
  return 0
}

/** @param {number} typeId @param {unknown} value @returns {boolean} */
function isDefaultScalar(typeId, value) {
  if (typeId === T_DOUBLE || typeId === T_FLOAT) {
    return value === 0 && !Object.is(value, -0)
  }
  if (typeId === T_BYTES) {
    return value instanceof Uint8Array && value.length === 0
  }
  return value === scalarZero(typeId)
}

/**
 * Assign `(key, value)` on a plain object safely without triggering
 * `Object.prototype.__proto__`.
 *
 * @param {Record<string, unknown>} obj
 * @param {string} key
 * @param {unknown} value
 */
function setSafeProp(obj, key, value) {
  if (key === '__proto__') {
    Object.defineProperty(obj, '__proto__', {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    })
  } else {
    obj[key] = value
  }
}

const INT_KEY_RE = /^-?\d+$/

/**
 * Parse a JS object key string back into its typed protobuf map key value.
 *
 * @param {number} keyTypeId
 * @param {string} strKey
 * @returns {unknown}
 */
function parseMapKey(keyTypeId, strKey) {
  if (keyTypeId === T_STRING) return strKey
  if (keyTypeId === T_BOOL) {
    if (strKey === 'true') return true
    if (strKey === 'false') return false
    fail(
      'ERR_PROTOBUF_INVALID_VALUE',
      'Boolean map key must be "true" or "false"'
    )
  }
  if (!INT_KEY_RE.test(strKey)) {
    fail('ERR_PROTOBUF_INVALID_VALUE', 'Invalid integer map key')
  }
  if (scalarZero(keyTypeId) === 0n) {
    try {
      return BigInt(strKey)
    } catch {
      fail('ERR_PROTOBUF_INVALID_VALUE', 'Invalid 64-bit integer map key')
    }
  }
  const n = Number(strKey)
  if (!Number.isSafeInteger(n)) {
    fail('ERR_PROTOBUF_INVALID_VALUE', 'Invalid 32-bit integer map key')
  }
  return n
}

/** @param {ProtoReader} reader @param {number} typeId @returns {unknown} */
function readScalar(reader, typeId) {
  switch (typeId) {
    case T_DOUBLE:
      return reader.double()
    case T_FLOAT:
      return reader.float()
    case T_INT32:
    case T_ENUM:
      return reader.int32()
    case T_INT64:
      return reader.int64()
    case T_UINT32:
      return reader.uint32()
    case T_UINT64:
      return reader.uint64()
    case T_SINT32:
      return reader.sint32()
    case T_SINT64:
      return reader.sint64()
    case T_FIXED32:
      return reader.fixed32()
    case T_FIXED64:
      return reader.fixed64()
    case T_SFIXED32:
      return reader.sfixed32()
    case T_SFIXED64:
      return reader.sfixed64()
    case T_BOOL:
      return reader.bool()
    case T_STRING:
      return reader.string()
    case T_BYTES:
      return reader.bytes()
    default:
      fail('ERR_PROTOBUF_INVALID_SCHEMA', 'Unknown scalar field type')
  }
}

/** @param {ProtoWriter} writer @param {number} typeId @param {unknown} value */
function writeScalar(writer, typeId, value) {
  switch (typeId) {
    case T_DOUBLE:
      writer.double(/** @type {number} */ (value))
      return
    case T_FLOAT:
      writer.float(/** @type {number} */ (value))
      return
    case T_INT32:
    case T_ENUM:
      writer.int32(/** @type {number} */ (value))
      return
    case T_INT64:
      writer.int64(/** @type {bigint} */ (value))
      return
    case T_UINT32:
      writer.uint32(/** @type {number} */ (value))
      return
    case T_UINT64:
      writer.uint64(/** @type {bigint} */ (value))
      return
    case T_SINT32:
      writer.sint32(/** @type {number} */ (value))
      return
    case T_SINT64:
      writer.sint64(/** @type {bigint} */ (value))
      return
    case T_FIXED32:
      writer.fixed32(/** @type {number} */ (value))
      return
    case T_FIXED64:
      writer.fixed64(/** @type {bigint} */ (value))
      return
    case T_SFIXED32:
      writer.sfixed32(/** @type {number} */ (value))
      return
    case T_SFIXED64:
      writer.sfixed64(/** @type {bigint} */ (value))
      return
    case T_BOOL:
      writer.bool(/** @type {boolean} */ (value))
      return
    case T_STRING:
      writer.string(/** @type {string} */ (value))
      return
    case T_BYTES:
      writer.bytes(/** @type {Uint8Array} */ (value))
      return
    default:
      fail('ERR_PROTOBUF_INVALID_SCHEMA', 'Unknown scalar field type')
  }
}

// Packed ProtoReader / ProtoWriter method names indexed by T_* typeId.
const PACKED_METHODS = [
  'packedDouble',
  'packedFloat',
  'packedInt32',
  'packedInt64',
  'packedUint32',
  'packedUint64',
  'packedSint32',
  'packedSint64',
  'packedFixed32',
  'packedFixed64',
  'packedSfixed32',
  'packedSfixed64',
  'packedBool',
  '',
  '',
  'packedInt32',
]

/** @param {ProtoReader} reader @param {number} typeId @param {unknown[]} out */
function readPackedScalar(reader, typeId, out) {
  const method = PACKED_METHODS[typeId]
  if (!method) {
    fail(
      'ERR_PROTOBUF_INVALID_WIRE_TYPE',
      'Field type cannot be packed',
      reader.pos
    )
  }
  const r = /** @type {any} */ (reader)
  r[method](out)
}

/** @param {ProtoWriter} writer @param {number} typeId @param {readonly unknown[]} values */
function writePackedScalar(writer, typeId, values) {
  const method = PACKED_METHODS[typeId]
  if (!method) {
    fail('ERR_PROTOBUF_INVALID_SCHEMA', 'Field type cannot be packed')
  }
  const w = /** @type {any} */ (writer)
  w[method](values)
}

/**
 * @typedef {object} CompiledField
 * @property {string} prop
 * @property {boolean} checkOwn
 * @property {string | undefined} oneofProp
 * @property {number} no
 * @property {string} typeName
 * @property {number} typeId
 * @property {WireTypeValue} wireType
 * @property {number} encodedTag
 * @property {number} packedTag
 * @property {boolean} repeated
 * @property {boolean} packed
 * @property {boolean} optional
 * @property {boolean} required
 * @property {boolean} hasCustomDefault
 * @property {unknown} defaultValue
 * @property {MessageRef | undefined} msgRef
 * @property {InternalCodec | null} msgCodec
 * @property {number} mapKeyTypeId
 * @property {WireTypeValue} mapKeyWireType
 * @property {number} mapKeyTag
 * @property {number} mapValTypeId
 * @property {WireTypeValue} mapValWireType
 * @property {number} mapValTag
 * @property {boolean} mapUseMap
 */

/**
 * @typedef {object} CompiledOneofGroup
 * @property {string} prop
 * @property {boolean} checkOwn
 * @property {Record<string, CompiledField>} members
 */

/**
 * @typedef {object} DecodeContext
 * @property {number} unknownMode
 * @property {boolean} useMaps
 * @property {Map<object, number> | null} mapCounts
 * @property {Map<object, { seen: Set<number>, required: CompiledField[] }> | null} requiredTracker
 */

/**
 * @typedef {MessageCodec<any, any, any> & {
 *   _decodeInto(reader: ProtoReader, target: Record<string, unknown> | undefined, ctx: DecodeContext): Record<string, unknown>
 *   _encodeInto(value: Record<string, unknown>, writer: ProtoWriter, depth: number, maxDepth: number, preserveUnknown: boolean): void
 *   _makeDefaults(useMaps: boolean): Record<string, unknown>
 *   _trackRequired(obj: Record<string, unknown>, ctx: DecodeContext): void
 * }} InternalCodec
 */

/**
 * Validate all deferred proto2 `required` field trackers after the outer
 * message (and any merged submessages) have completed.
 *
 * @param {DecodeContext} ctx
 * @param {number} pos
 */
function finalizeRequiredChecks(ctx, pos) {
  const tracker = ctx.requiredTracker
  if (tracker === null) return
  for (const { seen, required } of tracker.values()) {
    for (let i = 0; i < required.length; i++) {
      if (!seen.has(required[i].no)) {
        fail(
          'ERR_PROTOBUF_INVALID_VALUE',
          `Missing required protobuf field ${required[i].no}`,
          pos
        )
      }
    }
  }
}

/**
 * Remove a discarded/overwritten message object (and any nested children inside
 * it) from deferred proto2 `required` field tracking.
 *
 * @param {unknown} root
 * @param {DecodeContext} ctx
 */
function dropTrackedRequired(root, ctx) {
  const tracker = ctx.requiredTracker
  if (tracker === null || root === null || typeof root !== 'object') return
  /** @type {unknown[]} */
  const stack = [root]
  while (stack.length > 0) {
    const cur = stack.pop()
    if (cur === null || typeof cur !== 'object') continue
    tracker.delete(cur)
    if (Array.isArray(cur)) {
      for (let i = 0; i < cur.length; i++) stack.push(cur[i])
    } else if (cur instanceof Map) {
      for (const v of cur.values()) stack.push(v)
    } else if (!(cur instanceof Uint8Array)) {
      const rec = /** @type {Record<string, unknown>} */ (cur)
      const keys = Object.keys(rec)
      for (let i = 0; i < keys.length; i++) stack.push(rec[keys[i]])
    }
  }
}

/**
 * Resolve a lazy message codec reference once and cache it on the compiled field.
 *
 * @param {CompiledField} cf
 * @returns {InternalCodec}
 */
function resolveMsgCodec(cf) {
  if (cf.msgCodec !== null) return cf.msgCodec
  const ref = cf.msgRef
  const resolved = typeof ref === 'function' ? ref() : ref
  if (
    !resolved ||
    typeof (/** @type {InternalCodec} */ (resolved)._decodeInto) !== 'function'
  ) {
    fail(
      'ERR_PROTOBUF_INVALID_SCHEMA',
      `Invalid nested message reference on field ${cf.no}`
    )
  }
  cf.msgCodec = /** @type {InternalCodec} */ (resolved)
  return cf.msgCodec
}

/**
 * Write a length-delimited submessage into `writer`.
 *
 * @param {ProtoWriter} writer
 * @param {number} encodedTag
 * @param {InternalCodec} subCodec
 * @param {unknown} val
 * @param {number} depth
 * @param {number} maxDepth
 * @param {boolean} preserveUnknown
 */
function encodeSubmessage(
  writer,
  encodedTag,
  subCodec,
  val,
  depth,
  maxDepth,
  preserveUnknown
) {
  writer.rawTag(encodedTag)
  const lenPos = writer.beginBytes()
  subCodec._encodeInto(
    /** @type {Record<string, unknown>} */ (val),
    writer,
    depth,
    maxDepth,
    preserveUnknown
  )
  writer.endBytes(lenPos)
}

/**
 * Write a single `map<K, V>` entry submessage into `writer`.
 *
 * @param {ProtoWriter} writer
 * @param {CompiledField} cf
 * @param {InternalCodec | null} subCodec
 * @param {unknown} mk
 * @param {unknown} mv
 * @param {number} depth
 * @param {number} maxDepth
 * @param {boolean} preserveUnknown
 */
function encodeMapEntry(
  writer,
  cf,
  subCodec,
  mk,
  mv,
  depth,
  maxDepth,
  preserveUnknown
) {
  writer.rawTag(cf.encodedTag)
  const lenPos = writer.beginBytes()
  if (!isDefaultScalar(cf.mapKeyTypeId, mk)) {
    writer.rawTag(cf.mapKeyTag)
    writeScalar(writer, cf.mapKeyTypeId, mk)
  }
  if (subCodec !== null) {
    if (mv !== undefined && mv !== null) {
      encodeSubmessage(
        writer,
        cf.mapValTag,
        subCodec,
        mv,
        depth + 2,
        maxDepth,
        preserveUnknown
      )
    }
  } else if (!isDefaultScalar(cf.mapValTypeId, mv)) {
    writer.rawTag(cf.mapValTag)
    writeScalar(writer, cf.mapValTypeId, mv)
  }
  writer.endBytes(lenPos)
}

/**
 * Create a base `CompiledField` with shared defaults.
 *
 * @param {Partial<CompiledField> & { prop: string, no: number, typeName: string, typeId: number, wireType: WireTypeValue }} init
 * @returns {CompiledField}
 */
function makeCompiledField(init) {
  return {
    checkOwn: init.prop in Object.prototype,
    oneofProp: undefined,
    encodedTag: encodeTag(init.no, init.wireType),
    packedTag: encodeTag(init.no, WireType.Bytes),
    repeated: false,
    packed: false,
    optional: false,
    required: false,
    hasCustomDefault: false,
    defaultValue: undefined,
    msgRef: undefined,
    msgCodec: null,
    mapKeyTypeId: 0,
    mapKeyWireType: WireType.Varint,
    mapKeyTag: 0,
    mapValTypeId: 0,
    mapValWireType: WireType.Varint,
    mapValTag: 0,
    mapUseMap: false,
    ...init,
  }
}

/** @param {number} no */
function assertFieldNo(no) {
  if (!Number.isInteger(no) || no < 1 || no > MAX_FIELD_NUMBER) {
    fail(
      'ERR_PROTOBUF_INVALID_SCHEMA',
      `Field number must be an integer between 1 and ${MAX_FIELD_NUMBER}`
    )
  }
}

/**
 * @param {MessageDecodeFromOptions | undefined} opts
 * @returns {DecodeContext}
 */
function makeDecodeContext(opts) {
  const mode = opts?.unknownFields
  return {
    unknownMode:
      mode === 'preserve'
        ? UNKNOWN_PRESERVE
        : mode === 'error'
          ? UNKNOWN_ERROR
          : UNKNOWN_SKIP,
    useMaps: opts?.useMaps ?? false,
    mapCounts: null,
    requiredTracker: null,
  }
}

/**
 * Define a zero-codegen, strongly typed Protocol Buffers message codec.
 *
 * Compiles field lookup tables and tags once at definition time with zero
 * `eval`/`new Function`.
 *
 * @template {FieldsDefinition} TFields
 * @template {ProtoSyntax} [TSyntax='proto3']
 * @param {TFields} fieldsDef
 * @param {MessageSchemaOptions<TSyntax>} [options]
 * @returns {MessageCodec<InferMessage<TFields, TSyntax, false>, InferMessageInput<TFields>, InferMessage<TFields, TSyntax, true>>}
 */
export function defineMessage(fieldsDef, options) {
  if (!fieldsDef || typeof fieldsDef !== 'object') {
    fail(
      'ERR_PROTOBUF_INVALID_SCHEMA',
      'Message schema fields definition must be an object'
    )
  }
  const syntax = options?.syntax ?? /** @type {TSyntax} */ ('proto3')
  const isProto2 = syntax === 'proto2'
  const msgName = options?.name

  /** @type {(CompiledField | undefined)[]} */
  const denseByNo = []
  /** @type {Map<number, CompiledField> | null} */
  let sparseByNo = null
  /** @type {CompiledField[]} */
  const encodeFields = []
  /** @type {CompiledField[]} */
  const allFields = []
  /** @type {CompiledOneofGroup[]} */
  const oneofGroups = []
  /** @type {CompiledField[]} */
  const requiredFields = []
  /** @type {Set<number>} */
  const seenNos = new Set()

  /** @param {CompiledField} cf */
  function registerFieldNo(cf) {
    assertFieldNo(cf.no)
    if (seenNos.has(cf.no)) {
      fail('ERR_PROTOBUF_INVALID_SCHEMA', `Duplicate field number ${cf.no}`)
    }
    seenNos.add(cf.no)
    allFields.push(cf)
    if (cf.no <= DENSE_TABLE_LIMIT) {
      denseByNo[cf.no] = cf
    } else {
      if (sparseByNo === null) sparseByNo = new Map()
      sparseByNo.set(cf.no, cf)
    }
    if (cf.required) requiredFields.push(cf)
  }

  /**
   * @param {string} prop
   * @param {FieldDescriptor} raw
   * @param {string | undefined} oneofProp
   * @returns {CompiledField}
   */
  function compileSingle(prop, raw, oneofProp) {
    if (raw.kind === 'oneof') {
      fail(
        'ERR_PROTOBUF_INVALID_SCHEMA',
        'Nested oneof is not allowed inside another oneof'
      )
    }
    const desc = /** @type {Record<string, unknown>} */ (
      /** @type {unknown} */ (raw)
    )
    const no = /** @type {number} */ (desc.no)
    assertFieldNo(no)
    const typeStr = /** @type {string} */ (desc.type)
    const repeated = desc.repeated === true

    if (repeated && oneofProp !== undefined) {
      fail(
        'ERR_PROTOBUF_INVALID_SCHEMA',
        'Repeated fields are not allowed inside oneof'
      )
    }

    if (typeStr === 'map') {
      if (oneofProp !== undefined) {
        fail(
          'ERR_PROTOBUF_INVALID_SCHEMA',
          'Map fields are not allowed inside oneof'
        )
      }
      const keyStr = /** @type {string} */ (desc.key)
      if (!VALID_MAP_KEYS.has(keyStr)) {
        fail(
          'ERR_PROTOBUF_INVALID_SCHEMA',
          `Invalid protobuf map key type: ${keyStr}`
        )
      }
      const keyTypeId = SCALAR_TYPE_IDS[keyStr]
      const valStr = /** @type {string} */ (desc.value)
      const isMsgVal = valStr === 'message'
      const valTypeId = isMsgVal ? T_MESSAGE : SCALAR_TYPE_IDS[valStr]
      if (valTypeId === undefined) {
        fail(
          'ERR_PROTOBUF_INVALID_SCHEMA',
          `Invalid protobuf map value type: ${valStr}`
        )
      }
      const msgRef = isMsgVal
        ? /** @type {MessageRef | undefined} */ (desc.message)
        : undefined
      if (isMsgVal && !msgRef) {
        fail(
          'ERR_PROTOBUF_INVALID_SCHEMA',
          `Map field ${no} with message value requires a message codec`
        )
      }
      const keyWt = WIRE_TYPES[keyTypeId]
      const valWt = WIRE_TYPES[valTypeId]
      return makeCompiledField({
        prop,
        no,
        typeName: 'map',
        typeId: T_MAP,
        wireType: WireType.Bytes,
        msgRef,
        mapKeyTypeId: keyTypeId,
        mapKeyWireType: keyWt,
        mapKeyTag: encodeTag(1, keyWt),
        mapValTypeId: valTypeId,
        mapValWireType: valWt,
        mapValTag: encodeTag(2, valWt),
        mapUseMap: desc.useMap === true,
      })
    }

    if (typeStr === 'message') {
      const msgRef = /** @type {MessageRef | undefined} */ (desc.message)
      if (!msgRef) {
        fail(
          'ERR_PROTOBUF_INVALID_SCHEMA',
          `Message field ${no} requires a message codec reference`
        )
      }
      return makeCompiledField({
        prop,
        oneofProp,
        no,
        typeName: 'message',
        typeId: T_MESSAGE,
        wireType: WireType.Bytes,
        repeated,
        optional: !repeated,
        required:
          !repeated && oneofProp === undefined && desc.required === true,
        msgRef,
      })
    }

    const typeId = SCALAR_TYPE_IDS[typeStr]
    if (typeId === undefined) {
      fail(
        'ERR_PROTOBUF_INVALID_SCHEMA',
        `Unknown protobuf field type: ${typeStr}`
      )
    }

    const packable = isPackable(typeId)
    if (repeated && desc.packed === true && !packable) {
      fail(
        'ERR_PROTOBUF_INVALID_SCHEMA',
        `Field type "${typeStr}" cannot be packed`
      )
    }
    const packed = repeated
      ? desc.packed === undefined
        ? !isProto2 && packable
        : desc.packed === true
      : false

    const hasCustomDefault =
      Object.hasOwn(desc, 'default') && desc.default !== undefined
    const required =
      !repeated && oneofProp === undefined && desc.required === true
    const defaultValue = hasCustomDefault
      ? typeId === T_BYTES && desc.default instanceof Uint8Array
        ? desc.default.slice()
        : desc.default
      : scalarZero(typeId)

    return makeCompiledField({
      prop,
      oneofProp,
      no,
      typeName: typeStr,
      typeId,
      wireType: WIRE_TYPES[typeId],
      repeated,
      packed,
      optional:
        oneofProp !== undefined ||
        desc.optional === true ||
        required ||
        hasCustomDefault ||
        (isProto2 && !repeated),
      required,
      hasCustomDefault,
      defaultValue,
    })
  }

  for (const prop of Object.keys(fieldsDef)) {
    const raw = fieldsDef[prop]
    if (!raw || typeof raw !== 'object') {
      fail(
        'ERR_PROTOBUF_INVALID_SCHEMA',
        `Invalid descriptor for field "${prop}"`
      )
    }
    if (raw.kind === 'oneof') {
      const membersDef = raw.fields
      if (!membersDef || typeof membersDef !== 'object') {
        fail(
          'ERR_PROTOBUF_INVALID_SCHEMA',
          `Oneof "${prop}" must define a fields object`
        )
      }
      /** @type {Record<string, CompiledField>} */
      const compiledMembers = Object.create(null)
      for (const caseName of Object.keys(membersDef)) {
        const cf = compileSingle(caseName, membersDef[caseName], prop)
        registerFieldNo(cf)
        compiledMembers[caseName] = cf
      }
      oneofGroups.push({
        prop,
        checkOwn: prop in Object.prototype,
        members: compiledMembers,
      })
    } else {
      const cf = compileSingle(prop, raw, undefined)
      registerFieldNo(cf)
      encodeFields.push(cf)
    }
  }

  encodeFields.sort((a, b) => a.no - b.no)

  const hasRequired = requiredFields.length > 0
  const hasOneofs = oneofGroups.length > 0

  /** @param {boolean} useMaps @returns {Record<string, unknown>} */
  function makeDefaults(useMaps) {
    /** @type {Record<string, unknown>} */
    const obj = {}
    for (let i = 0; i < encodeFields.length; i++) {
      const cf = encodeFields[i]
      let val
      if (cf.repeated) {
        val = []
      } else if (cf.typeId === T_MAP) {
        val = useMaps || cf.mapUseMap ? new Map() : {}
      } else if (cf.typeId === T_MESSAGE) {
        val = undefined
      } else if (cf.hasCustomDefault) {
        val =
          cf.typeId === T_BYTES && cf.defaultValue instanceof Uint8Array
            ? cf.defaultValue.slice()
            : cf.defaultValue
      } else {
        val = cf.optional ? undefined : cf.defaultValue
      }
      if (cf.checkOwn) setSafeProp(obj, cf.prop, val)
      else obj[cf.prop] = val
    }
    if (hasOneofs) {
      for (let i = 0; i < oneofGroups.length; i++) {
        const g = oneofGroups[i]
        if (g.checkOwn) setSafeProp(obj, g.prop, undefined)
        else obj[g.prop] = undefined
      }
    }
    return obj
  }

  /** @param {number} fieldNo @returns {CompiledField | undefined} */
  function lookupField(fieldNo) {
    if (fieldNo <= DENSE_TABLE_LIMIT) return denseByNo[fieldNo]
    return sparseByNo === null ? undefined : sparseByNo.get(fieldNo)
  }

  /**
   * @param {ProtoReader} reader
   * @param {CompiledField} cf
   * @param {Record<string, unknown> | Map<unknown, unknown>} container
   * @param {boolean} isJsMap
   * @param {DecodeContext} ctx
   */
  function decodeMapEntry(reader, cf, container, isJsMap, ctx) {
    const savedEnd = reader.beginSubmessage()
    let key = scalarZero(cf.mapKeyTypeId)
    let val =
      cf.mapValTypeId === T_MESSAGE ? undefined : scalarZero(cf.mapValTypeId)

    try {
      while (reader.pos < reader.end) {
        const t = reader.readTag()
        const fn = t >>> 3
        const wt = t & 7
        if (fn === 1) {
          if (wt !== cf.mapKeyWireType) {
            fail(
              'ERR_PROTOBUF_INVALID_WIRE_TYPE',
              `Map key wire type mismatch on field ${cf.no}`,
              reader.pos
            )
          }
          key = readScalar(reader, cf.mapKeyTypeId)
        } else if (fn === 2) {
          if (wt !== cf.mapValWireType) {
            fail(
              'ERR_PROTOBUF_INVALID_WIRE_TYPE',
              `Map value wire type mismatch on field ${cf.no}`,
              reader.pos
            )
          }
          if (cf.mapValTypeId === T_MESSAGE) {
            const subCodec = resolveMsgCodec(cf)
            const subSavedEnd = reader.beginSubmessage()
            try {
              val = subCodec._decodeInto(
                reader,
                /** @type {Record<string, unknown> | undefined} */ (val),
                ctx
              )
            } finally {
              reader.endSubmessage(subSavedEnd)
            }
          } else {
            val = readScalar(reader, cf.mapValTypeId)
          }
        } else {
          reader.skip(wt, fn)
        }
      }
    } finally {
      reader.endSubmessage(savedEnd)
    }

    if (cf.mapValTypeId === T_MESSAGE && val === undefined) {
      const subCodec = resolveMsgCodec(cf)
      const defMsg = subCodec._makeDefaults(ctx.useMaps)
      subCodec._trackRequired(defMsg, ctx)
      val = defMsg
    }

    if (isJsMap) {
      const m = /** @type {Map<unknown, unknown>} */ (container)
      if (ctx.requiredTracker !== null && m.has(key)) {
        const prev = m.get(key)
        if (prev !== val) dropTrackedRequired(prev, ctx)
      }
      m.set(key, val)
    } else {
      const obj = /** @type {Record<string, unknown>} */ (container)
      const strKey = String(key)
      if (ctx.requiredTracker !== null && Object.hasOwn(obj, strKey)) {
        const prev = obj[strKey]
        if (prev !== val) dropTrackedRequired(prev, ctx)
      }
      setSafeProp(obj, strKey, val)
    }
  }

  /**
   * @param {ProtoReader} reader
   * @param {Record<string, unknown> | undefined} target
   * @param {DecodeContext} ctx
   * @returns {Record<string, unknown>}
   */
  function _decodeInto(reader, target, ctx) {
    const unknownMode = ctx.unknownMode
    const useMaps = ctx.useMaps
    const out = target ?? makeDefaults(useMaps)

    /** @type {Set<number> | null} */
    let seenRequired = null
    if (hasRequired) {
      if (ctx.requiredTracker === null) ctx.requiredTracker = new Map()
      let entry = ctx.requiredTracker.get(out)
      if (entry === undefined) {
        entry = { seen: new Set(), required: requiredFields }
        ctx.requiredTracker.set(out, entry)
      }
      seenRequired = entry.seen
    }

    /** @type {UnknownField[] | null} */
    let unknowns =
      unknownMode === UNKNOWN_PRESERVE
        ? /** @type {UnknownField[] | null} */ (
            /** @type {Record<PropertyKey, unknown>} */ (out)[UNKNOWN_FIELDS] ??
              null
          )
        : null

    while (reader.pos < reader.end) {
      const tagPos = reader.pos
      const t = reader.readTag()
      const fn = t >>> 3
      const wt = t & 7
      const cf = lookupField(fn)

      if (cf === undefined) {
        if (unknownMode === UNKNOWN_ERROR) {
          fail(
            'ERR_PROTOBUF_UNKNOWN_FIELD',
            `Unknown protobuf field number ${fn}`,
            tagPos
          )
        }
        if (unknownMode === UNKNOWN_PRESERVE) {
          const data = reader.skipRaw(wt, fn)
          if (unknowns === null) {
            unknowns = []
            Object.defineProperty(out, UNKNOWN_FIELDS, {
              value: unknowns,
              writable: true,
              enumerable: false,
              configurable: true,
            })
          }
          unknowns.push({
            no: fn,
            wireType: /** @type {WireTypeValue} */ (wt),
            data,
          })
        } else {
          reader.skip(wt, fn)
        }
        continue
      }

      if (seenRequired !== null && cf.required) seenRequired.add(cf.no)

      if (cf.repeated) {
        const arr = /** @type {unknown[]} */ (out[cf.prop])
        if (cf.typeId === T_MESSAGE) {
          if (wt !== WireType.Bytes) {
            fail(
              'ERR_PROTOBUF_INVALID_WIRE_TYPE',
              `Wire type mismatch on repeated message field ${fn}`,
              tagPos
            )
          }
          if (arr.length >= reader.maxRepeatedLength) {
            fail(
              'ERR_PROTOBUF_MAX_REPEATED',
              `Repeated field exceeds maximum length of ${reader.maxRepeatedLength}`,
              tagPos
            )
          }
          const subCodec = resolveMsgCodec(cf)
          const savedEnd = reader.beginSubmessage()
          try {
            arr.push(subCodec._decodeInto(reader, undefined, ctx))
          } finally {
            reader.endSubmessage(savedEnd)
          }
        } else if (wt === WireType.Bytes && isPackable(cf.typeId)) {
          readPackedScalar(reader, cf.typeId, arr)
        } else if (wt === cf.wireType) {
          if (arr.length >= reader.maxRepeatedLength) {
            fail(
              'ERR_PROTOBUF_MAX_REPEATED',
              `Repeated field exceeds maximum length of ${reader.maxRepeatedLength}`,
              tagPos
            )
          }
          arr.push(readScalar(reader, cf.typeId))
        } else {
          fail(
            'ERR_PROTOBUF_INVALID_WIRE_TYPE',
            `Wire type mismatch on repeated field ${fn}`,
            tagPos
          )
        }
        continue
      }

      if (cf.typeId === T_MAP) {
        if (wt !== WireType.Bytes) {
          fail(
            'ERR_PROTOBUF_INVALID_WIRE_TYPE',
            `Wire type mismatch on map field ${fn}`,
            tagPos
          )
        }
        const container =
          /** @type {Record<string, unknown> | Map<unknown, unknown>} */ (
            out[cf.prop]
          )
        if (ctx.mapCounts === null) ctx.mapCounts = new Map()
        const c = (ctx.mapCounts.get(container) ?? 0) + 1
        if (c > reader.maxRepeatedLength) {
          fail(
            'ERR_PROTOBUF_MAX_REPEATED',
            `Map field exceeds maximum entry limit of ${reader.maxRepeatedLength}`,
            tagPos
          )
        }
        ctx.mapCounts.set(container, c)
        decodeMapEntry(reader, cf, container, useMaps || cf.mapUseMap, ctx)
        continue
      }

      if (wt !== cf.wireType) {
        fail(
          'ERR_PROTOBUF_INVALID_WIRE_TYPE',
          `Wire type mismatch on field ${fn}: expected ${cf.wireType}, got ${wt}`,
          tagPos
        )
      }

      if (cf.oneofProp !== undefined) {
        const prev = Object.hasOwn(out, cf.oneofProp)
          ? /** @type {{ case: string, value: unknown } | undefined} */ (
              out[cf.oneofProp]
            )
          : undefined
        if (
          ctx.requiredTracker !== null &&
          prev !== undefined &&
          prev.case !== cf.prop
        ) {
          dropTrackedRequired(prev.value, ctx)
        }
        let oneofVal
        if (cf.typeId === T_MESSAGE) {
          const existing =
            prev !== undefined && prev.case === cf.prop
              ? /** @type {Record<string, unknown>} */ (prev.value)
              : undefined
          const subCodec = resolveMsgCodec(cf)
          const savedEnd = reader.beginSubmessage()
          try {
            oneofVal = subCodec._decodeInto(reader, existing, ctx)
          } finally {
            reader.endSubmessage(savedEnd)
          }
        } else {
          oneofVal = readScalar(reader, cf.typeId)
        }
        setSafeProp(out, cf.oneofProp, { case: cf.prop, value: oneofVal })
        continue
      }

      if (cf.typeId === T_MESSAGE) {
        const subCodec = resolveMsgCodec(cf)
        const existing = Object.hasOwn(out, cf.prop)
          ? /** @type {Record<string, unknown> | undefined} */ (out[cf.prop])
          : undefined
        const savedEnd = reader.beginSubmessage()
        try {
          const decoded = subCodec._decodeInto(reader, existing, ctx)
          if (cf.checkOwn) setSafeProp(out, cf.prop, decoded)
          else out[cf.prop] = decoded
        } finally {
          reader.endSubmessage(savedEnd)
        }
        continue
      }

      const scalarVal = readScalar(reader, cf.typeId)
      if (cf.checkOwn) setSafeProp(out, cf.prop, scalarVal)
      else out[cf.prop] = scalarVal
    }

    return out
  }

  /**
   * @param {Record<string, unknown>} value
   * @param {ProtoWriter} writer
   * @param {number} depth
   * @param {number} maxDepth
   * @param {boolean} preserveUnknown
   */
  function _encodeInto(value, writer, depth, maxDepth, preserveUnknown) {
    if (depth > maxDepth) {
      fail(
        'ERR_PROTOBUF_MAX_DEPTH',
        `Message encoding exceeds maximum depth of ${maxDepth}`,
        writer.length
      )
    }
    if (!value || typeof value !== 'object') {
      fail(
        'ERR_PROTOBUF_INVALID_VALUE',
        'Message value to encode must be an object',
        writer.length
      )
    }

    const proto = Object.getPrototypeOf(value)
    const isPlain = proto === Object.prototype || proto === null

    for (let i = 0; i < encodeFields.length; i++) {
      const cf = encodeFields[i]
      const v =
        (!isPlain || cf.checkOwn) && !Object.hasOwn(value, cf.prop)
          ? undefined
          : value[cf.prop]

      if (v === undefined || v === null) {
        if (cf.required) {
          fail(
            'ERR_PROTOBUF_INVALID_VALUE',
            `Missing required protobuf field ${cf.no}`,
            writer.length
          )
        }
        continue
      }

      if (cf.repeated) {
        if (!Array.isArray(v)) {
          fail(
            'ERR_PROTOBUF_INVALID_VALUE',
            `Repeated field ${cf.no} must be an array`,
            writer.length
          )
        }
        const len = v.length
        if (len === 0) continue
        if (cf.typeId === T_MESSAGE) {
          const subCodec = resolveMsgCodec(cf)
          for (let j = 0; j < len; j++) {
            encodeSubmessage(
              writer,
              cf.encodedTag,
              subCodec,
              v[j],
              depth + 1,
              maxDepth,
              preserveUnknown
            )
          }
        } else if (cf.packed) {
          writer.rawTag(cf.packedTag)
          writePackedScalar(writer, cf.typeId, v)
        } else {
          for (let j = 0; j < len; j++) {
            writer.rawTag(cf.encodedTag)
            writeScalar(writer, cf.typeId, v[j])
          }
        }
        continue
      }

      if (cf.typeId === T_MAP) {
        const subCodec =
          cf.mapValTypeId === T_MESSAGE ? resolveMsgCodec(cf) : null
        if (v instanceof Map) {
          if (v.size > 0 && depth >= maxDepth) {
            fail(
              'ERR_PROTOBUF_MAX_DEPTH',
              `Message encoding exceeds maximum depth of ${maxDepth}`,
              writer.length
            )
          }
          for (const [mk, mv] of v.entries()) {
            encodeMapEntry(
              writer,
              cf,
              subCodec,
              mk,
              mv,
              depth,
              maxDepth,
              preserveUnknown
            )
          }
        } else if (typeof v === 'object') {
          const rec = /** @type {Record<string, unknown>} */ (v)
          const keys = Object.keys(rec)
          if (keys.length > 0 && depth >= maxDepth) {
            fail(
              'ERR_PROTOBUF_MAX_DEPTH',
              `Message encoding exceeds maximum depth of ${maxDepth}`,
              writer.length
            )
          }
          for (let j = 0; j < keys.length; j++) {
            const rawKey = keys[j]
            encodeMapEntry(
              writer,
              cf,
              subCodec,
              parseMapKey(cf.mapKeyTypeId, rawKey),
              rec[rawKey],
              depth,
              maxDepth,
              preserveUnknown
            )
          }
        } else {
          fail(
            'ERR_PROTOBUF_INVALID_VALUE',
            `Map field ${cf.no} must be a plain object or Map`,
            writer.length
          )
        }
        continue
      }

      if (cf.typeId === T_MESSAGE) {
        encodeSubmessage(
          writer,
          cf.encodedTag,
          resolveMsgCodec(cf),
          v,
          depth + 1,
          maxDepth,
          preserveUnknown
        )
        continue
      }

      if (!cf.optional && isDefaultScalar(cf.typeId, v)) continue
      writer.rawTag(cf.encodedTag)
      writeScalar(writer, cf.typeId, v)
    }

    if (hasOneofs) {
      for (let i = 0; i < oneofGroups.length; i++) {
        const group = oneofGroups[i]
        const selected =
          (!isPlain || group.checkOwn) && !Object.hasOwn(value, group.prop)
            ? undefined
            : /** @type {{ case?: string, value?: unknown } | undefined} */ (
                value[group.prop]
              )
        if (
          selected === undefined ||
          selected === null ||
          selected.case === undefined
        ) {
          continue
        }
        const cf = group.members[selected.case]
        if (cf === undefined) {
          fail(
            'ERR_PROTOBUF_INVALID_VALUE',
            `Unknown oneof case for "${group.prop}"`,
            writer.length
          )
        }
        if (cf.typeId === T_MESSAGE) {
          encodeSubmessage(
            writer,
            cf.encodedTag,
            resolveMsgCodec(cf),
            selected.value,
            depth + 1,
            maxDepth,
            preserveUnknown
          )
        } else {
          writer.rawTag(cf.encodedTag)
          writeScalar(writer, cf.typeId, selected.value)
        }
      }
    }

    if (preserveUnknown) {
      const unknowns = /** @type {UnknownField[] | undefined} */ (
        /** @type {Record<PropertyKey, unknown>} */ (value)[UNKNOWN_FIELDS]
      )
      if (unknowns !== undefined) {
        for (let i = 0; i < unknowns.length; i++) {
          writer.tag(unknowns[i].no, unknowns[i].wireType)
          writer.rawBytes(unknowns[i].data)
        }
      }
    }
  }

  /** @param {Record<string, unknown>} obj @param {DecodeContext} ctx */
  function _trackRequired(obj, ctx) {
    if (!hasRequired) return
    if (ctx.requiredTracker === null) ctx.requiredTracker = new Map()
    if (!ctx.requiredTracker.has(obj)) {
      ctx.requiredTracker.set(obj, {
        seen: new Set(),
        required: requiredFields,
      })
    }
  }

  /** @type {readonly CompiledFieldInfo[]} */
  const fieldInfos = Object.freeze(
    allFields.map((cf) =>
      Object.freeze({
        name: cf.prop,
        no: cf.no,
        type: cf.typeName,
        repeated: cf.repeated,
        packed: cf.packed,
        optional: cf.optional,
        required: cf.required,
        oneof: cf.oneofProp,
      })
    )
  )

  /** @type {InternalCodec} */
  const codec = {
    name: msgName,
    syntax,
    fields: fieldInfos,
    _decodeInto,
    _encodeInto,
    _makeDefaults: makeDefaults,
    _trackRequired,

    encode(value, opts) {
      const maxDepth = opts?.maxDepth ?? 64
      const maxBytes = opts?.maxBytes
      const preserveUnknown = opts?.preserveUnknownFields ?? true
      if (maxBytes === undefined && !scratchInUse) {
        scratchInUse = true
        try {
          scratchWriter.reset()
          _encodeInto(
            /** @type {Record<string, unknown>} */ (value),
            scratchWriter,
            0,
            maxDepth,
            preserveUnknown
          )
          return scratchWriter.finish()
        } finally {
          if (scratchWriter.capacity > SCRATCH_MAX_RETAIN_CAPACITY) {
            scratchWriter = new ProtoWriter({
              initialCapacity: SCRATCH_INITIAL_CAPACITY,
            })
          } else {
            scratchWriter.reset()
          }
          scratchInUse = false
        }
      }
      const writer = new ProtoWriter(
        maxBytes === undefined ? undefined : { maxBytes }
      )
      _encodeInto(
        /** @type {Record<string, unknown>} */ (value),
        writer,
        0,
        maxDepth,
        preserveUnknown
      )
      return writer.finish()
    },

    encodeTo(value, writer, opts) {
      _encodeInto(
        /** @type {Record<string, unknown>} */ (value),
        /** @type {ProtoWriter} */ (writer),
        0,
        opts?.maxDepth ?? 64,
        opts?.preserveUnknownFields ?? true
      )
    },

    decode(bytes, opts) {
      return codec.decodeFrom(new ProtoReader(bytes, opts), opts)
    },

    decodeFrom(reader, opts) {
      const r = /** @type {ProtoReader} */ (reader)
      const ctx = makeDecodeContext(opts)
      const out = _decodeInto(r, undefined, ctx)
      finalizeRequiredChecks(ctx, r.pos)
      return out
    },

    create(partial) {
      const base = makeDefaults(false)
      if (partial === undefined || partial === null) return base
      const src = /** @type {Record<string, unknown>} */ (partial)
      for (let i = 0; i < encodeFields.length; i++) {
        const cf = encodeFields[i]
        if (!Object.hasOwn(src, cf.prop)) continue
        const val = src[cf.prop]
        if (val === undefined) continue
        if (cf.typeId === T_MESSAGE) {
          const subCodec = resolveMsgCodec(cf)
          if (cf.repeated) {
            setSafeProp(
              base,
              cf.prop,
              /** @type {readonly unknown[]} */ (val).map((item) =>
                subCodec.create(item)
              )
            )
          } else if (val !== null) {
            setSafeProp(base, cf.prop, subCodec.create(val))
          }
        } else if (cf.typeId === T_MAP) {
          const subCodec =
            cf.mapValTypeId === T_MESSAGE ? resolveMsgCodec(cf) : null
          const entries =
            val instanceof Map
              ? [...val.entries()]
              : val !== null && typeof val === 'object'
                ? Object.keys(/** @type {Record<string, unknown>} */ (val)).map(
                    (k) => [
                      cf.mapUseMap ? parseMapKey(cf.mapKeyTypeId, k) : k,
                      /** @type {Record<string, unknown>} */ (val)[k],
                    ]
                  )
                : []
          if (cf.mapUseMap) {
            const outMap = new Map()
            for (const [mk, mv] of entries) {
              outMap.set(mk, subCodec === null ? mv : subCodec.create(mv))
            }
            setSafeProp(base, cf.prop, outMap)
          } else {
            /** @type {Record<string, unknown>} */
            const outObj = {}
            for (const [mk, mv] of entries) {
              setSafeProp(
                outObj,
                String(mk),
                subCodec === null ? mv : subCodec.create(mv)
              )
            }
            setSafeProp(base, cf.prop, outObj)
          }
        } else {
          setSafeProp(base, cf.prop, val)
        }
      }
      if (hasOneofs) {
        for (let i = 0; i < oneofGroups.length; i++) {
          const group = oneofGroups[i]
          if (!Object.hasOwn(src, group.prop)) continue
          const selected =
            /** @type {{ case?: string, value?: unknown } | undefined} */ (
              src[group.prop]
            )
          if (selected === undefined || selected === null) continue
          const member =
            selected.case === undefined
              ? undefined
              : group.members[selected.case]
          if (
            member !== undefined &&
            member.typeId === T_MESSAGE &&
            selected.value !== undefined &&
            selected.value !== null
          ) {
            setSafeProp(base, group.prop, {
              case: selected.case,
              value: resolveMsgCodec(member).create(selected.value),
            })
          } else {
            setSafeProp(base, group.prop, selected)
          }
        }
      }
      return base
    },

    encodeDelimited(value, opts) {
      const body = codec.encode(value, opts)
      const lenLen = varintLengthUint32(body.length)
      const out = new Uint8Array(lenLen + body.length)
      writeVarint32(out, 0, body.length)
      out.set(body, lenLen)
      return out
    },

    decodeDelimited(bytes, opts) {
      const reader = new ProtoReader(bytes, opts)
      const ctx = makeDecodeContext(opts)
      const savedEnd = reader.beginFrame()
      let value
      try {
        value = _decodeInto(reader, undefined, ctx)
      } finally {
        reader.endFrame(savedEnd)
      }
      finalizeRequiredChecks(ctx, reader.pos)
      return /** @type {DelimitedDecodeResult<any>} */ ({
        value,
        bytesRead: reader.pos - (opts?.offset ?? 0),
      })
    },
  }

  return Object.freeze(
    /** @type {MessageCodec<InferMessage<TFields, TSyntax, false>, InferMessageInput<TFields>, InferMessage<TFields, TSyntax, true>>} */ (
      /** @type {unknown} */ (codec)
    )
  )
}

/**
 * Alias for {@link defineMessage} — define a declarative Protocol Buffers
 * message codec.
 */
export const message = defineMessage

/** @type {Record<string, unknown>} */
const builders = {
  /**
   * @param {number} no
   * @param {MessageRef<any, any, any>} msgRef
   * @param {{ required?: boolean }} [options]
   */
  message(no, msgRef, options) {
    /** @type {Record<string, unknown>} */
    const desc = { kind: 'message', no, type: 'message', message: msgRef }
    if (options?.required !== undefined) desc.required = options.required
    return Object.freeze(desc)
  },
  /**
   * @param {number} no
   * @param {ScalarTypeName | MessageRef<any, any, any>} element
   * @param {RepeatedFieldOptions} [options]
   */
  repeated(no, element, options) {
    if (typeof element === 'string') {
      /** @type {Record<string, unknown>} */
      const desc = {
        kind: 'repeated-scalar',
        no,
        type: element,
        repeated: true,
      }
      if (options?.packed !== undefined) desc.packed = options.packed
      return Object.freeze(desc)
    }
    return Object.freeze({
      kind: 'repeated-message',
      no,
      type: 'message',
      message: element,
      repeated: true,
    })
  },
  /**
   * @param {number} no
   * @param {MapKeyTypeName} key
   * @param {ScalarTypeName | MessageRef<any, any, any>} value
   * @param {MapFieldOptions<boolean>} [options]
   */
  map(no, key, value, options) {
    /** @type {Record<string, unknown>} */
    const desc =
      typeof value === 'string'
        ? { kind: 'map', no, type: 'map', key, value }
        : {
            kind: 'map',
            no,
            type: 'map',
            key,
            value: 'message',
            message: value,
          }
    if (options?.useMap !== undefined) desc.useMap = options.useMap
    return Object.freeze(desc)
  },
  /** @param {Record<string, unknown>} fields */
  oneof(fields) {
    return Object.freeze({ kind: 'oneof', fields })
  },
}

for (const type of SCALAR_NAMES) {
  /**
   * @param {number} no
   * @param {{ optional?: boolean, required?: boolean, default?: unknown }} [options]
   */
  builders[type] = (no, options) => {
    /** @type {Record<string, unknown>} */
    const desc = { kind: 'scalar', no, type }
    if (options?.optional !== undefined) desc.optional = options.optional
    if (options?.required !== undefined) desc.required = options.required
    if (options !== undefined && Object.hasOwn(options, 'default')) {
      desc.default = options.default
    }
    return Object.freeze(desc)
  }
}

/**
 * Concise, strongly-typed field builder helpers for {@link message} / {@link defineMessage}.
 *
 * @type {FieldBuilders}
 */
export const f = /** @type {FieldBuilders} */ (
  /** @type {unknown} */ (Object.freeze(builders))
)

/** Alias for {@link f} field builders. */
export const field = f
