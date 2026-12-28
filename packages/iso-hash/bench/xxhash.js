// @ts-nocheck
/** biome-ignore-all lint/suspicious/noConsole: benchmark */

import {
  xxh3 as rsXxh3,
  xxh32 as rsXxh32,
  xxh64 as rsXxh64,
} from '@node-rs/xxhash'
import { xxHash32 as jsXxh32 } from 'js-xxhash'
import xxh3TsPkg from 'xxh3-ts'

const xxh3Ts = xxh3TsPkg.XXH64

import xxhashWasmInit from 'xxhash-wasm'
import xxhashjs from 'xxhashjs'
import { xxh32, xxh64, xxh364 } from '../src/xxhash.js'
import { makeInputs, runSuite, SIZES } from './common.js'

export async function runXxhashBench() {
  const wasm = await xxhashWasmInit()

  for (const { label, bytes: size } of SIZES) {
    const { bytes, str } = makeInputs(size)
    const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)

    await runSuite(`xxHash32 [Uint8Array, ${label}]`, size, [
      ['iso-hash xxh32(u8)', () => xxh32(bytes, 0)],
      ['xxhash-wasm h32Raw(u8)', () => wasm.h32Raw(bytes, 0)],
      ['xxhashjs h32(buf)', () => xxhashjs.h32(buf, 0).toNumber()],
      ['@node-rs/xxhash xxh32 [native N-API]', () => rsXxh32(bytes, 0)],
    ])

    await runSuite(`xxHash32 [string, ${label}]`, size, [
      ['iso-hash xxh32(str)', () => xxh32(str, 0)],
      ['xxhash-wasm h32(str)', () => wasm.h32(str, 0)],
      ['js-xxhash xxHash32(str)', () => jsXxh32(str, 0)],
      ['xxhashjs h32(str)', () => xxhashjs.h32(str, 0).toNumber()],
      ['@node-rs/xxhash xxh32(str) [native]', () => rsXxh32(str, 0)],
    ])

    await runSuite(`xxHash64 & XXH3-64 [Uint8Array, ${label}]`, size, [
      ['iso-hash xxh64(u8)', () => xxh64(bytes, 0)],
      ['iso-hash xxh364(u8)', () => xxh364(bytes, 0)],
      ['xxhash-wasm h64Raw(u8)', () => wasm.h64Raw(bytes, 0n)],
      ...(size <= 16 * 1024
        ? [
            ['xxhashjs h64(buf)', () => xxhashjs.h64(buf, 0).toString(16)],
            ['xxh3-ts XXH64(buf)', () => xxh3Ts(buf)],
          ]
        : []),
      ['@node-rs/xxhash xxh64 [native N-API]', () => rsXxh64(bytes, 0n)],
      [
        '@node-rs/xxhash xxh3.xxh64 [native N-API]',
        () => rsXxh3.xxh64(bytes, 0n),
      ],
    ])
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await runXxhashBench()
}
