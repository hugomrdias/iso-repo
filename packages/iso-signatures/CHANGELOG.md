# Changelog

## [0.8.0](https://github.com/hugomrdias/iso-repo/compare/iso-signatures-v0.7.2...iso-signatures-v0.8.0) (2026-12-29)


### Features

* **iso-signatures:** add structured SignatureError and update Asn1Error codes ([9351cbf](https://github.com/hugomrdias/iso-repo/commit/9351cbf7cee8b0cfd0d7b6a32c4d3563ac5eba62))

## [0.7.2](https://github.com/hugomrdias/iso-repo/compare/iso-signatures-v0.7.1...iso-signatures-v0.7.2) (2026-12-28)


### Bug Fixes

* **iso-signatures:** delegate DER and SPKI encoding/decoding to iso-asn1 ([#748](https://github.com/hugomrdias/iso-repo/issues/748)) ([3e37fa1](https://github.com/hugomrdias/iso-repo/commit/3e37fa1a0334648afeb46ad6aa7878874165c652))
* **iso-signatures:** omit the private exponent when importing verification keys ([9f8355b](https://github.com/hugomrdias/iso-repo/commit/9f8355bb295619b60a41197587caa64a78061644))

## [0.7.1](https://github.com/hugomrdias/iso-repo/compare/iso-signatures-v0.7.0...iso-signatures-v0.7.1) (2026-11-03)


### Bug Fixes

* **iso-signatures:** preserve signer declarations with updated dependencies ([1a4b915](https://github.com/hugomrdias/iso-repo/commit/1a4b915959fc30629dcf992dc8842220efff4b5d))

## [0.7.0](https://github.com/hugomrdias/iso-repo/compare/iso-signatures-v0.6.0...iso-signatures-v0.7.0) (2026-10-22)


### Features

* **iso-signatures:** normalize EIP-191 signatures and add Ed25519 strict mode ([731e9b3](https://github.com/hugomrdias/iso-repo/commit/731e9b3107f8da2d1e90974cca86c80d703e869a))

## [0.6.0](https://github.com/hugomrdias/iso-repo/compare/iso-signatures-v0.5.2...iso-signatures-v0.6.0) (2026-09-30)


### Features

* **iso-signatures:** emit low-S ECDSA signatures and add opt-in strict verification ([#636](https://github.com/hugomrdias/iso-repo/issues/636)) ([926ec2b](https://github.com/hugomrdias/iso-repo/commit/926ec2be237b9d5e0b38c1f236d6273969e116c5)), closes [#633](https://github.com/hugomrdias/iso-repo/issues/633)


### Bug Fixes

* **iso-signatures:** only accept v in {0, 1, 27, 28} for EIP-191 signatures ([#634](https://github.com/hugomrdias/iso-repo/issues/634)) ([ba89f9d](https://github.com/hugomrdias/iso-repo/commit/ba89f9d242ce0f86530f7cf77337d7b9144636ed)), closes [#631](https://github.com/hugomrdias/iso-repo/issues/631)

## [0.5.2](https://github.com/hugomrdias/iso-repo/compare/iso-signatures-v0.5.1...iso-signatures-v0.5.2) (2026-09-26)


### Bug Fixes

* **iso-signatures:** bind EIP-191 signature verification to did:pkh address ([b33c480](https://github.com/hugomrdias/iso-repo/commit/b33c4806ec4effabc37a499ecf419634af2d8339))

## [0.5.1](https://github.com/hugomrdias/iso-repo/compare/iso-signatures-v0.5.0...iso-signatures-v0.5.1) (2025-09-29)


### Bug Fixes

* replace BufferSource with Uint8Array in type definitions and function parameters ([09a2277](https://github.com/hugomrdias/iso-repo/commit/09a2277ee5587091bb1b7152d479c1a608ef0d82))

## [0.5.0](https://github.com/hugomrdias/iso-repo/compare/iso-signatures-v0.4.0...iso-signatures-v0.5.0) (2025-08-27)


### Features

* update to ts 5.9 ([6302e90](https://github.com/hugomrdias/iso-repo/commit/6302e90ff8970b087a4bd0d5c7082aea18cd9b54))

## [0.4.0](https://github.com/hugomrdias/iso-repo/compare/iso-signatures-v0.3.2...iso-signatures-v0.4.0) (2025-07-23)


### Features

* **iso-signatures:** enhance signature handling and add new signers ([62a931b](https://github.com/hugomrdias/iso-repo/commit/62a931bfcfe251d197f4cb571af9f6f935f298e9))

## [0.3.2](https://github.com/hugomrdias/iso-repo/compare/iso-signatures-v0.3.1...iso-signatures-v0.3.2) (2024-02-05)


### Bug Fixes

* simplify signer didKey ([6452696](https://github.com/hugomrdias/iso-repo/commit/6452696bbdc8ffbb3484b94b7c62d95421e9eb4e))

## [0.3.1](https://github.com/hugomrdias/iso-repo/compare/iso-signatures-v0.3.0...iso-signatures-v0.3.1) (2024-02-01)


### Bug Fixes

* add didKey prop from VerifiableDID ([6b1a166](https://github.com/hugomrdias/iso-repo/commit/6b1a1666759ffcdd4b64977d1ac8a0d5ba8d0d6d))

## [0.3.0](https://github.com/hugomrdias/iso-repo/compare/iso-signatures-v0.2.0...iso-signatures-v0.3.0) (2023-12-21)


### Features

* update to new did types ([0db02d7](https://github.com/hugomrdias/iso-repo/commit/0db02d73e76e7c11cf6e60187482b2396e7ee244))

## [0.2.0](https://github.com/hugomrdias/iso-repo/compare/iso-signatures-v0.1.10...iso-signatures-v0.2.0) (2023-12-13)


### Features

* expose types and export with wildcard ([de94912](https://github.com/hugomrdias/iso-repo/commit/de94912ba013dcff10ce33d7a0fd58b5a2161937))
* remove rsa old ([29ba18b](https://github.com/hugomrdias/iso-repo/commit/29ba18bdaca806c8c006697aa3e2b0572288c6e8))

## [0.1.10](https://github.com/hugomrdias/iso-repo/compare/iso-signatures-v0.1.9...iso-signatures-v0.1.10) (2023-09-05)


### Bug Fixes

* update deps ([1e0e7ef](https://github.com/hugomrdias/iso-repo/commit/1e0e7ef49e0d48719672129d8aff5c4ddd225ad8))

## [0.1.9](https://github.com/hugomrdias/iso-repo/compare/iso-signatures-v0.1.8...iso-signatures-v0.1.9) (2023-07-25)


### Bug Fixes

* add npm provenance ([ea8a4f3](https://github.com/hugomrdias/iso-repo/commit/ea8a4f3125d0775e92ed03f804344be2be66f05c))

## [0.1.8](https://github.com/hugomrdias/iso-repo/compare/iso-signatures-v0.1.7...iso-signatures-v0.1.8) (2023-07-11)


### Bug Fixes

* typos in typesVersions ([#42](https://github.com/hugomrdias/iso-repo/issues/42)) ([d17c7e1](https://github.com/hugomrdias/iso-repo/commit/d17c7e15279a00ba52f7b0fbf38b8c32ef5bae82))

## [0.1.7](https://github.com/hugomrdias/iso-repo/compare/iso-signatures-v0.1.6...iso-signatures-v0.1.7) (2023-07-10)


### Bug Fixes

* add missing type exports and declarations ([#39](https://github.com/hugomrdias/iso-repo/issues/39)) ([3456e89](https://github.com/hugomrdias/iso-repo/commit/3456e89a448a3668f01c3572b276e4b63df8c294))

## [0.1.6](https://github.com/hugomrdias/iso-repo/compare/iso-signatures-v0.1.5...iso-signatures-v0.1.6) (2023-06-30)


### Bug Fixes

* add more types definitions to npm files and export asn1 and spki ([80860de](https://github.com/hugomrdias/iso-repo/commit/80860dea9ddebda44ed7cb6ea1438dd08e62f66f))

## [0.1.5](https://github.com/hugomrdias/iso-repo/compare/iso-signatures-v0.0.1...iso-signatures-v0.1.5) (2023-06-29)


### Features

* **iso-signatures:** initial commit for iso-signatures ([#34](https://github.com/hugomrdias/iso-repo/issues/34)) ([a2e6265](https://github.com/hugomrdias/iso-repo/commit/a2e6265ad14e1e2bb39d86642efbd79ee09a5357))


### Miscellaneous Chores

* **main:** release iso-base 0.1.5 ([3849a49](https://github.com/hugomrdias/iso-repo/commit/3849a49eb867fbdaf3ed95173144b448d4a42f4c))
