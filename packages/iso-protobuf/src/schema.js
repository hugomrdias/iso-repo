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

import { ProtobufError } from './errors.js'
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
 *   FieldDescriptor,
 *   FieldsDefinition,
 *   InferMessage,
 *   InferMessageInput,
 *   MapFieldBuilder,
 *   MapFieldOptions,
 *   MapKeyTypeName,
 *   MapMessageFieldDescriptor,
 *   MapScalarFieldDescriptor,
 *   MessageCodec,
 *   MessageDecodeFromOptions,
 *   MessageDecodeOptions,
 *   MessageEncodeOptions,
 *   MessageEncodeToOptions,
 *   MessageFieldDescriptor,
 *   MessageFieldOptions,
 *   MessageRef,
 *   MessageSchemaOptions,
 *   OneofFieldDescriptor,
 *   OneofMemberDescriptor,
 *   ProtoReaderLike,
 *   ProtoSyntax,
 *   ProtoWriterLike,
 *   RepeatedFieldBuilder,
 *   RepeatedFieldOptions,
 *   RepeatedMessageFieldDescriptor,
 *   RepeatedScalarFieldDescriptor,
 *   ScalarFieldDescriptor,
 *   ScalarFieldOptions,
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

// Numeric type IDs for fast jump-table dispatch in hot loops.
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

/** @type {Record<string, number>} */
const SCALAR_TYPE_IDS = {
  double: T_DOUBLE,
  float: T_FLOAT,
  int32: T_INT32,
  int64: T_INT64,
  uint32: T_UINT32,
  uint64: T_UINT64,
  sint32: T_SINT32,
  sint64: T_SINT64,
  fixed32: T_FIXED32,
  fixed64: T_FIXED64,
  sfixed32: T_SFIXED32,
  sfixed64: T_SFIXED64,
  bool: T_BOOL,
  string: T_STRING,
  bytes: T_BYTES,
  enum: T_ENUM,
}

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

/**
 * Wire type corresponding to a scalar/message type ID.
 *
 * @param {number} typeId
 * @returns {WireTypeValue}
 */
function wireTypeFor(typeId) {
  switch (typeId) {
    case T_DOUBLE:
    case T_FIXED64:
    case T_SFIXED64:
      return WireType.Fixed64
    case T_FLOAT:
    case T_FIXED32:
    case T_SFIXED32:
      return WireType.Fixed32
    case T_STRING:
    case T_BYTES:
    case T_MESSAGE:
    case T_MAP:
      return WireType.Bytes
    default:
      return WireType.Varint
  }
}

/**
 * Whether a scalar type ID can be packed in wire type 2.
 *
 * @param {number} typeId
 * @returns {boolean}
 */
function isPackable(typeId) {
  return typeId !== T_STRING && typeId !== T_BYTES && typeId !== T_MESSAGE
}

/**
 * Default proto3 zero value for a scalar type ID.
 *
 * @param {number} typeId
 * @returns {unknown}
 */
function scalarZero(typeId) {
  switch (typeId) {
    case T_INT64:
    case T_UINT64:
    case T_SINT64:
    case T_FIXED64:
    case T_SFIXED64:
      return 0n
    case T_BOOL:
      return false
    case T_STRING:
      return ''
    case T_BYTES:
      return EMPTY_BYTES
    default:
      return 0
  }
}

/**
 * Whether a scalar value is the proto3 implicit-presence default (and should be
 * omitted on wire). Preserves `-0` for `float`/`double` per Protobuf spec.
 *
 * @param {number} typeId
 * @param {unknown} value
 * @returns {boolean}
 */
function isDefaultScalar(typeId, value) {
  switch (typeId) {
    case T_DOUBLE:
    case T_FLOAT:
      return value === 0 && !Object.is(value, -0)
    case T_INT64:
    case T_UINT64:
    case T_SINT64:
    case T_FIXED64:
    case T_SFIXED64:
      return value === 0n
    case T_BOOL:
      return value === false
    case T_STRING:
      return value === ''
    case T_BYTES:
      return value instanceof Uint8Array && value.length === 0
    default:
      return value === 0
  }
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
    throw new ProtobufError(
      'invalid-value',
      'Boolean map key must be "true" or "false"'
    )
  }
  if (
    keyTypeId === T_INT64 ||
    keyTypeId === T_UINT64 ||
    keyTypeId === T_SINT64 ||
    keyTypeId === T_FIXED64 ||
    keyTypeId === T_SFIXED64
  ) {
    try {
      return BigInt(strKey)
    } catch {
      throw new ProtobufError('invalid-value', 'Invalid 64-bit integer map key')
    }
  }
  const n = Number(strKey)
  if (!Number.isInteger(n)) {
    throw new ProtobufError('invalid-value', 'Invalid 32-bit integer map key')
  }
  return n
}

/**
 * Read a single scalar value of `typeId` from `reader`.
 *
 * @param {ProtoReader} reader
 * @param {number} typeId
 * @returns {unknown}
 */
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
      throw new ProtobufError('invalid-schema', 'Unknown scalar field type')
  }
}

/**
 * Write a single scalar value of `typeId` to `writer`.
 *
 * @param {ProtoWriter} writer
 * @param {number} typeId
 * @param {unknown} value
 */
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
      throw new ProtobufError('invalid-schema', 'Unknown scalar field type')
  }
}

/**
 * Read a packed repeated scalar field of `typeId` into `out`.
 *
 * @param {ProtoReader} reader
 * @param {number} typeId
 * @param {unknown[]} out
 */
function readPackedScalar(reader, typeId, out) {
  switch (typeId) {
    case T_DOUBLE:
      reader.packedDouble(/** @type {number[]} */ (out))
      return
    case T_FLOAT:
      reader.packedFloat(/** @type {number[]} */ (out))
      return
    case T_INT32:
    case T_ENUM:
      reader.packedInt32(/** @type {number[]} */ (out))
      return
    case T_INT64:
      reader.packedInt64(/** @type {bigint[]} */ (out))
      return
    case T_UINT32:
      reader.packedUint32(/** @type {number[]} */ (out))
      return
    case T_UINT64:
      reader.packedUint64(/** @type {bigint[]} */ (out))
      return
    case T_SINT32:
      reader.packedSint32(/** @type {number[]} */ (out))
      return
    case T_SINT64:
      reader.packedSint64(/** @type {bigint[]} */ (out))
      return
    case T_FIXED32:
      reader.packedFixed32(/** @type {number[]} */ (out))
      return
    case T_FIXED64:
      reader.packedFixed64(/** @type {bigint[]} */ (out))
      return
    case T_SFIXED32:
      reader.packedSfixed32(/** @type {number[]} */ (out))
      return
    case T_SFIXED64:
      reader.packedSfixed64(/** @type {bigint[]} */ (out))
      return
    case T_BOOL:
      reader.packedBool(/** @type {boolean[]} */ (out))
      return
    default:
      throw new ProtobufError(
        'invalid-wire-type',
        'Field type cannot be packed',
        reader.pos
      )
  }
}

/**
 * Write a packed repeated scalar field of `typeId` to `writer`.
 *
 * @param {ProtoWriter} writer
 * @param {number} typeId
 * @param {readonly unknown[]} values
 */
function writePackedScalar(writer, typeId, values) {
  switch (typeId) {
    case T_DOUBLE:
      writer.packedDouble(/** @type {readonly number[]} */ (values))
      return
    case T_FLOAT:
      writer.packedFloat(/** @type {readonly number[]} */ (values))
      return
    case T_INT32:
    case T_ENUM:
      writer.packedInt32(/** @type {readonly number[]} */ (values))
      return
    case T_INT64:
      writer.packedInt64(/** @type {readonly bigint[]} */ (values))
      return
    case T_UINT32:
      writer.packedUint32(/** @type {readonly number[]} */ (values))
      return
    case T_UINT64:
      writer.packedUint64(/** @type {readonly bigint[]} */ (values))
      return
    case T_SINT32:
      writer.packedSint32(/** @type {readonly number[]} */ (values))
      return
    case T_SINT64:
      writer.packedSint64(/** @type {readonly bigint[]} */ (values))
      return
    case T_FIXED32:
      writer.packedFixed32(/** @type {readonly number[]} */ (values))
      return
    case T_FIXED64:
      writer.packedFixed64(/** @type {readonly bigint[]} */ (values))
      return
    case T_SFIXED32:
      writer.packedSfixed32(/** @type {readonly number[]} */ (values))
      return
    case T_SFIXED64:
      writer.packedSfixed64(/** @type {readonly bigint[]} */ (values))
      return
    case T_BOOL:
      writer.packedBool(/** @type {readonly boolean[]} */ (values))
      return
    default:
      throw new ProtobufError('invalid-schema', 'Field type cannot be packed')
  }
}

/**
 * @typedef {object} CompiledField
 * @property {string} prop - Property name on JS message object (for oneof members, this is the oneof case name).
 * @property {string | undefined} oneofProp - Parent property name when this field belongs to a `oneof`.
 * @property {number} no - Protobuf field number (`1..536870911`).
 * @property {string} typeName - Original type string.
 * @property {number} typeId - Numeric type ID (`T_*`).
 * @property {WireTypeValue} wireType - Expected singular wire type.
 * @property {number} encodedTag - Precomputed `(no << 3) | wireType`.
 * @property {number} packedTag - Precomputed `(no << 3) | WireType.Bytes`.
 * @property {boolean} repeated
 * @property {boolean} packed
 * @property {boolean} optional - Explicit presence (proto3 `optional` or proto2 field).
 * @property {boolean} required - Proto2 `required` field.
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
 * Validate all deferred proto2 `required` field trackers after the outer
 * message (and any merged submessages) have completed.
 *
 * @param {DecodeContext} ctx
 * @param {number} pos
 */
function finalizeRequiredChecks(ctx, pos) {
  const tracker = ctx.requiredTracker
  if (tracker === null) return
  for (const entry of tracker.values()) {
    const { seen, required } = entry
    for (let i = 0; i < required.length; i++) {
      const rf = required[i]
      if (!seen.has(rf.no)) {
        throw new ProtobufError(
          'invalid-value',
          `Missing required protobuf field ${rf.no}`,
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
 * @typedef {MessageCodec<any, any, any> & {
 *   _decodeInto(reader: ProtoReader, target: Record<string, unknown> | undefined, ctx: DecodeContext): Record<string, unknown>
 *   _encodeInto(value: Record<string, unknown>, writer: ProtoWriter, depth: number, maxDepth: number, preserveUnknown: boolean): void
 *   _makeDefaults(useMaps: boolean): Record<string, unknown>
 *   _trackRequired(obj: Record<string, unknown>, ctx: DecodeContext): void
 * }} InternalCodec
 */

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
    throw new ProtobufError(
      'invalid-schema',
      `Invalid nested message reference on field ${cf.no}`
    )
  }
  cf.msgCodec = /** @type {InternalCodec} */ (resolved)
  return cf.msgCodec
}

/**
 * Validate a field number is in `1..MAX_FIELD_NUMBER`.
 *
 * @param {number} no
 */
function assertFieldNo(no) {
  if (!Number.isInteger(no) || no < 1 || no > MAX_FIELD_NUMBER) {
    throw new ProtobufError(
      'invalid-schema',
      `Field number must be an integer between 1 and ${MAX_FIELD_NUMBER}`
    )
  }
}

// Re-entrancy-safe pooled scratch writer for `codec.encode()`.
// Buffers grown beyond 64 KiB are discarded after use so large one-off encodes
// do not pin memory in constrained runtimes such as Workers.
const SCRATCH_INITIAL_CAPACITY = 4096
const SCRATCH_MAX_RETAIN_CAPACITY = 64 * 1024
let scratchWriter = new ProtoWriter({
  initialCapacity: SCRATCH_INITIAL_CAPACITY,
})
let scratchInUse = false

const UNKNOWN_SKIP = 0
const UNKNOWN_PRESERVE = 1
const UNKNOWN_ERROR = 2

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
    throw new ProtobufError(
      'invalid-schema',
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

  /**
   * Register a compiled field into lookup tables.
   *
   * @param {CompiledField} cf
   */
  function registerFieldNo(cf) {
    assertFieldNo(cf.no)
    if (seenNos.has(cf.no)) {
      throw new ProtobufError(
        'invalid-schema',
        `Duplicate field number ${cf.no}`
      )
    }
    seenNos.add(cf.no)
    allFields.push(cf)
    if (cf.no <= DENSE_TABLE_LIMIT) {
      denseByNo[cf.no] = cf
    } else {
      if (sparseByNo === null) sparseByNo = new Map()
      sparseByNo.set(cf.no, cf)
    }
    if (cf.required) {
      requiredFields.push(cf)
    }
  }

  /**
   * Compile a single non-oneof field descriptor.
   *
   * @param {string} prop
   * @param {FieldDescriptor} raw
   * @param {string | undefined} oneofProp
   * @returns {CompiledField}
   */
  function compileSingle(prop, raw, oneofProp) {
    if (raw.kind === 'oneof') {
      throw new ProtobufError(
        'invalid-schema',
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

    if (typeStr === 'map') {
      if (oneofProp !== undefined) {
        throw new ProtobufError(
          'invalid-schema',
          'Map fields are not allowed inside oneof'
        )
      }
      const keyStr = /** @type {string} */ (desc.key)
      if (!VALID_MAP_KEYS.has(keyStr)) {
        throw new ProtobufError(
          'invalid-schema',
          `Invalid protobuf map key type: ${keyStr}`
        )
      }
      const keyTypeId = SCALAR_TYPE_IDS[keyStr]
      const valStr = /** @type {string} */ (desc.value)
      let valTypeId
      /** @type {MessageRef | undefined} */
      let msgRef
      if (valStr === 'message') {
        valTypeId = T_MESSAGE
        msgRef = /** @type {MessageRef} */ (desc.message)
        if (!msgRef) {
          throw new ProtobufError(
            'invalid-schema',
            `Map field ${no} with message value requires a message codec`
          )
        }
      } else {
        valTypeId = SCALAR_TYPE_IDS[valStr]
        if (valTypeId === undefined) {
          throw new ProtobufError(
            'invalid-schema',
            `Invalid protobuf map value type: ${valStr}`
          )
        }
      }
      const keyWt = wireTypeFor(keyTypeId)
      const valWt = wireTypeFor(valTypeId)
      return {
        prop,
        oneofProp: undefined,
        no,
        typeName: 'map',
        typeId: T_MAP,
        wireType: WireType.Bytes,
        encodedTag: encodeTag(no, WireType.Bytes),
        packedTag: encodeTag(no, WireType.Bytes),
        repeated: false,
        packed: false,
        optional: false,
        required: false,
        hasCustomDefault: false,
        defaultValue: undefined,
        msgRef,
        msgCodec: null,
        mapKeyTypeId: keyTypeId,
        mapKeyWireType: keyWt,
        mapKeyTag: encodeTag(1, keyWt),
        mapValTypeId: valTypeId,
        mapValWireType: valWt,
        mapValTag: encodeTag(2, valWt),
        mapUseMap: desc.useMap === true,
      }
    }

    if (typeStr === 'message') {
      const msgRef = /** @type {MessageRef | undefined} */ (desc.message)
      if (!msgRef) {
        throw new ProtobufError(
          'invalid-schema',
          `Message field ${no} requires a message codec reference`
        )
      }
      if (repeated && oneofProp !== undefined) {
        throw new ProtobufError(
          'invalid-schema',
          'Repeated fields are not allowed inside oneof'
        )
      }
      const required =
        !repeated && oneofProp === undefined && desc.required === true
      return {
        prop,
        oneofProp,
        no,
        typeName: 'message',
        typeId: T_MESSAGE,
        wireType: WireType.Bytes,
        encodedTag: encodeTag(no, WireType.Bytes),
        packedTag: encodeTag(no, WireType.Bytes),
        repeated,
        packed: false,
        optional: !repeated,
        required,
        hasCustomDefault: false,
        defaultValue: undefined,
        msgRef,
        msgCodec: null,
        mapKeyTypeId: 0,
        mapKeyWireType: WireType.Varint,
        mapKeyTag: 0,
        mapValTypeId: 0,
        mapValWireType: WireType.Varint,
        mapValTag: 0,
        mapUseMap: false,
      }
    }

    const typeId = SCALAR_TYPE_IDS[typeStr]
    if (typeId === undefined) {
      throw new ProtobufError(
        'invalid-schema',
        `Unknown protobuf field type: ${typeStr}`
      )
    }

    if (repeated && oneofProp !== undefined) {
      throw new ProtobufError(
        'invalid-schema',
        'Repeated fields are not allowed inside oneof'
      )
    }

    const packable = isPackable(typeId)
    if (repeated && desc.packed === true && !packable) {
      throw new ProtobufError(
        'invalid-schema',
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
    const explicitPresence =
      oneofProp !== undefined ||
      desc.optional === true ||
      required ||
      hasCustomDefault ||
      (isProto2 && !repeated)

    const defaultValue = hasCustomDefault
      ? typeId === T_BYTES && desc.default instanceof Uint8Array
        ? desc.default.slice()
        : desc.default
      : scalarZero(typeId)

    const wt = wireTypeFor(typeId)
    return {
      prop,
      oneofProp,
      no,
      typeName: typeStr,
      typeId,
      wireType: wt,
      encodedTag: encodeTag(no, wt),
      packedTag: encodeTag(no, WireType.Bytes),
      repeated,
      packed,
      optional: explicitPresence,
      required,
      hasCustomDefault,
      defaultValue,
      msgRef: undefined,
      msgCodec: null,
      mapKeyTypeId: 0,
      mapKeyWireType: WireType.Varint,
      mapKeyTag: 0,
      mapValTypeId: 0,
      mapValWireType: WireType.Varint,
      mapValTag: 0,
      mapUseMap: false,
    }
  }

  for (const prop of Object.keys(fieldsDef)) {
    const raw = fieldsDef[prop]
    if (!raw || typeof raw !== 'object') {
      throw new ProtobufError(
        'invalid-schema',
        `Invalid descriptor for field "${prop}"`
      )
    }
    if (raw.kind === 'oneof') {
      const membersDef = raw.fields
      if (!membersDef || typeof membersDef !== 'object') {
        throw new ProtobufError(
          'invalid-schema',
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
      oneofGroups.push({ prop, members: compiledMembers })
    } else {
      const cf = compileSingle(prop, raw, undefined)
      registerFieldNo(cf)
      encodeFields.push(cf)
    }
  }

  // Sort encodeFields by ascending field number for deterministic canonical wire order.
  encodeFields.sort((a, b) => a.no - b.no)

  const hasRequired = requiredFields.length > 0
  const hasOneofs = oneofGroups.length > 0

  /**
   * Build a fresh default message instance.
   *
   * @param {boolean} useMaps
   * @returns {Record<string, unknown>}
   */
  function makeDefaults(useMaps) {
    /** @type {Record<string, unknown>} */
    const obj = {}
    for (let i = 0; i < encodeFields.length; i++) {
      const cf = encodeFields[i]
      if (cf.repeated) {
        setSafeProp(obj, cf.prop, [])
      } else if (cf.typeId === T_MAP) {
        setSafeProp(obj, cf.prop, useMaps || cf.mapUseMap ? new Map() : {})
      } else if (cf.typeId === T_MESSAGE) {
        setSafeProp(obj, cf.prop, undefined)
      } else if (cf.hasCustomDefault) {
        const dv =
          cf.typeId === T_BYTES && cf.defaultValue instanceof Uint8Array
            ? cf.defaultValue.slice()
            : cf.defaultValue
        setSafeProp(obj, cf.prop, dv)
      } else if (cf.optional) {
        setSafeProp(obj, cf.prop, undefined)
      } else {
        setSafeProp(obj, cf.prop, cf.defaultValue)
      }
    }
    if (hasOneofs) {
      for (let i = 0; i < oneofGroups.length; i++) {
        setSafeProp(obj, oneofGroups[i].prop, undefined)
      }
    }
    return obj
  }

  /**
   * Look up a compiled field by number in O(1).
   *
   * @param {number} fieldNo
   * @returns {CompiledField | undefined}
   */
  function lookupField(fieldNo) {
    if (fieldNo <= DENSE_TABLE_LIMIT) {
      return denseByNo[fieldNo]
    }
    return sparseByNo === null ? undefined : sparseByNo.get(fieldNo)
  }

  /**
   * Decode a single map entry submessage directly into `container`.
   *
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
            throw new ProtobufError(
              'invalid-wire-type',
              `Map key wire type mismatch on field ${cf.no}`,
              reader.pos
            )
          }
          key = readScalar(reader, cf.mapKeyTypeId)
        } else if (fn === 2) {
          if (wt !== cf.mapValWireType) {
            throw new ProtobufError(
              'invalid-wire-type',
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
   * Internal decode loop supporting zero-allocation submessage merging.
   *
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
          throw new ProtobufError(
            'unknown-field',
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

      if (seenRequired !== null && cf.required) {
        seenRequired.add(cf.no)
      }

      // Repeated fields (accept BOTH packed wire-type 2 and unpacked wire type).
      if (cf.repeated) {
        const arr = /** @type {unknown[]} */ (out[cf.prop])
        if (cf.typeId === T_MESSAGE) {
          if (wt !== WireType.Bytes) {
            throw new ProtobufError(
              'invalid-wire-type',
              `Wire type mismatch on repeated message field ${fn}`,
              tagPos
            )
          }
          if (arr.length >= reader.maxRepeatedLength) {
            throw new ProtobufError(
              'max-repeated',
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
            throw new ProtobufError(
              'max-repeated',
              `Repeated field exceeds maximum length of ${reader.maxRepeatedLength}`,
              tagPos
            )
          }
          arr.push(readScalar(reader, cf.typeId))
        } else {
          throw new ProtobufError(
            'invalid-wire-type',
            `Wire type mismatch on repeated field ${fn}`,
            tagPos
          )
        }
        continue
      }

      // Map fields (counts persist across submessage merges via ctx.mapCounts)
      if (cf.typeId === T_MAP) {
        if (wt !== WireType.Bytes) {
          throw new ProtobufError(
            'invalid-wire-type',
            `Wire type mismatch on map field ${fn}`,
            tagPos
          )
        }
        const isJsMap = useMaps || cf.mapUseMap
        const container =
          /** @type {Record<string, unknown> | Map<unknown, unknown>} */ (
            out[cf.prop]
          )
        if (ctx.mapCounts === null) ctx.mapCounts = new Map()
        const c = (ctx.mapCounts.get(container) ?? 0) + 1
        if (c > reader.maxRepeatedLength) {
          throw new ProtobufError(
            'max-repeated',
            `Map field exceeds maximum entry limit of ${reader.maxRepeatedLength}`,
            tagPos
          )
        }
        ctx.mapCounts.set(container, c)
        decodeMapEntry(reader, cf, container, isJsMap, ctx)
        continue
      }

      // Wire type check for singular scalar / message / oneof member
      if (wt !== cf.wireType) {
        throw new ProtobufError(
          'invalid-wire-type',
          `Wire type mismatch on field ${fn}: expected ${cf.wireType}, got ${wt}`,
          tagPos
        )
      }

      // Oneof member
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
        if (cf.typeId === T_MESSAGE) {
          const existing =
            prev !== undefined && prev.case === cf.prop
              ? /** @type {Record<string, unknown>} */ (prev.value)
              : undefined
          const subCodec = resolveMsgCodec(cf)
          const savedEnd = reader.beginSubmessage()
          let decoded
          try {
            decoded = subCodec._decodeInto(reader, existing, ctx)
          } finally {
            reader.endSubmessage(savedEnd)
          }
          setSafeProp(out, cf.oneofProp, { case: cf.prop, value: decoded })
        } else {
          setSafeProp(out, cf.oneofProp, {
            case: cf.prop,
            value: readScalar(reader, cf.typeId),
          })
        }
        continue
      }

      // Singular nested message (merges if repeated on wire per Protobuf spec)
      if (cf.typeId === T_MESSAGE) {
        const subCodec = resolveMsgCodec(cf)
        const existing = Object.hasOwn(out, cf.prop)
          ? /** @type {Record<string, unknown> | undefined} */ (out[cf.prop])
          : undefined
        const savedEnd = reader.beginSubmessage()
        try {
          setSafeProp(out, cf.prop, subCodec._decodeInto(reader, existing, ctx))
        } finally {
          reader.endSubmessage(savedEnd)
        }
        continue
      }

      // Singular scalar
      setSafeProp(out, cf.prop, readScalar(reader, cf.typeId))
    }

    return out
  }

  /**
   * Internal encode loop writing directly into `writer` with bounded depth.
   *
   * @param {Record<string, unknown>} value
   * @param {ProtoWriter} writer
   * @param {number} depth
   * @param {number} maxDepth
   * @param {boolean} preserveUnknown
   */
  function _encodeInto(value, writer, depth, maxDepth, preserveUnknown) {
    if (depth > maxDepth) {
      throw new ProtobufError(
        'max-depth',
        `Message encoding exceeds maximum depth of ${maxDepth}`,
        writer.length
      )
    }
    if (!value || typeof value !== 'object') {
      throw new ProtobufError(
        'invalid-value',
        'Message value to encode must be an object',
        writer.length
      )
    }

    for (let i = 0; i < encodeFields.length; i++) {
      const cf = encodeFields[i]
      const v = Object.hasOwn(value, cf.prop) ? value[cf.prop] : undefined

      if (v === undefined || v === null) {
        if (cf.required) {
          throw new ProtobufError(
            'invalid-value',
            `Missing required protobuf field ${cf.no}`,
            writer.length
          )
        }
        continue
      }

      if (cf.repeated) {
        const arr = /** @type {readonly unknown[]} */ (v)
        if (!Array.isArray(arr)) {
          throw new ProtobufError(
            'invalid-value',
            `Repeated field ${cf.no} must be an array`,
            writer.length
          )
        }
        const len = arr.length
        if (len === 0) continue
        if (cf.typeId === T_MESSAGE) {
          const subCodec = resolveMsgCodec(cf)
          for (let j = 0; j < len; j++) {
            writer.rawTag(cf.encodedTag)
            const lenPos = writer.beginBytes()
            subCodec._encodeInto(
              /** @type {Record<string, unknown>} */ (arr[j]),
              writer,
              depth + 1,
              maxDepth,
              preserveUnknown
            )
            writer.endBytes(lenPos)
          }
        } else if (cf.packed) {
          writer.rawTag(cf.packedTag)
          writePackedScalar(writer, cf.typeId, arr)
        } else {
          for (let j = 0; j < len; j++) {
            writer.rawTag(cf.encodedTag)
            writeScalar(writer, cf.typeId, arr[j])
          }
        }
        continue
      }

      if (cf.typeId === T_MAP) {
        const subCodec =
          cf.mapValTypeId === T_MESSAGE ? resolveMsgCodec(cf) : null
        if (v instanceof Map) {
          if (v.size > 0 && depth >= maxDepth) {
            throw new ProtobufError(
              'max-depth',
              `Message encoding exceeds maximum depth of ${maxDepth}`,
              writer.length
            )
          }
          for (const [mk, mv] of v.entries()) {
            writer.rawTag(cf.encodedTag)
            const lenPos = writer.beginBytes()
            if (!isDefaultScalar(cf.mapKeyTypeId, mk)) {
              writer.rawTag(cf.mapKeyTag)
              writeScalar(writer, cf.mapKeyTypeId, mk)
            }
            if (subCodec !== null) {
              if (mv !== undefined && mv !== null) {
                writer.rawTag(cf.mapValTag)
                const vPos = writer.beginBytes()
                subCodec._encodeInto(
                  /** @type {Record<string, unknown>} */ (mv),
                  writer,
                  depth + 2,
                  maxDepth,
                  preserveUnknown
                )
                writer.endBytes(vPos)
              }
            } else if (!isDefaultScalar(cf.mapValTypeId, mv)) {
              writer.rawTag(cf.mapValTag)
              writeScalar(writer, cf.mapValTypeId, mv)
            }
            writer.endBytes(lenPos)
          }
        } else if (typeof v === 'object') {
          const rec = /** @type {Record<string, unknown>} */ (v)
          const keys = Object.keys(rec)
          if (keys.length > 0 && depth >= maxDepth) {
            throw new ProtobufError(
              'max-depth',
              `Message encoding exceeds maximum depth of ${maxDepth}`,
              writer.length
            )
          }
          for (let j = 0; j < keys.length; j++) {
            const rawKey = keys[j]
            const mv = rec[rawKey]
            const mk = parseMapKey(cf.mapKeyTypeId, rawKey)
            writer.rawTag(cf.encodedTag)
            const lenPos = writer.beginBytes()
            if (!isDefaultScalar(cf.mapKeyTypeId, mk)) {
              writer.rawTag(cf.mapKeyTag)
              writeScalar(writer, cf.mapKeyTypeId, mk)
            }
            if (subCodec !== null) {
              if (mv !== undefined && mv !== null) {
                writer.rawTag(cf.mapValTag)
                const vPos = writer.beginBytes()
                subCodec._encodeInto(
                  /** @type {Record<string, unknown>} */ (mv),
                  writer,
                  depth + 2,
                  maxDepth,
                  preserveUnknown
                )
                writer.endBytes(vPos)
              }
            } else if (!isDefaultScalar(cf.mapValTypeId, mv)) {
              writer.rawTag(cf.mapValTag)
              writeScalar(writer, cf.mapValTypeId, mv)
            }
            writer.endBytes(lenPos)
          }
        } else {
          throw new ProtobufError(
            'invalid-value',
            `Map field ${cf.no} must be a plain object or Map`,
            writer.length
          )
        }
        continue
      }

      if (cf.typeId === T_MESSAGE) {
        const subCodec = resolveMsgCodec(cf)
        writer.rawTag(cf.encodedTag)
        const lenPos = writer.beginBytes()
        subCodec._encodeInto(
          /** @type {Record<string, unknown>} */ (v),
          writer,
          depth + 1,
          maxDepth,
          preserveUnknown
        )
        writer.endBytes(lenPos)
        continue
      }

      // Singular scalar: omit proto3 implicit-presence zero defaults; always
      // write explicit-presence fields (`optional`, `required`, proto2).
      if (!cf.optional && isDefaultScalar(cf.typeId, v)) {
        continue
      }
      writer.rawTag(cf.encodedTag)
      writeScalar(writer, cf.typeId, v)
    }

    if (hasOneofs) {
      for (let i = 0; i < oneofGroups.length; i++) {
        const group = oneofGroups[i]
        const selected = Object.hasOwn(value, group.prop)
          ? /** @type {{ case?: string, value?: unknown } | undefined} */ (
              value[group.prop]
            )
          : undefined
        if (
          selected === undefined ||
          selected === null ||
          selected.case === undefined
        ) {
          continue
        }
        const cf = group.members[selected.case]
        if (cf === undefined) {
          throw new ProtobufError(
            'invalid-value',
            `Unknown oneof case for "${group.prop}"`,
            writer.length
          )
        }
        if (cf.typeId === T_MESSAGE) {
          const subCodec = resolveMsgCodec(cf)
          writer.rawTag(cf.encodedTag)
          const lenPos = writer.beginBytes()
          subCodec._encodeInto(
            /** @type {Record<string, unknown>} */ (selected.value),
            writer,
            depth + 1,
            maxDepth,
            preserveUnknown
          )
          writer.endBytes(lenPos)
        } else {
          // Oneof members always have explicit presence.
          writer.rawTag(cf.encodedTag)
          writeScalar(writer, cf.typeId, selected.value)
        }
      }
    }

    if (preserveUnknown) {
      const unknowns = /** @type {UnknownField[] | undefined} */ (
        /** @type {Record<PropertyKey, unknown>} */ (value)[UNKNOWN_FIELDS]
      )
      if (unknowns !== undefined && unknowns.length > 0) {
        for (let i = 0; i < unknowns.length; i++) {
          const u = unknowns[i]
          writer.tag(u.no, u.wireType)
          writer.rawBytes(u.data)
        }
      }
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

  /**
   * @param {MessageDecodeFromOptions | undefined} opts
   * @returns {DecodeContext}
   */
  function makeDecodeContext(opts) {
    const mode = opts?.unknownFields
    const unknownMode =
      mode === 'preserve'
        ? UNKNOWN_PRESERVE
        : mode === 'error'
          ? UNKNOWN_ERROR
          : UNKNOWN_SKIP
    return {
      unknownMode,
      useMaps: opts?.useMaps ?? false,
      mapCounts: null,
      requiredTracker: null,
    }
  }

  /**
   * Register `obj` in `ctx.requiredTracker` if this message schema defines any
   * proto2 `required` fields.
   *
   * @param {Record<string, unknown>} obj
   * @param {DecodeContext} ctx
   */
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
      const maxDepth = opts?.maxDepth ?? 64
      const preserveUnknown = opts?.preserveUnknownFields ?? true
      _encodeInto(
        /** @type {Record<string, unknown>} */ (value),
        /** @type {ProtoWriter} */ (writer),
        0,
        maxDepth,
        preserveUnknown
      )
    },

    decode(bytes, opts) {
      const reader = new ProtoReader(bytes, opts)
      const ctx = makeDecodeContext(opts)
      const out = _decodeInto(reader, undefined, ctx)
      finalizeRequiredChecks(ctx, reader.pos)
      return out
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
      if (partial !== undefined && partial !== null) {
        const src = /** @type {Record<string, unknown>} */ (partial)
        for (let i = 0; i < encodeFields.length; i++) {
          const cf = encodeFields[i]
          if (!Object.hasOwn(src, cf.prop)) continue
          const val = src[cf.prop]
          if (val === undefined) continue
          if (cf.typeId === T_MESSAGE) {
            const subCodec = resolveMsgCodec(cf)
            if (cf.repeated) {
              const arr = /** @type {readonly unknown[]} */ (val)
              setSafeProp(
                base,
                cf.prop,
                arr.map((item) => subCodec.create(item))
              )
            } else if (val !== null) {
              setSafeProp(base, cf.prop, subCodec.create(val))
            }
          } else if (cf.typeId === T_MAP) {
            const subCodec =
              cf.mapValTypeId === T_MESSAGE ? resolveMsgCodec(cf) : null
            if (cf.mapUseMap) {
              const outMap = new Map()
              if (val instanceof Map) {
                for (const [mk, mv] of val.entries()) {
                  outMap.set(mk, subCodec === null ? mv : subCodec.create(mv))
                }
              } else if (val !== null && typeof val === 'object') {
                const rec = /** @type {Record<string, unknown>} */ (val)
                for (const k of Object.keys(rec)) {
                  const mk = parseMapKey(cf.mapKeyTypeId, k)
                  const mv = rec[k]
                  outMap.set(mk, subCodec === null ? mv : subCodec.create(mv))
                }
              }
              setSafeProp(base, cf.prop, outMap)
            } else {
              /** @type {Record<string, unknown>} */
              const outObj = {}
              if (val instanceof Map) {
                for (const [mk, mv] of val.entries()) {
                  setSafeProp(
                    outObj,
                    String(mk),
                    subCodec === null ? mv : subCodec.create(mv)
                  )
                }
              } else if (val !== null && typeof val === 'object') {
                const rec = /** @type {Record<string, unknown>} */ (val)
                for (const k of Object.keys(rec)) {
                  const mv = rec[k]
                  setSafeProp(
                    outObj,
                    k,
                    subCodec === null ? mv : subCodec.create(mv)
                  )
                }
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
              const subCodec = resolveMsgCodec(member)
              setSafeProp(base, group.prop, {
                case: selected.case,
                value: subCodec.create(selected.value),
              })
            } else {
              setSafeProp(base, group.prop, selected)
            }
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

/**
 * Helper to create a typed scalar field descriptor.
 *
 * @template {ScalarTypeName} T
 * @template {boolean} [TOpt=false]
 * @template {boolean} [TReq=false]
 * @param {T} type
 * @param {number} no
 * @param {ScalarFieldOptions<T, TOpt, TReq>} [options]
 * @returns {ScalarFieldDescriptor<T, TOpt, TReq>}
 */
function makeScalar(type, no, options) {
  /** @type {Record<string, unknown>} */
  const desc = { kind: 'scalar', no, type }
  if (options?.optional !== undefined) desc.optional = options.optional
  if (options?.required !== undefined) desc.required = options.required
  if (options !== undefined && Object.hasOwn(options, 'default')) {
    desc.default = options.default
  }
  return /** @type {ScalarFieldDescriptor<T, TOpt, TReq>} */ (
    /** @type {unknown} */ (Object.freeze(desc))
  )
}

/**
 * Concise, strongly-typed field builder helpers for {@link message} / {@link defineMessage}.
 */
export const f = Object.freeze({
  /**
   * @template {boolean} [TOpt=false]
   * @template {boolean} [TReq=false]
   * @param {number} no
   * @param {ScalarFieldOptions<'double', TOpt, TReq>} [options]
   */
  double: (no, options) => makeScalar('double', no, options),
  /**
   * @template {boolean} [TOpt=false]
   * @template {boolean} [TReq=false]
   * @param {number} no
   * @param {ScalarFieldOptions<'float', TOpt, TReq>} [options]
   */
  float: (no, options) => makeScalar('float', no, options),
  /**
   * @template {boolean} [TOpt=false]
   * @template {boolean} [TReq=false]
   * @param {number} no
   * @param {ScalarFieldOptions<'int32', TOpt, TReq>} [options]
   */
  int32: (no, options) => makeScalar('int32', no, options),
  /**
   * @template {boolean} [TOpt=false]
   * @template {boolean} [TReq=false]
   * @param {number} no
   * @param {ScalarFieldOptions<'int64', TOpt, TReq>} [options]
   */
  int64: (no, options) => makeScalar('int64', no, options),
  /**
   * @template {boolean} [TOpt=false]
   * @template {boolean} [TReq=false]
   * @param {number} no
   * @param {ScalarFieldOptions<'uint32', TOpt, TReq>} [options]
   */
  uint32: (no, options) => makeScalar('uint32', no, options),
  /**
   * @template {boolean} [TOpt=false]
   * @template {boolean} [TReq=false]
   * @param {number} no
   * @param {ScalarFieldOptions<'uint64', TOpt, TReq>} [options]
   */
  uint64: (no, options) => makeScalar('uint64', no, options),
  /**
   * @template {boolean} [TOpt=false]
   * @template {boolean} [TReq=false]
   * @param {number} no
   * @param {ScalarFieldOptions<'sint32', TOpt, TReq>} [options]
   */
  sint32: (no, options) => makeScalar('sint32', no, options),
  /**
   * @template {boolean} [TOpt=false]
   * @template {boolean} [TReq=false]
   * @param {number} no
   * @param {ScalarFieldOptions<'sint64', TOpt, TReq>} [options]
   */
  sint64: (no, options) => makeScalar('sint64', no, options),
  /**
   * @template {boolean} [TOpt=false]
   * @template {boolean} [TReq=false]
   * @param {number} no
   * @param {ScalarFieldOptions<'fixed32', TOpt, TReq>} [options]
   */
  fixed32: (no, options) => makeScalar('fixed32', no, options),
  /**
   * @template {boolean} [TOpt=false]
   * @template {boolean} [TReq=false]
   * @param {number} no
   * @param {ScalarFieldOptions<'fixed64', TOpt, TReq>} [options]
   */
  fixed64: (no, options) => makeScalar('fixed64', no, options),
  /**
   * @template {boolean} [TOpt=false]
   * @template {boolean} [TReq=false]
   * @param {number} no
   * @param {ScalarFieldOptions<'sfixed32', TOpt, TReq>} [options]
   */
  sfixed32: (no, options) => makeScalar('sfixed32', no, options),
  /**
   * @template {boolean} [TOpt=false]
   * @template {boolean} [TReq=false]
   * @param {number} no
   * @param {ScalarFieldOptions<'sfixed64', TOpt, TReq>} [options]
   */
  sfixed64: (no, options) => makeScalar('sfixed64', no, options),
  /**
   * @template {boolean} [TOpt=false]
   * @template {boolean} [TReq=false]
   * @param {number} no
   * @param {ScalarFieldOptions<'bool', TOpt, TReq>} [options]
   */
  bool: (no, options) => makeScalar('bool', no, options),
  /**
   * @template {boolean} [TOpt=false]
   * @template {boolean} [TReq=false]
   * @param {number} no
   * @param {ScalarFieldOptions<'string', TOpt, TReq>} [options]
   */
  string: (no, options) => makeScalar('string', no, options),
  /**
   * @template {boolean} [TOpt=false]
   * @template {boolean} [TReq=false]
   * @param {number} no
   * @param {ScalarFieldOptions<'bytes', TOpt, TReq>} [options]
   */
  bytes: (no, options) => makeScalar('bytes', no, options),
  /**
   * @template {boolean} [TOpt=false]
   * @template {boolean} [TReq=false]
   * @param {number} no
   * @param {ScalarFieldOptions<'enum', TOpt, TReq>} [options]
   */
  enum: (no, options) => makeScalar('enum', no, options),

  /**
   * Define a nested message field (accepts a `MessageCodec` or lazy thunk `() => Codec`).
   *
   * @template T
   * @template [TIn=Partial<T>]
   * @template {boolean} [TReq=false]
   * @template [TWithMaps=T]
   * @param {number} no
   * @param {MessageRef<T, TIn, TWithMaps>} msgRef
   * @param {MessageFieldOptions<TReq>} [options]
   * @returns {MessageFieldDescriptor<T, TIn, TReq, TWithMaps>}
   */
  message(no, msgRef, options) {
    /** @type {Record<string, unknown>} */
    const desc = { kind: 'message', no, type: 'message', message: msgRef }
    if (options?.required !== undefined) desc.required = options.required
    return /** @type {MessageFieldDescriptor<T, TIn, TReq, TWithMaps>} */ (
      /** @type {unknown} */ (Object.freeze(desc))
    )
  },

  /**
   * Define a repeated scalar or repeated nested message field.
   *
   * @type {RepeatedFieldBuilder}
   */
  repeated: /** @type {RepeatedFieldBuilder} */ (
    /**
     * @param {number} no
     * @param {ScalarTypeName | MessageRef<any, any>} element
     * @param {RepeatedFieldOptions} [options]
     */
    (no, element, options) => {
      if (typeof element === 'string') {
        /** @type {Record<string, unknown>} */
        const desc = {
          kind: 'repeated-scalar',
          no,
          type: element,
          repeated: true,
        }
        if (options?.packed !== undefined) desc.packed = options.packed
        return /** @type {any} */ (Object.freeze(desc))
      }
      return /** @type {any} */ (
        Object.freeze({
          kind: 'repeated-message',
          no,
          type: 'message',
          message: element,
          repeated: true,
        })
      )
    }
  ),

  /**
   * Define a `map<K, V>` field.
   *
   * @type {MapFieldBuilder}
   */
  map: /** @type {MapFieldBuilder} */ (
    /**
     * @param {number} no
     * @param {MapKeyTypeName} key
     * @param {ScalarTypeName | MessageRef<any, any>} value
     * @param {MapFieldOptions<boolean>} [options]
     */
    (no, key, value, options) => {
      if (typeof value === 'string') {
        /** @type {Record<string, unknown>} */
        const desc = { kind: 'map', no, type: 'map', key, value }
        if (options?.useMap !== undefined) desc.useMap = options.useMap
        return /** @type {any} */ (Object.freeze(desc))
      }
      /** @type {Record<string, unknown>} */
      const desc = {
        kind: 'map',
        no,
        type: 'map',
        key,
        value: 'message',
        message: value,
      }
      if (options?.useMap !== undefined) desc.useMap = options.useMap
      return /** @type {any} */ (Object.freeze(desc))
    }
  ),

  /**
   * Define a `oneof` discriminated union field group.
   *
   * @template {Record<string, OneofMemberDescriptor>} TFields
   * @param {TFields} fields
   * @returns {OneofFieldDescriptor<TFields>}
   */
  oneof(fields) {
    return Object.freeze({ kind: 'oneof', fields })
  },
})

/** Alias for {@link f} field builders. */
export const field = f
