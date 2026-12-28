/**
 * `iso-hash`: Fast, zero-dependency, isomorphic non-cryptographic hashing and
 * checksum toolkit for Node.js, browsers, Deno, Bun, and Cloudflare Workers.
 *
 * For minimal bundle size, import directly from tree-shakeable subpaths:
 * - `iso-hash/murmur3`
 * - `iso-hash/crc32`
 * - `iso-hash/xxhash`
 * - `iso-hash/adler32`
 * - `iso-hash/fnv1a`
 * - `iso-hash/siphash`
 *
 * @module
 */

export { Adler32, adler32, adler32Combine } from './adler32.js'
export {
  Crc32,
  Crc32c,
  crc32,
  crc32Combine,
  crc32c,
  crc32cCombine,
} from './crc32.js'
export { Fnv1a32, Fnv1a64, fnv1a32, fnv1a64 } from './fnv1a.js'
export {
  Murmur3X6464,
  Murmur3X8632,
  Murmur3X64128,
  Murmur3X86128,
  murmur3MultiformatsOptions,
  murmur3SmhasherOptions,
  murmur3X6464,
  murmur3X6464Be,
  murmur3X8632,
  murmur3X64128,
  murmur3X64128Be,
  murmur3X86128,
  murmur3X86128Be,
} from './murmur3.js'
export { SipHash24, SipHash24128, siphash24, siphash24128 } from './siphash.js'
export { Xxh32, Xxh64, Xxh364, xxh32, xxh64, xxh364 } from './xxhash.js'
