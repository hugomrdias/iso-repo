# Changelog

## [5.0.1](https://github.com/hugomrdias/iso-repo/compare/iso-base-v5.0.0...iso-base-v5.0.1) (2026-12-29)


### Performance Improvements

* **iso-base:** optimize varint decode, tryDecode, decodeBigInt, and write hot paths ([1423c13](https://github.com/hugomrdias/iso-repo/commit/1423c13d99914ad34d656acced6743105bc7f6d4))

## [5.0.0](https://github.com/hugomrdias/iso-repo/compare/iso-base-v4.4.0...iso-base-v5.0.0) (2026-12-28)


### ⚠ BREAKING CHANGES

* **iso-base:** optimize performance, drop bigint-mod-arith, add base32lower/utf8Strict, and enforce strict base64url/varint ([#716](https://github.com/hugomrdias/iso-repo/issues/716))

### Features

* **iso-base:** optimize performance, drop bigint-mod-arith, add base32lower/utf8Strict, and enforce strict base64url/varint ([#716](https://github.com/hugomrdias/iso-repo/issues/716)) ([4e217d0](https://github.com/hugomrdias/iso-repo/commit/4e217d03a28c0f82d48c1f0e85432d5f1d17491b))

## [4.4.0](https://github.com/hugomrdias/iso-repo/compare/iso-base-v4.3.1...iso-base-v4.4.0) (2026-05-29)


### Features

* **iso-base:** add shared extended JSON serializer ([d570beb](https://github.com/hugomrdias/iso-repo/commit/d570beb2c6551f4ff40956aae084ed7112bcc1c7))

## [4.3.1](https://github.com/hugomrdias/iso-repo/compare/iso-base-v4.3.0...iso-base-v4.3.1) (2026-03-15)


### Bug Fixes

* refine TypeScript error handling and update test cases across multiple packages ([4012b85](https://github.com/hugomrdias/iso-repo/commit/4012b8537370ac86908df4825acf30964393f6e8))

## [4.3.0](https://github.com/hugomrdias/iso-repo/compare/iso-base-v4.2.1...iso-base-v4.3.0) (2025-12-22)


### Features

* add ISOBuffer class for binary buffer manipulation with cursor-based I/O, update README with usage examples and new features ([8a4c584](https://github.com/hugomrdias/iso-repo/commit/8a4c584ed7f07b7ad12cf30f5ce3e0eb56c366d4))


### Bug Fixes

* replace micro-bmark with tinybench for benchmarking, enhance codec implementations, and update README with new features and usage examples ([1ae5838](https://github.com/hugomrdias/iso-repo/commit/1ae5838de076d41e71dd93a12cca5d918b3b0df1))

## [4.2.1](https://github.com/hugomrdias/iso-repo/compare/iso-base-v4.2.0...iso-base-v4.2.1) (2025-09-29)


### Bug Fixes

* replace BufferSource with Uint8Array in type definitions and function parameters ([09a2277](https://github.com/hugomrdias/iso-repo/commit/09a2277ee5587091bb1b7152d479c1a608ef0d82))

## [4.2.0](https://github.com/hugomrdias/iso-repo/compare/iso-base-v4.1.0...iso-base-v4.2.0) (2025-08-26)


### Features

* update to ts 5.9 ([d8f1665](https://github.com/hugomrdias/iso-repo/commit/d8f1665f308767683dc4873256a6c83eccf7ede4))

## [4.1.0](https://github.com/hugomrdias/iso-repo/compare/iso-base-v4.0.2...iso-base-v4.1.0) (2025-07-23)


### Features

* **iso-base:** add secp256k1 decompression function ([6092947](https://github.com/hugomrdias/iso-repo/commit/60929478c06815a0ca986a50c6092a93cd72ca4c))

## [4.0.2](https://github.com/hugomrdias/iso-repo/compare/iso-base-v4.0.1...iso-base-v4.0.2) (2025-02-11)


### Bug Fixes

* dont normalize hex input string ([0fb4d68](https://github.com/hugomrdias/iso-repo/commit/0fb4d6816b7c195e31c4db161eebba8ea454f4a0))

## [4.0.1](https://github.com/hugomrdias/iso-repo/compare/iso-base-v4.0.0...iso-base-v4.0.1) (2025-02-10)


### Bug Fixes

* add IsAny and NotAny types ([a0cf197](https://github.com/hugomrdias/iso-repo/commit/a0cf1979fda25b1ca6ef5128421fab338f2599f8))

## [4.0.0](https://github.com/hugomrdias/iso-repo/compare/iso-base-v3.0.0...iso-base-v4.0.0) (2024-03-13)


### ⚠ BREAKING CHANGES

* varint overhaul and removed globalthis.Buffer from utf8 codec

### Features

* varint overhaul and removed globalthis.Buffer from utf8 codec ([a3b47c4](https://github.com/hugomrdias/iso-repo/commit/a3b47c4a8e7890ffd1f7ffbb689ba1a8b80ac9c8))

## [3.0.0](https://github.com/hugomrdias/iso-repo/compare/iso-base-v2.0.1...iso-base-v3.0.0) (2024-03-11)


### ⚠ BREAKING CHANGES

* change base32hex to lower case

### Features

* change base32hex to lower case ([3364836](https://github.com/hugomrdias/iso-repo/commit/3364836a49ed2b3c993bdb2b882f1a6efe8542e0))

## [2.0.1](https://github.com/hugomrdias/iso-repo/compare/iso-base-v2.0.0...iso-base-v2.0.1) (2023-09-05)


### Bug Fixes

* update deps ([1e0e7ef](https://github.com/hugomrdias/iso-repo/commit/1e0e7ef49e0d48719672129d8aff5c4ddd225ad8))

## [2.0.0](https://github.com/hugomrdias/iso-repo/compare/iso-base-v1.1.2...iso-base-v2.0.0) (2023-08-29)


### ⚠ BREAKING CHANGES

* add react-native export to crypto and change from import to default in the export map

### Features

* add react-native export to crypto and change from import to default in the export map ([7f78739](https://github.com/hugomrdias/iso-repo/commit/7f78739ac4a2a3df9d800c4f7bc79932d66809ce))

## [1.1.2](https://github.com/hugomrdias/iso-repo/compare/iso-base-v1.1.1...iso-base-v1.1.2) (2023-07-25)


### Bug Fixes

* add npm provenance ([ea8a4f3](https://github.com/hugomrdias/iso-repo/commit/ea8a4f3125d0775e92ed03f804344be2be66f05c))

## [1.1.1](https://github.com/hugomrdias/iso-repo/compare/iso-base-v1.1.0...iso-base-v1.1.1) (2023-07-21)


### Bug Fixes

* add more keywords ([afae7f6](https://github.com/hugomrdias/iso-repo/commit/afae7f67131438477cfd235d3738d294d7592eb3))

## [1.1.0](https://github.com/hugomrdias/iso-repo/compare/iso-base-v1.0.0...iso-base-v1.1.0) (2023-07-21)


### Features

* add leb128 ([ea4f7b5](https://github.com/hugomrdias/iso-repo/commit/ea4f7b5939351ba546fcadd8dd9fa67ca323ca0b))

## [1.0.0](https://github.com/hugomrdias/iso-repo/compare/iso-base-v0.3.0...iso-base-v1.0.0) (2023-06-22)


### ⚠ BREAKING CHANGES

* base64 no longer matches node (padding)

### Features

* add, msg, sig, rpc ([f574e7b](https://github.com/hugomrdias/iso-repo/commit/f574e7bbba8fcc783f534a669ef156071afc804f))
* base64 no longer matches node (padding) ([179ab3d](https://github.com/hugomrdias/iso-repo/commit/179ab3d6cc10f5133d974896110e388d06ea7f7a))

## [0.3.0](https://github.com/hugomrdias/iso-repo/compare/iso-base-v0.2.1...iso-base-v0.3.0) (2023-05-25)


### Features

* add equals to utils ([4e89e36](https://github.com/hugomrdias/iso-repo/commit/4e89e3616b138f8912a20262ad6b0676348595ed))


### Bug Fixes

* add more module documentation ([561eb1e](https://github.com/hugomrdias/iso-repo/commit/561eb1e1747c417904786e088b78fa00e0347db4))

## [0.2.1](https://github.com/hugomrdias/iso-repo/compare/iso-base-v0.2.0...iso-base-v0.2.1) (2023-05-25)


### Bug Fixes

* add new export to docs ([cbc13e5](https://github.com/hugomrdias/iso-repo/commit/cbc13e5ecc106b45bef16f33bb78f246e7ede1dd))

## [0.2.0](https://github.com/hugomrdias/iso-repo/compare/iso-base-v0.1.5...iso-base-v0.2.0) (2023-05-25)


### Features

* **iso-base:** add ec-compression, base-x, varint ([51de8ba](https://github.com/hugomrdias/iso-repo/commit/51de8ba13dedfe7e194d2df0c647314d2340fce5))

## [0.1.5](https://github.com/hugomrdias/iso-repo/compare/iso-base-v0.1.4...iso-base-v0.1.5) (2023-05-15)


### Bug Fixes

* add types to npm ([f6146df](https://github.com/hugomrdias/iso-repo/commit/f6146dfff707c1d973e58805566eea2e3ff89d57))


### Miscellaneous Chores

* **main:** release iso-base 0.1.5 ([3849a49](https://github.com/hugomrdias/iso-repo/commit/3849a49eb867fbdaf3ed95173144b448d4a42f4c))

## [0.1.4](https://github.com/hugomrdias/iso-repo/compare/iso-base-v0.1.3...iso-base-v0.1.4) (2023-05-15)


### Bug Fixes

* add base64pad ([ffb56df](https://github.com/hugomrdias/iso-repo/commit/ffb56dfc40bd91484389a7b56eb1f8a6f4434133))

## [0.1.3](https://github.com/hugomrdias/iso-repo/compare/iso-base-v0.1.2...iso-base-v0.1.3) (2023-05-11)


### Bug Fixes

* update deps ([c5a562f](https://github.com/hugomrdias/iso-repo/commit/c5a562fd8219e99f602e5ac2400bdc0f0dd14336))

## [0.1.2](https://github.com/hugomrdias/iso-repo/compare/iso-base-v0.1.1...iso-base-v0.1.2) (2023-03-28)


### Bug Fixes

* tweaks ([fa46725](https://github.com/hugomrdias/iso-repo/commit/fa467256f88134b1bf0cec63874bc61dbde989a1))

## [0.1.1](https://github.com/hugomrdias/iso-repo/compare/iso-base-v0.1.0...iso-base-v0.1.1) (2023-03-28)


### Bug Fixes

* add readme ([4914455](https://github.com/hugomrdias/iso-repo/commit/4914455a9bafc0cf926ec4b36529254ffe04b9d0))

## [0.1.0](https://github.com/hugomrdias/iso-repo/compare/iso-base-v0.0.1...iso-base-v0.1.0) (2023-03-28)


### Features

* add docs ([9eb28e2](https://github.com/hugomrdias/iso-repo/commit/9eb28e226eb6b3eab914ef1cdf72fc0151d3ce72))
* add release and ci ([1044c7e](https://github.com/hugomrdias/iso-repo/commit/1044c7ed30db561ab89ae95ddbb2acd0a0a07a77))
* initial commit ([b171c5e](https://github.com/hugomrdias/iso-repo/commit/b171c5e70c9699a7361686dd8056b57809efd801))
