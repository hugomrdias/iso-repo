// @ts-nocheck
/** biome-ignore-all lint/suspicious/noConsole: benchmark */

import { murmur3128 as mfMurmur3128 } from '@multiformats/murmur3'
import Imurmurhash from 'imurmurhash'
import murmurhash from 'murmurhash'
import murmurhashJs from 'murmurhash-js'
import murmurhash3js from 'murmurhash3js'
import {
  Murmur3X8632,
  murmur3X6464Be,
  murmur3X8632,
  murmur3X64128Be,
} from '../src/murmur3.js'
import { makeInputs, runSuite, SIZES } from './common.js'

// Baseline BigInt MurmurHash3 x64 from filoz/agents/packages/unixfs/src/murmur3.ts
const MASK64 = 0xffff_ffff_ffff_ffffn
const C1 = 0x87c3_7b91_1142_53d5n
const C2 = 0x4cf5_ad43_2745_937fn
const FMIX1 = 0xff51_afd7_ed55_8ccdn
const FMIX2 = 0xc4ce_b9fe_1a85_ec53n
const rotl64 = (x, r) => ((x << r) | (x >> (64n - r))) & MASK64
const fmix64 = (k) => {
  k ^= k >> 33n
  k = BigInt.asUintN(64, k * FMIX1)
  k ^= k >> 33n
  k = BigInt.asUintN(64, k * FMIX2)
  k ^= k >> 33n
  return k
}
const readU64LE = (bytes, offset) => {
  const lo =
    (bytes[offset] |
      (bytes[offset + 1] << 8) |
      (bytes[offset + 2] << 16) |
      (bytes[offset + 3] << 24)) >>>
    0
  const hi =
    (bytes[offset + 4] |
      (bytes[offset + 5] << 8) |
      (bytes[offset + 6] << 16) |
      (bytes[offset + 7] << 24)) >>>
    0
  return (BigInt(hi) << 32n) | BigInt(lo)
}
const writeU64BE = (out, offset, value) => {
  const hi = Number(value >> 32n)
  const lo = Number(value & 0xffff_ffffn)
  out[offset] = (hi >>> 24) & 0xff
  out[offset + 1] = (hi >>> 16) & 0xff
  out[offset + 2] = (hi >>> 8) & 0xff
  out[offset + 3] = hi & 0xff
  out[offset + 4] = (lo >>> 24) & 0xff
  out[offset + 5] = (lo >>> 16) & 0xff
  out[offset + 6] = (lo >>> 8) & 0xff
  out[offset + 7] = lo & 0xff
}
function unixfsBigIntX64(key, outLen) {
  let h1 = 0n
  let h2 = 0n
  const length = key.length
  const tailLen = length & 15
  const end = length - tailLen
  for (let base = 0; base < end; base += 16) {
    let k1 = readU64LE(key, base)
    let k2 = readU64LE(key, base + 8)
    k1 = BigInt.asUintN(64, rotl64(BigInt.asUintN(64, k1 * C1), 31n) * C2)
    h1 ^= k1
    h1 = BigInt.asUintN(64, (rotl64(h1, 27n) + h2) * 5n + 0x52dc_e729n)
    k2 = BigInt.asUintN(64, rotl64(BigInt.asUintN(64, k2 * C2), 33n) * C1)
    h2 ^= k2
    h2 = BigInt.asUintN(64, (rotl64(h2, 31n) + h1) * 5n + 0x3849_5ab5n)
  }
  if (tailLen > 0) {
    let k1 = 0n
    let k2 = 0n
    for (let i = tailLen - 1; i >= 8; i--)
      k2 = (k2 << 8n) | BigInt(key[end + i])
    if (tailLen > 8) {
      k2 = BigInt.asUintN(64, rotl64(BigInt.asUintN(64, k2 * C2), 33n) * C1)
      h2 ^= k2
    }
    for (let i = Math.min(tailLen, 8) - 1; i >= 0; i--) {
      k1 = (k1 << 8n) | BigInt(key[end + i])
    }
    k1 = BigInt.asUintN(64, rotl64(BigInt.asUintN(64, k1 * C1), 31n) * C2)
    h1 ^= k1
  }
  const lenBig = BigInt(length)
  h1 ^= lenBig
  h2 ^= lenBig
  h1 = BigInt.asUintN(64, h1 + h2)
  h2 = BigInt.asUintN(64, h2 + h1)
  h1 = fmix64(h1)
  h2 = fmix64(h2)
  h1 = BigInt.asUintN(64, h1 + h2)
  const out = new Uint8Array(outLen)
  writeU64BE(out, 0, h1)
  if (outLen === 16) {
    h2 = BigInt.asUintN(64, h2 + h1)
    writeU64BE(out, 8, h2)
  }
  return out
}

export async function runMurmur3Bench() {
  const out8 = new Uint8Array(8)
  const out16 = new Uint8Array(16)
  const stream32 = new Murmur3X8632()

  for (const { label, bytes: size } of SIZES) {
    const { bytes, str } = makeInputs(size)

    // x86-32 (string)
    await runSuite(`MurmurHash3 x86-32 [string, ${label}]`, size, [
      ['iso-hash murmur3X8632(str)', () => murmur3X8632(str, 0)],
      [
        'iso-hash Murmur3X8632 stream(str)',
        () => stream32.reset(0).update(str).digest(),
      ],
      ['imurmurhash(str)', () => Imurmurhash(str, 0).result()],
      ['murmurhash-js v3(str)', () => murmurhashJs.murmur3(str, 0)],
      ['murmurhash3js x86.hash32(str)', () => murmurhash3js.x86.hash32(str, 0)],
      ['murmurhash v3(str)', () => murmurhash.v3(str, 0)],
    ])

    // x86-32 (Uint8Array)
    await runSuite(`MurmurHash3 x86-32 [Uint8Array, ${label}]`, size, [
      ['iso-hash murmur3X8632(u8)', () => murmur3X8632(bytes, 0)],
      [
        'iso-hash Murmur3X8632 stream(u8)',
        () => stream32.reset(0).update(bytes).digest(),
      ],
    ])

    // x64-128 & x64-64 (Uint8Array)
    await runSuite(
      `MurmurHash3 x64-128 / x64-64 [Uint8Array, ${label}]`,
      size,
      [
        ['iso-hash murmur3X64128Be(u8)', () => murmur3X64128Be(bytes, 0)],
        [
          'iso-hash murmur3X64128Be(u8, out)',
          () => murmur3X64128Be(bytes, 0, out16),
        ],
        [
          'iso-hash murmur3X6464Be(u8, out)',
          () => murmur3X6464Be(bytes, 0, out8),
        ],
        [
          '@multiformats/murmur3 (sync encode)',
          () => mfMurmur3128.encode(bytes),
        ],
        ['filoz/unixfs BigInt x64-128', () => unixfsBigIntX64(bytes, 16)],
        ['filoz/unixfs BigInt x64-64', () => unixfsBigIntX64(bytes, 8)],
      ]
    )

    // x64-128 (string)
    if (size <= 16 * 1024) {
      await runSuite(`MurmurHash3 x64-128 [string, ${label}]`, size, [
        ['iso-hash murmur3X64128Be(str)', () => murmur3X64128Be(str, 0)],
        [
          'murmurhash3js x64.hash128(str)',
          () => murmurhash3js.x64.hash128(str, 0),
        ],
      ])
    }
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await runMurmur3Bench()
}
