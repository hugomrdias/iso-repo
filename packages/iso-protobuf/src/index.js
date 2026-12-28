/**
 * `iso-protobuf`: Fast, strict, zero-dependency, zero-codegen Protocol Buffers
 * wire codec, declarative typed schema runtime, and length-delimited streaming
 * scanner for Node.js, browsers, Deno, Bun, and Cloudflare Workers.
 *
 * @module
 */

export { ProtobufError } from './errors.js'
export { ProtoReader } from './reader.js'
export { defineMessage, f, field, message, UNKNOWN_FIELDS } from './schema.js'
export {
  fieldNumber,
  MAX_FIELD_NUMBER,
  readVarint32,
  readVarint64,
  skipField,
  tag,
  varintLength,
  WireType,
  wireType,
  writeVarint32,
  writeVarint64,
  zigzagDecode32,
  zigzagDecode64,
  zigzagEncode32,
  zigzagEncode64,
} from './wire.js'
export { ProtoWriter } from './writer.js'
