// @ts-nocheck
/** biome-ignore-all lint/suspicious/noConsole: benchmark */

import { Bench } from 'tinybench'

export const SIZES = [
  { label: '8 B', bytes: 8 },
  { label: '32 B', bytes: 32 },
  { label: '64 B', bytes: 64 },
  { label: '1 KiB', bytes: 1024 },
  { label: '16 KiB', bytes: 16 * 1024 },
  { label: '1 MiB', bytes: 1024 * 1024 },
]

export function makeInputs(size) {
  const bytes = new Uint8Array(size)
  const chars = new Array(size)
  for (let i = 0; i < size; i++) {
    const c = 33 + ((i * 37 + 13) % 90)
    bytes[i] = c
    chars[i] = String.fromCharCode(c)
  }
  return { bytes, str: chars.join('') }
}

export async function runSuite(title, sizeBytes, tasks, time = 200) {
  const bench = new Bench({ time, warmupTime: 50 })
  for (const [name, fn] of tasks) {
    bench.add(name, fn)
  }
  await bench.run()

  console.log(`\n=== ${title} ===`)
  const rows = bench.tasks.map((t) => {
    const res = t.result
    if (res.state === 'errored' || !res.throughput) {
      throw new Error(
        `Task "${t.name}" failed: ${res.error?.stack ?? res.error}`
      )
    }
    const hz = res.throughput.mean
    const nsPerOp = res.latency.mean * 1e6
    const mibPerSec = (hz * sizeBytes) / (1024 * 1024)
    return {
      Name: t.name,
      'ops/sec': Math.round(hz).toLocaleString('en-US'),
      'ns/op':
        nsPerOp < 1000
          ? nsPerOp.toFixed(1)
          : Math.round(nsPerOp).toLocaleString('en-US'),
      'MiB/s': mibPerSec >= 100 ? mibPerSec.toFixed(0) : mibPerSec.toFixed(1),
    }
  })
  console.table(rows)
  return rows
}
