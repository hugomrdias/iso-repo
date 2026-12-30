/**
 * Fast, strict, streaming, ZIP64-capable isomorphic ZIP archive codec.
 *
 * Built on Web standard `CompressionStream('deflate-raw')` /
 * `DecompressionStream('deflate-raw')` and `iso-hash/crc32`, with pluggable
 * {@link ZipCodec} support and security defenses enforced by default.
 *
 * @module
 */

export {
  createWebDeflateCodec,
  defaultZipCodec,
  isWebDeflateSupported,
} from './codec.js'
export { COMPRESSION_METHOD, DEFAULT_ZIP_LIMITS } from './constants.js'
export { ZipError } from './errors.js'
export { normalizeEntryName } from './path.js'
export {
  openZip,
  readZipStream,
  unzip,
  ZipArchive,
  ZipEntry,
} from './reader.js'
export { createZipStream, streamZip, ZipWriter, zip } from './writer.js'
