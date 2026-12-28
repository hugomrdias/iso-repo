// @ts-nocheck
/** biome-ignore-all lint/suspicious/noConsole: benchmark */

import { runCrc32Bench } from './crc32.js'
import { runMiscBench } from './misc.js'
import { runMurmur3Bench } from './murmur3.js'
import { runXxhashBench } from './xxhash.js'

await runMurmur3Bench()
await runCrc32Bench()
await runXxhashBench()
await runMiscBench()
