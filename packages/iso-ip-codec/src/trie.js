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
  bytesToUint32,
  bytesToWords,
  groupsToWords,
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
 * Every compressed edge stays inside a single 32-bit word
 * (`edgeLen <= 32 - (depth & 31)`), allowing IPv4 (1 word) and IPv6 (4 words)
 * to share branch-minimal 32-bit integer arithmetic with zero `BigInt` or
 * per-node object allocations.
 *
 * @template T
 */
class RadixArena {
  /** @type {Int32Array} */
  child0 = new Int32Array(INITIAL_CAPACITY)
  /** @type {Int32Array} */
  child1 = new Int32Array(INITIAL_CAPACITY)
  /** @type {Int32Array} */
  valIdx = new Int32Array(INITIAL_CAPACITY)
  /** @type {Uint32Array} */
  edgeBits = new Uint32Array(INITIAL_CAPACITY)
  /** @type {Uint8Array} */
  edgeLen = new Uint8Array(INITIAL_CAPACITY)
  /** @type {number} */
  nodeCount = 1
  /** @type {T[]} */
  values = []
  /** @type {number[]} */
  freeValSlots = []
  /** @type {number[]} */
  freeNodes = []
  /** @type {number} */
  entryCount = 0
  /** @type {number} */
  lastPrefix = -1

  /** Reset the arena to empty. */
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
    this.lastPrefix = -1
  }

  /** Double arena capacity when full. */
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
   * @returns {number}
   */
  allocNode(bits, len) {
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
    this.valIdx[id] = 0
    return id
  }

  /**
   * Link `child` onto `parent` under `bit` (`0` or `1`).
   *
   * @param {number} parent
   * @param {number} bit
   * @param {number} child
   */
  setChild(parent, bit, child) {
    if (bit === 0) {
      this.child0[parent] = child
    } else {
      this.child1[parent] = child
    }
  }

  /**
   * Split `next`'s compressed edge at `splitLen` (`0 <= splitLen < edgeLen[next]`),
   * inserting and returning the intermediate node `mid` between `parent` and `next`.
   *
   * @param {number} parent
   * @param {number} parentBit
   * @param {number} next
   * @param {number} splitLen
   * @returns {number}
   */
  splitEdge(parent, parentBit, next, splitLen) {
    const elen = this.edgeLen[next]
    const ebits = this.edgeBits[next]
    const midBits = splitLen === 0 ? 0 : ebits >>> (elen - splitLen)
    const mid = this.allocNode(midBits, splitLen)
    const nextBit = (ebits >>> (elen - splitLen - 1)) & 1
    const remNext = elen - splitLen - 1
    this.edgeLen[next] = remNext
    this.edgeBits[next] =
      remNext === 0 ? 0 : (ebits & (0xffffffff >>> (32 - remNext))) >>> 0
    this.setChild(mid, nextBit, next)
    this.setChild(parent, parentBit, mid)
    return mid
  }

  /**
   * Set or overwrite the value on a node, recycling freed value slots.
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
   * Insert a prefix represented by big-endian 32-bit `words` and `prefixLen`.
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
        // Create compressed chain splitting only at 32-bit word boundaries.
        const chunk = Math.min(prefixLen - depth, 32 - (depth & 31))
        const bits =
          chunk === 0
            ? 0
            : (words[depth >>> 5] << (depth & 31)) >>> (32 - chunk)
        let cur = this.allocNode(bits, chunk)
        this.setChild(node, bit, cur)
        depth += chunk

        while (depth < prefixLen) {
          const nb = (words[depth >>> 5] >>> 31) & 1
          depth++
          const nextChunk = Math.min(prefixLen - depth, 31)
          const nextBits =
            nextChunk === 0 ? 0 : (words[depth >>> 5] << 1) >>> (32 - nextChunk)
          const child = this.allocNode(nextBits, nextChunk)
          this.setChild(cur, nb, child)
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
        this.setNodeValue(this.splitEdge(node, bit, next, 0), value)
        return
      }

      const cmpLen = Math.min(elen, rem)
      const ebits = this.edgeBits[next]
      const edgePrefix = elen === cmpLen ? ebits : ebits >>> (elen - cmpLen)
      const inputPrefix = (words[depth >>> 5] << (depth & 31)) >>> (32 - cmpLen)
      const diff = (edgePrefix ^ inputPrefix) >>> 0

      if (diff !== 0) {
        const matchLen = Math.clz32(diff) - (32 - cmpLen)
        node = this.splitEdge(node, bit, next, matchLen)
        depth += matchLen
        continue
      }

      if (rem < elen) {
        this.setNodeValue(this.splitEdge(node, bit, next, rem), value)
        return
      }

      depth += elen
      node = next
    }

    this.setNodeValue(node, value)
  }

  /**
   * Delete an exact prefix if present, recycling its value slot and pruning
   * dead leaf nodes.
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
        if (
          depth + elen > prefixLen ||
          (words[depth >>> 5] << (depth & 31)) >>> (32 - elen) !==
            this.edgeBits[next]
        ) {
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

    let cur = node
    while (
      cur !== 0 &&
      this.valIdx[cur] === 0 &&
      this.child0[cur] === 0 &&
      this.child1[cur] === 0
    ) {
      pathLen--
      this.setChild(DELETE_PATH_NODES[pathLen], DELETE_PATH_BITS[pathLen], 0)
      this.edgeLen[cur] = 0
      this.edgeBits[cur] = 0
      this.freeNodes.push(cur)
      cur = DELETE_PATH_NODES[pathLen]
    }
    return true
  }

  /**
   * Longest-prefix match for a 32-bit IPv4 integer.
   * Returns 1-based value index (or `0` if unmatched) and records `lastPrefix`.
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

    this.lastPrefix = bestPrefix
    return bestVal
  }

  /**
   * Longest-prefix match for 4 big-endian 32-bit IPv6 words.
   * Returns 1-based value index (or `0` if unmatched) and records `lastPrefix`.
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
        if (
          (words[depth >>> 5] << (depth & 31)) >>> (32 - elen) !==
          edgeBits[next]
        ) {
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

    this.lastPrefix = bestPrefix
    return bestVal
  }

  /**
   * @param {number} v4
   * @returns {IpTrieMatch<T> | undefined}
   */
  lookupIpv4(v4) {
    const vi = this.matchIpv4(v4)
    return vi === 0
      ? undefined
      : { value: this.values[vi - 1], prefix: this.lastPrefix }
  }

  /**
   * @param {Uint32Array} words
   * @returns {IpTrieMatch<T> | undefined}
   */
  lookupIpv6(words) {
    const vi = this.matchIpv6(words)
    return vi === 0
      ? undefined
      : { value: this.values[vi - 1], prefix: this.lastPrefix }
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
    const isCidr = slash !== -1
    if (isCidr && (slash === 0 || cidrOrIp.indexOf('/', slash + 1) !== -1)) {
      throw new IpError('ERR_IP_INVALID_CIDR', 'Invalid CIDR notation')
    }
    const addrEnd = isCidr ? slash : cidrOrIp.length
    const colon = cidrOrIp.indexOf(':')

    if (colon !== -1 && colon < addrEnd) {
      const prefix = isCidr
        ? parsePrefixRaw(cidrOrIp, slash + 1, cidrOrIp.length, 128)
        : 128
      if (
        prefix === -1 ||
        !parseIpv6Raw(cidrOrIp, 0, addrEnd, SCRATCH_GROUPS)
      ) {
        throw new IpError(
          isCidr ? 'ERR_IP_INVALID_CIDR' : 'ERR_IP_INVALID_IP',
          isCidr ? 'Invalid IPv6 CIDR' : 'Invalid IPv6 address'
        )
      }
      groupsToWords(SCRATCH_GROUPS, SCRATCH_WORDS)
      return { version: 6, prefix }
    }

    const prefix = isCidr
      ? parsePrefixRaw(cidrOrIp, slash + 1, cidrOrIp.length, 32)
      : 32
    const v4 = parseIpv4Raw(cidrOrIp, 0, addrEnd)
    if (prefix === -1 || v4 === -1) {
      throw new IpError(
        isCidr ? 'ERR_IP_INVALID_CIDR' : 'ERR_IP_INVALID_IP',
        isCidr ? 'Invalid IPv4 CIDR' : 'Invalid IPv4 address'
      )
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
        throw new IpError('ERR_IP_INVALID_CIDR', 'Invalid IPv4 CIDR object')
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
        throw new IpError('ERR_IP_INVALID_CIDR', 'Invalid IPv6 CIDR object')
      }
      bigIntToGroups(cidrOrIp.network, SCRATCH_GROUPS)
      groupsToWords(SCRATCH_GROUPS, SCRATCH_WORDS)
      return { version: 6, prefix: cidrOrIp.prefix }
    }
  }

  throw new IpError('ERR_IP_INVALID_CIDR', 'Invalid CIDR or IP value')
}

/**
 * Parse a query IP (`string | Uint8Array`) into `SCRATCH_WORDS` and return
 * `4` for IPv4 or `6` for IPv6. Throws `IpError` on invalid input.
 *
 * @param {string | Uint8Array} ip
 * @returns {4 | 6}
 */
function parseQueryIntoWords(ip) {
  if (typeof ip === 'string') {
    if (ip.includes(':')) {
      if (!parseIpv6Raw(ip, 0, ip.length, SCRATCH_GROUPS)) {
        throw new IpError('ERR_IP_INVALID_IPV6', 'Invalid IPv6 address')
      }
      groupsToWords(SCRATCH_GROUPS, SCRATCH_WORDS)
      return 6
    }
    const v4 = parseIpv4Raw(ip, 0, ip.length)
    if (v4 === -1) {
      throw new IpError('ERR_IP_INVALID_IP', 'Invalid IP address')
    }
    SCRATCH_WORDS[0] = v4
    return 4
  }

  if (ip instanceof Uint8Array) {
    if (ip.length === 4) {
      SCRATCH_WORDS[0] = bytesToUint32(ip, 0)
      return 4
    }
    if (ip.length === 16) {
      bytesToWords(ip, SCRATCH_WORDS)
      return 6
    }
    throw new IpError('ERR_IP_INVALID_LENGTH', 'IP byte length must be 4 or 16')
  }

  throw new IpError('ERR_IP_INVALID_IP', 'Invalid IP address')
}

/**
 * High-speed O(32)/O(128) prefix-compressed radix trie for longest-prefix IP
 * matching, allowlists, denylists, routing tables, and GeoIP lookups.
 *
 * `match` and `has` strictly validate IP inputs and throw {@link IpError} on
 * malformed strings so security filters fail closed.
 *
 * @template [T=true]
 */
export class IpTrie {
  /** @type {RadixArena<T>} */
  #v4 = new RadixArena()
  /** @type {RadixArena<T>} */
  #v6 = new RadixArena()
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

  /** Remove all entries from the trie. */
  clear() {
    this.#v4.clear()
    this.#v6.clear()
  }

  /**
   * Match an IPv6 address loaded in `SCRATCH_WORDS`, unwrapping IPv4-mapped
   * `::ffff:0:0/96` against the IPv4 arena when enabled (`p6` vs `96 + p4`,
   * explicit IPv6 winning ties).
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
      if (
        v4Match !== undefined &&
        (v6Match === undefined || 96 + v4Match.prefix > v6Match.prefix)
      ) {
        return v4Match
      }
    }
    return v6Match
  }

  /**
   * Slow path for `match` handling IPv6 strings and `Uint8Array` inputs.
   *
   * @param {string | Uint8Array} ip
   * @returns {T | undefined}
   */
  #matchSlow(ip) {
    if (parseQueryIntoWords(ip) === 4) {
      const vi = this.#v4.matchIpv4(SCRATCH_WORDS[0])
      return vi === 0 ? undefined : this.#v4.values[vi - 1]
    }
    if (
      this.#unwrapIpv4Mapped &&
      SCRATCH_WORDS[0] === 0 &&
      SCRATCH_WORDS[1] === 0 &&
      SCRATCH_WORDS[2] === 0xffff &&
      this.#v4.entryCount > 0
    ) {
      return this.#lookupScratchIpv6()?.value
    }
    const vi = this.#v6.matchIpv6(SCRATCH_WORDS)
    return vi === 0 ? undefined : this.#v6.values[vi - 1]
  }

  /**
   * Return the value associated with the longest matching prefix for `ip`, or
   * `undefined` if no prefix matches. Strictly validates `ip`.
   *
   * @param {string | Uint8Array} ip
   * @returns {T | undefined}
   */
  match(ip) {
    if (typeof ip === 'string' && !ip.includes(':')) {
      const v4 = parseIpv4Raw(ip, 0, ip.length)
      if (v4 === -1) {
        throw new IpError('ERR_IP_INVALID_IP', 'Invalid IP address')
      }
      const vi = this.#v4.matchIpv4(v4)
      return vi === 0 ? undefined : this.#v4.values[vi - 1]
    }
    return this.#matchSlow(ip)
  }

  /**
   * Return `{ value, prefix }` for the longest matching prefix for `ip`, or
   * `undefined` if no prefix matches. Strictly validates `ip`.
   *
   * @param {string | Uint8Array} ip
   * @returns {IpTrieMatch<T> | undefined}
   */
  lookup(ip) {
    return parseQueryIntoWords(ip) === 4
      ? this.#v4.lookupIpv4(SCRATCH_WORDS[0])
      : this.#lookupScratchIpv6()
  }

  /**
   * Return `true` if any prefix in the trie matches `ip`. Strictly validates `ip`.
   *
   * @param {string | Uint8Array} ip
   * @returns {boolean}
   */
  has(ip) {
    if (parseQueryIntoWords(ip) === 4) {
      return this.#v4.matchIpv4(SCRATCH_WORDS[0]) !== 0
    }
    if (this.#v6.matchIpv6(SCRATCH_WORDS) !== 0) {
      return true
    }
    return (
      this.#unwrapIpv4Mapped &&
      SCRATCH_WORDS[0] === 0 &&
      SCRATCH_WORDS[1] === 0 &&
      SCRATCH_WORDS[2] === 0xffff &&
      this.#v4.entryCount > 0 &&
      this.#v4.matchIpv4(SCRATCH_WORDS[3]) !== 0
    )
  }
}

/**
 * Build a fast O(32)/O(128) boolean allowlist/denylist matcher function from
 * an iterable of CIDRs and/or bare IP addresses.
 *
 * By default (`unwrapIpv4Mapped: true`), IPv4-mapped IPv6 inputs also match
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
