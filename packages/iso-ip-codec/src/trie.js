/**
 * High-speed O(32)/O(128) prefix-compressed binary radix trie (`IpTrie`) and
 * matcher factory (`createIpMatcher`) backed by flat typed-array arenas.
 *
 * Performs zero `BigInt` allocations and zero per-node JS object allocations
 * during both IPv4 and IPv6 longest-prefix matching.
 *
 * @module
 */

import { parsePrefixRaw } from './cidr.js'
import { IpError } from './errors.js'
import {
  bigIntToGroups,
  MAX_UINT128,
  parseIpv4Raw,
  parseIpv6Raw,
  SCRATCH_GROUPS,
  SCRATCH_WORDS,
} from './internal.js'

/**
 * @import {
 *   Cidr,
 *   IpTrieAddArgs,
 *   IpTrieEntry,
 *   IpTrieMatch,
 *   IpTrieOptions,
 * } from './types.js'
 */

const INITIAL_CAPACITY = 64
const DELETE_PATH_NODES = /* @__PURE__ */ new Int32Array(130)
const DELETE_PATH_BITS = /* @__PURE__ */ new Uint8Array(130)

/**
 * Flat typed-array word-bounded compressed binary radix trie arena.
 *
 * Every compressed edge stays inside a single 32-bit word (`edgeLen <= 32 - (depth & 31)`),
 * allowing both IPv4 (1 word) and IPv6 (4 words) to share the exact same
 * branch-minimal 32-bit integer arithmetic with zero `BigInt` or object allocations.
 *
 * @template T
 */
class RadixArena {
  /** @type {number} */
  maxBits
  /** @type {Int32Array} */
  child0
  /** @type {Int32Array} */
  child1
  /** @type {Int32Array} */
  valIdx
  /** @type {Uint32Array} */
  edgeBits
  /** @type {Uint8Array} */
  edgeLen
  /** @type {number} */
  nodeCount
  /** @type {T[]} */
  values
  /** @type {number[]} */
  freeValSlots
  /** @type {number[]} */
  freeNodes
  /** @type {number} */
  entryCount

  /**
   * @param {number} maxBits
   */
  constructor(maxBits) {
    this.maxBits = maxBits
    this.child0 = new Int32Array(INITIAL_CAPACITY)
    this.child1 = new Int32Array(INITIAL_CAPACITY)
    this.valIdx = new Int32Array(INITIAL_CAPACITY)
    this.edgeBits = new Uint32Array(INITIAL_CAPACITY)
    this.edgeLen = new Uint8Array(INITIAL_CAPACITY)
    this.nodeCount = 1
    this.values = []
    this.freeValSlots = []
    this.freeNodes = []
    this.entryCount = 0
  }

  /**
   * Reset the arena to empty.
   */
  clear() {
    this.child0 = new Int32Array(INITIAL_CAPACITY)
    this.child1 = new Int32Array(INITIAL_CAPACITY)
    this.valIdx = new Int32Array(INITIAL_CAPACITY)
    this.edgeBits = new Uint32Array(INITIAL_CAPACITY)
    this.edgeLen = new Uint8Array(INITIAL_CAPACITY)
    this.nodeCount = 1
    this.values = []
    this.freeValSlots = []
    this.freeNodes = []
    this.entryCount = 0
  }

  /**
   * Double arena capacity when full.
   */
  grow() {
    const nextCap = this.child0.length * 2
    const c0 = new Int32Array(nextCap)
    const c1 = new Int32Array(nextCap)
    const vi = new Int32Array(nextCap)
    const eb = new Uint32Array(nextCap)
    const el = new Uint8Array(nextCap)
    c0.set(this.child0)
    c1.set(this.child1)
    vi.set(this.valIdx)
    eb.set(this.edgeBits)
    el.set(this.edgeLen)
    this.child0 = c0
    this.child1 = c1
    this.valIdx = vi
    this.edgeBits = eb
    this.edgeLen = el
  }

  /**
   * Allocate a new or recycled node index in the arena.
   *
   * @param {number} bits
   * @param {number} len
   * @param {number} vi
   * @returns {number}
   */
  allocNode(bits, len, vi) {
    let id
    if (this.freeNodes.length > 0) {
      id = /** @type {number} */ (this.freeNodes.pop())
      this.child0[id] = 0
      this.child1[id] = 0
    } else {
      if (this.nodeCount >= this.child0.length) {
        this.grow()
      }
      id = this.nodeCount++
    }
    this.edgeBits[id] = bits
    this.edgeLen[id] = len
    this.valIdx[id] = vi
    return id
  }

  /**
   * Set or overwrite the value on a node, updating `entryCount` and recycling
   * freed value slots so repeated add/delete cycles stay memory-bounded.
   *
   * @param {number} node
   * @param {T} value
   */
  setNodeValue(node, value) {
    const existing = this.valIdx[node]
    if (existing !== 0) {
      this.values[existing - 1] = value
      return
    }
    if (this.freeValSlots.length > 0) {
      const slot = /** @type {number} */ (this.freeValSlots.pop())
      this.values[slot - 1] = value
      this.valIdx[node] = slot
    } else {
      this.values.push(value)
      this.valIdx[node] = this.values.length
    }
    this.entryCount++
  }

  /**
   * Insert a prefix represented by big-endian 32-bit `words` and `prefixLen`
   * bits (`0..maxBits`).
   *
   * @param {Uint32Array} words
   * @param {number} prefixLen
   * @param {T} value
   */
  insert(words, prefixLen, value) {
    let node = 0
    let depth = 0

    while (depth < prefixLen) {
      const bit = (words[depth >>> 5] >>> (31 - (depth & 31))) & 1
      const next = bit === 0 ? this.child0[node] : this.child1[node]
      depth++

      if (next === 0) {
        // Create compressed node chain for the remaining bits, splitting only at 32-bit word boundaries.
        const remInWord = 32 - (depth & 31)
        const remTotal = prefixLen - depth
        const chunk = Math.min(remTotal, remInWord)
        const bits =
          chunk === 0
            ? 0
            : (words[depth >>> 5] << (depth & 31)) >>> (32 - chunk)
        let cur = this.allocNode(bits, chunk, 0)
        if (bit === 0) {
          this.child0[node] = cur
        } else {
          this.child1[node] = cur
        }
        depth += chunk

        while (depth < prefixLen) {
          // Always at bit 0 of the next 32-bit word
          const nb = (words[depth >>> 5] >>> 31) & 1
          depth++
          const nextRem = prefixLen - depth
          const nextChunk = Math.min(nextRem, 31)
          const nextBits =
            nextChunk === 0 ? 0 : (words[depth >>> 5] << 1) >>> (32 - nextChunk)
          const child = this.allocNode(nextBits, nextChunk, 0)
          if (nb === 0) {
            this.child0[cur] = child
          } else {
            this.child1[cur] = child
          }
          cur = child
          depth += nextChunk
        }

        this.setNodeValue(cur, value)
        return
      }

      const elen = this.edgeLen[next]
      if (elen === 0) {
        node = next
        continue
      }

      const rem = prefixLen - depth
      if (rem === 0) {
        // Prefix ends right before `next`'s compressed edge; split at offset 0.
        const ebits = this.edgeBits[next]
        const mid = this.allocNode(0, 0, 0)
        const nextBit = (ebits >>> (elen - 1)) & 1
        const remNext = elen - 1
        this.edgeLen[next] = remNext
        this.edgeBits[next] =
          remNext === 0 ? 0 : (ebits & (0xffffffff >>> (32 - remNext))) >>> 0
        if (nextBit === 0) {
          this.child0[mid] = next
        } else {
          this.child1[mid] = next
        }
        if (bit === 0) {
          this.child0[node] = mid
        } else {
          this.child1[node] = mid
        }
        this.setNodeValue(mid, value)
        return
      }

      const cmpLen = Math.min(elen, rem)
      const ebits = this.edgeBits[next]
      const edgePrefix = elen === cmpLen ? ebits : ebits >>> (elen - cmpLen)
      const inputPrefix = (words[depth >>> 5] << (depth & 31)) >>> (32 - cmpLen)
      const diff = (edgePrefix ^ inputPrefix) >>> 0

      if (diff !== 0) {
        const matchLen = Math.clz32(diff) - (32 - cmpLen)
        const midBits = matchLen === 0 ? 0 : ebits >>> (elen - matchLen)
        const mid = this.allocNode(midBits, matchLen, 0)
        const nextBit = (ebits >>> (elen - matchLen - 1)) & 1
        const remNext = elen - matchLen - 1
        this.edgeLen[next] = remNext
        this.edgeBits[next] =
          remNext === 0 ? 0 : (ebits & (0xffffffff >>> (32 - remNext))) >>> 0
        if (nextBit === 0) {
          this.child0[mid] = next
        } else {
          this.child1[mid] = next
        }
        if (bit === 0) {
          this.child0[node] = mid
        } else {
          this.child1[node] = mid
        }
        depth += matchLen
        node = mid
        continue
      }

      if (rem < elen) {
        // New prefix ends strictly inside `next`'s edge.
        const midBits = ebits >>> (elen - rem)
        const mid = this.allocNode(midBits, rem, 0)
        const nextBit = (ebits >>> (elen - rem - 1)) & 1
        const remNext = elen - rem - 1
        this.edgeLen[next] = remNext
        this.edgeBits[next] =
          remNext === 0 ? 0 : (ebits & (0xffffffff >>> (32 - remNext))) >>> 0
        if (nextBit === 0) {
          this.child0[mid] = next
        } else {
          this.child1[mid] = next
        }
        if (bit === 0) {
          this.child0[node] = mid
        } else {
          this.child1[node] = mid
        }
        this.setNodeValue(mid, value)
        return
      }

      depth += elen
      node = next
    }

    this.setNodeValue(node, value)
  }

  /**
   * Delete an exact prefix if present, recycling its value slot and pruning
   * dead leaf nodes back into `freeNodes`. Returns `true` if removed.
   *
   * @param {Uint32Array} words
   * @param {number} prefixLen
   * @returns {boolean}
   */
  deleteExact(words, prefixLen) {
    let node = 0
    let depth = 0
    let pathLen = 0
    while (depth < prefixLen) {
      const bit = (words[depth >>> 5] >>> (31 - (depth & 31))) & 1
      const next = bit === 0 ? this.child0[node] : this.child1[node]
      if (next === 0) {
        return false
      }
      DELETE_PATH_NODES[pathLen] = node
      DELETE_PATH_BITS[pathLen] = bit
      pathLen++
      depth++
      const elen = this.edgeLen[next]
      if (elen > 0) {
        if (depth + elen > prefixLen) {
          return false
        }
        const actual = (words[depth >>> 5] << (depth & 31)) >>> (32 - elen)
        if (actual !== this.edgeBits[next]) {
          return false
        }
        depth += elen
      }
      node = next
    }
    const existing = this.valIdx[node]
    if (existing === 0) {
      return false
    }
    this.valIdx[node] = 0
    this.values[existing - 1] = /** @type {T} */ (undefined)
    this.freeValSlots.push(existing)
    this.entryCount--

    // Prune dead leaf nodes bottom-up and recycle their node indices
    let cur = node
    while (
      cur !== 0 &&
      this.valIdx[cur] === 0 &&
      this.child0[cur] === 0 &&
      this.child1[cur] === 0
    ) {
      pathLen--
      const parent = DELETE_PATH_NODES[pathLen]
      if (DELETE_PATH_BITS[pathLen] === 0) {
        this.child0[parent] = 0
      } else {
        this.child1[parent] = 0
      }
      this.edgeLen[cur] = 0
      this.edgeBits[cur] = 0
      this.freeNodes.push(cur)
      cur = parent
    }

    return true
  }

  /**
   * Longest-prefix match for a 32-bit IPv4 integer.
   * Returns 1-based value index (or `0` if unmatched).
   *
   * @param {number} v4
   * @returns {number}
   */
  matchIpv4(v4) {
    const child0 = this.child0
    const child1 = this.child1
    const edgeLen = this.edgeLen
    const edgeBits = this.edgeBits
    const valIdx = this.valIdx

    let node = 0
    let bestVal = valIdx[0]
    let depth = 0

    while (depth < 32) {
      const bit = (v4 >>> (31 - depth)) & 1
      const next = bit === 0 ? child0[node] : child1[node]
      if (next === 0) {
        break
      }
      depth++
      const elen = edgeLen[next]
      if (elen > 0) {
        if ((v4 << depth) >>> (32 - elen) !== edgeBits[next]) {
          break
        }
        depth += elen
      }
      node = next
      const vi = valIdx[node]
      if (vi !== 0) {
        bestVal = vi
      }
    }

    return bestVal
  }

  /**
   * Longest-prefix match returning `{ value, prefix }` for IPv4.
   *
   * @param {number} v4
   * @returns {IpTrieMatch<T> | undefined}
   */
  lookupIpv4(v4) {
    const child0 = this.child0
    const child1 = this.child1
    const edgeLen = this.edgeLen
    const edgeBits = this.edgeBits
    const valIdx = this.valIdx

    let node = 0
    let bestVal = valIdx[0]
    let bestPrefix = bestVal === 0 ? -1 : 0
    let depth = 0

    while (depth < 32) {
      const bit = (v4 >>> (31 - depth)) & 1
      const next = bit === 0 ? child0[node] : child1[node]
      if (next === 0) {
        break
      }
      depth++
      const elen = edgeLen[next]
      if (elen > 0) {
        if ((v4 << depth) >>> (32 - elen) !== edgeBits[next]) {
          break
        }
        depth += elen
      }
      node = next
      const vi = valIdx[node]
      if (vi !== 0) {
        bestVal = vi
        bestPrefix = depth
      }
    }

    return bestVal === 0
      ? undefined
      : { value: this.values[bestVal - 1], prefix: bestPrefix }
  }

  /**
   * Longest-prefix match for 4 big-endian 32-bit IPv6 words.
   * Returns 1-based value index (or `0` if unmatched).
   *
   * @param {Uint32Array} words
   * @returns {number}
   */
  matchIpv6(words) {
    const child0 = this.child0
    const child1 = this.child1
    const edgeLen = this.edgeLen
    const edgeBits = this.edgeBits
    const valIdx = this.valIdx

    let node = 0
    let bestVal = valIdx[0]
    let depth = 0

    while (depth < 128) {
      const bit = (words[depth >>> 5] >>> (31 - (depth & 31))) & 1
      const next = bit === 0 ? child0[node] : child1[node]
      if (next === 0) {
        break
      }
      depth++
      const elen = edgeLen[next]
      if (elen > 0) {
        const actual = (words[depth >>> 5] << (depth & 31)) >>> (32 - elen)
        if (actual !== edgeBits[next]) {
          break
        }
        depth += elen
      }
      node = next
      const vi = valIdx[node]
      if (vi !== 0) {
        bestVal = vi
      }
    }

    return bestVal
  }

  /**
   * Longest-prefix match returning `{ value, prefix }` for IPv6.
   *
   * @param {Uint32Array} words
   * @returns {IpTrieMatch<T> | undefined}
   */
  lookupIpv6(words) {
    const child0 = this.child0
    const child1 = this.child1
    const edgeLen = this.edgeLen
    const edgeBits = this.edgeBits
    const valIdx = this.valIdx

    let node = 0
    let bestVal = valIdx[0]
    let bestPrefix = bestVal === 0 ? -1 : 0
    let depth = 0

    while (depth < 128) {
      const bit = (words[depth >>> 5] >>> (31 - (depth & 31))) & 1
      const next = bit === 0 ? child0[node] : child1[node]
      if (next === 0) {
        break
      }
      depth++
      const elen = edgeLen[next]
      if (elen > 0) {
        const actual = (words[depth >>> 5] << (depth & 31)) >>> (32 - elen)
        if (actual !== edgeBits[next]) {
          break
        }
        depth += elen
      }
      node = next
      const vi = valIdx[node]
      if (vi !== 0) {
        bestVal = vi
        bestPrefix = depth
      }
    }

    return bestVal === 0
      ? undefined
      : { value: this.values[bestVal - 1], prefix: bestPrefix }
  }
}

/**
 * Parse a CIDR or bare IP into `(version, prefixLen)` and load its big-endian
 * words into `SCRATCH_WORDS`.
 *
 * @param {string | Cidr} cidrOrIp
 * @returns {{ version: 4 | 6, prefix: number }}
 */
function parseEntryIntoWords(cidrOrIp) {
  if (typeof cidrOrIp === 'string') {
    const slash = cidrOrIp.indexOf('/')
    if (slash === -1) {
      if (cidrOrIp.includes(':')) {
        if (!parseIpv6Raw(cidrOrIp, 0, cidrOrIp.length, SCRATCH_GROUPS)) {
          throw new IpError('invalid-ip', 'Invalid IPv6 address')
        }
        SCRATCH_WORDS[0] = ((SCRATCH_GROUPS[0] << 16) | SCRATCH_GROUPS[1]) >>> 0
        SCRATCH_WORDS[1] = ((SCRATCH_GROUPS[2] << 16) | SCRATCH_GROUPS[3]) >>> 0
        SCRATCH_WORDS[2] = ((SCRATCH_GROUPS[4] << 16) | SCRATCH_GROUPS[5]) >>> 0
        SCRATCH_WORDS[3] = ((SCRATCH_GROUPS[6] << 16) | SCRATCH_GROUPS[7]) >>> 0
        return { version: 6, prefix: 128 }
      }
      const v4 = parseIpv4Raw(cidrOrIp, 0, cidrOrIp.length)
      if (v4 === -1) {
        throw new IpError('invalid-ip', 'Invalid IPv4 address')
      }
      SCRATCH_WORDS[0] = v4
      return { version: 4, prefix: 32 }
    }

    if (slash === 0 || cidrOrIp.indexOf('/', slash + 1) !== -1) {
      throw new IpError('invalid-cidr', 'Invalid CIDR notation')
    }
    const colon = cidrOrIp.indexOf(':')
    if (colon !== -1 && colon < slash) {
      const prefix = parsePrefixRaw(cidrOrIp, slash + 1, cidrOrIp.length, 128)
      if (prefix === -1 || !parseIpv6Raw(cidrOrIp, 0, slash, SCRATCH_GROUPS)) {
        throw new IpError('invalid-cidr', 'Invalid IPv6 CIDR')
      }
      SCRATCH_WORDS[0] = ((SCRATCH_GROUPS[0] << 16) | SCRATCH_GROUPS[1]) >>> 0
      SCRATCH_WORDS[1] = ((SCRATCH_GROUPS[2] << 16) | SCRATCH_GROUPS[3]) >>> 0
      SCRATCH_WORDS[2] = ((SCRATCH_GROUPS[4] << 16) | SCRATCH_GROUPS[5]) >>> 0
      SCRATCH_WORDS[3] = ((SCRATCH_GROUPS[6] << 16) | SCRATCH_GROUPS[7]) >>> 0
      return { version: 6, prefix }
    }

    const prefix = parsePrefixRaw(cidrOrIp, slash + 1, cidrOrIp.length, 32)
    const v4 = parseIpv4Raw(cidrOrIp, 0, slash)
    if (prefix === -1 || v4 === -1) {
      throw new IpError('invalid-cidr', 'Invalid IPv4 CIDR')
    }
    SCRATCH_WORDS[0] = v4
    return { version: 4, prefix }
  }

  if (cidrOrIp !== null && typeof cidrOrIp === 'object') {
    if (cidrOrIp.version === 4) {
      if (
        !Number.isInteger(cidrOrIp.prefix) ||
        cidrOrIp.prefix < 0 ||
        cidrOrIp.prefix > 32 ||
        typeof cidrOrIp.network !== 'number' ||
        !Number.isInteger(cidrOrIp.network) ||
        cidrOrIp.network < 0 ||
        cidrOrIp.network > 0xffffffff
      ) {
        throw new IpError('invalid-cidr', 'Invalid IPv4 CIDR object')
      }
      SCRATCH_WORDS[0] = cidrOrIp.network >>> 0
      return { version: 4, prefix: cidrOrIp.prefix }
    }
    if (cidrOrIp.version === 6) {
      if (
        !Number.isInteger(cidrOrIp.prefix) ||
        cidrOrIp.prefix < 0 ||
        cidrOrIp.prefix > 128 ||
        typeof cidrOrIp.network !== 'bigint' ||
        cidrOrIp.network < 0n ||
        cidrOrIp.network > MAX_UINT128
      ) {
        throw new IpError('invalid-cidr', 'Invalid IPv6 CIDR object')
      }
      bigIntToGroups(cidrOrIp.network, SCRATCH_GROUPS)
      SCRATCH_WORDS[0] = ((SCRATCH_GROUPS[0] << 16) | SCRATCH_GROUPS[1]) >>> 0
      SCRATCH_WORDS[1] = ((SCRATCH_GROUPS[2] << 16) | SCRATCH_GROUPS[3]) >>> 0
      SCRATCH_WORDS[2] = ((SCRATCH_GROUPS[4] << 16) | SCRATCH_GROUPS[5]) >>> 0
      SCRATCH_WORDS[3] = ((SCRATCH_GROUPS[6] << 16) | SCRATCH_GROUPS[7]) >>> 0
      return { version: 6, prefix: cidrOrIp.prefix }
    }
  }

  throw new IpError('invalid-cidr', 'Invalid CIDR or IP value')
}

/**
 * High-speed O(32)/O(128) prefix-compressed radix trie for longest-prefix IP
 * matching, allowlists, denylists, routing tables, and GeoIP lookups.
 *
 * `match` and `has` strictly validate IP inputs and throw {@link IpError} on
 * malformed strings (such as octal/hex/shorthand IPv4 or disallowed zone IDs)
 * so security filters fail closed.
 *
 * @template [T=true]
 */
export class IpTrie {
  /** @type {RadixArena<T>} */
  #v4 = new RadixArena(32)
  /** @type {RadixArena<T>} */
  #v6 = new RadixArena(128)
  /** @type {boolean} */
  #unwrapIpv4Mapped

  /**
   * @param {Iterable<IpTrieEntry<T>>} [entries]
   * @param {IpTrieOptions} [options]
   */
  constructor(entries, options) {
    this.#unwrapIpv4Mapped = options?.unwrapIpv4Mapped !== false
    if (entries !== undefined) {
      for (const entry of entries) {
        if (Array.isArray(entry)) {
          this.#insertEntry(entry[0], entry[1])
        } else {
          this.#insertEntry(
            /** @type {string | Cidr} */ (entry),
            /** @type {T} */ (true)
          )
        }
      }
    }
  }

  /**
   * @param {string | Cidr} cidrOrIp
   * @param {T} value
   */
  #insertEntry(cidrOrIp, value) {
    const { version, prefix } = parseEntryIntoWords(cidrOrIp)
    if (version === 4) {
      this.#v4.insert(SCRATCH_WORDS, prefix, value)
    } else {
      this.#v6.insert(SCRATCH_WORDS, prefix, value)
    }
  }

  /**
   * Total number of distinct IPv4 and IPv6 prefixes stored in the trie.
   *
   * @returns {number}
   */
  get size() {
    return this.#v4.entryCount + this.#v6.entryCount
  }

  /**
   * Insert a CIDR block or bare IP address (treated as `/32` or `/128`) with
   * an associated value. When `T` includes `true` (default `IpTrie<true>`),
   * `value` may be omitted and defaults to `true`.
   *
   * Overwriting an existing exact prefix updates its value without increasing
   * {@link size}.
   *
   * @param {string | Cidr} cidrOrIp
   * @param {IpTrieAddArgs<T>} args
   * @returns {this}
   */
  add(cidrOrIp, ...args) {
    const value = args.length === 0 ? /** @type {T} */ (true) : args[0]
    this.#insertEntry(cidrOrIp, /** @type {T} */ (value))
    return this
  }

  /**
   * Remove an exact CIDR prefix or bare IP from the trie. Returns `true` if
   * the prefix existed and was removed.
   *
   * @param {string | Cidr} cidrOrIp
   * @returns {boolean}
   */
  delete(cidrOrIp) {
    const { version, prefix } = parseEntryIntoWords(cidrOrIp)
    return version === 4
      ? this.#v4.deleteExact(SCRATCH_WORDS, prefix)
      : this.#v6.deleteExact(SCRATCH_WORDS, prefix)
  }

  /**
   * Remove all entries from the trie.
   */
  clear() {
    this.#v4.clear()
    this.#v6.clear()
  }

  /**
   * Match an IPv6 address loaded in `SCRATCH_WORDS`, unwrapping IPv4-mapped
   * `::ffff:0:0/96` against the IPv4 arena when `#unwrapIpv4Mapped` is enabled.
   *
   * When both arenas match, the more specific prefix wins (`p6` vs `96 + p4`)
   * and explicit IPv6 entries win exact ties (`p6 >= 96 + p4`).
   *
   * @returns {IpTrieMatch<T> | undefined}
   */
  #lookupScratchIpv6() {
    const v6Match = this.#v6.lookupIpv6(SCRATCH_WORDS)
    if (
      this.#unwrapIpv4Mapped &&
      SCRATCH_WORDS[0] === 0 &&
      SCRATCH_WORDS[1] === 0 &&
      SCRATCH_WORDS[2] === 0xffff &&
      this.#v4.entryCount > 0
    ) {
      const v4Match = this.#v4.lookupIpv4(SCRATCH_WORDS[3])
      if (v4Match !== undefined) {
        if (v6Match === undefined || 96 + v4Match.prefix > v6Match.prefix) {
          return v4Match
        }
      }
    }
    return v6Match
  }

  /**
   * Match an IPv6 address loaded in `SCRATCH_WORDS` returning only the value.
   *
   * @returns {T | undefined}
   */
  #matchScratchIpv6() {
    if (
      this.#unwrapIpv4Mapped &&
      SCRATCH_WORDS[0] === 0 &&
      SCRATCH_WORDS[1] === 0 &&
      SCRATCH_WORDS[2] === 0xffff &&
      this.#v4.entryCount > 0
    ) {
      const res = this.#lookupScratchIpv6()
      return res === undefined ? undefined : res.value
    }
    const vi = this.#v6.matchIpv6(SCRATCH_WORDS)
    return vi === 0 ? undefined : this.#v6.values[vi - 1]
  }

  /**
   * Boolean match for an IPv6 address loaded in `SCRATCH_WORDS`.
   *
   * @returns {boolean}
   */
  #hasScratchIpv6() {
    if (this.#v6.matchIpv6(SCRATCH_WORDS) !== 0) {
      return true
    }
    if (
      this.#unwrapIpv4Mapped &&
      SCRATCH_WORDS[0] === 0 &&
      SCRATCH_WORDS[1] === 0 &&
      SCRATCH_WORDS[2] === 0xffff &&
      this.#v4.entryCount > 0
    ) {
      return this.#v4.matchIpv4(SCRATCH_WORDS[3]) !== 0
    }
    return false
  }

  /**
   * Return the value associated with the longest matching prefix for `ip`, or
   * `undefined` if no prefix matches.
   *
   * Strictly validates `ip` and throws `IpError` on malformed addresses.
   *
   * @param {string | Uint8Array} ip
   * @returns {T | undefined}
   */
  match(ip) {
    if (typeof ip === 'string') {
      if (ip.includes(':')) {
        if (!parseIpv6Raw(ip, 0, ip.length, SCRATCH_GROUPS)) {
          throw new IpError('invalid-ipv6', 'Invalid IPv6 address')
        }
        SCRATCH_WORDS[0] = ((SCRATCH_GROUPS[0] << 16) | SCRATCH_GROUPS[1]) >>> 0
        SCRATCH_WORDS[1] = ((SCRATCH_GROUPS[2] << 16) | SCRATCH_GROUPS[3]) >>> 0
        SCRATCH_WORDS[2] = ((SCRATCH_GROUPS[4] << 16) | SCRATCH_GROUPS[5]) >>> 0
        SCRATCH_WORDS[3] = ((SCRATCH_GROUPS[6] << 16) | SCRATCH_GROUPS[7]) >>> 0
        return this.#matchScratchIpv6()
      }
      const v4 = parseIpv4Raw(ip, 0, ip.length)
      if (v4 === -1) {
        throw new IpError('invalid-ip', 'Invalid IP address')
      }
      const vi = this.#v4.matchIpv4(v4)
      return vi === 0 ? undefined : this.#v4.values[vi - 1]
    }

    if (ip instanceof Uint8Array) {
      if (ip.length === 4) {
        const v4 = ((ip[0] << 24) | (ip[1] << 16) | (ip[2] << 8) | ip[3]) >>> 0
        const vi = this.#v4.matchIpv4(v4)
        return vi === 0 ? undefined : this.#v4.values[vi - 1]
      }
      if (ip.length === 16) {
        SCRATCH_WORDS[0] =
          ((ip[0] << 24) | (ip[1] << 16) | (ip[2] << 8) | ip[3]) >>> 0
        SCRATCH_WORDS[1] =
          ((ip[4] << 24) | (ip[5] << 16) | (ip[6] << 8) | ip[7]) >>> 0
        SCRATCH_WORDS[2] =
          ((ip[8] << 24) | (ip[9] << 16) | (ip[10] << 8) | ip[11]) >>> 0
        SCRATCH_WORDS[3] =
          ((ip[12] << 24) | (ip[13] << 16) | (ip[14] << 8) | ip[15]) >>> 0
        return this.#matchScratchIpv6()
      }
      throw new IpError('invalid-length', 'IP byte length must be 4 or 16')
    }

    throw new IpError('invalid-ip', 'Invalid IP address')
  }

  /**
   * Return `{ value, prefix }` for the longest matching prefix for `ip`, or
   * `undefined` if no prefix matches.
   *
   * @param {string | Uint8Array} ip
   * @returns {IpTrieMatch<T> | undefined}
   */
  lookup(ip) {
    if (typeof ip === 'string') {
      if (ip.includes(':')) {
        if (!parseIpv6Raw(ip, 0, ip.length, SCRATCH_GROUPS)) {
          throw new IpError('invalid-ipv6', 'Invalid IPv6 address')
        }
        SCRATCH_WORDS[0] = ((SCRATCH_GROUPS[0] << 16) | SCRATCH_GROUPS[1]) >>> 0
        SCRATCH_WORDS[1] = ((SCRATCH_GROUPS[2] << 16) | SCRATCH_GROUPS[3]) >>> 0
        SCRATCH_WORDS[2] = ((SCRATCH_GROUPS[4] << 16) | SCRATCH_GROUPS[5]) >>> 0
        SCRATCH_WORDS[3] = ((SCRATCH_GROUPS[6] << 16) | SCRATCH_GROUPS[7]) >>> 0
        return this.#lookupScratchIpv6()
      }
      const v4 = parseIpv4Raw(ip, 0, ip.length)
      if (v4 === -1) {
        throw new IpError('invalid-ip', 'Invalid IP address')
      }
      return this.#v4.lookupIpv4(v4)
    }

    if (ip instanceof Uint8Array) {
      if (ip.length === 4) {
        const v4 = ((ip[0] << 24) | (ip[1] << 16) | (ip[2] << 8) | ip[3]) >>> 0
        return this.#v4.lookupIpv4(v4)
      }
      if (ip.length === 16) {
        SCRATCH_WORDS[0] =
          ((ip[0] << 24) | (ip[1] << 16) | (ip[2] << 8) | ip[3]) >>> 0
        SCRATCH_WORDS[1] =
          ((ip[4] << 24) | (ip[5] << 16) | (ip[6] << 8) | ip[7]) >>> 0
        SCRATCH_WORDS[2] =
          ((ip[8] << 24) | (ip[9] << 16) | (ip[10] << 8) | ip[11]) >>> 0
        SCRATCH_WORDS[3] =
          ((ip[12] << 24) | (ip[13] << 16) | (ip[14] << 8) | ip[15]) >>> 0
        return this.#lookupScratchIpv6()
      }
      throw new IpError('invalid-length', 'IP byte length must be 4 or 16')
    }

    throw new IpError('invalid-ip', 'Invalid IP address')
  }

  /**
   * Return `true` if any prefix in the trie matches `ip`.
   *
   * Strictly validates `ip` and throws `IpError` on malformed addresses.
   *
   * @param {string | Uint8Array} ip
   * @returns {boolean}
   */
  has(ip) {
    if (typeof ip === 'string') {
      if (ip.includes(':')) {
        if (!parseIpv6Raw(ip, 0, ip.length, SCRATCH_GROUPS)) {
          throw new IpError('invalid-ipv6', 'Invalid IPv6 address')
        }
        SCRATCH_WORDS[0] = ((SCRATCH_GROUPS[0] << 16) | SCRATCH_GROUPS[1]) >>> 0
        SCRATCH_WORDS[1] = ((SCRATCH_GROUPS[2] << 16) | SCRATCH_GROUPS[3]) >>> 0
        SCRATCH_WORDS[2] = ((SCRATCH_GROUPS[4] << 16) | SCRATCH_GROUPS[5]) >>> 0
        SCRATCH_WORDS[3] = ((SCRATCH_GROUPS[6] << 16) | SCRATCH_GROUPS[7]) >>> 0
        return this.#hasScratchIpv6()
      }
      const v4 = parseIpv4Raw(ip, 0, ip.length)
      if (v4 === -1) {
        throw new IpError('invalid-ip', 'Invalid IP address')
      }
      return this.#v4.matchIpv4(v4) !== 0
    }

    if (ip instanceof Uint8Array) {
      if (ip.length === 4) {
        const v4 = ((ip[0] << 24) | (ip[1] << 16) | (ip[2] << 8) | ip[3]) >>> 0
        return this.#v4.matchIpv4(v4) !== 0
      }
      if (ip.length === 16) {
        SCRATCH_WORDS[0] =
          ((ip[0] << 24) | (ip[1] << 16) | (ip[2] << 8) | ip[3]) >>> 0
        SCRATCH_WORDS[1] =
          ((ip[4] << 24) | (ip[5] << 16) | (ip[6] << 8) | ip[7]) >>> 0
        SCRATCH_WORDS[2] =
          ((ip[8] << 24) | (ip[9] << 16) | (ip[10] << 8) | ip[11]) >>> 0
        SCRATCH_WORDS[3] =
          ((ip[12] << 24) | (ip[13] << 16) | (ip[14] << 8) | ip[15]) >>> 0
        return this.#hasScratchIpv6()
      }
      throw new IpError('invalid-length', 'IP byte length must be 4 or 16')
    }

    throw new IpError('invalid-ip', 'Invalid IP address')
  }
}

/**
 * Build a fast O(32)/O(128) boolean allowlist/denylist matcher function from
 * an iterable of CIDRs and/or bare IP addresses.
 *
 * By default (`unwrapIpv4Mapped: true`), IPv4-mapped IPv6 inputs
 * (`::ffff:a.b.c.d`, `::ffff:xxxx:yyyy`, or 16-byte wire buffers) also match
 * IPv4 entries so denylists cannot be bypassed via dual-stack notation.
 *
 * @param {Iterable<string | Cidr>} cidrs
 * @param {IpTrieOptions} [options]
 * @returns {(ip: string | Uint8Array) => boolean}
 */
export function createIpMatcher(cidrs, options) {
  const trie = new IpTrie(undefined, options)
  for (const entry of cidrs) {
    trie.add(entry, true)
  }
  return (ip) => trie.has(ip)
}
