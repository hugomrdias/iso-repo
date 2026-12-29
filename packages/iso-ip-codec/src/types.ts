/**
 * Type definitions for `iso-ip-codec`.
 *
 * @module
 */

/**
 * Structured error codes thrown by {@link IpError}.
 */
export type IpErrorCode =
  | 'ERR_IP_INVALID_IPV4'
  | 'ERR_IP_INVALID_IPV6'
  | 'ERR_IP_INVALID_IP'
  | 'ERR_IP_INVALID_CIDR'
  | 'ERR_IP_INVALID_ZONE_ID'
  | 'ERR_IP_INVALID_BUFFER'
  | 'ERR_IP_INVALID_LENGTH'
  | 'ERR_IP_INVALID_REVERSE_DNS'
  | 'ERR_IP_INVALID_OPTIONS'

/**
 * IP address version.
 */
export type IpVersion = 4 | 6

/**
 * Options for parsing IPv6 or version-agnostic IP addresses.
 */
export interface ParseIpOptions {
  /**
   * Allow RFC 4007 IPv6 zone identifiers (e.g. `fe80::1%eth0`).
   *
   * Disabled by default for strict SSRF hardening.
   *
   * @default false
   */
  allowZoneId?: boolean
}

/**
 * Options for formatting IPv6 addresses.
 */
export interface FormatIpv6Options {
  /**
   * Format IPv4-mapped IPv6 addresses (`::ffff:0:0/96`) using embedded dotted-quad
   * notation (e.g. `::ffff:192.0.2.1`) as recommended by RFC 5952 §5.
   *
   * Set to `false` to emit pure hexadecimal hextets (e.g. `::ffff:c000:201`).
   *
   * @default true
   */
  ipv4Mapped?: boolean
}

/**
 * Parsed IPv4 address returned by `parseIp`.
 */
export interface ParsedIpv4 {
  readonly version: 4
  /** Packed unsigned 32-bit integer (`0..4294967295`). */
  readonly value: number
}

/**
 * Parsed IPv6 address returned by `parseIp`.
 */
export interface ParsedIpv6 {
  readonly version: 6
  /** Packed unsigned 128-bit integer (`0n..(2n ** 128n - 1n)`). */
  readonly value: bigint
  /** Optional RFC 4007 zone identifier when `allowZoneId: true` and present. */
  readonly zoneId?: string
}

/**
 * Discriminated union returned by `parseIp`.
 */
export type ParsedIp = ParsedIpv4 | ParsedIpv6

/**
 * IANA special-purpose and cloud-metadata range labels for IPv4 addresses.
 */
export type Ipv4Range =
  | 'unicast'
  | 'unspecified'
  | 'private'
  | 'carrier-grade-nat'
  | 'loopback'
  | 'cloud-metadata'
  | 'link-local'
  | 'ietf-protocol'
  | 'documentation'
  | 'as112'
  | 'amt'
  | '6to4-relay'
  | 'benchmarking'
  | 'multicast'
  | 'broadcast'
  | 'reserved'

/**
 * IANA special-purpose, transition, and cloud-metadata range labels for IPv6 addresses.
 */
export type Ipv6Range =
  | 'unicast'
  | 'unspecified'
  | 'loopback'
  | 'ipv4-mapped'
  | 'ipv4-translated'
  | 'ipv4-compatible'
  | 'nat64'
  | 'discard'
  | 'teredo'
  | 'benchmarking'
  | 'documentation'
  | 'orchid'
  | 'ietf-protocol'
  | '6to4'
  | 'as112'
  | 'amt'
  | 'cloud-metadata'
  | 'unique-local'
  | 'link-local'
  | 'site-local'
  | 'multicast'
  | 'reserved'

/**
 * Union of all IPv4 and IPv6 classification range labels.
 */
export type IpRange = Ipv4Range | Ipv6Range

/**
 * SSRF-hardened IP address classification result.
 */
export interface IpClassification {
  readonly version: IpVersion
  readonly range: IpRange
  /**
   * `true` for globally reachable addresses (`range === 'unicast'`, plus
   * globally-reachable IANA special-purpose allocations: `192.0.0.9/32`,
   * `192.0.0.10/32`, `192.31.196.0/24`, `192.52.193.0/24`, `192.175.48.0/24`,
   * `2001:1::1..3/128`, `2001:3::/32`, `2001:4:112::/48`, `2001:20::/28`,
   * `2001:30::/28`, and `2620:4f:8000::/48`).
   */
  readonly isPublic: boolean
  /**
   * `true` for RFC 1918 IPv4 private space, RFC 4193 IPv6 ULA (`fc00::/7`),
   * or an IPv6 transition/mapped address wrapping an RFC 1918 IPv4 address.
   */
  readonly isPrivate: boolean
  /** `true` for any IANA special-purpose or cloud-metadata address (`range !== 'unicast'`). */
  readonly isSpecialUse: boolean
  /**
   * Embedded IPv4 address string extracted from IPv4-mapped (`::ffff:0:0/96`),
   * IPv4-translated (`::ffff:0:0:0/96`), IPv4-compatible (`::/96`), NAT64
   * (`64:ff9b::/96`), 6to4 (`2002::/16`), or Teredo (`2001::/32`).
   */
  readonly embeddedIpv4?: string
  /** Classification range of {@link embeddedIpv4}, when present. */
  readonly embeddedRange?: Ipv4Range
}

/**
 * Options for `parseCidr`.
 */
export interface ParseCidrOptions {
  /**
   * Reject CIDRs with non-zero host bits (e.g. `192.168.1.5/24`).
   *
   * @default false
   */
  strict?: boolean
}

/**
 * Parsed IPv4 CIDR block.
 */
export interface Ipv4Cidr {
  readonly version: 4
  /** Original IPv4 address as uint32. */
  readonly ip: number
  /** Prefix length (`0..32`). */
  readonly prefix: number
  /** Network address as uint32 (host bits zeroed). */
  readonly network: number
  /** Broadcast / last address as uint32 (host bits set). */
  readonly broadcast: number
  /** First address in block as uint32 (equals `network`). */
  readonly first: number
  /** Last address in block as uint32 (equals `broadcast`). */
  readonly last: number
  /** Subnet mask as uint32. */
  readonly mask: number
  /** Total number of IPv4 addresses in the block (`2^(32 - prefix)`). */
  readonly size: number
}

/**
 * Parsed IPv6 CIDR block.
 */
export interface Ipv6Cidr {
  readonly version: 6
  /** Original IPv6 address as uint128. */
  readonly ip: bigint
  /** Prefix length (`0..128`). */
  readonly prefix: number
  /** Network address as uint128 (host bits zeroed). */
  readonly network: bigint
  /** First address in block as uint128 (equals `network`). */
  readonly first: bigint
  /** Last address in block as uint128 (host bits set). */
  readonly last: bigint
  /** Subnet mask as uint128. */
  readonly mask: bigint
  /** Total number of IPv6 addresses in the block (`2^(128 - prefix)`). */
  readonly size: bigint
}

/**
 * Discriminated union of parsed IPv4 and IPv6 CIDR blocks.
 */
export type Cidr = Ipv4Cidr | Ipv6Cidr

/**
 * Options for {@link IpTrie} and `createIpMatcher`.
 */
export interface IpTrieOptions {
  /**
   * Unwrap IPv4-mapped IPv6 addresses (`::ffff:0:0/96`) against IPv4 trie
   * entries in addition to explicit IPv6 entries.
   *
   * When both an IPv6 entry (prefix `p6`) and an IPv4 entry (prefix `p4`,
   * equivalent to IPv6 prefix `96 + p4`) match, the more specific prefix wins
   * and explicit IPv6 entries win exact ties (`p6 >= 96 + p4`).
   *
   * Enabled by default so IPv4 denylists and allowlists cannot be bypassed via
   * `::ffff:a.b.c.d` or `::ffff:xxxx:yyyy` notation. Set to `false` for strict
   * literal version-isolated lookups.
   *
   * @default true
   */
  unwrapIpv4Mapped?: boolean
}

/**
 * Detailed longest-prefix match returned by `IpTrie.lookup`.
 */
export interface IpTrieMatch<T> {
  readonly value: T
  readonly prefix: number
}

/**
 * Valid constructor entry for {@link IpTrie}.
 *
 * Bare CIDR/IP strings and {@link Cidr} objects are accepted only when `true`
 * is assignable to `T` (such as the default `IpTrie<true>`).
 */
export type IpTrieEntry<T> = true extends T
  ? string | Cidr | readonly [string | Cidr, T]
  : readonly [string | Cidr, T]

/**
 * Rest parameter tuple for `IpTrie.add`, making `value` optional only when
 * `true` is assignable to `T`.
 */
export type IpTrieAddArgs<T> = true extends T ? [value?: T] : [value: T]
