import { abortService } from './abort.js'
import { PasskeyError } from './errors.js'
import {
  parseAuthenticationCredential,
  parseCreationOptionsFromJSON,
  parseRegistrationCredential,
  parseRequestOptionsFromJSON,
} from './parsing.js'
import { supports } from './utils.js'

export { PasskeyError } from './errors.js'
export { supports } from './utils.js'

const credentials =
  /** @type {import('./types.js').PublicKeyCredentialsContainer} */ (
    navigator.credentials
  )

/**
 * Requests a PublicKeyCredential
 *
 * @see https://w3c.github.io/webappsec-credential-management/#algorithm-request
 *
 * @param {import('./types.js').CredentialRequestOptionsJSON} [options]
 */
export async function credentialsGet(options) {
  if (!supports.webauthn) {
    throw new PasskeyError(
      'ERR_PASSKEY_NOT_SUPPORTED',
      'WebAuthn not supported.'
    )
  }

  if (options?.mediation === 'conditional') {
    if (!supports.conditionalMediation) {
      throw new PasskeyError(
        'ERR_PASSKEY_CONDITIONAL_MEDIATION_NOT_SUPPORTED',
        'Conditional mediation not supported.'
      )
    }

    if (options.publicKey?.allowCredentials?.length !== 0) {
      throw new PasskeyError(
        'ERR_PASSKEY_INVALID_OPTIONS',
        'Conditional mediation requires empty allowCredentials.'
      )
    }

    const webauthnInputs = document.querySelectorAll(
      "input[autocomplete*='webauthn']"
    )

    // WebAuthn autofill requires at least one valid input
    if (webauthnInputs.length === 0) {
      throw new PasskeyError(
        'ERR_PASSKEY_INVALID_OPTIONS',
        'Conditional mediation requires at least one input with `"webauthn"` in its `autocomplete` attribute.'
      )
    }
  }

  const credential = await credentials.get({
    mediation: options?.mediation,
    signal: options?.signal ?? abortService.createSignal(),
    publicKey: options?.publicKey
      ? parseRequestOptionsFromJSON(options?.publicKey)
      : undefined,
  })

  if (!credential) {
    throw new PasskeyError('ERR_PASSKEY_AUTH_FAILED', 'Authentication failed.')
  }

  return parseAuthenticationCredential(credential)
}

/**
 * Creates a PublicKeyCredential
 *
 * @see https://w3c.github.io/webappsec-credential-management/#algorithm-create
 *
 * @param {import('./types.js').CredentialCreationOptionsJSON} options
 */
export async function credentialsCreate(options) {
  if (!supports.webauthn) {
    throw new PasskeyError(
      'ERR_PASSKEY_NOT_SUPPORTED',
      'WebAuthn not supported.'
    )
  }
  const credential = await credentials.create({
    signal: options?.signal ?? abortService.createSignal(),
    publicKey: options?.publicKey
      ? parseCreationOptionsFromJSON(options?.publicKey)
      : undefined,
  })

  if (!credential) {
    throw new PasskeyError(
      'ERR_PASSKEY_REGISTRATION_FAILED',
      'Registration failed.'
    )
  }

  return parseRegistrationCredential(credential)
}
