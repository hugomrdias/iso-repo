# Changelog

## [1.0.0](https://github.com/hugomrdias/iso-repo/compare/iso-cbor-v0.2.1...iso-cbor-v1.0.0) (2026-12-29)


### ⚠ BREAKING CHANGES

* **iso-cbor:** standardize CborError to ERR_CBOR_* codes and add static is()

### Features

* **iso-cbor:** standardize CborError to ERR_CBOR_* codes and add static is() ([8c9f2f3](https://github.com/hugomrdias/iso-repo/commit/8c9f2f3078bb471808827600fd07c45ee49a891a))

## [0.2.1](https://github.com/hugomrdias/iso-repo/compare/iso-cbor-v0.2.0...iso-cbor-v0.2.1) (2026-12-29)


### Bug Fixes

* **iso-cbor:** fall back to default DAG-CBOR config when options is null ([ad54558](https://github.com/hugomrdias/iso-repo/commit/ad545589425f973c931a2b823921647efc77c112))


### Performance Improvements

* **iso-cbor:** optimize DAG-CBOR Tag 42 encode/decode and config caching ([757cdcb](https://github.com/hugomrdias/iso-repo/commit/757cdcb4fdf714f63a726746f8c74a5a81665434))

## [0.2.0](https://github.com/hugomrdias/iso-repo/compare/iso-cbor-v0.1.0...iso-cbor-v0.2.0) (2026-12-28)


### Features

* **iso-cbor:** add zero-dependency RFC 8949 CBOR, DAG-CBOR, and scanner package ([#717](https://github.com/hugomrdias/iso-repo/issues/717)) ([449d22a](https://github.com/hugomrdias/iso-repo/commit/449d22ac766fced560ad2b476e8b516884656d49))
