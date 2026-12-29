/**
 * Type definitions for `iso-dns`.
 *
 * @module
 */

/**
 * Structured error codes thrown by {@link DnsError}.
 */
export type DnsErrorCode =
  | 'ERR_DNS_INVALID_INPUT'
  | 'ERR_DNS_TRUNCATED'
  | 'ERR_DNS_TRAILING_BYTES'
  | 'ERR_DNS_MAX_BYTES'
  | 'ERR_DNS_MAX_RECORDS'
  | 'ERR_DNS_MAX_POINTERS'
  | 'ERR_DNS_POINTER_LOOP'
  | 'ERR_DNS_INVALID_POINTER'
  | 'ERR_DNS_INVALID_LABEL'
  | 'ERR_DNS_NAME_TOO_LONG'
  | 'ERR_DNS_INVALID_NAME'
  | 'ERR_DNS_INVALID_RDATA'
  | 'ERR_DNS_INVALID_PACKET'
  | 'ERR_DNS_PACKET_TOO_LARGE'

/**
 * DNS Resource Record types with built-in typed codecs.
 */
export type KnownRecordTypeName =
  | 'A'
  | 'NS'
  | 'CNAME'
  | 'SOA'
  | 'PTR'
  | 'MX'
  | 'TXT'
  | 'AAAA'
  | 'SRV'
  | 'NAPTR'
  | 'OPT'
  | 'DS'
  | 'SSHFP'
  | 'RRSIG'
  | 'NSEC'
  | 'DNSKEY'
  | 'NSEC3'
  | 'NSEC3PARAM'
  | 'TLSA'
  | 'SVCB'
  | 'HTTPS'
  | 'CAA'

/**
 * DNS QTYPE names (includes meta-query types like `ANY`, `AXFR`, `IXFR`).
 */
export type RecordTypeName = KnownRecordTypeName | 'IXFR' | 'AXFR' | 'ANY'

/**
 * DNS class names (RFC 1035 / RFC 2136).
 */
export type RecordClassName = 'IN' | 'CS' | 'CH' | 'HS' | 'NONE' | 'ANY'

/**
 * DNS RCODE names (RFC 1035, RFC 2136, RFC 6891, RFC 7873, RFC 8490).
 */
export type RcodeName =
  | 'NOERROR'
  | 'FORMERR'
  | 'SERVFAIL'
  | 'NXDOMAIN'
  | 'NOTIMP'
  | 'REFUSED'
  | 'YXDOMAIN'
  | 'YXRRSET'
  | 'NXRRSET'
  | 'NOTAUTH'
  | 'NOTZONE'
  | 'DSOTYPENI'
  | 'BADVERS'
  | 'BADKEY'
  | 'BADTIME'
  | 'BADMODE'
  | 'BADNAME'
  | 'BADALG'
  | 'BADTRUNC'
  | 'BADCOOKIE'

/**
 * DNS OPCODE names (RFC 1035, RFC 1996, RFC 2136, RFC 8490).
 */
export type OpcodeName =
  'QUERY' | 'IQUERY' | 'STATUS' | 'NOTIFY' | 'UPDATE' | 'DSO'

/**
 * Well-known SVCB / HTTPS SvcParamKey names (RFC 9460 & RFC 9461).
 */
export type SvcParamKeyName =
  | 'mandatory'
  | 'alpn'
  | 'no-default-alpn'
  | 'port'
  | 'ipv4hint'
  | 'ech'
  | 'ipv6hint'
  | 'dohpath'

/**
 * Typed SVCB / HTTPS service parameter (RFC 9460 §2.2 & §7).
 */
export type SvcParam =
  | { readonly key: 'mandatory'; readonly value: (SvcParamKeyName | number)[] }
  | { readonly key: 'alpn'; readonly value: string[] }
  | { readonly key: 'no-default-alpn' }
  | { readonly key: 'port'; readonly value: number }
  | { readonly key: 'ipv4hint'; readonly value: string[] }
  | { readonly key: 'ech'; readonly value: Uint8Array }
  | { readonly key: 'ipv6hint'; readonly value: string[] }
  | { readonly key: 'dohpath'; readonly value: string }
  | { readonly key: number; readonly value: Uint8Array }

/**
 * EDNS0 OPT option entry (RFC 6891 §6.1.2).
 */
export interface OptOption {
  /** 16-bit EDNS0 option code (see `EDNS_OPTION`). */
  readonly code: number
  /** Option payload bytes. */
  readonly data: Uint8Array
}

/**
 * SOA record data (RFC 1035 §3.3.13).
 */
export interface SoaData {
  readonly mname: string
  readonly rname: string
  readonly serial: number
  readonly refresh: number
  readonly retry: number
  readonly expire: number
  readonly minimum: number
}

/**
 * MX record data (RFC 1035 §3.3.9).
 */
export interface MxData {
  readonly preference: number
  readonly exchange: string
}

/**
 * SRV record data (RFC 2782).
 */
export interface SrvData {
  readonly priority: number
  readonly weight: number
  readonly port: number
  readonly target: string
}

/**
 * CAA record data (RFC 8659 §4.1).
 */
export interface CaaData {
  readonly flags: number
  readonly tag: string
  readonly value: string
}

/**
 * CAA record input accepted by `encode()`.
 */
export interface CaaDataInput {
  readonly flags?: number
  readonly issuerCritical?: boolean
  readonly tag: string
  readonly value: string
}

/**
 * NAPTR record data (RFC 3403 §4.1).
 */
export interface NaptrData {
  readonly order: number
  readonly preference: number
  readonly flags: string
  readonly services: string
  readonly regexp: string
  readonly replacement: string
}

/**
 * TLSA record data (RFC 6698 §2.1).
 */
export interface TlsaData {
  readonly usage: number
  readonly selector: number
  readonly matchingType: number
  readonly certificate: Uint8Array
}

/**
 * SSHFP record data (RFC 4255 §3.1).
 */
export interface SshfpData {
  readonly algorithm: number
  readonly fingerprintType: number
  readonly fingerprint: Uint8Array
}

/**
 * SVCB / HTTPS record data (RFC 9460 §2.2).
 */
export interface SvcbData {
  readonly priority: number
  readonly target: string
  readonly params: SvcParam[]
}

/**
 * DNSKEY record data (RFC 4034 §2.1).
 */
export interface DnskeyData {
  readonly flags: number
  readonly protocol: number
  readonly algorithm: number
  readonly key: Uint8Array
}

/**
 * DS record data (RFC 4034 §5.1).
 */
export interface DsData {
  readonly keyTag: number
  readonly algorithm: number
  readonly digestType: number
  readonly digest: Uint8Array
}

/**
 * RRSIG record data (RFC 4034 §3.1).
 */
export interface RrsigData {
  readonly typeCovered: RecordTypeName | number
  readonly algorithm: number
  readonly labels: number
  readonly originalTtl: number
  readonly expiration: number
  readonly inception: number
  readonly keyTag: number
  readonly signerName: string
  readonly signature: Uint8Array
}

/**
 * NSEC record data (RFC 4034 §4.1).
 */
export interface NsecData {
  readonly nextDomain: string
  readonly rrTypes: (RecordTypeName | number)[]
}

/**
 * NSEC3 record data (RFC 5155 §3.2).
 */
export interface Nsec3Data {
  readonly algorithm: number
  readonly flags: number
  readonly iterations: number
  readonly salt: Uint8Array
  readonly nextDomain: Uint8Array
  readonly rrTypes: (RecordTypeName | number)[]
}

/**
 * NSEC3PARAM record data (RFC 5155 §4.2).
 */
export interface Nsec3ParamData {
  readonly algorithm: number
  readonly flags: number
  readonly iterations: number
  readonly salt: Uint8Array
}

/**
 * Common fields for standard (non-OPT) DNS Resource Records.
 */
export interface BaseDnsRecord {
  readonly name: string
  readonly class: RecordClassName | number
  readonly ttl: number
  /** mDNS cache-flush bit (RFC 6762 §10.2), set only when present. */
  readonly flush?: boolean
}

/**
 * Common input fields for standard (non-OPT) DNS Resource Records.
 */
export interface BaseDnsRecordInput {
  readonly name: string
  readonly class?: RecordClassName | number
  readonly ttl?: number
  /** mDNS cache-flush bit (RFC 6762 §10.2). */
  readonly flush?: boolean
}

/**
 * EDNS0 OPT pseudo-record (RFC 6891 §6.1).
 */
export interface OptRecord {
  readonly name: '.'
  readonly type: 'OPT'
  readonly udpPayloadSize: number
  readonly extendedRcode: number
  readonly ednsVersion: number
  readonly flags: number
  /** DNSSEC OK (DO) bit (0x8000 in OPT flags). */
  readonly flagDo: boolean
  readonly options: OptOption[]
}

/**
 * EDNS0 OPT pseudo-record input accepted by `encode()`.
 */
export interface OptRecordInput {
  readonly name?: '.' | ''
  readonly type: 'OPT' | 41
  readonly udpPayloadSize?: number
  readonly extendedRcode?: number
  readonly ednsVersion?: number
  readonly flags?: number
  readonly flagDo?: boolean
  readonly options?: OptOption[]
}

/**
 * Decoded DNS Resource Record (discriminated union keyed by `type`).
 */
export type DnsRecord =
  | (BaseDnsRecord & { readonly type: 'A'; readonly data: string })
  | (BaseDnsRecord & { readonly type: 'AAAA'; readonly data: string })
  | (BaseDnsRecord & { readonly type: 'CNAME'; readonly data: string })
  | (BaseDnsRecord & { readonly type: 'NS'; readonly data: string })
  | (BaseDnsRecord & { readonly type: 'PTR'; readonly data: string })
  | (BaseDnsRecord & { readonly type: 'MX'; readonly data: MxData })
  | (BaseDnsRecord & { readonly type: 'TXT'; readonly data: Uint8Array[] })
  | (BaseDnsRecord & { readonly type: 'SOA'; readonly data: SoaData })
  | (BaseDnsRecord & { readonly type: 'SRV'; readonly data: SrvData })
  | (BaseDnsRecord & { readonly type: 'CAA'; readonly data: CaaData })
  | (BaseDnsRecord & { readonly type: 'NAPTR'; readonly data: NaptrData })
  | (BaseDnsRecord & { readonly type: 'TLSA'; readonly data: TlsaData })
  | (BaseDnsRecord & { readonly type: 'SSHFP'; readonly data: SshfpData })
  | (BaseDnsRecord & { readonly type: 'SVCB'; readonly data: SvcbData })
  | (BaseDnsRecord & { readonly type: 'HTTPS'; readonly data: SvcbData })
  | OptRecord
  | (BaseDnsRecord & { readonly type: 'DNSKEY'; readonly data: DnskeyData })
  | (BaseDnsRecord & { readonly type: 'DS'; readonly data: DsData })
  | (BaseDnsRecord & { readonly type: 'RRSIG'; readonly data: RrsigData })
  | (BaseDnsRecord & { readonly type: 'NSEC'; readonly data: NsecData })
  | (BaseDnsRecord & { readonly type: 'NSEC3'; readonly data: Nsec3Data })
  | (BaseDnsRecord & {
      readonly type: 'NSEC3PARAM'
      readonly data: Nsec3ParamData
    })
  | (BaseDnsRecord & { readonly type: number; readonly data: Uint8Array })

/**
 * DNS Resource Record input accepted by `encode()`.
 */
export type DnsRecordInput =
  | (BaseDnsRecordInput & { readonly type: 'A' | 1; readonly data: string })
  | (BaseDnsRecordInput & { readonly type: 'AAAA' | 28; readonly data: string })
  | (BaseDnsRecordInput & { readonly type: 'CNAME' | 5; readonly data: string })
  | (BaseDnsRecordInput & { readonly type: 'NS' | 2; readonly data: string })
  | (BaseDnsRecordInput & { readonly type: 'PTR' | 12; readonly data: string })
  | (BaseDnsRecordInput & { readonly type: 'MX' | 15; readonly data: MxData })
  | (BaseDnsRecordInput & {
      readonly type: 'TXT' | 16
      readonly data: string | Uint8Array | (string | Uint8Array)[]
    })
  | (BaseDnsRecordInput & { readonly type: 'SOA' | 6; readonly data: SoaData })
  | (BaseDnsRecordInput & { readonly type: 'SRV' | 33; readonly data: SrvData })
  | (BaseDnsRecordInput & {
      readonly type: 'CAA' | 257
      readonly data: CaaDataInput
    })
  | (BaseDnsRecordInput & {
      readonly type: 'NAPTR' | 35
      readonly data: NaptrData
    })
  | (BaseDnsRecordInput & {
      readonly type: 'TLSA' | 52
      readonly data: TlsaData
    })
  | (BaseDnsRecordInput & {
      readonly type: 'SSHFP' | 44
      readonly data: SshfpData
    })
  | (BaseDnsRecordInput & {
      readonly type: 'SVCB' | 64
      readonly data: SvcbData
    })
  | (BaseDnsRecordInput & {
      readonly type: 'HTTPS' | 65
      readonly data: SvcbData
    })
  | OptRecordInput
  | (BaseDnsRecordInput & {
      readonly type: 'DNSKEY' | 48
      readonly data: Omit<DnskeyData, 'protocol'> & {
        readonly protocol?: number
      }
    })
  | (BaseDnsRecordInput & { readonly type: 'DS' | 43; readonly data: DsData })
  | (BaseDnsRecordInput & {
      readonly type: 'RRSIG' | 46
      readonly data: RrsigData
    })
  | (BaseDnsRecordInput & {
      readonly type: 'NSEC' | 47
      readonly data: NsecData
    })
  | (BaseDnsRecordInput & {
      readonly type: 'NSEC3' | 50
      readonly data: Nsec3Data
    })
  | (BaseDnsRecordInput & {
      readonly type: 'NSEC3PARAM' | 51
      readonly data: Nsec3ParamData
    })
  | (BaseDnsRecordInput & {
      readonly type: RecordTypeName | number
      readonly class: 'ANY' | 'NONE' | 255 | 254
      readonly data?: Uint8Array
    })
  | (BaseDnsRecordInput & { readonly type: number; readonly data: Uint8Array })

/**
 * Decoded DNS Question entry (RFC 1035 §4.1.2).
 */
export interface DnsQuestion {
  readonly name: string
  readonly type: RecordTypeName | number
  readonly class: RecordClassName | number
  /** mDNS unicast-response (QU) bit (RFC 6762 §5.4), set only when present. */
  readonly qu?: boolean
}

/**
 * DNS Question input accepted by `encode()`.
 */
export interface DnsQuestionInput {
  readonly name: string
  readonly type: RecordTypeName | number
  readonly class?: RecordClassName | number
  /** mDNS unicast-response (QU) bit (RFC 6762 §5.4). */
  readonly qu?: boolean
}

/**
 * Decoded DNS wire packet (RFC 1035 §4.1).
 */
export interface DnsPacket {
  readonly id: number
  readonly type: 'query' | 'response'
  readonly opcode: OpcodeName | number
  readonly rcode: RcodeName | number
  /** Raw 16-bit header flags field. */
  readonly flags: number
  /** Authoritative Answer (AA). */
  readonly aa: boolean
  /** Truncated (TC). */
  readonly tc: boolean
  /** Recursion Desired (RD). */
  readonly rd: boolean
  /** Recursion Available (RA). */
  readonly ra: boolean
  /** Authentic Data (AD, RFC 4035). */
  readonly ad: boolean
  /** Checking Disabled (CD, RFC 4035). */
  readonly cd: boolean
  readonly questions: DnsQuestion[]
  readonly answers: DnsRecord[]
  readonly authorities: DnsRecord[]
  readonly additionals: DnsRecord[]
}

/**
 * DNS wire packet input accepted by `encode()` and `streamEncode()`.
 */
export interface DnsPacketInput {
  readonly id?: number
  readonly type?: 'query' | 'response'
  readonly opcode?: OpcodeName | number
  readonly rcode?: RcodeName | number
  readonly flags?: number
  readonly aa?: boolean
  readonly tc?: boolean
  readonly rd?: boolean
  readonly ra?: boolean
  readonly ad?: boolean
  readonly cd?: boolean
  readonly questions?: readonly DnsQuestionInput[]
  readonly answers?: readonly DnsRecordInput[]
  readonly authorities?: readonly DnsRecordInput[]
  readonly additionals?: readonly DnsRecordInput[]
}

/**
 * Options for `decodeName()`.
 */
export interface DecodeNameOptions {
  /**
   * Maximum number of compression pointer jumps allowed per domain name.
   *
   * @default 64
   */
  readonly maxPointers?: number
  /**
   * Maximum uncompressed wire length of a domain name in octets (RFC 1035 §2.3.4).
   *
   * @default 255
   */
  readonly maxNameLength?: number
  /**
   * Maximum single label length in octets (RFC 1035 §2.3.4).
   *
   * @default 63
   */
  readonly maxLabelLength?: number
  /**
   * Allow RFC 1035 §4.1.4 compression pointers. Set `false` for contexts that
   * forbid name compression (e.g. RRSIG, NSEC, SVCB/HTTPS).
   *
   * @default true
   */
  readonly allowPointers?: boolean
  /**
   * Allow forward compression pointers (pointing to an offset >= current name).
   * Loop detection via visited-offset tracking remains active when `true`.
   *
   * @default false
   */
  readonly allowForwardPointers?: boolean
  /**
   * Minimum valid target byte offset for compression pointers (`12` inside a
   * full DNS packet so pointers cannot jump into the header; `0` standalone).
   *
   * @default 0
   */
  readonly minPointerOffset?: number
}

/**
 * Result returned by `decodeName()`.
 */
export interface DecodedName {
  readonly name: string
  /** Number of bytes consumed from the starting offset (stops after first pointer or `0x00`). */
  readonly bytesRead: number
}

/**
 * Options for `encode()` and `streamEncode()`.
 */
export interface EncodeOptions {
  /**
   * Enable RFC 1035 §4.1.4 domain-name compression for questions, RR owner
   * names, and legacy RFC 1035 RR RDATA (`NS`, `CNAME`, `PTR`, `MX`, `SOA`).
   * Post-RFC 1035 RR types (`SRV`, `NAPTR`, `RRSIG`, `NSEC`, `SVCB`, `HTTPS`)
   * are never compressed per RFC 3597 §4.
   *
   * @default true
   */
  readonly compress?: boolean
  /**
   * Maximum encoded DNS packet size in bytes (excluding the 2-byte TCP length
   * prefix in `streamEncode()`).
   *
   * @default 65535
   */
  readonly maxBytes?: number
}

/**
 * Options for `decode()` and `streamDecode()`.
 */
export interface DecodeOptions {
  /**
   * Maximum accepted wire packet size in bytes (checked before parsing).
   *
   * @default 65535
   */
  readonly maxBytes?: number
  /**
   * Maximum total number of records (`QDCOUNT + ANCOUNT + NSCOUNT + ARCOUNT`)
   * accepted before allocating section arrays.
   *
   * @default 1024
   */
  readonly maxRecords?: number
  /**
   * Maximum number of compression pointer jumps allowed per domain name.
   *
   * @default 64
   */
  readonly maxPointers?: number
  /**
   * Allow forward compression pointers (loop protection remains active).
   *
   * @default false
   */
  readonly allowForwardPointers?: boolean
  /**
   * Allow extra trailing bytes after the end of the DNS packet (or TCP frame).
   *
   * @default false
   */
  readonly allowTrailingBytes?: boolean
  /**
   * Allow compression pointers in `NSEC` `nextDomain` per mDNS (RFC 6762 §18.14).
   * Disabled by default for strict DNSSEC conformance (RFC 4034 §4.1.1).
   *
   * @default false
   */
  readonly allowCompressedNsec?: boolean
}
