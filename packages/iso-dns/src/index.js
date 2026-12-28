/**
 * `iso-dns`: Fast, strict, isomorphic DNS wire packet codec
 * (RFC 1035, EDNS0 RFC 6891, DoH RFC 8484, DNSSEC RFC 4034/5155, SVCB/HTTPS RFC 9460).
 *
 * @module
 */

export {
  EDNS_OPTION,
  FLAGS,
  OPCODE,
  OPCODE_NAME,
  RCODE,
  RCODE_NAME,
  RECORD_CLASS,
  RECORD_CLASS_NAME,
  RECORD_TYPE,
  RECORD_TYPE_NAME,
  SVCB_PARAM,
  SVCB_PARAM_NAME,
} from './constants.js'
export { decode, streamDecode } from './decode.js'
export { encode, streamEncode } from './encode.js'
export { DnsError } from './errors.js'
export { decodeName, encodeName, nameLength } from './name.js'
