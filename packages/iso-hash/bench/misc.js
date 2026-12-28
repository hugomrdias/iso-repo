// @ts-nocheck
/** biome-ignore-all lint/suspicious/noConsole: benchmark */

import fnv1aSindre from '@sindresorhus/fnv1a'
import siphashNpm from 'siphash'
import { fnv1a32, fnv1a64 } from '../src/fnv1a.js'
import { siphash24 } from '../src/siphash.js'
import { makeInputs, runSuite, SIZES } from './common.js'

export async function runMiscBench() {
  const keyBytes = new Uint8Array(16).map((_, i) => i)
  const keyWords = [0x03020100, 0x07060504, 0x0b0a0908, 0x0f0e0d0c]

  for (const { label, bytes: size } of SIZES) {
    const { bytes, str } = makeInputs(size)

    await runSuite(`FNV-1a [Uint8Array & string, ${label}]`, size, [
      ['iso-hash fnv1a32(u8)', () => fnv1a32(bytes)],
      ['iso-hash fnv1a32(str)', () => fnv1a32(str)],
      ['iso-hash fnv1a64(u8)', () => fnv1a64(bytes)],
      ['iso-hash fnv1a64(str)', () => fnv1a64(str)],
      ...(size <= 16 * 1024
        ? [
            [
              '@sindresorhus/fnv1a 32(u8)',
              () => fnv1aSindre(bytes, { size: 32 }),
            ],
            [
              '@sindresorhus/fnv1a 32(str)',
              () => fnv1aSindre(str, { size: 32 }),
            ],
            [
              '@sindresorhus/fnv1a 64(u8)',
              () => fnv1aSindre(bytes, { size: 64 }),
            ],
            [
              '@sindresorhus/fnv1a 64(str)',
              () => fnv1aSindre(str, { size: 64 }),
            ],
          ]
        : []),
    ])

    await runSuite(`SipHash-2-4 [Uint8Array & string, ${label}]`, size, [
      ['iso-hash siphash24(u8)', () => siphash24(bytes, keyBytes)],
      ['iso-hash siphash24(str)', () => siphash24(str, keyBytes)],
      ['siphash npm(u8)', () => siphashNpm.hash(keyWords, bytes)],
      ['siphash npm(str)', () => siphashNpm.hash(keyWords, str)],
    ])
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await runMiscBench()
}
