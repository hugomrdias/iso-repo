/**
 * Shared TypeScript type definitions for `iso-hash`.
 *
 * @module
 */

/**
 * Input accepted by all one-shot hash functions and streaming `.update()` calls.
 * Strings are encoded as UTF-8 (matching `TextEncoder` byte-for-byte, including
 * `U+FFFD` replacement for unpaired surrogates).
 */
export type HashInput = Uint8Array | string

/**
 * Byte order for multi-byte hash digests.
 *
 * - `'le'` — Little-endian word order (SMHasher C++ reference: `h1_le || h2_le`).
 * - `'be'` — Big-endian word order (Go `spaolacci/murmur3` / `@multiformats/murmur3` / UnixFS HAMT: `h1_be || h2_be`).
 */
export type ByteOrder = 'le' | 'be'

/**
 * Options for 64-bit and 128-bit MurmurHash3 one-shot functions.
 */
export interface Murmur3Options {
  /**
   * 32-bit unsigned seed.
   *
   * @default 0
   */
  seed?: number
  /**
   * Digest output byte order (`'le'` for SMHasher, `'be'` for Multiformats/Go/UnixFS).
   *
   * @default 'le'
   */
  byteOrder?: ByteOrder
  /**
   * Optional pre-allocated destination buffer (`16` bytes for 128-bit, `8` bytes for 64-bit)
   * to avoid heap allocation in hot loops.
   */
  out?: Uint8Array
}

/**
 * Options for streaming 64-bit and 128-bit MurmurHash3 hashers.
 */
export interface Murmur3StreamOptions {
  /**
   * 32-bit unsigned seed.
   *
   * @default 0
   */
  seed?: number
  /**
   * Digest output byte order (`'le'` for SMHasher, `'be'` for Multiformats/Go/UnixFS).
   *
   * @default 'le'
   */
  byteOrder?: ByteOrder
}

/**
 * Incremental streaming interface for 32-bit unsigned integer hashes and checksums.
 */
export interface Hash32 {
  /** Feed additional bytes or UTF-8 string data into the hash state. */
  update(data: HashInput): this
  /** Compute the unsigned 32-bit hash without mutating internal state. */
  digest(): number
  /** Compute the 8-character lowercase hexadecimal digest without mutating state. */
  digestHex(): string
  /** Reset the hasher to its initial state (optionally with a new seed/init). */
  reset(seedOrInit?: number): this
}

/**
 * Incremental streaming interface for 64-bit numeric hashes returning `bigint`.
 */
export interface Hash64 {
  /** Feed additional bytes or UTF-8 string data into the hash state. */
  update(data: HashInput): this
  /** Compute the unsigned 64-bit hash as `bigint` without mutating internal state. */
  digest(): bigint
  /**
   * Compute the 8-byte digest without mutating internal state.
   *
   * @param out - Optional 8-byte destination buffer for zero-allocation output.
   * @param byteOrder - Output byte order (`'be'` by default, matching numeric hex order).
   */
  digestBytes(out?: Uint8Array, byteOrder?: ByteOrder): Uint8Array
  /**
   * Compute the 16-character lowercase hexadecimal digest without mutating state.
   *
   * @param byteOrder - Output byte order (`'be'` by default, matching numeric hex order).
   */
  digestHex(byteOrder?: ByteOrder): string
  /** Reset the hasher to its initial state. */
  reset(...args: never[]): this
}

/**
 * Incremental streaming interface for byte-digest hashes (e.g. 64-bit/128-bit Murmur3, SipHash-128).
 */
export interface HashBytes {
  /** Feed additional bytes or UTF-8 string data into the hash state. */
  update(data: HashInput): this
  /**
   * Compute the digest bytes without mutating internal state.
   *
   * @param out - Optional pre-allocated destination buffer.
   */
  digest(out?: Uint8Array): Uint8Array
  /** Compute the lowercase hexadecimal digest without mutating state. */
  digestHex(): string
  /** Reset the hasher to its initial state. */
  reset(...args: never[]): this
}
