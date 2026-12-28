// @ts-nocheck
/** biome-ignore-all lint/suspicious/noConsole: benchmark */

import { crc32 as nodeZlibCrc32 } from 'node:zlib'
import { crc32 as rsCrc32, crc32c as rsCrc32c } from '@node-rs/crc32'
import adler32Npm from 'adler-32'
import crcNpm from 'crc'
import crc32Npm from 'crc-32'
import { adler32 } from '../src/adler32.js'
import { crc32, crc32c } from '../src/crc32.js'
import { makeInputs, runSuite, SIZES } from './common.js'

export async function runCrc32Bench() {
  for (const { label, bytes: size } of SIZES) {
    const { bytes, str } = makeInputs(size)

    await runSuite(`CRC-32 IEEE [Uint8Array, ${label}]`, size, [
      ['iso-hash crc32(u8)', () => crc32(bytes)],
      ['crc-32 buf(u8)', () => crc32Npm.buf(bytes) >>> 0],
      ['crc crc32(u8)', () => crcNpm.crc32(bytes)],
      ['node:zlib crc32(u8) [native]', () => nodeZlibCrc32(bytes)],
      ['@node-rs/crc32 [native N-API]', () => rsCrc32(bytes)],
    ])

    await runSuite(`CRC-32 IEEE [string, ${label}]`, size, [
      ['iso-hash crc32(str)', () => crc32(str)],
      ['crc-32 str(str)', () => crc32Npm.str(str) >>> 0],
      ['crc crc32(str)', () => crcNpm.crc32(str)],
      ['node:zlib crc32(str) [native]', () => nodeZlibCrc32(str)],
    ])

    await runSuite(`CRC-32C Castagnoli [Uint8Array, ${label}]`, size, [
      ['iso-hash crc32c(u8)', () => crc32c(bytes)],
      ['@node-rs/crc32 crc32c [native N-API]', () => rsCrc32c(bytes)],
    ])

    await runSuite(`Adler-32 [Uint8Array & string, ${label}]`, size, [
      ['iso-hash adler32(u8)', () => adler32(bytes)],
      ['adler-32 buf(u8)', () => adler32Npm.buf(bytes) >>> 0],
      ['iso-hash adler32(str)', () => adler32(str)],
      ['adler-32 str(str)', () => adler32Npm.str(str) >>> 0],
    ])
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await runCrc32Bench()
}
