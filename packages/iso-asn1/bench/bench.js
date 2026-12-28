// @ts-nocheck
/** biome-ignore-all lint/suspicious/noConsole: benchmark */

/**
 * `iso-asn1` benchmark suite (`tinybench` + V8 forced-GC alloc/op + esbuild/gzip bundle size).
 *
 * Compares `iso-asn1` against `asn1js`, `asn1.js`, `node-forge`, and `@peculiar/x509`.
 *
 * Run locally:
 *   cd packages/iso-asn1/bench && npm install && npm run bench
 */

import { generateKeyPairSync, sign as nodeSign } from 'node:crypto'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { X509Certificate as PeculiarX509 } from '@peculiar/x509'
import asn1DotJs from 'asn1.js'
import * as asn1js from 'asn1js'
import forge from 'node-forge'
import { Bench } from 'tinybench'
import {
  asn1BitString,
  asn1Boolean,
  asn1Context,
  asn1Integer,
  asn1Null,
  asn1OctetString,
  asn1Oid,
  asn1PrintableString,
  asn1Sequence,
  asn1Set,
  asn1UtcTime,
  asn1Utf8String,
  decode,
  encode,
} from '../src/index.js'
import { decodePem, encodePem } from '../src/pem.js'
import {
  decodeSpki,
  ecdsaDerToRaw,
  ecdsaRawToDer,
  encodeSpki,
  Oid,
  parseCertificate,
} from '../src/pki.js'

const pkgDir = fileURLToPath(new URL('..', import.meta.url))
const benchDir = fileURLToPath(new URL('.', import.meta.url))

// Resolve esbuild from package or root workspace (optional)
let esbuild
try {
  const pkgReq = createRequire(
    fileURLToPath(new URL('../package.json', import.meta.url))
  )
  const playwrightDir = pkgReq.resolve('playwright-test/package.json')
  esbuild = await import(createRequire(playwrightDir).resolve('esbuild'))
} catch {
  try {
    esbuild = await import('esbuild')
  } catch {
    esbuild = undefined
  }
}

// Build realistic RSA-2048 X.509v3 certificate (compatible with all libraries including node-forge)
const { publicKey: rsaPub, privateKey: rsaPriv } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
})
const rsaSpkiDer = new Uint8Array(
  rsaPub.export({ type: 'spki', format: 'der' })
)
const rsaSpkiNode = decode(rsaSpkiDer)

// Build ECDSA P-256 SPKI & signature
const subtle = globalThis.crypto.subtle
const ecPair = await subtle.generateKey(
  { name: 'ECDSA', namedCurve: 'P-256' },
  true,
  ['sign', 'verify']
)
const ecSpkiDer = new Uint8Array(
  await subtle.exportKey('spki', ecPair.publicKey)
)
const ecRawSig = new Uint8Array(
  await subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    ecPair.privateKey,
    new TextEncoder().encode('benchmark payload')
  )
)
const ecDerSig = ecdsaRawToDer(ecRawSig, 32)

const sigAlg = asn1Sequence([asn1Oid(Oid.SHA256_WITH_RSA), asn1Null()])
const issuerDn = asn1Sequence([
  asn1Set([asn1Sequence([asn1Oid(Oid.C), asn1PrintableString('US')])]),
  asn1Set([asn1Sequence([asn1Oid(Oid.O), asn1Utf8String('Example Trust CA')])]),
  asn1Set([asn1Sequence([asn1Oid(Oid.CN), asn1Utf8String('Example Root G2')])]),
])
const subjectDn = asn1Sequence([
  asn1Set([asn1Sequence([asn1Oid(Oid.C), asn1PrintableString('PT')])]),
  asn1Set([asn1Sequence([asn1Oid(Oid.O), asn1Utf8String('Iso Repo Labs')])]),
  asn1Set([
    asn1Sequence([asn1Oid(Oid.OU), asn1Utf8String('Platform Security')]),
  ]),
  asn1Set([asn1Sequence([asn1Oid(Oid.CN), asn1Utf8String('api.example.com')])]),
])
const sanVal = encode(
  asn1Sequence([
    asn1Context(2, new TextEncoder().encode('api.example.com')),
    asn1Context(2, new TextEncoder().encode('*.api.example.com')),
    asn1Context(2, new TextEncoder().encode('edge.example.com')),
    asn1Context(7, new Uint8Array([192, 0, 2, 10])),
  ])
)
const tbsNode = asn1Sequence([
  asn1Context(0, [asn1Integer(2)], true),
  asn1Integer(0x4b1d9f0123456789abcdefn),
  sigAlg,
  issuerDn,
  asn1Sequence([
    asn1UtcTime(new Date('2026-01-01T00:00:00Z')),
    asn1UtcTime(new Date('2027-01-01T00:00:00Z')),
  ]),
  subjectDn,
  rsaSpkiNode,
  asn1Context(
    3,
    [
      asn1Sequence([
        asn1Sequence([
          asn1Oid(Oid.BASIC_CONSTRAINTS),
          asn1Boolean(true),
          asn1OctetString(encode(asn1Sequence([]))),
        ]),
        asn1Sequence([
          asn1Oid(Oid.KEY_USAGE),
          asn1Boolean(true),
          asn1OctetString(encode(asn1BitString(new Uint8Array([0xa0]), 5))),
        ]),
        asn1Sequence([
          asn1Oid(Oid.EXT_KEY_USAGE),
          asn1OctetString(
            encode(
              asn1Sequence([
                asn1Oid('1.3.6.1.5.5.7.3.1'),
                asn1Oid('1.3.6.1.5.5.7.3.2'),
              ])
            )
          ),
        ]),
        asn1Sequence([asn1Oid(Oid.SUBJECT_ALT_NAME), asn1OctetString(sanVal)]),
        asn1Sequence([
          asn1Oid(Oid.SUBJECT_KEY_IDENTIFIER),
          asn1OctetString(
            encode(asn1OctetString(new Uint8Array(20).fill(0x42)))
          ),
        ]),
      ]),
    ],
    true
  ),
])
const tbsBytes = encode(tbsNode)
const rsaSig = new Uint8Array(nodeSign('sha256', tbsBytes, rsaPriv))
const certDer = encode(
  asn1Sequence([tbsNode, sigAlg, asn1BitString(rsaSig, 0)])
)
const certPem = encodePem('CERTIFICATE', certDer)
const certArrayBuffer = certDer.buffer.slice(
  certDer.byteOffset,
  certDer.byteOffset + certDer.byteLength
)
const certBinaryStr = Array.from(certDer, (b) => String.fromCharCode(b)).join(
  ''
)
const ecSpkiBuf = Buffer.from(ecSpkiDer)
const ecSpkiAb = ecSpkiDer.buffer.slice(
  ecSpkiDer.byteOffset,
  ecSpkiDer.byteOffset + ecSpkiDer.byteLength
)
const ecSpkiBinStr = Array.from(ecSpkiDer, (b) => String.fromCharCode(b)).join(
  ''
)
const ecDerSigBuf = Buffer.from(ecDerSig)
const ecDerSigAb = ecDerSig.buffer.slice(
  ecDerSig.byteOffset,
  ecDerSig.byteOffset + ecDerSig.byteLength
)
const ecPublicKeyBytes = decodeSpki(ecSpkiDer).publicKey

// asn1.js schemas
const Asn1JsSpki = asn1DotJs.define('SPKI', function () {
  this.seq().obj(
    this.key('algorithm')
      .seq()
      .obj(
        this.key('algorithm').objid(),
        this.key('parameters').optional().any()
      ),
    this.key('subjectPublicKey').bitstr()
  )
})
const Asn1JsEcdsaSig = asn1DotJs.define('EcdsaSig', function () {
  this.seq().obj(this.key('r').int(), this.key('s').int())
})

// Pre-decoded trees for encode benchmarks
const isoCertNode = decode(certDer)
const asn1jsCertObj = asn1js.fromBER(certArrayBuffer).result
const forgeCertObj = forge.asn1.fromDer(certBinaryStr)

function measureAllocPerOp(fn, iters = 2000) {
  if (typeof globalThis.gc !== 'function') {
    return Number.NaN
  }
  for (let i = 0; i < 200; i++) {
    fn()
  }
  globalThis.gc()
  const before = process.memoryUsage().heapUsed
  for (let i = 0; i < iters; i++) {
    fn()
  }
  const after = process.memoryUsage().heapUsed
  return Math.max(0, (after - before) / iters)
}

async function runSuite(title, byteSize, tasks) {
  const bench = new Bench({ time: 400, warmupTime: 100 })
  for (const [name, fn] of tasks) {
    bench.add(name, fn)
  }
  await bench.run()

  console.log(`\n=== ${title} (${byteSize} B) ===`)
  const rows = bench.tasks.map((t) => {
    const res = t.result
    if (res.state === 'errored' || !res.throughput) {
      throw new Error(
        `Task "${t.name}" failed: ${res.error?.stack ?? res.error}`
      )
    }
    const opsSec = res.throughput.mean
    const mbSec = (opsSec * byteSize) / (1024 * 1024)
    const alloc = measureAllocPerOp(
      tasks.find(([n]) => n === t.name)[1],
      opsSec > 100_000 ? 5000 : 1000
    )
    return {
      Library: t.name,
      'ops/s': Math.round(opsSec).toLocaleString('en-US'),
      'MiB/s': mbSec >= 100 ? mbSec.toFixed(0) : mbSec.toFixed(1),
      'Alloc/op': Number.isNaN(alloc)
        ? 'n/a'
        : alloc >= 1024
          ? `${(alloc / 1024).toFixed(1)} KB`
          : `${Math.round(alloc)} B`,
    }
  })
  console.table(rows)
  return rows
}

async function measureBundleSize(entryCode, resolveDir, platform = 'browser') {
  const res = await esbuild.build({
    stdin: { contents: entryCode, resolveDir, loader: 'js' },
    bundle: true,
    minify: true,
    format: 'esm',
    platform,
    write: false,
    logLevel: 'silent',
  })
  const raw = res.outputFiles[0].contents
  const gz = gzipSync(raw, { level: 9 })
  return { raw: raw.byteLength, gz: gz.byteLength }
}

console.log(
  `Node ${process.version} | RSA-2048 X.509v3 DER: ${certDer.length} B | PEM: ${certPem.length} B | EC P-256 SPKI: ${ecSpkiDer.length} B | ECDSA DER sig: ${ecDerSig.length} B`
)

await runSuite('ASN.1 DER Decode — X.509v3 Cert TLV', certDer.length, [
  ['iso-asn1 (decode)', () => decode(certDer)],
  ['node-forge (asn1.fromDer)', () => forge.asn1.fromDer(certBinaryStr)],
  ['asn1js (fromBER)', () => asn1js.fromBER(certArrayBuffer)],
])

await runSuite('X.509v3 Certificate Parse (Full)', certDer.length, [
  ['iso-asn1/pki (parseCertificate)', () => parseCertificate(certDer)],
  [
    'node-forge (certificateFromAsn1)',
    () => forge.pki.certificateFromAsn1(forge.asn1.fromDer(certBinaryStr)),
  ],
  [
    '@peculiar/x509 (new X509Certificate)',
    () => new PeculiarX509(certArrayBuffer),
  ],
])

await runSuite('ASN.1 DER Encode — X.509v3 Cert', certDer.length, [
  ['iso-asn1 (encode)', () => encode(isoCertNode)],
  ['node-forge (asn1.toDer)', () => forge.asn1.toDer(forgeCertObj)],
  ['asn1js (toBER)', () => asn1jsCertObj.toBER(false)],
])

await runSuite('PEM Decode — X.509v3 Certificate', certPem.length, [
  ['iso-asn1/pem (decodePem)', () => decodePem(certPem)],
  ['node-forge (pem.decode)', () => forge.pem.decode(certPem)],
  ['@peculiar/x509 (PEM -> X509)', () => new PeculiarX509(certPem)],
])

await runSuite('SPKI Decode — EC P-256', ecSpkiDer.length, [
  ['iso-asn1/pki (decodeSpki)', () => decodeSpki(ecSpkiDer)],
  ['asn1.js (SPKI.decode)', () => Asn1JsSpki.decode(ecSpkiBuf, 'der')],
  ['node-forge (asn1.fromDer)', () => forge.asn1.fromDer(ecSpkiBinStr)],
  ['asn1js (fromBER)', () => asn1js.fromBER(ecSpkiAb)],
])

await runSuite('SPKI Encode — EC P-256', ecSpkiDer.length, [
  [
    'iso-asn1/pki (encodeSpki)',
    () =>
      encodeSpki({
        algorithm: Oid.EC_PUBLIC_KEY,
        namedCurve: Oid.P256,
        publicKey: ecPublicKeyBytes,
      }),
  ],
])

await runSuite('ECDSA DER -> Raw P1363 (P-256)', ecDerSig.length, [
  ['iso-asn1/pki (ecdsaDerToRaw)', () => ecdsaDerToRaw(ecDerSig, 32)],
  [
    'asn1.js (EcdsaSig.decode)',
    () => Asn1JsEcdsaSig.decode(ecDerSigBuf, 'der'),
  ],
  ['asn1js (fromBER)', () => asn1js.fromBER(ecDerSigAb)],
])

await runSuite('ECDSA Raw P1363 -> DER (P-256)', ecRawSig.length, [
  ['iso-asn1/pki (ecdsaRawToDer)', () => ecdsaRawToDer(ecRawSig, 32)],
])

if (esbuild) {
  console.log('\n=== Bundle Sizes (esbuild --minify + gzip -9) ===')
  const sizeTargets = [
    ['iso-asn1 (root)', `export * from './src/index.js'`, pkgDir],
    ['iso-asn1/primitives', `export * from './src/primitives.js'`, pkgDir],
    ['iso-asn1/pem', `export * from './src/pem.js'`, pkgDir],
    ['iso-asn1/pki', `export * from './src/pki.js'`, pkgDir],
    [
      'iso-asn1 (all subpaths)',
      `export * from './src/index.js'; export * from './src/pem.js'; export * from './src/pki.js'; export * from './src/primitives.js'`,
      pkgDir,
    ],
    ['asn1js', `export * from 'asn1js'`, benchDir],
    ['asn1.js (node)', `export { default } from 'asn1.js'`, benchDir, 'node'],
    ['@peculiar/x509', `export * from '@peculiar/x509'`, benchDir],
    ['node-forge', `export { default } from 'node-forge'`, benchDir],
  ]

  const sizeRows = []
  for (const [name, code, dir, platform] of sizeTargets) {
    try {
      const { raw, gz } = await measureBundleSize(code, dir, platform)
      sizeRows.push({
        Package: name,
        'Minified (KB)': (raw / 1024).toFixed(1),
        'Gzip (KB)': (gz / 1024).toFixed(2),
      })
    } catch (err) {
      sizeRows.push({
        Package: name,
        'Minified (KB)': 'err',
        'Gzip (KB)': String(err.message).slice(0, 50),
      })
    }
  }
  console.table(sizeRows)
}
