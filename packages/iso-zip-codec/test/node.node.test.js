import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { openZip, unzip, ZipError, zip } from '../src/index.js'

describe('iso-zip-codec Node.js Buffer & >65,535-entry ZIP64', () => {
  it('normalizes Node Buffer inputs and returns unaliased plain Uint8Array outputs', async () => {
    const inputBuf = Buffer.from('node buffer payload')
    const archiveBytes = await zip([
      { name: 'buf-store.txt', data: inputBuf, method: 'store' },
      { name: 'buf-deflate.txt', data: inputBuf, method: 'deflate' },
    ])
    assert.equal(Buffer.isBuffer(archiveBytes), false)
    assert.equal(Object.getPrototypeOf(archiveBytes), Uint8Array.prototype)

    const nodeArchiveBuf = Buffer.from(archiveBytes)
    const archive = await openZip(nodeArchiveBuf)

    const storeOut = await archive.get('buf-store.txt')?.bytes()
    assert.ok(storeOut)
    assert.equal(Buffer.isBuffer(storeOut), false)
    assert.equal(Object.getPrototypeOf(storeOut), Uint8Array.prototype)
    assert.equal(new TextDecoder().decode(storeOut), 'node buffer payload')

    // Mutating output must not affect source Buffer
    storeOut[0] ^= 0xff
    const storeOut2 = await archive.get('buf-store.txt')?.bytes()
    assert.equal(new TextDecoder().decode(storeOut2), 'node buffer payload')

    const all = await unzip(nodeArchiveBuf)
    assert.equal(Buffer.isBuffer(all['buf-deflate.txt']), false)
    assert.equal(
      Object.getPrototypeOf(all['buf-deflate.txt']),
      Uint8Array.prototype
    )
  })

  it('automatically upgrades to ZIP64 for archives with > 65,535 entries', async () => {
    const count = 65_536
    const entries = new Array(count)
    for (let i = 0; i < count; i++) {
      entries[i] = {
        name: `f/${i}.txt`,
        data: new Uint8Array(0),
        method: /** @type {const} */ ('store'),
      }
    }

    const bytes = await zip(entries)

    // Default maxEntries (10,000) rejects upfront
    await assert.rejects(
      () => openZip(bytes),
      (err) =>
        ZipError.is(err) &&
        err.code === 'ERR_ZIP_LIMIT_EXCEEDED' &&
        err.limit === 'maxEntries'
    )

    // With raised maxEntries, opens cleanly as ZIP64 and finds entries at start & end
    const archive = await openZip(bytes, { limits: { maxEntries: 70_000 } })
    assert.equal(archive.isZip64, true)
    assert.equal(archive.entries.length, count)
    assert.equal(archive.has('f/0.txt'), true)
    assert.equal(archive.has('f/65535.txt'), true)
    assert.deepEqual(
      await archive.get('f/65535.txt')?.bytes(),
      new Uint8Array(0)
    )
  })

  it('reads valid classic (non-ZIP64) ZIP archives with exactly 65,535 entries', async () => {
    const count = 65_535
    const enc = new TextEncoder()
    // Build a minimal valid classic ZIP with 65,535 empty STORE entries and no ZIP64 locator
    const nameBufs = new Array(count)
    let lfhTotal = 0
    let cdTotal = 0
    for (let i = 0; i < count; i++) {
      const nb = enc.encode(`${i}`)
      nameBufs[i] = nb
      lfhTotal += 30 + nb.length
      cdTotal += 46 + nb.length
    }
    const out = new Uint8Array(lfhTotal + cdTotal + 22)
    const dv = new DataView(out.buffer)
    let lfhOff = 0
    let cdOff = lfhTotal
    for (let i = 0; i < count; i++) {
      const nb = nameBufs[i]
      dv.setUint32(lfhOff, 0x04034b50, true)
      dv.setUint16(lfhOff + 4, 10, true)
      dv.setUint16(lfhOff + 6, 0x0800, true)
      dv.setUint16(lfhOff + 26, nb.length, true)
      out.set(nb, lfhOff + 30)

      dv.setUint32(cdOff, 0x02014b50, true)
      dv.setUint16(cdOff + 4, 10, true)
      dv.setUint16(cdOff + 6, 10, true)
      dv.setUint16(cdOff + 8, 0x0800, true)
      dv.setUint16(cdOff + 28, nb.length, true)
      dv.setUint32(cdOff + 42, lfhOff, true)
      out.set(nb, cdOff + 46)

      lfhOff += 30 + nb.length
      cdOff += 46 + nb.length
    }
    // Classic EOCD with 0xffff entries (no ZIP64 locator)
    dv.setUint32(cdOff, 0x06054b50, true)
    dv.setUint16(cdOff + 8, 0xffff, true)
    dv.setUint16(cdOff + 10, 0xffff, true)
    dv.setUint32(cdOff + 12, cdTotal, true)
    dv.setUint32(cdOff + 16, lfhTotal, true)

    const archive = await openZip(out, { limits: { maxEntries: 70_000 } })
    assert.equal(archive.isZip64, false)
    assert.equal(archive.entries.length, count)
    assert.deepEqual(await archive.get('0')?.bytes(), new Uint8Array(0))
    assert.deepEqual(await archive.get('65534')?.bytes(), new Uint8Array(0))
  })
})
