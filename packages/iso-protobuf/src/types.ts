/**
 * Type definitions for `iso-protobuf`.
 *
 * @module
 */

/**
 * Valid Protocol Buffers wire types (0..5). Wire types 6 and 7 are invalid.
 */
export type WireTypeValue = 0 | 1 | 2 | 3 | 4 | 5

/**
 * Structured error codes thrown by {@link ProtobufError}.
 */
export type ProtobufErrorCode =
  | 'ERR_PROTOBUF_TRUNCATED'
  | 'ERR_PROTOBUF_VARINT_OVERFLOW'
  | 'ERR_PROTOBUF_INVALID_TAG'
  | 'ERR_PROTOBUF_INVALID_WIRE_TYPE'
  | 'ERR_PROTOBUF_INVALID_UTF8'
  | 'ERR_PROTOBUF_MAX_DEPTH'
  | 'ERR_PROTOBUF_MAX_BYTES'
  | 'ERR_PROTOBUF_MAX_FIELDS'
  | 'ERR_PROTOBUF_MAX_REPEATED'
  | 'ERR_PROTOBUF_UNKNOWN_FIELD'
  | 'ERR_PROTOBUF_INVALID_VALUE'
  | 'ERR_PROTOBUF_INVALID_SCHEMA'

/**
 * Result of reading a 32-bit unsigned varint from a buffer.
 */
export interface Varint32Result {
  readonly value: number
  readonly nextOffset: number
}

/**
 * Result of reading a 64-bit unsigned varint from a buffer.
 */
export interface Varint64Result {
  readonly value: bigint
  readonly nextOffset: number
}

/**
 * Options for stateless {@link skipField}.
 */
export interface SkipFieldOptions {
  /** Exclusive end offset in `bytes`. Defaults to `bytes.length`. */
  end?: number
  /** Maximum group nesting depth. Defaults to `64`. */
  maxDepth?: number
  /** Expected field number when skipping a `StartGroup` (wire type 3). */
  fieldNumber?: number
}

/**
 * Options for {@link ProtoReader}.
 */
export interface ProtoReaderOptions {
  /** Starting byte offset. Defaults to `0`. */
  offset?: number
  /** Exclusive end byte offset. Defaults to `bytes.length`. */
  end?: number
  /** Maximum message/group nesting depth. Defaults to `64`. */
  maxDepth?: number
  /** Maximum total bytes permitted for the input or any length-delimited slice. Defaults to `16 * 1024 * 1024` (16 MiB). */
  maxBytes?: number
  /** Maximum total fields decoded across the message tree. Defaults to `100_000`. */
  maxFields?: number
  /** Maximum elements in a repeated or map field. Defaults to `100_000`. */
  maxRepeatedLength?: number
  /** Copy `bytes` slices instead of returning zero-copy `subarray` views. Defaults to `false`. */
  copyBytes?: boolean
  /** Reject invalid UTF-8 sequences in `string` fields. Defaults to `true`. */
  rejectInvalidUtf8?: boolean
  /** Allow proto2 StartGroup/EndGroup wire types (3 & 4). Defaults to `true`. */
  allowGroups?: boolean
}

/**
 * Options for {@link ProtoWriter}.
 */
export interface ProtoWriterOptions {
  /** Initial buffer capacity in bytes. Defaults to `256`. */
  initialCapacity?: number
  /** Maximum output buffer size in bytes. Defaults to `Infinity`. */
  maxBytes?: number
}

/**
 * Supported Protobuf scalar field type names.
 */
export type ScalarTypeName =
  | 'double'
  | 'float'
  | 'int32'
  | 'int64'
  | 'uint32'
  | 'uint64'
  | 'sint32'
  | 'sint64'
  | 'fixed32'
  | 'fixed64'
  | 'sfixed32'
  | 'sfixed64'
  | 'bool'
  | 'string'
  | 'bytes'
  | 'enum'

/**
 * Scalar types valid as keys in a Protobuf `map<K, V>` field.
 */
export type MapKeyTypeName =
  | 'int32'
  | 'int64'
  | 'uint32'
  | 'uint64'
  | 'sint32'
  | 'sint64'
  | 'fixed32'
  | 'fixed64'
  | 'sfixed32'
  | 'sfixed64'
  | 'bool'
  | 'string'

/**
 * JavaScript runtime type corresponding to a Protobuf scalar type.
 */
export type ScalarJsType<T extends ScalarTypeName> = T extends
  | 'int64'
  | 'uint64'
  | 'sint64'
  | 'fixed64'
  | 'sfixed64'
  ? bigint
  : T extends 'bool'
    ? boolean
    : T extends 'string'
      ? string
      : T extends 'bytes'
        ? Uint8Array
        : number

/**
 * Protobuf schema syntax mode.
 */
export type ProtoSyntax = 'proto3' | 'proto2'

/**
 * Unknown field handling mode on decode.
 *
 * - `'skip'` — Validate wire structure and skip (default).
 * - `'preserve'` — Store raw unknown fields on the `[UNKNOWN_FIELDS]` symbol property.
 * - `'error'` — Throw `ProtobufError('ERR_PROTOBUF_UNKNOWN_FIELD')`.
 */
export type UnknownFieldMode = 'skip' | 'preserve' | 'error'

/**
 * Raw unknown field captured when `unknownFields: 'preserve'` is enabled.
 */
export interface UnknownField {
  readonly no: number
  readonly wireType: WireTypeValue
  readonly data: Uint8Array
}

/**
 * Options honored by {@link MessageCodec.decodeFrom}.
 */
export interface MessageDecodeFromOptions {
  /** Unknown field handling strategy. Defaults to `'skip'`. */
  unknownFields?: UnknownFieldMode
  /** Decode `map<K, V>` fields as JS `Map` instances instead of plain objects. Defaults to `false`. */
  useMaps?: boolean
}

/**
 * Options for decoding a declarative {@link MessageCodec}.
 */
export interface MessageDecodeOptions
  extends ProtoReaderOptions,
    MessageDecodeFromOptions {}

/**
 * Options honored by {@link MessageCodec.encodeTo}.
 */
export interface MessageEncodeToOptions {
  /** Maximum nesting depth allowed when encoding. Defaults to `64`. */
  maxDepth?: number
  /** Re-emit preserved `[UNKNOWN_FIELDS]` if present on the message object. Defaults to `true`. */
  preserveUnknownFields?: boolean
}

/**
 * Options for encoding a declarative {@link MessageCodec}.
 */
export interface MessageEncodeOptions extends MessageEncodeToOptions {
  /** Maximum output size in bytes. Defaults to `Infinity`. */
  maxBytes?: number
}

/**
 * Options for defining a scalar field.
 */
export interface ScalarFieldOptions<
  T extends ScalarTypeName = ScalarTypeName,
  TOpt extends boolean = false,
  TReq extends boolean = false,
> {
  /** Explicit field presence (proto3 `optional` or proto2 `optional`). */
  optional?: TOpt
  /** Proto2 `required` field (throws on encode/decode if missing). */
  required?: TReq
  /** Custom default value (primarily for proto2 fields). */
  default?: ScalarJsType<T>
}

/**
 * Options for defining a repeated field.
 */
export interface RepeatedFieldOptions {
  /**
   * Encode packable scalar elements using packed wire type 2.
   * Defaults to `true` in proto3 and `false` in proto2.
   */
  packed?: boolean
}

/**
 * Options for defining a nested message field.
 */
export interface MessageFieldOptions<TReq extends boolean = false> {
  /** Proto2 `required` nested message field. */
  required?: TReq
}

/**
 * Options for defining a `map<K, V>` field.
 */
export interface MapFieldOptions<TUseMap extends boolean = false> {
  /** Decode this map field as a JS `Map` instead of a plain object. */
  useMap?: TUseMap
}

/**
 * Reference to a nested {@link MessageCodec} or lazy thunk (for recursive schemas).
 */
export type MessageRef<
  T = Record<string, unknown>,
  TIn = Partial<T>,
  TWithMaps = T,
> = MessageCodec<T, TIn, TWithMaps> | (() => MessageCodec<T, TIn, TWithMaps>)

/**
 * Descriptor for a singular scalar field.
 */
export interface ScalarFieldDescriptor<
  T extends ScalarTypeName = ScalarTypeName,
  TOpt extends boolean = false,
  TReq extends boolean = false,
> {
  readonly kind?: 'scalar'
  readonly no: number
  readonly type: T
  readonly optional?: TOpt
  readonly required?: TReq
  readonly default?: ScalarJsType<T>
  readonly repeated?: false
}

/**
 * Descriptor for a singular nested message field.
 */
export interface MessageFieldDescriptor<
  T = Record<string, unknown>,
  TIn = Partial<T>,
  TReq extends boolean = false,
  TWithMaps = T,
> {
  readonly kind?: 'message'
  readonly no: number
  readonly type: 'message'
  readonly message: MessageRef<T, TIn, TWithMaps>
  readonly required?: TReq
  readonly repeated?: false
}

/**
 * Descriptor for a repeated scalar field.
 */
export interface RepeatedScalarFieldDescriptor<
  T extends ScalarTypeName = ScalarTypeName,
> {
  readonly kind?: 'repeated-scalar'
  readonly no: number
  readonly type: T
  readonly repeated: true
  readonly packed?: boolean
}

/**
 * Descriptor for a repeated nested message field.
 */
export interface RepeatedMessageFieldDescriptor<
  T = Record<string, unknown>,
  TIn = Partial<T>,
  TWithMaps = T,
> {
  readonly kind?: 'repeated-message'
  readonly no: number
  readonly type: 'message'
  readonly message: MessageRef<T, TIn, TWithMaps>
  readonly repeated: true
}

/**
 * Descriptor for a `map<K, V>` field with scalar value.
 */
export interface MapScalarFieldDescriptor<
  K extends MapKeyTypeName = MapKeyTypeName,
  V extends ScalarTypeName = ScalarTypeName,
  TUseMap extends boolean = false,
> {
  readonly kind?: 'map'
  readonly no: number
  readonly type: 'map'
  readonly key: K
  readonly value: V
  readonly useMap?: TUseMap
}

/**
 * Descriptor for a `map<K, V>` field with nested message value.
 */
export interface MapMessageFieldDescriptor<
  K extends MapKeyTypeName = MapKeyTypeName,
  T = Record<string, unknown>,
  TIn = Partial<T>,
  TUseMap extends boolean = false,
  TWithMaps = T,
> {
  readonly kind?: 'map'
  readonly no: number
  readonly type: 'map'
  readonly key: K
  readonly value: 'message'
  readonly message: MessageRef<T, TIn, TWithMaps>
  readonly useMap?: TUseMap
}

/**
 * Member field allowed inside a `oneof` group.
 */
export type OneofMemberDescriptor =
  | ScalarFieldDescriptor<ScalarTypeName, boolean, boolean>
  | MessageFieldDescriptor<never, never, boolean, never>
  // biome-ignore lint/suspicious/noExplicitAny: covariant message codec member
  | MessageFieldDescriptor<any, any, boolean, any>

/**
 * Descriptor for a `oneof` group.
 */
export interface OneofFieldDescriptor<
  TFields extends Record<string, OneofMemberDescriptor> = Record<
    string,
    OneofMemberDescriptor
  >,
> {
  readonly kind: 'oneof'
  readonly fields: TFields
}

/**
 * Overloaded builder signature for `f.repeated(...)`.
 */
export interface RepeatedFieldBuilder {
  <S extends ScalarTypeName>(
    no: number,
    element: S,
    options?: RepeatedFieldOptions
  ): RepeatedScalarFieldDescriptor<S>
  <T, TIn = Partial<T>, TWithMaps = T>(
    no: number,
    element: MessageRef<T, TIn, TWithMaps>
  ): RepeatedMessageFieldDescriptor<T, TIn, TWithMaps>
}

/**
 * Overloaded builder signature for `f.map(...)`.
 */
export interface MapFieldBuilder {
  <
    K extends MapKeyTypeName,
    V extends ScalarTypeName,
    const TUseMap extends boolean = false,
  >(
    no: number,
    key: K,
    value: V,
    options?: MapFieldOptions<TUseMap>
  ): MapScalarFieldDescriptor<K, V, TUseMap>
  <
    K extends MapKeyTypeName,
    T,
    TIn = Partial<T>,
    const TUseMap extends boolean = false,
    TWithMaps = T,
  >(
    no: number,
    key: K,
    value: MessageRef<T, TIn, TWithMaps>,
    options?: MapFieldOptions<TUseMap>
  ): MapMessageFieldDescriptor<K, T, TIn, TUseMap, TWithMaps>
}

/**
 * Strongly-typed scalar field builder function for a given scalar type.
 */
export type ScalarFieldBuilder<T extends ScalarTypeName> = <
  const TOpt extends boolean = false,
  const TReq extends boolean = false,
>(
  no: number,
  options?: ScalarFieldOptions<T, TOpt, TReq>
) => ScalarFieldDescriptor<T, TOpt, TReq>

/**
 * Concise, strongly-typed field builder namespace exported as `f` / `field`.
 */
export interface FieldBuilders {
  readonly double: ScalarFieldBuilder<'double'>
  readonly float: ScalarFieldBuilder<'float'>
  readonly int32: ScalarFieldBuilder<'int32'>
  readonly int64: ScalarFieldBuilder<'int64'>
  readonly uint32: ScalarFieldBuilder<'uint32'>
  readonly uint64: ScalarFieldBuilder<'uint64'>
  readonly sint32: ScalarFieldBuilder<'sint32'>
  readonly sint64: ScalarFieldBuilder<'sint64'>
  readonly fixed32: ScalarFieldBuilder<'fixed32'>
  readonly fixed64: ScalarFieldBuilder<'fixed64'>
  readonly sfixed32: ScalarFieldBuilder<'sfixed32'>
  readonly sfixed64: ScalarFieldBuilder<'sfixed64'>
  readonly bool: ScalarFieldBuilder<'bool'>
  readonly string: ScalarFieldBuilder<'string'>
  readonly bytes: ScalarFieldBuilder<'bytes'>
  readonly enum: ScalarFieldBuilder<'enum'>
  message<
    T,
    TIn = Partial<T>,
    const TReq extends boolean = false,
    TWithMaps = T,
  >(
    no: number,
    msgRef: MessageRef<T, TIn, TWithMaps>,
    options?: MessageFieldOptions<TReq>
  ): MessageFieldDescriptor<T, TIn, TReq, TWithMaps>
  readonly repeated: RepeatedFieldBuilder
  readonly map: MapFieldBuilder
  oneof<TFields extends Record<string, OneofMemberDescriptor>>(
    fields: TFields
  ): OneofFieldDescriptor<TFields>
}

/**
 * Any field descriptor accepted inside a message definition.
 */
export type FieldDescriptor =
  | ScalarFieldDescriptor<ScalarTypeName, boolean, boolean>
  // biome-ignore lint/suspicious/noExplicitAny: covariant message codec field
  | MessageFieldDescriptor<any, any, boolean, any>
  | RepeatedScalarFieldDescriptor<ScalarTypeName>
  // biome-ignore lint/suspicious/noExplicitAny: covariant repeated message field
  | RepeatedMessageFieldDescriptor<any, any, any>
  | MapScalarFieldDescriptor<MapKeyTypeName, ScalarTypeName, boolean>
  // biome-ignore lint/suspicious/noExplicitAny: covariant map message field
  | MapMessageFieldDescriptor<MapKeyTypeName, any, any, boolean, any>
  | OneofFieldDescriptor

/**
 * Map of property names to field descriptors passed to {@link message} / {@link defineMessage}.
 */
export type FieldsDefinition = Record<string, FieldDescriptor>

/**
 * Infer the decoded value type for a single oneof member.
 */
export type InferOneofMemberValue<D, TForceMaps extends boolean = false> =
  D extends MessageFieldDescriptor<infer T, unknown, boolean, infer TWithMaps>
    ? [TForceMaps] extends [true]
      ? TWithMaps
      : T
    : D extends ScalarFieldDescriptor<infer S, boolean, boolean>
      ? ScalarJsType<S>
      : never

/**
 * Infer the decoded discriminated union for a `oneof` descriptor.
 */
export type InferOneof<
  TFields extends Record<string, OneofMemberDescriptor>,
  TForceMaps extends boolean = false,
> =
  | {
      [K in keyof TFields & string]: {
        case: K
        value: InferOneofMemberValue<TFields[K], TForceMaps>
      }
    }[keyof TFields & string]
  | undefined

/**
 * Infer the decoded JS value type for a single field descriptor.
 */
export type InferField<
  D,
  TSyntax extends ProtoSyntax = 'proto3',
  TForceMaps extends boolean = false,
> =
  D extends OneofFieldDescriptor<infer OF>
    ? InferOneof<OF, TForceMaps>
    : D extends MapMessageFieldDescriptor<
          infer K,
          infer T,
          unknown,
          infer TUseMap,
          infer TWithMaps
        >
      ? [TForceMaps] extends [true]
        ? Map<ScalarJsType<K>, TWithMaps>
        : [TUseMap] extends [true]
          ? Map<ScalarJsType<K>, T>
          : Record<string, T>
      : D extends MapScalarFieldDescriptor<infer K, infer V, infer TUseMap>
        ? [TForceMaps] extends [true]
          ? Map<ScalarJsType<K>, ScalarJsType<V>>
          : [TUseMap] extends [true]
            ? Map<ScalarJsType<K>, ScalarJsType<V>>
            : Record<string, ScalarJsType<V>>
        : D extends RepeatedMessageFieldDescriptor<
              infer T,
              unknown,
              infer TWithMaps
            >
          ? [TForceMaps] extends [true]
            ? TWithMaps[]
            : T[]
          : D extends RepeatedScalarFieldDescriptor<infer S>
            ? ScalarJsType<S>[]
            : D extends MessageFieldDescriptor<
                  infer T,
                  unknown,
                  infer TReq,
                  infer TWithMaps
                >
              ? [TReq] extends [true]
                ? [TForceMaps] extends [true]
                  ? TWithMaps
                  : T
                : ([TForceMaps] extends [true] ? TWithMaps : T) | undefined
              : D extends ScalarFieldDescriptor<infer S, infer TOpt, infer TReq>
                ? [TOpt] extends [true]
                  ? ScalarJsType<S> | undefined
                  : TSyntax extends 'proto2'
                    ? [TReq] extends [true]
                      ? ScalarJsType<S>
                      : ScalarJsType<S> | undefined
                    : ScalarJsType<S>
                : unknown

/**
 * Infer the decoded message type from a fields definition.
 */
export type InferMessage<
  TFields extends FieldsDefinition,
  TSyntax extends ProtoSyntax = 'proto3',
  TForceMaps extends boolean = false,
> = {
  [K in keyof TFields]: InferField<TFields[K], TSyntax, TForceMaps>
}

/**
 * Infer the input type accepted by `encode()` / `create()` for a single field.
 */
export type InferFieldInput<D> =
  D extends OneofFieldDescriptor<infer OF>
    ?
        | {
            [K in keyof OF & string]: {
              case: K
              value: OF[K] extends MessageFieldDescriptor<
                unknown,
                infer TIn,
                boolean,
                unknown
              >
                ? TIn
                : InferOneofMemberValue<OF[K]>
            }
          }[keyof OF & string]
        | undefined
    : D extends MapMessageFieldDescriptor<
          infer K,
          unknown,
          infer TIn,
          boolean,
          unknown
        >
      ? Record<string, TIn> | Map<ScalarJsType<K>, TIn>
      : D extends MapScalarFieldDescriptor<infer K, infer V, boolean>
        ?
            | Record<string, ScalarJsType<V>>
            | Map<ScalarJsType<K>, ScalarJsType<V>>
        : D extends RepeatedMessageFieldDescriptor<unknown, infer TIn, unknown>
          ? readonly TIn[]
          : D extends RepeatedScalarFieldDescriptor<infer S>
            ? readonly ScalarJsType<S>[]
            : D extends MessageFieldDescriptor<
                  unknown,
                  infer TIn,
                  boolean,
                  unknown
                >
              ? TIn | undefined
              : D extends ScalarFieldDescriptor<infer S, boolean, boolean>
                ? ScalarJsType<S> | undefined
                : unknown

/**
 * Infer the partial input object accepted by `encode()` and `create()`.
 */
export type InferMessageInput<TFields extends FieldsDefinition> = {
  [K in keyof TFields]?: InferFieldInput<TFields[K]>
}

/**
 * Options passed to {@link message} / {@link defineMessage}.
 */
export interface MessageSchemaOptions<TSyntax extends ProtoSyntax = 'proto3'> {
  /** Protobuf syntax version. Defaults to `'proto3'`. */
  syntax?: TSyntax
  /** Optional message name for diagnostics. */
  name?: string
}

/**
 * Result of decoding a single length-delimited message.
 */
export interface DelimitedDecodeResult<T> {
  readonly value: T
  readonly bytesRead: number
}

/**
 * Compiled declarative Protocol Buffers message codec.
 */
export interface MessageCodec<
  T = Record<string, unknown>,
  TIn = Partial<T>,
  TWithMaps = T,
> {
  readonly name: string | undefined
  readonly syntax: ProtoSyntax
  readonly fields: readonly CompiledFieldInfo[]
  /** Encode `value` into a freshly allocated `Uint8Array`. */
  encode(value: TIn, options?: MessageEncodeOptions): Uint8Array
  /** Encode `value` directly into an existing {@link ProtoWriter}. */
  encodeTo(
    value: TIn,
    writer: ProtoWriterLike,
    options?: MessageEncodeToOptions
  ): void
  /** Decode a `Uint8Array` into a typed message object with `Map` instances for all `map<K, V>` fields. */
  decode(
    bytes: Uint8Array,
    options: MessageDecodeOptions & { useMaps: true }
  ): TWithMaps
  /** Decode a `Uint8Array` into a typed message object. */
  decode(bytes: Uint8Array, options?: MessageDecodeOptions): T
  /** Decode directly from an existing {@link ProtoReader} with `Map` instances for all `map<K, V>` fields. */
  decodeFrom(
    reader: ProtoReaderLike,
    options: MessageDecodeFromOptions & { useMaps: true }
  ): TWithMaps
  /** Decode directly from an existing {@link ProtoReader}. */
  decodeFrom(reader: ProtoReaderLike, options?: MessageDecodeFromOptions): T
  /** Create a message object populated with schema defaults and optional overrides. */
  create(partial?: TIn): T
  /** Encode `value` with a leading varint byte-length prefix. */
  encodeDelimited(value: TIn, options?: MessageEncodeOptions): Uint8Array
  /** Decode a single varint-length-prefixed message with `Map` instances for all `map<K, V>` fields. */
  decodeDelimited(
    bytes: Uint8Array,
    options: MessageDecodeOptions & { useMaps: true }
  ): DelimitedDecodeResult<TWithMaps>
  /** Decode a single varint-length-prefixed message from `bytes`. */
  decodeDelimited(
    bytes: Uint8Array,
    options?: MessageDecodeOptions
  ): DelimitedDecodeResult<T>
}

/**
 * Read-only metadata about a compiled field in a {@link MessageCodec}.
 */
export interface CompiledFieldInfo {
  readonly name: string
  readonly no: number
  readonly type: string
  readonly repeated: boolean
  readonly packed: boolean
  readonly optional: boolean
  readonly required: boolean
  readonly oneof: string | undefined
}

/**
 * Structural interface for {@link ProtoReader} used in {@link MessageCodec.decodeFrom}.
 */
export interface ProtoReaderLike {
  readonly buf: Uint8Array
  pos: number
  end: number
  readonly done: boolean
  readonly remaining: number
  depth: number
  readTag(): number
  bytes(): Uint8Array
  skip(wireType: number, fieldNumber?: number): void
  skipRaw(wireType: number, fieldNumber?: number): Uint8Array
}

/**
 * Structural interface for {@link ProtoWriter} used in {@link MessageCodec.encodeTo}.
 */
export interface ProtoWriterLike {
  readonly length: number
  tag(fieldNumber: number, wireType: WireTypeValue): this
  finish(): Uint8Array
}

/**
 * Options for {@link DelimitedScanner}, {@link readDelimited}, and {@link readDelimitedSync}.
 */
export interface DelimitedScannerOptions {
  /** Maximum byte length of a single frame payload. Defaults to `16 * 1024 * 1024` (16 MiB). */
  maxFrameBytes?: number
  /** Maximum cumulative stream bytes across all frames. Defaults to `Infinity`. */
  maxBytes?: number
  /** Maximum number of frames yielded. Defaults to `Infinity`. */
  maxFrames?: number
  /** Validate Protobuf wire structure of each frame with O(depth) memory. Defaults to `false`. */
  validateWire?: boolean
  /** Maximum nesting depth (for groups/validation) when `validateWire` is `true`. Defaults to `64`. */
  maxDepth?: number
  /** Maximum fields per frame when `validateWire` is `true`. Defaults to `100_000`. */
  maxFields?: number
  /** Always copy returned frame bytes instead of returning zero-copy views into chunks. Defaults to `false`. */
  copyFrames?: boolean
}

/**
 * Result of {@link scanFrameBoundary} when a complete frame is available.
 */
export interface FrameBoundary {
  /** Start offset of the frame payload (immediately after the length varint). */
  readonly offset: number
  /** Byte length of the frame payload. */
  readonly length: number
  /** Offset immediately after the frame payload (`offset + length`). */
  readonly nextOffset: number
}
