/**
 * MS-DOS date/time and Info-ZIP Extended Timestamp (`0x5455`) helpers.
 *
 * Uses UTC consistently so timestamps are deterministic across timezones.
 *
 * @module
 */

import { readI32, writeU16, writeU32 } from './bytes.js'
import { EXTRA_EXTENDED_TIMESTAMP } from './constants.js'

const MIN_UNIX_I32 = -2147483648
const MAX_UNIX_I32 = 2147483647

/**
 * Encode a `Date` into MS-DOS time and date 16-bit fields (UTC).
 * Years outside 1980–2107 are clamped to valid MS-DOS bounds.
 *
 * @param {Date} date
 * @returns {{ dosTime: number, dosDate: number }}
 */
export function encodeDosDateTime(date) {
  const ts = date.getTime()
  if (Number.isNaN(ts)) {
    return { dosTime: 0, dosDate: (1 << 5) | 1 }
  }
  let year = date.getUTCFullYear()
  let month = date.getUTCMonth() + 1
  let day = date.getUTCDate()
  let hours = date.getUTCHours()
  let minutes = date.getUTCMinutes()
  let seconds = date.getUTCSeconds()

  if (year < 1980) {
    year = 1980
    month = 1
    day = 1
    hours = 0
    minutes = 0
    seconds = 0
  } else if (year > 2107) {
    year = 2107
    month = 12
    day = 31
    hours = 23
    minutes = 59
    seconds = 58
  }

  const dosTime = (hours << 11) | (minutes << 5) | (seconds >>> 1)
  const dosDate = ((year - 1980) << 9) | (month << 5) | day
  return { dosTime, dosDate }
}

/**
 * Decode MS-DOS 16-bit date and time fields into a UTC `Date`.
 *
 * @param {number} dosDate
 * @param {number} dosTime
 * @returns {Date}
 */
export function decodeDosDateTime(dosDate, dosTime) {
  const year = ((dosDate >>> 9) & 0x7f) + 1980
  const month = Math.max(1, Math.min(12, (dosDate >>> 5) & 0x0f))
  const day = Math.max(1, Math.min(31, dosDate & 0x1f))
  const hours = Math.min(23, (dosTime >>> 11) & 0x1f)
  const minutes = Math.min(59, (dosTime >>> 5) & 0x3f)
  const seconds = Math.min(59, (dosTime & 0x1f) * 2)
  return new Date(Date.UTC(year, month - 1, day, hours, minutes, seconds))
}

/**
 * Build an Info-ZIP Extended Timestamp (`0x5455`) extra field (9 bytes) for
 * exact second-precision UTC timestamps, or `null` if outside 32-bit Unix time.
 *
 * @param {Date} date
 * @returns {Uint8Array | null}
 */
export function encodeExtendedTimestamp(date) {
  const ms = date.getTime()
  if (Number.isNaN(ms)) return null
  const secs = Math.floor(ms / 1000)
  if (secs < MIN_UNIX_I32 || secs > MAX_UNIX_I32) return null
  const out = new Uint8Array(9)
  writeU16(out, 0, EXTRA_EXTENDED_TIMESTAMP)
  writeU16(out, 2, 5)
  out[4] = 0x01 // mtime present
  writeU32(out, 5, secs >>> 0)
  return out
}

/**
 * Parse an Info-ZIP Extended Timestamp (`0x5455`) extra field body.
 *
 * @param {Uint8Array} buf
 * @param {number} offset - Start of extra field payload (after 4-byte header).
 * @param {number} size - Payload byte length.
 * @returns {Date | null}
 */
export function parseExtendedTimestamp(buf, offset, size) {
  if (size < 5) return null
  const flags = buf[offset]
  if ((flags & 0x01) === 0) return null
  const secs = readI32(buf, offset + 1)
  return new Date(secs * 1000)
}
