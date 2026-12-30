import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { crc32 } from 'iso-hash/crc32'
import {
  normalizeEntryName,
  openZip,
  readZipStream,
  unzip,
  ZipError,
  zip,
} from '../src/index.js'

const enc = new TextEncoder()

/**
 * Build a minimal raw single-entry ZIP archive with full control over header
 * fields for crafting adversarial & malformed security test vectors.
 *
 * @param {object} opts
 * @param {Uint8Array} [opts.lfhName]
 * @param {Uint8Array} [opts.cdName]
 * @param {number} [opts.lfhMethod]
 * @param {number} [opts.cdMethod]
 * @param {number} [opts.lfhFlags]
 * @param {number} [opts.cdFlags]
 * @param {number} [opts.lfhCrc]
 * @param {number} [opts.cdCrc]
 * @param {number} [opts.lfhComp]
 * @param {number} [opts.cdComp]
 * @param {number} [opts.lfhUncomp]
 * @param {number} [opts.cdUncomp]
 * @param {Uint8Array} [opts.payload]
 * @param {Uint8Array} [opts.lfhExtra]
 * @param {Uint8Array} [opts.cdExtra]
 * @param {number} [opts.diskStart]
 * @param {number} [opts.eocdDisk]
 * @param {number} [opts.eocdCdDisk]
 * @param {number} [opts.eocdDiskEntries]
 */
function craftSingleEntryZip(opts) {
  const payload = opts.payload ?? enc.encode('hello')
  const lfhName = opts.lfhName ?? enc.encode('test.txt')
  const cdName = opts.cdName ?? lfhName
  const lfhExtra = opts.lfhExtra ?? new Uint8Array(0)
  const cdExtra = opts.cdExtra ?? new Uint8Array(0)
  const crc = crc32(payload)

  const lfh = new Uint8Array(30 + lfhName.length + lfhExtra.length)
  const lv = new DataView(lfh.buffer)
  lv.setUint32(0, 0x04034b50, true)
  lv.setUint16(4, 20, true)
  lv.setUint16(6, opts.lfhFlags ?? 0x0800, true)
  lv.setUint16(8, opts.lfhMethod ?? 0, true)
  lv.setUint32(14, opts.lfhCrc ?? crc, true)
  lv.setUint32(18, opts.lfhComp ?? payload.length, true)
  lv.setUint32(22, opts.lfhUncomp ?? payload.length, true)
  lv.setUint16(26, lfhName.length, true)
  lv.setUint16(28, lfhExtra.length, true)
  lfh.set(lfhName, 30)
  lfh.set(lfhExtra, 30 + lfhName.length)

  const cdOffset = lfh.length + payload.length
  const cdfh = new Uint8Array(46 + cdName.length + cdExtra.length)
  const cv = new DataView(cdfh.buffer)
  cv.setUint32(0, 0x02014b50, true)
  cv.setUint16(4, 20, true)
  cv.setUint16(6, 20, true)
  cv.setUint16(8, opts.cdFlags ?? 0x0800, true)
  cv.setUint16(10, opts.cdMethod ?? 0, true)
  cv.setUint32(16, opts.cdCrc ?? crc, true)
  cv.setUint32(20, opts.cdComp ?? payload.length, true)
  cv.setUint32(24, opts.cdUncomp ?? payload.length, true)
  cv.setUint16(28, cdName.length, true)
  cv.setUint16(30, cdExtra.length, true)
  cv.setUint16(34, opts.diskStart ?? 0, true)
  cv.setUint32(42, 0, true)
  cdfh.set(cdName, 46)
  cdfh.set(cdExtra, 46 + cdName.length)

  const eocd = new Uint8Array(22)
  const ev = new DataView(eocd.buffer)
  ev.setUint32(0, 0x06054b50, true)
  ev.setUint16(4, opts.eocdDisk ?? 0, true)
  ev.setUint16(6, opts.eocdCdDisk ?? 0, true)
  ev.setUint16(8, opts.eocdDiskEntries ?? 1, true)
  ev.setUint16(10, 1, true)
  ev.setUint32(12, cdfh.length, true)
  ev.setUint32(16, cdOffset, true)

  const out = new Uint8Array(
    lfh.length + payload.length + cdfh.length + eocd.length
  )
  out.set(lfh, 0)
  out.set(payload, lfh.length)
  out.set(cdfh, cdOffset)
  out.set(eocd, cdOffset + cdfh.length)
  return out
}

describe('iso-zip-codec security & malformed archives', () => {
  it('rejects Zip Slip paths and unsafe filenames on normalize, write, and read without leaking names', async () => {
    const unsafeNames = [
      '',
      '/',
      '/etc/passwd',
      '//server/share/file.txt',
      '\\\\server\\share\\file.txt',
      '../secret.txt',
      'a/../b.txt',
      'a/..',
      '..',
      '.',
      './a.txt',
      'a/./b.txt',
      'a\\b.txt',
      'C:foo.txt',
      'C:/Windows/win.ini',
      'c:evil',
      'a//b.txt',
      'dir//',
      'has\0nul.txt',
      'has\nnewline.txt',
      'has\ttab.txt',
      'file.txt:ads',
      'dir/sub:stream',
      'trailing-dot.',
      'dir./file.txt',
      'trailing-space ',
      'dir /file.txt',
      'CON',
      'prn.txt',
      'nested/AUX',
      'NUL.tar.gz',
      'com1',
      'LPT9.xml',
      'NUL .txt',
      'CON  .log',
      'COM\u00b9.txt',
      'LPT\u00b2.xml',
      'com\u00b3',
      '\ud800bad.txt',
      'bad\udfff.txt',
    ]

    for (const bad of unsafeNames) {
      assert.throws(
        () => normalizeEntryName(bad),
        (err) => {
          assert.ok(ZipError.is(err))
          assert.equal(err.code, 'ERR_ZIP_INVALID_NAME')
          // Privacy & log-injection safety: raw untrusted path must NEVER appear in error message
          if (bad.length > 2) {
            assert.equal(err.message.includes(bad), false)
          }
          return true
        },
        `Expected ERR_ZIP_INVALID_NAME for ${JSON.stringify(bad)}`
      )

      await assert.rejects(
        () => zip([{ name: bad, data: 'x' }]),
        (err) => ZipError.is(err) && err.code === 'ERR_ZIP_INVALID_NAME'
      )

      if (bad.length > 0 && bad.isWellFormed()) {
        const crafted = craftSingleEntryZip({ lfhName: enc.encode(bad) })
        await assert.rejects(
          () => openZip(crafted),
          (err) => ZipError.is(err) && err.code === 'ERR_ZIP_INVALID_NAME'
        )
        await assert.rejects(
          async () => {
            for await (const _e of readZipStream(crafted)) {
              // should reject before yielding
            }
          },
          (err) => ZipError.is(err) && err.code === 'ERR_ZIP_INVALID_NAME'
        )
      }
    }

    // Raw WTF-8 / CESU-8 lone surrogate bytes in archive header with UTF-8 flag -> ERR_ZIP_INVALID_NAME
    const loneSurrogateBytes = new Uint8Array([
      0xed, 0xa0, 0x80, 0x2e, 0x74, 0x78, 0x74,
    ])
    const badUtf8Zip = craftSingleEntryZip({
      lfhName: loneSurrogateBytes,
      cdName: loneSurrogateBytes,
      lfhFlags: 0x0800,
      cdFlags: 0x0800,
    })
    await assert.rejects(
      () => openZip(badUtf8Zip),
      (err) => ZipError.is(err) && err.code === 'ERR_ZIP_INVALID_NAME'
    )
  })

  it('rejects duplicate, canonical (case / NFC), and file-vs-directory collisions by default', async () => {
    const cases = [
      ['a.txt', 'a.txt'],
      ['Foo.txt', 'foo.txt'],
      ['caf\u00e9.txt', 'cafe\u0301.txt'],
      ['\u03c3.txt', '\u03c2.txt'], // Greek σ vs ς Unicode case-folding
      ['\u1e9e.txt', '\u00df.txt'], // German ẞ vs ß Unicode case-folding
      ['\u00df.txt', 'ss.txt'], // ß vs ss
      ['item', 'item/'],
      ['dir', 'dir/file.txt'],
      ['dir/file.txt', 'dir'],
    ]

    for (const [n1, n2] of cases) {
      await assert.rejects(
        () =>
          zip([
            { name: n1, data: n1.endsWith('/') ? undefined : '1' },
            { name: n2, data: n2.endsWith('/') ? undefined : '2' },
          ]),
        (err) => ZipError.is(err) && err.code === 'ERR_ZIP_DUPLICATE_ENTRY',
        `Expected duplicate rejection for ${n1} vs ${n2}`
      )
    }

    // Opt-in allowCaseCollisions permits case variants while still rejecting exact duplicates
    const caseZip = await zip(
      [
        { name: 'Readme.md', data: 'upper' },
        { name: 'readme.md', data: 'lower' },
      ],
      { allowCaseCollisions: true }
    )
    // Default reader rejects case collision
    await assert.rejects(
      () => openZip(caseZip),
      (err) => ZipError.is(err) && err.code === 'ERR_ZIP_DUPLICATE_ENTRY'
    )
    // Opt-in reader accepts it
    const out = await unzip(caseZip, { allowCaseCollisions: true })
    assert.equal(new TextDecoder().decode(out['Readme.md']), 'upper')
    assert.equal(new TextDecoder().decode(out['readme.md']), 'lower')
  })

  it('defends against ZIP bombs (ratio, maxEntryBytes, cumulative maxDecompressedBytes, and deceptive headers)', async () => {
    // 1. High-ratio bomb (256 KiB of zeros compresses to ~260 bytes -> ratio ~1000x)
    const zeros = new Uint8Array(256 * 1024)
    const bombZip = await zip([{ name: 'bomb.bin', data: zeros }], {
      method: 'deflate',
    })
    assert.ok(bombZip.byteLength < 1024)

    // Default maxCompressionRatio (100) rejects it
    await assert.rejects(
      () => unzip(bombZip),
      (err) =>
        ZipError.is(err) &&
        err.code === 'ERR_ZIP_LIMIT_EXCEEDED' &&
        err.limit === 'maxCompressionRatio'
    )

    // 2. Deceptive header bomb: tamper BOTH LFH and CD uncompressedSize to claim only 10 bytes!
    // Upfront check sees 10 bytes (passes), but LIVE decompression MUST catch it!
    const deceptive = bombZip.slice()
    const dv = new DataView(deceptive.buffer)
    // Patch LFH uncompressedSize at offset 22
    dv.setUint32(22, 10, true)
    // Locate CDFH signature PK\x01\x02
    let cdPos = -1
    for (let i = 0; i < deceptive.length - 4; i++) {
      if (dv.getUint32(i, true) === 0x02014b50) {
        cdPos = i
        break
      }
    }
    assert.ok(cdPos > 0)
    dv.setUint32(cdPos + 24, 10, true)

    await assert.rejects(
      () => unzip(deceptive, { limits: { maxEntryBytes: 32 * 1024 } }),
      (err) =>
        ZipError.is(err) &&
        (err.code === 'ERR_ZIP_LIMIT_EXCEEDED' ||
          err.code === 'ERR_ZIP_SIZE_MISMATCH')
    )

    // Also caught in readZipStream live decompression!
    await assert.rejects(
      async () => {
        for await (const entry of readZipStream(deceptive, {
          limits: { maxEntryBytes: 32 * 1024 },
        })) {
          await entry.bytes()
        }
      },
      (err) =>
        ZipError.is(err) &&
        (err.code === 'ERR_ZIP_LIMIT_EXCEEDED' ||
          err.code === 'ERR_ZIP_SIZE_MISMATCH')
    )

    // 3. Cumulative maxDecompressedBytes across multiple small entries
    const multiZip = await zip([
      { name: '1.bin', data: new Uint8Array(6000).fill(1), method: 'store' },
      { name: '2.bin', data: new Uint8Array(6000).fill(2), method: 'store' },
    ])
    await assert.rejects(
      () => unzip(multiZip, { limits: { maxDecompressedBytes: 10_000 } }),
      (err) =>
        ZipError.is(err) &&
        err.code === 'ERR_ZIP_LIMIT_EXCEEDED' &&
        err.limit === 'maxDecompressedBytes'
    )

    // openZip allows opening the archive and selectively reading ONE 6000-byte entry,
    // then rejects reading the second entry once cumulative budget exceeds 10_000!
    const arch = await openZip(multiZip, {
      limits: { maxDecompressedBytes: 10_000 },
    })
    assert.equal((await arch.get('1.bin')?.bytes())?.byteLength, 6000)
    const e2 = arch.get('2.bin')
    assert.ok(e2)
    await assert.rejects(
      () => e2.bytes(),
      (err) =>
        ZipError.is(err) &&
        err.code === 'ERR_ZIP_LIMIT_EXCEEDED' &&
        err.limit === 'maxDecompressedBytes'
    )

    // 4. maxEntries, maxCentralDirectoryBytes, maxCommentBytes, maxNameBytes
    await assert.rejects(
      () => openZip(multiZip, { limits: { maxEntries: 1 } }),
      (err) =>
        ZipError.is(err) &&
        err.code === 'ERR_ZIP_LIMIT_EXCEEDED' &&
        err.limit === 'maxEntries'
    )
    await assert.rejects(
      () => openZip(multiZip, { limits: { maxCentralDirectoryBytes: 10 } }),
      (err) =>
        ZipError.is(err) &&
        err.code === 'ERR_ZIP_LIMIT_EXCEEDED' &&
        err.limit === 'maxCentralDirectoryBytes'
    )
    await assert.rejects(
      () => openZip(multiZip, { limits: { maxNameBytes: 3 } }),
      (err) =>
        ZipError.is(err) &&
        err.code === 'ERR_ZIP_LIMIT_EXCEEDED' &&
        err.limit === 'maxNameBytes'
    )
  })

  it('rejects overlapping entries, LFH-vs-CD header mismatches, and corrupt CRC-32', async () => {
    // 1. Overlapping entry offsets: two CD entries pointing to offset 0
    const base = await zip([
      { name: 'a.txt', data: 'alpha', method: 'store' },
      { name: 'b.txt', data: 'bravo', method: 'store' },
    ])
    const overlap = base.slice()
    const ov = new DataView(overlap.buffer)
    let firstCd = -1
    let secondCd = -1
    for (let i = 0; i < overlap.length - 4; i++) {
      if (ov.getUint32(i, true) === 0x02014b50) {
        if (firstCd === -1) firstCd = i
        else {
          secondCd = i
          break
        }
      }
    }
    assert.ok(firstCd > 0 && secondCd > firstCd)
    // Point second CD entry at offset 0 (same as first entry!)
    ov.setUint32(secondCd + 42, 0, true)
    await assert.rejects(
      () => openZip(overlap),
      (err) => ZipError.is(err) && err.code === 'ERR_ZIP_OVERLAPPING_ENTRIES'
    )

    // 2. LFH vs CD name mismatch (same byte length, different content)
    const nameMismatch = craftSingleEntryZip({
      lfhName: enc.encode('local.txt'),
      cdName: enc.encode('other.txt'),
    })
    const nmArch = await openZip(nameMismatch)
    const nmEntry = nmArch.get('other.txt')
    assert.ok(nmEntry)
    await assert.rejects(
      () => nmEntry.bytes(),
      (err) => ZipError.is(err) && err.code === 'ERR_ZIP_HEADER_MISMATCH'
    )

    // 3. LFH vs CD CRC mismatch
    const crcHeaderMismatch = craftSingleEntryZip({
      lfhCrc: 0xdeadbeef,
    })
    const chmArch = await openZip(crcHeaderMismatch)
    const chmEntry = chmArch.get('test.txt')
    assert.ok(chmEntry)
    await assert.rejects(
      () => chmEntry.bytes(),
      (err) => ZipError.is(err) && err.code === 'ERR_ZIP_HEADER_MISMATCH'
    )

    // 4. Corrupt CRC-32 (both LFH and CD agree on wrong CRC, STORE and DEFLATE)
    const badCrcStore = craftSingleEntryZip({
      lfhCrc: 0x12345678,
      cdCrc: 0x12345678,
    })
    await assert.rejects(
      () => unzip(badCrcStore),
      (err) => ZipError.is(err) && err.code === 'ERR_ZIP_CRC_MISMATCH'
    )
    // Also caught by streaming .stream()
    const badCrcArch = await openZip(badCrcStore)
    const badCrcEntry = badCrcArch.get('test.txt')
    assert.ok(badCrcEntry)
    await assert.rejects(
      async () => {
        const reader = badCrcEntry.stream().getReader()
        while (!(await reader.read()).done) {
          // drain
        }
      },
      (err) => ZipError.is(err) && err.code === 'ERR_ZIP_CRC_MISMATCH'
    )

    // Corrupt DEFLATE payload (bit-flipped CRC)
    const validDeflate = await zip(
      [{ name: 'd.txt', data: 'deflate crc check payload' }],
      { method: 'deflate' }
    )
    const corruptDeflate = validDeflate.slice()
    const cdv = new DataView(corruptDeflate.buffer)
    cdv.setUint32(14, cdv.getUint32(14, true) ^ 1, true)
    for (let i = 0; i < corruptDeflate.length - 4; i++) {
      if (cdv.getUint32(i, true) === 0x02014b50) {
        cdv.setUint32(i + 16, cdv.getUint32(i + 16, true) ^ 1, true)
        break
      }
    }
    await assert.rejects(
      () => unzip(corruptDeflate),
      (err) => ZipError.is(err) && err.code === 'ERR_ZIP_CRC_MISMATCH'
    )
  })

  it('rejects encrypted entries, unsupported methods, multi-disk archives, and truncated inputs', async () => {
    // Encrypted flag bit 0
    await assert.rejects(
      () => openZip(craftSingleEntryZip({ lfhFlags: 0x0001, cdFlags: 0x0001 })),
      (err) => ZipError.is(err) && err.code === 'ERR_ZIP_UNSUPPORTED_ENCRYPTION'
    )
    // WinZip AES method 99
    await assert.rejects(
      () => openZip(craftSingleEntryZip({ lfhMethod: 99, cdMethod: 99 })),
      (err) => ZipError.is(err) && err.code === 'ERR_ZIP_UNSUPPORTED_ENCRYPTION'
    )
    // Unsupported method (e.g. BZIP2 = 12)
    await assert.rejects(
      () => openZip(craftSingleEntryZip({ lfhMethod: 12, cdMethod: 12 })),
      (err) => ZipError.is(err) && err.code === 'ERR_ZIP_UNSUPPORTED_METHOD'
    )
    // Multi-disk EOCD
    await assert.rejects(
      () => openZip(craftSingleEntryZip({ eocdDisk: 1 })),
      (err) => ZipError.is(err) && err.code === 'ERR_ZIP_UNSUPPORTED_MULTIDISK'
    )
    // Multi-disk CD entry diskStart
    await assert.rejects(
      () => openZip(craftSingleEntryZip({ diskStart: 1 })),
      (err) => ZipError.is(err) && err.code === 'ERR_ZIP_UNSUPPORTED_MULTIDISK'
    )
    // Truncated / non-ZIP
    await assert.rejects(
      () => openZip(new Uint8Array([1, 2, 3, 4])),
      (err) => ZipError.is(err) && err.code === 'ERR_ZIP_INVALID_ARCHIVE'
    )
    const good = await zip([{ name: 'a.txt', data: 'abcdef' }])
    await assert.rejects(
      () => openZip(good.subarray(0, good.byteLength - 5)),
      (err) => ZipError.is(err) && err.code === 'ERR_ZIP_INVALID_ARCHIVE'
    )
    await assert.rejects(
      async () => {
        for await (const entry of readZipStream(good.subarray(0, 32))) {
          await entry.bytes()
        }
      },
      (err) => ZipError.is(err) && err.code === 'ERR_ZIP_TRUNCATED'
    )
  })

  it('prevents prototype pollution in unzip() and handles CP437 / Unicode Path extra field 0x7075', async () => {
    const protoZip = await zip([
      { name: '__proto__', data: 'safe-1' },
      { name: 'constructor', data: 'safe-2' },
      { name: 'prototype', data: 'safe-3' },
    ])
    const out = await unzip(protoZip)
    assert.equal(Object.getPrototypeOf(out), Object.prototype)
    const protoKey = '__proto__'
    assert.equal(
      new TextDecoder().decode(
        Object.getOwnPropertyDescriptor(out, protoKey)?.value
      ),
      'safe-1'
    )
    assert.equal(
      new TextDecoder().decode(
        Object.getOwnPropertyDescriptor(out, 'constructor')?.value
      ),
      'safe-2'
    )
    assert.equal(
      new TextDecoder().decode(
        Object.getOwnPropertyDescriptor(out, 'prototype')?.value
      ),
      'safe-3'
    )
    assert.equal('polluted' in {}, false)

    // Legacy CP437 filename (bit 11 unset, byte 0x82 = 'é')
    const cp437Name = new Uint8Array([
      0x63, 0x61, 0x66, 0x82, 0x2e, 0x74, 0x78, 0x74,
    ])
    const cp437Zip = craftSingleEntryZip({
      lfhName: cp437Name,
      cdName: cp437Name,
      lfhFlags: 0,
      cdFlags: 0,
    })
    const arch = await openZip(cp437Zip)
    assert.equal(arch.entries[0].name, 'café.txt')
    // strictUtf8 rejects invalid UTF-8 even without bit 11
    await assert.rejects(
      () => openZip(cp437Zip, { strictUtf8: true }),
      (err) => ZipError.is(err) && err.code === 'ERR_ZIP_INVALID_NAME'
    )

    // Info-ZIP Unicode Path Extra Field (0x7075) overrides legacy name when CRC matches
    const utf8Override = enc.encode('override-日本語.txt')
    const extra7075 = new Uint8Array(4 + 1 + 4 + utf8Override.length)
    const ev = new DataView(extra7075.buffer)
    ev.setUint16(0, 0x7075, true)
    ev.setUint16(2, 1 + 4 + utf8Override.length, true)
    extra7075[4] = 1
    ev.setUint32(5, crc32(cp437Name), true)
    extra7075.set(utf8Override, 9)

    const uniZip = craftSingleEntryZip({
      lfhName: cp437Name,
      cdName: cp437Name,
      lfhFlags: 0,
      cdFlags: 0,
      cdExtra: extra7075,
    })
    const uniArch = await openZip(uniZip)
    assert.equal(uniArch.entries[0].name, 'override-日本語.txt')

    // Local 0x7075 Unicode Path disagreeing with central name -> ERR_ZIP_HEADER_MISMATCH
    const badLocalOverride = enc.encode('evil-local.txt')
    const badLocalExtra = new Uint8Array(4 + 1 + 4 + badLocalOverride.length)
    const bev = new DataView(badLocalExtra.buffer)
    bev.setUint16(0, 0x7075, true)
    bev.setUint16(2, 1 + 4 + badLocalOverride.length, true)
    badLocalExtra[4] = 1
    bev.setUint32(5, crc32(cp437Name), true)
    badLocalExtra.set(badLocalOverride, 9)

    const mismatchUniZip = craftSingleEntryZip({
      lfhName: cp437Name,
      cdName: cp437Name,
      lfhFlags: 0,
      cdFlags: 0,
      lfhExtra: badLocalExtra,
      cdExtra: extra7075,
    })
    const mArch = await openZip(mismatchUniZip)
    const mEntry = mArch.entries[0]
    await assert.rejects(
      () => mEntry.bytes(),
      (err) => ZipError.is(err) && err.code === 'ERR_ZIP_HEADER_MISMATCH'
    )

    // Leading UTF-8 BOM in filename is preserved verbatim (ignoreBOM: true)
    const bomZip = await zip([{ name: '\ufeffbom.txt', data: 'bom-ok' }])
    const bomArch = await openZip(bomZip)
    assert.equal(bomArch.entries[0].name, '\ufeffbom.txt')
    assert.equal(await bomArch.get('\ufeffbom.txt')?.text(), 'bom-ok')
  })

  it('validates bit-3 data descriptors (signed & unsigned), rejects tampered or overlapping DDs, and resists EOCD comment spoofing', async () => {
    const payload = enc.encode('descriptor-payload')
    const payloadCrc = crc32(payload)
    const nameBytes = enc.encode('dd.txt')

    /** @param {boolean} withSig @param {number} ddCrc @param {number} extraOverlapBytes */
    function craftBit3Zip(withSig, ddCrc, extraOverlapBytes = 0) {
      const lfh = new Uint8Array(30 + nameBytes.length)
      const lv = new DataView(lfh.buffer)
      lv.setUint32(0, 0x04034b50, true)
      lv.setUint16(4, 20, true)
      lv.setUint16(6, 0x0808, true) // UTF-8 + bit 3
      lv.setUint16(8, 0, true) // STORE
      lv.setUint16(26, nameBytes.length, true)
      lfh.set(nameBytes, 30)

      const dd = new Uint8Array(withSig ? 16 : 12)
      const dv = new DataView(dd.buffer)
      if (withSig) {
        dv.setUint32(0, 0x08074b50, true)
        dv.setUint32(4, ddCrc, true)
        dv.setUint32(8, payload.length, true)
        dv.setUint32(12, payload.length, true)
      } else {
        dv.setUint32(0, ddCrc, true)
        dv.setUint32(4, payload.length, true)
        dv.setUint32(8, payload.length, true)
      }

      const cdOffset =
        lfh.length + payload.length + dd.length - extraOverlapBytes
      const cdfh = new Uint8Array(46 + nameBytes.length)
      const cv = new DataView(cdfh.buffer)
      cv.setUint32(0, 0x02014b50, true)
      cv.setUint16(4, 20, true)
      cv.setUint16(6, 20, true)
      cv.setUint16(8, 0x0808, true)
      cv.setUint16(10, 0, true)
      cv.setUint32(16, payloadCrc, true)
      cv.setUint32(20, payload.length, true)
      cv.setUint32(24, payload.length, true)
      cv.setUint16(28, nameBytes.length, true)
      cv.setUint32(42, 0, true)
      cdfh.set(nameBytes, 46)

      const eocd = new Uint8Array(22)
      const ev = new DataView(eocd.buffer)
      ev.setUint32(0, 0x06054b50, true)
      ev.setUint16(8, 1, true)
      ev.setUint16(10, 1, true)
      ev.setUint32(12, cdfh.length, true)
      ev.setUint32(16, cdOffset, true)

      const out = new Uint8Array(cdOffset + cdfh.length + eocd.length)
      out.set(lfh, 0)
      out.set(payload, lfh.length)
      out.set(
        dd.subarray(0, dd.length - extraOverlapBytes),
        lfh.length + payload.length
      )
      out.set(cdfh, cdOffset)
      out.set(eocd, cdOffset + cdfh.length)
      return out
    }

    // Unsigned 12-byte DD & signed 16-byte DD both decode cleanly
    assert.equal(
      await (await openZip(craftBit3Zip(false, payloadCrc)))
        .get('dd.txt')
        ?.text(),
      'descriptor-payload'
    )
    assert.equal(
      await (await openZip(craftBit3Zip(true, payloadCrc)))
        .get('dd.txt')
        ?.text(),
      'descriptor-payload'
    )

    // Tampered DD CRC -> ERR_ZIP_HEADER_MISMATCH
    await assert.rejects(
      () => unzip(craftBit3Zip(true, payloadCrc ^ 1)),
      (err) => ZipError.is(err) && err.code === 'ERR_ZIP_HEADER_MISMATCH'
    )

    // Overlapping DD (CD starts inside the 12-byte DD) -> ERR_ZIP_OVERLAPPING_ENTRIES
    await assert.rejects(
      () => openZip(craftBit3Zip(false, payloadCrc, 4)),
      (err) => ZipError.is(err) && err.code === 'ERR_ZIP_OVERLAPPING_ENTRIES'
    )

    // EOCD signature spoofed inside archive comment cannot hide real entries
    const realArchive = await zip([{ name: 'real.txt', data: 'visible' }])
    const fakeEmptyEocd = new Uint8Array(22)
    const fv = new DataView(fakeEmptyEocd.buffer)
    fv.setUint32(0, 0x06054b50, true)
    // Point fake empty EOCD cdOffset at its own offset so cdOffset+cdSize===eocdOffset
    fv.setUint32(16, realArchive.byteLength, true)

    const withFakeComment = new Uint8Array(
      realArchive.byteLength + fakeEmptyEocd.byteLength
    )
    withFakeComment.set(realArchive, 0)
    // Update real EOCD comment length to 22 and append fake EOCD as comment bytes
    const rv = new DataView(withFakeComment.buffer)
    rv.setUint16(realArchive.byteLength - 2, fakeEmptyEocd.byteLength, true)
    withFakeComment.set(fakeEmptyEocd, realArchive.byteLength)

    const openedSpoofed = await openZip(withFakeComment)
    assert.equal(openedSpoofed.entries.length, 1)
    assert.equal(await openedSpoofed.get('real.txt')?.text(), 'visible')

    // Fake CD + matching EOCD smuggled inside a 2-entry archive's comment -> rejected
    const twoEntry = await zip([
      { name: 'keep.txt', data: 'visible', method: 'store' },
      { name: 'hidden.txt', data: 'secret', method: 'store' },
    ])
    // Extract first CD entry from twoEntry
    const tv = new DataView(twoEntry.buffer)
    const realCdOffset = tv.getUint32(twoEntry.byteLength - 6, true)
    const firstCdNameLen = tv.getUint16(realCdOffset + 28, true)
    const firstCdExtraLen = tv.getUint16(realCdOffset + 30, true)
    const firstCdCommentLen = tv.getUint16(realCdOffset + 32, true)
    const firstCdLen = 46 + firstCdNameLen + firstCdExtraLen + firstCdCommentLen
    const fakeCdCopy = twoEntry.subarray(
      realCdOffset,
      realCdOffset + firstCdLen
    )

    const fakeCdOffset = twoEntry.byteLength
    const fakeEocd = new Uint8Array(22)
    const fev = new DataView(fakeEocd.buffer)
    fev.setUint32(0, 0x06054b50, true)
    fev.setUint16(8, 1, true)
    fev.setUint16(10, 1, true)
    fev.setUint32(12, fakeCdCopy.byteLength, true)
    fev.setUint32(16, fakeCdOffset, true)

    const smuggled = new Uint8Array(
      twoEntry.byteLength + fakeCdCopy.byteLength + fakeEocd.byteLength
    )
    smuggled.set(twoEntry, 0)
    const sv = new DataView(smuggled.buffer)
    sv.setUint16(
      twoEntry.byteLength - 2,
      fakeCdCopy.byteLength + fakeEocd.byteLength,
      true
    )
    smuggled.set(fakeCdCopy, fakeCdOffset)
    smuggled.set(fakeEocd, fakeCdOffset + fakeCdCopy.byteLength)

    await assert.rejects(
      () => openZip(smuggled),
      (err) => ZipError.is(err) && err.code === 'ERR_ZIP_INVALID_ARCHIVE'
    )

    // Classic archive whose last entry comment is 'PK\x06\x07' + 16 bytes is NOT misread as ZIP64 locator
    const locatorLikeComment = `PK\x06\x07${'x'.repeat(16)}`
    const classicCommentZip = await zip([
      { name: 'entry.txt', data: 'ok', comment: locatorLikeComment },
    ])
    const classicOpened = await openZip(classicCommentZip)
    assert.equal(classicOpened.isZip64, false)
    assert.equal(classicOpened.get('entry.txt')?.comment, locatorLikeComment)
    assert.equal(await classicOpened.get('entry.txt')?.text(), 'ok')

    // Stored payload containing an invalid PK\x05\x06 whose comment length reaches EOF does NOT reject a valid archive
    const bogusPayload = new Uint8Array(22)
    const bpv = new DataView(bogusPayload.buffer)
    bpv.setUint32(0, 0x06054b50, true)
    // Build once to learn exact distance from bogus EOCD to archive EOF
    const probeZip = await zip(
      [{ name: 'blob.bin', data: bogusPayload, method: 'store' }],
      { method: 'store' }
    )
    const bogusPos = probeZip.findIndex(
      (b, i) =>
        b === 0x50 &&
        probeZip[i + 1] === 0x4b &&
        probeZip[i + 2] === 0x05 &&
        probeZip[i + 3] === 0x06
    )
    bpv.setUint16(20, probeZip.byteLength - (bogusPos + 22), true)
    const validWithBogusEocd = await zip(
      [{ name: 'blob.bin', data: bogusPayload, method: 'store' }],
      { method: 'store' }
    )
    const openedWithBogus = await openZip(validWithBogusEocd)
    assert.deepEqual(
      await openedWithBogus.get('blob.bin')?.bytes(),
      bogusPayload
    )
  })

  it('handles deep nested paths in O(path-bytes) trie and long comments cleanly', async () => {
    // Allow explicit dir entry after implicit ancestor from a file inside it
    const deepPrefix = Array.from({ length: 80 }, (_, i) => `d${i}`).join('/')
    const longComment = 'C'.repeat(8192)
    const bytes = await zip(
      [
        { name: `${deepPrefix}/a.txt`, data: '1' },
        { name: `${deepPrefix}/b.txt`, data: '2' },
        { name: `${deepPrefix}/`, isDirectory: true },
      ],
      { comment: longComment }
    )
    const arch = await openZip(bytes)
    assert.equal(arch.comment, longComment)
    assert.equal(await arch.get(`${deepPrefix}/a.txt`)?.text(), '1')

    // One-shot codec input buffer cap & pre-copy output size check + reused scratch buffer safety
    const rawZip = await zip(
      [{ name: 'big.txt', data: 'hello world!'.repeat(200) }],
      { method: 'deflate' }
    )
    const oneShotBombCodec = {
      decompress() {
        // Return a buffer exceeding maxEntryBytes
        return new Uint8Array(10_000)
      },
    }
    await assert.rejects(
      () =>
        unzip(rawZip, {
          codec: oneShotBombCodec,
          limits: { maxEntryBytes: 5000 },
        }),
      (err) =>
        ZipError.is(err) &&
        err.code === 'ERR_ZIP_LIMIT_EXCEEDED' &&
        err.limit === 'maxEntryBytes'
    )

    // One-shot codec input cap rejects oversized compressed input before invoking decompress
    const bigRandom = new Uint8Array(4096)
    let seed = 0x12345678
    for (let i = 0; i < bigRandom.length; i++) {
      seed ^= seed << 13
      seed ^= seed >>> 17
      seed ^= seed << 5
      bigRandom[i] = seed & 0xff
    }
    const bigZip = await zip([{ name: 'rand.bin', data: bigRandom }], {
      method: 'deflate',
    })
    assert.ok(bigZip.byteLength > 4000)
    let decompressCalled = false
    /** @type {import('../src/types.js').ZipCodec} */
    const cappedCodec = {
      decompress(data) {
        decompressCalled = true
        return data
      },
    }
    // Tamper declared uncompressedSize to 50 bytes so upfront check passes while compressedSize > 4 KiB
    const tamperedCap = bigZip.slice()
    const tdv = new DataView(tamperedCap.buffer)
    tdv.setUint32(22, 50, true)
    for (let i = 0; i < tamperedCap.length - 4; i++) {
      if (tdv.getUint32(i, true) === 0x02014b50) {
        tdv.setUint32(i + 24, 50, true)
        break
      }
    }
    await assert.rejects(
      () =>
        unzip(tamperedCap, {
          codec: cappedCodec,
          limits: { maxEntryBytes: 500 },
        }),
      (err) =>
        ZipError.is(err) &&
        err.code === 'ERR_ZIP_LIMIT_EXCEEDED' &&
        err.limit === 'maxEntryBytes'
    )
    assert.equal(decompressCalled, false)
  })
})
