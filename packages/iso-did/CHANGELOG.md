# Changelog

## [5.0.2](https://github.com/hugomrdias/iso-repo/compare/iso-did-v5.0.1...iso-did-v5.0.2) (2026-12-29)


### Bug Fixes

* **iso-did:** fix method name in DIDPkh.fromString error message ([0b21bb0](https://github.com/hugomrdias/iso-repo/commit/0b21bb0d963094e53ec0154815c5211d1a56545a))

## [5.0.1](https://github.com/hugomrdias/iso-repo/compare/iso-did-v5.0.0...iso-did-v5.0.1) (2026-12-28)


### Bug Fixes

* **iso-did:** ship type-fest and type optional DID fields explicitly ([b225a3c](https://github.com/hugomrdias/iso-repo/commit/b225a3cc8934bff8805d3626f7a7833bf70511e7))

## [5.0.0](https://github.com/hugomrdias/iso-repo/compare/iso-did-v4.0.0...iso-did-v5.0.0) (2026-12-28)


### ⚠ BREAKING CHANGES

* **iso-did:** Removed the iso-did/plc, iso-did/atp, and iso-did/fission entrypoints.

### Features

* **iso-did:** remove did:plc, did:atp, and did:fission support ([#718](https://github.com/hugomrdias/iso-repo/issues/718)) ([d4e2f07](https://github.com/hugomrdias/iso-repo/commit/d4e2f07db38627b78adeb113c3205add48824560))

## [4.0.0](https://github.com/hugomrdias/iso-repo/compare/iso-did-v3.0.0...iso-did-v4.0.0) (2026-11-03)


### ⚠ BREAKING CHANGES

* **iso-did:** Resolver accepts boolean caching only; custom cache callbacks and legacyResolvers are removed. Replace ResolveOptions with ResolverOptions and pass method functions returning a full DIDResolutionResult. Resolution results use iso-did DIDDocument types, verification-method IDs and controllers are strings, and extension fields use unknown. Failed and empty resolutions are not cached, and resolve throws when a result has no document.

### Features

* **iso-did:** replace did-resolver with local resolution ([8e53fbd](https://github.com/hugomrdias/iso-repo/commit/8e53fbd034b7e0057f728db47bc1e6539762706f))

## [3.0.0](https://github.com/hugomrdias/iso-repo/compare/iso-did-v2.1.1...iso-did-v3.0.0) (2026-09-27)


### ⚠ BREAKING CHANGES

* **iso-web:** A name with no records of the requested type now resolves to `{ result: [] }` instead of the zone's SOA record string from `Authority`, and a `Status: 0` response with neither `Answer` nor `Authority` resolves to `[]` instead of a `DohError('No answer or authority')`. SOA and NS queries on a name without those records also return `[]`. SERVFAIL and REFUSED errors are no longer cached, so they are requested again on every call, and NXDOMAIN is cached for the SOA negative TTL instead of always one hour.

### Bug Fixes

* **iso-web:** return empty result on NODATA and use RFC 2308 negative cache TTLs ([#609](https://github.com/hugomrdias/iso-repo/issues/609)) ([c074bec](https://github.com/hugomrdias/iso-repo/commit/c074bec0d8bfd0b7901babd74f797e5ab331a4e9))

## [2.1.1](https://github.com/hugomrdias/iso-repo/compare/iso-did-v2.1.0...iso-did-v2.1.1) (2025-09-29)


### Bug Fixes

* replace BufferSource with Uint8Array in type definitions and function parameters ([09a2277](https://github.com/hugomrdias/iso-repo/commit/09a2277ee5587091bb1b7152d479c1a608ef0d82))

## [2.1.0](https://github.com/hugomrdias/iso-repo/compare/iso-did-v2.0.1...iso-did-v2.1.0) (2025-08-27)


### Features

* update to ts 5.9 ([7901c75](https://github.com/hugomrdias/iso-repo/commit/7901c754c541cfe06fce73ee243a7118bc9b1aef))

## [2.0.1](https://github.com/hugomrdias/iso-repo/compare/iso-did-v2.0.0...iso-did-v2.0.1) (2025-08-01)


### Bug Fixes

* **iso-did:** update resolve and derefDocument functions for improved handling ([78ca4b4](https://github.com/hugomrdias/iso-repo/commit/78ca4b419ac89b3773733b502ff65e70f34b1cd6))

## [2.0.0](https://github.com/hugomrdias/iso-repo/compare/iso-did-v1.8.0...iso-did-v2.0.0) (2025-07-23)


### ⚠ BREAKING CHANGES

* update dependencies and refactor resolver logic
* **iso-did:** add did:pkh support and refactor DID handling

### Features

* **iso-did:** add did:pkh support and refactor DID handling ([e0fbbd2](https://github.com/hugomrdias/iso-repo/commit/e0fbbd2661196271f8ee8a45a89a2e3a67e4c44f))
* update dependencies and refactor resolver logic ([7c7b2f5](https://github.com/hugomrdias/iso-repo/commit/7c7b2f5613cc69da8f17f37a96c665ec97aa80cc))

## [1.8.0](https://github.com/hugomrdias/iso-repo/compare/iso-did-v1.7.0...iso-did-v1.8.0) (2025-04-08)


### Features

* add support for atp ([6f4d41d](https://github.com/hugomrdias/iso-repo/commit/6f4d41dd1faa028511754497281394826a51b810))

## [1.7.0](https://github.com/hugomrdias/iso-repo/compare/iso-did-v1.6.0...iso-did-v1.7.0) (2025-04-07)


### Features

* add support for did:plc ([e0fb1bb](https://github.com/hugomrdias/iso-repo/commit/e0fb1bbf581a9a90a1ca4bd3db52a5d9ebe5cd53))


### Bug Fixes

* add entrypoint for plc ([9b6e62a](https://github.com/hugomrdias/iso-repo/commit/9b6e62a71cf56a13986c2fb63453589d355f233f))

## [1.6.0](https://github.com/hugomrdias/iso-repo/compare/iso-did-v1.5.0...iso-did-v1.6.0) (2024-02-01)


### Features

* add support for did:fission ([476b756](https://github.com/hugomrdias/iso-repo/commit/476b7567299663a6fddf1897d44bc784d8e80f70))


### Bug Fixes

* didKey should be a did string to avoid cyclic deps ([79df745](https://github.com/hugomrdias/iso-repo/commit/79df74557fb3bf73200a3cd5ceb1460f2b52d0bd))

## [1.5.0](https://github.com/hugomrdias/iso-repo/compare/iso-did-v1.4.0...iso-did-v1.5.0) (2023-12-21)


### Features

* verifiable did, document, resolver ([cce2203](https://github.com/hugomrdias/iso-repo/commit/cce220371903a93c366216cced7b215a0f0127ad))

## [1.4.0](https://github.com/hugomrdias/iso-repo/compare/iso-did-v1.3.4...iso-did-v1.4.0) (2023-12-13)


### Features

* remove rsa old ([29ba18b](https://github.com/hugomrdias/iso-repo/commit/29ba18bdaca806c8c006697aa3e2b0572288c6e8))

## [1.3.4](https://github.com/hugomrdias/iso-repo/compare/iso-did-v1.3.3...iso-did-v1.3.4) (2023-12-13)


### Bug Fixes

* expose types ([f66b567](https://github.com/hugomrdias/iso-repo/commit/f66b5670f621cc1b6f3a4a33e8231ecce92189a2))

## [1.3.3](https://github.com/hugomrdias/iso-repo/compare/iso-did-v1.3.2...iso-did-v1.3.3) (2023-09-05)


### Bug Fixes

* update deps ([1e0e7ef](https://github.com/hugomrdias/iso-repo/commit/1e0e7ef49e0d48719672129d8aff5c4ddd225ad8))

## [1.3.2](https://github.com/hugomrdias/iso-repo/compare/iso-did-v1.3.1...iso-did-v1.3.2) (2023-08-29)


### Bug Fixes

* ./core export in package.json ([#78](https://github.com/hugomrdias/iso-repo/issues/78)) ([95b4d46](https://github.com/hugomrdias/iso-repo/commit/95b4d46df88b649a448ae927714bbb10b1022a89))

## [1.3.1](https://github.com/hugomrdias/iso-repo/compare/iso-did-v1.3.0...iso-did-v1.3.1) (2023-07-25)


### Bug Fixes

* add npm provenance ([ea8a4f3](https://github.com/hugomrdias/iso-repo/commit/ea8a4f3125d0775e92ed03f804344be2be66f05c))

## [1.3.0](https://github.com/hugomrdias/iso-repo/compare/iso-did-v1.2.0...iso-did-v1.3.0) (2023-06-29)


### Features

* **iso-signatures:** initial commit for iso-signatures ([#34](https://github.com/hugomrdias/iso-repo/issues/34)) ([a2e6265](https://github.com/hugomrdias/iso-repo/commit/a2e6265ad14e1e2bb39d86642efbd79ee09a5357))

## [1.2.0](https://github.com/hugomrdias/iso-repo/compare/iso-did-v1.1.0...iso-did-v1.2.0) (2023-06-22)


### Features

* add, msg, sig, rpc ([f574e7b](https://github.com/hugomrdias/iso-repo/commit/f574e7bbba8fcc783f534a669ef156071afc804f))

## [1.1.0](https://github.com/hugomrdias/iso-repo/compare/iso-did-v1.0.0...iso-did-v1.1.0) (2023-05-25)


### Features

* refactor types and add fission rsa old format ([1f8eff6](https://github.com/hugomrdias/iso-repo/commit/1f8eff6f8f68475d2771909f7b9393d245496476))

## [1.0.0](https://github.com/hugomrdias/iso-repo/compare/iso-did-v0.1.5...iso-did-v1.0.0) (2023-05-25)


### ⚠ BREAKING CHANGES

* add signatures and changes types names

### Features

* add signatures and changes types names ([982270e](https://github.com/hugomrdias/iso-repo/commit/982270ec803ad1a1bc3f955c9ce2cf2c1d123a8f))

## [0.1.5](https://github.com/hugomrdias/iso-repo/compare/iso-did-v0.1.0...iso-did-v0.1.5) (2023-05-15)


### Bug Fixes

* add types to npm ([f1a0e37](https://github.com/hugomrdias/iso-repo/commit/f1a0e3782d3f48afd299917334a9d2d9d82a6275))


### Miscellaneous Chores

* **main:** release iso-base 0.1.5 ([3849a49](https://github.com/hugomrdias/iso-repo/commit/3849a49eb867fbdaf3ed95173144b448d4a42f4c))

## [0.1.0](https://github.com/hugomrdias/iso-repo/compare/iso-did-v0.0.1...iso-did-v0.1.0) (2023-05-15)


### Features

* iso-did ([de1bf91](https://github.com/hugomrdias/iso-repo/commit/de1bf9141e04c967da353cf7ef59aa072017747a))
