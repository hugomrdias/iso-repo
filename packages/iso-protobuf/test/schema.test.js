import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  defineMessage,
  f,
  message,
  ProtobufError,
  ProtoReader,
  ProtoWriter,
  UNKNOWN_FIELDS,
  WireType,
} from '../src/index.js'

/**
 * @param {Uint8Array} bytes
 * @returns {string}
 */
function toHex(bytes) {
  let out = ''
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0')
  }
  return out
}

describe('Declarative message() / defineMessage() schema runtime', () => {
  it('matches official Protocol Buffers Encoding Guide wire vectors byte-for-byte', () => {
    const Test1 = message({ a: f.int32(1) })
    const b1 = Test1.encode({ a: 150 })
    assert.equal(toHex(b1), '089601')
    assert.deepEqual(Test1.decode(b1), { a: 150 })

    const Test2 = message({ b: f.string(2) })
    const b2 = Test2.encode({ b: 'testing' })
    assert.equal(toHex(b2), '120774657374696e67')
    assert.deepEqual(Test2.decode(b2), { b: 'testing' })

    const Test3 = message({ c: f.message(3, Test1) })
    const b3 = Test3.encode({ c: { a: 150 } })
    assert.equal(toHex(b3), '1a03089601')
    assert.deepEqual(Test3.decode(b3), { c: { a: 150 } })

    const Test4 = message({ d: f.repeated(4, 'int32') })
    const b4 = Test4.encode({ d: [3, 270, 86942] })
    assert.equal(toHex(b4), '2206038e029ea705')
    assert.deepEqual(Test4.decode(b4), { d: [3, 270, 86942] })
  })

  it('supports plain descriptor objects with defineMessage() as well as f.* builders', () => {
    const Item = defineMessage(
      {
        id: { no: 1, type: 'uint64' },
        label: { no: 2, type: 'string' },
        tags: { no: 3, type: 'string', repeated: true },
        counts: { no: 4, type: 'int32', repeated: true, packed: true },
      },
      { name: 'Item' }
    )
    assert.equal(Item.name, 'Item')
    assert.equal(Item.syntax, 'proto3')

    const encoded = Item.encode({
      id: 42n,
      label: 'widget',
      tags: ['a', 'b'],
      counts: [1, -2, 3],
    })
    assert.deepEqual(Item.decode(encoded), {
      id: 42n,
      label: 'widget',
      tags: ['a', 'b'],
      counts: [1, -2, 3],
    })
  })

  it('enforces proto3 implicit defaults, -0 preservation, and explicit optional presence', () => {
    const Msg = message({
      count: f.int32(1),
      ratio: f.double(2),
      flag: f.bool(3),
      text: f.string(4),
      raw: f.bytes(5),
      optCount: f.int32(6, { optional: true }),
      optText: f.string(7, { optional: true }),
      optFlag: f.bool(8, { optional: true }),
      optRaw: f.bytes(9, { optional: true }),
      status: f.enum(10),
    })

    // All proto3 defaults encode to 0 bytes
    const emptyBytes = Msg.encode({
      count: 0,
      ratio: 0,
      flag: false,
      text: '',
      raw: new Uint8Array(0),
      status: 0,
    })
    assert.equal(emptyBytes.length, 0)

    const emptyDecoded = Msg.decode(emptyBytes)
    assert.equal(emptyDecoded.count, 0)
    assert.equal(emptyDecoded.ratio, 0)
    assert.equal(emptyDecoded.flag, false)
    assert.equal(emptyDecoded.text, '')
    assert.equal(emptyDecoded.raw.length, 0)
    assert.equal(emptyDecoded.optCount, undefined)
    assert.equal(emptyDecoded.optText, undefined)
    assert.equal(emptyDecoded.optFlag, undefined)
    assert.equal(emptyDecoded.optRaw, undefined)
    assert.equal(emptyDecoded.status, 0)

    // -0.0 in double and explicit optional zero values MUST be encoded on wire
    const explicitBytes = Msg.encode({
      ratio: -0,
      optCount: 0,
      optText: '',
      optFlag: false,
      optRaw: new Uint8Array(0),
      status: -1,
    })
    assert.ok(explicitBytes.length > 0)
    const decoded = Msg.decode(explicitBytes)
    assert.ok(Object.is(decoded.ratio, -0))
    assert.equal(decoded.optCount, 0)
    assert.equal(decoded.optText, '')
    assert.equal(decoded.optFlag, false)
    assert.equal(decoded.optRaw?.length, 0)
    assert.equal(decoded.status, -1)
  })

  it('supports proto2 defaults, explicit presence, required fields, and unpacked repeated defaults', () => {
    const Legacy = message(
      {
        id: f.uint32(1, { required: true }),
        retries: f.int32(2, { default: 3 }),
        label: f.string(3, { default: 'default-label' }),
        note: f.string(4),
        nums: f.repeated(5, 'int32'),
      },
      { syntax: 'proto2' }
    )

    // Missing required field throws on encode and decode
    assert.throws(
      () => Legacy.encode({ retries: 5 }),
      (err) =>
        err instanceof ProtobufError &&
        err.code === 'ERR_PROTOBUF_INVALID_VALUE'
    )
    assert.throws(
      () => Legacy.decode(new Uint8Array(0)),
      (err) =>
        err instanceof ProtobufError &&
        err.code === 'ERR_PROTOBUF_INVALID_VALUE'
    )

    // Decoded defaults for omitted proto2 fields
    const onlyId = Legacy.encode({ id: 7 })
    assert.deepEqual(Legacy.decode(onlyId), {
      id: 7,
      retries: 3,
      label: 'default-label',
      note: undefined,
      nums: [],
    })

    // Proto2 repeated is unpacked by default (multiple tags of wire type 0)
    const withNums = Legacy.encode({ id: 7, nums: [1, 2, 3] })
    assert.equal(toHex(withNums), '0807280128022803')
    assert.equal(Legacy.decode(withNums).nums.join(','), '1,2,3')
  })

  it('accepts BOTH packed and unpacked repeated encodings on decode (even mixed)', () => {
    const PackedMsg = message({
      nums: f.repeated(1, 'int32', { packed: true }),
    })
    const UnpackedMsg = message({
      nums: f.repeated(1, 'int32', { packed: false }),
    })

    const packedBytes = PackedMsg.encode({ nums: [10, -20, 30] })
    const unpackedBytes = UnpackedMsg.encode({ nums: [10, -20, 30] })
    assert.notDeepEqual(packedBytes, unpackedBytes)

    // Cross-decode
    assert.deepEqual(PackedMsg.decode(unpackedBytes), { nums: [10, -20, 30] })
    assert.deepEqual(UnpackedMsg.decode(packedBytes), { nums: [10, -20, 30] })

    // Mixed packed + unpacked in the same message
    const mixed = new Uint8Array(packedBytes.length + unpackedBytes.length)
    mixed.set(packedBytes, 0)
    mixed.set(unpackedBytes, packedBytes.length)
    assert.deepEqual(PackedMsg.decode(mixed), {
      nums: [10, -20, 30, 10, -20, 30],
    })
  })

  it('merges repeated occurrences of singular nested messages per protobuf spec', () => {
    const Child = message({
      a: f.int32(1),
      b: f.string(2),
      items: f.repeated(3, 'uint32'),
    })
    const Parent = message({
      child: f.message(1, Child),
    })

    const part1 = Parent.encode({ child: { a: 10, items: [1, 2] } })
    const part2 = Parent.encode({ child: { b: 'merged', items: [3] } })
    const combined = new Uint8Array(part1.length + part2.length)
    combined.set(part1, 0)
    combined.set(part2, part1.length)

    assert.deepEqual(Parent.decode(combined), {
      child: { a: 10, b: 'merged', items: [1, 2, 3] },
    })
  })

  it('supports self-recursive messages via lazy thunks', () => {
    /** @type {import('../src/types.js').MessageCodec<any, any>} */
    const TreeNode = message({
      label: f.string(1),
      children: f.repeated(2, () => TreeNode),
      next: f.message(3, () => TreeNode),
    })

    const tree = {
      label: 'root',
      children: [
        { label: 'left', children: [], next: undefined },
        {
          label: 'right',
          children: [{ label: 'leaf', children: [], next: undefined }],
          next: undefined,
        },
      ],
      next: { label: 'sibling', children: [], next: undefined },
    }
    const bytes = TreeNode.encode(tree)
    assert.deepEqual(TreeNode.decode(bytes), tree)
  })

  it('handles oneof discriminated unions with explicit presence, last-wins, and message merging', () => {
    const Payload = message({
      a: f.int32(1),
      b: f.string(2),
    })
    const Event = message({
      id: f.uint32(1),
      body: f.oneof({
        text: f.string(2),
        code: f.int32(3),
        payload: f.message(4, Payload),
      }),
    })

    // Unset oneof
    assert.deepEqual(Event.decode(Event.encode({ id: 1 })), {
      id: 1,
      body: undefined,
    })

    // Explicit presence of default value inside oneof (empty string / 0 MUST round-trip!)
    const emptyTextBytes = Event.encode({
      id: 2,
      body: { case: 'text', value: '' },
    })
    assert.deepEqual(Event.decode(emptyTextBytes), {
      id: 2,
      body: { case: 'text', value: '' },
    })

    const zeroCodeBytes = Event.encode({
      id: 3,
      body: { case: 'code', value: 0 },
    })
    assert.deepEqual(Event.decode(zeroCodeBytes), {
      id: 3,
      body: { case: 'code', value: 0 },
    })

    // Switching oneof cases on wire: last one wins
    const w = new ProtoWriter()
    w.tag(1, WireType.Varint).uint32(4)
    w.tag(2, WireType.Bytes).string('first')
    w.tag(3, WireType.Varint).int32(99)
    assert.deepEqual(Event.decode(w.finish()), {
      id: 4,
      body: { case: 'code', value: 99 },
    })

    // Consecutive same message case inside oneof merges
    const p1 = Event.encode({ body: { case: 'payload', value: { a: 5 } } })
    const p2 = Event.encode({
      body: { case: 'payload', value: { b: 'ok' } },
    })
    const merged = new Uint8Array(p1.length + p2.length)
    merged.set(p1, 0)
    merged.set(p2, p1.length)
    assert.deepEqual(Event.decode(merged), {
      id: 0,
      body: { case: 'payload', value: { a: 5, b: 'ok' } },
    })
  })

  it('handles map<K, V> with scalar/message values, plain objects and JS Maps, and wire edge cases', () => {
    const Val = message({ score: f.int32(1) })
    const Bag = message({
      labels: f.map(1, 'string', 'string'),
      counts: f.map(2, 'int64', 'uint32'),
      flags: f.map(3, 'bool', 'sint32'),
      nodes: f.map(4, 'string', Val),
    })

    const encoded = Bag.encode({
      labels: { env: 'prod', empty: '' },
      counts: new Map([
        [-10n, 5],
        [9007199254740993n, 99],
      ]),
      flags: { true: -7, false: 42 },
      nodes: { a: { score: 10 }, empty: {} },
    })

    const decoded = Bag.decode(encoded)
    assert.deepEqual(decoded.labels, { env: 'prod', empty: '' })
    assert.deepEqual(decoded.counts, { '-10': 5, '9007199254740993': 99 })
    assert.deepEqual(decoded.flags, { true: -7, false: 42 })
    assert.deepEqual(decoded.nodes, { a: { score: 10 }, empty: { score: 0 } })

    // Decode as native JS Map with typed keys
    const asMaps = Bag.decode(encoded, { useMaps: true })
    assert.ok(asMaps.counts instanceof Map)
    assert.equal(/** @type {any} */ (asMaps.counts).get(9007199254740993n), 99)
    assert.equal(/** @type {any} */ (asMaps.flags).get(true), -7)

    // Wire edge cases: value-before-key, omitted key/value defaults, duplicate key last-wins
    const w = new ProtoWriter()
    // Entry 1: value before key
    w.tag(1, WireType.Bytes)
    let tok = w.beginBytes()
    w.tag(2, WireType.Bytes).string('v1')
    w.tag(1, WireType.Bytes).string('k1')
    w.endBytes(tok)
    // Entry 2: omitted key (defaults to "") and omitted value (defaults to "")
    w.tag(1, WireType.Bytes)
    tok = w.beginBytes()
    w.endBytes(tok)
    // Entry 3: duplicate key k1 -> overwrites v1 with v2
    w.tag(1, WireType.Bytes)
    tok = w.beginBytes()
    w.tag(1, WireType.Bytes).string('k1')
    w.tag(2, WireType.Bytes).string('v2')
    w.endBytes(tok)

    const edgeDecoded = Bag.decode(w.finish())
    assert.deepEqual(edgeDecoded.labels, { k1: 'v2', '': '' })
  })

  it('supports unknown-field modes: skip, error, and lossless preserve', () => {
    const V1 = message({ a: f.int32(1) })
    const V2 = message({
      a: f.int32(1),
      b: f.string(2),
      c: f.fixed64(3),
      d: f.fixed32(4),
      sparse: f.uint32(500_000),
    })

    const v2Bytes = V2.encode({
      a: 7,
      b: 'extra',
      c: 0x0102_0304_0506_0708n,
      d: 0x1122_3344,
      sparse: 999,
    })

    // Default: skip
    assert.deepEqual(V1.decode(v2Bytes), { a: 7 })

    // Strict: error
    assert.throws(
      () => V1.decode(v2Bytes, { unknownFields: 'error' }),
      (err) =>
        err instanceof ProtobufError &&
        err.code === 'ERR_PROTOBUF_UNKNOWN_FIELD'
    )

    // Preserve + lossless round-trip
    const preserved = V1.decode(v2Bytes, { unknownFields: 'preserve' })
    assert.deepEqual(preserved, { a: 7 })
    assert.equal(Object.keys(preserved).includes('b'), false)
    const unknowns = /** @type {any} */ (preserved)[UNKNOWN_FIELDS]
    assert.equal(unknowns.length, 4)

    const reencoded = V1.encode(preserved)
    assert.deepEqual(V2.decode(reencoded), {
      a: 7,
      b: 'extra',
      c: 0x0102_0304_0506_0708n,
      d: 0x1122_3344,
      sparse: 999,
    })

    // Opt-out of re-emitting preserved unknown fields
    const stripped = V1.encode(preserved, { preserveUnknownFields: false })
    assert.deepEqual(V2.decode(stripped), {
      a: 7,
      b: '',
      c: 0n,
      d: 0,
      sparse: 0,
    })
  })

  it('supports encodeDelimited, decodeDelimited, and create() with nested defaults', () => {
    const Inner = message({
      x: f.int32(1),
      label: f.string(2),
    })
    const Msg = message({
      name: f.string(1),
      nums: f.repeated(2, 'uint32'),
      child: f.message(3, Inner),
      children: f.repeated(4, Inner),
      byKey: f.map(5, 'string', Inner),
      choice: f.oneof({
        inner: f.message(6, Inner),
        code: f.int32(7),
      }),
    })
    assert.deepEqual(Msg.create(), {
      name: '',
      nums: [],
      child: undefined,
      children: [],
      byKey: {},
      choice: undefined,
    })
    assert.deepEqual(
      Msg.create({
        name: 'hi',
        child: { x: 5 },
        children: [{ label: 'a' }],
        byKey: { k: { x: 9 } },
        choice: { case: 'inner', value: { x: 3 } },
      }),
      {
        name: 'hi',
        nums: [],
        child: { x: 5, label: '' },
        children: [{ x: 0, label: 'a' }],
        byKey: { k: { x: 9, label: '' } },
        choice: { case: 'inner', value: { x: 3, label: '' } },
      }
    )

    const d = Msg.encodeDelimited({ name: 'framed', nums: [1, 2, 3] })
    const res = Msg.decodeDelimited(d)
    assert.equal(res.value.name, 'framed')
    assert.deepEqual(res.value.nums, [1, 2, 3])
    assert.equal(res.bytesRead, d.length)
  })

  it('defers proto2 required field validation until merged submessages finish', () => {
    const ReqChild = message(
      {
        a: f.int32(1, { required: true }),
        b: f.string(2, { required: true }),
      },
      { syntax: 'proto2' }
    )
    const Outer = message(
      {
        child: f.message(1, ReqChild, { required: true }),
      },
      { syntax: 'proto2' }
    )

    // Wire encoding where `child` is split across two submessage occurrences:
    // first carries only `a`, second carries only `b`.
    const w = new ProtoWriter()
    w.tag(1, WireType.Bytes)
    let tok = w.beginBytes()
    w.tag(1, WireType.Varint).int32(42)
    w.endBytes(tok)
    w.tag(1, WireType.Bytes)
    tok = w.beginBytes()
    w.tag(2, WireType.Bytes).string('hello')
    w.endBytes(tok)

    assert.deepEqual(Outer.decode(w.finish()), {
      child: { a: 42, b: 'hello' },
    })

    // Missing `b` across all occurrences still fails
    const wBad = new ProtoWriter()
    wBad.tag(1, WireType.Bytes)
    tok = wBad.beginBytes()
    wBad.tag(1, WireType.Varint).int32(42)
    wBad.endBytes(tok)
    assert.throws(
      () => Outer.decode(wBad.finish()),
      (err) =>
        err instanceof ProtobufError &&
        err.code === 'ERR_PROTOBUF_INVALID_VALUE'
    )
  })

  it('infers Map<K, V> for useMap: true and propagates useMaps to omitted map entry messages', () => {
    const Inner = message({
      tags: f.map(1, 'string', 'string'),
    })
    const Container = message({
      typedMap: f.map(1, 'uint64', 'string', { useMap: true }),
      nestedMap: f.map(2, 'string', Inner),
    })

    const encoded = Container.encode({
      typedMap: new Map([[42n, 'answer']]),
    })
    const decoded = Container.decode(encoded)
    // Compile-time check: decoded.typedMap is inferred as Map<bigint, string>
    assert.ok(decoded.typedMap instanceof Map)
    assert.equal(decoded.typedMap.get(42n), 'answer')

    // Map entry with omitted message value (field 2 absent) propagates useMaps: true
    const w = new ProtoWriter()
    w.tag(2, WireType.Bytes)
    const tok = w.beginBytes()
    w.tag(1, WireType.Bytes).string('empty-val')
    w.endBytes(tok)

    // Compile-time check: decode({ useMaps: true }) infers Map<K, V> recursively without casts
    const withUseMaps = Container.decode(w.finish(), { useMaps: true })
    assert.ok(withUseMaps.nestedMap instanceof Map)
    const entryVal = withUseMaps.nestedMap.get('empty-val')
    assert.ok(entryVal !== undefined)
    assert.ok(entryVal.tags instanceof Map)

    // create() converts plain-object overrides on useMap: true fields into typed Map<K, V>
    const created = Container.create({
      typedMap: { 99: 'ninety-nine' },
      nestedMap: new Map([['k', { tags: { a: '1' } }]]),
    })
    assert.ok(created.typedMap instanceof Map)
    assert.equal(created.typedMap.get(99n), 'ninety-nine')
    assert.deepEqual(created.nestedMap, { k: { tags: { a: '1' } } })

    // encodeTo / decodeFrom honor narrowed options and infer Map<K, V> when useMaps: true
    const wOut = new ProtoWriter()
    Container.encodeTo(
      {
        typedMap: new Map([[7n, 'seven']]),
        nestedMap: { x: { tags: { b: '2' } } },
      },
      wOut,
      {
        maxDepth: 8,
        preserveUnknownFields: false,
      }
    )
    const rIn = new ProtoReader(wOut.finish())
    const fromReader = Container.decodeFrom(rIn, {
      unknownFields: 'error',
      useMaps: true,
    })
    assert.equal(fromReader.typedMap.get(7n), 'seven')
    assert.equal(fromReader.nestedMap.get('x')?.tags.get('b'), '2')

    const delim = Container.encodeDelimited({
      nestedMap: { y: { tags: { c: '3' } } },
    })
    const fromDelim = Container.decodeDelimited(delim, { useMaps: true })
    assert.equal(fromDelim.value.nestedMap.get('y')?.tags.get('c'), '3')
  })

  it('enforces proto2 required fields on omitted map values and ignores overwritten/replaced messages', () => {
    const ReqVal = message(
      {
        id: f.uint32(1, { required: true }),
      },
      { syntax: 'proto2' }
    )
    const WithReqMap = message({
      items: f.map(1, 'string', ReqVal),
      choice: f.oneof({
        req: f.message(2, ReqVal),
        text: f.string(3),
      }),
    })

    // 1. Map entry with omitted message value (0a 00) fails required check
    assert.throws(
      () => WithReqMap.decode(new Uint8Array([0x0a, 0x00])),
      (err) =>
        err instanceof ProtobufError &&
        err.code === 'ERR_PROTOBUF_INVALID_VALUE'
    )

    // 2. Overwriting a map entry whose earlier occurrence lacked `id` succeeds
    const wMap = new ProtoWriter()
    wMap.tag(1, WireType.Bytes)
    let tok = wMap.beginBytes()
    wMap.tag(1, WireType.Bytes).string('k')
    wMap.endBytes(tok)
    wMap.tag(1, WireType.Bytes)
    tok = wMap.beginBytes()
    wMap.tag(1, WireType.Bytes).string('k')
    wMap.tag(2, WireType.Bytes)
    const vTok = wMap.beginBytes()
    wMap.tag(1, WireType.Varint).uint32(7)
    wMap.endBytes(vTok)
    wMap.endBytes(tok)

    const mapWire = wMap.finish()
    assert.deepEqual(WithReqMap.decode(mapWire).items, { k: { id: 7 } })
    assert.equal(
      WithReqMap.decode(mapWire, { useMaps: true }).items.get('k')?.id,
      7
    )

    // 3. Replacing a oneof message missing `id` with a later oneof case succeeds
    const wOneof = new ProtoWriter()
    wOneof.tag(2, WireType.Bytes).bytes(new Uint8Array(0))
    wOneof.tag(3, WireType.Bytes).string('replaced')
    assert.deepEqual(WithReqMap.decode(wOneof.finish()).choice, {
      case: 'text',
      value: 'replaced',
    })
  })

  it('preserves explicit zero on custom-default fields, clones custom bytes defaults, and respects exact maxDepth on decodeDelimited', () => {
    const initBytes = new Uint8Array([1, 2, 3])
    const Custom = message({
      x: f.int32(1, { default: 5 }),
      raw: f.bytes(2, { default: initBytes }),
    })

    // Mutating the original default array does not affect the compiled schema
    initBytes[0] = 99

    // Omitted fields take custom defaults
    const d1 = Custom.decode(new Uint8Array(0))
    assert.equal(d1.x, 5)
    assert.deepEqual(d1.raw, new Uint8Array([1, 2, 3]))

    // Mutating one decoded message's default bytes does not affect future decodes
    d1.raw[0] = 77
    const d2 = Custom.decode(new Uint8Array(0))
    assert.deepEqual(d2.raw, new Uint8Array([1, 2, 3]))

    // Explicit 0 on a field with custom default 5 is preserved on wire
    const zeroEncoded = Custom.encode({ x: 0 })
    assert.ok(zeroEncoded.length > 0)
    assert.equal(Custom.decode(zeroEncoded).x, 0)

    // encodeDelimited / decodeDelimited succeeds at exact maxDepth (outer frame does not consume a depth level)
    /** @type {import('../src/types.js').MessageCodec<any, any>} */
    const Box = message({ inner: f.message(1, () => Box) })
    let nested = {}
    for (let i = 0; i < 4; i++) nested = { inner: nested }
    const delim = Box.encodeDelimited(nested, { maxDepth: 4 })
    assert.ok(Box.decodeDelimited(delim, { maxDepth: 4 }).value.inner)
    assert.throws(
      () => Box.decodeDelimited(delim, { maxDepth: 3 }),
      (err) =>
        err instanceof ProtobufError && err.code === 'ERR_PROTOBUF_MAX_DEPTH'
    )

    // Large encode (>64 KiB) succeeds cleanly and exercises scratch buffer release
    const Blob = message({ data: f.bytes(1) })
    const big = new Uint8Array(100_000).fill(0x55)
    assert.deepEqual(Blob.decode(Blob.encode({ data: big })).data, big)
  })

  it('rejects empty, whitespace, and non-decimal integer map keys', () => {
    const M32 = message({ m: f.map(1, 'int32', 'string') })
    const M64 = message({ m: f.map(1, 'int64', 'string') })

    for (const bad of ['', '   ', ' 1', '1 ', '+1', '0x10', '1e2', '1.5']) {
      assert.throws(
        () => M32.encode({ m: { [bad]: 'v' } }),
        (err) =>
          err instanceof ProtobufError &&
          err.code === 'ERR_PROTOBUF_INVALID_VALUE'
      )
      assert.throws(
        () => M64.encode({ m: { [bad]: 'v' } }),
        (err) =>
          err instanceof ProtobufError &&
          err.code === 'ERR_PROTOBUF_INVALID_VALUE'
      )
    }

    assert.deepEqual(M32.decode(M32.encode({ m: { '-1': 'a', 0: 'b' } })).m, {
      '-1': 'a',
      0: 'b',
    })
    assert.deepEqual(M64.decode(M64.encode({ m: { '-1': 'a', 0: 'b' } })).m, {
      '-1': 'a',
      0: 'b',
    })
  })

  it('rejects invalid schema definitions', () => {
    assert.throws(
      () => message({ a: f.int32(0) }),
      (err) =>
        err instanceof ProtobufError &&
        err.code === 'ERR_PROTOBUF_INVALID_SCHEMA'
    )
    assert.throws(
      () => message({ a: f.int32(1), b: f.string(1) }),
      (err) =>
        err instanceof ProtobufError &&
        err.code === 'ERR_PROTOBUF_INVALID_SCHEMA'
    )
    assert.throws(
      () => message({ a: f.repeated(1, 'string', { packed: true }) }),
      (err) =>
        err instanceof ProtobufError &&
        err.code === 'ERR_PROTOBUF_INVALID_SCHEMA'
    )
    assert.throws(
      () =>
        message({
          m: f.map(1, /** @type {any} */ ('float'), 'string'),
        }),
      (err) =>
        err instanceof ProtobufError &&
        err.code === 'ERR_PROTOBUF_INVALID_SCHEMA'
    )
  })
})
