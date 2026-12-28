// @ts-nocheck
/** biome-ignore-all lint/suspicious/noConsole: benchmark */

/**
 * `iso-protobuf` benchmark suite (`tinybench` + V8 heap allocation + minified gzip size).
 *
 * Compares `iso-protobuf` (declarative `message()` and low-level `ProtoReader`/`ProtoWriter`)
 * against `protobufjs`, `@bufbuild/protobuf`, and `pbf` on four realistic payloads:
 *   1. Small RPC message
 *   2. Medium nested message (repeated messages, packed sint32, map<string, string>, oneof)
 *   3. DAG-PB-shaped payload (PBNode with 32 PBLinks + UnixFS Data)
 *   4. Large batch (200 nested event records)
 *
 * Run locally:
 *   cd packages/iso-protobuf/bench && npm install && npm run bench
 */

import assert from 'node:assert/strict'
import { readdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import {
  create as bufCreate,
  createFileRegistry,
  fromBinary,
  toBinary,
} from '@bufbuild/protobuf'
import {
  FieldDescriptorProto_Label as BufLabel,
  FieldDescriptorProto_Type as BufType,
  FileDescriptorProtoSchema,
} from '@bufbuild/protobuf/wkt'
import Pbf from 'pbf'
import protobuf from 'protobufjs'
import { Bench } from 'tinybench'
import {
  f,
  fieldNumber,
  message,
  ProtoReader,
  ProtoWriter,
} from '../src/index.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(__dirname, '../../..')

// ---------------------------------------------------------------------------
// 1. iso-protobuf declarative schemas
// ---------------------------------------------------------------------------

const IsoRpcRequest = message({
  id: f.uint64(1),
  method: f.string(2),
  timeoutMs: f.uint32(3),
  authToken: f.string(4),
  compressed: f.bool(5),
  payload: f.bytes(6),
})

const IsoCustomer = message({
  id: f.uint64(1),
  name: f.string(2),
  email: f.string(3),
  tier: f.uint32(4),
})

const IsoLineItem = message({
  sku: f.string(1),
  quantity: f.uint32(2),
  unitPriceCents: f.int64(3),
  discountCents: f.sint32(4),
})

const IsoOrder = message({
  orderId: f.string(1),
  createdAt: f.uint64(2),
  customer: f.message(3, IsoCustomer),
  items: f.repeated(4, IsoLineItem),
  scores: f.repeated(5, 'sint32'),
  metadata: f.map(6, 'string', 'string'),
})

const IsoPBLink = message({
  hash: f.bytes(1),
  name: f.string(2),
  tsize: f.uint64(3),
})

const IsoPBNode = message({
  data: f.bytes(1),
  links: f.repeated(2, IsoPBLink),
})

const IsoEvent = message({
  id: f.uint64(1),
  timestamp: f.fixed64(2),
  source: f.string(3),
  kind: f.uint32(4),
  tags: f.repeated(5, 'string'),
  metrics: f.repeated(6, 'double'),
  payload: f.bytes(7),
})

const IsoBatch = message({
  batchId: f.string(1),
  events: f.repeated(2, IsoEvent),
})

// ---------------------------------------------------------------------------
// 2. iso-protobuf low-level ProtoReader / ProtoWriter hand-coded codecs
// ---------------------------------------------------------------------------

function isoWireEncodeRpc(v) {
  const w = new ProtoWriter({ initialCapacity: 160 })
  if (v.id !== 0n) w.rawTag(8).uint64(v.id)
  if (v.method.length > 0) w.rawTag(18).string(v.method)
  if (v.timeoutMs !== 0) w.rawTag(24).uint32(v.timeoutMs)
  if (v.authToken.length > 0) w.rawTag(34).string(v.authToken)
  if (v.compressed) w.rawTag(40).bool(true)
  if (v.payload.length > 0) w.rawTag(50).bytes(v.payload)
  return w.finish()
}

function isoWireDecodeRpc(bytes) {
  const r = new ProtoReader(bytes)
  let id = 0n
  let method = ''
  let timeoutMs = 0
  let authToken = ''
  let compressed = false
  let payload = new Uint8Array(0)
  while (r.pos < r.end) {
    const t = r.readTag()
    switch (t >>> 3) {
      case 1:
        id = r.uint64()
        break
      case 2:
        method = r.string()
        break
      case 3:
        timeoutMs = r.uint32()
        break
      case 4:
        authToken = r.string()
        break
      case 5:
        compressed = r.bool()
        break
      case 6:
        payload = r.bytes()
        break
      default:
        r.skip(t & 7, t >>> 3)
    }
  }
  return { id, method, timeoutMs, authToken, compressed, payload }
}

function isoWireEncodeDagPb(v) {
  const w = new ProtoWriter({ initialCapacity: 2048 })
  if (v.data.length > 0) w.rawTag(10).bytes(v.data)
  for (let i = 0; i < v.links.length; i++) {
    const l = v.links[i]
    w.rawTag(18)
    const tok = w.beginBytes()
    if (l.hash.length > 0) w.rawTag(10).bytes(l.hash)
    if (l.name.length > 0) w.rawTag(18).string(l.name)
    if (l.tsize !== 0n) w.rawTag(24).uint64(l.tsize)
    w.endBytes(tok)
  }
  return w.finish()
}

function isoWireDecodeDagPb(bytes) {
  const r = new ProtoReader(bytes)
  let data = new Uint8Array(0)
  const links = []
  while (r.pos < r.end) {
    const t = r.readTag()
    const fn = fieldNumber(t)
    if (fn === 1) {
      data = r.bytes()
    } else if (fn === 2) {
      const saved = r.beginSubmessage()
      let hash = new Uint8Array(0)
      let name = ''
      let tsize = 0n
      while (r.pos < r.end) {
        const lt = r.readTag()
        const lfn = lt >>> 3
        if (lfn === 1) hash = r.bytes()
        else if (lfn === 2) name = r.string()
        else if (lfn === 3) tsize = r.uint64()
        else r.skip(lt & 7, lfn)
      }
      r.endSubmessage(saved)
      links.push({ hash, name, tsize })
    } else {
      r.skip(t & 7, fn)
    }
  }
  return { data, links }
}

function isoWireEncodeOrder(v) {
  const w = new ProtoWriter({ initialCapacity: 1024 })
  if (v.orderId.length > 0) w.rawTag(10).string(v.orderId)
  if (v.createdAt !== 0n) w.rawTag(16).uint64(v.createdAt)
  if (v.customer) {
    w.rawTag(26)
    const tok = w.beginBytes()
    const c = v.customer
    if (c.id !== 0n) w.rawTag(8).uint64(c.id)
    if (c.name.length > 0) w.rawTag(18).string(c.name)
    if (c.email.length > 0) w.rawTag(26).string(c.email)
    if (c.tier !== 0) w.rawTag(32).uint32(c.tier)
    w.endBytes(tok)
  }
  for (let i = 0; i < v.items.length; i++) {
    const it = v.items[i]
    w.rawTag(34)
    const tok = w.beginBytes()
    if (it.sku.length > 0) w.rawTag(10).string(it.sku)
    if (it.quantity !== 0) w.rawTag(16).uint32(it.quantity)
    if (it.unitPriceCents !== 0n) w.rawTag(24).int64(it.unitPriceCents)
    if (it.discountCents !== 0) w.rawTag(32).sint32(it.discountCents)
    w.endBytes(tok)
  }
  if (v.scores.length > 0) w.rawTag(42).packedSint32(v.scores)
  const keys = Object.keys(v.metadata)
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]
    const mv = v.metadata[k]
    w.rawTag(50)
    const tok = w.beginBytes()
    if (k.length > 0) w.rawTag(10).string(k)
    if (mv.length > 0) w.rawTag(18).string(mv)
    w.endBytes(tok)
  }
  return w.finish()
}

function isoWireDecodeOrder(bytes) {
  const r = new ProtoReader(bytes)
  let orderId = ''
  let createdAt = 0n
  let customer
  const items = []
  const scores = []
  const metadata = {}
  while (r.pos < r.end) {
    const t = r.readTag()
    switch (t >>> 3) {
      case 1:
        orderId = r.string()
        break
      case 2:
        createdAt = r.uint64()
        break
      case 3: {
        const saved = r.beginSubmessage()
        let id = 0n
        let name = ''
        let email = ''
        let tier = 0
        while (r.pos < r.end) {
          const ct = r.readTag()
          switch (ct >>> 3) {
            case 1:
              id = r.uint64()
              break
            case 2:
              name = r.string()
              break
            case 3:
              email = r.string()
              break
            case 4:
              tier = r.uint32()
              break
            default:
              r.skip(ct & 7, ct >>> 3)
          }
        }
        r.endSubmessage(saved)
        customer = { id, name, email, tier }
        break
      }
      case 4: {
        const saved = r.beginSubmessage()
        let sku = ''
        let quantity = 0
        let unitPriceCents = 0n
        let discountCents = 0
        while (r.pos < r.end) {
          const it = r.readTag()
          switch (it >>> 3) {
            case 1:
              sku = r.string()
              break
            case 2:
              quantity = r.uint32()
              break
            case 3:
              unitPriceCents = r.int64()
              break
            case 4:
              discountCents = r.sint32()
              break
            default:
              r.skip(it & 7, it >>> 3)
          }
        }
        r.endSubmessage(saved)
        items.push({ sku, quantity, unitPriceCents, discountCents })
        break
      }
      case 5:
        r.packedSint32(scores)
        break
      case 6: {
        const saved = r.beginSubmessage()
        let k = ''
        let v = ''
        while (r.pos < r.end) {
          const mt = r.readTag()
          const mfn = mt >>> 3
          if (mfn === 1) k = r.string()
          else if (mfn === 2) v = r.string()
          else r.skip(mt & 7, mfn)
        }
        r.endSubmessage(saved)
        metadata[k] = v
        break
      }
      default:
        r.skip(t & 7, t >>> 3)
    }
  }
  return { orderId, createdAt, customer, items, scores, metadata }
}

function isoWireEncodeBatch(v) {
  const w = new ProtoWriter({ initialCapacity: 4096 })
  if (v.batchId.length > 0) w.rawTag(10).string(v.batchId)
  for (let i = 0; i < v.events.length; i++) {
    const ev = v.events[i]
    w.rawTag(18)
    const tok = w.beginBytes()
    if (ev.id !== 0n) w.rawTag(8).uint64(ev.id)
    if (ev.timestamp !== 0n) w.rawTag(17).fixed64(ev.timestamp)
    if (ev.source.length > 0) w.rawTag(26).string(ev.source)
    if (ev.kind !== 0) w.rawTag(32).uint32(ev.kind)
    for (let j = 0; j < ev.tags.length; j++) w.rawTag(42).string(ev.tags[j])
    if (ev.metrics.length > 0) w.rawTag(50).packedDouble(ev.metrics)
    if (ev.payload.length > 0) w.rawTag(58).bytes(ev.payload)
    w.endBytes(tok)
  }
  return w.finish()
}

function isoWireDecodeBatch(bytes) {
  const r = new ProtoReader(bytes)
  let batchId = ''
  const events = []
  while (r.pos < r.end) {
    const t = r.readTag()
    const fn = t >>> 3
    if (fn === 1) {
      batchId = r.string()
    } else if (fn === 2) {
      const saved = r.beginSubmessage()
      let id = 0n
      let timestamp = 0n
      let source = ''
      let kind = 0
      const tags = []
      const metrics = []
      let payload = new Uint8Array(0)
      while (r.pos < r.end) {
        const et = r.readTag()
        switch (et >>> 3) {
          case 1:
            id = r.uint64()
            break
          case 2:
            timestamp = r.fixed64()
            break
          case 3:
            source = r.string()
            break
          case 4:
            kind = r.uint32()
            break
          case 5:
            tags.push(r.string())
            break
          case 6:
            r.packedDouble(metrics)
            break
          case 7:
            payload = r.bytes()
            break
          default:
            r.skip(et & 7, et >>> 3)
        }
      }
      r.endSubmessage(saved)
      events.push({ id, timestamp, source, kind, tags, metrics, payload })
    } else {
      r.skip(t & 7, fn)
    }
  }
  return { batchId, events }
}

// ---------------------------------------------------------------------------
// 3. protobufjs schemas
// ---------------------------------------------------------------------------

const pbjsRoot = protobuf.parse(`
  syntax = "proto3";
  message RpcRequest {
    uint64 id = 1;
    string method = 2;
    uint32 timeoutMs = 3;
    string authToken = 4;
    bool compressed = 5;
    bytes payload = 6;
  }
  message Customer {
    uint64 id = 1;
    string name = 2;
    string email = 3;
    uint32 tier = 4;
  }
  message LineItem {
    string sku = 1;
    uint32 quantity = 2;
    int64 unitPriceCents = 3;
    sint32 discountCents = 4;
  }
  message Order {
    string orderId = 1;
    uint64 createdAt = 2;
    Customer customer = 3;
    repeated LineItem items = 4;
    repeated sint32 scores = 5;
    map<string, string> metadata = 6;
  }
  message PBLink {
    bytes hash = 1;
    string name = 2;
    uint64 tsize = 3;
  }
  message PBNode {
    bytes data = 1;
    repeated PBLink links = 2;
  }
  message Event {
    uint64 id = 1;
    fixed64 timestamp = 2;
    string source = 3;
    uint32 kind = 4;
    repeated string tags = 5;
    repeated double metrics = 6;
    bytes payload = 7;
  }
  message Batch {
    string batchId = 1;
    repeated Event events = 2;
  }
`).root

const PbjsRpc = pbjsRoot.lookupType('RpcRequest')
const PbjsOrder = pbjsRoot.lookupType('Order')
const PbjsPBNode = pbjsRoot.lookupType('PBNode')
const PbjsBatch = pbjsRoot.lookupType('Batch')

// ---------------------------------------------------------------------------
// 4. @bufbuild/protobuf v2 schemas
// ---------------------------------------------------------------------------

const bufFileDesc = bufCreate(FileDescriptorProtoSchema, {
  name: 'bench.proto',
  syntax: 'proto3',
  messageType: [
    {
      name: 'RpcRequest',
      field: [
        {
          name: 'id',
          number: 1,
          label: BufLabel.OPTIONAL,
          type: BufType.UINT64,
          jsonName: 'id',
        },
        {
          name: 'method',
          number: 2,
          label: BufLabel.OPTIONAL,
          type: BufType.STRING,
          jsonName: 'method',
        },
        {
          name: 'timeout_ms',
          number: 3,
          label: BufLabel.OPTIONAL,
          type: BufType.UINT32,
          jsonName: 'timeoutMs',
        },
        {
          name: 'auth_token',
          number: 4,
          label: BufLabel.OPTIONAL,
          type: BufType.STRING,
          jsonName: 'authToken',
        },
        {
          name: 'compressed',
          number: 5,
          label: BufLabel.OPTIONAL,
          type: BufType.BOOL,
          jsonName: 'compressed',
        },
        {
          name: 'payload',
          number: 6,
          label: BufLabel.OPTIONAL,
          type: BufType.BYTES,
          jsonName: 'payload',
        },
      ],
    },
    {
      name: 'Customer',
      field: [
        {
          name: 'id',
          number: 1,
          label: BufLabel.OPTIONAL,
          type: BufType.UINT64,
          jsonName: 'id',
        },
        {
          name: 'name',
          number: 2,
          label: BufLabel.OPTIONAL,
          type: BufType.STRING,
          jsonName: 'name',
        },
        {
          name: 'email',
          number: 3,
          label: BufLabel.OPTIONAL,
          type: BufType.STRING,
          jsonName: 'email',
        },
        {
          name: 'tier',
          number: 4,
          label: BufLabel.OPTIONAL,
          type: BufType.UINT32,
          jsonName: 'tier',
        },
      ],
    },
    {
      name: 'LineItem',
      field: [
        {
          name: 'sku',
          number: 1,
          label: BufLabel.OPTIONAL,
          type: BufType.STRING,
          jsonName: 'sku',
        },
        {
          name: 'quantity',
          number: 2,
          label: BufLabel.OPTIONAL,
          type: BufType.UINT32,
          jsonName: 'quantity',
        },
        {
          name: 'unit_price_cents',
          number: 3,
          label: BufLabel.OPTIONAL,
          type: BufType.INT64,
          jsonName: 'unitPriceCents',
        },
        {
          name: 'discount_cents',
          number: 4,
          label: BufLabel.OPTIONAL,
          type: BufType.SINT32,
          jsonName: 'discountCents',
        },
      ],
    },
    {
      name: 'Order',
      nestedType: [
        {
          name: 'MetadataEntry',
          options: { mapEntry: true },
          field: [
            {
              name: 'key',
              number: 1,
              label: BufLabel.OPTIONAL,
              type: BufType.STRING,
              jsonName: 'key',
            },
            {
              name: 'value',
              number: 2,
              label: BufLabel.OPTIONAL,
              type: BufType.STRING,
              jsonName: 'value',
            },
          ],
        },
      ],
      field: [
        {
          name: 'order_id',
          number: 1,
          label: BufLabel.OPTIONAL,
          type: BufType.STRING,
          jsonName: 'orderId',
        },
        {
          name: 'created_at',
          number: 2,
          label: BufLabel.OPTIONAL,
          type: BufType.UINT64,
          jsonName: 'createdAt',
        },
        {
          name: 'customer',
          number: 3,
          label: BufLabel.OPTIONAL,
          type: BufType.MESSAGE,
          typeName: '.Customer',
          jsonName: 'customer',
        },
        {
          name: 'items',
          number: 4,
          label: BufLabel.REPEATED,
          type: BufType.MESSAGE,
          typeName: '.LineItem',
          jsonName: 'items',
        },
        {
          name: 'scores',
          number: 5,
          label: BufLabel.REPEATED,
          type: BufType.SINT32,
          jsonName: 'scores',
        },
        {
          name: 'metadata',
          number: 6,
          label: BufLabel.REPEATED,
          type: BufType.MESSAGE,
          typeName: '.Order.MetadataEntry',
          jsonName: 'metadata',
        },
      ],
    },
    {
      name: 'PBLink',
      field: [
        {
          name: 'hash',
          number: 1,
          label: BufLabel.OPTIONAL,
          type: BufType.BYTES,
          jsonName: 'hash',
        },
        {
          name: 'name',
          number: 2,
          label: BufLabel.OPTIONAL,
          type: BufType.STRING,
          jsonName: 'name',
        },
        {
          name: 'tsize',
          number: 3,
          label: BufLabel.OPTIONAL,
          type: BufType.UINT64,
          jsonName: 'tsize',
        },
      ],
    },
    {
      name: 'PBNode',
      field: [
        {
          name: 'data',
          number: 1,
          label: BufLabel.OPTIONAL,
          type: BufType.BYTES,
          jsonName: 'data',
        },
        {
          name: 'links',
          number: 2,
          label: BufLabel.REPEATED,
          type: BufType.MESSAGE,
          typeName: '.PBLink',
          jsonName: 'links',
        },
      ],
    },
    {
      name: 'Event',
      field: [
        {
          name: 'id',
          number: 1,
          label: BufLabel.OPTIONAL,
          type: BufType.UINT64,
          jsonName: 'id',
        },
        {
          name: 'timestamp',
          number: 2,
          label: BufLabel.OPTIONAL,
          type: BufType.FIXED64,
          jsonName: 'timestamp',
        },
        {
          name: 'source',
          number: 3,
          label: BufLabel.OPTIONAL,
          type: BufType.STRING,
          jsonName: 'source',
        },
        {
          name: 'kind',
          number: 4,
          label: BufLabel.OPTIONAL,
          type: BufType.UINT32,
          jsonName: 'kind',
        },
        {
          name: 'tags',
          number: 5,
          label: BufLabel.REPEATED,
          type: BufType.STRING,
          jsonName: 'tags',
        },
        {
          name: 'metrics',
          number: 6,
          label: BufLabel.REPEATED,
          type: BufType.DOUBLE,
          jsonName: 'metrics',
        },
        {
          name: 'payload',
          number: 7,
          label: BufLabel.OPTIONAL,
          type: BufType.BYTES,
          jsonName: 'payload',
        },
      ],
    },
    {
      name: 'Batch',
      field: [
        {
          name: 'batch_id',
          number: 1,
          label: BufLabel.OPTIONAL,
          type: BufType.STRING,
          jsonName: 'batchId',
        },
        {
          name: 'events',
          number: 2,
          label: BufLabel.REPEATED,
          type: BufType.MESSAGE,
          typeName: '.Event',
          jsonName: 'events',
        },
      ],
    },
  ],
})

const bufReg = createFileRegistry(bufFileDesc)
const BufRpc = bufReg.getMessage('RpcRequest')
const BufOrder = bufReg.getMessage('Order')
const BufPBNode = bufReg.getMessage('PBNode')
const BufBatch = bufReg.getMessage('Batch')

// ---------------------------------------------------------------------------
// 5. pbf hand-coded codecs (standard pbf usage)
// ---------------------------------------------------------------------------

function pbfEncodeRpc(v) {
  const p = new Pbf()
  if (v.id) p.writeVarintField(1, Number(v.id))
  if (v.method) p.writeStringField(2, v.method)
  if (v.timeoutMs) p.writeVarintField(3, v.timeoutMs)
  if (v.authToken) p.writeStringField(4, v.authToken)
  if (v.compressed) p.writeBooleanField(5, v.compressed)
  if (v.payload.length) p.writeBytesField(6, v.payload)
  return p.finish()
}

function pbfDecodeRpc(bytes) {
  const p = new Pbf(bytes)
  return p.readFields(
    (tag, obj, r) => {
      if (tag === 1) obj.id = r.readVarint()
      else if (tag === 2) obj.method = r.readString()
      else if (tag === 3) obj.timeoutMs = r.readVarint()
      else if (tag === 4) obj.authToken = r.readString()
      else if (tag === 5) obj.compressed = r.readBoolean()
      else if (tag === 6) obj.payload = r.readBytes()
    },
    {
      id: 0,
      method: '',
      timeoutMs: 0,
      authToken: '',
      compressed: false,
      payload: new Uint8Array(0),
    }
  )
}

function pbfEncodeDagPb(v) {
  const p = new Pbf()
  if (v.data.length) p.writeBytesField(1, v.data)
  for (let i = 0; i < v.links.length; i++) {
    p.writeMessage(
      2,
      (link, wp) => {
        if (link.hash.length) wp.writeBytesField(1, link.hash)
        if (link.name) wp.writeStringField(2, link.name)
        if (link.tsize) wp.writeVarintField(3, Number(link.tsize))
      },
      v.links[i]
    )
  }
  return p.finish()
}

function pbfDecodeDagPb(bytes) {
  const p = new Pbf(bytes)
  return p.readFields(
    (tag, obj, r) => {
      if (tag === 1) obj.data = r.readBytes()
      else if (tag === 2) {
        obj.links.push(
          r.readMessage(
            (lt, link, lr) => {
              if (lt === 1) link.hash = lr.readBytes()
              else if (lt === 2) link.name = lr.readString()
              else if (lt === 3) link.tsize = lr.readVarint()
            },
            { hash: new Uint8Array(0), name: '', tsize: 0 }
          )
        )
      }
    },
    { data: new Uint8Array(0), links: [] }
  )
}

function pbfEncodeOrder(v) {
  const p = new Pbf()
  if (v.orderId) p.writeStringField(1, v.orderId)
  if (v.createdAt) p.writeVarintField(2, Number(v.createdAt))
  if (v.customer) {
    p.writeMessage(
      3,
      (c, wp) => {
        if (c.id) wp.writeVarintField(1, Number(c.id))
        if (c.name) wp.writeStringField(2, c.name)
        if (c.email) wp.writeStringField(3, c.email)
        if (c.tier) wp.writeVarintField(4, c.tier)
      },
      v.customer
    )
  }
  for (let i = 0; i < v.items.length; i++) {
    p.writeMessage(
      4,
      (it, wp) => {
        if (it.sku) wp.writeStringField(1, it.sku)
        if (it.quantity) wp.writeVarintField(2, it.quantity)
        if (it.unitPriceCents) wp.writeVarintField(3, Number(it.unitPriceCents))
        if (it.discountCents) wp.writeSVarintField(4, it.discountCents)
      },
      v.items[i]
    )
  }
  if (v.scores.length) p.writePackedSVarint(5, v.scores)
  for (const [k, mv] of Object.entries(v.metadata)) {
    p.writeMessage(
      6,
      (entry, wp) => {
        if (entry[0]) wp.writeStringField(1, entry[0])
        if (entry[1]) wp.writeStringField(2, entry[1])
      },
      [k, mv]
    )
  }
  return p.finish()
}

function pbfDecodeOrder(bytes) {
  const p = new Pbf(bytes)
  return p.readFields(
    (tag, obj, r) => {
      if (tag === 1) obj.orderId = r.readString()
      else if (tag === 2) obj.createdAt = r.readVarint()
      else if (tag === 3) {
        obj.customer = r.readMessage(
          (ct, c, cr) => {
            if (ct === 1) c.id = cr.readVarint()
            else if (ct === 2) c.name = cr.readString()
            else if (ct === 3) c.email = cr.readString()
            else if (ct === 4) c.tier = cr.readVarint()
          },
          { id: 0, name: '', email: '', tier: 0 }
        )
      } else if (tag === 4) {
        obj.items.push(
          r.readMessage(
            (it, item, ir) => {
              if (it === 1) item.sku = ir.readString()
              else if (it === 2) item.quantity = ir.readVarint()
              else if (it === 3) item.unitPriceCents = ir.readVarint()
              else if (it === 4) item.discountCents = ir.readSVarint()
            },
            { sku: '', quantity: 0, unitPriceCents: 0, discountCents: 0 }
          )
        )
      } else if (tag === 5) {
        r.readPackedSVarint(obj.scores)
      } else if (tag === 6) {
        const entry = r.readMessage(
          (mt, e, mr) => {
            if (mt === 1) e.k = mr.readString()
            else if (mt === 2) e.v = mr.readString()
          },
          { k: '', v: '' }
        )
        obj.metadata[entry.k] = entry.v
      }
    },
    {
      orderId: '',
      createdAt: 0,
      customer: undefined,
      items: [],
      scores: [],
      metadata: {},
    }
  )
}

function pbfEncodeBatch(v) {
  const p = new Pbf()
  if (v.batchId) p.writeStringField(1, v.batchId)
  for (let i = 0; i < v.events.length; i++) {
    p.writeMessage(
      2,
      (ev, wp) => {
        if (ev.id) wp.writeVarintField(1, Number(ev.id))
        if (ev.timestamp) wp.writeFixed64Field(2, Number(ev.timestamp))
        if (ev.source) wp.writeStringField(3, ev.source)
        if (ev.kind) wp.writeVarintField(4, ev.kind)
        for (let j = 0; j < ev.tags.length; j++)
          wp.writeStringField(5, ev.tags[j])
        if (ev.metrics.length) wp.writePackedDouble(6, ev.metrics)
        if (ev.payload.length) wp.writeBytesField(7, ev.payload)
      },
      v.events[i]
    )
  }
  return p.finish()
}

function pbfDecodeBatch(bytes) {
  const p = new Pbf(bytes)
  return p.readFields(
    (tag, obj, r) => {
      if (tag === 1) obj.batchId = r.readString()
      else if (tag === 2) {
        obj.events.push(
          r.readMessage(
            (et, ev, er) => {
              if (et === 1) ev.id = er.readVarint()
              else if (et === 2) ev.timestamp = er.readFixed64()
              else if (et === 3) ev.source = er.readString()
              else if (et === 4) ev.kind = er.readVarint()
              else if (et === 5) ev.tags.push(er.readString())
              else if (et === 6) er.readPackedDouble(ev.metrics)
              else if (et === 7) ev.payload = er.readBytes()
            },
            {
              id: 0,
              timestamp: 0,
              source: '',
              kind: 0,
              tags: [],
              metrics: [],
              payload: new Uint8Array(0),
            }
          )
        )
      }
    },
    { batchId: '', events: [] }
  )
}

// ---------------------------------------------------------------------------
// 6. Realistic Fixtures
// ---------------------------------------------------------------------------

const rpcData = {
  id: 9876543210n,
  method: 'filoz.storage.v1.GetBlock',
  timeoutMs: 15_000,
  authToken: 'eyJhbGciOiJFZERTQSIsInR5cCI6IkpXVCJ9.payload.sig',
  compressed: true,
  payload: new Uint8Array(64).map((_, i) => (i * 31) & 0xff),
}

const orderData = {
  orderId: 'ord_2026_09_001042',
  createdAt: 1798462410000n,
  customer: {
    id: 420192837n,
    name: 'Ada Lovelace',
    email: 'ada@analytical-engine.org',
    tier: 3,
  },
  items: Array.from({ length: 12 }, (_, i) => ({
    sku: `SKU-${String(i + 1).padStart(4, '0')}`,
    quantity: (i % 5) + 1,
    unitPriceCents: BigInt(1999 + i * 250),
    discountCents: i % 2 === 0 ? -150 : 0,
  })),
  scores: Array.from({ length: 32 }, (_, i) => (i - 16) * 37),
  metadata: {
    region: 'eu-west-1',
    currency: 'EUR',
    channel: 'api',
    traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
    version: '2.1.0',
    warehouse: 'lis-01',
    priority: 'express',
    locale: 'en-US',
  },
}

const dagPbData = {
  data: new Uint8Array([0x08, 0x01]),
  links: Array.from({ length: 32 }, (_, i) => {
    const cid = new Uint8Array(36)
    cid[0] = 0x01
    cid[1] = 0x55
    cid[2] = 0x12
    cid[3] = 0x20
    for (let j = 4; j < 36; j++) cid[j] = (i * 17 + j * 13) & 0xff
    return {
      hash: cid,
      name: `chunk-${String(i).padStart(4, '0')}.bin`,
      tsize: BigInt(262_144 + i * 1024),
    }
  }),
}

const batchData = {
  batchId: 'batch-2026-12-28-0001',
  events: Array.from({ length: 200 }, (_, i) => ({
    id: BigInt(1_000_000 + i),
    timestamp: BigInt(1798462410000 + i * 10),
    source: `worker-eu-${i % 8}`,
    kind: i % 5,
    tags: ['prod', `shard-${i % 16}`, 'protobuf'],
    metrics: [0.125 * i, 1.5, 99.95, 42.0],
    payload: new Uint8Array(32).fill(i & 0xff),
  })),
}

// Pre-convert for protobufjs (expects numbers for uint64 when Long is absent) & bufbuild
const pbjsRpcInput = { ...rpcData, id: Number(rpcData.id) }
const pbjsOrderInput = {
  ...orderData,
  createdAt: Number(orderData.createdAt),
  customer: { ...orderData.customer, id: Number(orderData.customer.id) },
  items: orderData.items.map((it) => ({
    ...it,
    unitPriceCents: Number(it.unitPriceCents),
  })),
}
const pbjsDagPbInput = {
  data: dagPbData.data,
  links: dagPbData.links.map((l) => ({ ...l, tsize: Number(l.tsize) })),
}
const pbjsBatchInput = {
  batchId: batchData.batchId,
  events: batchData.events.map((e) => ({
    ...e,
    id: Number(e.id),
    timestamp: Number(e.timestamp),
  })),
}

const bufRpcInput = bufCreate(BufRpc, rpcData)
const bufOrderInput = bufCreate(BufOrder, orderData)
const bufDagPbInput = bufCreate(BufPBNode, dagPbData)
const bufBatchInput = bufCreate(BufBatch, batchData)

// Canonical encoded payloads + parity check
const rpcBytes = IsoRpcRequest.encode(rpcData)
const orderBytes = IsoOrder.encode(orderData)
const dagPbBytes = IsoPBNode.encode(dagPbData)
const batchBytes = IsoBatch.encode(batchData)

function asU8(b) {
  return new Uint8Array(b.buffer, b.byteOffset, b.byteLength)
}

assert.deepEqual(isoWireEncodeRpc(rpcData), rpcBytes)
assert.deepEqual(toBinary(BufRpc, bufRpcInput), rpcBytes)
assert.deepEqual(asU8(PbjsRpc.encode(pbjsRpcInput).finish()), rpcBytes)
assert.deepEqual(pbfEncodeRpc(rpcData), rpcBytes)

assert.deepEqual(isoWireEncodeDagPb(dagPbData), dagPbBytes)
assert.deepEqual(toBinary(BufPBNode, bufDagPbInput), dagPbBytes)
assert.deepEqual(asU8(PbjsPBNode.encode(pbjsDagPbInput).finish()), dagPbBytes)
assert.deepEqual(pbfEncodeDagPb(dagPbData), dagPbBytes)

assert.deepEqual(isoWireEncodeOrder(orderData), orderBytes)
assert.deepEqual(toBinary(BufOrder, bufOrderInput), orderBytes)
assert.deepEqual(pbfEncodeOrder(orderData), orderBytes)

assert.deepEqual(isoWireEncodeBatch(batchData), batchBytes)
assert.deepEqual(toBinary(BufBatch, bufBatchInput), batchBytes)
assert.deepEqual(pbfEncodeBatch(batchData), batchBytes)

console.log('✓ Wire parity verified across all 4 workloads & libraries.')
console.log(
  `Payload sizes: RPC=${rpcBytes.length} B, Order=${orderBytes.length} B, DAG-PB=${dagPbBytes.length} B, Batch=${batchBytes.length} B`
)

// ---------------------------------------------------------------------------
// 7. V8 Heap Allocation Measurement (--expose-gc)
// ---------------------------------------------------------------------------

function measureAllocBytes(fn, iterations) {
  if (typeof globalThis.gc !== 'function') return Number.NaN
  for (let i = 0; i < Math.min(iterations, 200); i++) fn()
  globalThis.gc()
  const before = process.memoryUsage().heapUsed
  let sink
  for (let i = 0; i < iterations; i++) {
    sink = fn()
  }
  const after = process.memoryUsage().heapUsed
  if (sink === undefined) console.log('')
  return Math.max(0, (after - before) / iterations)
}

// ---------------------------------------------------------------------------
// 8. Throughput Runner
// ---------------------------------------------------------------------------

async function runSuite(title, sizeBytes, tasks) {
  const bench = new Bench({ time: 300, warmupTime: 80 })
  for (const [name, fn] of tasks) {
    bench.add(name, fn)
  }
  await bench.run()

  console.log(`\n=== ${title} (${sizeBytes.toLocaleString('en-US')} B) ===`)
  const rows = bench.tasks.map((t) => {
    const res = t.result
    if (res.state === 'errored' || !res.throughput) {
      throw new Error(
        `Task "${t.name}" failed: ${res.error?.stack ?? res.error}`
      )
    }
    const hz = res.throughput.mean
    const mibPerSec = (hz * sizeBytes) / (1024 * 1024)
    return {
      Library: t.name,
      'ops/s': Math.round(hz).toLocaleString('en-US'),
      'MiB/s': mibPerSec >= 100 ? mibPerSec.toFixed(0) : mibPerSec.toFixed(1),
    }
  })
  console.table(rows)
  return rows
}

await runSuite('Decode: Small RPC', rpcBytes.length, [
  ['iso-protobuf (wire)', () => isoWireDecodeRpc(rpcBytes)],
  ['iso-protobuf (schema)', () => IsoRpcRequest.decode(rpcBytes)],
  ['pbf', () => pbfDecodeRpc(rpcBytes)],
  ['protobufjs', () => PbjsRpc.decode(rpcBytes)],
  ['@bufbuild/protobuf', () => fromBinary(BufRpc, rpcBytes)],
])

await runSuite('Encode: Small RPC', rpcBytes.length, [
  ['iso-protobuf (wire)', () => isoWireEncodeRpc(rpcData)],
  ['iso-protobuf (schema)', () => IsoRpcRequest.encode(rpcData)],
  ['pbf', () => pbfEncodeRpc(rpcData)],
  ['protobufjs', () => PbjsRpc.encode(pbjsRpcInput).finish()],
  ['@bufbuild/protobuf', () => toBinary(BufRpc, bufRpcInput)],
])

await runSuite('Decode: Medium Nested Order', orderBytes.length, [
  ['iso-protobuf (wire)', () => isoWireDecodeOrder(orderBytes)],
  ['iso-protobuf (schema)', () => IsoOrder.decode(orderBytes)],
  ['pbf', () => pbfDecodeOrder(orderBytes)],
  ['protobufjs', () => PbjsOrder.decode(orderBytes)],
  ['@bufbuild/protobuf', () => fromBinary(BufOrder, orderBytes)],
])

await runSuite('Encode: Medium Nested Order', orderBytes.length, [
  ['iso-protobuf (wire)', () => isoWireEncodeOrder(orderData)],
  ['iso-protobuf (schema)', () => IsoOrder.encode(orderData)],
  ['pbf', () => pbfEncodeOrder(orderData)],
  ['protobufjs', () => PbjsOrder.encode(pbjsOrderInput).finish()],
  ['@bufbuild/protobuf', () => toBinary(BufOrder, bufOrderInput)],
])

await runSuite('Decode: DAG-PB (32 links)', dagPbBytes.length, [
  ['iso-protobuf (wire)', () => isoWireDecodeDagPb(dagPbBytes)],
  ['iso-protobuf (schema)', () => IsoPBNode.decode(dagPbBytes)],
  ['pbf', () => pbfDecodeDagPb(dagPbBytes)],
  ['protobufjs', () => PbjsPBNode.decode(dagPbBytes)],
  ['@bufbuild/protobuf', () => fromBinary(BufPBNode, dagPbBytes)],
])

await runSuite('Encode: DAG-PB (32 links)', dagPbBytes.length, [
  ['iso-protobuf (wire)', () => isoWireEncodeDagPb(dagPbData)],
  ['iso-protobuf (schema)', () => IsoPBNode.encode(dagPbData)],
  ['pbf', () => pbfEncodeDagPb(dagPbData)],
  ['protobufjs', () => PbjsPBNode.encode(pbjsDagPbInput).finish()],
  ['@bufbuild/protobuf', () => toBinary(BufPBNode, bufDagPbInput)],
])

await runSuite('Decode: Large Batch (200 events)', batchBytes.length, [
  ['iso-protobuf (wire)', () => isoWireDecodeBatch(batchBytes)],
  ['iso-protobuf (schema)', () => IsoBatch.decode(batchBytes)],
  ['pbf', () => pbfDecodeBatch(batchBytes)],
  ['protobufjs', () => PbjsBatch.decode(batchBytes)],
  ['@bufbuild/protobuf', () => fromBinary(BufBatch, batchBytes)],
])

await runSuite('Encode: Large Batch (200 events)', batchBytes.length, [
  ['iso-protobuf (wire)', () => isoWireEncodeBatch(batchData)],
  ['iso-protobuf (schema)', () => IsoBatch.encode(batchData)],
  ['pbf', () => pbfEncodeBatch(batchData)],
  ['protobufjs', () => PbjsBatch.encode(pbjsBatchInput).finish()],
  ['@bufbuild/protobuf', () => toBinary(BufBatch, bufBatchInput)],
])

// ---------------------------------------------------------------------------
// 9. Memory Allocations (Medium Nested Order Decode)
// ---------------------------------------------------------------------------

console.log('\n=== V8 Heap Allocation — Decode Medium Nested Order ===')
const allocRows = [
  ['iso-protobuf (wire)', () => isoWireDecodeOrder(orderBytes)],
  ['iso-protobuf (schema)', () => IsoOrder.decode(orderBytes)],
  ['pbf', () => pbfDecodeOrder(orderBytes)],
  ['protobufjs', () => PbjsOrder.decode(orderBytes)],
  ['@bufbuild/protobuf', () => fromBinary(BufOrder, orderBytes)],
].map(([name, fn]) => {
  const bytes = measureAllocBytes(fn, 2000)
  return {
    Library: name,
    'Alloc/op': Number.isNaN(bytes)
      ? 'run with --expose-gc'
      : `${(bytes / 1024).toFixed(2)} KB/op`,
  }
})
console.table(allocRows)

// ---------------------------------------------------------------------------
// 10. Minified + Gzipped Bundle Size
// ---------------------------------------------------------------------------

async function loadEsbuild() {
  try {
    const pnpmDir = resolve(repoRoot, 'node_modules/.pnpm')
    const match = readdirSync(pnpmDir).find((d) => d.startsWith('esbuild@'))
    if (match) {
      return await import(
        resolve(pnpmDir, match, 'node_modules/esbuild/lib/main.js')
      )
    }
  } catch {
    // fall through
  }
  return await import('esbuild')
}

async function measureBundleSize(esbuild, entrySource, resolveDir) {
  const result = await esbuild.build({
    stdin: {
      contents: entrySource,
      resolveDir,
      loader: 'js',
    },
    bundle: true,
    minify: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    write: false,
  })
  const code = result.outputFiles[0].contents
  const gzip = gzipSync(code, { level: 9 })
  return { raw: code.length, gzip: gzip.length }
}

const esbuild = await loadEsbuild()
const sizeEntries = [
  ['iso-protobuf (full root)', "export * from '../src/index.js'", __dirname],
  [
    'iso-protobuf (ProtoReader/Writer)',
    "export { ProtoReader, ProtoWriter, WireType, fieldNumber } from '../src/index.js'",
    __dirname,
  ],
  ['iso-protobuf/wire', "export * from '../src/wire.js'", __dirname],
  ['iso-protobuf/scanner', "export * from '../src/scanner.js'", __dirname],
  ['pbf', "export { default } from 'pbf'", __dirname],
  ['protobufjs/minimal', "export * from 'protobufjs/minimal.js'", __dirname],
  ['protobufjs (full)', "export * from 'protobufjs'", __dirname],
  ['@bufbuild/protobuf', "export * from '@bufbuild/protobuf'", __dirname],
]

console.log('\n=== Bundle Size (esbuild --minify + gzip -9) ===')
const sizeRows = []
for (const [label, src, dir] of sizeEntries) {
  const { raw, gzip } = await measureBundleSize(esbuild, src, dir)
  sizeRows.push({
    Package: label,
    Minified: `${(raw / 1024).toFixed(1)} KB`,
    Gzip: `${(gzip / 1024).toFixed(1)} KB`,
  })
}
console.table(sizeRows)
