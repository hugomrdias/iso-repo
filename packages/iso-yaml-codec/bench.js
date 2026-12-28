/** biome-ignore-all lint/suspicious/noConsole: benchmark output */

import { performance } from 'node:perf_hooks'
import v8 from 'node:v8'
import { parse, parseAll, stringify } from './src/index.js'

const smallConfig = `
name: iso-service
version: 2.4.1
port: 8080
debug: false
timeout: 30.5
database:
  host: db.internal.example.com
  port: 5432
  ssl: true
  pool:
    min: 2
    max: 16
features:
  - auth-v2
  - rate-limit
  - metrics
logging:
  level: info
  format: json
  redact:
    - authorization
    - cookie
    - x-api-key
`

const ciJobs = []
for (let i = 0; i < 18; i++) {
  ciJobs.push(`  job-${i}:
    name: Build & Test Matrix ${i}
    runs-on: ubuntu-latest
    timeout-minutes: 25
    env:
      NODE_ENV: test
      CI: "true"
      SHARD_INDEX: ${i}
      SHARD_TOTAL: 18
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: pnpm/action-setup@v4
        with:
          version: 12
      - name: Run checks and tests
        run: |
          pnpm install --frozen-lockfile
          pnpm --filter pkg-${i} run lint
          pnpm --filter pkg-${i} run test
          echo "Finished shard ${i}"`)
}
const mediumCi = `name: Continuous Integration
on:
  push:
    branches: [main, release]
  pull_request:
    branches: [main]
concurrency:
  group: ci-workflow-main
  cancel-in-progress: true
jobs:
${ciJobs.join('\n')}
`

const largePaths = []
for (let i = 0; i < 200; i++) {
  largePaths.push(`  /api/v1/resources/item-${i}:
    get:
      operationId: getItem${i}
      summary: Fetch resource item ${i}
      deprecated: false
      tags:
        - resources
        - group-${i % 10}
      parameters:
        - name: id
          in: path
          required: true
          schema:
            type: string
            minLength: 1
            maxLength: 64
        - name: expand
          in: query
          required: false
          schema:
            type: boolean
            default: false
      responses:
        "200":
          description: Successful response for item ${i}
          content:
            application/json:
              schema:
                type: object
                properties:
                  id:
                    type: string
                  count:
                    type: integer
                  ratio:
                    type: number
                  active:
                    type: boolean
        "404":
          description: Resource not found`)
}
const largeOpenApi = `openapi: 3.1.0
info:
  title: Example Platform API
  version: 1.0.0
  description: Large OpenAPI benchmark document
servers:
  - url: https://api.example.com/v1
paths:
${largePaths.join('\n')}
`

const k8sDocs = []
for (let i = 0; i < 50; i++) {
  k8sDocs.push(`---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: worker-${i}
  namespace: production
  labels:
    app: worker-${i}
    tier: backend
    shard: "${i}"
spec:
  replicas: ${(i % 5) + 1}
  selector:
    matchLabels:
      app: worker-${i}
  template:
    metadata:
      labels:
        app: worker-${i}
    spec:
      containers:
        - name: main
          image: ghcr.io/example/worker:1.${i}.0
          ports:
            - containerPort: 8080
              protocol: TCP
          env:
            - name: LOG_LEVEL
              value: info
            - name: MAX_CONCURRENCY
              value: "32"
          resources:
            limits:
              cpu: "500m"
              memory: "256Mi"
            requests:
              cpu: "100m"
              memory: "128Mi"
          args:
            - --serve
            - --port=8080`)
}
const multiDocK8s = `${k8sDocs.join('\n')}\n`

const parsedMedium = parse(mediumCi)
const parsedLarge = parse(largeOpenApi)

/**
 * Measure throughput (MB/s) and V8 heap allocation (KB/op) for `fn`.
 *
 * @param {string} label
 * @param {number} bytes
 * @param {() => unknown} fn
 * @param {number} [durationMs]
 */
function bench(label, bytes, fn, durationMs = 300) {
  for (let i = 0; i < 50; i++) fn()
  const t0 = performance.now()
  let ops = 0
  let sink
  while (performance.now() - t0 < durationMs) {
    sink = fn()
    ops++
  }
  const elapsedSec = (performance.now() - t0) / 1000
  const mbPerSec = (ops * bytes) / (1024 * 1024) / elapsedSec

  const allocRuns = Math.max(10, Math.min(400, Math.floor(ops / 2)))
  const before = v8.getHeapStatistics().total_allocated_bytes ?? 0
  for (let i = 0; i < allocRuns; i++) sink = fn()
  const after = v8.getHeapStatistics().total_allocated_bytes ?? 0
  if (sink === Symbol.for('never')) console.log(sink)

  const kbPerOp = after > before ? (after - before) / allocRuns / 1024 : 0
  const memStr =
    kbPerOp > 0 ? `${kbPerOp.toFixed(1).padStart(8)} KB/op` : '     n/a'
  console.log(
    `  ${label.padEnd(38)} ${mbPerSec.toFixed(1).padStart(7)} MB/s  ${memStr}`
  )
}

console.log(
  `iso-yaml-codec benchmark (${process.versions.bun ? `Bun ${process.versions.bun}` : `Node ${process.version}`})\n`
)
bench('Parse: Small config (316 B)', Buffer.byteLength(smallConfig), () =>
  parse(smallConfig)
)
bench('Parse: Medium CI (9.7 KB)', Buffer.byteLength(mediumCi), () =>
  parse(mediumCi)
)
bench('Parse: Large OpenAPI (195 KB)', Buffer.byteLength(largeOpenApi), () =>
  parse(largeOpenApi)
)
bench(
  'ParseAll: K8s stream (50 docs, 41 KB)',
  Buffer.byteLength(multiDocK8s),
  () => parseAll(multiDocK8s)
)
bench('Stringify: Medium CI (9.7 KB)', Buffer.byteLength(mediumCi), () =>
  stringify(parsedMedium)
)
bench(
  'Stringify: Large OpenAPI (195 KB)',
  Buffer.byteLength(largeOpenApi),
  () => stringify(parsedLarge)
)
