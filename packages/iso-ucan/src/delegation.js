import { base64 } from 'iso-base/rfc4648'
import { parse as didParse } from 'iso-did'
import { randomBytes } from 'iso-web/crypto'
import * as Envelope from './envelope.js'
import { UcanError } from './errors.js'
import {
  assertCanonical,
  assertExpiration,
  assertIsValidCommand,
  assertMeta,
  assertNonce,
  assertNotBefore,
  assertNotRevoked,
  assertPolicy,
  assertTimestamp,
  cid,
  expOrTtl,
  verifySignature,
} from './utils.js'

/**
 * @import {DelegationValidateOptions, Policy, DelegationOptions, DelegationPayload, DID, DIDURL, StandardSchemaV1} from './types.js'
 * @import {CID} from 'multiformats'
 */

/**
 * UCAN Delegation
 */
export class Delegation {
  /** @type {DIDURL} */
  iss
  /** @type {DID} */
  aud
  /** @type {DID | null} */
  sub
  /** @type {string} */
  cmd
  /** @type {Policy} */
  pol
  /** @type {number | undefined} */
  nbf
  /** @type {Uint8Array} */
  nonce
  /** @type {Record<string, unknown> | undefined} */
  meta
  /** @type {number | null} */
  exp

  /**
   *
   * @param {import("./types.js").DecodedEnvelope<'dlg'>} envelope
   * @param {Uint8Array} bytes
   * @param {CID} cid
   */
  constructor(envelope, bytes, cid) {
    this.envelope = envelope
    this.bytes = bytes
    this.cid = cid

    this.iss = envelope.payload.iss
    this.aud = envelope.payload.aud
    this.sub = envelope.payload.sub ? envelope.payload.sub : null
    this.cmd = envelope.payload.cmd
    this.pol = envelope.payload.pol
    this.exp = envelope.payload.exp
    this.nbf = envelope.payload.nbf
    this.nonce = envelope.payload.nonce
    this.meta = envelope.payload.meta
  }

  /**
   * Create a delegation from bytes and validate it
   *
   * Does not validate "not before" time, call {@link Delegation.validate} to validate it
   *
   * @param {import("./types.js").DelegationFromOptions} options
   */
  static async from(options) {
    const { bytes, didResolver: didResolveOptions, verifierResolver } = options

    const envelope = /** @type {typeof Envelope.decode<"dlg">} */ (
      Envelope.decode
    )({ envelope: bytes })

    if (envelope.spec !== 'dlg') {
      throw new UcanError(
        'ERR_UCAN_INVALID_ENVELOPE',
        `Invalid envelope type. Expected: Delegation but got: ${envelope.spec}`
      )
    }

    assertCanonical(envelope, bytes)
    assertStructure(envelope.payload, options.now)

    await verifySignature(envelope, verifierResolver, didResolveOptions)

    const _cid = await cid(envelope)
    await assertNotRevoked(_cid, options.isRevoked)

    return new Delegation(envelope, bytes, _cid)
  }

  /**
   * Create a delegation from a base64 encoded string
   *
   * @param {string} token
   * @param { {now?: number}} [options]
   */
  static async fromString(token, options = {}) {
    const bytes = base64.decode(token)
    const envelope = /** @type {typeof Envelope.decode<"dlg">} */ (
      Envelope.decode
    )({ envelope: bytes })

    if (envelope.spec !== 'dlg') {
      throw new UcanError(
        'ERR_UCAN_INVALID_ENVELOPE',
        `Invalid envelope type. Expected: Delegation but got: ${envelope.spec}`
      )
    }

    assertCanonical(envelope, bytes)
    assertStructure(envelope.payload, options.now)
    const _cid = await cid(envelope)
    return new Delegation(envelope, bytes, _cid)
  }

  /**
   *
   * @template {StandardSchemaV1} Schema
   * @param {DelegationOptions<Schema>} options
   */
  static async create(options) {
    const nonce = options.nonce || randomBytes(12)

    /** @type {DelegationPayload<StandardSchemaV1.InferOutput<Schema>>} */
    const payload = {
      iss: options.iss.toString(),
      aud: options.aud,
      sub: options.sub ? options.sub : null,
      pol: options.pol,
      cmd: options.cmd,
      nonce,
      exp: expOrTtl(options),
    }

    if (options.nbf) {
      payload.nbf = options.nbf
    }

    if (options.meta) {
      payload.meta = options.meta
    }

    assertStructure(payload, options.now)

    const { alg, signature, signaturePayload } = await Envelope.sign({
      spec: 'dlg',
      signer: options.iss,
      payload,
    })

    const bytes = Envelope.encode({ signature, signaturePayload })

    /** @type {import("./types.js").DecodedEnvelope<'dlg'>} */
    const envelope = {
      alg,
      enc: 'DAG-CBOR',
      signature,
      payload,
      spec: 'dlg',
      version: Envelope.VERSION,
    }

    return new Delegation(envelope, bytes, await cid(envelope))
  }

  /**
   * Validate a delegation
   *
   * Checks the structure, "not before" time, signature, and revocation status
   *
   * @param {DelegationValidateOptions} options
   */
  async validate(options) {
    assertStructure(this.envelope.payload, options.now)
    assertNotBefore(this.envelope.payload.nbf, options.now)
    await verifySignature(
      this.envelope,
      options.verifierResolver,
      options.didResolver
    )
    await assertNotRevoked(this.cid, options.isRevoked)

    return true
  }

  toString() {
    return base64.encode(this.bytes)
  }

  toJSON() {
    return {
      token: this.toString(),
      cid: this.cid.toString(),
      envelope: {
        payload: {
          iss: this.iss.toString(),
          aud: this.aud.toString(),
          sub: this.sub ? this.sub.toString() : null,
          cmd: this.cmd,
          pol: this.pol,
          exp: this.exp,
          nbf: this.nbf,
          nonce: base64.encode(this.nonce),
          meta: this.meta,
        },
        signature: base64.encode(this.envelope.signature),
        alg: this.envelope.alg,
        enc: this.envelope.enc,
        spec: this.envelope.spec,
        version: this.envelope.version,
      },
    }
  }
}

/**
 *
 * @param {import('./types.js').DelegationPayload} payload
 * @param {number} [now]
 */
function assertStructure(payload, now) {
  didParse(payload.iss)
  didParse(payload.aud)

  if (payload.sub !== null) {
    didParse(payload.sub)
  }

  assertIsValidCommand(payload.cmd)
  assertExpiration(payload.exp, now)
  assertTimestamp(payload.nbf, 'nbf')
  assertNonce(payload.nonce)

  assertPolicy(payload.pol)

  assertMeta(payload.meta)
}
